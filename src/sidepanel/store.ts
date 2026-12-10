// 侧边栏状态机（SPEC §8.2）。
import { create } from 'zustand';

import { parseIssueFromUrl, parseRepoFromPageUrl } from '@shared/issue-url';
import { issueKeyToString } from '@shared/types';
import type {
  AuthStatus,
  CommentDraft,
  CurrentIssue,
  IssueKey,
  RepoIssueSummary,
  Settings,
  SuggestedAction,
  TriageCard,
  TriageStage,
  UndoRecord,
} from '@shared/types';
import { HIGH_CONFIDENCE, REPO_SCAN } from '@shared/constants';
import { ApiError, call, subscribe } from './api';

type Phase = 'idle' | 'loading' | 'ready' | 'error';

const ACTION_KIND_TEXT: Record<SuggestedAction['kind'], string> = {
  label: '已添加标签',
  assignee: '已指派',
  milestone: '已设置里程碑',
};

/** 写操作后的可撤销提示 */
interface UndoToast {
  undo: UndoRecord;
  /** 展示文案，如「已添加标签 bug」 */
  label: string;
}

/**
 * 当前活动标签页的识别结果（ADR-054）。
 *
 * 必须区分三种情况，否则「切到非 issue 页」会被错误地回落到上一条落盘值：
 * - found：标签页就是一条 issue，以它为准
 * - not-issue：标签页可读但明确不是 issue 详情页（列表页 / PR 页）→ 应清空
 * - unknown：读不到标签页（权限异常、chrome.tabs 不可用）→ 才允许回落落盘值
 */
type TabIssueLookup =
  | { kind: 'found'; issue: CurrentIssue }
  | { kind: 'not-issue' }
  | { kind: 'unknown' };

/**
 * 读当前活动标签页 URL 识别 issue（ADR-022 / ADR-054）。
 *
 * 这是**权威来源**：用户看到的是哪个页面，侧边栏就该分析哪一条。
 * 落盘值只反映 content script 最后一次上报，会滞后。
 */
async function lookupActiveTabIssue(): Promise<TabIssueLookup> {
  let tabs: chrome.tabs.Tab[];
  try {
    tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  } catch {
    return { kind: 'unknown' };
  }
  const url = tabs[0]?.url;
  if (!url) return { kind: 'unknown' };

  const key = parseIssueFromUrl(url);
  if (!key) return { kind: 'not-issue' };

  return {
    kind: 'found',
    issue: {
      key,
      // 标题此时拿不到（DOM 在页面侧），先留空，卡片返回后会显示真实标题
      title: '',
      url: url.split('#')[0] ?? url,
      detectedAt: Date.now(),
    },
  };
}

/**
 * 当前活动标签页属于哪个仓库（ADR-055）。
 *
 * 概览页的语义是「看整个仓库」，所以任意仓库内页面（详情页 / 列表页 / 代码页）
 * 都应识别，与列表扫描的严格匹配不同。
 */
async function repoFromActiveTab(): Promise<{ owner: string; repo: string } | null> {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const url = tabs[0]?.url;
    if (!url) return null;
    return parseRepoFromPageUrl(url);
  } catch {
    return null;
  }
}

/**
 * 扫描中止标志（ADR-055）。
 *
 * 放在模块作用域而非 state：它是「控制器」不是「视图数据」，
 * 进 state 会触发无意义的重渲染，且闭包里的 worker 需要读到最新值。
 */
let stopRequested = false;

interface State {
  phase: Phase;
  stage: TriageStage | null;
  card: TriageCard | null;
  /** 本次分诊耗时（毫秒），用于在卡片上展示「本地模型 · 4.2s」（T3.8） */
  elapsedMs: number | null;
  error: { code: string; message: string; retryable: boolean } | null;
  currentIssue: CurrentIssue | null;
  settings: Settings | null;
  auth: AuthStatus | null;

  /** 待确认的动作（非 null 时弹确认框） */
  pendingAction: SuggestedAction | null;
  /** 批量执行队列：确认一条后自动弹出下一条（T3.5） */
  batchQueue: SuggestedAction[];
  /** 本批已完成的数量，用于展示进度 */
  batchDone: number;
  actionBusy: boolean;
  undoToast: UndoToast | null;
  actionMessage: string | null;

