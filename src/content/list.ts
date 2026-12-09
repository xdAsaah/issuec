// 列表页信号灯：解析列表行（ADR-009）。
//
// 与详情页解析分离：列表页需要「一页多条」，且 DOM 结构与详情页完全不同。
//
// 2026-12 实测（跨 5 个页面/仓库验证）：GitHub 已改版，旧选择器全部失效。
//   [data-testid="issue-row"]  → 0 命中
//   li.js-issue-row            → 0 命中
//   新结构（25 命中）：
//     [data-testid="issues-list-surface"] ul[data-listview-component="items-list"] > li
// 因此改为「多候选按优先级尝试」，同时保留旧选择器兜底，避免再次改版时完全失效。
import type { IssueKey } from '@shared/types';

export interface ListRow {
  key: IssueKey;
  title: string;
  /** 行根元素，供信号灯注入定位（不参与序列化） */
  element: HTMLElement;
}

/**
 * 行容器候选选择器，按可靠性降序排列。
 *
 * 取舍：类名带构建哈希（`listItem__X41oTe`）会随 GitHub 发版变化，
 * 只作为最后兜底；优先用 data-testid 与 data-listview-component 这类语义属性。
 */
const ROW_SELECTORS = [
  '[data-testid="issues-list-surface"] ul[data-listview-component="items-list"] > li',
  'ul[data-listview-component="items-list"] > li',
  'li[id*="-list-view-node-"]',
  // 旧版（2026-12 前），保留兜底
  '[data-testid="issue-row"]',
  'li.js-issue-row',
];

/**
 * 标题链接候选选择器。
 *
 * 注意 issue 列表的 testid 是 `issue-listitem-title-link`，
 * PR 列表是 `listitem-title-link`，用 `$=` 后缀匹配才能通吃。
 */
const TITLE_SELECTORS = [
  '[data-testid$="listitem-title-link"]',
  '[data-listview-item-title-container] a[href*="/issues/"]',
  'a[href*="/issues/"]',
];

/** 依次尝试候选选择器，返回第一个有命中的结果 */
function firstNonEmpty(doc: Document, selectors: string[]): Element[] {
  for (const sel of selectors) {
    const nodes = [...doc.querySelectorAll(sel)];
    if (nodes.length) return nodes;
  }
  return [];
}

/**
 * 从列表页 DOM 提取 issue 行。
 *
 * 只收 issue 链接（`/issues/<数字>`），PR 链接（`/pull/<数字>`）会被自然排除。
 */
export function parseIssueList(doc: Document, owner: string, repo: string): ListRow[] {
  const rows = firstNonEmpty(doc, ROW_SELECTORS);

  const out: ListRow[] = [];
  const seen = new Set<number>();

  for (const row of rows) {
    // 新版标题链接的 href 是绝对 URL，旧版是相对路径，统一用正则从末尾取编号
    const link = TITLE_SELECTORS.map((sel) => row.querySelector<HTMLAnchorElement>(sel)).find(
      (a): a is HTMLAnchorElement => a !== null
    );
    const href = link?.getAttribute('href');
    if (!link || !href) continue;

    const m = href.match(/\/issues\/(\d+)/);
    if (!m) continue;
    const number = Number(m[1]);
    if (!Number.isFinite(number) || seen.has(number)) continue;
    seen.add(number);

    if (!(row instanceof HTMLElement)) continue;

    out.push({
      key: { owner, repo, number },
      title: (link.textContent ?? '').trim(),
      element: row,
    });
  }

  return out;
}

/**
 * 从列表页 URL 解析 owner/repo；非仓库 issues 列表页返回 null。
 *
 * 用 pathname 匹配，因此 `?q=is%3Aissue&page=2` 这类查询串不影响识别。
 */
export function parseRepoFromUrl(url: string): { owner: string; repo: string } | null {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return null;
  }
  const m = pathname.match(/^\/([^/]+)\/([^/]+)\/issues\/?$/);
  if (!m) return null;
  const [, owner, repo] = m;
  if (!owner || !repo) return null;
  return { owner, repo };
}

/**
 * 当前列表页是否只显示已关闭的 issue（ADR-037）。
 *
 * 场景：用户点 GitHub 的「Closed」筛选翻历史 issue。
 * 此时整页都是已关闭的，而插件会照常对每条跑一次模型——
 * 30 条就是 30 次白跑（实测单条 4–20s）。
 *
 * 只做 URL 判断，不猜 DOM：GitHub 的列表行 DOM 里没有稳定的状态标记，
 * 而 URL 的 `is:closed` / `is:open` 是可靠且长期稳定的。
 *
 * 判断不出时返回 null（未知），调用方按「不跳过」处理——
 * 宁可多跑一次，也不要漏掉真正的待办。
 */
export function listStateFromUrl(url: string): 'open' | 'closed' | null {
  let params: URLSearchParams;
  try {
    params = new URL(url).searchParams;
  } catch {
    return null;
  }
  const q = params.get('q') ?? '';
  // GitHub 用 `is:closed` / `is%3Aclosed` 两种写法
  const hasClosed = /(?:^|[\s+])is:closed(?:$|[\s+])/i.test(q) || /is%3Aclosed/i.test(url);
  const hasOpen = /(?:^|[\s+])is:open(?:$|[\s+])/i.test(q) || /is%3Aopen/i.test(url);
  if (hasClosed && !hasOpen) return 'closed';
  if (hasOpen && !hasClosed) return 'open';
  return null;
}
