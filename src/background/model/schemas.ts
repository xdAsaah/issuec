// 模型输出 schema（ADR-008 的运行时防线）。
//
// 与 TriageCard 的区别：这里只描述「模型能说什么」。
// 证据、model 元信息由本地填充，模型无从编造。
import { z } from 'zod';

import { IssueTypeSchema } from '@shared/types';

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
  type: IssueTypeSchema,
  typeConfidence: z.number().min(0).max(1),
  typeRationale: z.string().min(1).max(200),

  /** 规则分基础上的人工调整，允许负值，上限由调用方夹紧 */
  qualityAdjustment: z.number().int().min(-10).max(10),
  qualityReason: z.string().max(200).default(''),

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

  /** 从候选里挑出的重复项，附理由 */
  duplicates: z
    .array(
      z.object({
        number: z.number().int().positive(),
        reason: z.string().min(1).max(120),
      })
    )
    .max(3)
    .default([]),

  /** 从候选里挑出的负责人 */
  owners: z.array(z.string().min(1)).max(2).default([]),

  /** 从候选里挑出的 label */
  labels: z.array(z.string().min(1)).max(3).default([]),
});
export type FullJudgement = z.infer<typeof FullJudgementSchema>;
