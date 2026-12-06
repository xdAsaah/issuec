// 页面解析纯函数（无副作用，可单测）。
//
// 与 content/index.ts 分离的原因：入口文件有模块级副作用（监听导航），
// 直接导入会让测试在模块加载阶段就执行 DOM 访问。
import type { IssueKey } from '@shared/types';

/** 从 URL 解析 issue 标识；非 issue 页返回 null */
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
 * 读取标题：新版 data-testid 优先，旧版类名兜底，最后回退 document.title。
 * 双版本并存的原因见 SPEC §8.1 的 M0 修订。
 */
export function readIssueTitle(doc: Document): string {
  const modern = doc.querySelector('[data-testid="issue-title"]');
  if (modern?.textContent?.trim()) return modern.textContent.trim();

  const legacy = doc.querySelector('h1.js-issue-title, h1 bdi');
  if (legacy?.textContent?.trim()) return legacy.textContent.trim();

  return doc.title.replace(/\s*·\s*Issue.*$/i, '').trim();
}
