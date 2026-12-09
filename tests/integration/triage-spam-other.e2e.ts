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

describe('动作置信度不得超过类型置信度', () => {
  it('类型置信度低时，label 动作置信度同步被压低', async () => {
    // 真实 issue #2 暴露：模型判 bug 但置信度仅 0.4，
    // 而 toSuggestedActions 固定给 label 0.8，导致低置信判断仍可进批量执行队列。
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const body = String(init?.body ?? '');
      if (String(url).includes('chat/completions') || body.includes('chat/completions')) {
        return new Response(
          JSON.stringify(
            modelResponse({
              type: 'bug',
              typeConfidence: 0.4,
              typeRationale: '像是报错但不确定',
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
      if (body.includes('search')) {
        return new Response(JSON.stringify({ data: { search: { nodes: [] } } }), { status: 200 });
      }
      return new Response(
        JSON.stringify(
          bundleResponse({ title: '草稿插入时报错', body: '复现步骤：1. 打开 2. 点击。预期：成功。实际：报错。' })
        ),
        { status: 200 }
      );
    }) as typeof fetch;

    const card = await triageIssue(KEY, { token: 't', model: MODEL });
    expect(card.type.value).toBe('bug');
    expect(card.type.confidence).toBeLessThanOrEqual(0.5);

    for (const action of card.actions) {
      expect(action.confidence).toBeLessThanOrEqual(card.type.confidence);
    }
    // 关键：低置信动作不得进入批量执行队列
    expect(card.actions.filter((a) => a.confidence >= 0.8)).toHaveLength(0);
  });
});

describe('垃圾 issue 由模型判定（ADR-026）', () => {
  it('推广 issue 仍调用模型，模型判 isSpam 后不给重复/负责人/动作', async () => {
    let modelCalls = 0;
    let modelUserPrompt = '';
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const body = String(init?.body ?? '');
      if (String(url).includes('chat/completions') || body.includes('chat/completions')) {
        modelCalls++;
        // 记录传给模型的 user 内容，用于断言「规则信号确实喂进去了」
        try {
          const payload = JSON.parse(body) as { messages?: { role: string; content: string }[] };
          modelUserPrompt = payload.messages?.find((m) => m.role === 'user')?.content ?? '';
        } catch {
          /* 忽略 */
        }
        return new Response(
          JSON.stringify(
            modelResponse({
              type: 'other',
              typeConfidence: 0.9,
              typeRationale: '内容为推广，未描述任何技术问题',
              isSpam: true,
              spamReason: '推广话术 + 外链',
              qualityAdjustment: 0,
              qualityReason: '',
              semanticGaps: [],
              isLikelyAiGenerated: false,
              duplicates: [],
              owners: [],
              labels: [],
            })
          ),
          { status: 200 }
        );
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

    // 关键变化：不再短路，模型必须被调用
    expect(modelCalls).toBeGreaterThan(0);
    // 规则层信号必须真的喂给模型，否则模型又得从零猜
    expect(modelUserPrompt).toContain('规则层分析');
    expect(modelUserPrompt).toContain('垃圾信号');

    expect(card.isSpam).toBe(true);
    expect(card.spamReason).toContain('推广');
    expect(card.actions).toEqual([]);
    expect(card.owners).toEqual([]);
    expect(card.duplicates).toEqual([]);
    expect(card.promptVersion).toBe(PROMPT_VERSION);
    // 证据里保留推广特征，供用户核对
    expect(card.evidence.some((e) => e.label.includes('推广特征'))).toBe(true);
  });

  it('规则漏判的推广贴，模型仍能兜住（#90 场景）', async () => {
    // 规则层只有 1 个推广词 + 2 个外链，未达双条件阈值 → isSpam=false。
    // 旧实现会把它送进正常流程判成 question；现在由模型读正文纠正。
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const body = String(init?.body ?? '');
      if (String(url).includes('chat/completions') || body.includes('chat/completions')) {
        return new Response(
          JSON.stringify(
            modelResponse({
              type: 'other',
              typeConfidence: 0.85,
              typeRationale: '标题与正文均为榜单推荐，没有描述项目本身的问题',
              isSpam: true,
              spamReason: '榜单推荐 + 外部链接',
              qualityAdjustment: 0,
              qualityReason: '',
              semanticGaps: [],
              isLikelyAiGenerated: false,
              duplicates: [],
              owners: [],
              labels: [],
            })
          ),
          { status: 200 }
        );
      }
      if (body.includes('search')) {
        return new Response(JSON.stringify({ data: { search: { nodes: [] } } }), { status: 200 });
      }
      return new Response(
        JSON.stringify(
          bundleResponse({
            title: 'Featured in BuildRun Open-Source AI Guide: Agent Autoloop',
            body: `Hi @owner! Awesome engineering on this repo. See https://buildrun.dev/guide and https://buildrun.dev/badge.svg`,
          })
        ),
        { status: 200 }
      );
    }) as typeof fetch;

    const card = await triageIssue(KEY, { token: 't', model: MODEL });
    expect(card.isSpam).toBe(true);
    expect(card.actions).toEqual([]);
  });
});
