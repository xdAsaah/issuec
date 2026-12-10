// content script 入口：解析当前 issue 并上报（ADR-013），以及列表页信号灯（ADR-009）。
//
// GitHub 是 SPA，切换 issue / 翻页都不刷新页面，因此需要监听 URL 变化。
// 解析逻辑在 parse.ts / list.ts（纯函数，可单测），此处只负责副作用。
import type { Request, Response } from '@shared/messages';
import { safeParseResponse } from '@shared/messages';
import { PROMPT_VERSION } from '@shared/constants';
import { issueKeyToString, type CurrentIssue, type IssueKey, type Settings, type TriageCard } from '@shared/types';

import { listStateFromUrl, parseIssueList, parseRepoFromUrl } from './list';
import { parseIssueFromUrl, readIssueTitle } from './parse';
import {
  clearListSummary,
  clearSignals,
  finalizeBusy,
  renderBusy,
  renderListSummary,
  renderPending,
  renderSignal,
  resetPending,
  type SummaryInput,
} from './signals';

/**
 * 生成一张「已关闭」占位卡片（ADR-037）。
 *
 * 纯本地构造，不调模型——用户翻的是历史 issue，这一页没有任何待办。
 * 只为让摘要条能显示「本页 issue 均已关闭，无需处理」，
 * 而不是什么都不显示、让用户以为插件坏了。
 */
function emptyClosedCard(key: IssueKey, title: string): TriageCard {
  return {
    key,
    issueTitle: title,
    type: { value: 'other', confidence: 0, rationale: '' },
    quality: { gaps: [] },
    duplicates: [],
    owners: [],
    actions: [],
    evidence: [],
    isSpam: false,
    spamReason: '',
    report: null,
    verdict: null,
    detailLevel: 'light',
    issueState: 'closed',
    inProgress: false,
    inProgressReason: '',
    modelError: '',
    model: { provider: 'ollama', name: '' },
    generatedAt: Date.now(),
    promptVersion: PROMPT_VERSION,
  };
}

// ---------- 详情页 ----------
function buildCurrentIssue(): CurrentIssue | null {
  const key = parseIssueFromUrl(location.href);
  if (!key) return null;
  return {
    key,
    title: readIssueTitle(document),
    url: location.href.split('#')[0] ?? location.href,
    detectedAt: Date.now(),
  };
}

function report(): void {
  // 僵尸脚本不再上报（ADR-048）
  if (!isExtensionAlive()) {
    shutdown();
    return;
  }
  const issue = buildCurrentIssue();
  if (!issue) return;
  try {
    chrome.runtime.sendMessage({ type: 'SET_CURRENT_ISSUE', issue }).catch(() => {
      // background 未就绪时忽略，下一轮导航会重试。
      // 注意：context invalidated 时 .catch 仍会被触发，但此时 isExtensionAlive
      // 已经为 false，后续调用都会被 sendRequest 拦掉，不会再刷屏。
    });
  } catch {
    // 上下文恰好在这一刻失效，静默处理
    shutdown();
  }
}

// ---------- 列表页信号灯 ----------

interface RowRef {
  key: IssueKey;
  element: HTMLElement;
}

/** 本页 issue 的 key → 行元素，结果回传时据此定位 */
const rowByKey = new Map<string, RowRef>();
/**
 * 本页已出结果的卡片（ADR-034），供顶部摘要条聚合。
 *
 * 单独存一份而非从 DOM 反读：摘要条需要 severity / oneLiner，
 * 这些只存在于卡片数据里，DOM 上只有渲染后的文字。
 */
const cardByKey = new Map<string, { key: IssueKey; title: string; card: TriageCard }>();
/** 上一次请求的 key 签名，避免 DOM 抖动导致重复请求 */
let lastSignature = '';
/** 最近一次扫描使用的模式，决定批量结束后如何收尾 */
let lastScanMode: Settings['signalMode'] = 'cached-only';
let scanTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * 用户在本页手动隐藏的徽标（T3.9）。
 *
 * 用 sessionStorage 而非落盘：这是「本次浏览的临时过滤」，
 * 刷新页面即恢复——避免一次误点导致永久看不到某条 issue 的标记。
 */
