// 模型输出 schema（ADR-008 的运行时防线）。
//
// 与 TriageCard 的区别：这里只描述「模型能说什么」。
// 证据、model 元信息由本地填充，模型无从编造。
import { z } from 'zod';

import { IssueTypeSchema } from '@shared/types';

/**
 * 类型归一化（ADR-033）。
 *
 * 实测问题：模型会把**标签名**当成 `type` 返回。
 * 例如 #325 连续三次返回 `{"type":"enhancement"}`——JSON 完全合法，
 * 但 `enhancement` 是仓库 label 名，不是 issue 类型枚举。
 * 提示词里同时给了「六种类型」和「仓库标签清单」，模型把两者混了。
 *
 * 这类错误不该靠重试解决（重试三次仍是同一个混淆），也不该整条丢弃
 * （其余字段都是对的）。在 schema 层做一次确定性映射即可。
 */
const TYPE_ALIASES: Record<string, z.infer<typeof IssueTypeSchema>> = {
  // 仓库常见 label 名 → 类型
  enhancement: 'feature',
  feature_request: 'feature',
  'feature request': 'feature',
  'type: feature': 'feature',
  'kind/feature': 'feature',
  defect: 'bug',
  'type: bug': 'bug',
  'kind/bug': 'bug',
  issue: 'bug',
  'type: question': 'question',
  'kind/question': 'question',
  support: 'question',
  docs: 'docs',
  documentation: 'docs',
  'type: docs': 'docs',
  security: 'security',
  'type: security': 'security',
  // 中文
  缺陷: 'bug',
  功能: 'feature',
  建议: 'feature',
  提问: 'question',
  文档: 'docs',
  安全: 'security',
};

/**
 * 把模型返回的类型字符串归一化到合法枚举。
 *
 * 只做「已知别名 → 标准值」的映射，不做模糊猜测：
 * 认不出来就原样返回，让 schema 拒绝——宁可失败，也不要瞎归类。
 */
export function normalizeIssueType(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  const key = raw.trim().toLowerCase();
  return TYPE_ALIASES[key] ?? key;
}

/**
 * M1.2：一次调用同时产出类型、质量补充、重复判断、归属与动作选择。
 *
 * 关键约束——凡是「选择」类字段都只能取自候选集合：
 * - duplicateNumbers 必须来自召回列表
 * - ownerLogins 必须来自候选负责人
 * - labelNames 必须来自仓库已有 label
 * 越界的值在 parse 阶段被丢弃，不会进入卡片。
 */
export const FullJudgementSchema = z.object({
  // preprocess 做别名归一化：模型常把 label 名（enhancement）当 type 返回（ADR-033）
  type: z.preprocess(normalizeIssueType, IssueTypeSchema),
  typeConfidence: z.number().min(0).max(1),
  typeRationale: z.string().min(1).max(200),

  /**
   * 严重度与一句话结论（ADR-034）。
   *
   * 为什么放进**分诊**调用而不是只放在报告里：
   * 列表页要的是「哪条更急、大概是什么事」，这恰恰是这两个字段。
   * 若只由报告产出，列表页就必须为每条 issue 多调一次模型 + 取码，
   * 30 条要跑一两分钟，「打开列表就一览」根本不成立。
   *
   * 因此让分诊一次给出，列表页只跑轻量分诊（不生成报告、不取码），
   * 详情页再看完整报告。默认值保证模型漏填时卡片仍可用。
   */
  severity: z.enum(['critical', 'high', 'medium', 'low']).nullable().default(null),
  severityReason: z.string().max(200).default(''),
  /** 一句话结论：说清「这条要什么 / 哪里坏了」，不照抄标题 */
  oneLiner: z.string().max(120).default(''),

  /**
   * 是否推广/垃圾内容（ADR-026）。
   *
   * 与 type 正交。此前由规则层 detectSpam 直接短路、完全不调模型，
   * 导致规则漏判时（如 #90）模型无从补救。改为模型判断：
   * 规则信号作为输入提示，但最终结论由模型读正文后给出。
   */
  isSpam: z.boolean().default(false),
  spamReason: z.string().max(120).default(''),

  /**
   * 质量微调字段（ADR-028 已废弃）。
   *
   * 保留为可选字段仅为兼容旧模型输出——提示词不再要求模型填它，
   * 填了也会被忽略。删除它会让「模型仍按旧格式返回」的情况整个 schema 失败，
   * 代价大于收益。
   */
  qualityAdjustment: z.number().int().min(-10).max(10).optional(),
  qualityReason: z.string().max(200).optional(),

  /** 信息缺口补充（规则层未覆盖的语义项） */
  semanticGaps: z
    .array(
      z.object({
        field: z.string().min(1).max(40),
        severity: z.enum(['blocking', 'nice-to-have']),
      })
    )
    .max(3)
    .default([]),

  /** 疑似 AI 生成 */
  isLikelyAiGenerated: z.boolean().default(false),

  /**
   * 从候选里挑出的重复项，附理由。
   *
   * ADR-034 修正：模型常用 `{"number":0,"reason":"无重复"}` 表达「没有重复项」，
   * 而 `.positive()` 会因此整条拒绝——其余字段全对，只因一个占位项就作废。
   * 改为「过滤掉非法项」而非「拒绝整个数组」：number ≤ 0 的直接丢弃，
   * 语义上它本来就是「无」。
   */
  duplicates: z
    .array(
      z.object({
        number: z.number().int(),
        reason: z.string().min(1).max(120),
      })
    )
    .max(3)
    .default([])
    .transform((arr) => arr.filter((d) => d.number > 0)),

  /** 从候选里挑出的负责人 */
  owners: z.array(z.string().min(1)).max(2).default([]),

  /**
   * 从候选里挑出的 label。
   *
   * ADR-034 修正：与 ADR-029 的 locations 同理，模型常给 4 个（提示词说「最多 3 个」），
   * 原 `.max(3)` 会整条拒绝，导致这条 issue 完全没有结果。
   * 改为截断——用户宁可看到前 3 个标签，也不愿看到「分析失败」。
   */
  labels: z
    .array(z.string().min(1))
    .default([])
    .transform((arr) => arr.slice(0, 3)),
});
export type FullJudgement = z.infer<typeof FullJudgementSchema>;

