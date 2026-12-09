import { beforeEach, describe, expect, it } from 'vitest';

import { executeAction, undoAction } from '../../src/background/executor';
import { saveSettings } from '../../src/background/settings';
import { __clearMemoryStorage } from '../../src/background/storage';
import { UNDO_TTL_MS } from '../../src/shared/constants';
import { DEFAULT_SETTINGS } from '../../src/shared/types';
import type { IssueKey, SuggestedAction, UndoRecord } from '../../src/shared/types';

const KEY: IssueKey = { owner: 'o', repo: 'r', number: 1 };

function action(over: Partial<SuggestedAction> = {}): SuggestedAction {
  return { kind: 'label', value: 'bug', confidence: 0.9, evidenceIds: ['labels'], ...over };
}

beforeEach(async () => {
  __clearMemoryStorage();
});

describe('只读模式拦截（ADR-019 护栏 1）', () => {
  it('默认设置即为只读', async () => {
    expect(DEFAULT_SETTINGS.readOnly).toBe(true);
  });

  it('只读时执行动作被拒绝，且不发起任何网络请求', async () => {
    // 不 mock fetch：若代码走到网络层会因 fetch 未定义而抛别的错，
    // 这里断言的是 ActionError 的 READ_ONLY_MODE，证明它在网络之前就返回了
    await expect(executeAction(KEY, action(), 'token')).rejects.toMatchObject({
      code: 'READ_ONLY_MODE',
    });
  });

  it('只读时撤销同样被拒绝', async () => {
    const undo: UndoRecord = {
      key: KEY,
      action: action(),
      previousValue: null,
      issueNodeId: 'I_1',
      targetId: 'L_1',
      executedAt: Date.now(),
    };
    await expect(undoAction(undo, 'token')).rejects.toMatchObject({ code: 'READ_ONLY_MODE' });
  });

  it('关闭只读后才允许继续（走到后续校验）', async () => {
    await saveSettings({ ...DEFAULT_SETTINGS, readOnly: false });
    // 此时应因网络层失败而抛别的错，而非 READ_ONLY_MODE
    const err = await executeAction(KEY, action(), 'token').catch((e: unknown) => e);
    expect((err as { code?: string }).code).not.toBe('READ_ONLY_MODE');
  });
});

describe('撤销有效期（ADR-019 护栏 4）', () => {
  it('超过 5 分钟拒绝撤销', async () => {
    await saveSettings({ ...DEFAULT_SETTINGS, readOnly: false });
    const undo: UndoRecord = {
      key: KEY,
      action: action(),
      previousValue: null,
      issueNodeId: 'I_1',
      targetId: 'L_1',
      executedAt: Date.now() - UNDO_TTL_MS - 1000,
    };
    await expect(undoAction(undo, 'token')).rejects.toMatchObject({ code: 'PARSE_FAILED' });
  });

  it('过期文案说明需要手动处理', async () => {
    await saveSettings({ ...DEFAULT_SETTINGS, readOnly: false });
    const undo: UndoRecord = {
      key: KEY,
      action: action(),
      previousValue: null,
      issueNodeId: 'I_1',
      targetId: 'L_1',
      executedAt: Date.now() - UNDO_TTL_MS - 1,
    };
    const err = await undoAction(undo, 'token').catch((e: unknown) => e);
    expect((err as Error).message).toContain('手动');
  });

  it('未过期时不会被有效期拦下（会走到网络层）', async () => {
    await saveSettings({ ...DEFAULT_SETTINGS, readOnly: false });
    const undo: UndoRecord = {
      key: KEY,
      action: action(),
      previousValue: null,
      issueNodeId: 'I_1',
      targetId: 'L_1',
      executedAt: Date.now(),
    };
    // 断言的是「没有被有效期逻辑拦下」，而不是真实网络行为。
    // 原实现依赖真实请求打到 GitHub 拿 401——离线或沙箱环境下会变成
    // 「fetch failed」，测试变得不确定。改为 mock 401，让断言确定。
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ message: 'Bad credentials' }), {
        status: 401,
      })) as typeof fetch;
    try {
      const err = await undoAction(undo, 'token').catch((e: unknown) => e);
      // 走到网络层后拿到的是 GitHub 鉴权错误，不是我们自己的撤销过期提示
      expect((err as Error).message).toContain('GitHub');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