const HIDDEN_KEY = 'issuec:hiddenSignals';
const hiddenKeys = new Set<string>(
  (() => {
    try {
      const raw = sessionStorage.getItem(HIDDEN_KEY);
      return raw ? (JSON.parse(raw) as string[]) : [];
    } catch {
      return [];
    }
  })()
);

function hideSignal(key: IssueKey): void {
  const id = issueKeyToString(key);
  hiddenKeys.add(id);
  try {
    sessionStorage.setItem(HIDDEN_KEY, JSON.stringify([...hiddenKeys]));
  } catch {
    // 隐私模式下 sessionStorage 可能不可写，忽略即可
  }
}

/**
 * 扩展上下文是否仍然有效（ADR-048）。
 *
 * 必须存在的原因：用户在 chrome://extensions 点「重新加载扩展」时，
 * **已经注入到 GitHub 页面里的旧 content script 不会消失**。
 * 它变成一个僵尸脚本：setInterval 还在每 800ms 检查 URL，
 * MutationObserver 还在监听 DOM，但 `chrome.runtime` 已经失效。
 * 每次触发都会抛：
 *   Uncaught Error: Extension context invalidated.
 *
 * 判定依据：扩展被卸载/重载后，`chrome.runtime.id` 变为 undefined。
 * 这是官方文档推荐的做法，比自己 try/catch 探测更早、更便宜。
 */
function isExtensionAlive(): boolean {
  try {
    return Boolean(chrome.runtime?.id);
  } catch {
    // 极端情况下访问 chrome 对象本身就会抛（上下文已彻底销毁）
    return false;
  }
}

/**
 * 停掉本脚本的所有后台活动（ADR-048）。
 *
 * 上下文失效后必须主动自我清理，否则旧脚本会一直「活着」并持续报错：
 * 1. 停掉 setInterval（URL 轮询）
 * 2. 断开 MutationObserver（DOM 监听）
 * 3. 清掉页面上由旧脚本注入的徽标与摘要条——它们绑定的事件处理器
 *    指向已失效的上下文，用户点了没有任何反应，比不显示更糟。
 *
 * 注意：这里**不能**调 chrome.* API（已失效），只能用纯 DOM 操作。
 */
function shutdown(): void {
  if (shutDown) return;
  shutDown = true;
  if (navTimer !== null) {
    clearInterval(navTimer);
    navTimer = null;
  }
  if (scanTimer !== null) {
    clearTimeout(scanTimer);
    scanTimer = null;
  }
  domObserver?.disconnect();
  domObserver = null;
  clearSignals(document);
  clearListSummary(document);
  rowByKey.clear();
  cardByKey.clear();
}

/** 已执行过自我清理，避免重复操作 DOM */
let shutDown = false;

/** URL 轮询定时器句柄，供 shutdown 清理 */
let navTimer: ReturnType<typeof setInterval> | null = null;
/** DOM 监听器句柄，供 shutdown 断开 */
let domObserver: MutationObserver | null = null;

function sendRequest(req: Request): Promise<Response | null> {
  // 僵尸脚本：上下文已失效，直接返回 null，不发请求也不报错（ADR-048）。
  // 否则每次 DOM 抖动都会在控制台刷一条 Extension context invalidated。
  if (!isExtensionAlive()) {
    shutdown();
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    chrome.runtime.sendMessage(req, (raw: unknown) => {
      // 后台未响应时返回 null，由调用方静默跳过
      // lastError 在上下文失效时也会被设置，同样走静默路径
      if (chrome.runtime.lastError) {
        if (!isExtensionAlive()) shutdown();
        resolve(null);
        return;
      }
      const parsed = safeParseResponse(raw);
      resolve(parsed.success ? parsed.data : null);
    });
  });
}

/** 单条 issue 的按需分析：点击「分析」后走一次完整分诊 */
async function analyzeOne(key: IssueKey): Promise<void> {
  const res = await sendRequest({ type: 'TRIAGE_ISSUE', key });
  if (shutDown) return;
  const row = rowByKey.get(issueKeyToString(key))?.element;
  if (!row?.isConnected) return;

  if (res?.type === 'TRIAGE_RESULT') {
    renderSignal(row, res.card, () => hideSignal(key));
    // 补进摘要条：详情页分诊拿到的完整卡片同样参与本页统计（ADR-034）
    const id = issueKeyToString(key);
    cardByKey.set(id, { key, title: res.card.issueTitle, card: res.card });
    refreshSummary();
  } else {
    // 失败时把「分析中」复位，否则用户会以为还在跑
    resetPending(row, () => void analyzeOne(key));
  }
}