  draft: CommentDraft | null;
  draftLoading: boolean;
  insertResult: string | null;

  // ---------- 仓库概览（ADR-055） ----------
  /** 概览页当前所在仓库；null 表示当前页面不属于任何仓库 */
  repoScope: { owner: string; repo: string } | null;
  /** 拉取到的 open issue 列表（只含编号/标题/更新时间） */
  repoIssues: RepoIssueSummary[];
  /** issue 编号 → 轻量分诊结果，扫描过程中逐条回填 */
  repoCards: Record<number, TriageCard>;
  /** 正在扫描 */
  scanning: boolean;
  /** 扫描进度：已完成 / 计划总数 */
  scanProgress: { done: number; total: number };
  /** 本次扫描失败的条数，结束时告知用户而不是静默 */
  scanFailed: number;
  /** 概览页的错误（拉列表失败） */
  repoError: string | null;

  init: () => Promise<void>;
  /**
   * 重新识别当前页面的 issue。
   *
   * hint 是 content script 上报的 issue（带页面标题）。只在它确实是当前活动页时采用，
   * 否则会被后台标签页的上报带偏（ADR-054）。
   */
  refreshIssue: (hint?: CurrentIssue | null) => Promise<void>;
  /**
   * 跑一次分诊。
   *
   * force=true 时跳过缓存强制重算（ADR-047）。
   * 此前这个方法从不传 force，导致用户改完 issue、换了模型、或对结论不满意时，
   * 点任何按钮拿到的都是同一份缓存结果——侧边栏显示的耗时是 0.0s，
   * 用户却以为「重新分析了」，实际上一个模型请求都没发。
   */
  runTriage: (force?: boolean) => Promise<void>;
  /** 等待一个仍在后台运行的任务结束（ADR-014） */
  awaitJob: (key: IssueKey) => Promise<void>;
  saveSettings: (s: Settings) => Promise<void>;
  loginPat: (token: string) => Promise<void>;

  requestAction: (action: SuggestedAction) => void;
  /** 把所有高置信动作排入队列，逐条确认（T3.5） */
  requestHighConfidenceActions: () => void;
  cancelAction: () => void;
  confirmAction: () => Promise<void>;
  undoLast: () => Promise<void>;
  dismissToast: () => void;
  generateDraft: (refreshStyle: boolean) => Promise<void>;
  insertDraft: (body: string) => Promise<void>;
  /** 否决一条建议，落盘后重新分诊（T3.4） */
  dismissSuggestion: (kind: SuggestedAction['kind'], value: string) => Promise<void>;

  // ---------- 仓库概览（ADR-055） ----------
  /** 拉取仓库 open issue 列表（不分析）；force=true 时忽略已加载结果重新拉 */
  loadRepoIssues: (force?: boolean) => Promise<void>;
  /** 扫描：逐条分析 repoIssues，带并发上限、进度与中止 */
  startScan: () => Promise<void>;
  /** 中止正在进行的扫描：当前批次跑完即停，已完成的结果保留 */
  stopScan: () => void;
}

