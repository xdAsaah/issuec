// 草稿生成链路的集成验证（ADR-020）。
//
// 用 mock fetch 精确控制模型返回，覆盖真实环境难以稳定复现的分支：
// 模型返回带引导语的脏文本、返回空、返回 500。
//
// 为什么不用真实 Ollama：本机 4GB 显存跑 7B 模型会 OOM（实测），
// 且模型输出不确定，无法断言具体文案。
import { afterEach, describe, expect, it } from 'vitest';

import { generateDraft } from '../../src/background/draft';
import { ModelError } from '../../src/background/model/client';
import type { ModelConfig, RepoStyle, TriageCard } from '../../src/shared/types';

const MODEL: ModelConfig = {
  provider: 'ollama',
  baseUrl: 'http://localhost:11434/v1',
  model: 'qwen2.5:7b',
  temperature: 0.2,
  maxTokens: 2000,
};

const originalFetch = globalThis.fetch;

const CARD: TriageCard = {
  key: { owner: 'o', repo: 'r', number: 1 },
  issueTitle: '登录页白屏',
  type: { value: 'bug', confidence: 0.9 },
  quality: {
    score: 60,
    gaps: [{ field: '复现步骤', description: '未提及', severity: 'blocking' }],
    deductions: [],
  },
  duplicates: [],
  owners: [],
  actions: [],
  evidence: [],
  isSpam: false,
  spamReason: '',
  model: { provider: 'ollama', name: 'qwen2.5:7b' },
  generatedAt: 1,
  promptVersion: 'v1',
};

const STYLE: RepoStyle = {
  repo: 'o/r',
  language: 'zh',
  greeting: 'generic',
  tone: 'neutral',
  structure: { usesList: false, usesEmoji: false, usesCodeBlock: false },
  closing: null,
  phrases: [],
  examples: ['收到，我们看下'],
  sampleSize: 6,
  confidence: 'high',
  generatedAt: 1,
};

function mockModel(content: string | null, status = 200): void {
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({ choices: [{ message: { content } }] }),
      { status }
    )) as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('generateDraft 端到端（mock 模型）', () => {
  it('正常返回时清理引导语并带上语气置信度', async () => {
    mockModel('以下是回复：感谢反馈，能否补充一下复现步骤和浏览器版本？');
    const draft = await generateDraft(MODEL, { card: CARD, style: STYLE, issueBody: '登录后白屏' });

    expect(draft.body).toBe('感谢反馈，能否补充一下复现步骤和浏览器版本？');
    expect(draft.body.startsWith('以下是')).toBe(false);
    expect(draft.styleConfidence).toBe('high');
    expect(draft.generatedAt).toBeGreaterThan(0);
  });

  it('剥离 markdown 代码块包裹', async () => {
    mockModel('```markdown\n感谢反馈，我们已在 v1.2.3 修复。\n```');
    const draft = await generateDraft(MODEL, { card: CARD, style: STYLE, issueBody: 'body' });
    expect(draft.body).toBe('感谢反馈，我们已在 v1.2.3 修复。');
  });

  it('模型返回空内容时抛错，而不是返回空草稿', async () => {
    mockModel('   ');
    await expect(
      generateDraft(MODEL, { card: CARD, style: STYLE, issueBody: 'body' })
    ).rejects.toThrow('模型未返回有效内容');
  });

  it('无语气画像时 styleConfidence 为 none', async () => {
    mockModel('感谢反馈。');
    const draft = await generateDraft(MODEL, { card: CARD, style: null, issueBody: 'body' });
    expect(draft.styleConfidence).toBe('none');
  });

  it('模型 500 时抛出 ModelError，不静默降级为占位文本', async () => {
    mockModel(null, 500);
    await expect(
      generateDraft(MODEL, { card: CARD, style: STYLE, issueBody: 'body' })
    ).rejects.toBeInstanceOf(ModelError);
  });
});
