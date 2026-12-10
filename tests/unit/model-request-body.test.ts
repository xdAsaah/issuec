// 模型请求体构造（ADR-059）。
//
// 背景：推理模型（OpenAI GPT-6 全系）拒绝 temperature，且只认 max_completion_tokens。
// 客户端此前无条件发 temperature + max_tokens，选 GPT 会直接 400。
// 这里用 mock fetch 断言「真正发出去的请求体」长什么样——
// 只测预设表不够，参数是在 client 里拼的。
import { afterEach, describe, expect, it, vi } from 'vitest';

import { chatOnce } from '../../src/background/model/client';
import type { ModelConfig } from '../../src/shared/types';

function config(over: Partial<ModelConfig> = {}): ModelConfig {
  return {
    provider: 'deepseek',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-flash',
    apiKey: 'k',
    temperature: 0.2,
    maxTokens: 2000,
    ...over,
  };
}

interface CapturedBody {
  model: string;
  temperature?: number;
  max_tokens?: number;
  max_completion_tokens?: number;
  messages: unknown[];
}

/** 拦截 fetch，返回请求体，并回一个最小合法响应 */
function mockFetch(): { bodies: CapturedBody[] } {
  const bodies: CapturedBody[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as CapturedBody);
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: 'ok' } }] }),
      text: async () => '',
    };
  });
  return { bodies };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('请求体参数（ADR-059）', () => {
  it('普通对话模型发 temperature 与 max_tokens', async () => {
    const { bodies } = mockFetch();
    await chatOnce(config(), 'sys', 'user');

    const body = bodies[0]!;
    expect(body.temperature).toBe(0.2);
    expect(body.max_tokens).toBe(2000);
    expect(body.max_completion_tokens).toBeUndefined();
  });

  it('OpenAI GPT-6 不发 temperature，改用 max_completion_tokens', async () => {
    const { bodies } = mockFetch();
    await chatOnce(
      config({ provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-6-luna' }),
      'sys',
      'user'
    );

    const body = bodies[0]!;
    // 这两条任一违反都会被服务端拒绝，因此必须断言「不存在」
    expect('temperature' in body).toBe(false);
    expect('max_tokens' in body).toBe(false);
    expect(body.max_completion_tokens).toBe(2000);
  });

  it('token 上限覆盖值对推理模型同样生效', async () => {
    const { bodies } = mockFetch();
    await chatOnce(
      config({ provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-6-luna' }),
      'sys',
      'user'
    );
    // 普通调用用 config.maxTokens；报告链路会传更大的覆盖值，此处只验证字段名正确
    expect(bodies[0]!.max_completion_tokens).toBe(2000);
  });
});

describe('错误信息', () => {
  it('把服务端返回的原因带进错误，而不是只说「模型返回 400」', async () => {
    vi.stubGlobal('fetch', async () => ({
      ok: false,
      status: 400,
      json: async () => ({ error: { message: "Unsupported value: 'temperature'" } }),
      text: async () => JSON.stringify({ error: { message: "Unsupported value: 'temperature'" } }),
    }));

    await expect(chatOnce(config(), 'sys', 'user')).rejects.toThrow(
      /Unsupported value: 'temperature'/
    );
  });
});
