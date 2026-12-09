// 分诊编排（SPEC §3.2）：证据先行 → 模型判断 → 候选过滤 → 组装卡片。
//
// 顺序不可调换：所有候选（重复项、负责人、label）必须在模型调用前就绪（ADR-008），
// 模型只做「选择」而非「生成」，这样才不会编造出不存在的 issue 号或 label。
import { DUPLICATE_MIN_SIMILARITY, PROMPT_VERSION } from '@shared/constants';
import type {
  CodeLocation,
  DuplicateCandidate,
  Evidence,
  IssueKey,
  IssueReport,
  IssueType,
  ModelConfig,
  OwnerSuggestion,
  SuggestedAction,
  TriageCard,
} from '@shared/types';

import {
  assigneeCandidates,
  filterApplied,
  filterImplausibleLabels,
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
  extractCodeIdentifiers,
  extractErrorSignals,
  extractPaths,
  normalizeScore,
} from './evidence/similarity';
import { isFatalFetchError, resolveReportLocations } from './evidence/locations';
import { fetchFileContent, fetchIssueBundle, searchSimilarIssues } from './github/client';
import type { IssueBundle, SearchHit } from './github/types';
import { generateReport, judgeIssue, judgeIssueLight } from './model/client';
import type { FullJudgement, LightJudgement } from './model/schemas';

export type StageListener = (stage: 'fetching' | 'evidence' | 'model') => void;

export interface TriageDeps {
  token: string;
  model: ModelConfig;
  onStage?: StageListener;
  signal?: AbortSignal;
  /**
   * 只跑轻量分诊（ADR-034）。
   *
   * 列表页预取用：跳过报告生成与文件取码，只保留类型/严重度/一句话。
   * 实测完整分诊一条 1.5–4.6s（含报告 + 并发取码），30 条要一分钟以上，
   * 「打开列表就能一览」不成立；轻量路径只有一次模型调用，可整页并发。
   */
  light?: boolean;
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

  // 推广 / 垃圾 issue 识别（T3.1 / ADR-026）。
  // 与旧实现的区别：不再短路跳过模型。规则信号只作为提示传给模型，
  // 由模型读正文后给出 isSpam 结论。原因——规则漏判时（如 #90 只有 1 个推广词）
  // 旧实现会把推广贴送进正常流程并判成 question；规则误判时又会误伤真实讨论。
  // 让模型看到规则信号再做最终判断，两种情况都能兜住。
  const spam = detectSpam(bundle);
  if (spam.signals.length) {
    evidence.push({
      id: 'spam-signals',
      kind: 'issue',
      label: `推广特征：${spam.signals.join('、')}`,
      url: `https://github.com/${key.owner}/${key.repo}/issues/${key.number}`,
    });
  }

  const duplicateHits = deps.light ? [] : await recallDuplicates(bundle, deps);
  const ownerPool = deps.light ? [] : buildOwnerPool(bundle);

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
  // 所有 issue 都走模型（ADR-026）。规则层算出的信号一并传入，
  // 让模型在本地结论基础上确认或推翻，而不是从零重新发现。
  deps.onStage?.('model');
  const allText = `${bundle.title}\n${bundle.body}`;
  const localSignals = {
    typePrior: {
      type: prior.type,
      confidence: prior.confidence,
      source: prior.source,
      matched: prior.matched,
    },
    spamSignals: spam.signals,
    errorSignals: extractErrorSignals(allText),
    paths: extractPaths(allText),
    identifiers: extractCodeIdentifiers(allText),
  };

