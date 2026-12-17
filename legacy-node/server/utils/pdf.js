'use strict';
/**
 * 极简 PDF 生成器（零依赖）
 * 用于产出「真实可被 PDF 解析器抽取中文文本」的示例数据集。
 *
 * 实现要点：
 *  - 使用 Type0 字体 + /Encoding /Identity-H，并将 2 字节字符码直接等于 Unicode 码点
 *  - 内嵌 ToUnicode CMap（bfchar 逐个映射），使任何标准解析器都能还原中文
 *  - 正文使用 UTF-16BE 十六进制字符串 <....>，彻底规避编码与转义问题
 */
const { createZip } = require('./zip');

function esc(s) { return String(s).replace(/[\\()]/g, (m) => `\\${m}`); }

function hexUtf16BE(str) {
  let out = '';
  for (const ch of str) {
    const code = ch.codePointAt(0);
    if (code > 0xffff) {
      const v = code - 0x10000;
      const hi = 0xd800 + (v >> 10);
      const lo = 0xdc00 + (v & 0x3ff);
      out += hi.toString(16).padStart(4, '0') + lo.toString(16).padStart(4, '0');
    } else {
      out += code.toString(16).padStart(4, '0');
    }
  }
  return `<${out}>`;
}

function buildToUnicodeCMap(chars) {
  const codes = [...chars].map((c) => c.codePointAt(0)).filter((c) => c <= 0xffff);
  const uniq = [...new Set(codes)].sort((a, b) => a - b);
  let body = '';
  for (let i = 0; i < uniq.length; i += 100) {
    const slice = uniq.slice(i, i + 100);
    body += `${slice.length} beginbfchar\n`;
    for (const c of slice) {
      const h = c.toString(16).padStart(4, '0').toUpperCase();
      body += `<${h}> <${h}>\n`;
    }
    body += 'endbfchar\n';
  }
  const cmap = `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Adobe-Identity-UCS def
/CMapType 2 def
1 begincodespacerange
<0000> <FFFF>
endcodespacerange
${body}endcmap
CMapName currentdict /CMap defineresource pop
end
end
`;
  return Buffer.from(cmap, 'ascii');
}

/**
 * @param {object} o
 * @param {string} o.title 文档标题
 * @param {string[]} o.lines 正文行（支持以 '# ' 开头的标题行）
 * @returns {Buffer}
 */
