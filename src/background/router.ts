// 消息路由：Request → 处理 → Response（契约见 shared/messages.ts）。
import { ERROR_CODES, ERROR_META, JOB_STALE_MS, PREFETCH, STORAGE_KEYS } from '@shared/constants';
import {
  safeParseRequest,
  type ErrorPayload,
  type Request,
  type Response,
} from '@shared/messages';
import {
  CurrentIssueSchema,
  type CurrentIssue,
  type IssueKey,
  type JobRecord,
  type ModelConfig,
  type TriageCard,
} from '@shared/types';

import { getCachedCard, setCachedCard, clearCachedCard } from './cache';
import { recordDismissal } from './dismissals';
import { generateDraft } from './draft';
import { executeAction, undoAction } from './executor';
import { fetchIssueBundle, fetchRepoOpenIssues } from './github/client';
import { GithubError } from './github/client';
import { dedupeTriage } from './inflight';
import { failJob, finishJob, getJob, isStale, startJob, updateJobStage } from './jobs';
import { ModelError } from './model/client';
import { syncModelOriginRule } from './model/origin-rule';
import { getRepoStyle } from './style';
import {
  getAuthRecord,
  getAuthStatus,
  getSettings,
  logout,
  savePat,
  saveSettings,
} from './settings';
import { readStored, writeStored } from './storage';
import { triageIssue } from './triage';

import { ZodError } from 'zod';

/** 向所有已打开的侧边栏广播（ADR-013：SPA 切换 issue 不刷新页面） */
function broadcast(res: Response): void {
  chrome.runtime.sendMessage(res).catch(() => {
    // 无接收方（侧边栏未打开）时忽略
  });
}

/**
 * 把列表信号灯结果推回发起请求的标签页（ADR-009 / ADR-021）。
 *
 * 不能复用 broadcast：chrome.runtime.sendMessage 只到扩展内部（侧边栏 / SW），
 * content script 收不到，必须走 chrome.tabs.sendMessage。
 * 标签页已关闭或已导航时 sendMessage 会 reject，忽略即可。
 */
function pushToTab(tabId: number | undefined, res: Response): void {
  if (tabId === undefined) return;
  chrome.tabs.sendMessage(tabId, res).catch(() => {
    // 标签页已关闭或内容脚本未就绪
  });
}

/** 导出仅供单测：错误对象到用户可见文案的映射是纯函数，可直接断言 */
export function toErrorPayload(e: unknown, key?: CurrentIssue['key']): ErrorPayload {
  if (e instanceof GithubError) {
    return { code: e.code, message: e.message, retryable: e.code === ERROR_CODES.RATE_LIMITED, ...(key ? { key } : {}) };
  }
  if (e instanceof ModelError) {
    return {
      code: e.code,
      message: e.message,
      retryable: e.code === ERROR_CODES.MODEL_UNREACHABLE,
      ...(key ? { key } : {}),
    };
  }

  // ZodError 必须单独处理（ADR-045）。
  //
  // ZodError.message 是**整个 issues 数组的 JSON 序列化**，形如
  //   [{"received":"none","code":"invalid_enum_value","options":["high","low"],...}]
  // 直接当 message 返回，用户会在侧边栏看到这坨东西——实测确实发生过
  // （xdAsaah/issuec#1，仓库零评论导致 styleConfidence='none' 过不了 schema）。
  // 这类错误对用户毫无意义，也不该暴露内部字段名，统一转成可读文案。
  if (e instanceof ZodError) {
    const first = e.issues[0];
    const where = first?.path.join('.') ?? '';
    return {
      code: ERROR_CODES.SCHEMA_INVALID,
      message: where
        ? `数据结构校验失败（字段 ${where}），请重试或更新插件`
        : '数据结构校验失败，请重试或更新插件',
      retryable: true,
      ...(key ? { key } : {}),
    };
  }

  const message = e instanceof Error ? e.message : String(e);
  return { code: ERROR_CODES.PARSE_FAILED, message, retryable: true, ...(key ? { key } : {}) };
}

