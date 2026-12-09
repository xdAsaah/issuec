// 标签动作链路的集成验证（ADR-030）。
//
// 回归一个真实 bug：模型给出了 windows / macos / needs-repro 等标签，
// 但 finalizeActions 只保留「规则候选里已有的」标签，
// 而规则候选只会按类型生成 bug/enhancement。
// 结果：模型给 2–3 个标签，用户只看到 1 个（实测 30.5% 的 issue 如此）。
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { __clearMemoryStorage } from '../../src/background/storage';
import { triageIssue } from '../../src/background/triage';
import type { IssueKey, ModelConfig } from '../../src/shared/types';

const KEY: IssueKey = { owner: 'o', repo: 'r', number: 1 };
const MODEL: ModelConfig = {
  provider: 'ollama',
  baseUrl: 'http://localhost:11434/v1',
  model: 'qwen2.5:7b',
  temperature: 0.2,
  maxTokens: 2000,
};

const originalFetch = globalThis.fetch;

function bundleResponse() {
  return {
    data: {
      repository: {
        issue: {
          id: 'I_1',
          number: 1,
          title: 'Windows 上找不到 codex',
          body: '在 Windows 11 上安装后找不到 codex，PATH 指向已删除目录。'.repeat(5),
          state: 'OPEN',
          author: { login: 'alice' },
          labels: { nodes: [] },
          assignees: { nodes: [] },
          milestone: null,
          comments: { nodes: [] },
          timelineItems: { nodes: [] },
        },
        labels: {
          nodes: [
            { id: 'L1', name: 'bug' },
            { id: 'L2', name: 'enhancement' },
            { id: 'L3', name: 'windows' },
            { id: 'L4', name: 'needs-repro' },
          ],
        },
        milestones: { nodes: [] },
        codeowners: null,
        rootCodeowners: null,
        docsCodeowners: null,
        templates: { entries: [] },
      },
    },
  };
}

const TRIAGE_JSON = {
  type: 'bug',
  typeConfidence: 0.9,
  typeRationale: 'Windows 上找不到可执行文件',
  isSpam: false,
  spamReason: '',
  qualityAdjustment: 0,
  qualityReason: '',
  semanticGaps: [],
  isLikelyAiGenerated: false,
  duplicates: [],
  owners: [],
  // 模型给了 3 个标签，分属三个维度
  labels: ['bug', 'windows', 'needs-repro'],
};

