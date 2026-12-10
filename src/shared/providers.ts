// 模型服务商预设（ADR-058）。
//
// 目的：设置页不再要求用户手抄端点地址和模型名。
// 选中服务商后自动填好 baseUrl / 模型名，用户只需粘贴 API Key。
//
// 约束：所有云端服务商都必须兼容 OpenAI Chat Completions 协议（ADR-006），
// 否则统一客户端无法复用。新服务商接入前先用 curl 验证
// `POST {baseUrl}/chat/completions` 是否返回 choices[0].message.content。
//
// 模型名会过期（DeepSeek 的 deepseek-chat、Kimi 的 moonshot-v1 都已下线）。
// 改这里之前必须查官方文档，不要凭记忆填。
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
  /**
   * 请求体里 token 上限的字段名（ADR-059）。
   *
   * 推理模型（OpenAI GPT-6 全系）只认 max_completion_tokens，
   * 传 max_tokens 直接 400。缺省按 max_tokens。
   */
  tokenParam?: 'max_tokens' | 'max_completion_tokens';
  /**
   * 是否发送 temperature（ADR-059）。
   *
   * 推理模型拒绝该参数（「Unsupported value: 'temperature'」），
   * 只有 reasoning_effort 为 none 时才允许采样，因此默认不发。
   */
  supportsTemperature?: boolean;
  /**
   * 建议的 token 上限（ADR-059）。
   *
   * 推理模型的预算包含思考 token，2000 常被思考过程吃光后返回空内容，
   * 因此需要比普通对话更大的值。
   */
  maxTokens?: number;
}

/**
 * 预设顺序即设置页下拉顺序：云端在前（多数用户选这个），本地与自定义在后。
 *
 * 模型名以 2026-12 官方文档为准。服务商会下线旧模型，
 * 这里只是初值，用户可改——但默认值必须能跑通。
 */
export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    kind: 'cloud',
    // 官方文档给的 OpenAI 兼容 base_url 是 https://api.deepseek.com（不带 /v1）
    baseUrl: 'https://api.deepseek.com',
    // deepseek-chat / deepseek-reasoner 已于 2026-07-24 弃用
    defaultModel: 'deepseek-flash',
    models: ['deepseek-flash', 'deepseek-v4-pro'],
    requiresApiKey: true,
    consoleUrl: 'https://platform.deepseek.com/api_keys',
    note: 'deepseek-flash 便宜够用；deepseek-v4-pro 更强但贵一个量级',
  },
  {
    id: 'openai',
    label: 'OpenAI（GPT）',
    kind: 'cloud',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-6-luna',
    models: ['gpt-6-luna', 'gpt-6.2-sol', 'gpt-6.2-astra'],
    requiresApiKey: true,
    consoleUrl: 'https://platform.openai.com/api-keys',
    note: '国内网络可能无法直连；GPT-6 全系为推理模型，响应比普通对话慢',
    // GPT-6 全系拒绝 temperature，且只认 max_completion_tokens
    tokenParam: 'max_completion_tokens',
    supportsTemperature: false,
    maxTokens: 8000,
  },
  {
    id: 'moonshot',
    label: 'Kimi（Moonshot）',
    kind: 'cloud',
    baseUrl: 'https://api.moonshot.cn/v1',
    // moonshot-v1 全系已下线
    defaultModel: 'kimi-k3',
    models: ['kimi-k3', 'kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed'],
    requiresApiKey: true,
    consoleUrl: 'https://platform.moonshot.cn/console/api-keys',
    note: '长上下文见长，中文语感自然',
  },
  {
    id: 'zhipu',
    label: '智谱 GLM',
    kind: 'cloud',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4.7-flash',
    models: ['glm-4.7-flash', 'glm-5.3-flash', 'glm-5.4'],
    requiresApiKey: true,
    consoleUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
    note: 'glm-4.7-flash 免费，适合先试效果',
  },
  {
    id: 'qwen',
    label: '通义千问（DashScope）',
    kind: 'cloud',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen3.6-flash',
    models: ['qwen3.6-flash', 'qwen3.6-plus', 'qwen3.6-max-preview'],
    requiresApiKey: true,
    consoleUrl: 'https://bailian.console.aliyun.com/?apiKey=1',
    note: '走 DashScope 的 OpenAI 兼容模式',
  },
  {
    id: 'ollama',
    label: 'Ollama（本地）',
    kind: 'local',
    baseUrl: 'http://localhost:11434/v1',
    defaultModel: 'qwen3:8b',
    models: ['qwen3:8b', 'qwen3:14b', 'qwen3:4b'],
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
