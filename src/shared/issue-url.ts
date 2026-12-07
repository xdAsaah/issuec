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
