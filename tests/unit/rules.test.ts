import { describe, expect, it } from 'vitest';

import { buildEvidence, inferTypePrior, scoreQualityByRules } from '../../src/background/evidence/rules';
import type { IssueBundle } from '../../src/background/github/types';

function bundle(over: Partial<IssueBundle> = {}): IssueBundle {
  return {
    key: { owner: 'o', repo: 'r', number: 7 },
    title: 'Something broke',
    body: 'body text',
    state: 'OPEN',
    author: 'alice',
    labels: [],
    assignees: [],
    milestone: null,
    comments: [],
    linkedPrs: [],
    codeowners: null,
    templateFiles: [],
    ...over,
  };
}

describe('inferTypePrior 规则先验', () => {
  it('标签命中时高置信且来源为 label', () => {
    const p = inferTypePrior(bundle({ labels: ['bug'] }));
    expect(p.type).toBe('bug');
    expect(p.confidence).toBeGreaterThan(0.9);
    expect(p.source).toBe('label');
  });

  it('标签大小写与空格不敏感', () => {
    expect(inferTypePrior(bundle({ labels: [' Type: Bug '] })).type).toBe('bug');
  });

  it('无标签时用标题关键词，置信度较低', () => {
    const p = inferTypePrior(bundle({ title: 'App crashes on startup' }));
    expect(p.type).toBe('bug');
    expect(p.source).toBe('title');
    expect(p.confidence).toBeLessThan(0.9);
  });

  it('安全关键词优先于 bug', () => {
    expect(inferTypePrior(bundle({ title: 'XSS vulnerability in login' })).type).toBe('security');
  });

  it('中文关键词可识别功能建议', () => {
    expect(inferTypePrior(bundle({ title: '建议支持自定义快捷键' })).type).toBe('feature');
  });

  it('无任何线索时返回 other 且低置信', () => {
    const p = inferTypePrior(bundle({ title: 'zzz', body: 'zzz' }));
    expect(p.type).toBe('other');
    expect(p.source).toBe('none');
    expect(p.confidence).toBeLessThan(0.3);
  });
});

describe('buildEvidence 证据构建', () => {
  it('总是包含 issue 自身证据', () => {
    const ev = buildEvidence(bundle());
    expect(ev[0]?.kind).toBe('issue');
    expect(ev[0]?.url).toContain('/issues/7');
  });

  it('证据 id 唯一', () => {
    const ev = buildEvidence(
      bundle({
        labels: ['bug'],
        linkedPrs: [
          { number: 1, title: 'fix', state: 'MERGED' },
          { number: 2, title: 'fix2', state: 'OPEN' },
        ],
        codeowners: '# comment\nsrc/** @alice',
        templateFiles: ['bug.yml'],
      })
    );
    const ids = ev.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('关联 PR 最多取 3 条', () => {
    const prs = Array.from({ length: 6 }, (_, i) => ({
      number: i + 1,
      title: `pr${i}`,
      state: 'OPEN',
    }));
    const ev = buildEvidence(bundle({ linkedPrs: prs }));
    expect(ev.filter((e) => e.kind === 'pr')).toHaveLength(3);
  });

  it('CODEOWNERS 证据带首个有效行片段', () => {
    const ev = buildEvidence(bundle({ codeowners: '# header\nsrc/auth/** @alice\nlib/** @bob' }));
    const co = ev.find((e) => e.kind === 'codeowners');
    expect(co?.snippet).toBe('src/auth/** @alice');
  });

  it('无 CODEOWNERS 时不生成该证据', () => {
    const ev = buildEvidence(bundle({ codeowners: null }));
    expect(ev.some((e) => e.kind === 'codeowners')).toBe(false);
  });
});

describe('scoreQualityByRules 规则评分', () => {
  it('信息完整的正文得 100', () => {
    const body =
      '复现步骤：1. 打开应用 2. 点击按钮。环境：Node 22，Windows 11。预期：正常显示。实际：白屏。' +
      '这是一段足够长的描述文本用于通过长度检查，确保评分逻辑正确运行，' +
      '补充更多细节说明以便超过一百字的门槛，从而验证不触发长度扣分。';
    const q = scoreQualityByRules(body);
    expect(q.score).toBe(100);
    expect(q.gaps).toHaveLength(0);
  });

  it('正文过短扣 20 分', () => {
    const q = scoreQualityByRules('崩了');
    expect(q.deductions.some((d) => d.points === 20)).toBe(true);
    expect(q.score).toBeLessThan(100);
  });

  it('缺少复现步骤记为 blocking 缺口', () => {
    const body = '环境：Windows 11，版本 1.2.3。预期正常，实际异常。' + 'x'.repeat(120);
    const q = scoreQualityByRules(body);
    const gap = q.gaps.find((g) => g.field === '复现步骤');
    expect(gap?.severity).toBe('blocking');
  });

  it('分数下限为 0，不出现负数', () => {
    const q = scoreQualityByRules('');
    expect(q.score).toBeGreaterThanOrEqual(0);
  });

  it('每条扣分都带 reason', () => {
    const q = scoreQualityByRules('短');
    for (const d of q.deductions) {
      expect(d.reason.length).toBeGreaterThan(0);
      expect(d.points).toBeGreaterThan(0);
    }
  });
});
