// other 类型不生成动作（T3.3）与垃圾 issue 短路的集成验证。
//
// 用 mock fetch 精确控制 GraphQL 与模型返回，不依赖真实网络。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { triageIssue } from '../../src/background/triage';
import { __clearMemoryStorage } from '../../src/background/storage';
import { PROMPT_VERSION } from '../../src/shared/constants';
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

/** 构造一个最小可用的 IssueBundle GraphQL 响应（字段名与 parsers.ts 对齐） */
function bundleResponse(over: { title?: string; body?: string } = {}) {
  return {
    data: {
      repository: {
        issue: {
          id: 'I_1',
          number: 1,
          title: over.title ?? '标题',
          body: over.body ?? '正文'.repeat(60),
          state: 'OPEN',
          author: { login: 'alice' },
          labels: { nodes: [] },
          assignees: { nodes: [] },
          milestone: null,
          comments: { nodes: [] },
          timelineItems: { nodes: [] },
        },
        labels: { nodes: [{ id: 'L1', name: 'bug' }, { id: 'L2', name: 'enhancement' }] },
        milestones: { nodes: [] },
        codeowners: null,
        rootCodeowners: null,
        docsCodeowners: null,
        templates: { entries: [] },
      },
    },
  };
}

function modelResponse(json: unknown) {
  return {
    choices: [{ message: { content: JSON.stringify(json) } }],
  };
}

beforeEach(() => {
  __clearMemoryStorage();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('other 类型不给动作（T3.3）', () => {
  it('模型判 other 时，即使仓库有 bug 标签也不建议任何动作', async () => {
    let call = 0;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      call++;
      const body = String(init?.body ?? '');
      // 模型调用（含 chat/completions）
      if (body.includes('chat/completions') || String(_url).includes('chat/completions')) {
        return new Response(
          JSON.stringify(
            modelResponse({
              type: 'other',
              typeConfidence: 0.8,
              typeRationale: '无法归类',
              qualityAdjustment: 0,
              qualityReason: '',
              semanticGaps: [],
              isLikelyAiGenerated: false,
              duplicates: [],
              owners: [],
              labels: ['bug'],
            })
          ),
          { status: 200 }
        );
      }
      // GraphQL 搜索（重复检测）
      if (body.includes('search')) {
        return new Response(JSON.stringify({ data: { search: { nodes: [] } } }), { status: 200 });
      }
      // GraphQL issue bundle
      return new Response(JSON.stringify(bundleResponse()), { status: 200 });
    }) as typeof fetch;

    const card = await triageIssue(KEY, { token: 't', model: MODEL });
    expect(card.type.value).toBe('other');
    expect(card.actions).toEqual([]);
    expect(card.owners).toEqual([]);
    expect(call).toBeGreaterThan(0);
  });
});

describe('垃圾 issue 短路（T3.1）', () => {
  it('推广 issue 不调用模型，直接归 other 且无动作', async () => {
    let modelCalls = 0;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const body = String(init?.body ?? '');
      if (String(url).includes('chat/completions') || body.includes('chat/completions')) {
        modelCalls++;
        return new Response(JSON.stringify(modelResponse({})), { status: 200 });
      }
      if (body.includes('search')) {
        return new Response(JSON.stringify({ data: { search: { nodes: [] } } }), { status: 200 });
      }
      return new Response(
        JSON.stringify(
          bundleResponse({
            title: "Your repo hit #1 on Upcurrent's rising AI list (badge if you want it)",
            body: `fastest-rising AI project https://upcurrent.dev https://upcurrent.dev/x https://upcurrent.dev/badge.svg Congrats!`,
          })
        ),
        { status: 200 }
      );
    }) as typeof fetch;

    const card = await triageIssue(KEY, { token: 't', model: MODEL });
    expect(card.type.value).toBe('other');
    expect(card.actions).toEqual([]);
    expect(card.owners).toEqual([]);
    expect(card.duplicates).toEqual([]);
    // 关键：完全跳过模型调用
    expect(modelCalls).toBe(0);
    expect(card.promptVersion).toBe(PROMPT_VERSION);
    // 证据里说明为什么这么判
    expect(card.evidence.some((e) => e.label.includes('疑似推广'))).toBe(true);
  });
});
