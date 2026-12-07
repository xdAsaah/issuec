// 列表页信号灯：解析列表行（ADR-009）。
//
// 与详情页解析分离：列表页需要「一页多条」，且 DOM 结构与详情页完全不同。
// 双版本选择器同样适用（M0 实测新旧 DOM 无交集）。
import type { IssueKey } from '@shared/types';

export interface ListRow {
  key: IssueKey;
  title: string;
  /** 行根元素，供信号灯注入定位（不参与序列化） */
  element: HTMLElement;
}

/**
 * 从列表页 DOM 提取 issue 行。
 *
 * 新版 GitHub 用 data-testid="issue-row"，旧版用 .js-issue-row。
 * 两者都尝试，任一命中即返回，避免灰度导致部分用户完全失效。
 */
export function parseIssueList(doc: Document, owner: string, repo: string): ListRow[] {
  const modern = [...doc.querySelectorAll('[data-testid="issue-row"]')];
  const legacy = modern.length ? [] : [...doc.querySelectorAll('li.js-issue-row')];
  const rows = modern.length ? modern : legacy;

  const out: ListRow[] = [];
  const seen = new Set<number>();

  for (const row of rows) {
    const link = row.querySelector('a[href*="/issues/"]');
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

/** 从列表页 URL 解析 owner/repo；非仓库页返回 null */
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