beforeEach(() => {
  __clearMemoryStorage();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('标签动作链路（ADR-030）', () => {
  it('模型给出的多维度标签不被丢弃', async () => {
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const body = String(init?.body ?? '');
      if (String(url).includes('chat/completions') || body.includes('chat/completions')) {
        const payload = JSON.parse(body) as { messages?: { role: string; content: string }[] };
        const user = payload.messages?.find((m) => m.role === 'user')?.content ?? '';
        // 报告调用返回合法结构，避免影响断言
        const content = user.includes('写分诊报告')
          ? JSON.stringify({
              summary: '摘要',
              rootCause: '根因',
              locations: [],
              severity: 'high',
              severityReason: '理由',
              nextSteps: ['一步'],
            })
          : JSON.stringify(TRIAGE_JSON);
        return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
          status: 200,
        });
      }
      if (body.includes('search')) {
        return new Response(JSON.stringify({ data: { search: { nodes: [] } } }), { status: 200 });
      }
      return new Response(JSON.stringify(bundleResponse()), { status: 200 });
    }) as typeof fetch;

    const card = await triageIssue(KEY, { token: 't', model: MODEL });
    const labels = card.actions.filter((a) => a.kind === 'label').map((a) => a.value);

    // 三个标签都应保留：bug（规则候选有）+ windows / needs-repro（规则候选没有）
    expect(labels).toContain('bug');
    expect(labels).toContain('windows');
    expect(labels).toContain('needs-repro');
    expect(labels).toHaveLength(3);
  });

  it('模型给的标签若仓库不存在，仍被丢弃', async () => {
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const body = String(init?.body ?? '');
      if (String(url).includes('chat/completions') || body.includes('chat/completions')) {
        const payload = JSON.parse(body) as { messages?: { role: string; content: string }[] };
        const user = payload.messages?.find((m) => m.role === 'user')?.content ?? '';
        const content = user.includes('写分诊报告')
          ? JSON.stringify({
              summary: '摘要',
              rootCause: '根因',
              locations: [],
              severity: 'high',
              severityReason: '理由',
              nextSteps: ['一步'],
            })
          : JSON.stringify({ ...TRIAGE_JSON, labels: ['bug', 'nonexistent-label'] });
        return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
          status: 200,
        });
      }
      if (body.includes('search')) {
        return new Response(JSON.stringify({ data: { search: { nodes: [] } } }), { status: 200 });
      }
      return new Response(JSON.stringify(bundleResponse()), { status: 200 });
    }) as typeof fetch;

    const card = await triageIssue(KEY, { token: 't', model: MODEL });
    const labels = card.actions.filter((a) => a.kind === 'label').map((a) => a.value);

    expect(labels).toContain('bug');
    expect(labels).not.toContain('nonexistent-label');
  });

  /**
   * ADR-035 回归：实测 #90 推广贴被模型判为 isSpam=true，
   * 却仍产出 enhancement 标签动作——因为 finalizeActions 会把模型给的标签
   * 按仓库标签表补回来，绕过了「垃圾不给动作」的候选过滤。
   * 给垃圾信息打标签比不做事更糟：等于替推广内容做了分类。
   */
  it('判为垃圾时不给任何动作（即使模型给了标签）', async () => {
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const body = String(init?.body ?? '');
      if (String(url).includes('chat/completions') || body.includes('chat/completions')) {
        const payload = JSON.parse(body) as { messages?: { role: string; content: string }[] };
        const user = payload.messages?.find((m) => m.role === 'user')?.content ?? '';
        // 垃圾内容不生成报告，这里只需保证分诊返回 isSpam=true + 一个标签
        const content = user.includes('写分诊报告')
          ? JSON.stringify({
              summary: '摘要',
              rootCause: '线索不足',
              locations: [],
              severity: 'low',
              severityReason: '推广内容',
              nextSteps: ['忽略'],
            })
          : JSON.stringify({ ...TRIAGE_JSON, isSpam: true, spamReason: '推广话术', labels: ['enhancement'] });
        return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
          status: 200,
        });
      }
      if (body.includes('search')) {
        return new Response(JSON.stringify({ data: { search: { nodes: [] } } }), { status: 200 });
      }
      return new Response(JSON.stringify(bundleResponse()), { status: 200 });
    }) as typeof fetch;

    const card = await triageIssue(KEY, { token: 't', model: MODEL });

    expect(card.isSpam).toBe(true);
    expect(card.actions).toEqual([]);
    expect(card.duplicates).toEqual([]);
    expect(card.owners).toEqual([]);
    expect(card.verdict).toBeNull();
  });
});

/**
 * 已关闭 issue 的处理（ADR-037）。
 *
 * 背景：实测抓取的 95 条真实 issue 全部是 closed，而插件此前完全不看状态，
 * 照样给「下一步：修复 xxx」「建议动作：加 bug 标签」。
 * 对已经解决的 issue，这些待办没有意义——用户照着做就是白干。
 */
describe('已关闭 issue（ADR-037）', () => {
  function stubWithState(state: 'OPEN' | 'CLOSED', reportCalls: { n: number }) {
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const body = String(init?.body ?? '');
      if (String(url).includes('chat/completions') || body.includes('chat/completions')) {
        const payload = JSON.parse(body) as { messages?: { role: string; content: string }[] };
        const user = payload.messages?.find((m) => m.role === 'user')?.content ?? '';
        if (user.includes('写分诊报告')) {
          reportCalls.n++;
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      summary: '摘要',
                      rootCause: '根因',
                      locations: [],
                      severity: 'high',
                      severityReason: '理由',
                      nextSteps: ['去修 xxx'],
                    }),
                  },
                },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(TRIAGE_JSON) } }] }), {
          status: 200,
        });
      }
      if (body.includes('search')) {
        return new Response(JSON.stringify({ data: { search: { nodes: [] } } }), { status: 200 });
      }
      const base = bundleResponse();
      base.data.repository.issue.state = state;
      return new Response(JSON.stringify(base), { status: 200 });
    }) as typeof fetch;
  }

  it('已关闭时不给动作、不给重复、不生成报告', async () => {
    const reportCalls = { n: 0 };
    stubWithState('CLOSED', reportCalls);

    const card = await triageIssue(KEY, { token: 't', model: MODEL });

    expect(card.issueState).toBe('closed');
    expect(card.actions).toEqual([]);
    expect(card.duplicates).toEqual([]);
    expect(card.owners).toEqual([]);
    // 报告是「下一步怎么做」，已关闭的 issue 不需要，也不该白花一次模型调用
    expect(card.report).toBeNull();
    expect(reportCalls.n).toBe(0);
  });

  it('已关闭时仍保留类型与一句话，供回溯检索', async () => {
    stubWithState('CLOSED', { n: 0 });
    const card = await triageIssue(KEY, { token: 't', model: MODEL });

    expect(card.type.value).toBe('bug');
    expect(card.verdict?.oneLiner).toContain('已关闭');
  });

  it('开放时正常生成报告与动作（对照组）', async () => {
    const reportCalls = { n: 0 };
    stubWithState('OPEN', reportCalls);

    const card = await triageIssue(KEY, { token: 't', model: MODEL });

    expect(card.issueState).toBe('open');
    expect(card.report).not.toBeNull();
    expect(reportCalls.n).toBeGreaterThan(0);
    expect(card.verdict?.oneLiner).not.toContain('已关闭');
  });
});

