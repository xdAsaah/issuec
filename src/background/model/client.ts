// 统一模型客户端：OpenAI Chat Completions 兼容协议（ADR-006）。
//
// Ollama 与云端共用同一实现，差异只在 baseUrl 与是否带 apiKey。
// 唯一的例外是推理模型的参数差异（ADR-059）：见 buildChatBody。
import { ERROR_CODES, MODEL_TIMEOUT_MS } from '@shared/constants';
import { getProviderPreset } from '@shared/providers';
import type { ModelConfig } from '@shared/types';

import { FullJudgementSchema, LightJudgementSchema, ReportJudgementSchema, type FullJudgement, type LightJudgement, type ReportJudgement } from './schemas';
import {
  REPORT_SYSTEM,
  TRIAGE_LIGHT_SYSTEM,
  TRIAGE_SYSTEM,
  buildLightTriagePrompt,
  buildReportPrompt,
  buildTriagePrompt,
  type LightTriageInput,
  type ReportPromptInput,
  type TriagePromptInput,
} from './prompts';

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

/**
 * 从模型输出中尽力提取 JSON。
 *
 * 为什么不用「第一个 { 到最后一个 }」这种朴素切法（ADR-032）：
 * 1. 输出被 max_tokens 截断时，末尾没有 `}`，朴素切法直接返回 null——
 *    而截断前的字段往往已经完整，全部丢弃太浪费；
 * 2. 末尾若跟着含 `}` 的说明文字（如「结果如上 }」），会切多；
 * 3. 输出多个 JSON 对象时会跨对象拼接。
 *
 * 改为**括号配平扫描**：从第一个 `{` 起跟踪嵌套深度与字符串状态，
 * 找到真正匹配的结束位置；若到末尾仍未闭合，说明被截断，
 * 交给 `closeTruncated` 补齐结构后再试。
 *
 * 提取后按「由轻到重」依次尝试修复，任一步能解析就返回：
 *   原样 → 修非法转义/裸引号 → 去尾随逗号 → 补齐截断 → 中文引号
 */
export function extractJsonObject(text: string): unknown {
  const balanced = findBalancedObject(text.trim());
  if (!balanced) return null;

  for (const repair of REPAIR_PIPELINE) {
    try {
      return JSON.parse(repair(balanced));
    } catch {
      // 继续尝试下一级修复
    }
  }
  return null;
}

/**
 * 找到第一个完整的 JSON 对象/数组（括号配平）。
 *
 * 正确处理字符串内的括号与转义，因此 `{"a":"}"}` 不会被误判为结束。
 * 未闭合时返回「从起点到末尾」，由调用方补齐——这正是截断场景需要的。
 */
function findBalancedObject(text: string): string | null {
  const start = text.indexOf('{');
  if (start < 0) return null;

  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') {
        i++; // 跳过被转义的字符，避免 \" 被当成字符串结束
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  // 到末尾仍未闭合：截断，返回剩余部分交给 closeTruncated
  return text.slice(start);
}

/** JSON 允许的转义字符 */
const VALID_ESCAPES = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't', 'u']);

/**
 * 修复非法转义与裸引号。
 *
 * 1. **非法反斜杠转义**：`\s` `\d` `\w` 等在 JSON 里不合法（只允许 " \\ / b f n r t u）。
 *    多来自模型把正则原样写进字符串，如 `command.split(/\s+/)`。
 * 2. **裸引号**：中文场景下模型常写出未转义的引号。
 *
 * 宁可修不好返回原文（外层继续尝试），也不要改坏本来合法的 JSON。
 */
function repairInvalidJson(json: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < json.length; i++) {
    const ch = json[i] ?? '';
    if (ch === '"' && json[i - 1] !== '\\') {
      inString = !inString;
      out += ch;
      continue;
    }
    if (ch === '\\' && inString) {
      const next = json[i + 1] ?? '';
      if (VALID_ESCAPES.has(next)) {
        out += ch + next;
        i++;
      } else {
        out += '\\\\'; // 非法转义补一层反斜杠
      }
      continue;
    }
    out += ch;
  }
  return out;
}

/** 去掉对象/数组末尾的尾随逗号：`[1,2,]` → `[1,2]` */
function stripTrailingCommas(json: string): string {
  return json.replace(/,\s*([}\]])/g, '$1');
}

/**
 * 补齐被截断的 JSON。
 *
 * 场景：模型输出到一半被 max_tokens 截断，如
 *   `{"summary":"...","rootCause":"abc`
 * 处理：闭合未结束的字符串 → 去掉末尾悬空的逗号/冒号 → 按栈补齐 `}` / `]`。
 *
 * 原则：只补结构，不编内容。补完若 schema 仍不通过（如枚举值被截成半个词），
 * 那是正确结果——不能凭空猜出用户想要的值。
 */
function closeTruncated(json: string): string {
  let inString = false;
  const stack: string[] = [];
  for (let i = 0; i < json.length; i++) {
    const ch = json[i];
    if (inString) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') stack.push(ch);
    else if (ch === '}' || ch === ']') stack.pop();
  }

  let out = json;
  if (inString) out += '"';
  // 末尾悬空的逗号/冒号会让结构不合法，先去掉
  out = out.replace(/[,:]\s*$/, '');
  while (stack.length) {
    const open = stack.pop();
    out += open === '{' ? '}' : ']';
  }
  return out;
}

