// @vitest-environment jsdom
// 切换 issue 时侧边栏必须跟随（ADR-054）。
//
// 回归来源：用户反馈「永远只显示第一个 issue，我都点击打开其他 issue 了」。
//
// 两个根因：
// 1. refreshIssue 优先读 background 落盘值，而不是当前活动标签页 URL。
//    落盘值 = 「content script 最后一次上报的」，上报稍有延迟或失效时
//    侧边栏就永远停在第一条。
// 2. runTriage 拿到结果不校验 key。A 的慢请求返回后会覆盖已经切到的 B 的卡片。
import { beforeEach, describe, expect, it, vi } from 'vitest';

const SETTINGS = {
  readOnly: true,
  signalMode: 'cached-only' as const,
  model: {
    provider: 'ollama',
    baseUrl: 'http://x/v1',
    model: 'm',
    temperature: 0.2,
    maxTokens: 100,
  },
};

function cardFor(key: { owner: string; repo: string; number: number }) {
  return {
    key,
    issueTitle: `title-${key.number}`,
    type: { value: 'bug', confidence: 0.9, rationale: '' },
    quality: { gaps: [] },
    duplicates: [],
    owners: [],
    actions: [],
    evidence: [],
    isSpam: false,
    spamReason: '',
    report: null,
    verdict: null,
    issueState: 'open',
    inProgress: false,
    inProgressReason: '',
    detailLevel: 'full',
    model: { provider: 'ollama', name: 'm' },
    generatedAt: 1,
    promptVersion: 'v1',
  };
}

let activeTabUrl = '';
let storedIssue: unknown = null;
/** 指定某个 issue 号的分析耗时，用于构造竞态 */
let slowIssue = 0;
let slowMs = 0;

const sent: { type?: string }[] = [];

function installChrome(): void {
  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: {
      // ADR-048：真实环境一定有 runtime.id
      id: 'test-extension-id',
      sendMessage: (req: { type?: string; key?: { number: number } }, cb: (res: unknown) => void) => {
        sent.push(req);
        const reply = (res: unknown): void => {
          setTimeout(() => cb(res), 0);
        };
        switch (req.type) {
          case 'GET_SETTINGS':
            return reply({ type: 'SETTINGS', settings: SETTINGS });
          case 'GET_AUTH_STATUS':
            return reply({
              type: 'AUTH_STATUS',
              status: { connected: true, login: 'u', method: 'pat', scopes: [] },
            });
          case 'GET_CURRENT_ISSUE':
            return reply({ type: 'CURRENT_ISSUE', issue: storedIssue });
          case 'GET_JOB_STATUS':
            return reply({ type: 'JOB_STATUS', job: null });
          case 'TRIAGE_ISSUE': {
            const ms = req.key?.number === slowIssue ? slowMs : 0;
            const key = req.key!;
            return setTimeout(() => cb({ type: 'TRIAGE_RESULT', card: cardFor(key) }), ms);
          }
          default:
            return reply({ type: 'OK' });
        }
      },
      lastError: undefined,
      onMessage: { addListener: () => {}, removeListener: () => {} },
    },
    tabs: {
      query: async () => [{ id: 1, url: activeTabUrl }],
    },
  };
}

describe('切换 issue 时侧边栏必须跟随（ADR-054）', () => {
  beforeEach(() => {
    sent.length = 0;
    slowIssue = 0;
    slowMs = 0;
    installChrome();
    vi.resetModules();
  });

  it('活动标签页是 #2 时，即使落盘仍是 #1，也以 #2 为准', async () => {
    activeTabUrl = 'https://github.com/o/r/issues/2';
    storedIssue = {
      key: { owner: 'o', repo: 'r', number: 1 },
      title: 'A',
      url: 'https://github.com/o/r/issues/1',
      detectedAt: 1,
    };

    const { useStore } = await import('../../src/sidepanel/store');
    await useStore.getState().init();

    expect(useStore.getState().currentIssue?.key.number).toBe(2);
  });

  it('切到非 issue 页时清空，而不是继续显示上一条', async () => {
    activeTabUrl = 'https://github.com/o/r/issues/1';
    storedIssue = {
      key: { owner: 'o', repo: 'r', number: 1 },
      title: 'A',
      url: 'https://github.com/o/r/issues/1',
      detectedAt: 1,
    };

    const { useStore } = await import('../../src/sidepanel/store');
    await useStore.getState().init();
    expect(useStore.getState().currentIssue?.key.number).toBe(1);

    activeTabUrl = 'https://github.com/o/r/pulls';
    await useStore.getState().refreshIssue();

    expect(useStore.getState().currentIssue).toBeNull();
    expect(useStore.getState().card).toBeNull();
  });

  it('#1 的慢请求返回后不得覆盖已经切到的 #2', async () => {
    activeTabUrl = 'https://github.com/o/r/issues/1';
    storedIssue = null;
    slowIssue = 1;
    slowMs = 80;

    const { useStore } = await import('../../src/sidepanel/store');
    await useStore.getState().init(); // 开始 #1 的分析（慢）

    // 用户切到 #2
    activeTabUrl = 'https://github.com/o/r/issues/2';
    await useStore.getState().refreshIssue();

    // 等 #1 的慢请求返回
    await new Promise((r) => setTimeout(r, 200));

    expect(useStore.getState().currentIssue?.key.number).toBe(2);
    expect(useStore.getState().card?.key.number).toBe(2);
  });
});