export const useStore = create<State>((set, get) => ({
  phase: 'idle',
  stage: null,
  card: null,
  elapsedMs: null,
  error: null,
  currentIssue: null,
  settings: null,
  auth: null,
  pendingAction: null,
  batchQueue: [],
  batchDone: 0,
  actionBusy: false,
  undoToast: null,
  actionMessage: null,
  draft: null,
  draftLoading: false,
  insertResult: null,

  repoScope: null,
  repoIssues: [],
  repoCards: {},
  scanning: false,
  scanProgress: { done: 0, total: 0 },
  scanFailed: 0,
  repoError: null,

  async init() {
    subscribe((res) => {
      if (res.type === 'CURRENT_ISSUE') {
        // 后台标签页的 content script 也会上报（ADR-054）。
        // 若直接采用，用户在当前页看 #2、后台标签页里的 #1 一导航，
        // 侧边栏就被拉回 #1——正是「永远只显示第一个 issue」的成因之一。
        // 因此把上报值当 hint，交给 refreshIssue 用活动标签页校验。
        void get().refreshIssue(res.issue);
      }
      if (res.type === 'TRIAGE_PROGRESS') {
        set({ stage: res.stage, phase: 'loading' });
      }
    });

    const [settingsRes, authRes, issueRes] = await Promise.all([
      call({ type: 'GET_SETTINGS' }),
      call({ type: 'GET_AUTH_STATUS' }),
      call({ type: 'GET_CURRENT_ISSUE' }),
    ]);

    const storedIssue = issueRes.type === 'CURRENT_ISSUE' ? issueRes.issue : null;

    // 优先用「当前活动标签页」识别，落盘值只作兜底（ADR-054）。
    // 与 refreshIssue 同一个理由：落盘的是 content script 最后一次上报，
    // 用户已经在看别的 issue 时它还是旧的，会让侧边栏永远停在第一条。
    const lookup = await lookupActiveTabIssue();
    const currentIssue =
      lookup.kind === 'found' ? lookup.issue : lookup.kind === 'unknown' ? storedIssue : null;

    set({
      settings: settingsRes.type === 'SETTINGS' ? settingsRes.settings : null,
      auth: authRes.type === 'AUTH_STATUS' ? authRes.status : null,
      currentIssue,
    });

    if (!currentIssue) return;

    // 先查任务状态再决定动作（ADR-014）。
    // 侧边栏可能在 SW 被终止后重新打开，此时必须知道「上次那次分诊怎么样了」，
    // 而不是盲目重发一次（可能重复计费）或永远停在 loading。
    const jobRes = await call({ type: 'GET_JOB_STATUS', key: currentIssue.key });
    const job = jobRes.type === 'JOB_STATUS' ? jobRes.job : null;

    if (job?.status === 'running') {
      set({ phase: 'loading', stage: job.stage });
      // 任务仍在跑：轮询等待结果，而不是重发
      void get().awaitJob(currentIssue.key);
      return;
    }

    // done / failed / 无记录：都重新走一次分诊。
    // 若命中缓存则秒回，成本可忽略；failed 则借机重试一次。
    void get().runTriage();
  },

  /**
   * 等待一个仍在运行的任务结束。
   *
   * SW 终止后原任务的 Promise 已消失，这里只能轮询落盘状态。
   * 超过阈值由 background 标记为 failed，因此不会无限循环。
   */
  async awaitJob(key) {
    const deadline = Date.now() + 5 * 60 * 1000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1500));
      const res = await call({ type: 'GET_JOB_STATUS', key });
      const job = res.type === 'JOB_STATUS' ? res.job : null;

      if (!job) break;
      if (job.status === 'done') {
        // 任务已完成但卡片在缓存里，重新请求即可命中缓存
        void get().runTriage();
        return;
      }
      if (job.status === 'failed') {
        set({
          phase: 'error',
          stage: null,
          error: {
            code: job.errorCode ?? 'UNKNOWN',
            message: '上次分析被中断，可重试',
            retryable: true,
          },
        });
        return;
      }
      set({ phase: 'loading', stage: job.stage });
    }

    // 轮询超时：明确告知而非静默卡住
    set({
      phase: 'error',
      stage: null,
      error: { code: 'TIMEOUT', message: '分析耗时过长已停止等待，可重试', retryable: true },
    });
  },

  async refreshIssue(hint?: CurrentIssue | null) {
    // 标签页 URL 是唯一权威来源（ADR-054）。
    const lookup = await lookupActiveTabIssue();
    let issue: CurrentIssue | null = null;

    if (lookup.kind === 'found') {
      // content script 上报的正好是当前活动页时优先用它——它带页面标题，
      // 能让侧边栏在卡片返回前就显示正确标题（从 URL 拿不到标题）。
      issue =
        hint && issueKeyToString(hint.key) === issueKeyToString(lookup.issue.key)
          ? hint
          : lookup.issue;
    } else if (lookup.kind === 'unknown') {
      // 只有「读不到标签页」才回落到落盘值 / 上报值；
      // 明确不是 issue 页（列表页 / PR 页）必须清空，不能继续显示上一条。
      issue = hint ?? null;
      if (!issue) {
        const res = await call({ type: 'GET_CURRENT_ISSUE' });
        issue = res.type === 'CURRENT_ISSUE' ? res.issue : null;
      }
    }

    // 同一条 issue 不重置状态：避免每次 tabs.onUpdated 都清空卡片重新转圈
    const prev = get().currentIssue;
    if (prev && issue && issueKeyToString(prev.key) === issueKeyToString(issue.key)) {
      return;
    }

    set({ currentIssue: issue, card: null, phase: 'idle', error: null });
    if (issue) void get().runTriage();
  },

  async runTriage(force = false) {
    const { currentIssue, auth, settings } = get();
    if (!currentIssue) return;
    const requestedId = issueKeyToString(currentIssue.key);

    // 前置条件不满足时给出明确引导，而不是发请求再报错
    if (!auth?.connected) {
      set({
        phase: 'error',
        error: { code: 'AUTH_REQUIRED', message: '请先连接 GitHub', retryable: false },
      });
      return;
    }
    if (!settings?.model) {
      set({
        phase: 'error',
        error: { code: 'MODEL_NOT_CONFIGURED', message: '请先在设置中配置模型', retryable: false },
      });
      return;
    }

    set({ phase: 'loading', stage: 'fetching', error: null, elapsedMs: null });
    const t0 = Date.now();
    try {
      const res = await call({
        type: 'TRIAGE_ISSUE',
        key: currentIssue.key,
        ...(force ? { force: true } : {}),
      });
      if (res.type === 'TRIAGE_RESULT') {
        // 结果可能属于已经切走的那条 issue（ADR-054）。
        // 慢请求返回时用户可能已经打开别的 issue，直接 set 会把新卡片覆盖成旧的——
        // 表现就是「点了别的 issue，看到的还是第一条」。丢弃过期结果即可，
        // 新 issue 自己那次请求会正常落盘。
        const now = get().currentIssue;
        if (!now || issueKeyToString(now.key) !== requestedId) return;
        set({ phase: 'ready', card: res.card, stage: null, elapsedMs: Date.now() - t0 });
      }
    } catch (e) {
      // 同上：失败也可能来自已经切走的那条 issue，不能把新页面的状态改成 error
      const now = get().currentIssue;
      if (!now || issueKeyToString(now.key) !== requestedId) return;
      const err =
        e instanceof ApiError
          ? { code: e.code, message: e.message, retryable: e.retryable }
          : { code: 'UNKNOWN', message: e instanceof Error ? e.message : String(e), retryable: true };
      set({ phase: 'error', error: err, stage: null });
    }
  },

  async saveSettings(s) {
    await call({ type: 'SAVE_SETTINGS', settings: s });
    set({ settings: s });
    if (get().currentIssue) void get().runTriage();
  },

  async loginPat(token) {
    const res = await call({ type: 'LOGIN_PAT', token });
    if (res.type === 'AUTH_STATUS') {
      set({ auth: res.status });
      if (get().currentIssue) void get().runTriage();
    }
  },

  // ---------- 写操作 ----------

  requestAction(action) {
    // 只读模式下不应走到这里（按钮已禁用），但保留兜底：不弹确认框
    if (get().settings?.readOnly) {
      set({ actionMessage: '当前为只读模式，请先在设置中关闭' });
      return;
    }
    set({ pendingAction: action, actionMessage: null, batchQueue: [], batchDone: 0 });
  },

  requestHighConfidenceActions() {
    const { card, settings } = get();
    if (settings?.readOnly) {
      set({ actionMessage: '当前为只读模式，请先在设置中关闭' });
      return;
    }
    if (!card) return;

    // 只排高置信且非低置信的动作；低置信本来就没有执行入口
    const queue = card.actions.filter((a) => a.confidence >= HIGH_CONFIDENCE);
    if (queue.length === 0) {
      set({ actionMessage: '没有可批量执行的高置信动作' });
      return;
    }

    const [first, ...rest] = queue;
    set({
      pendingAction: first ?? null,
      batchQueue: rest,
      batchDone: 0,
      actionMessage: `批量执行 ${queue.length} 项，逐条确认`,
    });
  },

  cancelAction() {
    const { batchQueue } = get();
    // 中途取消：整批终止，已执行的保留（可逐条撤销）
    set({
      pendingAction: null,
      batchQueue: [],
      batchDone: 0,
      ...(batchQueue.length ? { actionMessage: '已中止批量执行，已执行项仍可撤销' } : {}),
    });
  },

  async confirmAction() {
    const { pendingAction, currentIssue } = get();
    if (!pendingAction || !currentIssue) return;

    set({ actionBusy: true, actionMessage: null });
    try {
      const res = await call({
        type: 'EXECUTE_ACTION',
        key: currentIssue.key,
        action: pendingAction,
      });

      if (res.type === 'ACTION_RESULT') {
        const { outcome } = res;
        const label = ACTION_KIND_TEXT[outcome.action.kind] ?? '已执行';
        const { batchQueue, batchDone } = get();
        const [next, ...rest] = batchQueue;

        set({
          pendingAction: next ?? null,
          batchQueue: rest,
          batchDone: batchDone + 1,
          actionBusy: false,
          undoToast: outcome.undo
            ? { undo: outcome.undo, label: `${label}「${outcome.action.value}」` }
            : null,
          actionMessage: outcome.applied
            ? `${label}「${outcome.action.value}」已生效`
            : '该动作已是当前状态，无需重复执行',
        });
        // 写操作改变了 issue 状态，重新分诊以刷新卡片
        void get().runTriage();
      }
    } catch (e) {
      set({
        actionBusy: false,
        pendingAction: null,
        batchQueue: [],
        actionMessage: e instanceof ApiError ? e.message : '执行失败',
      });
    }
  },

  async undoLast() {
    const { undoToast } = get();
    if (!undoToast) return;

    try {
      const res = await call({ type: 'UNDO_ACTION', undo: undoToast.undo });
      if (res.type === 'UNDO_RESULT' && res.ok) {
        set({ undoToast: null, actionMessage: '已撤销' });
        void get().runTriage();
      }
    } catch (e) {
      set({
        undoToast: null,
        actionMessage: e instanceof ApiError ? `撤销失败：${e.message}` : '撤销失败',
      });
    }
  },

  dismissToast() {
    set({ undoToast: null });
  },

  // ---------- 草稿 ----------

  async generateDraft(refreshStyle) {
    const { currentIssue } = get();
    if (!currentIssue) return;

    set({ draftLoading: true, insertResult: null });
    try {
      const res = await call({
        type: 'DRAFT_COMMENT',
        key: currentIssue.key,
        refreshStyle,
      });
      if (res.type === 'COMMENT_DRAFT') {
        set({ draft: res.draft, draftLoading: false });
      }
    } catch (e) {
      set({
        draftLoading: false,
        actionMessage: e instanceof ApiError ? e.message : '草稿生成失败',
      });
    }
  },

  async insertDraft(body) {
    try {
      // 直接发给 content script，不经过 background（ADR-019 护栏 5）
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tabId = tabs[0]?.id;
      if (tabId === undefined) throw new Error('找不到当前标签页');

      const reply = (await chrome.tabs.sendMessage(tabId, {
        type: 'INSERT_DRAFT',
        body,
      })) as { type?: string; ok?: boolean } | undefined;

      set({
        insertResult: reply?.ok
          ? '已填入评论框，请检查后自行点击发送'
          : '未找到评论框，请确认页面已加载完成',
      });
    } catch (e) {
      // 区分「扩展被重载」与「页面连不上」（ADR-048）：
      // 前者用户关掉重开侧边栏即可，后者要刷新页面，指引完全不同。
      const invalidated =
        e instanceof Error && /context invalidated|message port closed/i.test(e.message);
      set({
        insertResult: invalidated
          ? '扩展已重新加载，请关闭侧边栏后重新打开'
          : '无法连接到页面，请刷新 GitHub 页面后重试',
      });
    }
  },

  async dismissSuggestion(kind, value) {
    const { currentIssue } = get();
    if (!currentIssue) return;

    try {
      await call({ type: 'DISMISS_SUGGESTION', key: currentIssue.key, kind, value });
      set({ actionMessage: `已否决「${value}」，后续同类建议会降低优先级` });
      // background 已清缓存，这里重新分诊即可看到降权后的结果
      void get().runTriage();
    } catch (e) {
      set({ actionMessage: e instanceof ApiError ? e.message : '否决失败' });
    }
  },

  // ---------- 仓库概览（ADR-055） ----------

  async loadRepoIssues(force = false) {
    const scope = await repoFromActiveTab();
    if (!scope) {
      set({
        repoScope: null,
        repoIssues: [],
        repoCards: {},
        repoError: '当前页面不属于任何 GitHub 仓库，请先打开仓库页面',
      });
      return;
    }

    // 同一个仓库已加载过就不重复拉取（切 tab 回来时直接复用）。
    // 用户点「刷新列表」时传 force=true 才会重新拉。
    const prev = get();
    if (
      !force &&
      prev.repoScope &&
      prev.repoScope.owner === scope.owner &&
      prev.repoScope.repo === scope.repo &&
      prev.repoIssues.length > 0
    ) {
      // 仍要保证 scope 是最新的（用户可能从别的仓库切回来）
      set({ repoScope: scope, repoError: null });
      return;
    }

    set({
      repoScope: scope,
      repoIssues: [],
      repoCards: {},
      repoError: null,
      scanProgress: { done: 0, total: 0 },
      scanFailed: 0,
    });

    try {
      // 分页拉取直到上限：单页 50，默认上限 100，最多 2 次请求
      const collected: RepoIssueSummary[] = [];
      let after: string | null = null;
      while (collected.length < REPO_SCAN.DEFAULT_LIMIT) {
        const res = await call({
          type: 'LIST_REPO_ISSUES',
          owner: scope.owner,
          repo: scope.repo,
          after,
          pageSize: REPO_SCAN.PAGE_SIZE,
        });
        if (res.type !== 'REPO_ISSUES') break;
        collected.push(...res.items);
        if (!res.hasNextPage || !res.endCursor) break;
        after = res.endCursor;
      }

      set({ repoIssues: collected.slice(0, REPO_SCAN.DEFAULT_LIMIT) });
    } catch (e) {
      set({ repoError: e instanceof ApiError ? e.message : '拉取 issue 列表失败' });
    }
  },

  async startScan() {
    const { repoScope, repoIssues, scanning, auth, settings } = get();
    if (scanning || !repoScope || repoIssues.length === 0) return;
    if (!auth?.connected) {
      set({ repoError: '请先连接 GitHub' });
      return;
    }
    if (!settings?.model) {
      set({ repoError: '请先在设置中配置模型' });
      return;
    }

    const targets = repoIssues.slice(0, REPO_SCAN.DEFAULT_LIMIT);
    stopRequested = false;
    set({
      scanning: true,
      repoError: null,
      scanFailed: 0,
      scanProgress: { done: 0, total: targets.length },
    });

    let cursor = 0;
    let done = 0;
    let failed = 0;

    const worker = async (): Promise<void> => {
      while (cursor < targets.length) {
        if (stopRequested) return;
        const item = targets[cursor++];
        if (!item) return;

        const key: IssueKey = { ...repoScope, number: item.number };
        try {
          // 走轻量分诊（ADR-057）：概览只要类型/严重度/一句话，
          // 不生成报告、不取码。既快，schema 失败率也远低于完整分诊。
          const res = await call({ type: 'TRIAGE_ISSUE', key, light: true });
          if (res.type === 'TRIAGE_RESULT') {
            set((s) => ({ repoCards: { ...s.repoCards, [item.number]: res.card } }));
          }
        } catch {
          // 单条失败不中断整批：概览页里一条坏数据不该让其余 99 条白跑
          failed++;
        }
        done++;
        set({ scanProgress: { done, total: targets.length }, scanFailed: failed });
      }
    };

    try {
      await Promise.all(
        Array.from({ length: Math.min(REPO_SCAN.CONCURRENCY, targets.length) }, () => worker())
      );
    } finally {
      set({ scanning: false });
      stopRequested = false;
    }
  },

  stopScan() {
    // 只置标志：正在跑的 2 条会自然结束，结果照常落盘，不会浪费已花的调用
    stopRequested = true;
  },
}));
