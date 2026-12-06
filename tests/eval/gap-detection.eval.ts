// G3 指标评测：信息缺口检测与人工判断的一致率。
//
// 标注标准（单标注者，本人逐条阅读正文后判断，可复核）：
// - 复现步骤：含可复现的具体信息——步骤、命令、最小样例、或明确的触发条件
// - 环境信息：含 OS / 运行时 / 版本号 / 提交号
// - 预期与实际：明确对比「应该怎样」与「实际怎样」，或明确指出错误行为
//
// 注意：这是**单标注者**的判断，存在主观性。它的价值不在绝对数字，
// 而在于暴露规则层的系统性偏差（见输出末尾的按字段分歧统计）。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { scoreQualityByRules } from '../../src/background/evidence/rules';

interface RawIssue {
  number: number;
  title: string;
  body: string | null;
}

/** 人工标注：true 表示该字段存在（不缺），false 表示缺失 */
interface Label {
  number: number;
  repro: boolean;
  env: boolean;
  expected: boolean;
  note: string;
}

const LABELS: Label[] = [
  { number: 348, repro: true, env: true, expected: false, note: '英文；有精确函数调用+实测输出+提交号；但只描述现象未对比应有行为' },
  { number: 269, repro: true, env: true, expected: true, note: '有触发条件+真实日志；对比了「已装好可用」与「一直报找不到」' },
  { number: 320, repro: true, env: false, expected: true, note: '有 custom-id-1 具体例子；对比了希望保留与实际被覆盖' },
  { number: 314, repro: false, env: false, expected: false, note: '仅一句话重复三遍，无任何信息' },
  { number: 104, repro: false, env: false, expected: false, note: '仅一句话诉求' },
  { number: 90, repro: false, env: false, expected: false, note: '推广类，无环境无复现无对比' },
  { number: 173, repro: true, env: true, expected: true, note: '设目录即失败，含环境与错误输出' },
  { number: 184, repro: false, env: true, expected: true, note: '改进诉求，无需复现；有版本与现状/期望对比' },
  { number: 232, repro: true, env: true, expected: true, note: '三段式齐全' },
  { number: 362, repro: true, env: true, expected: true, note: '三段式齐全' },
  { number: 21, repro: true, env: true, expected: true, note: '三段式齐全' },
  { number: 394, repro: true, env: true, expected: true, note: '三段式齐全' },
  { number: 162, repro: true, env: true, expected: true, note: '三段式齐全' },
  { number: 381, repro: true, env: true, expected: true, note: '三段式齐全，含预期与实际小节' },
  { number: 463, repro: true, env: true, expected: false, note: '有具体查询与环境；描述执行计划变化但未明确对比应有行为' },
  { number: 332, repro: true, env: false, expected: true, note: '英文；有具体 JSON 例子；对比了应能识别与实际不能' },
  { number: 285, repro: false, env: true, expected: false, note: '接入诉求，给了环境与接口信息，但非复现' },
  { number: 226, repro: true, env: false, expected: true, note: '描述了操作流程；对比了现状与希望' },
  { number: 253, repro: false, env: false, expected: false, note: '功能诉求' },
  { number: 175, repro: true, env: true, expected: true, note: '三段式齐全' },
];

const issues: RawIssue[] = JSON.parse(
  readFileSync(join(process.cwd(), 'spike', 'data', 'issues.json'), 'utf8')
);
const byNumber = new Map(issues.map((i) => [i.number, i]));

/** 规则层只输出「缺失项」；把缺失列表转成「存在性」布尔 */
function rulePresence(body: string): { repro: boolean; env: boolean; expected: boolean } {
  const gaps = scoreQualityByRules(body).gaps.map((g) => g.field);
  return {
    repro: !gaps.includes('复现步骤'),
    env: !gaps.includes('环境信息'),
    expected: !gaps.includes('预期与实际'),
  };
}

describe('G3 信息缺口检测一致率', () => {
  it('与人工判断的一致率', () => {
    const fields = ['repro', 'env', 'expected'] as const;
    const fieldName = { repro: '复现步骤', env: '环境信息', expected: '预期与实际' };

    let agree = 0;
    let total = 0;
    const misses: { number: number; field: string; human: boolean; rule: boolean; note: string }[] = [];
    const perField = new Map<string, { agree: number; total: number }>();

    for (const label of LABELS) {
      const issue = byNumber.get(label.number);
      if (!issue) continue;
      const rule = rulePresence(issue.body ?? '');

      for (const f of fields) {
        const h = label[f];
        const r = rule[f];
        total++;
        const stat = perField.get(fieldName[f]) ?? { agree: 0, total: 0 };
        stat.total++;
        if (h === r) {
          agree++;
          stat.agree++;
        } else {
          misses.push({ number: label.number, field: fieldName[f], human: h, rule: r, note: label.note });
        }
        perField.set(fieldName[f], stat);
      }
    }

    const rate = agree / total;

    console.log('\n===== G3 缺口检测一致率 =====');
    console.log(`样本 ${LABELS.length} 条 issue × 3 字段 = ${total} 个判断`);
    console.log(`一致 ${agree} / ${total} = ${(rate * 100).toFixed(1)}%`);
    console.log('\n按字段：');
    for (const [name, s] of perField) {
      console.log(`  ${name}  ${(s.agree / s.total * 100).toFixed(1)}%  (${s.agree}/${s.total})`);
    }

    if (misses.length) {
      console.log(`\n分歧 ${misses.length} 处（人工=true 表示人工认为存在，规则=false 表示规则判为缺失）：`);
      for (const m of misses) {
        console.log(
          `  #${m.number} [${m.field}] 人工=${m.human ? '存在' : '缺失'} 规则=${m.rule ? '存在' : '缺失'} — ${m.note}`
        );
      }
    }
    console.log('=============================\n');

    // PRD G3 目标：> 80%
    expect(rate).toBeGreaterThan(0.8);
  });
});
