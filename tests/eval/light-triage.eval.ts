// 小样本验证（ADR-034）：轻量分诊是否真能减负。
//
// 列表页减负依赖「不点开就知道这条是什么事、哪条更急」，这完全由
// 轻量分诊输出的 severity / severityReason / oneLiner 决定（报告帮不上忙，
// 列表页根本不生成报告）。所以这里验证的是这三个字段本身的质量，
// 以及轻量路径比完整路径快多少。
//
// 验证点：
//   1. 一句话结论说得清、且不照抄标题（照抄等于没写）
//   2. 严重度有区分度（全给同一档 = 没在判断）
//   3. 严重度依据具体（不是「影响用户体验」这类空话）
//   4. 轻量 vs 完整的单条耗时对比
//
// 运行：pnpm vitest run --config vitest.eval.config.ts tests/eval/light-triage.eval.ts
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'vitest';

import { inferTypePrior } from '../../src/background/evidence/rules';
import { extractErrorSignals, extractPaths } from '../../src/background/evidence/similarity';
import { detectSpam } from '../../src/background/evidence/spam';
import { judgeIssue, judgeIssueLight } from '../../src/background/model/client';
import type { ModelConfig } from '../../src/shared/types';

interface RawIssue {
  number: number;
  title: string;
  body: string | null;
  labels: { name: string }[] | string[];
}

const ROOT = join(process.cwd(), 'spike');
const issues: RawIssue[] = JSON.parse(readFileSync(join(ROOT, 'data', 'issues.json'), 'utf8'));

const MODEL: ModelConfig = {
  provider: 'ollama',
  baseUrl: process.env.EVAL_BASE_URL ?? 'http://127.0.0.1:11434/v1',
  model: process.env.EVAL_MODEL ?? 'qwen2.5:7b',
  temperature: 0.2,
  maxTokens: 2000,
};

/** 分层样本：feature 无代码 / feature 有分支 / bug 有位置 / bug 中文 / 信息不足 / 推广 / 提问 / 并发 */
const PICKS = [325, 323, 348, 362, 269, 90, 177, 394];

const KEY = { owner: 'KKKKhazix', repo: 'agent-autoloop', number: 1 };

/** 仓库实际存在的 label（与生产一致，否则模型的标签选择不真实） */
const REPO_LABELS = [
  'bug', 'enhancement', 'question', 'documentation', 'good first issue',
  'help wanted', 'duplicate', 'invalid', 'wontfix', 'windows', 'macos', 'linux',
  'needs-repro', 'needs-info',
];

function labelNames(i: RawIssue): string[] {
  return (i.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name));
}

/** 最长公共子串占短串比例：判断一句话是否只是把标题换个说法 */
function overlapRatio(a: string, b: string): number {
  const x = a.replace(/\s/g, '');
  const y = b.replace(/\s/g, '');
  if (!x || !y) return 0;
  const short = x.length < y.length ? x : y;
  const long = x.length < y.length ? y : x;
  let best = 0;
  for (let i = 0; i < short.length; i++) {
    for (let j = i + 1; j <= short.length; j++) {
      const sub = short.slice(i, j);
      if (long.includes(sub) && sub.length > best) best = sub.length;
    }
  }
  return best / short.length;
}

/** 空话黑名单：换到任何 issue 上都成立 */
const VAGUE = /^(影响用户体验|影响使用|存在问题|存在缺陷|功能异常|需要修复)/;