async function handleTriage(req: Extract<Request, { type: 'TRIAGE_ISSUE' }>): Promise<Response> {
  const auth = await getAuthRecord();
  if (!auth) {
    return {
      type: 'ERROR',
      error: { code: ERROR_CODES.AUTH_REQUIRED, message: ERROR_META.AUTH_REQUIRED.message, retryable: false },
    };
  }

  const settings = await getSettings();
  if (!settings.model) {
    return {
      type: 'ERROR',
      error: {
        code: ERROR_CODES.MODEL_NOT_CONFIGURED,
        message: ERROR_META.MODEL_NOT_CONFIGURED.message,
        retryable: false,
      },
    };
  }

  const model = settings.model;

  // 列表页 / 概览页要的是轻量结果（ADR-034 / ADR-057）。
  // 两者都只命中同类型卡片：轻量请求不该被完整卡片挡住（那会多花几秒），
  // 完整请求也不该拿轻量卡片充数（详情页需要报告）。
  const wantLight = req.light === true;
  if (!req.force) {
    const cached = await getCachedCard(req.key, model);
    if (cached) {
      const usable = wantLight ? cached.detailLevel === 'light' : cached.detailLevel === 'full';
      if (usable) return { type: 'TRIAGE_RESULT', card: cached };
    }
  }

  return dedupeTriage(
    req.key,
    async () => {
      await startJob(req.key);
      try {
        const card = await triageIssue(req.key, {
          token: auth.token,
          model,
          // 概览页只跑轻量分诊（ADR-057）：只要类型/严重度/一句话，
          // 不生成报告、不取码。既快，schema 失败率也低得多。
          ...(wantLight ? { light: true } : {}),
          onStage: (stage) => {
            broadcast({ type: 'TRIAGE_PROGRESS', stage });
            // 阶段落盘，SW 被杀后 UI 仍能看到进度停在哪一步
            void updateJobStage(req.key, stage);
          },
        });
        await setCachedCard(req.key, model, card);
        await finishJob(req.key);
        return card;
      } catch (e) {
        await failJob(req.key, toErrorPayload(e, req.key).code);
        throw e;
      }
    },
    wantLight ? 'light' : 'full'
  ).then(
    (card): Response => ({ type: 'TRIAGE_RESULT', card }),
    (e: unknown): Response => ({ type: 'ERROR', error: toErrorPayload(e, req.key) })
  );
}

/**
 * 列表页信号灯（ADR-009）。
 *
 * 两种模式共用同一实现，区别只在「未命中缓存时是否立即分析」：
 * - cached-only：只返回已缓存的卡片，未命中的跳过（用户点开详情页时才分析）
 * - prefetch：并发 2、上限 30 条，逐条推送到发起请求的标签页
 *
 * 无论哪种模式都逐条回传，避免整页空白等几十秒。
 */
async function handleListSignals(
  req: Extract<Request, { type: 'LIST_SIGNALS' }>,
  tabId: number | undefined
): Promise<Response> {
  const auth = await getAuthRecord();
  if (!auth) {
    return {
      type: 'ERROR',
      error: { code: ERROR_CODES.AUTH_REQUIRED, message: ERROR_META.AUTH_REQUIRED.message, retryable: false },
    };
  }
  const settings = await getSettings();
  if (!settings.model) {
    return {
      type: 'ERROR',
      error: {
        code: ERROR_CODES.MODEL_NOT_CONFIGURED,
        message: ERROR_META.MODEL_NOT_CONFIGURED.message,
        retryable: false,
      },
    };
  }
  const model = settings.model;

  const keys = req.keys.slice(0, PREFETCH.MAX_ITEMS);

  // 先同步返回已缓存的，用户立刻能看到一部分标记
  const cachedCards: { key: IssueKey; card: TriageCard }[] = [];
  const pending: IssueKey[] = [];
  for (const key of keys) {
    const cached = await getCachedCard(key, model);
    if (cached) cachedCards.push({ key, card: cached });
    else pending.push(key);
  }

  for (const item of cachedCards) {
    pushToTab(tabId, { type: 'SIGNAL_RESULT', key: item.key, card: item.card });
  }

  if (req.mode === 'cached-only') {
    return { type: 'BATCH_DONE', done: cachedCards.length };
  }

  // 预取模式：后台并发执行，立即返回，结果通过 tabs.sendMessage 逐条推送
  void runPrefetch(pending, auth.token, model, tabId);

  return { type: 'BATCH_DONE', done: cachedCards.length };
}

