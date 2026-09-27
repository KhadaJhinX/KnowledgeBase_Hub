'use strict';
/**
 * 知识导入与解析服务
 * 支持格式：PDF / Markdown / Word(docx) / TXT
 * 输出：归一化后的纯文本 + 结构化块（保留标题层级，便于切片时携带 heading 元数据）
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { normalizeText } = require('../utils');

// ---------------------------------------------------------------- 编码嗅探
function decodeBuffer(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.slice(3).toString('utf8');
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(buf);
  }
  // 先按 UTF-8 严格解码，失败再退化为 GBK（老版中文文档常见）
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    try { return new TextDecoder('gbk').decode(buf); } catch { return buf.toString('latin1'); }
  }
}

// ---------------------------------------------------------------- Markdown / 纯文本
function parsePlain(raw) {
  const blocks = [];
  for (const line of raw.split('\n')) {
    const heading = /^(#{1,6})\s+(.*)$/.exec(line.trim());
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1].length, text: normalizeText(heading[2]) });
    } else if (line.trim() === '') {
      blocks.push({ type: 'blank', text: '' });
    } else {
      blocks.push({ type: 'text', text: normalizeText(line) });
    }
  }
  return blocks;
}

// ---------------------------------------------------------------- Word (.docx)
async function parseDocx(buffer) {
  const mammoth = require('mammoth');
  const { value } = await mammoth.extractRawText({ buffer });
  return parsePlain(normalizeText(value));
}

// ---------------------------------------------------------------- PDF
/** 主解析器：pdfjs-dist legacy build
 *  注：我们只做文本抽取（getTextContent），不涉及画布渲染。
 *  预先注入 DOMMatrix / Path2D 占位，避免 pdfjs 去加载可选的 canvas 原生依赖并打印警告。
 */
async function parsePdfWithPdfjs(buffer) {
  if (typeof globalThis.DOMMatrix === 'undefined') {
    globalThis.DOMMatrix = class { constructor() { this.a = 1; this.b = 0; this.c = 0; this.d = 1; this.e = 0; this.f = 0; } };
  }
  if (typeof globalThis.Path2D === 'undefined') {
    globalThis.Path2D = class { constructor() {} addPath() {} };
  }
  const pdfjs = require('pdfjs-dist/legacy/build/pdf.js');
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: false,
    isEvalSupported: false,
    disableFontFace: true,
    verbosity: 0,
  }).promise;
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    let line = '';
    const lines = [];
    let lastY = null;
    for (const item of content.items) {
      const y = item.transform ? Math.round(item.transform[5]) : null;
      if (lastY !== null && y !== null && Math.abs(y - lastY) > 2) {
        lines.push(line.trim());
        line = '';
      }
      line += item.str;
      if (item.hasEOL) { lines.push(line.trim()); line = ''; }
      lastY = y;
    }
    if (line.trim()) lines.push(line.trim());
    pages.push(lines.filter(Boolean).join('\n'));
    page.cleanup();
  }
  await doc.destroy();
  return pages.join('\n\n');
}

/**
 * 兜底解析器（零依赖）：直接解压 PDF 内容流，抽取文本算子。
 *  - 支持字面字符串 (...) 与十六进制字符串 <....>（UTF-16BE，中文 PDF 常见编码方式）
 *  - 用于 pdfjs 不可用、字体非嵌入或个别结构异常的文件，保证导入链路不中断
 */
function decodePdfToken(token) {
  if (token.startsWith('<')) {
    const hex = token.slice(1, -1).replace(/\s/g, '');
    if (!hex) return '';
    const bytes = Buffer.from(hex.length % 2 ? `${hex}0` : hex, 'hex');
    // 优先按 UTF-16BE（Identity-H 编码的中文 PDF 常见）
    let s = '';
    if (bytes.length >= 2 && bytes.length % 2 === 0) {
      s = bytes.toString('utf16le');
      const swapped = Buffer.from(bytes).swap16();
      const be = swapped.toString('utf16le');
      // 选出「可读字符占比」更高的一种解码结果
      const score = (str) => {
        const bad = (str.match(/[\uFFFD\u0000-\u0008\u000e-\u001f]/g) || []).length;
        const good = (str.match(/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffefA-Za-z0-9]/g) || []).length;
        return good - bad * 2;
      };
      return score(be) >= score(s) ? be : s;
    }
  }
  return token.slice(1, -1)
    .replace(/\\(\d{1,3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)))
    .replace(/\\n/g, '\n').replace(/\\r/g, '').replace(/\\t/g, ' ')
    .replace(/\\([()\\])/g, '$1');
}