/** 用已出结果的卡片重绘顶部摘要条（ADR-034） */
function refreshSummary(): void {
  const items: SummaryInput[] = [...cardByKey.values()].filter(
    (c) => !hiddenKeys.has(issueKeyToString(c.key))
  );
  renderListSummary(document, items);
}

async function scanList(): Promise<void> {
  if (shutDown || !isExtensionAlive()) {
    shutdown();
    return;
  }
  const repo = parseRepoFromUrl(location.href);

  // 非列表页（详情页 / 仓库首页）：只在「刚从列表页离开」时清理一次，
  // 避免 GitHub 详情页高频 DOM 变化导致每次 mutation 都全量 querySelectorAll
  if (!repo) {
    if (rowByKey.size > 0) {
      clearSignals(document);
      clearListSummary(document);
      rowByKey.clear();
      cardByKey.clear();
      lastSignature = '';
    }
    return;
  }

  const rows = parseIssueList(document, repo.owner, repo.repo);
  if (rows.length === 0) return;

  rowByKey.clear();
  for (const row of rows) {
    rowByKey.set(issueKeyToString(row.key), { key: row.key, element: row.element });
  }

  // 已处理过同一批 issue 则跳过，避免 DOM 抖动触发重复请求
  const signature = rows.map((r) => r.key.number).join(',');
  if (signature === lastSignature) return;
  lastSignature = signature;

  // 换页 / 换仓库：旧摘要条不再对应本页内容
  cardByKey.clear();
  clearListSummary(document);

  const settingsRes = await sendRequest({ type: 'GET_SETTINGS' });
  if (settingsRes?.type !== 'SETTINGS') return;
  const settings: Settings = settingsRes.settings;

  // 未配置模型时不打扰用户：连「分析」占位都不出现
  if (!settings.model) return;

  lastScanMode = settings.signalMode;

  /**
   * 用户正在翻「已关闭」列表（ADR-037）：不跑模型。
   *
   * 这一页全是已解决的问题，跑完也只会得到一堆「已关闭，无需处理」。
   * 30 条就是 30 次模型调用（实测单条 4–20s），纯属浪费。
   * 仍显示一行摘要说明原因，而不是让用户以为插件坏了。
   */
  if (listStateFromUrl(location.href) === 'closed') {
    renderListSummary(
      document,
      rows.map((r) => ({
        key: r.key,
        title: r.title,
        card: {
          ...emptyClosedCard(r.key, r.title),
        },
      }))
    );
    return;
  }

  const res = await sendRequest({
    type: 'LIST_SIGNALS',
    keys: rows.map((r) => r.key),
    mode: settings.signalMode,
  });
  if (res?.type !== 'BATCH_DONE') return;

  if (settings.signalMode === 'cached-only') {
    // 按需模式：未命中缓存的行给出「分析」入口，用户点了才花钱
    for (const row of rows) {
      if (hiddenKeys.has(issueKeyToString(row.key))) continue;
      renderPending(row.element, () => void analyzeOne(row.key));
    }
  } else {
    // 预取模式：后台已在排队，未出结果的行先显示「分析中」
    for (const row of rows) {
      if (hiddenKeys.has(issueKeyToString(row.key))) continue;
      renderBusy(row.element);
    }
  }
}

/**
 * 节流扫描：已排队时不再重置计时器。
 *
 * 若用防抖（每次重置），GitHub 页面持续的 DOM 变化会让扫描永远排不上；
 * 节流保证最迟 delay 后一定执行一次。
 */
function scheduleScan(delay = 400): void {
  // 已失效就不再排队（ADR-048）
  if (shutDown || !isExtensionAlive()) {
    shutdown();
    return;
  }
  if (scanTimer) return;
  scanTimer = setTimeout(() => {
    scanTimer = null;
    // 定时器回调里再确认一次：排队期间用户可能刚好重载了扩展
    if (!isExtensionAlive()) {
      shutdown();
      return;
    }
    void scanList();
  }, delay);
}

// ---------- 草稿插入（ADR-019 护栏 5） ----------

