import { describe, expect, it } from 'vitest';

import { FullJudgementSchema } from '../../src/background/model/schemas';
import {
  REPORT_SYSTEM,
  TRIAGE_LIGHT_SYSTEM,
  TRIAGE_SYSTEM,
} from '../../src/background/model/prompts';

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

describe('报告提示词（ADR-043 / ADR-044）', () => {
  // 这组断言全部来自 95 条真实输出的统计，不是凭空设想：
  // 每一条都对应一个实测缺陷，改坏时应当立刻失败。
  it('禁止照抄示例，避免严重度理由被模板污染', () => {
    // 实测 #348 / #375 / #191 的 severityReason 完全相同，
    // 因为旧版这里写了一个具体的「好例子」被逐字复用。
    expect(REPORT_SYSTEM).toContain('不要照抄本文中的任何示例');
  });

  it('severityReason 禁止空泛表述，句首句中都不行', () => {
    // 实测 69/94 以「影响…」开头；只禁开头不够——
    // #10 又出现「缺少保存提示，影响用户体验但无明确损坏」，把废话塞进了句子中间。
    expect(REPORT_SYSTEM).toContain('无论出现在句首还是句中');
    expect(REPORT_SYSTEM).toContain('「影响用户体验」「影响使用」');
  });

  it('severityReason 禁止「不影响核心功能」这类评价性结论', () => {
    expect(REPORT_SYSTEM).toContain('评价性结论');
    expect(REPORT_SYSTEM).toContain('用户要的是「影响什么」，不是「影响多大」');
  });

  it('类型判定不被疑问句带偏（security vs question）', () => {
    // 实测 #8「PAT 明文存在 storage.local，能否改用 storage.session」
    // 被判成 question，实际是 security：正文陈述了现状缺陷，不是求解释。
    expect(TRIAGE_SYSTEM).toContain('不要被疑问句带偏');
    expect(TRIAGE_SYSTEM).toContain('正文在说什么');
  });

  it('nextSteps 禁止以泛动词开头', () => {
    // 实测 52/226 以「检查/确认/验证/测试」开头
    expect(REPORT_SYSTEM).toContain('禁止以这些泛动词开头');
    expect(REPORT_SYSTEM).toContain('「检查」「确认」「验证」');
  });

  it('nextSteps 禁止 PR 类流程性废话', () => {
    expect(REPORT_SYSTEM).toContain('绝对禁止写「提交 PR」');
  });

  it('允许 nextSteps 为空，避免用废话凑满三条', () => {
    // 实测 #283 三条全是废话，就是因为「必须给三条」的隐含压力
    expect(REPORT_SYSTEM).toContain('就返回空数组');
  });

  it('summary 要求换说法，并给出自检方法', () => {
    expect(REPORT_SYSTEM).toContain('必须换一种说法');
    expect(REPORT_SYSTEM).toContain('大部分字词重合');
  });

  it('按 issue 类型区分根因写法（question/docs 不该硬诊断代码）', () => {
    expect(REPORT_SYSTEM).toContain('按类型决定根因该写什么');
    expect(REPORT_SYSTEM).toContain('不要强行诊断代码问题');
  });

  it('提示不要从 diff hunk 头抄行号', () => {
    // 实测 #386：@@ -23,7 +42,7 @@ 的 42 被当成了文件行号
    expect(REPORT_SYSTEM).toContain('hunk 头');
  });
});

describe('严重度档位在三条提示词间保持一致（ADR-044）', () => {
  // 同一个 issue 在列表页（轻量分诊）和详情页（报告）被判成两个档位，
  // 用户会觉得插件自相矛盾。三处必须引用同一份 rubric。
  const rubricSignals = [
    '数据丢失/损坏、安全漏洞、进程崩溃',
    '同一缺陷在 **2 处以上调用点**触发',
    '局部功能异常，有明确绕过办法',
    '体验瑕疵、文档问题、纯建议类',
  ];

  for (const [name, prompt] of [
    ['TRIAGE_SYSTEM', TRIAGE_SYSTEM],
    ['TRIAGE_LIGHT_SYSTEM', TRIAGE_LIGHT_SYSTEM],
    ['REPORT_SYSTEM', REPORT_SYSTEM],
  ] as const) {
    it(`${name} 包含完整四档锚点`, () => {
      for (const s of rubricSignals) expect(prompt).toContain(s);
    });
  }
});
