'use strict';
/** 通用工具：ID、时间、口令散列、JWT(HS256)、文本工具 */

const crypto = require('node:crypto');
const config = require('../config');

// ---------- ID / 时间 ----------
const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';
function uid(prefix = '', len = 12) {
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return prefix ? `${prefix}_${out}` : out;
}
const nowIso = () => new Date().toISOString();
const dayKey = (d = new Date()) => new Date(d).toISOString().slice(0, 10);

// ---------- 口令 ----------
function hashPassword(plain, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(plain), salt, 64).toString('hex');
  return { salt, hash };
}
function verifyPassword(plain, salt, hash) {
  if (!salt || !hash) return false;
  const calc = crypto.scryptSync(String(plain), salt, 64).toString('hex');
  const a = Buffer.from(calc, 'hex');
  const b = Buffer.from(hash, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// ---------- JWT (HS256，零依赖实现) ----------
const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlDecode = (str) => Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');

function signToken(payload, expiresInSec = config.JWT.expiresInSec) {
  const header = { alg: 'HS256', typ: 'JWT' };
  const iat = Math.floor(Date.now() / 1000);
  const body = { ...payload, iss: config.JWT.issuer, iat, exp: iat + expiresInSec };
  const p1 = b64url(JSON.stringify(header));
  const p2 = b64url(JSON.stringify(body));
  const sig = crypto.createHmac('sha256', config.JWT.secret).update(`${p1}.${p2}`).digest();
  return `${p1}.${p2}.${b64url(sig)}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [p1, p2, p3] = parts;
  const expect = crypto.createHmac('sha256', config.JWT.secret).update(`${p1}.${p2}`).digest();
  const got = Buffer.from(p3.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (expect.length !== got.length || !crypto.timingSafeEqual(expect, got)) return null;
  let body;
  try {
    body = JSON.parse(b64urlDecode(p2));
  } catch {
    return null;
  }
  if (!body.exp || body.exp < Math.floor(Date.now() / 1000)) return null;
  return body;
}

// ---------- 文本 ----------
const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const LATIN_NUM = /[a-zA-Z0-9_]+/;

/**
 * 中英混合分词：
 * - 中文：单字 + 相邻二元组（保证召回率，无需词典）
 * - 英文/数字：按词切分并小写
 */
function tokenize(text) {
  const tokens = [];
  if (!text) return tokens;
  const clean = String(text).toLowerCase();
  let buf = '';
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (CJK.test(ch)) {
      if (buf) { tokens.push(buf); buf = ''; }
      tokens.push(ch);
      const next = clean[i + 1];
      if (next && CJK.test(next)) tokens.push(ch + next);
    } else if (LATIN_NUM.test(ch)) {
      buf += ch;
    } else {
      if (buf) { tokens.push(buf); buf = ''; }
    }
  }
  if (buf) tokens.push(buf);
  return tokens.filter((t) => t.length > 0 && t.length <= 24);
}

/**
 * 停用词表
 * 除常见虚词外，特别收录「疑问泛化词」（怎么/如何/多少/是否…）。
 * 原因：在小规模语料中这类词出现频次低、IDF 反而偏高，
 * 若不剔除会主导相似度计算，导致语义无关的提问互相误判为同一簇。
 */
const STOPWORDS = new Set([
  '的', '了', '是', '在', '我', '有', '和', '就', '不', '人', '都', '一', '一个', '上', '也', '很', '到', '说', '要', '去', '你', '会', '着', '没有', '看', '好', '自己', '这', '那', '之', '与', '及', '或', '为', '以', '而', '则', '其', '该', '所', '等', '把', '被', '让', '给', '对', '从', '向', '于', '并', '但', '还', '再', '又', '才', '就是', '什么', '怎么', '怎样', '咋',
  '如何', '为何', '哪些', '哪个', '哪里', '多少', '多久', '几年', '几天', '几位', '是否', '能否', '有无', '有没有', '可以', '可否', '可不可以', '需要', '须要', '应该', '应当', '必须', '要求', '请问', '麻烦', '帮我', '一下', '一下下', '吗', '呢', '吧', '啊', '呀', '哦',
  'the', 'a', 'an', 'of', 'to', 'is', 'are', 'and', 'or', 'in', 'on', 'for', 'how', 'what', 'when', 'where', 'which', 'who', 'many', 'much',
]);
const isStopword = (t) => STOPWORDS.has(t);

/** 文本归一化：统一换行、去零宽字符、合并空白 */
function normalizeText(raw) {
  return String(raw || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200b-\u200f\ufeff]/g, '')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 依据标点切句，用于抽取式生成器与聚类展示 */
function splitSentences(text) {
  return String(text || '')
    .split(/(?<=[。！？；!?;\n])/)
    .map((s) => s.trim())
    .filter((s) => s.length > 1);
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const round = (v, n = 4) => Number(Number(v).toFixed(n));
const safeJsonParse = (str, fallback = null) => {
  try { return JSON.parse(str); } catch { return fallback; }
};

module.exports = {
  uid, nowIso, dayKey,
  hashPassword, verifyPassword,
  signToken, verifyToken,
  tokenize, isStopword, normalizeText, splitSentences,
  clamp, round, safeJsonParse,
};
