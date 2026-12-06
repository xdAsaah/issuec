// content script 入口：解析当前 issue 并上报（ADR-013）。
//
// GitHub 是 SPA，切换 issue 不刷新页面，因此需要监听 URL 变化。
// 解析逻辑在 parse.ts（纯函数，可单测），此处只负责副作用。
import type { CurrentIssue } from '@shared/types';

import { parseIssueFromUrl, readIssueTitle } from './parse';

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
  const issue = buildCurrentIssue();
  if (!issue) return;
  chrome.runtime.sendMessage({ type: 'SET_CURRENT_ISSUE', issue }).catch(() => {
    // background 未就绪时忽略，下一轮导航会重试
  });
}

let lastUrl = location.href;

function watchNavigation(): void {
  const check = () => {
    if (location.href === lastUrl) return;
    lastUrl = location.href;
    report();
  };
  window.addEventListener('popstate', check);
  setInterval(check, 800);

  // 首次进入时 DOM 可能未渲染完，短暂等待后再读标题
  setTimeout(report, 300);
}

/**
 * 把草稿填进评论框（ADR-019 护栏 5）。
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

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'INSERT_DRAFT' && typeof message.body === 'string') {
    const ok = insertDraftIntoCommentBox(message.body);
    sendResponse({ type: 'DRAFT_INSERTED', ok });
    return false;
  }
  return false;
});

report();
watchNavigation();
