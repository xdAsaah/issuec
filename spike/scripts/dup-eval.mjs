// M0-2 重复检测原型：信号提取 + BM25 检索 + 评估。
// 目的不是做产品级实现，而是回答 H1：BM25 + 结构化信号在真实仓库上能否达到 top3 > 60%。
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const DATA = join(ROOT, 'data');

const issues = JSON.parse(readFileSync(join(DATA, 'issues.json'), 'utf8'));
const clusters = JSON.parse(readFileSync(join(ROOT, 'gt', 'clusters.json'), 'utf8')).clusters;

// ---------- 信号提取 ----------

const STOPWORDS = new Set(
  `a an the and or but if then than that this these those is are was were be been being of to in on at for from with by as it its not no do does did doing have has had i we you they he she my our your their`.split(
    ' '
  )
);

/** 英文分词：小写、去停用词、保留标识符形态 */
function tokenizeEn(text) {
  return (text.toLowerCase().match(/[a-z0-9_$.]+/g) || []).filter(
    (t) => t.length > 1 && !STOPWORDS.has(t)
  );
}

/** 中文按二元组切分，无需词典 */
function tokenizeZh(text) {
  const out = [];
  const segs = text.match(/[\u4e00-\u9fa5]+/g) || [];
  for (const s of segs) {
    if (s.length === 1) out.push(s);
    for (let i = 0; i < s.length - 1; i++) out.push(s.slice(i, i + 2));
  }
  return out;
}

/** 报错栈/异常标识符：信噪比最高的信号 */
function extractErrorSignals(text) {
  const sigs = new Set();
  const re =
    /\b([A-Za-z_$][\w$]*(?:Error|Exception|Panic|Failure))\b|(?:panic:|fatal error:|ENAMETOOLONG|EPERM|EACCES|ETIMEDOUT|ECONNREFUSED)/g;
  let m;
  while ((m = re.exec(text))) sigs.add((m[1] || m[0]).toLowerCase());
  return [...sigs];
}