function parsePdfFallback(buffer) {
  const parts = [];
  const latin = buffer.toString('latin1');
  const re = /stream\r?\n?/g;
  let m;
  while ((m = re.exec(latin))) {
    const start = m.index + m[0].length;
    const end = latin.indexOf('endstream', start);
    if (end < 0) continue;
    const raw = buffer.slice(start, end);
    let text = '';
    try { text = zlib.inflateSync(raw).toString('latin1'); } catch {
      try { text = zlib.inflateRawSync(raw).toString('latin1'); } catch { text = raw.toString('latin1'); }
    }
    if (!/\bTj\b|\bTJ\b/.test(text)) continue;

    const tokenRe = /\((?:\\.|[^\\()])*\)|<[0-9A-Fa-f\s]+>/g;
    let t;
    let lastEnd = 0;
    let line = '';
    while ((t = tokenRe.exec(text))) {
      const between = text.slice(lastEnd, t.index);
      // 上一个 token 与本 token 之间存在文本算子 => 换行
      if (/(Tj|TJ|ET|T\*)/.test(between) && line) { parts.push(line); line = ''; }
      line += decodePdfToken(t[0]);
      lastEnd = t.index + t[0].length;
    }
    if (line) parts.push(line);
  }
  return parts.join('\n');
}

async function parsePdf(buffer) {
  const warnings = [];
  try {
    const text = await parsePdfWithPdfjs(buffer);
    if (text && text.replace(/\s/g, '').length > 20) {
      return { blocks: parsePlain(normalizeText(text)), warnings, engine: 'pdfjs' };
    }
    warnings.push('pdfjs 抽取内容过少，启用兜底解析器');
  } catch (e) {
    warnings.push(`pdfjs 解析失败(${e.message})，启用兜底解析器`);
  }
  const fallback = parsePdfFallback(buffer);
  return {
    blocks: parsePlain(normalizeText(fallback)),
    warnings,
    engine: 'builtin-fallback',
  };
}

// ---------------------------------------------------------------- 统一入口
const EXT_ALIAS = { '.markdown': '.md', '.htm': '.html' };

async function parseDocument(filePath, originalName) {
  const ext = (path.extname(originalName || filePath) || '').toLowerCase();
  const key = EXT_ALIAS[ext] || ext;
  const buffer = fs.readFileSync(filePath);
  let result;
  switch (key) {
    case '.txt':
      result = { blocks: parsePlain(decodeBuffer(buffer)), warnings: [], engine: 'text' };
      break;
    case '.md':
      result = { blocks: parsePlain(decodeBuffer(buffer)), warnings: [], engine: 'markdown' };
      break;
    case '.docx':
      result = { blocks: await parseDocx(buffer), warnings: [], engine: 'mammoth' };
      break;
    case '.pdf':
      result = await parsePdf(buffer);
      break;
    default:
      throw Object.assign(new Error(`暂不支持的文件格式：${ext || '未知'}`), { code: 'UNSUPPORTED_FORMAT' });
  }
  const { blocks, cleaned } = cleanBlocks(result.blocks || []);
  return {
    ext: key,
    size: buffer.length,
    blocks,
    text: blocksToText(cleaned),
    warnings: result.warnings || [],
    engine: result.engine,
    meta: { rawCharCount: cleaned.join('').length },
  };
}

/** 文档清洗：去页眉页脚噪声行、去重连续空行、剔除孤立页码 */
function cleanBlocks(blocks) {
  const cleaned = [];
  const seenLine = new Map();
  for (const b of blocks) {
    let text = (b.text || '').trim();
    if (!text) {
      if (cleaned.length && cleaned[cleaned.length - 1] !== '') cleaned.push('');
      continue;
    }
    // 纯页码行
    if (/^[-—\s]*\d{1,3}[-—\s]*$/.test(text)) continue;
    // 噪声：目录点线
    if (/^[.·\s]{6,}$/.test(text)) continue;
    // 单一字符重复（PDF 抽字常见）
    if (text.length > 3 && new Set(text.replace(/\s/g, '')).size === 1) continue;
    // 跨页重复行（页眉页脚）出现 3 次以上才剔除
    const cnt = (seenLine.get(text) || 0) + 1;
    seenLine.set(text, cnt);
    if (cnt >= 3 && text.length < 40) continue;
    cleaned.push(text);
  }
  const out = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const t = (b.text || '').trim();
    if (!t) { if (out.length && out[out.length - 1].text !== '') out.push({ type: 'blank', text: '' }); continue; }
    if (/^[-—\s]*\d{1,3}[-—\s]*$/.test(t)) continue;
    if (/^[.·\s]{6,}$/.test(t)) continue;
    if (t.length > 3 && new Set(t.replace(/\s/g, '')).size === 1) continue;
    const cnt = seenLine.get(t);
    if (cnt >= 3 && t.length < 40) continue;
    out.push(b);
  }
  return { blocks: out, cleaned: out.map((b) => b.text) };
}

function blocksToText(cleaned) {
  const out = [];
  for (const line of cleaned) {
    if (!line) { if (out.length && out[out.length - 1] !== '') out.push(''); continue; }
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

module.exports = { parseDocument, parsePlain, decodeBuffer, parsePdfFallback, EXT_ALIAS, SUPPORTED: ['.pdf', '.md', '.docx', '.txt'] };
