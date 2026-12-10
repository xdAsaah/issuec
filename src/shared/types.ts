// 领域类型与运行时校验（契约层，冻结后变更需走 ADR）。
//
// 设计取舍：以 Zod schema 为单一事实来源，TS 类型由 z.infer 导出。
// 理由——SPEC §5.1 要求「Zod 与运行时双重校验」，若手写 interface 再手写 schema，
// 两份定义必然漂移；单源可让编译器与运行时共用同一份约束。
import { z } from 'zod';

import { BODY_MIN_LENGTH, SCHEMA_VERSION } from './constants';

// ---------- 基础枚举 ----------

export const IssueTypeSchema = z.enum([
  'bug',
  'feature',
  'question',
  'docs',
  'security',
  'other',
]);
export type IssueType = z.infer<typeof IssueTypeSchema>;

/** issue 的唯一标识。跨进程传递时以 `owner/repo#number` 作为缓存键。 */
export const IssueKeySchema = z.object({
  owner: z.string().min(1),
  repo: z.string().min(1),
  number: z.number().int().positive(),
});
export type IssueKey = z.infer<typeof IssueKeySchema>;

export function issueKeyToString(key: IssueKey): string {
  return `${key.owner}/${key.repo}#${key.number}`;
}

// ---------- 证据 ----------

/** 证据来源类型。每条建议都必须能追溯到其中之一（SPEC §2.1 铁律 2）。 */
export const EvidenceKindSchema = z.enum([
  'issue',
  'pr',
  'file',
  'codeowners',
  'comment',
  'template',
]);
export type EvidenceKind = z.infer<typeof EvidenceKindSchema>;

export const EvidenceSchema = z.object({
  /** 卡内唯一 id，被 SuggestedAction / OwnerSuggestion 引用 */
  id: z.string().min(1),
  kind: EvidenceKindSchema,
  /** 展示文案，如 "CODEOWNERS: src/auth/**" */
  label: z.string().min(1),
  /** 可点击跳转地址 */
  url: z.string().url(),
  /** 原文片段，用于证明；无则不展示 */
  snippet: z.string().optional(),
});
export type Evidence = z.infer<typeof EvidenceSchema>;

// ---------- 重复候选 ----------

export const DuplicateCandidateSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  /** 0-1，归一化后的相似度 */
  similarity: z.number().min(0).max(1),
  /** 一句话相似理由 */
  reason: z.string().min(1),
  state: z.enum(['open', 'closed']),
});
export type DuplicateCandidate = z.infer<typeof DuplicateCandidateSchema>;

// ---------- 信息缺口 ----------

export const GapItemSchema = z.object({
  /** 对应 issue 模板字段名 */
  field: z.string().min(1),
  description: z.string().min(1),
  severity: z.enum(['blocking', 'nice-to-have']),
});
export type GapItem = z.infer<typeof GapItemSchema>;

// ---------- 建议动作 ----------

export const SuggestedActionSchema = z.object({
  kind: z.enum(['label', 'assignee', 'milestone']),
  value: z.string().min(1),
  confidence: z.number().min(0).max(1),
  /** 必须非空——无证据的动作在 sanitize 阶段被丢弃（ADR-008） */
  evidenceIds: z.array(z.string().min(1)).min(1),
});
export type SuggestedAction = z.infer<typeof SuggestedActionSchema>;

export const OwnerSuggestionSchema = z.object({
  login: z.string().min(1),
  /** 命中的模块或路径，如 "src/auth/**" */
  module: z.string().optional(),
  evidenceIds: z.array(z.string().min(1)).min(1),
});
export type OwnerSuggestion = z.infer<typeof OwnerSuggestionSchema>;

// ---------- 规则层分析（喂给模型的本地结论，ADR-026） ----------

/**
 * 本地已算出的分析信号。
 *
 * 存在意义：这些结论规则层本来就算过（类型先验、垃圾信号、报错信号、代码路径），
 * 但此前只用于内部逻辑，从未告诉模型。结果是模型每次从零判断，
 * 出现「规则层已看出是推广贴，模型仍判成 question」这类倒退。
 *
 * 把它显式传给模型，让它在此基础上确认或推翻，而不是重新发现。
 */
