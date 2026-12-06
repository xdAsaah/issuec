// 侧边栏与 background 的通信封装。
// 统一处理：消息发送、Zod 校验、进度订阅、错误归一。
import { safeParseResponse, type Response } from '@shared/messages';
import type { Request } from '@shared/messages';

export class ApiError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly retryable: boolean
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

function send(req: Request): Promise<unknown> {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(req, (res) => {
      const err = chrome.runtime.lastError;
      if (err) {
        reject(new ApiError('BACKGROUND_UNAVAILABLE', err.message ?? '后台未响应', true));
        return;
      }
      resolve(res);
    });
  });
}

/** 发送请求并解析为契约中的 Response；ERROR 转为异常抛出 */
export async function call(req: Request): Promise<Response> {
  const raw = await send(req);
  const parsed = safeParseResponse(raw);
  if (!parsed.success) {
    throw new ApiError('INVALID_RESPONSE', '后台返回了无法识别的数据', true);
  }
  if (parsed.data.type === 'ERROR') {
    throw new ApiError(parsed.data.error.code, parsed.data.error.message, parsed.data.error.retryable);
  }
  return parsed.data;
}

/** 订阅 background 主动推送（进度、当前 issue 变更） */
export function subscribe(listener: (res: Response) => void): () => void {
  const handler = (raw: unknown) => {
    const parsed = safeParseResponse(raw);
    if (parsed.success) listener(parsed.data);
  };
  chrome.runtime.onMessage.addListener(handler);
  return () => chrome.runtime.onMessage.removeListener(handler);
}