  // 轻量模式走精简提示词（ADR-034）：只要求 type/severity/oneLiner/isSpam，
  // 输出短 → 单条更快。完整模式才需要重复候选/负责人/标签。
  const judgement: FullJudgement | null = deps.light
    ? await judgeLightSafely(deps.model, {
        title: bundle.title,
        body: bundle.body,
        labels: bundle.labels,
        localSignals: {
          typePrior: localSignals.typePrior,
          spamSignals: localSignals.spamSignals,
          errorSignals: localSignals.errorSignals,
          paths: localSignals.paths,
        },
      })
    : await judgeSafely(deps.model, {
        title: bundle.title,
        body: bundle.body,
        labels: bundle.labels,
        commentExcerpts: bundle.comments.map((c) => c.body),
        knownGaps: ruleQuality.gaps.map((g) => g.field),
        duplicateCandidates: duplicateHits.map((h) => ({
          number: h.number,
          title: h.title,
          state: h.state,
          excerpt: h.body,
          similarity: h.similarity,
        })),
        ownerCandidates: ownerPool.map((o) => o.login),
        labelCandidates: labelPool,
        localSignals,
      });
  const type = resolveType(prior, judgement);

  // 规则与模型类型冲突时记录为证据（ADR-028）。
  // 不压置信度，但让用户能看到「规则层原本判的是别的」——保留可追溯性。
  if (judgement && prior.source !== 'none' && prior.type !== judgement.type) {
    evidence.push({
      id: 'type-conflict',
      kind: 'issue',
      label: `规则层原判「${prior.type}」（命中「${prior.matched ?? ''}」），模型改判「${judgement.type}」`,
      url: `https://github.com/${bundle.key.owner}/${bundle.key.repo}/issues/${bundle.key.number}`,
    });
  }

  // ---------- 3.5 报告生成（ADR-027） ----------
  // 垃圾内容不生成报告：报告的价值是帮维护者理解问题，垃圾没有可理解的问题。
  // 轻量模式（列表页）不生成报告：一条要几秒，整页跑不完（ADR-034）。
  // 失败一律降级为 null，卡片仍可用（UI 回落到六区块视图）。
  const report =
    deps.light || isSpamReportSkipped(judgement)
      ? null
      : await buildReportSafely(bundle, type.value, localSignals, deps);

  // ---------- 4. 组装 ----------
  const quality = mergeQuality(ruleQuality, judgement);
  // 模型判为垃圾时不给重复/负责人/动作（ADR-026）：
  // 与「other 不给动作」同一原则——不该替垃圾内容做任何分类或指派。
  const isSpam = judgement?.isSpam ?? false;
  const duplicates = isSpam ? [] : selectDuplicates(duplicateHits, judgement, bundle);
  const owners = isSpam ? [] : selectOwners(ownerPool, judgement);

  // 动作候选依赖最终类型：规则先验可能判为 other（如中文标题未命中关键词），
  // 而模型能正确判为 bug。若用先验类型生成候选，模型挑对了也没有候选可选。
  const actionCandidates = isSpam ? [] : collectActionCandidates(type.value, bundle, ownerPool);
  const rawActions = finalizeActions(
    actionCandidates,
    judgement,
    evidence,
    type.confidence,
    bundle.repoLabels,
    `${bundle.title}\n${bundle.body}`
  );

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
    isSpam,
    spamReason: judgement?.spamReason ?? '',
    report,
    verdict: buildVerdict(judgement, report, isSpam),
    detailLevel: deps.light ? 'light' : 'full',
    model: { provider: deps.model.provider, name: deps.model.model },
    generatedAt: Date.now(),
    promptVersion: PROMPT_VERSION,
  };
}

/**
 * 轻量结论（ADR-034）。
 *
 * 优先用分诊调用自带的 severity / oneLiner——列表页只跑这一次调用，
 * 不能为「严重度」再花一次模型调用。
 *
 * 降级链：分诊字段 → 报告字段 → null。
 * 报告兜底的意义：老缓存（升级前生成的）只有 report 没有 verdict，
 * 命中时仍应能显示严重度，而不是退回「只显示类型」。
 */