export const LocalSignalsSchema = z.object({
  typePrior: z.object({
    type: IssueTypeSchema,
    confidence: z.number().min(0).max(1),
    source: z.enum(['label', 'title', 'none']),
    matched: z.string().nullable(),
  }),
  /** 垃圾信号命中项，仅作参考，最终由模型判断 */
  spamSignals: z.array(z.string()),
  errorSignals: z.array(z.string()),
  paths: z.array(z.string()),
  identifiers: z.array(z.string()),
});
export type LocalSignals = z.infer<typeof LocalSignalsSchema>;

// ---------- 分诊报告（ADR-027） ----------

/**
 * 模型给出的代码位置。
 *
 * `raw` 是模型原始写法（如 `worker/agents.ts:92`），其余字段由本地解析填充。
 * 关键约束：`inIssueText` 为 false 的条目**不得展示**——
 * 实测模型会编造原文中不存在的行号（#21 的 3 个位置有 2 个是编的），
 * 校验不通过就必须丢弃，否则等于把幻觉当证据。
 */
export const CodeLocationSchema = z.object({
  /** 模型原始写法，用于展示与追溯 */
  raw: z.string().min(1),
  /** 解析出的文件路径 */
  path: z.string().min(1),
  /** 解析出的行号；无行号时为 null */
  line: z.number().int().positive().nullable(),
  /** 该位置是否能在 issue 原文中找到（闸①：不过则丢弃） */
  inIssueText: z.boolean(),
  /**
   * 从仓库取回的真实代码行（闸③）。
   * null 表示未取回或取回失败——不阻断展示，但 UI 不展示代码片段。
   */
  code: z.string().nullable(),
});
export type CodeLocation = z.infer<typeof CodeLocationSchema>;

export const SeveritySchema = z.enum(['critical', 'high', 'medium', 'low']);
export type Severity = z.infer<typeof SeveritySchema>;

/**
 * 轻量结论（ADR-034）。
 *
 * 与 `report` 的分工：report 是详情页的完整分析（根因/位置/下一步），
 * 需要额外的模型调用与文件取码，一条要几秒；
 * verdict 只回答列表页最关心的两件事——「多急」「大概是什么事」。
 *
 * 它由**分诊调用**一并产出，不额外花钱，因此列表页可以对整页 30 条都跑，
 * 而 report 只在打开详情页时生成。
 */
export const VerdictSchema = z.object({
  severity: SeveritySchema,
  /** 严重度依据：必须说具体影响面，不得是「影响用户体验」这类空话 */
  severityReason: z.string(),
  /** 一句话结论，给列表页扫读用，不照抄标题 */
  oneLiner: z.string(),
});
export type Verdict = z.infer<typeof VerdictSchema>;

/**
 * 报告式分诊结论（ADR-027）。
 *
 * 与 TriageCard 其余字段的分工：
 * - duplicates / quality / evidence 是 L1 事实，本地算出，模型不参与
 * - report 是 L2 推断，模型生成，UI 必须标注「推断」
 * - report.locations 是 L3 引用，模型产出但经本地校验
 */
export const IssueReportSchema = z.object({
  /** 一句话摘要：这条 issue 在要什么 */
  summary: z.string().min(1),
  /** 根因推断。线索不足时应为「线索不足」，不得强行编造 */
  rootCause: z.string().min(1),
  /** 涉及位置，已过原文校验 */
  locations: z.array(CodeLocationSchema),
  severity: SeveritySchema,
  severityReason: z.string().min(1),
  /** 建议下一步，最多 3 条 */
  nextSteps: z.array(z.string().min(1)).max(3),
});
export type IssueReport = z.infer<typeof IssueReportSchema>;

// ---------- 质量评分 ----------

export const QualityDeductionSchema = z.object({
  reason: z.string().min(1),
  /** 正数，表示扣掉多少分 */
  points: z.number().int().positive(),
});
export type QualityDeduction = z.infer<typeof QualityDeductionSchema>;

