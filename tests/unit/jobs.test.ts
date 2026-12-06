import { beforeEach, describe, expect, it } from 'vitest';

import { __inflightSize, dedupeTriage } from '../../src/background/inflight';
import {
  clearJob,
  failJob,
  finishJob,
  getJob,
  isStale,
  startJob,
  updateJobStage,
} from '../../src/background/jobs';
import { __clearMemoryStorage } from '../../src/background/storage';
import { JOB_STALE_MS } from '../../src/shared/constants';
import type { IssueKey, TriageCard } from '../../src/shared/types';

const KEY: IssueKey = { owner: 'o', repo: 'r', number: 7 };

beforeEach(() => {
  __clearMemoryStorage();
});

describe('job 生命周期', () => {
  it('start 后状态为 running 且停在 fetching', async () => {
    const job = await startJob(KEY);
    expect(job.status).toBe('running');
    expect(job.stage).toBe('fetching');
  });

  it('阶段更新会落盘', async () => {
    await startJob(KEY);
    await updateJobStage(KEY, 'model');
    expect((await getJob(KEY))?.stage).toBe('model');
  });

  it('finish 后状态为 done 且 stage 清空', async () => {
    await startJob(KEY);
    await finishJob(KEY);
    const job = await getJob(KEY);
    expect(job?.status).toBe('done');
    expect(job?.stage).toBeNull();
  });

  it('fail 后记录错误码', async () => {
    await startJob(KEY);
    await failJob(KEY, 'RATE_LIMITED');
    const job = await getJob(KEY);
    expect(job?.status).toBe('failed');
    expect(job?.errorCode).toBe('RATE_LIMITED');
  });

  it('已完成的任务不会被阶段更新改回 running', async () => {
    await startJob(KEY);
    await finishJob(KEY);
    await updateJobStage(KEY, 'model');
    expect((await getJob(KEY))?.status).toBe('done');
  });

  it('clear 后查不到', async () => {
    await startJob(KEY);
    await clearJob(KEY);
    expect(await getJob(KEY)).toBeNull();
  });

  it('无记录时返回 null', async () => {
    expect(await getJob(KEY)).toBeNull();
  });
});

describe('isStale 失效判定', () => {
  it('running 且长时间未更新 → 失效', async () => {
    const now = Date.now();
    const job = await startJob(KEY, now);
    expect(isStale(job, JOB_STALE_MS, now + JOB_STALE_MS + 1)).toBe(true);
  });

  it('running 但刚更新过 → 未失效', async () => {
    const now = Date.now();
    const job = await startJob(KEY, now);
    expect(isStale(job, JOB_STALE_MS, now + 1000)).toBe(false);
  });

  it('done 状态永不视为失效（已有结果）', async () => {
    const now = Date.now();
    await startJob(KEY, now);
    await finishJob(KEY, now);
    const job = await getJob(KEY);
    expect(isStale(job!, JOB_STALE_MS, now + JOB_STALE_MS * 10)).toBe(false);
  });

  it('failed 状态不视为失效（已有明确错误）', async () => {
    const now = Date.now();
    await startJob(KEY, now);
    await failJob(KEY, 'X', now);
    const job = await getJob(KEY);
    expect(isStale(job!, JOB_STALE_MS, now + JOB_STALE_MS * 10)).toBe(false);
  });
});

describe('并发去重', () => {
  const fakeCard = { key: KEY } as TriageCard;

  it('同一 issue 的并发请求只执行一次', async () => {
    let calls = 0;
    const run = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 20));
      return fakeCard;
    };

    const [a, b, c] = await Promise.all([
      dedupeTriage(KEY, run),
      dedupeTriage(KEY, run),
      dedupeTriage(KEY, run),
    ]);

    expect(calls).toBe(1);
    expect(a).toBe(b);
    expect(b).toBe(c);
  });

  it('不同 issue 各自执行', async () => {
    let calls = 0;
    const run = async () => {
      calls++;
      return fakeCard;
    };
    await Promise.all([
      dedupeTriage({ owner: 'o', repo: 'r', number: 1 }, run),
      dedupeTriage({ owner: 'o', repo: 'r', number: 2 }, run),
    ]);
    expect(calls).toBe(2);
  });

  it('完成后再次调用会重新执行', async () => {
    let calls = 0;
    const run = async () => {
      calls++;
      return fakeCard;
    };
    await dedupeTriage(KEY, run);
    await dedupeTriage(KEY, run);
    expect(calls).toBe(2);
  });

  it('失败时也清理 in-flight，不会永久占位', async () => {
    const run = async () => {
      throw new Error('boom');
    };
    await expect(dedupeTriage(KEY, run)).rejects.toThrow('boom');
    expect(__inflightSize()).toBe(0);
  });
});
