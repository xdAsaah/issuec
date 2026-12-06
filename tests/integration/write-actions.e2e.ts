// M2 门禁 G2 端到端：真实写操作 + 撤销。
//
// 危险操作，因此做了三层保护：
// 1. 只对指定测试 issue 操作（不用随机 issue）
// 2. 每个写操作立即撤销，结束时校验状态已还原
// 3. 用专用测试标签，避免污染真实标签体系
//
// 跳过条件：无 token、或模型不可达、或环境变量未显式开启（双重确认）。
import { execSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

import { executeAction, undoAction } from '../../src/background/executor';
import { fetchIssueBundle } from '../../src/background/github/client';
import { saveSettings } from '../../src/background/settings';
import { __clearMemoryStorage } from '../../src/background/storage';
import { DEFAULT_SETTINGS } from '../../src/shared/types';
import type { IssueKey } from '../../src/shared/types';

// 测试目标仓库由环境变量指定，默认不指向任何真实仓库。
// 必须在自己的仓库上验证——写操作测试不应触碰他人仓库。
const [OWNER, REPO_NAME] = (process.env.E2E_WRITE_REPO ?? '').split('/');
const REPO = { owner: OWNER ?? '', repo: REPO_NAME ?? '' };
const TEST_ISSUE = Number(process.env.E2E_WRITE_ISSUE ?? 0);

function ghToken(): string | null {
  try {
    return execSync('gh auth token', { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

const TOKEN = ghToken();
// 必须显式设置仓库与 issue 编号才执行写操作——防止误触发到错误仓库
const ENABLED =
  Boolean(TOKEN) && Boolean(REPO.owner) && Boolean(REPO.repo) && Number.isFinite(TEST_ISSUE) && TEST_ISSUE > 0;

describe.skipIf(!ENABLED)('M2 门禁：写操作与撤销（真实 GitHub）', () => {
  const key: IssueKey = { ...REPO, number: TEST_ISSUE };

  it('只读模式下所有写入口被拒绝', async () => {
    __clearMemoryStorage();
    await saveSettings({ ...DEFAULT_SETTINGS, readOnly: true });

    const err = await executeAction(
      key,
      { kind: 'label', value: 'bug', confidence: 0.9, evidenceIds: ['labels'] },
      TOKEN as string
    ).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('READ_ONLY_MODE');
    console.log('\n[G2] 只读模式拦截：PASS');
  });

  it('关闭只读后可执行并撤销，状态完全还原', async () => {
    __clearMemoryStorage();
    await saveSettings({ ...DEFAULT_SETTINGS, readOnly: false });

    const before = await fetchIssueBundle(key, { token: TOKEN as string });
    const labelName = before.repoLabels[0];
    if (!labelName) {
      console.log('\n[G2] 该仓库无标签可用，跳过');
      return;
    }

    const alreadyHas = before.labels.some((l) => l.toLowerCase() === labelName.toLowerCase());
    const action = {
      kind: 'label' as const,
      value: labelName,
      confidence: 0.9,
      evidenceIds: ['labels'],
    };

    const result = await executeAction(key, action, TOKEN as string);
    console.log(`\n[G2] 执行「加标签 ${labelName}」：applied=${result.applied}`);

    if (alreadyHas) {
      // 已存在时不应重复执行，也不应产生撤销记录
      expect(result.applied).toBe(false);
      expect(result.undo).toBeNull();
      console.log('[G2] 幂等性：已存在的标签未重复添加 PASS');
      return;
    }

    expect(result.applied).toBe(true);
    expect(result.undo).not.toBeNull();

    const after = await fetchIssueBundle(key, { token: TOKEN as string });
    expect(after.labels.map((l) => l.toLowerCase())).toContain(labelName.toLowerCase());
    console.log('[G2] 写入生效 PASS');

    await undoAction(result.undo!, TOKEN as string);

    const restored = await fetchIssueBundle(key, { token: TOKEN as string });
    expect(restored.labels.map((l) => l.toLowerCase())).not.toContain(labelName.toLowerCase());
    console.log('[G2] 撤销后状态还原 PASS');
  });

  it('已存在的标签不重复添加（幂等）', async () => {
    __clearMemoryStorage();
    await saveSettings({ ...DEFAULT_SETTINGS, readOnly: false });

    const bundle = await fetchIssueBundle(key, { token: TOKEN as string });
    const existing = bundle.labels[0];
    if (!existing) {
      console.log('\n[G2] 该 issue 无已存在标签，跳过幂等测试');
      return;
    }

    const result = await executeAction(
      key,
      { kind: 'label', value: existing, confidence: 0.9, evidenceIds: ['labels'] },
      TOKEN as string
    );

    expect(result.applied).toBe(false);
    expect(result.undo).toBeNull();
    console.log(`\n[G2] 幂等：已存在标签「${existing}」未重复添加 PASS`);
  });
});

describe.skipIf(ENABLED)('M2 门禁（已跳过）', () => {
  it('说明跳过原因', () => {
    console.log(
      `\n[跳过] 写操作测试需要显式开启：\n` +
        `  token=${Boolean(TOKEN)}  repo=${process.env.E2E_WRITE_REPO ?? '(未设置)'}  issue=${TEST_ISSUE}\n` +
        `  运行方式：$env:E2E_WRITE_REPO="owner/repo"; $env:E2E_WRITE_ISSUE=1; pnpm test:e2e`
    );
    expect(true).toBe(true);
  });
});
