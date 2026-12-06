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

  it('拒绝超过 3 个 label', () => {
    expect(FullJudgementSchema.safeParse({ ...valid, labels: ['a', 'b', 'c', 'd'] }).success).toBe(false);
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
