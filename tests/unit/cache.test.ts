import { beforeEach, describe, expect, it } from 'vitest';

import { getCachedCard, setCachedCard } from '../../src/background/cache';
import { __clearMemoryStorage } from '../../src/background/storage';
import { CACHE, PROMPT_VERSION } from '../../src/shared/constants';
import type { IssueKey, ModelConfig, TriageCard } from '../../src/shared/types';

const KEY: IssueKey = { owner: 'o', repo: 'r', number: 1 };
const MODEL: ModelConfig = {
  provider: 'ollama',
  baseUrl: 'http://localhost:11434/v1',
  model: 'qwen2.5:7b',
  temperature: 0.2,
  maxTokens: 2000,
};

function card(over: Partial<TriageCard> = {}): TriageCard {
  return {
    key: KEY,
    issueTitle: 't',
    type: { value: 'bug', confidence: 0.9 },
    quality: { score: 90, gaps: [], deductions: [] },
    duplicates: [],
    owners: [],
    actions: [],
    evidence: [],
    isSpam: false,
    spamReason: '',
    model: { provider: 'ollama', name: 'qwen2.5:7b' },
    generatedAt: 1,
    promptVersion: PROMPT_VERSION,
    ...over,
  };
}

beforeEach(() => {
  __clearMemoryStorage();
});

describe('缓存命中与失效', () => {
  it('写入后可命中', async () => {
    await setCachedCard(KEY, MODEL, card());
    expect(await getCachedCard(KEY, MODEL)).not.toBeNull();
  });

  it('未写入时未命中', async () => {
    expect(await getCachedCard(KEY, MODEL)).toBeNull();
  });

  it('超过 TTL 后失效', async () => {
    const now = Date.now();
    await setCachedCard(KEY, MODEL, card(), now);
    expect(await getCachedCard(KEY, MODEL, now + CACHE.TTL_MS + 1)).toBeNull();
  });

  /**
   * ADR-037：已关闭 issue 的结论不会再变，不该按 24h 过期。
   * 实测每次打开要重跑模型 4–20s，纯属浪费。
   */
  it('已关闭的 issue 缓存不过期', async () => {
    const now = Date.now();
    await setCachedCard(KEY, MODEL, card({ issueState: 'closed' }), now);
    // 远超 TTL 仍应命中
    expect(await getCachedCard(KEY, MODEL, now + CACHE.TTL_MS * 100)).not.toBeNull();
  });

  it('已关闭的缓存仍受换模型约束', async () => {
    await setCachedCard(KEY, MODEL, card({ issueState: 'closed' }));
    const other: ModelConfig = { ...MODEL, model: 'llama3:8b' };
    expect(await getCachedCard(KEY, other)).toBeNull();
  });

  it('开放的 issue 仍按 TTL 过期（对照）', async () => {
    const now = Date.now();
    await setCachedCard(KEY, MODEL, card({ issueState: 'open' }), now);
    expect(await getCachedCard(KEY, MODEL, now + CACHE.TTL_MS + 1)).toBeNull();
  });

  it('换模型后失效（旧结论不可复用）', async () => {
    await setCachedCard(KEY, MODEL, card());
    const other: ModelConfig = { ...MODEL, model: 'llama3:8b' };
    expect(await getCachedCard(KEY, other)).toBeNull();
  });

  it('换 provider 后失效', async () => {
    await setCachedCard(KEY, MODEL, card());
    const other: ModelConfig = {
      ...MODEL,
      provider: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'k',
    };
    expect(await getCachedCard(KEY, other)).toBeNull();
  });

  it('提示词版本变化后失效', async () => {
    // 直接写入一个旧版本记录，模拟升级后的场景
    const { writeStored } = await import('../../src/background/storage');
    const { STORAGE_KEYS } = await import('../../src/shared/constants');
    await writeStored(STORAGE_KEYS.cacheKey('o', 'r', 1), {
      card: card(),
      cachedAt: Date.now(),
      promptVersion: 'v0-old',
      modelKey: 'ollama:qwen2.5:7b',
    });
    expect(await getCachedCard(KEY, MODEL)).toBeNull();
  });

  it('不同 issue 互不干扰', async () => {
    await setCachedCard(KEY, MODEL, card());
    const other: IssueKey = { owner: 'o', repo: 'r', number: 2 };
    expect(await getCachedCard(other, MODEL)).toBeNull();
  });

  // ADR-057：模型判定失败被静默降级时，卡片 verdict 为 null。
  // 这种卡片若被当成有效缓存命中，用户会永远看不到严重度，
  // 且「继续分析」也命中同一份坏缓存——实测 10 条全部如此。
  it('完整卡片但没有 verdict 时不算有效命中', async () => {
    await setCachedCard(
      KEY,
      MODEL,
      card({ detailLevel: 'full', verdict: null, isSpam: false })
    );
    expect(await getCachedCard(KEY, MODEL)).toBeNull();
  });

  it('垃圾卡片没有 verdict 仍算有效命中（垃圾本就不评严重度）', async () => {
    await setCachedCard(
      KEY,
      MODEL,
      card({ detailLevel: 'full', verdict: null, isSpam: true })
    );
    expect(await getCachedCard(KEY, MODEL)).not.toBeNull();
  });

  it('有 verdict 的完整卡片正常命中', async () => {
    await setCachedCard(
      KEY,
      MODEL,
      card({
        detailLevel: 'full',
        verdict: { severity: 'high', severityReason: '核心功能不可用', oneLiner: 'x' },
      })
    );
    expect(await getCachedCard(KEY, MODEL)).not.toBeNull();
  });
});

describe('缓存容量淘汰', () => {
  it('超过上限后淘汰最久未访问的条目', async () => {
    const now = Date.now();
    // 写入 MAX_ENTRIES + 1 条，第一条最早
    for (let i = 0; i < CACHE.MAX_ENTRIES + 1; i++) {
      const k: IssueKey = { owner: 'o', repo: 'r', number: i + 1 };
      await setCachedCard(k, MODEL, card({ key: k }), now + i);
    }

    // 第 1 条最久未访问，应被淘汰
    const first: IssueKey = { owner: 'o', repo: 'r', number: 1 };
    expect(await getCachedCard(first, MODEL, now + CACHE.MAX_ENTRIES + 10)).toBeNull();

    // 最后一条应仍在
    const last: IssueKey = { owner: 'o', repo: 'r', number: CACHE.MAX_ENTRIES + 1 };
    expect(await getCachedCard(last, MODEL, now + CACHE.MAX_ENTRIES + 10)).not.toBeNull();
  });
});