/** 并发上限 PREFETCH.CONCURRENCY，逐条推送到标签页 */
async function runPrefetch(
  keys: IssueKey[],
  token: string,
  model: ModelConfig,
  tabId: number | undefined
): Promise<void> {
  let done = 0;
  const total = keys.length;
  let cursor = 0;

  const worker = async (): Promise<void> => {
    while (cursor < keys.length) {
      const key = keys[cursor++];
      if (!key) break;
      try {
        // 列表页跑轻量分诊（ADR-034）：只出类型/严重度/一句话，
        // 跳过报告与取码。否则 30 条要跑一分钟，列表页根本等不起。
        const card = await dedupeTriage(
          key,
          async () => {
            const result = await triageIssue(key, { token, model, light: true });
            await setCachedCard(key, model, result);
            return result;
          },
          'light'
        );
        pushToTab(tabId, { type: 'SIGNAL_RESULT', key, card });
      } catch {
        // 单条失败不影响整批，静默跳过——列表页不该因为一条 issue 报错而中断
      }
      done++;
      pushToTab(tabId, { type: 'BATCH_PROGRESS', done, total });
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(PREFETCH.CONCURRENCY, keys.length) }, () => worker())
  );
  pushToTab(tabId, { type: 'BATCH_DONE', done });
}

/**
 * 拉取仓库 open issue 列表（ADR-055 仓库概览）。
 *
 * 只做「列出有哪些 open issue」，不做判定。
 * 判定由侧边栏逐条发 TRIAGE_ISSUE 完成——理由：
 * 1. 一条 issue 4–20s，100 条放后台跑会长时间占用 SW，且中途被终止就全丢；
 * 2. 逐条请求时每条结果立刻落缓存并回填 UI，用户能看到进度、能随时中止；
 * 3. 复用现有单条链路，不新增第二套分诊逻辑（ADR-052 的教训：重复逻辑必漂移）。
 */
async function handleListRepoIssues(
  req: Extract<Request, { type: 'LIST_REPO_ISSUES' }>
): Promise<Response> {
  const auth = await getAuthRecord();
  if (!auth) {
    return {
      type: 'ERROR',
      error: { code: ERROR_CODES.AUTH_REQUIRED, message: ERROR_META.AUTH_REQUIRED.message, retryable: false },
    };
  }

  try {
    const page = await fetchRepoOpenIssues(req.owner, req.repo, {
      token: auth.token,
      ...(req.after !== undefined ? { after: req.after } : {}),
      ...(req.pageSize !== undefined ? { pageSize: req.pageSize } : {}),
    });
    return {
      type: 'REPO_ISSUES',
      items: page.items,
      hasNextPage: page.hasNextPage,
      endCursor: page.endCursor,
    };
  } catch (e) {
    return { type: 'ERROR', error: toErrorPayload(e) };
  }
}

/**
 * 写操作（ADR-019）。只读检查在 executor 内部做——不信任前端。
 */
