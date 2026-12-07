// 分诊编排（SPEC §3.2）：证据先行 → 模型判断 → 候选过滤 → 组装卡片。
//
// 顺序不可调换：所有候选（重复项、负责人、label）必须在模型调用前就绪（ADR-008），
// 模型只做「选择」而非「生成」，这样才不会编造出不存在的 issue 号或 label。
import { DUPLICATE_MIN_SIMILARITY, PROMPT_VERSION } from '@shared/constants';
import type {
  DuplicateCandidate,
  Evidence,
  IssueKey,
  IssueType,
  ModelConfig,
  OwnerSuggestion,
  SuggestedAction,
  TriageCard,
} from '@shared/types';

import {
  assigneeCandidates,
  filterApplied,
  labelCandidates,
  milestoneCandidates,
  toSuggestedActions,
  type ActionCandidate,
} from './evidence/actions';
import { dismissalPenalty, readDismissals } from './dismissals';
import { extractFilePathsFromText, matchOwners, normalizeOwner, parseCodeowners } from './evidence/codeowners';
import { buildEvidence, inferTypePrior, scoreQualityByRules } from './evidence/rules';
import { detectSpam } from './evidence/spam';
import {
  bm25Score,
  buildIndex,
  buildSearchQuery,
  buildWeightedDoc,
  normalizeScore,
} from './evidence/similarity';
import { fetchIssueBundle, searchSimilarIssues } from './github/client';
import type { IssueBundle, SearchHit } from './github/types';
import { judgeIssue } from './model/client';
import type { FullJudgement } from './model/schemas';

export type StageListener = (stage: 'fetching' | 'evidence' | 'model') => void;

export interface TriageDeps {
  token: string;
  model: ModelConfig;
  onStage?: StageListener;
  signal?: AbortSignal;
}

/** 证据 id 常量，保证动作能引用到对应证据 */
const EVIDENCE_IDS = {
  label: 'labels',
  codeowners: 'codeowners',
  milestone: 'milestones',
} as const;

