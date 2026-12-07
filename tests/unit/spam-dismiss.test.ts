// 垃圾识别（T3.1）与否决降权（T3.4）的单元测试。
import { beforeEach, describe, expect, it } from 'vitest';

import { dismissalPenalty, readDismissals, recordDismissal } from '../../src/background/dismissals';
import { detectSpam } from '../../src/background/evidence/spam';
import { __clearMemoryStorage } from '../../src/background/storage';
import type { IssueBundle } from '../../src/background/github/types';

function bundle(over: Partial<IssueBundle> = {}): IssueBundle {
  return {
    key: { owner: 'o', repo: 'r', number: 1 },
    title: 'Something broke',
    body: 'x'.repeat(200),
    state: 'OPEN',
    author: 'alice',
    labels: [],
    assignees: [],
    milestone: null,
    comments: [],
    linkedPrs: [],
    codeowners: null,
    templateFiles: [],
    openMilestones: [],
    repoLabels: [],
    ...over,
  };
}

describe('detectSpam 垃圾/推广识别', () => {
  it('识别真实推广 issue（#428 的形态）', () => {
    const v = detectSpam(
      bundle({
        title: "Your repo hit #1 on Upcurrent's rising AI list (badge if you want it)",
        body: `Hi! was the fastest-rising AI project on Upcurrent (https://upcurrent.dev) on 4 November.
When we first spotted it it had 2,437 stars, and it has 6,719 now.
There's a write-up here: https://upcurrent.dev/what-is/x/
If you'd like to show it, here's a README badge: https://upcurrent.dev/badge.svg
Congrats on the launch!`,
      })
    );
    expect(v.isSpam).toBe(true);
    expect(v.signals.length).toBeGreaterThan(0);
  });

  it('正常 bug issue 不误判', () => {
    const v = detectSpam(
      bundle({
        title: '读 hub.db 的插件拿不到查询统计信息',
        body: '复现步骤：1. 打开 2. 点击。预期：返回统计。实际：空。见 worker/agents.ts:92',
      })
    );
    expect(v.isSpam).toBe(false);
  });

  it('正常 issue 提到 badge 一词不误判（要求同时有外链密度）', () => {
    const v = detectSpam(
      bundle({
        title: 'README 里的 badge 图片加载失败',
        body: '复现步骤：1. 打开 README 2. 观察徽章区域。预期：显示状态。实际：裂图。'.repeat(6),
      })
    );
    expect(v.isSpam).toBe(false);
  });

  it('本仓库自身链接不计入外链密度', () => {
    const v = detectSpam(
      bundle({
        title: 'rising issue',
        body: `见 https://github.com/o/r/issues/2 与 https://github.com/o/r/pull/3 ${'x'.repeat(600)}`,
      })
    );
    // 有推广话术但外链全是本仓库 → 不判
    expect(v.isSpam).toBe(false);
  });

  it('无推广话术时即使外链多也不判（保守）', () => {
    const v = detectSpam(
      bundle({
        title: '文档里的链接失效',
        body: `参考 https://a.com https://b.com https://c.com 都 404 了，请修复`,
      })
    );
    expect(v.isSpam).toBe(false);
  });
});

describe('否决记录与降权（T3.4）', () => {
  beforeEach(() => {
    __clearMemoryStorage();
  });

  const KEY = { owner: 'o', repo: 'r', number: 1 };

  it('首次否决记 count=1 并产生 0.15 惩罚', async () => {
    await recordDismissal(KEY, 'label', 'bug');
    const records = await readDismissals(KEY);
    expect(records).toHaveLength(1);
    expect(records[0]?.count).toBe(1);
    expect(dismissalPenalty(records, 'label', 'bug')).toBeCloseTo(0.15, 2);
  });

  it('重复否决同一项累计次数', async () => {
    await recordDismissal(KEY, 'label', 'bug');
    await recordDismissal(KEY, 'label', 'bug');
    const records = await readDismissals(KEY);
    expect(records).toHaveLength(1);
    expect(records[0]?.count).toBe(2);
    expect(dismissalPenalty(records, 'label', 'bug')).toBeCloseTo(0.3, 2);
  });

  it('惩罚上限 0.45，不会无限增长', async () => {
    for (let i = 0; i < 6; i++) await recordDismissal(KEY, 'label', 'bug');
    const records = await readDismissals(KEY);
    expect(dismissalPenalty(records, 'label', 'bug')).toBeCloseTo(0.45, 2);
  });

  it('大小写不敏感匹配', async () => {
    await recordDismissal(KEY, 'label', 'Bug');
    const records = await readDismissals(KEY);
    expect(dismissalPenalty(records, 'label', 'bug')).toBeCloseTo(0.15, 2);
  });

  it('未否决项无惩罚', async () => {
    await recordDismissal(KEY, 'label', 'bug');
    const records = await readDismissals(KEY);
    expect(dismissalPenalty(records, 'label', 'enhancement')).toBe(0);
    expect(dismissalPenalty(records, 'assignee', 'bug')).toBe(0);
  });

  it('否决按仓库隔离', async () => {
    await recordDismissal(KEY, 'label', 'bug');
    const other = await readDismissals({ owner: 'o', repo: 'other', number: 1 });
    expect(other).toHaveLength(0);
  });
});
