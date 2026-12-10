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