export async function triageIssue(key: IssueKey, deps: TriageDeps): Promise<TriageCard> {
  // ---------- 1. 拉数据 ----------
  deps.onStage?.('fetching');
  const bundle = await fetchIssueBundle(key, {
    token: deps.token,
    ...(deps.signal ? { signal: deps.signal } : {}),
  });

  // ---------- 2. 证据与候选（全部在模型之前完成） ----------
  deps.onStage?.('evidence');
  const evidence = buildEvidence(bundle);
  const prior = inferTypePrior(bundle);
  const ruleQuality = scoreQualityByRules(bundle.body);

  // 推广 / 垃圾 issue 短路（T3.1）。
  // 这类内容不该进模型：既浪费调用，又容易被判成 question 并建议打标签——
  // 那等于替垃圾信息做分类，比不处理更糟。直接归 other 且不给任何动作。
  const spam = detectSpam(bundle);
  if (spam.isSpam) {
    evidence.push({
      id: 'spam-signals',
      kind: 'issue',
      label: `疑似推广/垃圾：${spam.signals.join('、')}`,
      url: `https://github.com/${key.owner}/${key.repo}/issues/${key.number}`,
    });
    return {
      key,
      issueTitle: bundle.title,
      type: { value: 'other', confidence: 0.9 },
      quality: ruleQuality,
      duplicates: [],
      owners: [],
      actions: [],
      evidence,
      model: { provider: deps.model.provider, name: deps.model.model },
      generatedAt: Date.now(),
      promptVersion: PROMPT_VERSION,
    };
  }

  const duplicateHits = await recallDuplicates(bundle, deps);
  const ownerPool = buildOwnerPool(bundle);

  const labelPool = bundle.repoLabels;
  // 注意：label 候选依赖最终类型，而最终类型要等模型返回，因此这里先不生成，
  // 放到第 4 步用 resolveType 的结果计算（见 collectActionCandidates 调用处）。

  // 补两条证据，让动作可以引用（无证据的动作会被丢弃）
  if (labelPool.length && !evidence.some((e) => e.id === EVIDENCE_IDS.label)) {
    evidence.push(labelEvidence(bundle));
  }
  if (bundle.openMilestones.length && !evidence.some((e) => e.id === EVIDENCE_IDS.milestone)) {
    evidence.push({
      id: EVIDENCE_IDS.milestone,
      kind: 'issue',
      label: `开放里程碑：${bundle.openMilestones.join(', ')}`,
      url: `https://github.com/${bundle.key.owner}/${bundle.key.repo}/milestones`,
    });
  }

  // ---------- 3. 模型判断 ----------
  deps.onStage?.('model');
  const judgement = await judgeSafely(deps.model, {
    title: bundle.title,
    body: bundle.body,
    labels: bundle.labels,
    commentExcerpts: bundle.comments.map((c) => c.body),
    baseQualityScore: ruleQuality.score,
    knownGaps: ruleQuality.gaps.map((g) => g.field),
    duplicateCandidates: duplicateHits.map((h) => ({
      number: h.number,
      title: h.title,
      state: h.state,
      excerpt: h.body,
    })),
    ownerCandidates: ownerPool.map((o) => o.login),
    labelCandidates: labelPool,
  });

  // ---------- 4. 组装 ----------
  const type = resolveType(prior, judgement);
  const quality = mergeQuality(ruleQuality, judgement);
  const duplicates = selectDuplicates(duplicateHits, judgement, bundle);
  const owners = selectOwners(ownerPool, judgement);

  // 动作候选依赖最终类型：规则先验可能判为 other（如中文标题未命中关键词），
  // 而模型能正确判为 bug。若用先验类型生成候选，模型挑对了也没有候选可选。
  const actionCandidates = collectActionCandidates(type.value, bundle, ownerPool);
  const rawActions = finalizeActions(actionCandidates, judgement, evidence, type.confidence);

  // 应用用户的历史否决（T3.4）：被否决过的建议降低置信度，
  // 降到低置信区间后 UI 自然不再给执行入口。
  const dismissals = await readDismissals(key);
  const actions = rawActions.map((a) => {
    const penalty = dismissalPenalty(dismissals, a.kind, a.value);
    if (penalty === 0) return a;
    return { ...a, confidence: Math.max(0, Number((a.confidence - penalty).toFixed(2))) };
  });

  return {
    key,
    issueTitle: bundle.title,
    type,
    quality,
    duplicates,
    owners,
    actions,
    evidence,
    model: { provider: deps.model.provider, name: deps.model.model },
    generatedAt: Date.now(),
    promptVersion: PROMPT_VERSION,
  };
}

// ---------- 重复检测 ----------

interface ScoredHit extends SearchHit {
  similarity: number;
}

/** SPEC §7.1：Search 召回 20 条 → 本地 BM25 打分 → 取 top5 交模型 */
async function recallDuplicates(bundle: IssueBundle, deps: TriageDeps): Promise<ScoredHit[]> {
  const query = buildSearchQuery({ title: bundle.title, body: bundle.body });
  if (!query.trim()) return [];

  let hits: SearchHit[];
  try {
    hits = await searchSimilarIssues(bundle.key, query, {
      token: deps.token,
      ...(deps.signal ? { signal: deps.signal } : {}),
    });
  } catch {
    // 检索失败不应让整次分诊失败，降级为「无重复候选」
    return [];
  }
  if (!hits.length) return [];

  const queryDoc = buildWeightedDoc({ title: bundle.title, body: bundle.body });
  const docs = hits.map((h) => buildWeightedDoc({ title: h.title, body: h.body }));
  const index = buildIndex([queryDoc, ...docs]);
  const selfScore = bm25Score(queryDoc, queryDoc, index);

  const scored = hits
    .map((h, i) => {
      const doc = docs[i];
      const raw = doc ? bm25Score(queryDoc, doc, index) : 0;
      return { ...h, similarity: normalizeScore(raw, selfScore) };
    })
    .filter((h) => h.similarity >= DUPLICATE_MIN_SIMILARITY)
    .sort((a, b) => b.similarity - a.similarity);

  return scored.slice(0, 5);
}