/**
 * 信息完整度（ADR-028）。
 *
 * 原设计带一个 0–100 的 `score`，实测 95 条真实 issue 的分布是
 * min 45 / p25 90 / p50 100 / p75 100 —— 一半以上满分，**完全没有区分度**。
 * 根因：它只检测「模板字段填了没」，而稍认真的 issue 基本都会填。
 * 一个恒定接近 100 的数字不但没信息量，还会让用户以为「这条 issue 质量很好」。
 *
 * 因此删除分数，只保留 `gaps`（缺什么信息）——那才是可行动的部分。
 * `deductions` 一并删除：它只是分数的分解，没有分数就没有意义。
 */
export const QualitySchema = z.object({
  gaps: z.array(GapItemSchema),
});
export type Quality = z.infer<typeof QualitySchema>;

// ---------- 模型信息 ----------

/**
 * 服务商标识（ADR-058）。
 *
 * 除 ollama 与 openai-compatible 外，其余都是「有预设端点与模型名」的云端服务商，
 * 只是为了让设置页能一键填好配置——协议仍是同一套 OpenAI Chat Completions（ADR-006），
 * 客户端不因 provider 不同走任何分支。
 *
 * 旧值 ollama / openai-compatible 必须保留：旧缓存与旧设置里存的仍是它们。
 */
export const ModelProviderSchema = z.enum([
  'deepseek',
  'openai',
  'moonshot',
  'zhipu',
  'qwen',
  'ollama',
  'openai-compatible',
]);
export type ModelProvider = z.infer<typeof ModelProviderSchema>;

export const ModelConfigSchema = z.object({
  provider: ModelProviderSchema,
  /** 用户填写；Ollama 的常见值为 http://localhost:11434/v1 */
  baseUrl: z.string().url(),
  /** 不预置默认值（ADR-007） */
  model: z.string().min(1),
  /** Ollama 可留空 */
  apiKey: z.string().optional(),
  temperature: z.number().min(0).max(2).default(0.2),
  maxTokens: z.number().int().positive().default(2000),
});
export type ModelConfig = z.infer<typeof ModelConfigSchema>;

// ---------- 决策卡 ----------

export const TriageCardSchema = z.object({
  key: IssueKeySchema,
  issueTitle: z.string(),
  type: z.object({
    value: IssueTypeSchema,
    confidence: z.number().min(0).max(1),
    /**
     * 为什么判成这个类型（ADR-030）。
     *
     * 模型一直在写这个字段，但此前没进契约、UI 也从不展示——
     * 用户最想知道「凭什么说是 bug」，答案被白白丢掉。
     * 默认空串保证旧缓存可反序列化。
     */
    rationale: z.string().default(''),
  }),
  quality: QualitySchema,
  duplicates: z.array(DuplicateCandidateSchema),
  owners: z.array(OwnerSuggestionSchema),
  actions: z.array(SuggestedActionSchema),
  evidence: z.array(EvidenceSchema),
  /**
   * 是否推广/垃圾内容（ADR-026）。
   *
   * 与 type 正交：垃圾不是一种 issue 类型，而是「这条内容是否值得处理」的判断。
   * 由模型给出（规则信号仅作输入参考），避免规则误伤真实技术讨论。
   * 默认 false 保证旧缓存仍可反序列化。
   */
  isSpam: z.boolean().default(false),
  /** 判为垃圾时的理由，供 UI 解释；非垃圾为空串 */
  spamReason: z.string().default(''),
  /**
   * 报告式结论（ADR-027）。
   * null 表示报告生成失败——此时卡片仍可用，UI 回落到六区块视图。
   * 默认 null 保证旧缓存可反序列化。
   */
  report: IssueReportSchema.nullable().default(null),
  /**
   * 轻量结论（ADR-034）：严重度 + 一句话。
   *
   * 列表页只跑轻量分诊，产出这个字段而不产出 report；
   * 打开详情页后再补完整报告。null 表示模型没给（降级为只显示类型）。
   */
  verdict: VerdictSchema.nullable().default(null),
  /**
   * 卡片完整度（ADR-034）。
   *
   * `light` 表示只跑过轻量分诊（列表页预取），report 必然为 null，
   * 详情页需要补跑一次完整分诊才能拿到根因/位置/下一步。
   * 缓存据此判断「命中后是否要升级」，而不是把轻量卡片当完整结果直接用。
   */
  detailLevel: z.enum(['light', 'full']).default('full'),
  /**
   * issue 的当前状态（ADR-037）。
   *
   * 为什么必须有：实测抓取的 95 条真实 issue **全部是 closed**，
   * 而插件此前完全不看状态，照样给出「下一步：修复 xxx」「建议动作：加 bug 标签」。
   * 对已关闭的 issue，这些待办毫无意义——用户照着做就是白干。
   *
   * 默认 'unknown' 保证旧缓存可反序列化；未知时不臆断，按 open 处理。
   */
  issueState: z.enum(['open', 'closed', 'unknown']).default('unknown'),
  /**
   * 是否「已有人在处理」（ADR-038）。
   *
   * 与 issueState 正交：状态仍是 open，但已经有人接手了。
   * 判定依据（本地事实，非模型推断）：
   * - 已有 assignee（被指派了）
   * - 已有关联的 open PR（有人正在修）
   *
   * 为什么要单独一个字段：`bundle.assignees` 和 `bundle.linkedPrs` 从 M1 就解析了，
   * 但只用于「负责人候选」——插件照样给一条已在修的 issue 生成「下一步：修复 xxx」。
   * 用户看到后可能重复劳动，和已关闭 issue 派活是同一类浪费。
   *
   * 默认 false 保证旧缓存可反序列化。
   */
  inProgress: z.boolean().default(false),
  /** 为什么判定为进行中，供 UI 解释；非进行中为空串 */
  inProgressReason: z.string().default(''),
  /**
   * 模型调用失败的原因（ADR-058）。
   *
   * 模型失败时全链路静默降级（judgeSafely / buildReportSafely 返回 null），
   * 结果卡片字段大面积为空，用户只看到「判定不完整」却不知道是网络问题、
   * 403 来源限制、还是模型输出不合规。这里把真实原因带回 UI。
   * 空串表示模型调用正常。
   */
  modelError: z.string().default(''),
  model: z.object({
    provider: ModelProviderSchema,
    name: z.string(),
  }),
  generatedAt: z.number().int(),
  /** 提示词版本，用于判断缓存是否可复用 */
  promptVersion: z.string(),
});
export type TriageCard = z.infer<typeof TriageCardSchema>;