/**
 * 把草稿填进评论框。
 *
 * 只填内容，绝不点击提交——发送必须由用户亲自操作。
 * 这是整个产品最重要的一条安全约束：扩展可以帮你想，不能替你发。
 */
export function insertDraftIntoCommentBox(body: string, doc: Document = document): boolean {
  const box = doc.querySelector<HTMLTextAreaElement>(
    'textarea[name="comment[body]"], #new_comment_field, textarea[data-testid="comment-input"]'
  );
  if (!box) return false;

  // React 受控组件不认直接赋值，必须走原生 setter 再派发 input 事件
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    'value'
  )?.set;
  if (setter) setter.call(box, body);
  else box.value = body;

  box.dispatchEvent(new Event('input', { bubbles: true }));
  box.dispatchEvent(new Event('change', { bubbles: true }));
  box.focus();

  // 滚到评论框，让用户立刻看到并决定是否发送
  box.scrollIntoView({ behavior: 'smooth', block: 'center' });
  return true;
}

// ---------- 导航监听 ----------

let lastUrl = location.href;

function watchNavigation(): void {
  const check = () => {
    // 僵尸脚本：上下文失效后停止一切轮询（ADR-048）。
    // 这个 check 由 setInterval 每 800ms 触发一次，是「报错刷屏」的主要来源。
    if (!isExtensionAlive()) {
      shutdown();
      return;
    }
    if (location.href === lastUrl) return;
    lastUrl = location.href;
    report();
    lastSignature = '';
    scheduleScan(500);
  };
  window.addEventListener('popstate', check);
  navTimer = setInterval(check, 800);

  // 首次进入时 DOM 可能未渲染完，短暂等待后再读标题 / 扫描列表
  setTimeout(() => {
    if (!isExtensionAlive()) {
      shutdown();
      return;
    }
    report();
    void scanList();
  }, 300);
  // 列表行通常晚于脚本注入才渲染，补一次兜底扫描
  setTimeout(() => {
    if (!isExtensionAlive()) {
      shutdown();
      return;
    }
    void scanList();
  }, 1500);
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  // 僵尸脚本不该再响应任何消息（ADR-048）
  if (!isExtensionAlive()) {
    shutdown();
    return false;
  }

  if (message?.type === 'INSERT_DRAFT' && typeof message.body === 'string') {
    const ok = insertDraftIntoCommentBox(message.body);
    sendResponse({ type: 'DRAFT_INSERTED', ok });
    return false;
  }

  // 列表页信号灯结果：background 通过 tabs.sendMessage 回推到本标签页
  if (message?.type === 'SIGNAL_RESULT') {
    const id = issueKeyToString(message.key);
    if (hiddenKeys.has(id)) return false;
    const row = rowByKey.get(id)?.element;
    if (row?.isConnected) renderSignal(row, message.card, () => hideSignal(message.key));
    // 无论行是否还在（可能被 GitHub 重绘），都计入摘要条（ADR-034）
    cardByKey.set(id, {
      key: message.key,
      title: message.card.issueTitle,
      card: message.card,
    });
    refreshSummary();
    return false;
  }

  // 预取整批结束：仍未出结果的行（失败或被跳过）改为可点击的「分析」
  if (message?.type === 'BATCH_DONE' && lastScanMode === 'prefetch') {
    for (const { key, element } of rowByKey.values()) {
      if (hiddenKeys.has(issueKeyToString(key))) continue;
      if (element.isConnected) finalizeBusy(element, () => void analyzeOne(key));
    }
    return false;
  }

  return false;
});

// 列表行由 GitHub 异步渲染，监听 DOM 变化以覆盖翻页与增量加载
domObserver = new MutationObserver(() => {
  // 僵尸脚本的 MutationObserver 会在每次 GitHub DOM 变化时触发，
  // 是「报错刷屏」的另一个主要来源（ADR-048）。
  if (!isExtensionAlive()) {
    shutdown();
    return;
  }
  scheduleScan();
});
domObserver.observe(document.body, { childList: true, subtree: true });

// 用户在侧边栏改了设置（模型 / 模式）后重新扫描，否则要刷新页面才生效
chrome.storage.onChanged.addListener((changes, area) => {
  if (!isExtensionAlive()) {
    shutdown();
    return;
  }
  if (area !== 'local' || !changes.settings) return;
  lastSignature = '';
  scheduleScan(300);
});

report();
watchNavigation();
