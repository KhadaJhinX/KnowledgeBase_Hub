'use strict';
/**
 * 提示词编排与答案生成（Composer）
 *  - buildPrompt   ：为远端大模型编排严谨的 RAG 提示词（严格约束「仅依据授权资料作答」）
 *  - buildLocalAnswer：内置抽取式生成器，在无外部大模型时产出结构化的可读答案
 *  - buildDeniedNotice：权限受限提示块
 */
const { tokenize, isStopword, splitSentences } = require('../utils');
const embedder = require('./embedder');

const SYSTEM_PROMPT = `你是企业知识库智能助手「知源」。你必须严格遵守以下铁律：

1. 只能依据【已授权知识片段】作答，严禁编造、严禁引入外部常识之外的事实性结论。
2. 若已授权片段不足以回答，必须明确说明"现有授权资料不足"，并给出可执行的建议（如联系知识管理员补充文档）。
3. 严禁推测、复述或暗示任何【未授权知识单元】的具体内容，即使你从上下文猜测到答案也不得输出。
4. 引用资料时使用 [1][2] 编号标记，编号必须与【已授权知识片段】一致。
5. 输出使用简体中文 Markdown：结论先行，要点分条，必要时用表格呈现标准/额度类信息。
6. 涉及金额、比例、时效等关键数据时保持与原文完全一致，不得四舍五入或改写单位。`;

function buildPrompt({ question, hits, denied, history, user, faq }) {
  const ctx = hits.map((h, i) => {
    const heading = h.heading ? `（章节：${h.heading}）` : '';
    return `【片段 ${i + 1}】《${h.documentTitle}》${heading}\n${h.content}`;
  }).join('\n\n---\n\n');

  const historyText = (history || [])
    .slice(-6)
    .map((m) => `${m.role === 'user' ? '用户' : '助手'}：${String(m.content).slice(0, 300)}`)
    .join('\n');

  const userBlock = [
    `【当前用户】${user?.displayName || '未知'}｜部门：${user?.departmentName || '未分配'}｜角色：${(user?.roleNames || []).join('、') || '无'}`,
    historyText ? `【最近对话】\n${historyText}` : '',
    faq ? `【FAQ 标准应答参考】\n${faq.answer}` : '',
    `【已授权知识片段】\n${ctx || '（无）'}`,
    denied?.length ? `【权限拦截说明】本次召回中有 ${denied.length} 个知识单元因数据权限不可访问，回答中禁止出现其任何内容。` : '',
    `【用户提问】${question}`,
  ].filter(Boolean).join('\n\n');

  return {
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: userBlock },
    ],
    systemPrompt: SYSTEM_PROMPT,
    userBlock,
  };
}

// ------------------------------------------------------------ 本地抽取式生成
const TABLE_HINT = /^\s*\|.*\|\s*$/;