/**
 * 强制 SPEC §5.1 的三条不变量，并丢弃违反项。
 *
 * 刻意做成「丢弃而非整卡失败」：单条建议无证据不应让整张卡不可用。
 * 同时去重 evidence id，避免模型重复引用同一来源。
 */
export function sanitizeTriageCard(card: TriageCard): TriageCard {
  const evidenceIds = new Set(card.evidence.map((e) => e.id));
  const known = (ids: string[]) => ids.filter((id) => evidenceIds.has(id));

  return {
    ...card,
    actions: card.actions
      .map((a) => ({ ...a, evidenceIds: known(a.evidenceIds) }))
      .filter((a) => a.evidenceIds.length > 0),
    owners: card.owners
      .map((o) => ({ ...o, evidenceIds: known(o.evidenceIds) }))
      .filter((o) => o.evidenceIds.length > 0),
  };
}

// ---------- 仓库语气画像 ----------

export const RepoStyleSchema = z.object({
  repo: z.string().min(1),
  language: z.enum(['zh', 'en', 'mixed']),
  greeting: z.enum(['none', 'handle', 'generic']),
  tone: z.enum(['formal', 'neutral', 'casual']),
  structure: z.object({
    usesList: z.boolean(),
    usesEmoji: z.boolean(),
    usesCodeBlock: z.boolean(),
  }),
  closing: z.string().nullable(),
  /** 高频语气短语，最多 5 条 */
  phrases: z.array(z.string()).max(5),
  /** 3-5 条原文，作为 few-shot */
  examples: z.array(z.string()).max(5),
  sampleSize: z.number().int().min(0),
  /**
   * 语气画像的可用程度（ADR-045）。
   *
   * 必须是 high / low / none 三档，与 CommentDraft.styleConfidence 保持一致。
   *
   * 原实现只有 high / low，但 styleConfidence(0) 返回 'none'——
   * 「零样本」时 normalizeStyle 产出的画像过不了自己的 schema，
   * 直接抛 ZodError，草稿功能对没有任何维护者回复的仓库**完全不可用**。
   * 实测触发点：xdAsaah/issuec#1（新仓库，0 条评论）。
   */
  confidence: z.enum(['high', 'low', 'none']),
  generatedAt: z.number().int(),
});
export type RepoStyle = z.infer<typeof RepoStyleSchema>;

