// issue URL 解析（契约级纯函数）。
//
// 放在 shared 而非 content/ 的原因：background 在「content script 未注入」时需要
// 自行从标签页 URL 兜底识别当前 issue，而 ADR-011 禁止 background import content。
import type { IssueKey } from './types';

/** 从 URL 解析 issue 标识；非 issue 详情页返回 null */
export function parseIssueFromUrl(url: string): IssueKey | null {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return null;
  }
  const m = pathname.match(/^\/([^/]+)\/([^/]+)\/issues\/(\d+)\/?$/);
  if (!m) return null;
  const [, owner, repo, num] = m;
  if (!owner || !repo || !num) return null;
  return { owner, repo, number: Number(num) };
}

/**
 * 从任意仓库页 URL 解析 owner/repo（ADR-055）。
 *
 * 放在 shared 而非 content：侧边栏的「仓库概览」需要知道当前在哪个仓库，
 * 而 ADR-011 禁止 sidepanel import content。
 *
 * ⚠️ 与 content/list.ts 的 `parseRepoFromUrl` 语义**不同**，不要合并：
 * 那个只认 `/owner/repo/issues` 列表页——它决定「要不要扫描列表行」，
 * 若在详情页 `/owner/repo/issues/123` 也返回非 null，列表扫描会被误触发。
 * 这里用于「用户在哪个仓库」，任意仓库内页面都应识别。
 *
 * 排除 GitHub 的一级路径（settings / notifications 等），否则会把
 * `/settings/profile` 当成 owner=settings、repo=profile。
 */
const RESERVED_OWNERS = new Set([
  'settings',
  'notifications',
  'marketplace',
  'explore',
  'topics',
  'trending',
  'collections',
  'sponsors',
  'orgs',
  'users',
  'login',
  'logout',
  'join',
  'issues',
  'pulls',
  'new',
  'search',
  'dashboard',
  'codespaces',
  'account',
]);

export function parseRepoFromPageUrl(url: string): { owner: string; repo: string } | null {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return null;
  }
  const m = pathname.match(/^\/([^/]+)\/([^/]+)(?:\/|$)/);
  if (!m) return null;
  const [, owner, repo] = m;
  if (!owner || !repo) return null;
  if (RESERVED_OWNERS.has(owner.toLowerCase())) return null;
  return { owner, repo };
}
