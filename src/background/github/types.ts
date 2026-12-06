// GitHub 领域模型：GraphQL 响应 → 内部结构。
// 与 SPEC §5.1 的 TriageCard 分离——这是「原始素材」，决策卡是「加工结果」。
import { z } from 'zod';

import { IssueKeySchema } from '@shared/types';

export const GithubCommentSchema = z.object({
  author: z.string().nullable(),
  body: z.string(),
  createdAt: z.string(),
});
export type GithubComment = z.infer<typeof GithubCommentSchema>;

export const LinkedPrSchema = z.object({
  number: z.number().int(),
  title: z.string(),
  state: z.string(),
  /** PR 作者，作为负责人候选的第二优先级来源（SPEC §7.3） */
  author: z.string().nullable().default(null),
});
export type LinkedPr = z.infer<typeof LinkedPrSchema>;

export const IssueBundleSchema = z.object({
  key: IssueKeySchema,
  /** GraphQL node id，写操作（加 label / 指派 / 设 milestone）必须用它 */
  nodeId: z.string().default(''),
  title: z.string(),
  body: z.string(),
  state: z.string(),
  author: z.string().nullable(),
  labels: z.array(z.string()),
  assignees: z.array(z.string()),
  milestone: z.string().nullable(),
  comments: z.array(GithubCommentSchema),
  linkedPrs: z.array(LinkedPrSchema),
  /** 任一位置找到的 CODEOWNERS 原文 */
  codeowners: z.string().nullable(),
  /** .github/ISSUE_TEMPLATE 下的文件名 */
  templateFiles: z.array(z.string()),
  /** 仓库已有的全部 label（建议动作只能从中选，避免造出不存在的 label） */
  repoLabels: z.array(z.string()).default([]),
  /** label 名 → node id，写操作需要 id 而非名字 */
  labelIds: z.record(z.string()).default({}),
  /** 仓库当前开放的 milestone */
  openMilestones: z.array(z.string()).default([]),
  /** milestone 标题 → node id */
  milestoneIds: z.record(z.string()).default({}),
});
export type IssueBundle = z.infer<typeof IssueBundleSchema>;

/** 重复候选召回结果 */
export const SearchHitSchema = z.object({
  number: z.number().int(),
  title: z.string(),
  body: z.string(),
  state: z.string(),
});
export type SearchHit = z.infer<typeof SearchHitSchema>;