// ---------- 设置与认证 ----------

export const SignalModeSchema = z.enum(['cached-only', 'prefetch']);
export type SignalMode = z.infer<typeof SignalModeSchema>;

export const SettingsSchema = z.object({
  model: ModelConfigSchema.nullable(),
  /** 只读模式下 executor 拒绝一切写操作 */
  readOnly: z.boolean(),
  signalMode: SignalModeSchema,
});
export type Settings = z.infer<typeof SettingsSchema>;

export const DEFAULT_SETTINGS: Settings = {
  model: null,
  readOnly: true,
  signalMode: 'cached-only',
};

/** 发给 UI 的认证状态，**不含 token** */
export const AuthStatusSchema = z.object({
  connected: z.boolean(),
  login: z.string().nullable(),
  method: z.enum(['device-flow', 'pat']).nullable(),
  scopes: z.array(z.string()),
});
export type AuthStatus = z.infer<typeof AuthStatusSchema>;

/**
 * 落盘的认证记录，含 token。
 * 仅 background 可见，禁止进入任何消息应答（SPEC §8.3）。
 */
export const AuthRecordSchema = AuthStatusSchema.extend({
  token: z.string().min(1),
});
export type AuthRecord = z.infer<typeof AuthRecordSchema>;

/** 设备码授权中间态，供 AUTH_POLL 使用 */
export const DeviceCodeSchema = z.object({
  deviceCode: z.string().min(1),
  userCode: z.string().min(1),
  verificationUri: z.string().url(),
  interval: z.number().int().positive(),
  expiresAt: z.number().int(),
});
export type DeviceCode = z.infer<typeof DeviceCodeSchema>;

// ---------- 存储封装 ----------

/**
 * 所有 storage 键统一包一层版本号（ADR-012）。
 * 读取时版本不匹配则视为失效，避免旧结构反序列化成脏数据。
 */
export const StoredEnvelopeSchema = <T extends z.ZodTypeAny>(payload: T) =>
  z.object({
    schemaVersion: z.number().int(),
    payload,
  });

export type StoredEnvelope<T> = {
  schemaVersion: number;
  payload: T;
};

export function wrapStored<T>(payload: T): StoredEnvelope<T> {
  return { schemaVersion: SCHEMA_VERSION, payload };
}

// ---------- 分诊阶段 ----------

/** 侧边栏进度条的三段（SPEC §8.2） */
export const TriageStageSchema = z.enum(['fetching', 'evidence', 'model']);
export type TriageStage = z.infer<typeof TriageStageSchema>;

// ---------- 当前页面 issue（ADR-013） ----------

/**
 * content script 解析出的当前 issue。
 * 不进入缓存——它随页面变化，只反映「用户此刻在看哪条」。
 */
export const CurrentIssueSchema = z.object({
  key: IssueKeySchema,
  /** 页面上的标题，用于侧边栏在数据拉回前先渲染骨架 */
  title: z.string(),
  /** 页面 URL，便于用户确认 */
  url: z.string().url(),
  detectedAt: z.number().int(),
});
export type CurrentIssue = z.infer<typeof CurrentIssueSchema>;

/**
 * 仓库 open issue 摘要（ADR-055 仓库概览）。
 *
 * 刻意只保留概览页需要的三个字段：一次要列几十上百条，
 * 带正文会让消息体与内存开销都失去控制。详细判定仍逐条走 TRIAGE_ISSUE。
 */
export const RepoIssueSummarySchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  /** ISO 时间串；GitHub 未返回时为空串 */
  updatedAt: z.string().default(''),
});
export type RepoIssueSummary = z.infer<typeof RepoIssueSummarySchema>;

// ---------- 任务状态（ADR-014） ----------

/**
 * 长任务的落盘状态。
 *
 * 存在的唯一目的：MV3 SW 被终止后，sidepanel 仍能知道「刚才那次分诊到底怎么样了」，
 * 而不是永久停在 loading。注意它不保证任务续跑，只保证 UI 不卡死。
 */
