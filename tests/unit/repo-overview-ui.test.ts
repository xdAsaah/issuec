// @vitest-environment jsdom
// 仓库概览 tab 的真实渲染路径（ADR-055 回归）。
//
// 为什么需要这个测试：上一版只在 store 层测了 loadRepoIssues，
// 结果 UI 是坏的——切到 tab 时没人调用它，repoScope 还是 null，
// 界面把「还没加载」误报成「当前页面不属于任何 GitHub 仓库」。
// 用户实际就是这么撞上的。store 单测全绿但用户看到错误提示，
// 说明**必须测到「渲染 + 点击 tab」这一层**。
import { act } from 'react-dom/test-utils';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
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

let activeTabUrl = 'https://github.com/xdAsaah/issuec/issues';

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
          case 'LIST_REPO_ISSUES':
            return reply({
              type: 'REPO_ISSUES',
              items: [
                { number: 10, title: '设置页保存后没有提示', updatedAt: '' },
                { number: 9, title: '用了一周，整体挺好用的', updatedAt: '' },
              ],
              hasNextPage: false,
              endCursor: null,
            });
          case 'TRIAGE_ISSUE':
            return reply({ type: 'ERROR', error: { code: 'X', message: 'skip', retryable: false } });
          default:
            return reply({ type: 'OK' });
        }
      },
      lastError: undefined,
      onMessage: { addListener: () => {}, removeListener: () => {} },
    },
    tabs: {
      query: async () => [{ id: 1, url: activeTabUrl }],
      // App 挂载时会订阅这两个事件（ADR-022 / ADR-054）
      onActivated: { addListener: () => {}, removeListener: () => {} },
      onUpdated: { addListener: () => {}, removeListener: () => {} },
    },
    storage: { onChanged: { addListener: () => {}, removeListener: () => {} } },
  };
}

/** 等待所有挂起的微任务与 0ms 定时器跑完 */
async function flush(times = 12): Promise<void> {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

describe('仓库概览 tab 的渲染路径（ADR-055）', () => {
  beforeEach(() => {
    activeTabUrl = 'https://github.com/xdAsaah/issuec/issues';
    installChrome();
    vi.resetModules();
    document.body.innerHTML = '<div id="root"></div>';
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;
  });

  it('在 issues 列表页点「仓库概览」，不应出现「不属于任何仓库」', async () => {
    const { default: App } = await import('../../src/sidepanel/App');
    const container = document.getElementById('root')!;
    const root = createRoot(container);

    await act(async () => {
      root.render(createElement(App));
    });
    await flush();

    // 点「仓库概览」tab
    const tabBtn = [...container.querySelectorAll('button')].find((b) =>
      (b.textContent ?? '').includes('仓库概览')
    );
    expect(tabBtn, '找不到「仓库概览」tab').toBeDefined();

    await act(async () => {
      tabBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    const body = container.textContent ?? '';
    // 核心断言：不能出现误导性提示
    expect(body).not.toContain('不属于任何 GitHub 仓库');
    // 应真的列出 issue
    expect(body).toContain('#10');
    expect(body).toContain('设置页保存后没有提示');

    await act(async () => root.unmount());
  });

  it('已分析但 verdict 为空的卡片显示「判定不完整」，而不是「未分析」', async () => {
    // ADR-057：模型降级会产生 verdict=null 的卡片。旧版 UI 一律显示「未分析」，
    // 用户看到「已分析 10 条」却每行「未分析」，完全无法判断到底跑没跑。
    const { default: App } = await import('../../src/sidepanel/App');
    const { useStore } = await import('../../src/sidepanel/store');
    const container = document.getElementById('root')!;
    const root = createRoot(container);

    await act(async () => {
      root.render(createElement(App));
    });
    await flush();

    // 先切到 tab（会触发自动加载），等它稳定后再注入降级状态，
    // 否则注入的会被 loadRepoIssues 的结果覆盖。
    const tabBtn = [...container.querySelectorAll('button')].find((b) =>
      (b.textContent ?? '').includes('仓库概览')
    );
    await act(async () => {
      tabBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    await act(async () => {
      useStore.setState({
        repoScope: { owner: 'o', repo: 'r' },
        repoIssues: [{ number: 42, title: '降级样本', updatedAt: '' }],
        repoCards: {
          42: {
            key: { owner: 'o', repo: 'r', number: 42 },
            issueTitle: '降级样本',
            type: { value: 'bug', confidence: 0.5, rationale: '' },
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
            detailLevel: 'light',
            model: { provider: 'ollama', name: 'm' },
            generatedAt: 1,
            promptVersion: 'v1',
          },
        },
      } as never);
    });
    await flush();

    // 点「仓库概览」tab
    const body = container.textContent ?? '';
    expect(body).toContain('降级样本');
    expect(body).toContain('判定不完整');
    // 该行不应再被标记为「未分析」
    const row = [...container.querySelectorAll('.repo-row')].find((el) =>
      (el.textContent ?? '').includes('降级样本')
    );
    expect(row?.textContent ?? '').not.toContain('未分析');

    await act(async () => root.unmount());
  });
});