async function handleExecuteAction(
  req: Extract<Request, { type: 'EXECUTE_ACTION' }>
): Promise<Response> {
  const auth = await getAuthRecord();
  if (!auth) {
    return {
      type: 'ERROR',
      error: { code: ERROR_CODES.AUTH_REQUIRED, message: ERROR_META.AUTH_REQUIRED.message, retryable: false },
    };
  }
  try {
    const result = await executeAction(req.key, req.action, auth.token);
    // 写操作后清缓存，否则侧边栏仍显示旧的 label 状态
    await clearCachedCard(req.key);
    return { type: 'ACTION_RESULT', outcome: { action: req.action, ...result } };
  } catch (e) {
    return { type: 'ERROR', error: toErrorPayload(e, req.key) };
  }
}

async function handleUndo(req: Extract<Request, { type: 'UNDO_ACTION' }>): Promise<Response> {
  const auth = await getAuthRecord();
  if (!auth) {
    return {
      type: 'ERROR',
      error: { code: ERROR_CODES.AUTH_REQUIRED, message: ERROR_META.AUTH_REQUIRED.message, retryable: false },
    };
  }
  try {
    await undoAction(req.undo, auth.token);
    await clearCachedCard(req.undo.key);
    return { type: 'UNDO_RESULT', ok: true };
  } catch (e) {
    return { type: 'ERROR', error: toErrorPayload(e, req.undo.key) };
  }
}

/** 生成回复草稿（ADR-020） */
async function handleDraft(req: Extract<Request, { type: 'DRAFT_COMMENT' }>): Promise<Response> {
  const auth = await getAuthRecord();
  const settings = await getSettings();
  if (!auth) {
    return {
      type: 'ERROR',
      error: { code: ERROR_CODES.AUTH_REQUIRED, message: ERROR_META.AUTH_REQUIRED.message, retryable: false },
    };
  }
  if (!settings.model) {
    return {
      type: 'ERROR',
      error: {
        code: ERROR_CODES.MODEL_NOT_CONFIGURED,
        message: ERROR_META.MODEL_NOT_CONFIGURED.message,
        retryable: false,
      },
    };
  }

  try {
    // 草稿基于已有分诊结果；缓存未命中则先跑一次分诊
    const model = settings.model;
    let card = await getCachedCard(req.key, model);
    if (!card) {
      card = await triageIssue(req.key, { token: auth.token, model });
      await setCachedCard(req.key, model, card);
    }

    const style = await getRepoStyle(req.key, model, auth.token, {
      ...(req.refreshStyle !== undefined ? { refresh: req.refreshStyle } : {}),
    });

    const bundle = await fetchIssueBundle(req.key, { token: auth.token });
    const draft = await generateDraft(model, { card, style, issueBody: bundle.body });
    return { type: 'COMMENT_DRAFT', draft };
  } catch (e) {
    return { type: 'ERROR', error: toErrorPayload(e, req.key) };
  }
}

/**
 * 查询任务状态（ADR-014）。
 *
 * 失效判定在这里做：running 且长时间未更新，说明 SW 已被终止、任务不会再有结果。
 * 直接返回 failed 让 UI 可以重试，而不是让它继续等一个永远不会来的应答。
 */
async function handleJobStatus(key: IssueKey): Promise<Response> {
  const job = await getJob(key);
  if (!job) return { type: 'JOB_STATUS', job: null };

  if (isStale(job, JOB_STALE_MS)) {
    const stale: JobRecord = {
      ...job,
      status: 'failed',
      stage: null,
      errorCode: ERROR_CODES.PARSE_FAILED,
    };
    await writeStored(STORAGE_KEYS.jobKey(key.owner, key.repo, key.number), stale);
    return { type: 'JOB_STATUS', job: stale };
  }

  return { type: 'JOB_STATUS', job };
}

/**
 * 消息路由。
 *
 * `senderTabId` 只在需要回推给 content script 的场景使用（列表信号灯），
 * 侧边栏发起的请求没有 tab 上下文，传 undefined。
 */