/**
 * 已有人在处理的 issue（ADR-038）。
 *
 * 与「已关闭」同一类浪费：issue 还是 open，但已指派或已有 open PR 在修，
 * 插件此前照样给「下一步：修复 xxx」，诱导重复劳动。
 */
describe('进行中的 issue（ADR-038）', () => {
  function stubWith(over: {
    assignees?: string[];
    prs?: { number: number; title: string; state: string }[];
    reportCalls?: { n: number };
  }) {
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const body = String(init?.body ?? '');
      if (String(url).includes('chat/completions') || body.includes('chat/completions')) {
        const payload = JSON.parse(body) as { messages?: { role: string; content: string }[] };
        const user = payload.messages?.find((m) => m.role === 'user')?.content ?? '';
        if (user.includes('写分诊报告')) {
          if (over.reportCalls) over.reportCalls.n++;
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      summary: '摘要',
                      rootCause: '根因',
                      locations: [],
                      severity: 'high',
                      severityReason: '理由',
                      nextSteps: ['去修 xxx'],
                    }),
                  },
                },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: JSON.stringify(TRIAGE_JSON) } }] }),
          { status: 200 }
        );
      }
      if (body.includes('search')) {
        return new Response(JSON.stringify({ data: { search: { nodes: [] } } }), { status: 200 });
      }
      const base = bundleResponse();
      base.data.repository.issue.state = 'OPEN';
      base.data.repository.issue.assignees = {
        nodes: (over.assignees ?? []).map((login) => ({ login })),
      };
      base.data.repository.issue.timelineItems = {
        nodes: (over.prs ?? []).map((pr) => ({
          source: { number: pr.number, title: pr.title, state: pr.state, author: { login: 'bob' } },
        })),
      };
      return new Response(JSON.stringify(base), { status: 200 });
    }) as typeof fetch;
  }

  it('已有 open PR 时不派活', async () => {
    stubWith({ prs: [{ number: 99, title: 'fix: 修复该问题', state: 'OPEN' }] });
    const card = await triageIssue(KEY, { token: 't', model: MODEL });

    expect(card.inProgress).toBe(true);
    expect(card.inProgressReason).toContain('#99');
    expect(card.actions).toEqual([]);
    expect(card.verdict?.oneLiner).toContain('进行中');
  });

  it('已指派时不派活', async () => {
    stubWith({ assignees: ['alice'] });
    const card = await triageIssue(KEY, { token: 't', model: MODEL });

    expect(card.inProgress).toBe(true);
    expect(card.inProgressReason).toContain('@alice');
    expect(card.actions).toEqual([]);
  });

  it('PR 已关闭不算进行中（历史记录）', async () => {
    stubWith({ prs: [{ number: 98, title: 'fix: 曾尝试', state: 'CLOSED' }] });
    const card = await triageIssue(KEY, { token: 't', model: MODEL });

    expect(card.inProgress).toBe(false);
    expect(card.verdict?.oneLiner).not.toContain('进行中');
  });

  it('进行中仍保留报告（让用户知道进展，只是不用动手）', async () => {
    const reportCalls = { n: 0 };
    stubWith({ assignees: ['alice'], reportCalls });
    const card = await triageIssue(KEY, { token: 't', model: MODEL });

    expect(card.inProgress).toBe(true);
    // 与「已关闭」不同：进行中的 issue 仍值得知道在改什么
    expect(card.report).not.toBeNull();
    expect(reportCalls.n).toBeGreaterThan(0);
  });

  it('无指派、无 open PR 时正常派活（对照组）', async () => {
    stubWith({});
    const card = await triageIssue(KEY, { token: 't', model: MODEL });

    expect(card.inProgress).toBe(false);
    expect(card.actions.length).toBeGreaterThan(0);
  });
});
