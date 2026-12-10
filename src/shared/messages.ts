// 跨进程消息契约（契约层，冻结后变更需走 ADR）。
//
// 约束（ADR-003 / ADR-011）：
// - 所有消息经 Zod 校验，非法消息直接拒绝；
// - content script 与 sidepanel 只能通过本文件与 background 通信；
// - 应答中禁止出现 token（AuthRecord 只存在于 storage）。
import { z } from 'zod';

import { ERROR_CODES } from './constants';
import {
  ActionOutcomeSchema,
  AuthStatusSchema,
  CommentDraftSchema,
  CurrentIssueSchema,
  DeviceCodeSchema,
  DismissRecordSchema,
  IssueKeySchema,
  JobRecordSchema,
  RepoIssueSummarySchema,
  RepoStyleSchema,
  SettingsSchema,
  SignalModeSchema,
  SuggestedActionSchema,
  TriageCardSchema,
  TriageStageSchema,
  UndoRecordSchema,
} from './types';

export const ErrorCodeSchema = z.nativeEnum(ERROR_CODES);

// ---------- 请求 ----------

export const RequestSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('TRIAGE_ISSUE'),
    key: IssueKeySchema,
    /** true 时跳过缓存强制重算 */
    force: z.boolean().optional(),
    /**
     * 只跑轻量分诊（ADR-057）。
     *
     * 仓库概览一次要跑几十上百条，只需要「类型 + 严重度 + 一句话」。
     * 完整分诊还要生成报告并取码，单条 1.5–4.6s 且 schema 失败率更高——
     * 一旦失败降级，verdict 就是 null，用户看到「已分析」却没有任何结论。
     */
    light: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('LIST_SIGNALS'),
    keys: z.array(IssueKeySchema),
    mode: SignalModeSchema,
  }),
  z.object({ type: z.literal('CANCEL_BATCH') }),
  z.object({
    type: z.literal('EXECUTE_ACTION'),
    key: IssueKeySchema,
    action: SuggestedActionSchema,
  }),
  z.object({
    type: z.literal('INSERT_COMMENT_DRAFT'),
    key: IssueKeySchema,
    body: z.string(),
  }),
  z.object({ type: z.literal('GET_SETTINGS') }),
  z.object({ type: z.literal('SAVE_SETTINGS'), settings: SettingsSchema }),
  z.object({ type: z.literal('AUTH_START') }),
  z.object({ type: z.literal('AUTH_POLL'), deviceCode: z.string().min(1) }),
  /** PAT 登录：token 只进不出，应答只回 AuthStatus（M1.1） */
  z.object({ type: z.literal('LOGIN_PAT'), token: z.string().min(1) }),
  z.object({ type: z.literal('GET_AUTH_STATUS') }),
  z.object({ type: z.literal('LOGOUT') }),
  z.object({
    type: z.literal('GET_REPO_STYLE'),
    key: IssueKeySchema,
    /** true 时忽略缓存重新提取 */
    refresh: z.boolean().optional(),
  }),
  /** content → background：上报当前页面 issue（ADR-013） */
  z.object({ type: z.literal('SET_CURRENT_ISSUE'), issue: CurrentIssueSchema }),
  /** sidepanel → background：主动拉取当前 issue（ADR-013） */
  z.object({ type: z.literal('GET_CURRENT_ISSUE') }),
  /** sidepanel → background：查询长任务状态，用于 SW 重启后恢复 UI（ADR-014） */
  z.object({ type: z.literal('GET_JOB_STATUS'), key: IssueKeySchema }),
  /** 撤销刚执行的写操作（ADR-019） */
  z.object({ type: z.literal('UNDO_ACTION'), undo: UndoRecordSchema }),
  /** 否决一条建议，用于后续降权（T3.4） */
  z.object({
    type: z.literal('DISMISS_SUGGESTION'),
    key: IssueKeySchema,
    kind: DismissRecordSchema.shape.kind,
    value: z.string().min(1),
  }),
  /** 生成回复草稿（ADR-020） */
  z.object({
    type: z.literal('DRAFT_COMMENT'),
    key: IssueKeySchema,
    /** true 时忽略已缓存的语气画像 */
    refreshStyle: z.boolean().optional(),
  }),
  /**
   * 拉取仓库 open issue 列表（ADR-055 仓库概览）。
   *
   * 只返回编号/标题/更新时间，不带正文——概览页要列几十上百条。
   * 每条的详细判定仍走 TRIAGE_ISSUE 逐条完成。
   */
  z.object({
    type: z.literal('LIST_REPO_ISSUES'),
    owner: z.string().min(1),
    repo: z.string().min(1),
    /** 分页游标，首次不传 */
    after: z.string().nullable().optional(),
    /** 本页条数，缺省 50 */
    pageSize: z.number().int().min(1).max(100).optional(),
  }),
]);

