// 报告 schema 的容错行为（ADR-029）。
//
// 核心教训：用 `.max()` 拒绝超出数量的输出，会把高质量报告整条作废。
// 实测 5 条「失败」样本全部是模型给了 6–10 个位置或 6 条下一步——
// 内容很好，只是超了我设的上限。改为截断后，这些样本全部可用。
import { describe, expect, it } from 'vitest';

import { extractJsonObject } from '../../src/background/model/client';
import { FullJudgementSchema, ReportJudgementSchema, normalizeIssueType } from '../../src/background/model/schemas';

describe('normalizeIssueType（ADR-033）', () => {
  it('label 名 enhancement 归一为 feature', () => {
    expect(normalizeIssueType('enhancement')).toBe('feature');
  });

  it('documentation 归一为 docs', () => {
    expect(normalizeIssueType('documentation')).toBe('docs');
  });

  it('defect 归一为 bug', () => {
    expect(normalizeIssueType('defect')).toBe('bug');
  });

  it('大小写不敏感', () => {
    expect(normalizeIssueType('ENHANCEMENT')).toBe('feature');
  });

  it('合法类型原样返回', () => {
    expect(normalizeIssueType('bug')).toBe('bug');
    expect(normalizeIssueType('feature')).toBe('feature');
  });

  it('未知值原样返回，交给 schema 拒绝', () => {
    expect(normalizeIssueType('乱写的')).toBe('乱写的');
  });

  it('非字符串原样返回', () => {
    expect(normalizeIssueType(123)).toBe(123);
    expect(normalizeIssueType(null)).toBe(null);
  });

  it('#325 回归：type=enhancement 能通过 schema', () => {
    const r = FullJudgementSchema.safeParse({
      type: 'enhancement',
      typeConfidence: 0.8,
      typeRationale: '用户希望增加轮数配置',
      isSpam: false,
      spamReason: '',
      semanticGaps: [],
      isLikelyAiGenerated: false,
      duplicates: [],
      owners: [],
      labels: ['enhancement'],
    });
    expect(r.success).toBe(true);
    expect(r.success && r.data.type).toBe('feature');
  });
});

describe('ReportJudgementSchema 截断而非拒绝', () => {
  const base = {
    summary: '摘要',
    rootCause: '根因',
    severity: 'high' as const,
    severityReason: '理由',
  };

  it('位置超过 5 个时截断，不报错', () => {
    const r = ReportJudgementSchema.safeParse({
      ...base,
      locations: ['a.ts:1', 'b.ts:2', 'c.ts:3', 'd.ts:4', 'e.ts:5', 'f.ts:6', 'g.ts:7'],
      nextSteps: ['一步'],
    });
    expect(r.success).toBe(true);
    expect(r.success && r.data.locations).toHaveLength(5);
    expect(r.success && r.data.locations[4]).toBe('e.ts:5');
  });

  it('下一步超过 3 条时截断，不报错', () => {
    const r = ReportJudgementSchema.safeParse({
      ...base,
      locations: [],
      nextSteps: ['一', '二', '三', '四', '五', '六'],
    });
    expect(r.success).toBe(true);
    expect(r.success && r.data.nextSteps).toHaveLength(3);
  });

  it('缺失 locations / nextSteps 时默认为空数组', () => {
    const r = ReportJudgementSchema.safeParse(base);
    expect(r.success).toBe(true);
    expect(r.success && r.data.locations).toEqual([]);
    expect(r.success && r.data.nextSteps).toEqual([]);
  });

  it('真正无效的内容仍被拒绝', () => {
    expect(
      ReportJudgementSchema.safeParse({ ...base, severity: 'unknown', locations: [], nextSteps: [] })
        .success
    ).toBe(false);
  });
});

describe('extractJsonObject 容错', () => {
  it('提取纯 JSON', () => {
    expect(extractJsonObject('{"a":1}')).toEqual({ a: 1 });
  });

  it('剥离 markdown 代码块', () => {
    expect(extractJsonObject('```json\n{"a":1}\n```')).toEqual({ a: 1 });
  });

  it('忽略前后噪声文字', () => {
    expect(extractJsonObject('好的，结果如下：{"a":1} 以上。')).toEqual({ a: 1 });
  });

  it('修复正则中的非法反斜杠转义（#232 回归）', () => {
    // 模型把 `command.split(/\s+/)` 原样写进 JSON 字符串，\s 不是合法 JSON 转义
    const broken =
      '{"summary":"路径切分","rootCause":"`command.split(/\\s+/)` 不处理引号","locations":[],"severity":"high","severityReason":"理由","nextSteps":[]}';
    const got = extractJsonObject(broken) as Record<string, unknown> | null;
    expect(got).not.toBeNull();
    expect(String(got?.rootCause)).toContain('command.split');
  });

  it('不破坏本来合法的转义', () => {
    const ok = '{"summary":"含\\n换行与\\"引号\\"","rootCause":"根因","locations":[],"severity":"high","severityReason":"理由","nextSteps":[]}';
    const got = extractJsonObject(ok) as Record<string, unknown> | null;
    expect(got).not.toBeNull();
    expect(String(got?.summary)).toContain('换行');
  });

  it('完全无法解析时返回 null', () => {
    expect(extractJsonObject('这不是 JSON')).toBeNull();
  });

  it('空字符串返回 null', () => {
    expect(extractJsonObject('')).toBeNull();
  });
});
