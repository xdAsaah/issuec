// 故障注入验证（ROADMAP G1.3）。
//
// 三种故障在正常路径下永远暴露不出来，必须主动构造：
// 1. 断网——fetch 抛错，应得到 NETWORK_ERROR 而非「无法识别页面结构」
// 2. 限流——403 + 配额头，应得到 RATE_LIMITED 且区分主/次限流
// 3. SW 终止——job 停在 running 且长时间未更新，应被判定失效
//
// 这里不依赖真实网络故障，而是替换 globalThis.fetch 精确控制返回。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fetchIssueBundle } from '../../src/background/github/client';
import { GithubError } from '../../src/background/github/client';
import { __clearMemoryStorage } from '../../src/background/storage';
import { getJob, isStale, startJob, updateJobStage } from '../../src/background/jobs';
import { JOB_STALE_MS } from '../../src/shared/constants';
import type { IssueKey } from '../../src/shared/types';

const KEY: IssueKey = { owner: 'o', repo: 'r', number: 1 };
const originalFetch = globalThis.fetch;

beforeEach(() => {
  __clearMemoryStorage();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('故障注入：断网', () => {
  it('fetch 抛 TypeError 时得到 NETWORK_ERROR，而不是 PARSE_FAILED', async () => {
    globalThis.fetch = (() => Promise.reject(new TypeError('Failed to fetch'))) as typeof fetch;

    await expect(fetchIssueBundle(KEY, { token: 't' })).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
    });
  });

  it('错误文案指向网络，而非页面结构', async () => {
    globalThis.fetch = (() => Promise.reject(new TypeError('Failed to fetch'))) as typeof fetch;
    try {
      await fetchIssueBundle(KEY, { token: 't' });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(GithubError);
      const msg = (e as GithubError).message;
      expect(msg).toContain('网络');
      expect(msg).not.toContain('页面结构');
    }
  });
});

describe('故障注入：限流', () => {
  it('401 → AUTH_REQUIRED', async () => {
    globalThis.fetch = (() =>
      Promise.resolve(new Response('', { status: 401 }))) as typeof fetch;

    await expect(fetchIssueBundle(KEY, { token: 't' })).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
    });
  });

  it('403 主限流 → RATE_LIMITED，文案含恢复分钟数', async () => {
    const reset = Math.floor(Date.now() / 1000) + 1800;
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response('', {
          status: 403,
          headers: {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(reset),
          },
        })
      )) as typeof fetch;

    try {
      await fetchIssueBundle(KEY, { token: 't' });
      expect.unreachable();
    } catch (e) {
      expect((e as GithubError).code).toBe('RATE_LIMITED');
      expect((e as GithubError).message).toContain('分钟');
    }
  });

  it('403 次限流且 retry-after 很短时，自动重试一次后成功', async () => {
    let calls = 0;
    globalThis.fetch = (() => {
      calls++;
      if (calls === 1) {
        return Promise.resolve(
          new Response('', {
            status: 403,
            headers: { 'x-ratelimit-remaining': '10', 'retry-after': '0' },
          })
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: {
              repository: {
                issue: { title: 'ok', body: 'b' },
                labels: { nodes: [] },
                milestones: { nodes: [] },
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      );
    }) as typeof fetch;

    const bundle = await fetchIssueBundle(KEY, { token: 't' });
    expect(calls).toBe(2);
    expect(bundle.title).toBe('ok');
  });

  it('403 次限流但等待过长时不重试', async () => {
    let calls = 0;
    globalThis.fetch = (() => {
      calls++;
      return Promise.resolve(
        new Response('', {
          status: 403,
          headers: { 'x-ratelimit-remaining': '10', 'retry-after': '60' },
        })
      );
    }) as typeof fetch;

    await expect(fetchIssueBundle(KEY, { token: 't' })).rejects.toMatchObject({
      code: 'RATE_LIMITED',
    });
    expect(calls).toBe(1);
  });
});

describe('故障注入：SW 终止', () => {
  it('任务停在 running 且超时未更新 → 判定为失效', async () => {
    const now = Date.now();
    await startJob(KEY, now);
    await updateJobStage(KEY, 'model', now);

    const job = await getJob(KEY);
    expect(job?.status).toBe('running');

    // 模拟 SW 被杀：时间推进超过阈值，状态不再更新
    expect(isStale(job!, JOB_STALE_MS, now + JOB_STALE_MS + 1)).toBe(true);
  });

  it('超时前仍在 running 时不误判失效（避免把慢任务当成死的）', async () => {
    const now = Date.now();
    await startJob(KEY, now);
    const job = await getJob(KEY);
    expect(isStale(job!, JOB_STALE_MS, now + 1000)).toBe(false);
  });
});
