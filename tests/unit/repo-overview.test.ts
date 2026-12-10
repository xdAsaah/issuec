// @vitest-environment jsdom
// 仓库概览（ADR-055）。
//
// 锁住三件事：
// 1. 分页拉取会一直拉到上限，而不是只拿第一页；
// 2. 扫描逐条回填，进度随之推进；
// 3. 中止后不再发起新请求（已完成的保留）。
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

function cardFor(owner: string, repo: string, number: number) {
  return {
    key: { owner, repo, number },
    issueTitle: `t${number}`,
    type: { value: 'bug', confidence: 0.9, rationale: '' },
    quality: { gaps: [] },
    duplicates: [],
    owners: [],
    actions: [],
    evidence: [],
    isSpam: false,
    spamReason: '',
    report: null,
    verdict: { severity: 'high', severityReason: '设置页保存后无反馈', oneLiner: 'x' },
    issueState: 'open',
    inProgress: false,
    inProgressReason: '',
    detailLevel: 'light',
    model: { provider: 'ollama', name: 'm' },
    generatedAt: 1,
    promptVersion: 'v1',
  };
}

let activeTabUrl = '';
/** 每页返回多少条、总共多少条 */
let totalIssues = 0;
let triageCalls = 0;

function installChrome(): void {
  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: {
      id: 'test-extension-id',
      sendMessage: (req: Record<string, unknown>, cb: (res: unknown) => void) => {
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
            return reply({ type: 'CURRENT_ISSUE', issue: null });
          case 'GET_JOB_STATUS':
            return reply({ type: 'JOB_STATUS', job: null });
          case 'LIST_REPO_ISSUES': {
            const after = req.after as string | null;
            const pageSize = (req.pageSize as number) ?? 50;
            const start = after ? Number(after) : 0;
            const end = Math.min(start + pageSize, totalIssues);
            const items = [];
            for (let n = start + 1; n <= end; n++) {
              items.push({ number: n, title: `issue ${n}`, updatedAt: '' });
            }
            return reply({
              type: 'REPO_ISSUES',
              items,
              hasNextPage: end < totalIssues,
              endCursor: String(end),
            });
          }
          case 'TRIAGE_ISSUE': {
            triageCalls++;
            const key = req.key as { owner: string; repo: string; number: number };
            return reply({ type: 'TRIAGE_RESULT', card: cardFor(key.owner, key.repo, key.number) });
          }
          default:
            return reply({ type: 'OK' });
        }
      },
      lastError: undefined,
      onMessage: { addListener: () => {}, removeListener: () => {} },
    },
    tabs: { query: async () => [{ id: 1, url: activeTabUrl }] },
  };
}

describe('仓库概览（ADR-055）', () => {
  beforeEach(() => {
    activeTabUrl = 'https://github.com/o/r';
    totalIssues = 0;
    triageCalls = 0;
    installChrome();
    vi.resetModules();
  });

  it('非仓库页时给出明确提示，不发请求', async () => {
    activeTabUrl = 'https://github.com/settings/profile';
    const { useStore } = await import('../../src/sidepanel/store');
    await useStore.getState().loadRepoIssues();

    expect(useStore.getState().repoScope).toBeNull();
    expect(useStore.getState().repoError).toContain('仓库');
  });

  it('分页拉取会拉满上限，而不是只拿第一页', async () => {
    totalIssues = 120; // 超过默认上限 100
    const { useStore } = await import('../../src/sidepanel/store');
    await useStore.getState().loadRepoIssues();

    const s = useStore.getState();
    expect(s.repoScope).toEqual({ owner: 'o', repo: 'r' });
    // 默认上限 100：三页 50+50+20 但会被截到 100
    expect(s.repoIssues.length).toBe(100);
  });

  it('扫描逐条回填，进度推进到全部完成', async () => {
    totalIssues = 5;
    const { useStore } = await import('../../src/sidepanel/store');
    // 真实环境里 init() 会先填好这两项；这里直接置入，聚焦扫描本身
    useStore.setState({
      auth: { connected: true, login: 'u', method: 'pat', scopes: [] },
      settings: SETTINGS,
    } as never);
    await useStore.getState().loadRepoIssues();
    await useStore.getState().startScan();

    const s = useStore.getState();
    expect(s.scanning).toBe(false);
    expect(s.scanProgress).toEqual({ done: 5, total: 5 });
    expect(Object.keys(s.repoCards).length).toBe(5);
    expect(triageCalls).toBe(5);
  });

  it('中止后不再发起新请求，已完成结果保留', async () => {
    totalIssues = 20;
    const { useStore } = await import('../../src/sidepanel/store');
    useStore.setState({
      auth: { connected: true, login: 'u', method: 'pat', scopes: [] },
      settings: SETTINGS,
    } as never);
    await useStore.getState().loadRepoIssues();

    const running = useStore.getState().startScan();
    // 第 1 条开始后立刻中止
    useStore.getState().stopScan();
    await running;

    const s = useStore.getState();
    expect(s.scanning).toBe(false);
    // 中止生效：不会跑满 20 条
    expect(triageCalls).toBeLessThan(20);
    // 已完成的结果不会被清掉
    expect(Object.keys(s.repoCards).length).toBeGreaterThan(0);
  });
});