/** 代码标识符：反引号内内容 + 驼峰/下划线标识符 */
function extractCodeIdentifiers(text) {
  const out = new Set();
  for (const m of text.matchAll(/`([^`\n]{2,60})`/g)) {
    const v = m[1].trim();
    if (/^[\w$.:/\\-]+$/.test(v)) out.add(v.toLowerCase());
  }
  for (const m of text.matchAll(/\b([a-z]+[A-Z][\w$]*)\b/g)) out.add(m[1].toLowerCase());
  for (const m of text.matchAll(/\b([a-z]+_[a-z_]+)\b/g)) out.add(m[1].toLowerCase());
  return [...out];
}

/** 版本号 / 提交号 */
function extractVersions(text) {
  const out = new Set();
  for (const m of text.matchAll(/\bv?\d+\.\d+(?:\.\d+)?\b/g)) out.add(m[0].toLowerCase());
  return [...out];
}

/** 文件路径 */
function extractPaths(text) {
  const out = new Set();
  for (const m of text.matchAll(/\b((?:[\w.-]+\/)+[\w.-]+\.[a-z]{2,4})\b/g)) out.add(m[1].toLowerCase());
  return [...out];
}

/**
 * 把 issue 转成加权词袋。
 * 权重来自 SPEC §7.1：标题 3、正文 1、错误栈 5、代码标识符 4、路径 3。
 */
function buildDoc(issue) {
  const title = `${issue.title}`;
  const body = issue.body || '';
  const weights = new Map();
  const add = (tokens, w) => {
    for (const t of tokens) weights.set(t, (weights.get(t) || 0) + w);
  };

  add([...tokenizeEn(title), ...tokenizeZh(title)], 3);
  add([...tokenizeEn(body), ...tokenizeZh(body)], 1);
  add(extractErrorSignals(`${title}\n${body}`), 5);
  add(extractCodeIdentifiers(`${title}\n${body}`), 4);
  add(extractPaths(`${title}\n${body}`), 3);
  add(extractVersions(body), 1);

  return weights;
}

// ---------- BM25 ----------

function buildIndex(docs) {
  const df = new Map();
  let totalLen = 0;
  for (const d of docs) {
    totalLen += d.weights.size;
    for (const t of d.weights.keys()) df.set(t, (df.get(t) || 0) + 1);
  }
  return { df, avgLen: totalLen / docs.length || 1, N: docs.length };
}

const K1 = 1.5;
const B = 0.75;

function bm25(query, doc, index) {
  let score = 0;
  const docLen = doc.weights.size;
  for (const [term, qw] of query) {
    const tf = doc.weights.get(term);
    if (!tf) continue;
    const n = index.df.get(term) || 0;
    const idf = Math.log(1 + (index.N - n + 0.5) / (n + 0.5));
    const denom = tf + K1 * (1 - B + (B * docLen) / index.avgLen);
    score += qw * idf * ((tf * (K1 + 1)) / denom);
  }
  return score;
}

// ---------- 评估 ----------

const docs = issues.map((i) => ({ number: i.number, weights: buildDoc(i) }));
const byNumber = new Map(docs.map((d) => [d.number, d]));
const index = buildIndex(docs);

// 评估集：每个簇内的 issue 都是查询，正例为同簇其他成员
const evalItems = [];
for (const c of clusters) {
  for (const m of c.members) {
    const positives = c.members.filter((x) => x !== m);
    if (byNumber.has(m)) evalItems.push({ query: m, positives, cluster: c.id, type: c.type });
  }
}

let hit1 = 0;
let hit3 = 0;
let hit5 = 0;
let mrr = 0;
const details = [];

for (const item of evalItems) {
  const q = byNumber.get(item.query).weights;
  const scored = docs
    .filter((d) => d.number !== item.query)
    .map((d) => ({ number: d.number, score: bm25(q, d, index) }))
    .sort((a, b) => b.score - a.score);

  const top5 = scored.slice(0, 5).map((s) => s.number);
  const top3 = top5.slice(0, 3);
  const rank = top5.findIndex((n) => item.positives.includes(n));

  if (item.positives.includes(top5[0])) hit1++;
  if (top3.some((n) => item.positives.includes(n))) hit3++;
  if (rank >= 0) hit5++;
  if (rank >= 0) mrr += 1 / (rank + 1);

  details.push({
    query: item.query,
    cluster: item.cluster,
    positives: item.positives,
    top5: top5.map((n, i) => ({ number: n, score: Number(scored[i].score.toFixed(2)) })),
    rank: rank < 0 ? null : rank + 1,
  });
}

const n = evalItems.length;

// ---------- 分簇拆解 ----------
const perCluster = {};
for (const d of details) {
  const c = clusters.find((x) => x.id === d.cluster);
  perCluster[c.id] = perCluster[c.id] || {
    topic: c.topic,
    type: c.type,
    size: c.members.length,
    queries: 0,
    hit3: 0,
  };
  perCluster[c.id].queries++;
  if (d.rank !== null && d.rank <= 3) perCluster[c.id].hit3++;
}
for (const v of Object.values(perCluster)) {
  v.hit3Rate = +(v.hit3 / v.queries).toFixed(3);
}

// ---------- 基线对照 ----------
// 基线 1：只用标题分词（不加错误栈/标识符/路径权重）
function buildTitleOnlyDoc(issue) {
  const w = new Map();
  for (const t of [...tokenizeEn(issue.title), ...tokenizeZh(issue.title)]) w.set(t, 1);
  return w;
}
const titleDocs = issues.map((i) => ({ number: i.number, weights: buildTitleOnlyDoc(i) }));
const titleIndex = buildIndex(titleDocs);
const titleByNumber = new Map(titleDocs.map((d) => [d.number, d]));

let titleHit3 = 0;
for (const item of evalItems) {
  const q = titleByNumber.get(item.query).weights;
  const top3 = titleDocs
    .filter((d) => d.number !== item.query)
    .map((d) => ({ number: d.number, score: bm25(q, d, titleIndex) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((s) => s.number);
  if (top3.some((x) => item.positives.includes(x))) titleHit3++;
}

// 基线 2：随机基线期望值 = 1 - (1 - k/(N-1))^p 的近似，此处直接蒙特卡洛
function randomHit3Rate(trials = 2000) {
  let hits = 0;
  for (const item of evalItems) {
    for (let t = 0; t < trials / evalItems.length; t++) {
      const pool = docs.filter((d) => d.number !== item.query).map((d) => d.number);
      const pick = new Set();
      while (pick.size < 3) pick.add(pool[Math.floor(Math.random() * pool.length)]);
      if ([...pick].some((x) => item.positives.includes(x))) hits++;
    }
  }
  return hits / trials;
}

// ---------- 覆盖率说明 ----------
const clusteredIssues = new Set(clusters.flatMap((c) => c.members));
const uncovered = issues.filter((i) => !clusteredIssues.has(i.number)).length;

const report = {
  repo: 'KKKKhazix/agent-autoloop',
  corpusSize: issues.length,
  evalCount: n,
  metrics: {
    hit1: +(hit1 / n).toFixed(3),
    hit3: +(hit3 / n).toFixed(3),
    hit5: +(hit5 / n).toFixed(3),
    mrr: +(mrr / n).toFixed(3),
  },
  baselines: {
    titleOnlyHit3: +(titleHit3 / n).toFixed(3),
    randomHit3: +randomHit3Rate().toFixed(3),
  },
  threshold: { hit3Target: 0.6, pass: hit3 / n > 0.6 },
  coverage: {
    clusteredIssues: clusteredIssues.size,
    unclusteredIssues: uncovered,
    note: '评估集只覆盖有簇归属的 issue；未入簇的 issue 无 ground truth，因此本指标不衡量误报（false positive）。',
  },
  perCluster,
  details,
};

writeFileSync(join(DATA, 'dup-eval-result.json'), JSON.stringify(report, null, 2), 'utf8');

console.log(`语料 ${issues.length} 条 issue，评估查询 ${n} 条（覆盖 ${clusteredIssues.size} 条，未标注 ${uncovered} 条）`);
console.log(
  `加权 BM25  hit@1 ${report.metrics.hit1}  hit@3 ${report.metrics.hit3}  hit@5 ${report.metrics.hit5}  MRR ${report.metrics.mrr}`
);
console.log(`基线：仅标题 hit@3 ${report.baselines.titleOnlyHit3}   随机 hit@3 ${report.baselines.randomHit3}`);
console.log(`H1 门禁（hit@3 > 0.6）: ${report.threshold.pass ? 'PASS' : 'FAIL'}`);
console.log('\n分簇命中率：');
for (const [id, v] of Object.entries(perCluster).sort((a, b) => a[1].hit3Rate - b[1].hit3Rate)) {
  console.log(`  ${id} ${v.hit3Rate.toFixed(2)} (${v.hit3}/${v.queries}) ${v.type.padEnd(9)} ${v.topic}`);
}
console.log('\n未命中（rank=null 或 >3）的查询：');
for (const d of details) {
  if (d.rank === null || d.rank > 3) {
    console.log(
      `  #${d.query} [${d.cluster}] 正例 ${d.positives.join(',')} → top5 ${d.top5
        .map((t) => `#${t.number}(${t.score})`)
        .join(' ')}`
    );
  }
}