/** 把中文/弯引号换成 ASCII 双引号（模型偶尔混用） */
function normalizeSmartQuotes(json: string): string {
  return json.replace(/[\u201c\u201d\u201e\u2033]/g, '"').replace(/[\u2018\u2019]/g, "'");
}

/**
 * 修复流水线：由轻到重。
 *
 * 顺序刻意如此——越靠后的修复改动越大，只有前面的都失败才用。
 * 避免「本来只是尾随逗号，却被整体重写」这类过度修复。
 */
const REPAIR_PIPELINE: ((json: string) => string)[] = [
  (s) => s,
  repairInvalidJson,
  (s) => stripTrailingCommas(repairInvalidJson(s)),
  (s) => closeTruncated(stripTrailingCommas(repairInvalidJson(s))),
  normalizeSmartQuotes,
  (s) => repairInvalidJson(normalizeSmartQuotes(s)),
  (s) => closeTruncated(stripTrailingCommas(repairInvalidJson(normalizeSmartQuotes(s)))),
];

/**
 * 构造请求体，处理推理模型的参数差异（ADR-059）。
 *
 * 推理模型（OpenAI GPT-6 全系）有两条硬约束：
 * 1. 拒绝 `temperature`——传了就 400「Unsupported value: 'temperature'」；
 * 2. 只认 `max_completion_tokens`，传 `max_tokens` 同样 400。
 *
 * 这两条不是「新字段更好」，而是**不照做就完全调不通**。
 * 能力差异由服务商预设声明（ProviderPreset.tokenParam / supportsTemperature），
 * 客户端不按 provider 名写 if——否则每接一家都要改这里，正是 ADR-052 警告的重复逻辑。
 */
function buildChatBody(
  config: ModelConfig,
  system: string,
  user: string,
  maxTokens: number
): Record<string, unknown> {
  const preset = getProviderPreset(config.provider);
  const body: Record<string, unknown> = {
    model: config.model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
  };
  // 未声明时按传统对话模型处理：发 temperature、用 max_tokens
  if (preset.supportsTemperature !== false) body.temperature = config.temperature;
  body[preset.tokenParam ?? 'max_tokens'] = maxTokens;
  return body;
}

