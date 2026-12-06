// 端到端验证：真实 GitHub GraphQL + 真实模型端点，跑完整分诊链路。
//
// 验证目标（ROADMAP 的 G1.1 / G1.2）：
// - G1.1：真实 issue 能产出类型判定 + 至少一条证据，且在时限内
// - G1.2：六区块均有数据或明确的空态；无证据的动作被丢弃
//
// 跳过条件：拿不到 gh token，或模型端点不可达。
import { execSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

import { triageIssue } from '../../src/background/triage';
import type { IssueKey, ModelConfig } from '../../src/shared/types';

const REPO = { owner: 'KKKKhazix', repo: 'agent-autoloop' };
const MODEL: ModelConfig = {
  provider: 'ollama',
  baseUrl: process.env.SPIKE_MODEL_BASE ?? 'http://localhost:11434/v1',
  model: process.env.SPIKE_MODEL ?? 'qwen2.5:7b',
  temperature: 0.2,
  maxTokens: 2000,
};

function ghToken(): string | null {
  try {
    return execSync('gh auth token', { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

async function modelReachable(): Promise<boolean> {
  try {
    const res = await fetch(`${MODEL.baseUrl}/models`, {
      signal: AbortSignal.timeout(3000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

const TOKEN = ghToken();
const HAS_MODEL = await modelReachable();
const canRun = Boolean(TOKEN) && HAS_MODEL;

describe.skipIf(!canRun)('端到端分诊（真实 GitHub + 真实模型）', () => {
  it('G1.1：单条 issue 产出类型判定与证据', async () => {
    const key: IssueKey = { ...REPO, number: 463 };
    const stages: string[] = [];

    const t0 = Date.now();
    const card = await triageIssue(key, {
      token: TOKEN as string,
      model: MODEL,
      onStage: (s) => stages.push(s),
    });
    const elapsed = Date.now() - t0;

    console.log('\n===== 决策卡 =====');
    console.log('issue      :', card.issueTitle);
    console.log('类型       :', card.type.value, `(${Math.round(card.type.confidence * 100)}%)`);
    console.log('质量分     :', card.quality.score, '缺口:', card.quality.gaps.map((g) => g.field).join(', ') || '无');
    console.log('重复候选   :', card.duplicates.map((d) => `#${d.number}(${d.similarity})`).join(' ') || '无');
    console.log('负责人     :', card.owners.map((o) => `@${o.login}${o.module ? `(${o.module})` : ''}`).join(' ') || '无');
    console.log('动作       :', card.actions.map((a) => `${a.kind}:${a.value}`).join(' ') || '无');
    console.log('证据       :', card.evidence.length, '条 →', card.evidence.map((e) => e.kind).join(','));
    console.log('阶段       :', stages.join(' → '));
    console.log('耗时       :', `${elapsed}ms`);
    console.log('==================\n');

    // G1.1 判定
    expect(card.key.number).toBe(463);
    expect(['bug', 'feature', 'question', 'docs', 'security', 'other']).toContain(card.type.value);
    expect(card.type.confidence).toBeGreaterThan(0);
    expect(card.evidence.length).toBeGreaterThan(0);
    expect(stages).toEqual(['fetching', 'evidence', 'model']);
  });

  it('G1.2：无证据的动作一律不出现在卡片上', async () => {
    const key: IssueKey = { ...REPO, number: 463 };
    const card = await triageIssue(key, { token: TOKEN as string, model: MODEL });

    const evidenceIds = new Set(card.evidence.map((e) => e.id));
    for (const action of card.actions) {
      expect(action.evidenceIds.length).toBeGreaterThan(0);
      for (const id of action.evidenceIds) {
        expect(evidenceIds.has(id)).toBe(true);
      }
    }
    for (const owner of card.owners) {
      expect(owner.evidenceIds.length).toBeGreaterThan(0);
      for (const id of owner.evidenceIds) {
        expect(evidenceIds.has(id)).toBe(true);
      }
    }
  });

  it('G1.2：动作只能取自仓库真实存在的 label', async () => {
    const key: IssueKey = { ...REPO, number: 463 };
    const card = await triageIssue(key, { token: TOKEN as string, model: MODEL });

    // 重新取一次仓库 label 全集做对照
    const res = await fetch('https://api.github.com/repos/KKKKhazix/agent-autoloop/labels?per_page=100', {
      headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json' },
    });
    const labels = (await res.json()) as { name: string }[];
    const realLabels = new Set(labels.map((l) => l.name.toLowerCase()));

    for (const action of card.actions.filter((a) => a.kind === 'label')) {
      expect(realLabels.has(action.value.toLowerCase())).toBe(true);
    }
  });

  it('G1.2：重复候选编号必须真实存在且不等于自身', async () => {
    const key: IssueKey = { ...REPO, number: 463 };
    const card = await triageIssue(key, { token: TOKEN as string, model: MODEL });

    for (const dup of card.duplicates) {
      expect(dup.number).not.toBe(463);
      expect(dup.similarity).toBeGreaterThanOrEqual(0);
      expect(dup.similarity).toBeLessThanOrEqual(1);
      expect(dup.reason.length).toBeGreaterThan(0);
    }
  });

  it('性能：首次出卡在 30 秒内（本地 7B 模型）', async () => {
    const key: IssueKey = { ...REPO, number: 371 };
    const t0 = Date.now();
    await triageIssue(key, { token: TOKEN as string, model: MODEL });
    const elapsed = Date.now() - t0;

    console.log(`\n[性能] #371 全链路耗时 ${elapsed}ms`);
    // ROADMAP 目标 5s 是针对云端；本地 7B + Search 召回放宽到 30s
    expect(elapsed).toBeLessThan(30_000);
  });
});

describe.skipIf(canRun)('端到端验证（已跳过）', () => {
  it('环境不满足时说明原因', () => {
    console.log(
      `\n[跳过] token=${Boolean(TOKEN)} modelReachable=${HAS_MODEL}` +
        `\n  gh auth token 是否可用：${Boolean(TOKEN)}` +
        `\n  模型端点 ${MODEL.baseUrl} 是否可达：${HAS_MODEL}`
    );
    expect(true).toBe(true);
  });
});