export const JobStatusSchema = z.enum(['running', 'done', 'failed']);
export type JobStatus = z.infer<typeof JobStatusSchema>;

export const JobRecordSchema = z.object({
  key: IssueKeySchema,
  status: JobStatusSchema,
  /** 仅 running 时有意义 */
  stage: TriageStageSchema.nullable(),
  startedAt: z.number().int(),
  updatedAt: z.number().int(),
  /** 失败时的错误码，供 UI 直接展示 */
  errorCode: z.string().nullable(),
  promptVersion: z.string(),
});
export type JobRecord = z.infer<typeof JobRecordSchema>;

/** 缓存记录：比 JobRecord 多存一份卡片 */
export const CacheRecordSchema = z.object({
  card: TriageCardSchema,
  cachedAt: z.number().int(),
  /** 提示词版本，不一致则视为未命中（ADR-015） */
  promptVersion: z.string(),
  /** 模型标识，换模型后旧结论不可复用 */
  modelKey: z.string(),
});
export type CacheRecord = z.infer<typeof CacheRecordSchema>;

// ---------- 写操作（ADR-019） ----------

/**
 * 撤销记录：写操作前的状态快照。
 *
 * 撤销靠它反向执行。带有效期——过期后 issue 状态可能已被他人改变，
 * 盲目回滚比不撤销更危险。
 */
export const UndoRecordSchema = z.object({
  key: IssueKeySchema,
  /** 被执行的动作 */
  action: SuggestedActionSchema,
  /** 执行前的值；null 表示「此前没有该 label/assignee/milestone」 */
  previousValue: z.string().nullable(),
  /** GraphQL node id，撤销时直接用，避免再查一次 */
  issueNodeId: z.string().min(1),
  /** 动作目标的 node id（label id / milestone id / login） */
  targetId: z.string().min(1),
  executedAt: z.number().int(),
});
export type UndoRecord = z.infer<typeof UndoRecordSchema>;

/** 写操作执行结果 */
export const ActionOutcomeSchema = z.object({
  action: SuggestedActionSchema,
  /** 是否已执行 */
  applied: z.boolean(),
  /** 可撤销时的记录；不可撤销为 null（如插入草稿本身不改变远端状态） */
  undo: UndoRecordSchema.nullable(),
});
export type ActionOutcome = z.infer<typeof ActionOutcomeSchema>;

/** 回复草稿 */
export const CommentDraftSchema = z.object({
  body: z.string().min(1),
  /** 该草稿参考的语气画像；无画像时为 null */
  styleConfidence: z.enum(['high', 'low', 'none']),
  generatedAt: z.number().int(),
});
export type CommentDraft = z.infer<typeof CommentDraftSchema>;

// ---------- 建议否决（T3.4） ----------

/**
 * 用户对某条建议的显式否决。
 *
 * 存在意义：让「我不认同这个建议」成为可被记录、可被后续利用的信号，
 * 而不是仅仅「不点执行」——后者无法与「没看到」区分。
 *
 * 作用域为仓库级：同一仓库内同 kind + value 的否决会累计，
 * 下次生成建议时降低该建议的置信度。
 */
export const DismissRecordSchema = z.object({
  owner: z.string().min(1),
  repo: z.string().min(1),
  kind: z.enum(['label', 'assignee', 'milestone', 'duplicate', 'type']),
  /** 被否决的具体值，如 label 名、login、issue 号 */
  value: z.string().min(1),
  /** 否决次数，用于降权幅度 */
  count: z.number().int().positive(),
  lastDismissedAt: z.number().int(),
});
export type DismissRecord = z.infer<typeof DismissRecordSchema>;

// ---------- 规则层输入 ----------

/** 规则层质量评分的入参，与模型无关，可单测（SPEC §7.2） */
export const QualityRuleInputSchema = z.object({
  body: z.string(),
  /** 模板要求的字段名列表 */
  templateFields: z.array(z.string()),
  /** 正文中实际出现的字段名 */
  presentFields: z.array(z.string()),
});
export type QualityRuleInput = z.infer<typeof QualityRuleInputSchema>;

export const BODY_LENGTH_FLOOR = BODY_MIN_LENGTH;
