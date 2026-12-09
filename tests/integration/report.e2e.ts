// 报告链路集成验证（ADR-027）。
//
// 覆盖三类分支：
// 1. 报告正常生成，位置通过校验并取回代码
// 2. 报告生成失败（schema 不合规）→ 降级为 null，卡片其余部分仍可用
// 3. 垃圾内容不生成报告
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { triageIssue } from '../../src/background/triage';
import { __clearMemoryStorage } from '../../src/background/storage';
import type { IssueKey, ModelConfig } from '../../src/shared/types';

const KEY: IssueKey = { owner: 'o', repo: 'r', number: 348 };
const MODEL: ModelConfig = {
  provider: 'ollama',
  baseUrl: 'http://localhost:11434/v1',
  model: 'qwen2.5:7b',
  temperature: 0.2,
  maxTokens: 2000,
};

const originalFetch = globalThis.fetch;

const BODY = `### What happens

When an Agent CLI fails, the worker keeps the last 300 UTF-16 units: \`worker/agents.ts:92\`'s \`tail()\`.
It cuts from the end by UTF-16 unit, so the window can start in the middle of a character.

Measured on \`main\`: \`isWellFormed() === false\`.`;

function bundleResponse() {
  return {
    data: {
      repository: {
        issue: {
          id: 'I_1',
          number: 348,
          title: 'The reason a run failed keeps half a character',
          body: BODY,
          state: 'OPEN',
          author: { login: 'alice' },
          labels: { nodes: [] },
          assignees: { nodes: [] },
          milestone: null,
          comments: { nodes: [] },
          timelineItems: { nodes: [] },
        },
        labels: { nodes: [{ id: 'L1', name: 'bug' }] },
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
  typeRationale: '失败日志截断导致字符不完整',
  isSpam: false,
  spamReason: '',
  qualityAdjustment: 0,
  qualityReason: '',
  semanticGaps: [],
  isLikelyAiGenerated: false,
  duplicates: [],
  owners: [],
  labels: ['bug'],
};

const REPORT_JSON = {
  summary: '修复失败原因截断导致的半个字符问题',
  rootCause: 'tail() 按 UTF-16 单位截断，窗口落在代理对中间',
  locations: ['worker/agents.ts:92'],
  severity: 'high',
  severityReason: '影响失败原因可读性',
  nextSteps: ['抽一个 safeTail() 统一处理代理对', '用 isWellFormed() 做回归断言'],
};

/** 构造一个能区分 triage / report / contents / search 的 fetch mock */
function makeFetch(opts: {
  report?: unknown | 'invalid';
  onModelCall?: (userContent: string) => void;
}) {
  return (async (url: string, init?: RequestInit) => {
    const body = String(init?.body ?? '');
    const u = String(url);

    // contents API：取文件内容
    if (u.includes('/contents/')) {
      const lines = Array.from({ length: 100 }, (_, i) =>
        i === 91 ? '  const tail = s.slice(-300);' : `// line ${i + 1}`
      );
      return new Response(lines.join('\n'), { status: 200 });
    }

    if (u.includes('chat/completions') || body.includes('chat/completions')) {
      let userContent = '';
      try {
        const payload = JSON.parse(body) as { messages?: { role: string; content: string }[] };
        userContent = payload.messages?.find((m) => m.role === 'user')?.content ?? '';
      } catch {
        /* 忽略 */
      }
      opts.onModelCall?.(userContent);

      // 报告提示词的特征：要求写分诊报告
      const isReport = userContent.includes('请为下面这条 issue 写分诊报告');
      if (isReport) {
        const content =
          opts.report === 'invalid'
            ? '这不是 JSON'
            : JSON.stringify(opts.report ?? REPORT_JSON);
        return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(TRIAGE_JSON) } }] }), {
        status: 200,
      });
    }

    if (body.includes('search')) {
      return new Response(JSON.stringify({ data: { search: { nodes: [] } } }), { status: 200 });
    }
    return new Response(JSON.stringify(bundleResponse()), { status: 200 });
  }) as typeof fetch;
}

beforeEach(() => {
  __clearMemoryStorage();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('报告生成（ADR-027）', () => {
  it('正常生成，位置通过校验并取回真实代码', async () => {
    globalThis.fetch = makeFetch({});

    const card = await triageIssue(KEY, { token: 't', model: MODEL });

    expect(card.report).not.toBeNull();
    const report = card.report!;
    expect(report.summary).toContain('截断');
    expect(report.severity).toBe('high');
    expect(report.nextSteps).toHaveLength(2);

    // 位置校验：通过闸①且取回代码
    expect(report.locations).toHaveLength(1);
    expect(report.locations[0]?.path).toBe('worker/agents.ts');
    expect(report.locations[0]?.line).toBe(92);
    expect(report.locations[0]?.inIssueText).toBe(true);
    expect(report.locations[0]?.code).toBe('const tail = s.slice(-300);');
  });

  it('模型编造的位置被丢弃', async () => {
    globalThis.fetch = makeFetch({
      report: {
        ...REPORT_JSON,
        locations: ['worker/agents.ts:92', 'kernel/decide.ts:379', 'fake/nothing.ts:1'],
      },
    });

    const card = await triageIssue(KEY, { token: 't', model: MODEL });
    // 只有原文里真实出现的那个保留
    expect(card.report?.locations).toHaveLength(1);
    expect(card.report?.locations[0]?.path).toBe('worker/agents.ts');
  });

  it('报告 schema 不合规时降级为 null，卡片其余部分不受影响', async () => {
    globalThis.fetch = makeFetch({ report: 'invalid' });

    const card = await triageIssue(KEY, { token: 't', model: MODEL });

    expect(card.report).toBeNull();
    // 其余字段仍正常
    expect(card.type.value).toBe('bug');
    expect(card.actions.length).toBeGreaterThan(0);
  });

  it('报告提示词包含本地提取的线索', async () => {
    const seen: string[] = [];
    globalThis.fetch = makeFetch({
      onModelCall: (u) => {
        if (u.includes('写分诊报告')) seen.push(u);
      },
    });

    await triageIssue(KEY, { token: 't', model: MODEL });

    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain('worker/agents.ts');
    expect(seen[0]).toContain('已判定类型');
  });

  it('垃圾内容不生成报告', async () => {
    let reportCalls = 0;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const body = String(init?.body ?? '');
      if (String(url).includes('chat/completions') || body.includes('chat/completions')) {
        let userContent = '';
        try {
          const payload = JSON.parse(body) as { messages?: { role: string; content: string }[] };
          userContent = payload.messages?.find((m) => m.role === 'user')?.content ?? '';
        } catch {
          /* 忽略 */
        }
        if (userContent.includes('写分诊报告')) {
          reportCalls++;
          return new Response(
            JSON.stringify({ choices: [{ message: { content: JSON.stringify(REPORT_JSON) } }] }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({ ...TRIAGE_JSON, isSpam: true, spamReason: '推广' }),
                },
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (body.includes('search')) {
        return new Response(JSON.stringify({ data: { search: { nodes: [] } } }), { status: 200 });
      }
      return new Response(JSON.stringify(bundleResponse()), { status: 200 });
    }) as typeof fetch;

    const card = await triageIssue(KEY, { token: 't', model: MODEL });
    expect(card.isSpam).toBe(true);
    expect(card.report).toBeNull();
    expect(reportCalls).toBe(0);
  });
});
