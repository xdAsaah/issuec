// 动作执行器（ADR-019）。
//
// 这是整个产品风险最高的代码。五道护栏：
// 1. 只读拦截——background 自己查设置，不信任前端
// 2. 动作白名单——kind 必须是 label/assignee/milestone
// 3. 目标必须真实存在——label id / milestone id 必须来自仓库实际数据
// 4. 执行前记录状态快照，供撤销
// 5. 幂等——已在 issue 上的 label 不重复添加
import { ERROR_CODES, UNDO_TTL_MS } from '@shared/constants';
import type { IssueKey, SuggestedAction, UndoRecord } from '@shared/types';

import {
  addAssigneesToIssue,
  addLabelsToIssue,
  fetchIssueBundle,
  fetchUserId,
  removeAssigneesFromIssue,
  removeLabelsFromIssue,
  setIssueMilestone,
} from './github/client';
import { GithubError } from './github/client';
import { getSettings } from './settings';

export class ActionError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'ActionError';
  }
}

export interface ExecuteResult {
  applied: boolean;
  undo: UndoRecord | null;
}

/**
 * 执行一个建议动作。
 *
 * 只读检查在这里做（不是只在 UI 做）——前端可以被绕过，
 * background 是唯一的可信边界。
 */
export async function executeAction(
  key: IssueKey,
  action: SuggestedAction,
  token: string,
  now = Date.now()
): Promise<ExecuteResult> {
  const settings = await getSettings();
  if (settings.readOnly) {
    throw new ActionError(ERROR_CODES.READ_ONLY_MODE, '当前为只读模式，已阻止写操作');
  }

  const bundle = await fetchIssueBundle(key, { token });
  if (!bundle.nodeId) {
    throw new ActionError(ERROR_CODES.PARSE_FAILED, '无法获取 issue 标识，请刷新后重试');
  }

  switch (action.kind) {
    case 'label':
      return applyLabel(bundle, action, token, now);
    case 'assignee':
      return applyAssignee(bundle, action, token, now);
    case 'milestone':
      return applyMilestone(bundle, action, token, now);
    default:
      throw new ActionError(ERROR_CODES.PARSE_FAILED, `不支持的动作类型：${String(action.kind)}`);
  }
}

async function applyLabel(
  bundle: Awaited<ReturnType<typeof fetchIssueBundle>>,
  action: SuggestedAction,
  token: string,
  now: number
): Promise<ExecuteResult> {
  // 护栏：label 必须真实存在于该仓库，否则写请求会失败且错误信息对用户无意义
  const labelId = bundle.labelIds[action.value];
  if (!labelId) {
    throw new ActionError(ERROR_CODES.PARSE_FAILED, `仓库中没有标签「${action.value}」`);
  }

  // 幂等：已经贴了就不重复执行
  if (bundle.labels.some((l) => l.toLowerCase() === action.value.toLowerCase())) {
    return { applied: false, undo: null };
  }

  await addLabelsToIssue(bundle.nodeId, [labelId], { token });

  return {
    applied: true,
    undo: {
      key: bundle.key,
      action,
      previousValue: null, // 此前没有这个 label
      issueNodeId: bundle.nodeId,
      targetId: labelId,
      executedAt: now,
    },
  };
}

async function applyAssignee(
  bundle: Awaited<ReturnType<typeof fetchIssueBundle>>,
  action: SuggestedAction,
  token: string,
  now: number
): Promise<ExecuteResult> {
  if (bundle.assignees.some((a) => a.toLowerCase() === action.value.toLowerCase())) {
    return { applied: false, undo: null };
  }

  const userId = await fetchUserId(action.value, { token });
  await addAssigneesToIssue(bundle.nodeId, [userId], { token });

  return {
    applied: true,
    undo: {
      key: bundle.key,
      action,
      previousValue: null,
      issueNodeId: bundle.nodeId,
      targetId: userId,
      executedAt: now,
    },
  };
}

async function applyMilestone(
  bundle: Awaited<ReturnType<typeof fetchIssueBundle>>,
  action: SuggestedAction,
  token: string,
  now: number
): Promise<ExecuteResult> {
  const milestoneId = bundle.milestoneIds[action.value];
  if (!milestoneId) {
    throw new ActionError(ERROR_CODES.PARSE_FAILED, `仓库中没有里程碑「${action.value}」`);
  }
  if (bundle.milestone === action.value) {
    return { applied: false, undo: null };
  }

  // 记录原 milestone 的 id，撤销时恢复
  const previousId = bundle.milestone ? bundle.milestoneIds[bundle.milestone] ?? null : null;
  await setIssueMilestone(bundle.nodeId, milestoneId, { token });

  return {
    applied: true,
    undo: {
      key: bundle.key,
      action,
      previousValue: bundle.milestone,
      issueNodeId: bundle.nodeId,
      targetId: previousId ?? '',
      executedAt: now,
    },
  };
}

/**
 * 撤销一个写操作。
 *
 * 有效期检查是硬性的：超过 UNDO_TTL_MS 后状态可能已被他人改变，
 * 盲目回滚比不撤销更危险（ADR-019）。
 */
export async function undoAction(undo: UndoRecord, token: string, now = Date.now()): Promise<void> {
  const settings = await getSettings();
  if (settings.readOnly) {
    throw new ActionError(ERROR_CODES.READ_ONLY_MODE, '当前为只读模式，已阻止写操作');
  }

  const age = now - undo.executedAt;
  if (age > UNDO_TTL_MS) {
    throw new ActionError(ERROR_CODES.PARSE_FAILED, '撤销已过期（超过 5 分钟），请手动处理');
  }

  switch (undo.action.kind) {
    case 'label':
      await removeLabelsFromIssue(undo.issueNodeId, [undo.targetId], { token });
      return;
    case 'assignee':
      await removeAssigneesFromIssue(undo.issueNodeId, [undo.targetId], { token });
      return;
    case 'milestone':
      // previousValue 为 null 表示原本没有 milestone，撤销即清空
      await setIssueMilestone(undo.issueNodeId, undo.targetId || null, { token });
      return;
    default:
      throw new ActionError(ERROR_CODES.PARSE_FAILED, '不支持撤销该动作');
  }
}

// 单独引入避免循环依赖，同时让常量来源唯一
export { GithubError };
