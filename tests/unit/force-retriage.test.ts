// @vitest-environment jsdom
// 强制重算链路（ADR-047）。
//
// 回归来源：用户实测反馈「这一直都是之前的结果啊」——侧边栏显示耗时 0.0s。
// 根因是 store 的 runTriage 从不传 force，后台永远命中缓存。
// 这组测试锁住「force 必须真的传到消息层」这一环：
// 契约层早就支持 force（messages.ts 有可选字段），但没人传，等于没实现。
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sent: unknown[] = [];

// 在 import store 之前装好 chrome 桩：store 模块加载时不会调用 chrome，
// 但 runTriage 会经 api.call → chrome.runtime.sendMessage。
function installChromeStub(): void {
  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: {
      // ADR-048：真实环境一定有 runtime.id，缺了会被当成「扩展已重载」
      id: 'test-extension-id',
      sendMessage: (req: unknown, cb: (res: unknown) => void) => {
        sent.push(req);
        // 回一个合法的 TRIAGE_RESULT，让 runTriage 走完正常分支
        cb({
          type: 'TRIAGE_RESULT',
          card: {
            key: { owner: 'o', repo: 'r', number: 1 },
            issueTitle: 't',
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
            model: { provider: 'ollama', name: 'qwen2.5:7b' },
            generatedAt: 1,
            promptVersion: 'v1',
          },
        });
      },
      lastError: undefined,
      onMessage: { addListener: () => {}, removeListener: () => {} },
    },
    tabs: { query: async () => [] },
  };
}

describe('runTriage 的 force 语义（ADR-047）', () => {
  beforeEach(() => {
    sent.length = 0;
    installChromeStub();
    vi.resetModules();
  });

  it('默认不带 force（允许命中缓存）', async () => {
    const { useStore } = await import('../../src/sidepanel/store');
    useStore.setState({
      currentIssue: { key: { owner: 'o', repo: 'r', number: 1 }, title: 't' },
      auth: { connected: true, login: 'u', method: 'pat' },
      settings: { readOnly: true, signalMode: 'cached-only', model: { provider: 'ollama', baseUrl: 'http://x/v1', model: 'm', temperature: 0.2, maxTokens: 100 } },
    } as never);

    await useStore.getState().runTriage();

    const req = sent.find((r) => (r as { type?: string }).type === 'TRIAGE_ISSUE') as
      | { force?: boolean }
      | undefined;
    expect(req).toBeDefined();
    expect(req?.force).toBeUndefined();
  });

  it('force=true 时消息里带 force（跳过缓存）', async () => {
    const { useStore } = await import('../../src/sidepanel/store');
    useStore.setState({
      currentIssue: { key: { owner: 'o', repo: 'r', number: 1 }, title: 't' },
      auth: { connected: true, login: 'u', method: 'pat' },
      settings: { readOnly: true, signalMode: 'cached-only', model: { provider: 'ollama', baseUrl: 'http://x/v1', model: 'm', temperature: 0.2, maxTokens: 100 } },
    } as never);

    await useStore.getState().runTriage(true);

    const req = sent.find((r) => (r as { type?: string }).type === 'TRIAGE_ISSUE') as
      | { force?: boolean }
      | undefined;
    expect(req?.force).toBe(true);
  });

  it('force 消息能通过契约校验（否则后台直接拒绝）', async () => {
    const { RequestSchema } = await import('../../src/shared/messages');
    expect(
      RequestSchema.safeParse({
        type: 'TRIAGE_ISSUE',
        key: { owner: 'o', repo: 'r', number: 1 },
        force: true,
      }).success
    ).toBe(true);
  });
});
