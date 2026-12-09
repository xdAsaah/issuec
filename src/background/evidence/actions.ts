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
 * 标签合理性校验（ADR-030）。
 *
 * 存在的理由：提示词里写「不满足条件就不要给」，实测模型仍会凑数——
 * 95 条里 67 条给满 3 个标签，needs-repro 给了 43 条（45%），
 * 其中多数正文已有完整复现步骤；good first issue 给了 34 条，
 * 全是并发、状态机、协议设计这类复杂问题。**提示词约束不住，必须代码兜底。**
 *
 * 只做「有明确反证就剔除」这一件事，不做正面判断：
 * 无法证明该给，也无法证明不该给时，保留模型的判断。
 */
export function filterImplausibleLabels(
  labels: string[],
  text: string
): { kept: string[]; dropped: { label: string; reason: string }[] } {
  const kept: string[] = [];
  const dropped: { label: string; reason: string }[] = [];

  // 正文是否已有可复现信息
  const hasReproSteps = /复现步骤|复现方式|重现步骤|steps to reproduce|how to reproduce|to reproduce/i.test(text);
  const hasEnvInfo = /环境|environment|Windows|macOS|Linux|Node\.?js?\s*v?\d|版本|version|commit|提交/i.test(text);
  // 是否属于「复杂问题」——这类不该标 good first issue
  const isComplex = /并发|竞态|race|死锁|状态机|协议|protocol|架构|性能|优化|事务|一致性|schema|迁移/i.test(text);
  /**
   * 「新增能力」类改动也不适合 good first issue（ADR-035）。
   *
   * 实测 #323「把飞书群 bot 作为一种 Agent」被判 good first issue——
   * 它要新增一种 Agent 类型并通用化交互逻辑，涉及架构扩展，
   * 绝不是新人能独立完成的。而正文里没有任何「并发/协议」等关键词，
   * 原规则因此漏判。
   */
  const isNewCapability = /新增一种|新增.*类型|新的.*类型|通用化|抽象为|重构|改为通用|通用解决方案|插件化/i.test(
    text
  );

  for (const label of labels) {
    const low = label.toLowerCase();

    // needs-repro：正文已有复现步骤就剔除
    if (/needs.?repro/.test(low) && hasReproSteps) {
      dropped.push({ label, reason: '正文已含复现步骤' });
      continue;
    }

    // needs-info：正文已有环境/版本信息就剔除
    if (/needs.?info/.test(low) && hasEnvInfo) {
      dropped.push({ label, reason: '正文已含环境/版本信息' });
      continue;
    }

    // good first issue：涉及复杂主题或新增能力就剔除
    if (/good.?first/.test(low) && (isComplex || isNewCapability)) {
      dropped.push({
        label,
        reason: isComplex ? '涉及并发/状态机/架构等复杂主题' : '涉及新增能力/架构扩展',
      });
      continue;
    }

    // 平台标签：正文完全没提到该平台就剔除
    const platform = /^(windows|macos|linux|android|ios)$/i.exec(label);
    if (platform) {
      const p = (platform[1] ?? '').toLowerCase();
      const alias =
        p === 'windows' ? /windows|win32|win64/i : p === 'macos' ? /macos|mac os|darwin|osx/i : new RegExp(p, 'i');
      if (!alias.test(text)) {
        dropped.push({ label, reason: `正文未提到 ${label}` });
        continue;
      }
    }

    kept.push(label);
  }

  return { kept, dropped };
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
