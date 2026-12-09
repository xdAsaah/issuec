import { describe, expect, it } from 'vitest';

import { FullJudgementSchema } from '../../src/background/model/schemas';
import { TRIAGE_SYSTEM } from '../../src/background/model/prompts';

describe('FullJudgementSchema', () => {
  const valid = {
    type: 'bug',
    typeConfidence: 0.9,
    typeRationale: '具体理由',
    qualityAdjustment: 0,
    qualityReason: '',
    semanticGaps: [],
    isLikelyAiGenerated: false,
    duplicates: [],
    owners: [],
    labels: [],
  };

  it('接受合法结构', () => {
    expect(FullJudgementSchema.safeParse(valid).success).toBe(true);
  });

  it('拒绝越界置信度', () => {
    expect(FullJudgementSchema.safeParse({ ...valid, typeConfidence: 1.5 }).success).toBe(false);
  });

  it('拒绝质量调整超出 ±10', () => {
    expect(FullJudgementSchema.safeParse({ ...valid, qualityAdjustment: 11 }).success).toBe(false);
    expect(FullJudgementSchema.safeParse({ ...valid, qualityAdjustment: -11 }).success).toBe(false);
  });

  it('拒绝未知类型', () => {
    expect(FullJudgementSchema.safeParse({ ...valid, type: 'nonsense' }).success).toBe(false);
  });

  it('拒绝超过 3 个重复候选', () => {
    const dup = Array.from({ length: 4 }, (_, i) => ({ number: i + 1, reason: 'r' }));
    expect(FullJudgementSchema.safeParse({ ...valid, duplicates: dup }).success).toBe(false);
  });

  it('拒绝超过 2 个负责人', () => {
    expect(FullJudgementSchema.safeParse({ ...valid, owners: ['a', 'b', 'c'] }).success).toBe(false);
  });

  // ADR-034：上限从「拒绝整条」改为「截断」。
  // 实测模型常给 4 个标签，原 .max(3) 会让这条 issue 完全没有结果。
  it('超过 3 个 label 时截断而非拒绝', () => {
    const parsed = FullJudgementSchema.parse({ ...valid, labels: ['a', 'b', 'c', 'd'] });
    expect(parsed.labels).toEqual(['a', 'b', 'c']);
  });

  // ADR-034：模型用 {"number":0,"reason":"无重复"} 表达「没有重复」，不应整条作废
  it('number 为 0 的重复占位项被丢弃而非拒绝', () => {
    const parsed = FullJudgementSchema.parse({
      ...valid,
      duplicates: [
        { number: 0, reason: '无重复' },
        { number: 12, reason: '同一问题' },
      ],
    });
    expect(parsed.duplicates).toEqual([{ number: 12, reason: '同一问题' }]);
  });

  it('接受新增的 severity / severityReason / oneLiner', () => {
    const parsed = FullJudgementSchema.parse({
      ...valid,
      severity: 'high',
      severityReason: '影响 5 处调用点',
      oneLiner: '超时后旧执行可能与重试重叠',
    });
    expect(parsed.severity).toBe('high');
    expect(parsed.oneLiner).toBe('超时后旧执行可能与重试重叠');
  });

  it('severity 缺省为 null（模型漏填时卡片仍可用）', () => {
    const parsed = FullJudgementSchema.parse(valid);
    expect(parsed.severity).toBeNull();
    expect(parsed.oneLiner).toBe('');
  });

  it('缺省字段有安全默认值', () => {
    const minimal = FullJudgementSchema.parse({
      type: 'bug',
      typeConfidence: 0.5,
      typeRationale: 'x',
      qualityAdjustment: 0,
    });
    expect(minimal.duplicates).toEqual([]);
    expect(minimal.owners).toEqual([]);
    expect(minimal.labels).toEqual([]);
    expect(minimal.isLikelyAiGenerated).toBe(false);
    expect(minimal.severity).toBeNull();
  });
});

describe('提示词模板（回归防护）', () => {
  // 这组断言来自一个真实缺陷：模板里写了字面量 0.0，
  // 小模型会直接把 0.0 当成答案，导致置信度恒为 0。
  it('JSON 模板不得包含会被照抄的数值字面量', () => {
    expect(TRIAGE_SYSTEM).not.toContain('"typeConfidence":0.0');
    expect(TRIAGE_SYSTEM).not.toContain('"qualityAdjustment":0');
    expect(TRIAGE_SYSTEM).not.toContain('"isLikelyAiGenerated":false');
  });

  it('模板使用占位符描述而非具体值', () => {
    expect(TRIAGE_SYSTEM).toContain('typeConfidence":<');
    expect(TRIAGE_SYSTEM).toContain('qualityAdjustment":<');
  });

  it('明确要求理由引用具体内容，禁止复述类型定义', () => {
    expect(TRIAGE_SYSTEM).toContain('禁止复述');
  });

  it('声明尖括号内是占位说明不要照抄', () => {
    expect(TRIAGE_SYSTEM).toContain('不要照抄');
  });
});