/** 模型只从召回结果里挑，且相似度取本地值（模型不参与打分） */
function selectDuplicates(
  hits: ScoredHit[],
  judgement: FullJudgement | null,
  bundle: IssueBundle
): DuplicateCandidate[] {
  const byNumber = new Map(hits.map((h) => [h.number, h]));
  const out: DuplicateCandidate[] = [];

  for (const pick of judgement?.duplicates ?? []) {
    const hit = byNumber.get(pick.number);
    if (!hit) continue; // 越界编号直接丢弃
    out.push({
      number: hit.number,
      title: hit.title,
      similarity: Number(hit.similarity.toFixed(2)),
      reason: pick.reason,
      state: hit.state === 'CLOSED' ? 'closed' : 'open',
    });
  }

  // 模型未挑任何项时，退回纯 BM25 的 top3，并标注为机器判断
  if (!out.length && hits.length) {
    for (const hit of hits.slice(0, 3)) {
      out.push({
        number: hit.number,
        title: hit.title,
        similarity: Number(hit.similarity.toFixed(2)),
        reason: `文本相似度 ${(hit.similarity * 100).toFixed(0)}%（未经模型确认）`,
        state: hit.state === 'CLOSED' ? 'closed' : 'open',
      });
    }
  }

  void bundle;
  return out;
}

// ---------- 负责人 ----------

interface OwnerPoolItem {
  login: string;
  module?: string;
  evidenceId: string;
}

/** 优先级：CODEOWNERS 路径匹配 → 关联 PR 作者（SPEC §7.3） */
function buildOwnerPool(bundle: IssueBundle): OwnerPoolItem[] {
  const pool: OwnerPoolItem[] = [];
  const seen = new Set<string>();

  const files = extractFilePathsFromText(`${bundle.title}\n${bundle.body}`);
  if (files.length && bundle.codeowners) {
    const rules = parseCodeowners(bundle.codeowners);
    const matches = matchOwners(rules, files);
    for (const m of matches) {
      for (const raw of m.owners) {
        const login = normalizeOwner(raw);
        if (!login || seen.has(login.toLowerCase())) continue;
        seen.add(login.toLowerCase());
        pool.push({ login, module: m.pattern, evidenceId: EVIDENCE_IDS.codeowners });
      }
    }
  }

  for (const pr of bundle.linkedPrs) {
    if (!pr.author) continue;
    const key = pr.author.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    pool.push({ login: pr.author, evidenceId: `pr-${pr.number}` });
  }

  return pool.slice(0, 5);
}

function selectOwners(pool: OwnerPoolItem[], judgement: FullJudgement | null): OwnerSuggestion[] {
  const byLogin = new Map(pool.map((p) => [p.login.toLowerCase(), p]));
  const out: OwnerSuggestion[] = [];

  for (const login of judgement?.owners ?? []) {
    const item = byLogin.get(login.toLowerCase());
    if (!item) continue; // 越界负责人丢弃
    out.push({
      login: item.login,
      ...(item.module ? { module: item.module } : {}),
      evidenceIds: [item.evidenceId],
    });
  }

  // 模型未挑时，退回 CODEOWNERS 匹配的前 2 个
  if (!out.length && pool.length) {
    for (const item of pool.slice(0, 2)) {
      out.push({
        login: item.login,
        ...(item.module ? { module: item.module } : {}),
        evidenceIds: [item.evidenceId],
      });
    }
  }

  return out;
}

// ---------- 动作 ----------

function collectActionCandidates(
  type: IssueType,
  bundle: IssueBundle,
  ownerPool: OwnerPoolItem[]
): ActionCandidate[] {
  // other 类型不给任何动作（T3.3）：
  // 既然无法归入已知类型，就不该指派负责人或设里程碑——
  // 那会把「无法判断」包装成「已判断」，误导维护者。
  if (type === 'other') return [];

  const labels = filterApplied(labelCandidates(type, bundle.repoLabels), bundle);
  const assignees = assigneeCandidates(
    ownerPool.map((o) => o.login),
    bundle
  );
  const milestones = milestoneCandidates(bundle);
  return [...labels, ...assignees, ...milestones];
}

