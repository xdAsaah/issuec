// @vitest-environment jsdom
// 验证 content script 在真实 issue 页面上确实会发出合法的 SET_CURRENT_ISSUE。
//
// 这是「点进 issue 没反应」最上游的一环：若上报的消息不合法，background 会直接拒绝，
// 侧边栏永远拿不到 currentIssue。用真实 DOM + 真实 Zod 契约验证，而不是靠猜。
import { describe, expect, it, vi } from 'vitest';

import { RequestSchema } from '../../src/shared/messages';

interface Captured {
  message: unknown;
}

describe('content script 上报当前 issue', () => {
  it('issue 详情页会发送通过契约校验的 SET_CURRENT_ISSUE', async () => {
    // jsdom 里用 replaceState 改路径，避免真实导航
    window.history.replaceState({}, '', '/xdAsaah/issuec/issues/1');
    document.title = '写操作链路验证 · Issue #1 · xdAsaah/issuec';
    document.body.innerHTML = '<h1 data-testid="issue-title">写操作链路验证</h1>';

    const captured: Captured[] = [];
    vi.stubGlobal('chrome', {
      runtime: {
        // 真实 content script 一定有 runtime.id；ADR-048 用它判断上下文是否存活，
        // 缺了会被当成「扩展已重载」而提前 shutdown，上报就不会发生。
        id: 'test-extension-id',
        sendMessage: (msg: unknown, cb?: (r: unknown) => void) => {
          captured.push({ message: msg });
          if (typeof cb === 'function') cb({ type: 'OK' });
          return Promise.resolve({ type: 'OK' });
        },
        onMessage: { addListener: () => {} },
      },
      storage: { onChanged: { addListener: () => {} } },
    });

    await import('../../src/content/index');

    const report = captured.find(
      (c) => (c.message as { type?: string }).type === 'SET_CURRENT_ISSUE'
    );
    expect(report, '未发送 SET_CURRENT_ISSUE').toBeDefined();

    // 关键：这条消息必须能通过 background 的契约校验，否则会被当作非法消息丢弃
    const parsed = RequestSchema.safeParse(report?.message);
    if (!parsed.success) {
      throw new Error(`上报消息未通过契约校验：${JSON.stringify(parsed.error.issues)}`);
    }
    expect(parsed.data.type).toBe('SET_CURRENT_ISSUE');
    if (parsed.data.type === 'SET_CURRENT_ISSUE') {
      expect(parsed.data.issue.key).toEqual({ owner: 'xdAsaah', repo: 'issuec', number: 1 });
      expect(parsed.data.issue.title).toBe('写操作链路验证');
    }
  });

  it('非 issue 页（列表页）不发送 SET_CURRENT_ISSUE', async () => {
    vi.resetModules();
    window.history.replaceState({}, '', '/xdAsaah/issuec/issues');
    document.body.innerHTML = '';

    const captured: Captured[] = [];
    vi.stubGlobal('chrome', {
      runtime: {
        id: 'test-extension-id',
        sendMessage: (msg: unknown, cb?: (r: unknown) => void) => {
          captured.push({ message: msg });
          if (typeof cb === 'function') cb({ type: 'OK' });
          return Promise.resolve({ type: 'OK' });
        },
        onMessage: { addListener: () => {} },
      },
      storage: { onChanged: { addListener: () => {} } },
    });

    await import('../../src/content/index');

    const report = captured.find(
      (c) => (c.message as { type?: string }).type === 'SET_CURRENT_ISSUE'
    );
    expect(report).toBeUndefined();
  });

  // ADR-048 回归：扩展重载后，页面里的旧 content script 会变成僵尸脚本。
  // 原实现没有存活检查，setInterval / MutationObserver 每次触发都会抛
  //   Uncaught Error: Extension context invalidated.
  it('上下文已失效时不上报、不抛错（僵尸脚本自我保护）', async () => {
    vi.resetModules();
    window.history.replaceState({}, '', '/xdAsaah/issuec/issues/1');
    document.title = '标题 · Issue #1 · xdAsaah/issuec';
    document.body.innerHTML = '<h1 data-testid="issue-title">标题</h1>';

    const captured: Captured[] = [];
    vi.stubGlobal('chrome', {
      runtime: {
        // 扩展被卸载/重载后 runtime.id 变 undefined
        id: undefined,
        sendMessage: (msg: unknown) => {
          captured.push({ message: msg });
          return Promise.resolve({ type: 'OK' });
        },
        onMessage: { addListener: () => {} },
      },
      storage: { onChanged: { addListener: () => {} } },
    });

    // 不应抛错
    await expect(import('../../src/content/index')).resolves.toBeDefined();

    // 也不应尝试发消息
    expect(captured).toHaveLength(0);
  });
});