/**
 * 轻量分诊输出（ADR-034）。
 *
 * 只含列表页需要的四项。单独定义 schema 而非复用 FullJudgement 的理由：
 * 1. 输出越短，单条生成越快——本机 Ollama 单槽，吞吐瓶颈就在生成长度；
 * 2. 列表页本来也不用 duplicates/owners/labels，要求模型输出它们纯属浪费；
 * 3. 字段少 = 出错面小，schema 失败率更低。
 *
 * 注意：这里没有 `labels`，列表页不展示标签建议（那是详情页的事）。
 */
export const LightJudgementSchema = z.object({
  type: z.preprocess(normalizeIssueType, IssueTypeSchema),
  severity: z.enum(['critical', 'high', 'medium', 'low']),
  severityReason: z.string().min(1).max(200),
  oneLiner: z.string().min(1).max(120),
  isSpam: z.boolean().default(false),
});
export type LightJudgement = z.infer<typeof LightJudgementSchema>;

/**
 * 报告生成输出（ADR-027）。
 *
 * 与 FullJudgementSchema 分开的理由：报告需要更长的自由文本（根因、下一步），
 * 而分诊判断是短字段的「选择题」。混在一次调用里会让输出变长、
 * schema 失败风险上升，且两者可以独立降级。
 *
 * 注意 locations 只描述「模型认为的位置」，是否可信由本地校验决定
 * （见 evidence/locations.ts）。模型无权决定自己说的位置是否成立。
 *
 * ADR-029 修正：数量上限不再用 `.max()` **拒绝**，改为 `.transform()` **截断**。
 * 实测 5 条「失败」样本全部是模型给了 6–10 个位置或 6 条下一步——
 * 内容质量很高，却因超出上限被整条判为无效。用户宁可看到前 5 个位置，
 * 也不愿看到「报告生成失败」。上限本身保留（防止输出爆炸），但超限时截断而非报错。
 */
export const ReportJudgementSchema = z.object({
  /** 一句话摘要，不超过 60 字 */
  summary: z.string().min(1).max(120),
  /** 根因推断；线索不足时应写「线索不足」 */
  rootCause: z.string().min(1).max(300),
  /** 原始位置串，如 "worker/agents.ts:92"；超出 5 个截断 */
  locations: z
    .array(z.string().min(1).max(200))
    .default([])
    .transform((arr) => arr.slice(0, 5)),
  severity: z.enum(['critical', 'high', 'medium', 'low']),
  severityReason: z.string().min(1).max(200),
  /** 建议下一步，超出 3 条截断 */
  nextSteps: z
    .array(z.string().min(1).max(200))
    .default([])
    .transform((arr) => arr.slice(0, 3)),
});
export type ReportJudgement = z.infer<typeof ReportJudgementSchema>;
