// HTTP 响应 → 错误分类（ADR-016 / ADR-017）。
//
// 独立成纯函数的原因：限流与断网的判定规则较细，散落在 fetch 调用处难以测试。
// 这里只做「输入 Response 元信息，输出错误码与建议」，不碰网络。

export type HttpFailure =
  | { code: 'AUTH_REQUIRED'; message: string }
  | {
      code: 'RATE_LIMITED';
      message: string;
      retryAfterMs: number | null;
      /** primary = 配额耗尽；secondary = 滥用检测。两者重试策略不同（ADR-017） */
      limitKind: 'primary' | 'secondary';
    }
  | { code: 'NETWORK_ERROR'; message: string }
  | { code: 'PARSE_FAILED'; message: string };

export interface ResponseMeta {
  status: number;
  /** 小写键的响应头 */
  headers: Record<string, string | undefined>;
  now?: number;
}

/** 次限流自动重试的上限：超过这个时长就不值得静默等待 */
export const SECONDARY_RETRY_MAX_MS = 2000;

function parseRetryAfterMs(meta: ResponseMeta): number | null {
  const raw = meta.headers['retry-after'];
  if (!raw) return null;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000;

  // 也可能是 HTTP-date
  const at = Date.parse(raw);
  if (Number.isFinite(at)) return Math.max(0, at - (meta.now ?? Date.now()));
  return null;
}

/**
 * 主限流：剩余配额为 0。附恢复时间，让用户知道要等多久而不是反复重试。
 */
function primaryRateLimit(meta: ResponseMeta): HttpFailure {
  const resetRaw = meta.headers['x-ratelimit-reset'];
  const resetSec = resetRaw ? Number(resetRaw) : NaN;
  if (Number.isFinite(resetSec)) {
    const ms = Math.max(0, resetSec * 1000 - (meta.now ?? Date.now()));
    const mins = Math.ceil(ms / 60000);
    return {
      code: 'RATE_LIMITED',
      message: `GitHub 请求配额已用尽，约 ${mins} 分钟后恢复`,
      retryAfterMs: ms,
      limitKind: 'primary',
    };
  }
  return {
    code: 'RATE_LIMITED',
    message: 'GitHub 请求配额已用尽，请稍后重试',
    retryAfterMs: null,
    limitKind: 'primary',
  };
}

export function classifyHttpFailure(meta: ResponseMeta): HttpFailure {
  if (meta.status === 401) {
    return { code: 'AUTH_REQUIRED', message: 'GitHub token 无效或已过期，请重新连接' };
  }

  if (meta.status === 403 || meta.status === 429) {
    const remaining = meta.headers['x-ratelimit-remaining'];
    if (remaining === '0') return primaryRateLimit(meta);

    const retryAfterMs = parseRetryAfterMs(meta);
    if (retryAfterMs !== null) {
      return {
        code: 'RATE_LIMITED',
        message: `GitHub 请求过于频繁，请 ${Math.ceil(retryAfterMs / 1000)} 秒后重试`,
        retryAfterMs,
        limitKind: 'secondary',
      };
    }
    return {
      code: 'RATE_LIMITED',
      message: 'GitHub 请求受限，请稍后重试',
      retryAfterMs: null,
      limitKind: 'secondary',
    };
  }

  return { code: 'PARSE_FAILED', message: `GitHub 返回异常状态 ${meta.status}` };
}

/** 网络层异常统一归类为 NETWORK_ERROR，而不是含糊的 PARSE_FAILED */
export function classifyNetworkError(e: unknown): HttpFailure {
  if (e instanceof DOMException && e.name === 'AbortError') {
    return { code: 'NETWORK_ERROR', message: '请求已取消' };
  }
  const reason = e instanceof Error ? e.message : String(e);
  return { code: 'NETWORK_ERROR', message: `网络连接失败：${reason}` };
}

/** 是否值得静默重试一次（仅次限流且等待很短） */
export function shouldRetryOnce(
  failure: HttpFailure
): failure is { code: 'RATE_LIMITED'; message: string; retryAfterMs: number; limitKind: 'secondary' } {
  return (
    failure.code === 'RATE_LIMITED' &&
    failure.limitKind === 'secondary' &&
    failure.retryAfterMs !== null &&
    failure.retryAfterMs <= SECONDARY_RETRY_MAX_MS
  );
}
