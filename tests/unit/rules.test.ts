import { describe, expect, it } from 'vitest';

import {
  buildEvidence,
  hasEnvSignal,
  hasExpectedActualSignal,
  inferTypePrior,
  scoreQualityByRules,
} from '../../src/background/evidence/rules';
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

describe('hasEnvSignal 提交引用识别', () => {
  it('识别「分支名 + 反引号 hash」（真实 issue #398 / #405 的写法）', () => {
    expect(hasEnvSignal('Measured on `upstream/main` `62feecc`, driving the kernel')).toBe(true);
  });

  it('识别独立反引号 hash', () => {
    expect(hasEnvSignal('详见 `62feecc` 这次提交')).toBe(true);
  });

  it('识别 main@hash 与 commit hash', () => {
    expect(hasEnvSignal('Reproduced on main@62feecc')).toBe(true);
    expect(hasEnvSignal('commit 62feecc')).toBe(true);
  });

  it('识别 OS 与语义化版本', () => {
    expect(hasEnvSignal('Windows 11')).toBe(true);
    expect(hasEnvSignal('升级到 v1.11.4 后出现')).toBe(true);
  });

  it('纯描述文本不误报', () => {
    expect(hasEnvSignal('这个功能很好用，希望能加一个开关')).toBe(false);
  });
});

describe('hasExpectedActualSignal 占位符防护', () => {
  it('「实际：待验证」不算已填写实际结果', () => {
    const body = '预期：标签被正确添加。\n实际：待验证。';
    expect(hasExpectedActualSignal(body)).toBe(false);
  });

  it('「实际：TBD / N/A / 待补充」同样不算', () => {
    for (const ph of ['TBD', 'N/A', '待补充', '未验证', '---', '...']) {
      expect(hasExpectedActualSignal(`预期：正常。\n实际：${ph}`)).toBe(false);
    }
  });

  it('填写了真实偏差时仍判定为已覆盖', () => {
    expect(hasExpectedActualSignal('预期：正常显示。\n实际：白屏且控制台报错')).toBe(true);
  });

  it('英文 actual: TBD 也视为未填写', () => {
    expect(hasExpectedActualSignal('Expected: works.\nActual: TBD')).toBe(false);
  });

  it('无「预期」但有强偏差措辞时仍成立', () => {
    expect(hasExpectedActualSignal('结果被报成 500，而不是 200')).toBe(true);
  });

  it('真实 issue #1 的正文不应因占位符拿到满分', () => {
    const body = `这是一条用于验证插件写操作链路的测试 issue。

复现步骤：
1. 打开插件侧边栏
2. 执行「添加标签」动作
3. 观察是否成功并出现撤销提示

环境：Windows 11，Node 24.14.1，agent-autoloop v1.11.4

预期：标签被正确添加，5 分钟内可撤销。
实际：待验证。`;
    const q = scoreQualityByRules(body);
    // 质量分已删除（ADR-028），改为断言缺口检测
    expect(q.gaps.some((g) => g.field === '预期与实际')).toBe(true);
  });
});

describe('scoreQualityByRules 信息缺口检测（ADR-028 已删除分数）', () => {
  it('信息完整的正文无缺口', () => {
    const body =
      '复现步骤：1. 打开应用 2. 点击按钮。环境：Node 22，Windows 11。预期：正常显示。实际：白屏。' +
      '这是一段足够长的描述文本用于通过长度检查，确保评分逻辑正确运行，' +
      '补充更多细节说明以便超过一百字的门槛，从而验证不触发长度扣分。';
    const q = scoreQualityByRules(body);
    expect(q.gaps).toHaveLength(0);
  });

  it('正文过短时缺三类信息', () => {
    const q = scoreQualityByRules('崩了');
    expect(q.gaps.length).toBeGreaterThan(0);
    expect(q.gaps.map((g) => g.field)).toEqual(
      expect.arrayContaining(['复现步骤', '环境信息', '预期与实际'])
    );
  });

  it('缺少复现步骤记为 blocking 缺口', () => {
    const body = '环境：Windows 11，版本 1.2.3。预期正常，实际异常。' + 'x'.repeat(120);
    const q = scoreQualityByRules(body);
    const gap = q.gaps.find((g) => g.field === '复现步骤');
    expect(gap?.severity).toBe('blocking');
  });

  it('空正文返回全部缺口，不抛错', () => {
    const q = scoreQualityByRules('');
    expect(q.gaps.length).toBeGreaterThan(0);
  });

  it('每个缺口都带可读描述', () => {
    const q = scoreQualityByRules('短');
    for (const g of q.gaps) {
      expect(g.description.length).toBeGreaterThan(0);
      expect(g.field.length).toBeGreaterThan(0);
    }
  });
});
