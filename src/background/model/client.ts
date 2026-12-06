// 统一模型客户端：OpenAI Chat Completions 兼容协议（ADR-006）。
//
// Ollama 与云端共用同一实现，差异只在 baseUrl 与是否带 apiKey。
import { ERROR_CODES, MODEL_TIMEOUT_MS } from '@shared/constants';
import type { ModelConfig } from '@shared/types';

import { FullJudgementSchema, type FullJudgement } from './schemas';
import { TRIAGE_SYSTEM, buildTriagePrompt, type TriagePromptInput } from './prompts';

export class ModelError extends Error {
  constructor(
    public readonly code: typeof ERROR_CODES.MODEL_UNREACHABLE | typeof ERROR_CODES.SCHEMA_INVALID,
    message: string
  ) {
    super(message);
    this.name = 'ModelError';
  }
}

interface ChatChoice {
  message?: { content?: string };
}
interface ChatResponse {
  choices?: ChatChoice[];
}

/** 从模型输出中尽力提取 JSON：容忍代码块包裹与前后噪声 */
export function extractJsonObject(text: string): unknown {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end < start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

async function chat(config: ModelConfig, system: string, user: string): Promise<string> {  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MODEL_TIMEOUT_MS);

  try {
    const res = await fetch(`${config.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: config.model,
        temperature: config.temperature,
        max_tokens: config.maxTokens,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      throw new ModelError(ERROR_CODES.MODEL_UNREACHABLE, `模型返回 ${res.status}`);
    }
    const json = (await res.json()) as ChatResponse;
    return json.choices?.[0]?.message?.content ?? '';
  } catch (e) {
    if (e instanceof ModelError) throw e;
    const reason = e instanceof Error ? e.message : String(e);
    throw new ModelError(ERROR_CODES.MODEL_UNREACHABLE, `无法连接模型服务：${reason}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 通用单次调用，供语气提炼、草稿生成等非分诊场景复用。
 * 与 judgeIssue 的区别：不做 JSON 校验，由调用方决定如何解析。
 */
export async function chatOnce(config: ModelConfig, system: string, user: string): Promise<string> {
  return chat(config, system, user);
}

/**
 * 分诊判断。
 *
 * 失败策略（SPEC §6.3）：schema 不合规时重试 1 次，附「只输出 JSON」的纠正提示；
 * 再失败则抛 SCHEMA_INVALID，由编排层降级为仅规则结果。
 */
export async function judgeIssue(
  config: ModelConfig,
  input: TriagePromptInput
): Promise<FullJudgement> {
  const user = buildTriagePrompt(input);

  const first = extractJsonObject(await chat(config, TRIAGE_SYSTEM, user));
  const parsed = FullJudgementSchema.safeParse(first);
  if (parsed.success) return parsed.data;

  const retryUser = `${user}\n\n上一次的输出不是合法 JSON。请只输出一个 JSON 对象，不要任何其他文字。`;
  const second = extractJsonObject(await chat(config, TRIAGE_SYSTEM, retryUser));
  const retried = FullJudgementSchema.safeParse(second);
  if (retried.success) return retried.data;

  throw new ModelError(ERROR_CODES.SCHEMA_INVALID, '模型输出两次均不符合结构要求');
}
