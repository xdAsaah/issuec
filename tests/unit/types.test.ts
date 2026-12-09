import { describe, expect, it } from 'vitest';

import {
  DEFAULT_SETTINGS,
  SettingsSchema,
  TriageCardSchema,
  RepoStyleSchema,
  sanitizeTriageCard,
  issueKeyToString,
  wrapStored,
  type TriageCard,
} from '../../src/shared/types';

const KEY = { owner: 'KKKKhazix', repo: 'agent-autoloop', number: 463 };

function makeCard(overrides: Partial<TriageCard> = {}): TriageCard {
  return {
    key: KEY,
    issueTitle: '读 hub.db 的插件拿不到查询统计信息',
    type: { value: 'bug', confidence: 0.9 },
    quality: {
      score: 85,
      gaps: [{ field: '复现步骤', description: '缺少最小复现', severity: 'blocking' }],
      deductions: [{ reason: '缺少复现步骤', points: 15 }],
    },
    duplicates: [],
    owners: [],
    actions: [],
    evidence: [],
    isSpam: false,
    spamReason: '',
    model: { provider: 'ollama', name: 'qwen2.5:7b' },
    generatedAt: Date.now(),
    promptVersion: 'v1',
    ...overrides,
  };
}

describe('TriageCard 契约', () => {
  it('接受合法卡片', () => {
    expect(TriageCardSchema.safeParse(makeCard()).success).toBe(true);
  });

  it('拒绝越界置信度', () => {
    const bad = makeCard({ type: { value: 'bug', confidence: 1.5 } });
    expect(TriageCardSchema.safeParse(bad).success).toBe(false);
  });

  it('质量只保留缺口，多余字段被剥离（ADR-028 删除分数）', () => {
    const parsed = TriageCardSchema.safeParse(
      makeCard({
        // 旧格式带 score/deductions，应被 zod 剥离而非报错——保证旧缓存可读
        quality: { score: 120, gaps: [], deductions: [] } as never,
      })
    );
    expect(parsed.success).toBe(true);
    expect(parsed.success && 'score' in parsed.data.quality).toBe(false);
  });

  it('拒绝未知 issue 类型', () => {
    const bad = { ...makeCard(), type: { value: 'chore', confidence: 0.5 } };
    expect(TriageCardSchema.safeParse(bad).success).toBe(false);
  });
});

describe('sanitizeTriageCard 不变量（SPEC §5.1）', () => {
  it('丢弃 evidenceIds 为空的建议动作', () => {
    const card = makeCard({
      evidence: [{ id: 'e1', kind: 'codeowners', label: 'CODEOWNERS', url: 'https://x.test/1' }],
      actions: [
        { kind: 'label', value: 'bug', confidence: 0.9, evidenceIds: ['e1'] },
        { kind: 'assignee', value: 'alice', confidence: 0.9, evidenceIds: ['ghost'] },
      ],
    });
    const out = sanitizeTriageCard(card);
    expect(out.actions).toHaveLength(1);
    expect(out.actions[0]?.value).toBe('bug');
  });

  it('丢弃引用了不存在证据的负责人建议', () => {
    const card = makeCard({
      evidence: [],
      owners: [{ login: 'alice', evidenceIds: ['ghost'] }],
    });
    expect(sanitizeTriageCard(card).owners).toHaveLength(0);
  });

  it('保留证据时不做改动', () => {
    const card = makeCard({
      evidence: [
        { id: 'e1', kind: 'issue', label: '#1120', url: 'https://x.test/1120' },
        { id: 'e2', kind: 'file', label: 'worker/agents.ts', url: 'https://x.test/2' },
      ],
      actions: [{ kind: 'label', value: 'bug', confidence: 0.8, evidenceIds: ['e1', 'e2'] }],
      owners: [{ login: 'alice', module: 'src/auth/**', evidenceIds: ['e1'] }],
    });
    const out = sanitizeTriageCard(card);
    expect(out.actions).toHaveLength(1);
    expect(out.actions[0]?.evidenceIds).toEqual(['e1', 'e2']);
    expect(out.owners).toHaveLength(1);
  });

  it('部分无效证据被过滤，剩余有效则保留建议', () => {
    const card = makeCard({
      evidence: [{ id: 'e1', kind: 'issue', label: '#1', url: 'https://x.test/1' }],
      actions: [{ kind: 'label', value: 'bug', confidence: 0.8, evidenceIds: ['e1', 'ghost'] }],
    });
    const out = sanitizeTriageCard(card);
    expect(out.actions[0]?.evidenceIds).toEqual(['e1']);
  });
});

describe('RepoStyle 契约', () => {
  const base = {
    repo: 'KKKKhazix/agent-autoloop',
    language: 'zh',
    greeting: 'handle',
    tone: 'neutral',
    structure: { usesList: true, usesEmoji: false, usesCodeBlock: true },
    closing: '谢谢',
    phrases: ['已在 #123 修好'],
    examples: ['谢谢！已经在 #123 修好'],
    sampleSize: 20,
    confidence: 'high',
    generatedAt: Date.now(),
  };

  it('接受合法画像', () => {
    expect(RepoStyleSchema.safeParse(base).success).toBe(true);
  });

  it('拒绝超过 5 条 phrases', () => {
    const bad = { ...base, phrases: ['a', 'b', 'c', 'd', 'e', 'f'] };
    expect(RepoStyleSchema.safeParse(bad).success).toBe(false);
  });

  it('closing 允许为 null', () => {
    expect(RepoStyleSchema.safeParse({ ...base, closing: null }).success).toBe(true);
  });
});

describe('Settings 默认值', () => {
  it('默认只读，避免首次使用即拥有写权限', () => {
    expect(DEFAULT_SETTINGS.readOnly).toBe(true);
    expect(SettingsSchema.safeParse(DEFAULT_SETTINGS).success).toBe(true);
  });

  it('默认信号灯为按需模式', () => {
    expect(DEFAULT_SETTINGS.signalMode).toBe('cached-only');
  });

  it('默认不预置模型（ADR-007）', () => {
    expect(DEFAULT_SETTINGS.model).toBeNull();
  });
});

describe('存储封装', () => {
  it('wrapStored 带上当前 schema 版本', () => {
    const wrapped = wrapStored({ a: 1 });
    expect(wrapped.schemaVersion).toBeGreaterThan(0);
    expect(wrapped.payload).toEqual({ a: 1 });
  });
});

describe('IssueKey 辅助', () => {
  it('issueKeyToString 生成稳定缓存键', () => {
    expect(issueKeyToString(KEY)).toBe('KKKKhazix/agent-autoloop#463');
  });
});
