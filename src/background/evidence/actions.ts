// 建议动作候选（SPEC §5.1 SuggestedAction）。
//
// 设计原则：动作只能从「仓库真实存在的东西」里选——已存在的 label、已知的负责人。
// 不允许模型凭空编造 label 名，否则用户点下去会失败。
import type { IssueType, SuggestedAction } from '@shared/types';

import type { IssueBundle } from '../github/types';

/**
 * 类型 → 候选 label 名。
 * 只作为「优先尝试」，实际输出前必须与仓库已有 label 求交集。
 */
const TYPE_TO_LABEL_HINTS: Record<IssueType, string[]> = {
  bug: ['bug', 'type: bug', 'defect', 'kind/bug'],
  feature: ['enhancement', 'feature', 'type: feature', 'kind/feature'],
  question: ['question', 'type: question', 'kind/question'],
  docs: ['documentation', 'docs', 'type: docs'],
  security: ['security', 'type: security'],
  other: [],
};

export interface ActionCandidate {
  kind: SuggestedAction['kind'];
  value: string;
  /** 该候选来自哪里，用于生成证据与解释 */
  source: 'label-hint' | 'existing-label' | 'codeowner' | 'pr-author' | 'milestone';
}

/**
 * 生成 label 候选：类型提示 ∩ 仓库已有 label。
 * 若仓库没有任何匹配的 label，返回空——宁缺毋滥，不凭空造 label。
 */
export function labelCandidates(type: IssueType, existingLabels: string[]): ActionCandidate[] {
  const hints = TYPE_TO_LABEL_HINTS[type];
  if (!hints.length) return [];

  const lower = new Map(existingLabels.map((l) => [l.toLowerCase(), l]));
  const out: ActionCandidate[] = [];
  const used = new Set<string>();

  for (const hint of hints) {
    const actual = lower.get(hint.toLowerCase());
    if (actual && !used.has(actual)) {
      used.add(actual);
      out.push({ kind: 'label', value: actual, source: 'label-hint' });
    }
  }
  return out;
}

/** 已在 issue 上的 label 不再建议（避免无意义动作） */
export function filterApplied(candidates: ActionCandidate[], bundle: IssueBundle): ActionCandidate[] {
  const applied = new Set(bundle.labels.map((l) => l.toLowerCase()));
  return candidates.filter((c) => c.kind !== 'label' || !applied.has(c.value.toLowerCase()));
}

/** assignee 候选：已有指派则不建议 */
export function assigneeCandidates(logins: string[], bundle: IssueBundle): ActionCandidate[] {
  const assigned = new Set(bundle.assignees.map((a) => a.toLowerCase()));
  const seen = new Set<string>();
  const out: ActionCandidate[] = [];
  for (const login of logins) {
    const key = login.toLowerCase();
    if (assigned.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: 'assignee', value: login, source: 'codeowner' });
  }
  return out;
}

/** milestone 候选：仓库当前 milestone 只有一个时才建议，否则不做猜测 */
export function milestoneCandidates(bundle: IssueBundle): ActionCandidate[] {
  if (bundle.milestone) return [];
  const open = bundle.openMilestones;
  if (!open || open.length !== 1) return [];
  const only = open[0];
  if (!only) return [];
  return [{ kind: 'milestone', value: only, source: 'milestone' }];
}

/**
 * 把候选转成契约里的 SuggestedAction，附带证据 id。
 * 无证据的动作在此被丢弃——与 sanitizeTriageCard 形成双重保障。
 */
export function toSuggestedActions(
  candidates: ActionCandidate[],
  evidenceIds: Record<string, string>
): SuggestedAction[] {
  const out: SuggestedAction[] = [];
  for (const c of candidates) {
    const evidenceId = evidenceIds[c.kind];
    if (!evidenceId) continue;
    out.push({
      kind: c.kind,
      value: c.value,
      confidence: c.source === 'label-hint' ? 0.8 : 0.6,
      evidenceIds: [evidenceId],
    });
  }
  return out;
}
