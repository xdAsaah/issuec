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
});
