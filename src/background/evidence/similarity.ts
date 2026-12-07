// 文本信号提取与 BM25 打分（SPEC §7.1，算法已在 M0 验证）。
//
// 纯函数、无网络，可完整单测。M0 实测：单仓库 hit@3 = 0.80，
// 但仅标题基线已达 0.72——加权主要提升长尾，不能夸大其作用（见 spike-report §1.3）。

const STOPWORDS = new Set(
  `a an the and or but if then than that this these those is are was were be been being of to in on at for from with by as it its not no do does did doing have has had i we you they he she my our your their`.split(
    ' '
  )
);

/** 英文分词：小写、去停用词、保留标识符形态 */
export function tokenizeEn(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9_$.]+/g) ?? []).filter(
    (t) => t.length > 1 && !STOPWORDS.has(t)
  );
}

/** 中文按二元组切分，无需词典 */
export function tokenizeZh(text: string): string[] {
  const out: string[] = [];
  const segs = text.match(/[\u4e00-\u9fa5]+/g) ?? [];
  for (const s of segs) {
    if (s.length === 1) out.push(s);
    for (let i = 0; i < s.length - 1; i++) out.push(s.slice(i, i + 2));
  }
  return out;
}

/** 报错栈 / 异常标识符：信噪比最高的信号 */
export function extractErrorSignals(text: string): string[] {
  const sigs = new Set<string>();
  const re =
    /\b([A-Za-z_$][\w$]*(?:Error|Exception|Panic|Failure))\b|(?:panic:|fatal error:|ENAMETOOLONG|EPERM|EACCES|ETIMEDOUT|ECONNREFUSED)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) sigs.add((m[1] ?? m[0]).toLowerCase());
  return [...sigs];
}

/** 代码标识符：反引号内内容 + 驼峰 / 下划线标识符 */
export function extractCodeIdentifiers(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/`([^`\n]{2,60})`/g)) {
    const v = (m[1] ?? '').trim();
    if (/^[\w$.:/\\-]+$/.test(v)) out.add(v.toLowerCase());
  }
  for (const m of text.matchAll(/\b([a-z]+[A-Z][\w$]*)\b/g)) out.add((m[1] ?? '').toLowerCase());
  for (const m of text.matchAll(/\b([a-z]+_[a-z_]+)\b/g)) out.add((m[1] ?? '').toLowerCase());
  return [...out];
}

/** 文件路径 */
export function extractPaths(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\b((?:[\w.-]+\/)+[\w.-]+\.[a-z]{2,4})\b/g)) {
    out.add((m[1] ?? '').toLowerCase());
  }
  return [...out];
}

export type WeightedDoc = Map<string, number>;

export interface DocInput {
  title: string;
  body: string;
}

/**
 * 加权词袋。权重依据 SPEC §7.1：标题 3、正文 1、错误栈 5、标识符 4、路径 3。
 */
export function buildWeightedDoc(input: DocInput): WeightedDoc {
  const weights: WeightedDoc = new Map();
  const add = (tokens: string[], w: number) => {
    for (const t of tokens) weights.set(t, (weights.get(t) ?? 0) + w);
  };
  const all = `${input.title}\n${input.body}`;

  add([...tokenizeEn(input.title), ...tokenizeZh(input.title)], 3);
  add([...tokenizeEn(input.body), ...tokenizeZh(input.body)], 1);
  add(extractErrorSignals(all), 5);
  add(extractCodeIdentifiers(all), 4);
  add(extractPaths(all), 3);

  return weights;
}

export interface Bm25Index {
  df: Map<string, number>;
  avgLen: number;
  size: number;
}

export function buildIndex(docs: WeightedDoc[]): Bm25Index {
  const df = new Map<string, number>();
  let totalLen = 0;
  for (const d of docs) {
    totalLen += d.size;
    for (const t of d.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  }
  return { df, avgLen: docs.length ? totalLen / docs.length : 1, size: docs.length };
}

const K1 = 1.5;
const B = 0.75;

export function bm25Score(query: WeightedDoc, doc: WeightedDoc, index: Bm25Index): number {
  let score = 0;
  const docLen = doc.size;
  for (const [term, qw] of query) {
    const tf = doc.get(term);
    if (!tf) continue;
    const n = index.df.get(term) ?? 0;
    const idf = Math.log(1 + (index.size - n + 0.5) / (n + 0.5));
    const denom = tf + K1 * (1 - B + (B * docLen) / index.avgLen);
    score += qw * idf * ((tf * (K1 + 1)) / denom);
  }
  return score;
}

/**
 * 把 BM25 原始分归一化到 0-1。
 *
 * 做法：以「该 query 对自身文档的分数」为上界近似。这不是严格余弦相似度，
 * 但能给出跨 query 可比的相对值，且无需额外一次全库扫描。
 */
export function normalizeScore(raw: number, selfScore: number): number {
  if (selfScore <= 0) return 0;
  return Math.min(1, raw / selfScore);
}

/**
 * 从标题与正文中提取用于 GitHub Search 的关键词串（SPEC §7.1 第 2 阶段）。
 *
 * 关键教训（真实 issue #348 / #360 暴露）：多个带引号的精确短语用空格连接时，
 * GitHub 按 **AND** 处理，任意一项不匹配整条查询就返回 0 条。
 * 同簇 issue 往往文件名不同（`worker/agents.ts` vs `plugins/delivery/review.ts`），
 * 用 AND 连接路径必然互相召回不到，重复检测形同虚设。
 *
 * 因此改为 **OR** 连接，并且：
 * - 报错信号优先（信噪比最高），但最多 3 个，避免查询过长
 * - 路径其次，同样用 OR
 * - 最后用标题里的实词兜底（去掉 `in:title` 这类限定，GitHub 默认搜标题+正文）
 */
export function buildSearchQuery(input: DocInput): string {
  const text = `${input.title}\n${input.body}`;

  const errors = extractErrorSignals(text).slice(0, 3);
  if (errors.length) return errors.map((e) => `"${e}"`).join(' OR ');

  const paths = extractPaths(text).slice(0, 3);
  if (paths.length) return paths.map((p) => `"${p}"`).join(' OR ');

  const words = tokenizeEn(input.title)
    .filter((w) => w.length > 3)
    .slice(0, 4);
  // 无引号，让 GitHub 按词匹配；用 OR 提升召回，再靠本地 BM25 精排
  return words.join(' OR ');
}