/**
 * sidepanel → content script 的消息（走 chrome.tabs.sendMessage，不经过 background）。
 *
 * 单独定义的原因：background 的 route 只处理 Request，若把这条塞进 Request，
 * background 也会收到并误判为未实现功能。
 */
export const ContentRequestSchema = z.object({
  type: z.literal('INSERT_DRAFT'),
  body: z.string().min(1),
});
export type ContentRequest = z.infer<typeof ContentRequestSchema>;
export type Request = z.infer<typeof RequestSchema>;
export type RequestType = Request['type'];

/** 有应答的请求类型（其余为单向通知） */
export type RequestOf<T extends RequestType> = Extract<Request, { type: T }>;

// ---------- 应答 ----------

export const ErrorPayloadSchema = z.object({
  code: ErrorCodeSchema,
  message: z.string(),
  retryable: z.boolean(),
  /** 批量场景下标识出错的 issue */
  key: IssueKeySchema.optional(),
});
export type ErrorPayload = z.infer<typeof ErrorPayloadSchema>;

export const ResponseSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('TRIAGE_PROGRESS'), stage: TriageStageSchema }),
  z.object({ type: z.literal('TRIAGE_RESULT'), card: TriageCardSchema }),
  /** 列表信号灯逐条回传，避免批量等待（ADR-009） */
  z.object({ type: z.literal('SIGNAL_RESULT'), key: IssueKeySchema, card: TriageCardSchema }),
  z.object({
    type: z.literal('BATCH_PROGRESS'),
    done: z.number().int().min(0),
    total: z.number().int().min(0),
  }),
  z.object({ type: z.literal('BATCH_DONE'), done: z.number().int().min(0) }),
  z.object({ type: z.literal('ERROR'), error: ErrorPayloadSchema }),
  z.object({ type: z.literal('SETTINGS'), settings: SettingsSchema }),
  z.object({ type: z.literal('AUTH_DEVICE_CODE'), deviceCode: DeviceCodeSchema }),
  z.object({ type: z.literal('AUTH_STATUS'), status: AuthStatusSchema }),
  z.object({ type: z.literal('REPO_STYLE'), style: RepoStyleSchema }),
  z.object({ type: z.literal('OK') }),
  /** background → sidepanel：当前 issue 变更（含首次拉取结果） */
  z.object({ type: z.literal('CURRENT_ISSUE'), issue: CurrentIssueSchema.nullable() }),
  /** 任务状态应答：null 表示无该任务记录 */
  z.object({ type: z.literal('JOB_STATUS'), job: JobRecordSchema.nullable() }),
  /** 写操作执行结果（含撤销记录） */
  z.object({ type: z.literal('ACTION_RESULT'), outcome: ActionOutcomeSchema }),
  /** 撤销结果 */
  z.object({ type: z.literal('UNDO_RESULT'), ok: z.boolean() }),
  /** 回复草稿 */
  z.object({ type: z.literal('COMMENT_DRAFT'), draft: CommentDraftSchema }),
  /** 仓库 open issue 列表的一页（ADR-055） */
  z.object({
    type: z.literal('REPO_ISSUES'),
    items: z.array(RepoIssueSummarySchema),
    hasNextPage: z.boolean(),
    endCursor: z.string().nullable(),
  }),
]);
export type Response = z.infer<typeof ResponseSchema>;
export type ResponseType = Response['type'];

export type ResponseOf<T extends ResponseType> = Extract<Response, { type: T }>;

/** 回调式 sendMessage 的应答形状 */
export interface Envelope<T> {
  ok: boolean;
  data?: T;
  error?: ErrorPayload;
}

// ---------- 解析辅助 ----------

export function parseRequest(input: unknown): Request {
  return RequestSchema.parse(input);
}

/** 安全解析：background 收到外部消息时使用，非法消息不抛错 */
export function safeParseRequest(input: unknown) {
  return RequestSchema.safeParse(input);
}

export function safeParseResponse(input: unknown) {
  return ResponseSchema.safeParse(input);
}

export function isResponseType<T extends ResponseType>(
  res: Response,
  type: T
): res is ResponseOf<T> {
  return res.type === type;
}