function collectTableBlocks(hits) {
  const tables = [];
  for (const h of hits) {
    const lines = String(h.content).split('\n');
    let buf = [];
    const flush = () => {
      if (buf.length >= 3) tables.push({ doc: h.documentTitle, lines: buf.slice() });
      buf = [];
    };
    for (const line of lines) {
      if (TABLE_HINT.test(line)) buf.push(line.trim());
      else flush();
    }
    flush();
  }
  // 去重（同一表格可能在多个切片重复出现）
  const seen = new Set();
  return tables.filter((t) => {
    const key = t.lines.join('|').slice(0, 120);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * 句子级相关性打分
 *  - 命中查询词的 IDF 加权覆盖率为主，词长加成抑制单字噪声
 *  - 聚焦词（高 IDF 长词）命中作为排序加成，而非硬性门槛
 *    （中文二元切分会产出「品破/鲜食」这类跨词边界碎片，硬过滤会误杀有效句子）
 */
function scoreSentence(sentence, queryTerms, idfMap, focusTerms = new Set()) {
  if (!sentence || sentence.length < 6) return { score: 0, hits: 0, focus: 0 };
  const toks = tokenize(sentence).filter((t) => !isStopword(t));
  if (!toks.length) return { score: 0, hits: 0, focus: 0 };
  const set = new Set(toks);
  let hit = 0;
  let hitTerms = 0;
  let focusHits = 0;
  let total = 0;
  for (const q of queryTerms) {
    const w = idfMap.get(q) || 1;
    total += w;
    if (set.has(q)) {
      // 多字词更像真实语义单元，单字命中打折
      hit += w * (q.length > 1 ? 1.25 : 0.8);
      hitTerms++;
      if (focusTerms.has(q)) focusHits++;
    }
  }
  const coverage = total ? hit / total : 0;
  const density = hit / Math.sqrt(toks.length);
  const lenPenalty = 1 / (1 + Math.max(0, sentence.length - 220) / 400);
  // 内容过短且仅命中 1 个查询词的句子多为标题/表格碎片，降权处理
  const fragPenalty = sentence.replace(/\s/g, '').length < 16 && hitTerms <= 1 ? 0.35 : 1;
  const focusBonus = 1 + Math.min(0.35, focusHits * 0.12);
  return {
    score: (coverage * 2.4 + density * 0.5) * lenPenalty * fragPenalty * focusBonus,
    hits: hitTerms,
    focus: focusHits,
  };
}

/** 去掉句子开头的列表/条款编号，输出更接近叙述性答复 */
function stripListMarker(s) {
  return String(s)
    .replace(/^\s*\d+\s*[.、)）]\s*/, '')
    .replace(/^\s*[（(]\s*\d+\s*[)）]\s*/, '')
    .replace(/^\s*第[一二三四五六七八九十百千零〇\d]+[条章节]\s*/, '')
    .trim();
}

function tokenOverlapRatio(a, b) {
  const sa = new Set(tokenize(a));
  const sb = new Set(tokenize(b));
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  return inter / Math.min(sa.size, sb.size);
}

function isNoiseSentence(s) {
  const t = s.trim();
  if (!t) return true;
  if (/^[\s|:：\-—_=*#.·]+$/.test(t)) return true;
  if (/^(附则|目录|修订记录|版本|生效日期|签署|盖章)[\s:：]/.test(t) && t.length < 24) return true;
  if (TABLE_HINT.test(t)) return true;
  if (isHeadingLike(t)) return true;
  // 断句残片：以收尾类标点开头（表格单元/折行断裂产生）
  if (/^[，。、；：）)】》"”]/.test(t)) return true;
  if (/ \/ /.test(t)) return true;
  return false;
}

/** 章节标题行：如「三、生鲜食品破损如何申请退款（标准流程）」「第二章 薪酬结构」 */
function isHeadingLike(t) {
  if (t.length > 40) return false;
  if (/^[#\s]*[一二三四五六七八九十\d]+[、.．]/.test(t)) return true;
  if (/^第[一二三四五六七八九十百千零〇\d]+[章节条款]/.test(t)) return true;
  if (/^[#\s]*[（(][一二三四五六七八九十\d]+[)）]/.test(t)) return true;
  // 无标点的短句（多为抽出的标题或眉批）
  if (t.length <= 16 && !/[，。！？；：、,.]/.test(t)) return true;
  return false;
}

/**
 * 生成结构化答案
 * @returns {{markdown:string, blocks:object}}
 */
function buildLocalAnswer({ question, hits, denied, user, faq, history }) {
  if (!hits || !hits.length) {
    return {
      markdown: [
        '很抱歉，**当前知识库中没有检索到与您问题匹配的授权资料**。',
        '',
        '您可以尝试：',
        '1. 换用更具体的业务关键词重新提问（例如带上制度名称、业务环节）；',
        '2. 确认该制度是否已由知识管理员导入知识库；',
        '3. 联系所在部门的知识管理员补充对应文档。',
        '',
        '> 本次提问已自动记入「知识缺口清单」，知识管理员将据此评估补充文档。',
      ].join('\n'),
      blocks: { sections: [] },
    };
  }

  const queryTerms = [...new Set(tokenize(question).filter((t) => !isStopword(t)))];
  const idfMap = new Map(queryTerms.map((t) => [t, embedder.idf(t)]));
  // 只保留语料中真实存在的查询词参与加权：不在库中的词 IDF 虚高，会稀释全部句子的覆盖率
  const presentTerms = queryTerms
    .filter((t) => embedder.dfOf(t) > 0)
    .sort((a, b) => (idfMap.get(b) || 0) - (idfMap.get(a) || 0));
  // 聚焦词：IDF 最高的 3 个实词。句子必须命中至少一个聚焦词，避免仅靠泛化词入选
  const focusTerms = new Set(presentTerms.slice(0, 3));

  // 1) 句池 + 打分
  const buildPool = () => {
    const out = [];
    const minHitTerms = queryTerms.length >= 3 ? 2 : 1;
    hits.forEach((h, hi) => {
      const rankBoost = 1 + (hits.length - hi) * 0.03;
      for (const s of splitSentences(h.content)) {
        if (isNoiseSentence(s)) continue;
        const { score: sc, hits: ht } = scoreSentence(s, presentTerms.length ? presentTerms : queryTerms, idfMap, focusTerms);
        if (sc <= 0.05 || ht < minHitTerms) continue;
        out.push({ text: stripListMarker(s), score: sc * rankBoost, hitTerms: ht, hitIndex: hi, doc: h.documentTitle, heading: h.heading });
      }
    });
    out.sort((a, b) => b.score - a.score);
    return out;
  };
  const pool = buildPool();

  // 2) 去重选取
  const picked = [];
  for (const cand of pool) {
    if (picked.length >= 7) break;
    const dup = picked.some((p) => tokenOverlapRatio(p.text, cand.text) > 0.62);
    if (dup) continue;
    picked.push(cand);
  }

  // 3) 段落组织
  const primaryDocs = [...new Set(hits.map((h) => h.documentTitle))].slice(0, 3);
  const lines = [];
  if (faq) {
    lines.push(`根据已发布的 FAQ 标准应答，为您解答：`, '');
    lines.push(faq.answer, '');
  } else {
    lines.push(
      `已从知识库中检索到 ${hits.length} 个**您有权访问**的知识单元，结合${primaryDocs.map((t) => `《${t}》`).join('、')}为您整理如下：`,
      ''
    );
  }

  if (picked.length) {
    lines.push('**核心结论**', '');
    const conclusions = picked.slice(0, 3);
    for (const c of conclusions) {
      lines.push(`- ${trimEnd(c.text)} [${c.hitIndex + 1}]`);
    }
    lines.push('');
  }

  const rest = picked.slice(3);
  if (rest.length) {
    lines.push('**详细说明**', '');
    rest.forEach((r, i) => {
      lines.push(`${i + 1}. ${trimEnd(r.text)} [${r.hitIndex + 1}]`);
    });
    lines.push('');
  }

  // 4) 表格增强（额度/标准类信息）
  const tables = collectTableBlocks(hits).slice(0, 2);
  if (tables.length) {
    lines.push('**关键标准速查**', '');
    for (const t of tables) {
      const rows = t.lines.filter((l) => !/^\s*\|[\s:|-]+\|\s*$/.test(l));
      lines.push(`> 来源：《${t.doc}》`);
      lines.push('');
      lines.push(rows.join('\n'));
      lines.push('');
    }
  }

  // 5) 多轮上下文衔接
  if (history && history.length && picked.length) {
    const prevQ = [...history].reverse().find((m) => m.role === 'user');
    if (prevQ && prevQ.content && question.length < 18) {
      lines.unshift(`（承接上一轮关于「${String(prevQ.content).slice(0, 24)}」的提问）`, '');
    }
  }

  // 6) 权限受限提示
  if (denied && denied.length) {
    lines.push(buildDeniedNotice(denied));
  }

  if (!picked.length) {
    lines.push(
      '检索到的授权资料与您的提问相关性偏低，暂时无法给出确切结论。',
      '',
      '> 该问题已记入知识缺口清单，建议知识管理员补充对应文档后再次提问。'
    );
    if (denied && denied.length) lines.push(buildDeniedNotice(denied));
  }

  return { markdown: lines.join('\n').trim(), blocks: { conclusions: picked.length, tables: tables.length } };
}

function trimEnd(s) {
  return String(s).replace(/\s+/g, ' ').trim();
}

/** 权限缺失安全提示气泡 */
function buildDeniedNotice(denied) {
  const titles = [...new Set(denied.map((d) => d.documentTitle).filter(Boolean))];
  const list = titles.length ? `涉及知识单元：${titles.map((t) => `《${t}》`).join('、')}` : '涉及受限知识单元';
  return [
    '',
    `> ⚠️ **权限提示**：检测到 ${denied.length} 条与您提问相关的参考资料，但您当前所属**部门 / 角色无权查阅**该内容。`,
    `> `,
    `> ${list}。`,
    `> 相关内容已按四维数据权限规则（全局 / 部门 / 角色 / 个人）强制过滤，**不会出现在回答中**。如需查阅，请联系知识管理员申请授权。`,
  ].join('\n');
}

/** 生成引用溯源卡片 */
function buildCitations(hits, denied) {
  const allowed = hits.map((h, i) => ({
    index: i + 1,
    kind: 'allowed',
    chunkId: h.chunkId,
    documentId: h.documentId,
    documentTitle: h.documentTitle,
    documentCode: h.documentCode,
    category: h.category,
    heading: h.heading,
    score: h.score,
    relevance: h.relevance,
    vectorScore: h.vectorScore,
    keywordScore: h.keywordScore,
    keywordCoverage: h.keywordCoverage,
    excerpt: String(h.content).replace(/\s+/g, ' ').slice(0, 120),
    aclReason: h.aclReason || '',
  }));
  const blocked = denied.map((d, i) => ({
    index: i + 1,
    kind: 'denied',
    chunkId: d.chunkId,
    documentId: d.documentId,
    documentTitle: d.documentTitle,
    documentCode: d.documentCode,
    category: d.category,
    heading: d.heading,
    score: d.score,
    aclReason: d.aclReason || '',
    excerpt: null, // 未授权内容零泄漏：不返回任何正文
  }));
  return { allowed, blocked };
}

module.exports = { buildPrompt, buildLocalAnswer, buildDeniedNotice, buildCitations, SYSTEM_PROMPT };
