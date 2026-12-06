import { describe, expect, it } from 'vitest';

import {
  classifyHttpFailure,
  classifyNetworkError,
  shouldRetryOnce,
  SECONDARY_RETRY_MAX_MS,
} from '../../src/background/github/errors';

const NOW = 1_700_000_000_000;

describe('classifyHttpFailure', () => {
  it('401 → AUTH_REQUIRED', () => {
    expect(classifyHttpFailure({ status: 401, headers: {} }).code).toBe('AUTH_REQUIRED');
  });

  it('500 → PARSE_FAILED', () => {
    expect(classifyHttpFailure({ status: 500, headers: {} }).code).toBe('PARSE_FAILED');
  });

  it('403 且剩余配额为 0 → 主限流，带恢复时间', () => {
    const resetSec = Math.floor((NOW + 25 * 60_000) / 1000);
    const f = classifyHttpFailure({
      status: 403,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetSec) },
      now: NOW,
    });
    expect(f.code).toBe('RATE_LIMITED');
    if (f.code === 'RATE_LIMITED') {
      expect(f.retryAfterMs).toBeGreaterThan(0);
      expect(f.message).toContain('分钟');
    }
  });

  it('403 带 retry-after 秒数 → 次限流，提示秒数', () => {
    const f = classifyHttpFailure({
      status: 403,
      headers: { 'x-ratelimit-remaining': '42', 'retry-after': '30' },
      now: NOW,
    });
    expect(f.code).toBe('RATE_LIMITED');
    if (f.code === 'RATE_LIMITED') {
      expect(f.retryAfterMs).toBe(30_000);
      expect(f.message).toContain('30');
    }
  });

  it('403 无任何头 → 通用限流，不误判为主限流', () => {
    const f = classifyHttpFailure({ status: 403, headers: {} });
    expect(f.code).toBe('RATE_LIMITED');
    if (f.code === 'RATE_LIMITED') expect(f.retryAfterMs).toBeNull();
  });

  it('429 等同限流', () => {
    expect(classifyHttpFailure({ status: 429, headers: {} }).code).toBe('RATE_LIMITED');
  });

  it('retry-after 为 HTTP-date 时也能解析', () => {
    const when = new Date(NOW + 10_000).toUTCString();
    const f = classifyHttpFailure({
      status: 403,
      headers: { 'x-ratelimit-remaining': '1', 'retry-after': when },
      now: NOW,
    });
    if (f.code === 'RATE_LIMITED') expect(f.retryAfterMs).toBeGreaterThan(0);
  });
});

describe('classifyNetworkError', () => {
  it('fetch 抛错 → NETWORK_ERROR，而非 PARSE_FAILED', () => {
    const f = classifyNetworkError(new TypeError('Failed to fetch'));
    expect(f.code).toBe('NETWORK_ERROR');
    expect(f.message).toContain('网络');
  });

  it('AbortError 提示已取消', () => {
    const f = classifyNetworkError(new DOMException('aborted', 'AbortError'));
    expect(f.code).toBe('NETWORK_ERROR');
    expect(f.message).toContain('取消');
  });

  it('非 Error 值也能处理', () => {
    expect(classifyNetworkError('boom').code).toBe('NETWORK_ERROR');
  });
});

describe('shouldRetryOnce', () => {
  it('次限流且等待很短时重试', () => {
    const f = classifyHttpFailure({
      status: 403,
      headers: { 'x-ratelimit-remaining': '5', 'retry-after': '1' },
      now: NOW,
    });
    expect(shouldRetryOnce(f)).toBe(true);
  });

  it('等待超过阈值时不重试', () => {
    const f = classifyHttpFailure({
      status: 403,
      headers: { 'x-ratelimit-remaining': '5', 'retry-after': '60' },
      now: NOW,
    });
    expect(shouldRetryOnce(f)).toBe(false);
  });

  it('主限流即使时间短也不重试（配额已空，撞了没用）', () => {
    const resetSec = Math.floor((NOW + 1000) / 1000);
    const f = classifyHttpFailure({
      status: 403,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetSec) },
      now: NOW,
    });
    // 主限流配额已空，即便恢复时间只有 1 秒也不该静默重试
    expect(f.code === 'RATE_LIMITED' && f.limitKind).toBe('primary');
    expect(shouldRetryOnce(f)).toBe(false);
  });

  it('限流类型被正确标记', () => {
    const primary = classifyHttpFailure({
      status: 403,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(NOW / 1000) + 600) },
      now: NOW,
    });
    const secondary = classifyHttpFailure({
      status: 403,
      headers: { 'x-ratelimit-remaining': '10', 'retry-after': '5' },
      now: NOW,
    });
    expect(primary.code === 'RATE_LIMITED' && primary.limitKind).toBe('primary');
    expect(secondary.code === 'RATE_LIMITED' && secondary.limitKind).toBe('secondary');
  });

  it('非限流错误不重试', () => {
    expect(shouldRetryOnce({ code: 'AUTH_REQUIRED', message: 'x' })).toBe(false);
    expect(shouldRetryOnce({ code: 'PARSE_FAILED', message: 'x' })).toBe(false);
  });

  it('阈值常量符合设计（2 秒）', () => {
    expect(SECONDARY_RETRY_MAX_MS).toBe(2000);
  });
});
