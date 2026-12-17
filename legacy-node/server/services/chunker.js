'use strict';
/**
 * 文本分块（Chunking）
 * 策略：标题感知 + 段落聚合 + 句边界回退 + 重叠窗口
 *  - 按 Markdown/文档标题维护 heading 栈，切片携带所属章节路径
 *  - 优先在段落边界聚合到目标长度，超长段落按句子边界切分
 *  - 相邻切片保留 overlap 字符重叠，避免语义截断
 */
const config = require('../config');
const { normalizeText, splitSentences } = require('../utils');

function buildChunks(blocks, opts = {}) {
  const {
    chunkSize = config.RAG.chunkSize,
    chunkOverlap = config.RAG.chunkOverlap,
    minChunkSize = config.RAG.minChunkSize,
  } = opts;

  const chunks = [];
  const headingStack = [];
  let buffer = '';
  let bufferHeading = '';

  const flush = (force = false) => {
    const content = normalizeText(buffer);
    if (!content) { buffer = ''; return; }
    if (!force && content.length < minChunkSize && chunks.length) {
      // 过短的尾块并入上一块，避免噪声切片
      const prev = chunks[chunks.length - 1];
      if (prev.content.length + content.length <= chunkSize * 1.5) {
        prev.content = `${prev.content}\n${content}`;
        prev.charCount = prev.content.length;
        buffer = '';
        return;
      }
    }
    chunks.push({
      seq: chunks.length,
      heading: bufferHeading || headingStack.filter(Boolean).join(' > ') || '',
      content,
      charCount: content.length,
    });
    // 保留重叠尾部
    const tail = chunkOverlap > 0 ? content.slice(-chunkOverlap) : '';
    buffer = tail;
  };

  const pushText = (text) => {
    const t = text.trim();
    if (!t) return;
    if (!buffer) {
      buffer = t;
    } else if (buffer.length + t.length + 1 <= chunkSize) {
      buffer += `\n${t}`;
    } else {
      // 先尝试整段塞入
      if (t.length <= chunkSize) {
        flush();
        buffer = (buffer ? `${buffer}\n` : '') + t;
      } else {
        flush();
        // 超长段落：句边界切分
        const sentences = splitSentences(t);
        for (const s of sentences) {
          if (buffer.length + s.length + 1 > chunkSize && buffer.length > minChunkSize) flush();
          if (s.length > chunkSize) {
            for (let i = 0; i < s.length; i += chunkSize - chunkOverlap) {
              if (buffer) flush(true);
              buffer = s.slice(i, i + chunkSize);
              flush(true);
            }
          } else {
            buffer = buffer ? `${buffer}${s}` : s;
          }
        }
      }
    }
    if (buffer.length >= chunkSize) flush();
  };

  for (const b of blocks) {
    if (!b || !b.text || !b.text.trim()) continue;
    if (b.type === 'heading') {
      if (buffer.length >= minChunkSize) flush();
      const level = b.level || 1;
      headingStack.length = level - 1;
      headingStack[level - 1] = b.text.trim();
      bufferHeading = headingStack.filter(Boolean).join(' > ');
      // 标题本身也作为上下文拼入正文首行，提升召回
      if (buffer) buffer += `\n${b.text.trim()}`;
      else buffer = b.text.trim();
      continue;
    }
    pushText(b.text);
  }
  // 收尾
  if (buffer.trim()) flush(true);

  // 去掉重叠造成的空块 & 编号重整
  return chunks
    .filter((c) => c.content.replace(/\s/g, '').length >= 10)
    .map((c, i) => ({ ...c, seq: i }));
}

/** 切片 token 估算：中文按字计，英文按 4 字符 ≈ 1 token */
function estimateTokens(text) {
  const s = String(text || '');
  const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length;
  const rest = s.length - cjk;
  return Math.max(1, Math.ceil(cjk + rest / 4));
}

module.exports = { buildChunks, estimateTokens };