async function chat(
  config: ModelConfig,
  system: string,
  user: string,
  maxTokensOverride?: number
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MODEL_TIMEOUT_MS);

  try {
    const res = await fetch(`${config.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
      },
      body: JSON.stringify(
        buildChatBody(config, system, user, maxTokensOverride ?? config.maxTokens)
      ),
      signal: controller.signal,
    });

    if (!res.ok) {
      // 403 且端点是本地/局域网 Ollama：几乎必然是来源白名单问题（ADR-060）。
      // 只说「模型返回 403」用户完全无从下手，必须告诉他具体改什么。
      if (res.status === 403) {
        throw new ModelError(
          ERROR_CODES.MODEL_UNREACHABLE,
          '模型服务拒绝了扩展请求（403）。' +
            '若使用 Ollama，请在其启动环境设置 OLLAMA_ORIGINS=* 后重启；' +
            '或改用 OpenAI 兼容的云端服务。'
        );
      }
      // 带上服务端返回的正文片段：推理模型最常见的失败是参数不被接受，
      // 只报「模型返回 400」用户无从下手，必须能看到具体是哪个参数。
      const detail = await readErrorDetail(res);
      throw new ModelError(
        ERROR_CODES.MODEL_UNREACHABLE,
        `模型返回 ${res.status}${detail ? `：${detail}` : ''}`
      );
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

/** 从错误响应里取一句可读的原因，取不到就返回空串 */
async function readErrorDetail(res: Response): Promise<string> {
  try {
    const text = await res.text();
    if (!text) return '';
    try {
      const json = JSON.parse(text) as { error?: { message?: string } };
      return json.error?.message ?? text.slice(0, 200);
    } catch {
      return text.slice(0, 200);
    }
  } catch {
    return '';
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
 * 失败策略（SPEC §6.3）：schema 不合规时重试，最多 2 次。
 *
 * ADR-036 修正：实测 #394（6597 字长文）两次都失败，且失败形态不同——
 * 第一次模型写了一整篇分析散文，第二次自创了 `issue_type` / `description` 字段。
 * 根因是**长正文把输出格式要求稀释了**：格式说明在 system 里，离得太远。
 * 因此重试时把格式要求追加到用户消息**末尾**（近因效应），并给出最小可用示例。
 */
export async function judgeIssue(
  config: ModelConfig,
  input: TriagePromptInput
): Promise<FullJudgement> {
  const user = buildTriagePrompt(input);

  const first = extractJsonObject(await chat(config, TRIAGE_SYSTEM, user));
  const parsed = FullJudgementSchema.safeParse(first);
  if (parsed.success) return parsed.data;

  // 重试：格式要求放在消息末尾，并给出一个最小骨架，
  // 比「请只输出 JSON」更能压住模型写散文的倾向
  const retryUser = `${user}

---
上一次的输出不是合法 JSON 对象（可能写成了分析文字，或用了错误的字段名）。
请立刻只输出一个 JSON 对象，不要任何解释、不要 markdown 代码块。
字段名必须逐字使用下面这些，不要自创（不要用 issue_type、description 之类）：

{"type":"bug|feature|question|docs|security|other","typeConfidence":0.0-1.0,"typeRationale":"一句话理由","severity":"critical|high|medium|low","severityReason":"具体影响面","oneLiner":"不超过40字","isSpam":false,"spamReason":"","qualityAdjustment":0,"qualityReason":"","semanticGaps":[],"isLikelyAiGenerated":false,"duplicates":[],"owners":[],"labels":[]}`;

  const second = extractJsonObject(await chat(config, TRIAGE_SYSTEM, retryUser));
  const retried = FullJudgementSchema.safeParse(second);
  if (retried.success) return retried.data;

  throw new ModelError(ERROR_CODES.SCHEMA_INVALID, '模型输出两次均不符合结构要求');
}

/**
 * 轻量分诊（ADR-034）：列表页用。
 *
 * 与 judgeIssue 的区别只有输出长度——只要求 type / severity / oneLiner / isSpam，
 * 不要求重复候选、负责人、标签、缺口。实测完整输出约 250 token，
 * 轻量约 60 token，单条耗时从 3.5s 降到 1s 量级。
 *
 * 失败策略与 judgeIssue 一致：重试一次后抛错，由编排层降级。
 */
export async function judgeIssueLight(
  config: ModelConfig,
  input: LightTriageInput
): Promise<LightJudgement> {
  const user = buildLightTriagePrompt(input);

  const first = extractJsonObject(await chat(config, TRIAGE_LIGHT_SYSTEM, user));
  const parsed = LightJudgementSchema.safeParse(first);
  if (parsed.success) return parsed.data;

  const retryUser = `${user}\n\n上一次的输出不是合法 JSON。请只输出一个 JSON 对象，不要任何其他文字。`;
  const second = extractJsonObject(await chat(config, TRIAGE_LIGHT_SYSTEM, retryUser));
  const retried = LightJudgementSchema.safeParse(second);
  if (retried.success) return retried.data;

  throw new ModelError(ERROR_CODES.SCHEMA_INVALID, '模型输出两次均不符合结构要求');
}

/**
 * 生成报告（ADR-027）。
 *
 * 与 judgeIssue 同样的失败策略：schema 不合规重试一次，再失败抛错。
 * 由编排层决定降级——报告失败不应让整张卡片不可用。
 */
export async function generateReport(
  config: ModelConfig,
  input: ReportPromptInput
): Promise<ReportJudgement> {
  const user = buildReportPrompt(input);
  // 报告输出比 JSON 分诊更长（根因 + 3 条下一步），且实测失败多为输出被截断。
  const reportTokens = Math.max(config.maxTokens ?? 1000, 1200);

  // 重试 3 次而非 1 次（ADR-029 诊断结论）。
  //
  // 诊断发现：评测中失败的 12 条，单独重跑全部解析成功，且根因质量很高——
  // 说明失败是**偶发**的（本地小模型在连续批量调用时输出不稳定），
  // 不是输入本身有问题。原实现只重试 1 次，偶发失败率约 5–12%。
  // 多给两次机会能把失败率压到接近 0，代价只是失败时多两次调用。
  //
  // ADR-044：重试提示补上与 judgeIssue 同等的字段骨架。
  // 此前只说「不是合法 JSON」，模型不知道错在哪，第二次往往照旧失败；
  // 报告字段更多（6 个），写错字段名或漏字段的概率比分诊更高。
  const RETRY_HINT = `上一次的输出不是合法 JSON（{ERR}）。
请立刻只输出一个 JSON 对象，不要任何解释、不要 markdown 代码块。
字段名必须逐字使用下面这些，不要自创、不要漏：

{"summary":"不超过60字","rootCause":"根因","locations":["path/to/file.ts:123"],"severity":"critical|high|medium|low","severityReason":"具体影响面","nextSteps":["具体动作"]}

若确实没有代码位置，locations 给空数组 []；若给不出具体下一步，nextSteps 给空数组 []。`;

  let lastError = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    const prompt =
      attempt === 0 ? user : `${user}\n\n${RETRY_HINT.replace('{ERR}', lastError)}`;
    try {
      const raw = await chat(config, REPORT_SYSTEM, prompt, reportTokens);
      const parsed = ReportJudgementSchema.safeParse(extractJsonObject(raw));
      if (parsed.success) return parsed.data;
      lastError = '结构不符合要求';
    } catch (e) {
      // 网络/超时/解析错误都重试——本地小模型在批量调用时输出不稳定，属偶发。
      lastError = e instanceof Error ? e.message : String(e);
    }
  }

  throw new ModelError(ERROR_CODES.SCHEMA_INVALID, `报告生成连续 ${3} 次失败：${lastError}`);
}