export async function route(req: Request, senderTabId?: number): Promise<Response> {
  switch (req.type) {
    case 'TRIAGE_ISSUE':
      return handleTriage(req);

    case 'GET_SETTINGS':
      return { type: 'SETTINGS', settings: await getSettings() };

    case 'SAVE_SETTINGS':
      await saveSettings(req.settings);
      // 端点可能变了：重新对齐 Origin 规则，否则新端点仍会被 Ollama 403（ADR-060）
      await syncModelOriginRule(req.settings.model?.baseUrl ?? null);
      return { type: 'OK' };

    case 'GET_AUTH_STATUS':
      return { type: 'AUTH_STATUS', status: await getAuthStatus() };

    case 'LOGIN_PAT': {
      try {
        return { type: 'AUTH_STATUS', status: await savePat(req.token) };
      } catch (e) {
        return { type: 'ERROR', error: toErrorPayload(e) };
      }
    }

    case 'SET_CURRENT_ISSUE': {
      await writeStored(STORAGE_KEYS.CURRENT_ISSUE, req.issue);
      broadcast({ type: 'CURRENT_ISSUE', issue: req.issue });
      return { type: 'OK' };
    }

    case 'GET_CURRENT_ISSUE': {
      const issue = await readStored<CurrentIssue>(STORAGE_KEYS.CURRENT_ISSUE, (v): v is CurrentIssue =>
        CurrentIssueSchema.safeParse(v).success
      );
      return { type: 'CURRENT_ISSUE', issue };
    }

    case 'GET_JOB_STATUS':
      return handleJobStatus(req.key);

    case 'LIST_SIGNALS':
      return handleListSignals(req, senderTabId);

    case 'LIST_REPO_ISSUES':
      return handleListRepoIssues(req);

    case 'EXECUTE_ACTION':
      return handleExecuteAction(req);

    case 'UNDO_ACTION':
      return handleUndo(req);

    case 'DRAFT_COMMENT':
      return handleDraft(req);

    case 'DISMISS_SUGGESTION': {
      // 否决只影响后续生成，不改远端状态，因此无需 auth 检查
      await recordDismissal(req.key, req.kind, req.value);
      // 清缓存：下次分诊要按新的否决记录重新降权
      await clearCachedCard(req.key);
      return { type: 'OK' };
    }

    case 'GET_REPO_STYLE': {
      const auth = await getAuthRecord();
      const settings = await getSettings();
      if (!auth) {
        return { type: 'ERROR', error: { code: ERROR_CODES.AUTH_REQUIRED, message: ERROR_META.AUTH_REQUIRED.message, retryable: false } };
      }
      if (!settings.model) {
        return { type: 'ERROR', error: { code: ERROR_CODES.MODEL_NOT_CONFIGURED, message: ERROR_META.MODEL_NOT_CONFIGURED.message, retryable: false } };
      }
      try {
        const style = await getRepoStyle(req.key, settings.model, auth.token, {
          ...(req.refresh !== undefined ? { refresh: req.refresh } : {}),
        });
        return { type: 'REPO_STYLE', style };
      } catch (e) {
        return { type: 'ERROR', error: toErrorPayload(e, req.key) };
      }
    }

    case 'LOGOUT':
      await logout();
      return { type: 'OK' };

    // 以下在后续里程碑实现
    case 'CANCEL_BATCH':
    case 'INSERT_COMMENT_DRAFT':
    case 'AUTH_START':
    case 'AUTH_POLL':      return {
        type: 'ERROR',
        error: { code: ERROR_CODES.PARSE_FAILED, message: `功能尚未实现：${req.type}`, retryable: false },
      };

    default: {
      const exhaustive: never = req;
      throw new Error(`unhandled request: ${JSON.stringify(exhaustive)}`);
    }
  }
}

/** PAT 登录（M1.1 使用；Device Flow 在 T1.3） */
export async function loginWithPat(token: string) {
  return savePat(token);
}

export { safeParseRequest };