function finalizeActions(
  candidates: ActionCandidate[],
  judgement: FullJudgement | null,
  evidence: Evidence[],
  typeConfidence: number
): SuggestedAction[] {
  const available = new Set(evidence.map((e) => e.id));

  // 模型挑过的 label 优先；未挑则保留规则候选
  const chosenLabels = new Set((judgement?.labels ?? []).map((l) => l.toLowerCase()));
  const filtered = chosenLabels.size
    ? candidates.filter(
        (c) => c.kind !== 'label' || chosenLabels.has(c.value.toLowerCase())
      )
    : candidates;

  const ids: Record<string, string> = {};
  if (available.has(EVIDENCE_IDS.label)) ids.label = EVIDENCE_IDS.label;
  if (available.has(EVIDENCE_IDS.codeowners)) ids.assignee = EVIDENCE_IDS.codeowners;
  if (available.has(EVIDENCE_IDS.milestone)) ids.milestone = EVIDENCE_IDS.milestone;

  // 动作置信度不得高于类型置信度（真实 issue #2 暴露）：
  // label 动作是由类型推导出来的，类型都不确定时，动作不可能更确定。
  // 否则会出现「类型 bug 0.4，但加 bug 标签 0.8」并进入批量执行队列——
  // 等于把「我猜是 bug」包装成「确定是 bug」。
  return toSuggestedActions(filtered, ids).map((a) => ({
    ...a,
    confidence: Math.min(a.confidence, typeConfidence),
  }));
}

// ---------- 合并 ----------

function resolveType(
  prior: ReturnType<typeof inferTypePrior>,
  judgement: FullJudgement | null
): TriageCard['type'] {
  if (!judgement) {
    return { value: prior.type, confidence: Math.min(prior.confidence, 0.4) };
  }
  // 规则与模型冲突时压低置信度：说明这条 issue 本身模糊
  if (prior.source !== 'none' && prior.type !== judgement.type) {
    return { value: judgement.type, confidence: Math.min(judgement.typeConfidence, 0.5) };
  }
  return { value: judgement.type, confidence: judgement.typeConfidence };
}

function mergeQuality(
  rule: ReturnType<typeof scoreQualityByRules>,
  judgement: FullJudgement | null
): TriageCard['quality'] {
  if (!judgement) return rule;

  const score = Math.max(0, Math.min(100, rule.score + judgement.qualityAdjustment));
  const deductions = [...rule.deductions];
  if (judgement.qualityAdjustment !== 0) {
    deductions.push({
      reason: judgement.qualityReason || '模型微调',
      points: Math.abs(judgement.qualityAdjustment),
    });
  }
  if (judgement.isLikelyAiGenerated) {
    deductions.push({ reason: '正文疑似 AI 生成', points: 10 });
  }

  const gaps = [...rule.gaps];
  for (const g of judgement.semanticGaps) {
    if (!gaps.some((x) => x.field === g.field)) {
      gaps.push({ field: g.field, description: `正文未覆盖${g.field}`, severity: g.severity });
    }
  }

  return { score, gaps, deductions };
}

/** 模型失败降级：返回 null，由各 resolve 函数回退到规则结果 */
async function judgeSafely(
  model: ModelConfig,
  input: Parameters<typeof judgeIssue>[1]
): Promise<FullJudgement | null> {
  try {
    return await judgeIssue(model, input);
  } catch {
    return null;
  }
}

function labelEvidence(bundle: IssueBundle): Evidence {
  return {
    id: EVIDENCE_IDS.label,
    kind: 'issue',
    label: `仓库标签（${bundle.repoLabels.length} 个可用）`,
    url: `https://github.com/${bundle.key.owner}/${bundle.key.repo}/labels`,
  };
}
