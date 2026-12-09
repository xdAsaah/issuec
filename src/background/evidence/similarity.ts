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

/**
 * 作者是否已给出解决方案 / 变通办法（ADR-036）。
 *
 * 只提取「有没有、在哪一段」，不判断类型——类型仍由模型决定（ADR-028）。
 *
 * 关键区分「已给方案」和「已自行解决」：
 * - 已给方案（#463 前半）：作者提出「可以加 ANALYZE」→ 问题仍在，仍应按问题判
 * - 已自行解决（#463 结尾）：「我们的插件也已经改成…不再依赖执行计划」
 *   → 问题对作者已消失，剩下的是「要不要做这个改进」，属 feature/讨论
 *
 * 为什么需要这个信号：实测 #463 正文里两种表述都有，只看「建议」会误判方向。
 * 把「已自行解决」单独标出来，模型才能判断问题是否还存在。
 */
export function extractProposedSolution(text: string): {
  found: boolean;
  excerpt: string;
  /** 作者是否已自行绕过/解决（问题对作者不再存在） */
  alreadyResolved: boolean;
} {
  // 常见「我建议 / 已尝试 / workaround」表述，中英文
  const re =
    /(建议|希望|可以(?:改|用|试)|应该(?:改|用)|改成|改为|新增|增加一个|已尝试|已经改|变通|临时方案|绕过|workaround|suggest(?:ed)?|propose[sd]?|should be|would be better|fix(?:ed)? by|already (?:changed|worked around))/i;
  const m = re.exec(text);
  if (!m) return { found: false, excerpt: '', alreadyResolved: false };
  const start = Math.max(0, (m.index ?? 0) - 40);
  const excerpt = text.slice(start, Math.min(text.length, (m.index ?? 0) + 160)).replace(/\s+/g, ' ');

  // 「我们已经改成 / 已自行绕过 / 本地打了补丁」这类表述 = 问题对作者已不存在
  const resolvedRe =
    /(我们(?:这边|的插件)?(?:也)?已经(?:改成|改用|绕过|修复|解决)|已自行(?:绕过|解决|修复)|本地(?:已经)?(?:改|打补丁|绕过)|we(?:'ve| have) (?:already )?(?:changed|worked around|fixed|patched))/i;
  return { found: true, excerpt, alreadyResolved: resolvedRe.test(text) };
}

/**
 * 评论里是否已有人认领 / 提了 PR（ADR-041）。
 *
 * 为什么需要：实测 95 条真实 issue 里有 6 条的评论明确写着
 * 「我想接手提 PR」「Working on it」「Opened #329 for this」，
 * 但 assignees 是空的、timelineItems 也没抓到关联 PR——
 * 于是 inProgress 判定为 false，插件照样给「下一步：修复 xxx」。
 * 用户照着做就是和正在做的人撞车。
 *
 * 只做文本提取，不做「谁在做」的推断：返回是否命中 + 命中的评论片段，
 * 让用户自己确认（评论作者可能只是表达意向，不一定真在写）。
 */
export function detectClaimInComments(
  comments: { author: string | null; body: string }[]
): { claimed: boolean; reason: string } {
  // 「我想接手 / 我来做 / 正在修 / 提了 PR / Working on it / Taking this one」
  //
  // 刻意不用裸 `on it`：它太宽（"rely on it"、"agree on it" 都会命中）。
  // 只用带动作语义的完整短语，宁可漏判也不要误伤。
  const claimRe =
    /(我想接手|我来做|我来处理|正在修|已在修|提了\s*PR|已经提\s*PR|已提交\s*PR|开了\s*PR|opened\s+#\d+|working on it|taking this|i'?ll take|i'?d like to work|i am working|i'm working|assign me)/i;
  for (const c of comments) {
    const body = c.body ?? '';
    const m = claimRe.exec(body);
    if (!m) continue;
    const who = c.author ? `@${c.author}` : '有人';
    return {
      claimed: true,
      reason: `评论里${who}表示已在处理`,
    };
  }
  return { claimed: false, reason: '' };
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
