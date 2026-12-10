// @vitest-environment jsdom
// 设置页模型配置的真实渲染路径（ADR-058 回归）。
//
// 用户诉求是「选服务商后默认配置都弄好，只需要填 API Key」。
// 因此这里必须走真实渲染 + 真实选择事件，而不是直接读预设表——
// ADR-056 的教训就是「数据层对了，用户路径是死的」。
import { act } from 'react-dom/test-utils';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Settings } from '../../src/shared/types';

const EMPTY_SETTINGS: Settings = { model: null, readOnly: true, signalMode: 'cached-only' };

async function flush(times = 8): Promise<void> {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

function selectValue(select: HTMLSelectElement, value: string): void {
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('设置页模型配置（ADR-058）', () => {
  beforeEach(() => {
    vi.resetModules();
    document.body.innerHTML = '<div id="root"></div>';
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;
    (globalThis as unknown as { chrome: unknown }).chrome = {
      permissions: { request: async () => true },
    };
  });

  it('选择 DeepSeek 后端点与模型名自动填好，只剩 API Key 需要输入', async () => {
    const { default: SettingsView } = await import('../../src/sidepanel/Settings');
    const onSave = vi.fn(async () => {});
    const container = document.getElementById('root')!;
    const root = createRoot(container);

    await act(async () => {
      root.render(
        createElement(SettingsView, {
          settings: EMPTY_SETTINGS,
          auth: { connected: true, login: 'u', method: 'pat', scopes: [] },
          onSave,
          onLogin: async () => {},
        })
      );
    });
    await flush();

    const providerSelect = container.querySelector<HTMLSelectElement>('#provider')!;
    expect(providerSelect, '找不到服务商下拉').toBeTruthy();

    // 默认就是 DeepSeek，端点已预填
    const baseUrlInput = container.querySelector<HTMLInputElement>('#baseUrl')!;
    expect(baseUrlInput.value).toBe('https://api.deepseek.com');
    const modelSelect = container.querySelector<HTMLSelectElement>('#modelName')!;
    expect(modelSelect.value).toBe('deepseek-flash');

    // 切到 OpenAI，端点与模型跟着换
    await act(async () => {
      selectValue(providerSelect, 'openai');
    });
    await flush();
    expect(container.querySelector<HTMLInputElement>('#baseUrl')!.value).toBe(
      'https://api.openai.com/v1'
    );
    expect(container.querySelector<HTMLSelectElement>('#modelName')!.value).toBe('gpt-6-luna');

    // 没填 Key 时保存按钮禁用
    const saveBtn = [...container.querySelectorAll('button')].find(
      (b) => (b.textContent ?? '').trim() === '保存'
    )!;
    expect(saveBtn.disabled).toBe(true);

    // 填入 Key 后即可保存，且保存内容带正确端点与模型
    const keyInput = container.querySelector<HTMLInputElement>('#apiKey')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value'
      )!.set!;
      setter.call(keyInput, 'sk-test');
      keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();
    expect(saveBtn.disabled).toBe(false);

    await act(async () => {
      saveBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    expect(onSave).toHaveBeenCalledTimes(1);
    const saved = onSave.mock.calls[0]![0] as Settings;
    expect(saved.model).toMatchObject({
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-6-luna',
      apiKey: 'sk-test',
      // 推理模型的思考 token 计入预算，上限必须放大（ADR-059）
      maxTokens: 8000,
    });

    await act(async () => root.unmount());
  });

  it('切到 Ollama 时不要求 API Key，也不显示 Key 输入框', async () => {
    const { default: SettingsView } = await import('../../src/sidepanel/Settings');
    const container = document.getElementById('root')!;
    const root = createRoot(container);

    await act(async () => {
      root.render(
        createElement(SettingsView, {
          settings: EMPTY_SETTINGS,
          auth: { connected: true, login: 'u', method: 'pat', scopes: [] },
          onSave: async () => {},
          onLogin: async () => {},
        })
      );
    });
    await flush();

    await act(async () => {
      selectValue(container.querySelector<HTMLSelectElement>('#provider')!, 'ollama');
    });
    await flush();

    expect(container.querySelector('#apiKey')).toBeNull();
    expect(container.querySelector<HTMLInputElement>('#baseUrl')!.value).toBe(
      'http://localhost:11434/v1'
    );
    const saveBtn = [...container.querySelectorAll('button')].find(
      (b) => (b.textContent ?? '').trim() === '保存'
    )!;
    expect(saveBtn.disabled).toBe(false);

    await act(async () => root.unmount());
  });
});