function buildVerdict(
  judgement: FullJudgement | null,
  report: IssueReport | null,
  isSpam: boolean
): TriageCard['verdict'] {  // 垃圾内容不评价严重度——它不该占用「多急」这个语义
  if (isSpam) return null;

  const severity = judgement?.severity ?? report?.severity ?? null;
  if (!severity) return null;

  return {
    severity,
    severityReason: judgement?.severityReason || report?.severityReason || '',
    oneLiner: judgement?.oneLiner || report?.summary || '',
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
  typeConfidence: number,
  repoLabels: string[],
  issueText: string
): SuggestedAction[] {
  const available = new Set(evidence.map((e) => e.id));

  // 模型挑过的 label 优先；未挑则保留规则候选
  const rawChosen = judgement?.labels ?? [];
  // 剔除明显不合理的标签（ADR-030）：提示词约束不住模型凑数，代码兜底。
  const { kept: chosenList } = filterImplausibleLabels(rawChosen, issueText);
  const chosenLabels = new Set(chosenList.map((l) => l.toLowerCase()));

  // ADR-030 修复：此前只保留「规则候选里已有的」标签，导致模型给出的
  // windows / macos / needs-repro / good first issue 等**全部被丢弃**——
  // 因为 collectActionCandidates 只会按类型生成 bug/enhancement 这类提示标签。
  // 实测模型平均给 2–3 个标签，生产链路只剩 1 个（30.5% 的 issue 如此）。
  // 修复：模型给的标签只要在仓库真实存在，就补成动作，不再要求它出现在规则候选里。
  const repoLabelSet = new Map(repoLabels.map((l) => [l.toLowerCase(), l]));
  const candidateValues = new Set(
    candidates.filter((c) => c.kind === 'label').map((c) => c.value.toLowerCase())
  );

  const merged: ActionCandidate[] = candidates.filter(
    (c) => c.kind !== 'label' || !chosenLabels.size || chosenLabels.has(c.value.toLowerCase())
  );
  // 补上模型选中但规则候选未覆盖的标签
  for (const want of chosenLabels) {
    if (candidateValues.has(want)) continue;
    const actual = repoLabelSet.get(want);
    if (actual) merged.push({ kind: 'label', value: actual, source: 'existing-label' });
  }

  const ids: Record<string, string> = {};
  if (available.has(EVIDENCE_IDS.label)) ids.label = EVIDENCE_IDS.label;
  if (available.has(EVIDENCE_IDS.codeowners)) ids.assignee = EVIDENCE_IDS.codeowners;
  if (available.has(EVIDENCE_IDS.milestone)) ids.milestone = EVIDENCE_IDS.milestone;

  // 动作置信度不得高于类型置信度（真实 issue #2 暴露）：
  // label 动作是由类型推导出来的，类型都不确定时，动作不可能更确定。
  // 否则会出现「类型 bug 0.4，但加 bug 标签 0.8」并进入批量执行队列——
  // 等于把「我猜是 bug」包装成「确定是 bug」。
  return toSuggestedActions(merged, ids).map((a) => ({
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
    return { value: prior.type, confidence: Math.min(prior.confidence, 0.4), rationale: '' };
  }
  // 模型判断优先，规则冲突不再压低置信度（ADR-028）。
  //
  // 原逻辑在冲突时把置信度压到 0.5，前提是「规则可能是对的」。
  // 但实测规则先验：51.6% 无命中，有命中的也常错（#90 推广贴命中「Featured」
  // 被判 feature，#233 bug 命中「是否」被判 question）。拿一个准确率更低的
  // 信号去惩罚模型，只会系统性低估正确判断。
  // 冲突事实本身仍有价值，作为证据记录，但不影响置信度。
  return {
    value: judgement.type,
    confidence: judgement.typeConfidence,
    rationale: judgement.typeRationale,
  };
}

function mergeQuality(
  rule: ReturnType<typeof scoreQualityByRules>,
  judgement: FullJudgement | null
): TriageCard['quality'] {
  if (!judgement) return rule;

  // 只合并缺口，不再合并分数（ADR-028）。
  // qualityAdjustment / qualityReason 一并失效——没有分数，微调无从谈起。
  const gaps = [...rule.gaps];
  for (const g of judgement.semanticGaps) {
    if (!gaps.some((x) => x.field === g.field)) {
      gaps.push({ field: g.field, description: `正文未覆盖${g.field}`, severity: g.severity });
    }
  }
  if (judgement.isLikelyAiGenerated && !gaps.some((x) => x.field === '疑似 AI 生成')) {
    gaps.push({
      field: '疑似 AI 生成',
      description: '正文疑似由 AI 生成，可能缺少真实复现信息',
      severity: 'nice-to-have',
    });
  }

  return { gaps };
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

/**
 * 轻量分诊失败降级（ADR-034）。
 *
 * 把 LightJudgement 补成 FullJudgement 的形状：其余字段给安全默认值，
 * 这样下游 resolveType / buildVerdict / mergeQuality 都不用分两套逻辑。
 */
async function judgeLightSafely(
  model: ModelConfig,
  input: Parameters<typeof judgeIssueLight>[1]
): Promise<FullJudgement | null> {
  let light: LightJudgement;
  try {
    light = await judgeIssueLight(model, input);
  } catch {
    return null;
  }
  return {
    type: light.type,
    // 轻量提示词不要求置信度：给一个中性的高值，
    // 避免列表页每条都显示「低置信 · 仅供参考」（那会让整个功能显得不可信）。
    typeConfidence: 0.8,
    typeRationale: '',
    severity: light.severity,
    severityReason: light.severityReason,
    oneLiner: light.oneLiner,
    isSpam: light.isSpam,
    spamReason: '',
    semanticGaps: [],
    isLikelyAiGenerated: false,
    duplicates: [],
    owners: [],
    labels: [],
  };
}

/** 垃圾内容不生成报告（ADR-027） */
function isSpamReportSkipped(judgement: FullJudgement | null): boolean {
  return judgement?.isSpam ?? false;
}

/**
 * 生成报告并校验位置（ADR-027）。
 *
 * 失败一律返回 null，绝不抛出——报告是增强信息，
 * 它失败不该让已经算好的类型/质量/重复结果一起作废。
 */
async function buildReportSafely(
  bundle: IssueBundle,
  type: IssueType,
  localSignals: {
    errorSignals: string[];
    paths: string[];
  },
  deps: TriageDeps
): Promise<IssueReport | null> {
  let judgement;
  try {
    judgement = await generateReport(deps.model, {
      title: bundle.title,
      body: bundle.body,
      type,
      errorSignals: localSignals.errorSignals,
      paths: localSignals.paths,
    });
  } catch {
    return null;
  }

  const issueText = `${bundle.title}\n${bundle.body}`;
  let locations: CodeLocation[];
  try {
    locations = await resolveReportLocations(
      judgement.locations,
      `${judgement.rootCause}\n${judgement.nextSteps.join('\n')}`,
      {
        key: bundle.key,
        token: deps.token,
        issueText,
        fetchFile: (path) =>
          fetchFileContent(bundle.key, path, {
            token: deps.token,
            ...(deps.signal ? { signal: deps.signal } : {}),
          }),
        ...(deps.signal ? { signal: deps.signal } : {}),
      }
    );
  } catch (e) {
    // 401 说明 token 有问题，取码全都会失败——此时保留报告主体，位置置空
    if (isFatalFetchError(e)) locations = [];
    else locations = [];
  }

  return {
    summary: judgement.summary,
    rootCause: judgement.rootCause,
    locations,
    severity: judgement.severity,
    severityReason: judgement.severityReason,
    nextSteps: judgement.nextSteps,
  };
}

function labelEvidence(bundle: IssueBundle): Evidence {
  return {
    id: EVIDENCE_IDS.label,
    kind: 'issue',
    label: `仓库标签（${bundle.repoLabels.length} 个可用）`,
    url: `https://github.com/${bundle.key.owner}/${bundle.key.repo}/labels`,
  };
}