function createPdf({ title = '', lines = [] }) {
  const PAGE_W = 595.28;
  const PAGE_H = 841.89;
  const MARGIN = 56;
  const FONT_SIZE = 11;
  const LEADING = 19;
  const TITLE_SIZE = 17;
  const HEAD_SIZE = 13;

  // ------- 排版：折行 + 分页
  const maxCjkPerLine = Math.floor((PAGE_W - MARGIN * 2) / FONT_SIZE);
  const pages = [];
  let cur = [];
  let y = PAGE_H - MARGIN;
  const usedChars = new Set();

  const newPage = () => { pages.push(cur); cur = []; y = PAGE_H - MARGIN; };

  const emit = (text, size, gapBefore = 0) => {
    y -= gapBefore;
    if (y < MARGIN + LEADING) newPage();
    for (const ch of text) usedChars.add(ch);
    cur.push({ text, size, y });
    y -= size >= TITLE_SIZE ? LEADING + 8 : LEADING;
  };

  if (title) emit(title, TITLE_SIZE, 0);
  for (const raw of lines) {
    const isHead = raw.startsWith('# ');
    const text = isHead ? raw.slice(2) : raw;
    if (!text) { y -= LEADING * 0.6; continue; }
    const limit = Math.floor(maxCjkPerLine * (FONT_SIZE / (isHead ? HEAD_SIZE : FONT_SIZE)));
    // 按字符宽度近似折行（中文按 1，ASCII 按 0.5）
    let line = '';
    let width = 0;
    for (const ch of text) {
      const w = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch) ? 1 : 0.55;
      if (width + w > limit) { emit(line, isHead ? HEAD_SIZE : FONT_SIZE, isHead ? 8 : 0); line = ''; width = 0; if (isHead) { /* 续行按正文 */ } }
      line += ch;
      width += w;
    }
    if (line) emit(line, isHead ? HEAD_SIZE : FONT_SIZE, isHead ? 8 : 0);
  }
  pages.push(cur);

  // ------- 内容流
  const contents = pages.map((pageLines) => {
    let s = '';
    for (const l of pageLines) {
      s += `BT /F1 ${l.size} Tf 1 0 0 1 ${MARGIN} ${l.y.toFixed(2)} Tm ${hexUtf16BE(l.text)} Tj ET\n`;
    }
    return Buffer.from(s, 'latin1');
  });

  // ------- 对象装配
  const objects = [];
  const pageCount = pages.length;
  const firstPageObj = 5;                       // 5..(4+n)
  const fontObj = 3;
  const cidFontObj = 4;
  const toUnicodeObj = firstPageObj + pageCount;
  const contentObjBase = toUnicodeObj + 1;
  const descriptorObj = contentObjBase + pageCount;   // 尾部单独分配，避免与页对象冲突

  objects[1] = Buffer.from(`<< /Type /Catalog /Pages 2 0 R >>`, 'latin1');
  const kids = Array.from({ length: pageCount }, (_, i) => `${firstPageObj + i} 0 R`).join(' ');
  objects[2] = Buffer.from(`<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`, 'latin1');
  objects[fontObj] = Buffer.from(
    `<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /Identity-H /DescendantFonts [${cidFontObj} 0 R] /ToUnicode ${toUnicodeObj} 0 R >>`,
    'latin1'
  );
  objects[cidFontObj] = Buffer.from(
    `<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> /FontDescriptor ${descriptorObj} 0 R /DW 1000 >>`,
    'latin1'
  );
  objects[descriptorObj] = Buffer.from(
    `<< /Type /FontDescriptor /FontName /STSong-Light /Flags 4 /FontBBox [-25 -254 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 880 /StemV 93 >>`,
    'latin1'
  );

  pages.forEach((_, i) => {
    objects[firstPageObj + i] = Buffer.from(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 ${fontObj} 0 R >> /ProcSet [/PDF /Text] >> /Contents ${contentObjBase + i} 0 R >>`,
      'latin1'
    );
  });
  objects[toUnicodeObj] = buildToUnicodeCMap(usedChars);
  contents.forEach((c, i) => {
    objects[contentObjBase + i] = Buffer.concat([
      Buffer.from(`<< /Length ${c.length} >>\nstream\n`, 'latin1'), c, Buffer.from('\nendstream', 'latin1'),
    ]);
  });

  // ------- 序列化 + xref
  const maxObj = Math.max(...Object.keys(objects).filter((k) => objects[k]).map(Number));
  let out = Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1');
  const offsets = [];
  for (let i = 1; i <= maxObj; i++) {
    const body = objects[i];
    if (!body) { offsets[i] = null; continue; }
    offsets[i] = out.length;
    out = Buffer.concat([out, Buffer.from(`${i} 0 obj\n`, 'latin1'), body, Buffer.from('\nendobj\n', 'latin1')]);
  }
  const xrefStart = out.length;
  let xref = `xref\n0 ${maxObj + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= maxObj; i++) {
    xref += offsets[i] == null
      ? `0000000000 65535 f \n`
      : `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  const trailer = `trailer\n<< /Size ${maxObj + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  out = Buffer.concat([out, Buffer.from(xref + trailer, 'latin1')]);
  return out;
}

// ---------------------------------------------------------------- DOCX
function xmlEsc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * 生成最小可用的 .docx（OOXML）
 * @param {object} o { title, lines } 行以 '# ' 开头视为标题段落
 */
function createDocx({ title = '', lines = [] }) {
  const paras = [];
  if (title) {
    paras.push(`<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="36"/></w:rPr><w:t xml:space="preserve">${xmlEsc(title)}</w:t></w:r></w:p>`);
  }
  for (const raw of lines) {
    const isHead = raw.startsWith('# ');
    const text = isHead ? raw.slice(2) : raw;
    const style = isHead ? '<w:pPr><w:pStyle w:val="Heading2"/></w:pPr>' : '';
    const runPr = isHead ? '<w:rPr><w:b/><w:sz w:val="28"/></w:rPr>' : '';
    paras.push(`<w:p>${style}<w:r>${runPr}<w:t xml:space="preserve">${xmlEsc(text)}</w:t></w:r></w:p>`);
  }

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:body>
${paras.join('\n')}
<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>
</w:body>
</w:document>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="36"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="28"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Normal" w:default="1"><w:name w:val="Normal"/></w:style>
</w:styles>`;

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`;

  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  return createZip([
    { name: '[Content_Types].xml', content: contentTypes },
    { name: '_rels/.rels', content: rels },
    { name: 'word/document.xml', content: documentXml },
    { name: 'word/styles.xml', content: stylesXml },
    { name: 'word/_rels/document.xml.rels', content: docRels },
  ]);
}

module.exports = { createPdf, createDocx, hexUtf16BE };
