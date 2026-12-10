// 侧边栏状态机（SPEC §8.2）。
import { create } from 'zustand';

import { parseIssueFromUrl } from '@shared/issue-url';
import type {
  AuthStatus,
  CommentDraft,
  CurrentIssue,
  IssueKey,
  Settings,
  SuggestedAction,
  TriageCard,
  TriageStage,
  UndoRecord,
} from '@shared/types';
import { HIGH_CONFIDENCE } from '@shared/constants';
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
 * 兜底：直接从当前标签页 URL 解析 issue（ADR-022）。
 *
 * 正常路径是 content script 上报 SET_CURRENT_ISSUE。但 content script 可能
 * 未注入（扩展刚重载、页面在注入前就打开了、构建产物被替换），此时侧边栏
 * 会永远停在「请打开一条 issue」——用户无法自救。
 *
 * 这里用 tabs.query 读 URL 作为第二条路。需要 `tabs` 权限才能读到 url 字段，
 * 但我们在 manifest 里已有 host_permissions 覆盖 github.com，可读。
 */
async function issueFromActiveTab(): Promise<CurrentIssue | null> {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs[0];
    if (!tab?.url) return null;

    const key = parseIssueFromUrl(tab.url);
    if (!key) return null;

    return {
      key,
      // 标题此时拿不到（DOM 在页面侧），先留空，卡片返回后会显示真实标题
      title: '',
      url: tab.url.split('#')[0] ?? tab.url,
      detectedAt: Date.now(),
    };
  } catch {
    return null;
  }
}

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

  init: () => Promise<void>;
  refreshIssue: () => Promise<void>;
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

  async init() {
    subscribe((res) => {
      if (res.type === 'CURRENT_ISSUE') {
        set({ currentIssue: res.issue, card: null, phase: 'idle', error: null });
        if (res.issue) void get().runTriage();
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

    const currentIssue = issueRes.type === 'CURRENT_ISSUE' ? issueRes.issue : null;
    set({
      settings: settingsRes.type === 'SETTINGS' ? settingsRes.settings : null,
      auth: authRes.type === 'AUTH_STATUS' ? authRes.status : null,
      currentIssue,
    });

    // content script 未上报时走兜底，避免侧边栏永远空白（ADR-022）
    const issue = currentIssue ?? (await issueFromActiveTab());
    if (!issue) return;
    if (!currentIssue) set({ currentIssue: issue });

    // 先查任务状态再决定动作（ADR-014）。
    // 侧边栏可能在 SW 被终止后重新打开，此时必须知道「上次那次分诊怎么样了」，
    // 而不是盲目重发一次（可能重复计费）或永远停在 loading。
    const jobRes = await call({ type: 'GET_JOB_STATUS', key: issue.key });
    const job = jobRes.type === 'JOB_STATUS' ? jobRes.job : null;

    if (job?.status === 'running') {
      set({ phase: 'loading', stage: job.stage });
      // 任务仍在跑：轮询等待结果，而不是重发
      void get().awaitJob(issue.key);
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

  async refreshIssue() {
    const res = await call({ type: 'GET_CURRENT_ISSUE' });
    let issue = res.type === 'CURRENT_ISSUE' ? res.issue : null;

    // 同样走兜底：content script 未注入时靠标签页 URL 识别（ADR-022）
    if (!issue) issue = await issueFromActiveTab();

    set({ currentIssue: issue, card: null, phase: 'idle', error: null });
    if (issue) void get().runTriage();
  },

  async runTriage(force = false) {
    const { currentIssue, auth, settings } = get();
    if (!currentIssue) return;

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
        set({ phase: 'ready', card: res.card, stage: null, elapsedMs: Date.now() - t0 });
      }
    } catch (e) {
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
}));