describe('轻量分诊减负验证', () => {
  it('小样本 8 条', async () => {
    const rows: {
      number: number;
      title: string;
      type: string;
      severity: string | null;
      oneLiner: string;
      severityReason: string;
      isSpam: boolean;
      lightMs: number;
      fullMs: number;
      problems: string[];
    }[] = [];

    for (const num of PICKS) {
      const issue = issues.find((i) => i.number === num);
      if (!issue) continue;

      const body = issue.body ?? '';
      const issueText = `${issue.title}\n${body}`;
      const prior = inferTypePrior({
        key: { ...KEY, number: num },
        labels: labelNames(issue),
        title: issue.title,
      } as never);
      // 与生产一致地传真实垃圾信号：否则测的不是真实链路
      // （评测中 #90 推广贴会因 spamSignals 恒空而漏判，就是上一轮踩过的坑）
      const spam = detectSpam({
        key: { ...KEY, number: num },
        title: issue.title,
        body,
        labels: labelNames(issue),
      } as never);
      const localSignals = {
        typePrior: {
          type: prior.type,
          confidence: prior.confidence,
          source: prior.source,
          matched: prior.matched,
        },
        spamSignals: spam.signals,
        errorSignals: extractErrorSignals(issueText),
        paths: extractPaths(issueText),
      };

      // 轻量路径
      const t0 = Date.now();
      let light;
      try {
        light = await judgeIssueLight(MODEL, {
          title: issue.title,
          body,
          labels: labelNames(issue),
          localSignals,
        });
      } catch (e) {
        rows.push({
          number: num,
          title: issue.title,
          type: '',
          severity: null,
          oneLiner: '',
          severityReason: '',
          isSpam: false,
          lightMs: Date.now() - t0,
          fullMs: 0,
          problems: [`轻量调用失败：${e instanceof Error ? e.message : String(e)}`],
        });
        continue;
      }
      const lightMs = Date.now() - t0;

      // 完整路径（对照耗时，同时确认两套提示词互不干扰）
      const t1 = Date.now();
      let fullOk = true;
      try {
        await judgeIssue(MODEL, {
          title: issue.title,
          body,
          labels: labelNames(issue),
          commentExcerpts: [],
          knownGaps: [],
          duplicateCandidates: [],
          ownerCandidates: [],
          labelCandidates: REPO_LABELS,
          localSignals: { ...localSignals, identifiers: [] },
        });
      } catch {
        fullOk = false;
      }
      const fullMs = Date.now() - t1;

      const problems: string[] = [];
      if (!light.oneLiner) problems.push('无一句话结论');
      if (light.oneLiner && overlapRatio(light.oneLiner, issue.title) > 0.8) problems.push('一句话≈标题');
      if ([...light.oneLiner].length > 60) problems.push(`一句话过长(${[...light.oneLiner].length}字)`);
      if (!light.severityReason) problems.push('无严重度依据');
      else if (VAGUE.test(light.severityReason)) problems.push('严重度依据是空话');
      if (!fullOk) problems.push('完整路径失败');

      rows.push({
        number: num,
        title: issue.title,
        type: light.type,
        severity: light.severity,
        oneLiner: light.oneLiner,
        severityReason: light.severityReason,
        isSpam: light.isSpam,
        lightMs,
        fullMs,
        problems,
      });
    }

    writeFileSync(join(ROOT, 'light-triage-result.json'), JSON.stringify(rows, null, 2), 'utf8');

    const ok = rows.filter((r) => r.problems.length === 0);
    console.log(`\n\n============ 轻量分诊减负验证 ============`);
    console.log(`模型 ${MODEL.model}，${rows.length} 条，通过 ${ok.length}，问题 ${rows.length - ok.length}`);

    for (const r of rows) {
      console.log(`\n${'='.repeat(60)}`);
      console.log(
        `#${r.number} [${r.type}/${r.severity}] 轻量 ${r.lightMs}ms / 完整 ${r.fullMs}ms ${r.problems.length ? '❌ ' + r.problems.join('；') : '✅'}`
      );
      console.log(`标题：${r.title}`);
      console.log(`一句话：${r.oneLiner}`);
      console.log(`严重度依据：${r.severityReason}`);
      console.log(`isSpam：${r.isSpam}`);
    }

    const sevDist: Record<string, number> = {};
    for (const r of rows) sevDist[r.severity ?? 'null'] = (sevDist[r.severity ?? 'null'] ?? 0) + 1;
    console.log(`\n【严重度分布】`, JSON.stringify(sevDist));

    const sum = (f: (r: (typeof rows)[number]) => number) => rows.reduce((s, r) => s + f(r), 0);
    const lightTotal = sum((r) => r.lightMs);
    const fullTotal = sum((r) => r.fullMs);
    console.log(`【总耗时】轻量 ${(lightTotal / 1000).toFixed(1)}s  完整 ${(fullTotal / 1000).toFixed(1)}s`);
    console.log(`【单条均值】轻量 ${(lightTotal / rows.length).toFixed(0)}ms  完整 ${(fullTotal / rows.length).toFixed(0)}ms`);
    console.log('==========================================\n');
  }, 600_000);
});
