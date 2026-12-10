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

/** 扩展上下文是否仍然有效（ADR-048） */
function isExtensionAlive(): boolean {
  try {
    return Boolean(chrome.runtime?.id);
  } catch {
    return false;
  }
}

/**
 * 扩展被重载后，旧页面里的通信全部失效（ADR-048）。
 *
 * 用户在 chrome://extensions 点「重新加载扩展」时，已经打开的侧边栏页面
 * 不会自动关闭，它变成一个僵尸页面：所有 chrome.* 调用都会抛
 *   Extension context invalidated.
 * 原实现把 `err.message` 原样抛给 UI，用户看到的就是这句英文技术报错。
 *
 * 这里统一转成可操作的文案——用户能做的事只有一件：关掉重开侧边栏。
 */
const CONTEXT_INVALIDATED_MESSAGE = '扩展已重新加载，请关闭侧边栏后重新打开';

function send(req: Request): Promise<unknown> {
  if (!isExtensionAlive()) {
    return Promise.reject(
      new ApiError('EXTENSION_RELOADED', CONTEXT_INVALIDATED_MESSAGE, false)
    );
  }

  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(req, (res) => {
        const err = chrome.runtime.lastError;
        if (err) {
          // 上下文失效与「后台未响应」要分开：前者重试没用，必须重开侧边栏
          if (!isExtensionAlive()) {
            reject(new ApiError('EXTENSION_RELOADED', CONTEXT_INVALIDATED_MESSAGE, false));
            return;
          }
          reject(new ApiError('BACKGROUND_UNAVAILABLE', err.message ?? '后台未响应', true));
          return;
        }
        resolve(res);
      });
    } catch {
      // 上下文恰好在这一刻销毁，sendMessage 会同步抛
      reject(new ApiError('EXTENSION_RELOADED', CONTEXT_INVALIDATED_MESSAGE, false));
    }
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
    // 僵尸页面不再处理推送（ADR-048）
    if (!isExtensionAlive()) return;
    const parsed = safeParseResponse(raw);
    if (parsed.success) listener(parsed.data);
  };
  try {
    chrome.runtime.onMessage.addListener(handler);
  } catch {
    // 上下文已失效，返回空清理函数即可
    return () => {};
  }
  return () => {
    try {
      chrome.runtime.onMessage.removeListener(handler);
    } catch {
      // 上下文已失效，监听器随页面一起销毁
    }
  };
}
