// 服务商预设（ADR-058）：选中即填好端点与模型，用户只需补 API Key。
import { describe, expect, it } from 'vitest';

import {
  PROVIDER_PRESETS,
  getProviderPreset,
  isLocalProvider,
} from '../../src/shared/providers';
import { ModelConfigSchema, ModelProviderSchema } from '../../src/shared/types';

describe('服务商预设目录', () => {
  it('每个预设的 provider 都能通过契约校验', () => {
    for (const p of PROVIDER_PRESETS) {
      expect(ModelProviderSchema.safeParse(p.id).success).toBe(true);
    }
  });

  it('预设 id 不重复', () => {
    const ids = PROVIDER_PRESETS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('云端预设都带端点、默认模型和 Key 申请入口', () => {
    for (const p of PROVIDER_PRESETS.filter((x) => x.kind === 'cloud')) {
      expect(p.baseUrl).toMatch(/^https:\/\//);
      expect(p.defaultModel).not.toBe('');
      expect(p.requiresApiKey).toBe(true);
      expect(p.consoleUrl).toBeTruthy();
    }
  });

  it('自定义预设不预填端点与模型，交给用户填写', () => {
    const custom = getProviderPreset('openai-compatible');
    expect(custom.kind).toBe('custom');
    expect(custom.baseUrl).toBe('');
    expect(custom.defaultModel).toBe('');
  });

  it('默认模型包含在候选列表里（下拉不会显示空值）', () => {
    for (const p of PROVIDER_PRESETS.filter((x) => x.models.length > 0)) {
      expect(p.models).toContain(p.defaultModel);
    }
  });

  it('每个预设拼出的 ModelConfig 都能通过 schema', () => {
    for (const p of PROVIDER_PRESETS.filter((x) => x.baseUrl)) {
      const config = {
        provider: p.id,
        baseUrl: p.baseUrl,
        model: p.defaultModel,
        ...(p.requiresApiKey ? { apiKey: 'k' } : {}),
        temperature: 0.2,
        maxTokens: 2000,
      };
      expect(ModelConfigSchema.safeParse(config).success, p.id).toBe(true);
    }
  });

  it('只有 Ollama 被认定为本地模型', () => {
    expect(isLocalProvider('ollama')).toBe(true);
    expect(isLocalProvider('deepseek')).toBe(false);
    expect(isLocalProvider('openai')).toBe(false);
  });

  it('未知 id 回退到自定义预设而非抛错', () => {
    const preset = getProviderPreset('unknown-provider' as never);
    expect(preset.kind).toBe('custom');
  });
});

describe('预设模型名（ADR-058 回归）', () => {
  // 曾经的默认值 deepseek-chat / moonshot-v1-8k / glm-4-flash / qwen-plus / gpt-4o-mini
  // 全部已下线或弃用，用户照默认值配置只会得到 model_not_found。
  // 这条断言锁住「不要再把过期模型名填回来」。
  const RETIRED = [
    'deepseek-chat',
    'deepseek-reasoner',
    'moonshot-v1-8k',
    'moonshot-v1-32k',
    'glm-4-flash',
    'qwen-plus',
    'qwen-turbo',
    'qwen-max',
    'gpt-4o-mini',
    'gpt-4o',
    'gpt-4.1-mini',
    'gpt-4.1',
  ];

  it('不再使用任何已下线 / 已弃用的模型名', () => {
    for (const p of PROVIDER_PRESETS) {
      for (const m of p.models) {
        expect(RETIRED, `${p.id} 仍含过期模型名 ${m}`).not.toContain(m);
      }
    }
  });

  it('DeepSeek 用 deepseek-flash 而非已弃用的 deepseek-chat', () => {
    const p = getProviderPreset('deepseek');
    expect(p.defaultModel).toBe('deepseek-flash');
    expect(p.baseUrl).toBe('https://api.deepseek.com');
  });

  it('推理模型服务商声明不发 temperature、改用 max_completion_tokens', () => {
    const p = getProviderPreset('openai');
    expect(p.supportsTemperature).toBe(false);
    expect(p.tokenParam).toBe('max_completion_tokens');
    // 思考 token 计入预算，默认上限必须比普通对话大
    expect(p.maxTokens).toBeGreaterThan(2000);
  });

  it('普通对话服务商不声明这两项，走默认的 temperature + max_tokens', () => {
    for (const id of ['deepseek', 'moonshot', 'zhipu', 'qwen', 'ollama'] as const) {
      const p = getProviderPreset(id);
      expect(p.supportsTemperature, id).not.toBe(false);
      expect(p.tokenParam, id).toBeUndefined();
    }
  });
});
