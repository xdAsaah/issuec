// 后台 service worker 入口：消息分发 + 侧边栏开关。
import { PING } from '@shared/constants';
import { safeParseRequest } from '@shared/messages';

import { syncModelOriginRule } from './model/origin-rule';
import { route } from './router';
import { getSettings } from './settings';

chrome.runtime.onInstalled.addListener(() => {
  console.log('[issuec] installed');
});

// SW 每次启动都同步一次 Origin 规则（ADR-060）。
// 动态规则是持久化的，但用户可能改了端点、或规则曾被清空，
// 启动时对齐一次最省心——成本只有一次 getDynamicRules。
void getSettings().then((s) => syncModelOriginRule(s.model?.baseUrl ?? null));

chrome.action.onClicked.addListener(async (tab) => {
  if (tab.windowId !== undefined) {
    await chrome.sidePanel.open({ windowId: tab.windowId });
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // 自检通道
  if (message?.type === PING) {
    sendResponse({ type: 'PONG', at: Date.now() });
    return false;
  }

  const parsed = safeParseRequest(message);
  if (!parsed.success) {
    // 非法消息直接拒绝，不进入业务逻辑（契约要求）
    sendResponse({
      type: 'ERROR',
      error: { code: 'PARSE_FAILED', message: '非法消息', retryable: false },
    });
    return false;
  }

  // sender.tab 只有来自 content script 的消息才有；侧边栏消息为 undefined
  route(parsed.data, sender.tab?.id)
    .then(sendResponse)
    .catch((e: unknown) => {
      sendResponse({
        type: 'ERROR',
        error: {
          code: 'PARSE_FAILED',
          message: e instanceof Error ? e.message : String(e),
          retryable: true,
        },
      });
    });

  // 异步应答
  return true;
});
