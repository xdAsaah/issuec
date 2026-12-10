// 模型服务商预设（ADR-058）。
//
// 目的：设置页不再要求用户手抄端点地址和模型名。
// 选中服务商后自动填好 baseUrl / 模型名，用户只需粘贴 API Key。
//
// 约束：所有云端服务商都必须兼容 OpenAI Chat Completions 协议（ADR-006），
// 否则统一客户端无法复用。新服务商接入前先用 curl 验证
// `POST {baseUrl}/chat/completions` 是否返回 choices[0].message.content。
import type { ModelProvider } from './types';

export interface ProviderPreset {
  id: ModelProvider;
  label: string;
  /** local：内容不出本机；cloud：发往服务商；custom：用户自填端点 */
  kind: 'local' | 'cloud' | 'custom';
  /** 选中后自动填入；custom 为空串，需用户填写 */
  baseUrl: string;
  /** 选中后自动填入；custom 为空串 */
  defaultModel: string;
  /** 备选模型，供下拉选择 */
  models: string[];
  /** true 时必须填 API Key 才能保存 */
  requiresApiKey: boolean;
  /** Key 申请入口，设置页展示为链接 */
  consoleUrl?: string;
  /** 一句话说明 */
  note?: string;
}

/**
 * 预设顺序即设置页下拉顺序：云端在前（多数用户选这个），本地与自定义在后。
 * 模型名只是初值，用户可改——服务商会迭代模型，改这里比改 UI 便宜。
 */
export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    kind: 'cloud',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    requiresApiKey: true,
    consoleUrl: 'https://platform.deepseek.com/api_keys',
    note: '价格低，中文表现好；deepseek-reasoner 更慢但推理更强',
  },
  {
    id: 'openai',
    label: 'OpenAI（GPT）',
    kind: 'cloud',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    models: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini', 'gpt-4.1'],
    requiresApiKey: true,
    consoleUrl: 'https://platform.openai.com/api-keys',
    note: '国内网络可能无法直连，需要自备代理或改用国产服务商',
  },
  {
    id: 'moonshot',
    label: 'Kimi（Moonshot）',
    kind: 'cloud',
    baseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'moonshot-v1-8k',
    models: ['moonshot-v1-8k', 'moonshot-v1-32k'],
    requiresApiKey: true,
    consoleUrl: 'https://platform.moonshot.cn/console/api-keys',
    note: '长上下文见长，中文语感自然',
  },
  {
    id: 'zhipu',
    label: '智谱 GLM',
    kind: 'cloud',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4-flash',
    models: ['glm-4-flash', 'glm-4-plus', 'glm-4.5'],
    requiresApiKey: true,
    consoleUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
    note: 'glm-4-flash 有免费额度，适合先试效果',
  },
  {
    id: 'qwen',
    label: '通义千问（DashScope）',
    kind: 'cloud',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    models: ['qwen-plus', 'qwen-turbo', 'qwen-max'],
    requiresApiKey: true,
    consoleUrl: 'https://bailian.console.aliyun.com/?apiKey=1',
    note: '走 DashScope 的 OpenAI 兼容模式',
  },
  {
    id: 'ollama',
    label: 'Ollama（本地）',
    kind: 'local',
    baseUrl: 'http://localhost:11434/v1',
    defaultModel: 'qwen2.5:7b',
    models: ['qwen2.5:7b', 'qwen2.5:14b', 'llama3.1:8b'],
    requiresApiKey: false,
    note: '内容不出本机；需先 ollama pull 对应模型，7B 以下 JSON 合规率明显下降',
  },
  {
    id: 'openai-compatible',
    label: '自定义（OpenAI 兼容）',
    kind: 'custom',
    baseUrl: '',
    defaultModel: '',
    models: [],
    requiresApiKey: false,
    note: '填入任意兼容 /v1/chat/completions 的端点，如自建网关、局域网 Ollama',
  },
] as const;

export function getProviderPreset(id: ModelProvider): ProviderPreset {
  return (
    PROVIDER_PRESETS.find((p) => p.id === id) ??
    (PROVIDER_PRESETS[PROVIDER_PRESETS.length - 1] as ProviderPreset)
  );
}

/** 是否本地模型——决定卡片底部的隐私提示（ADR-058） */
export function isLocalProvider(id: ModelProvider): boolean {
  return getProviderPreset(id).kind === 'local';
}
