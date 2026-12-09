// 分诊输出质量评测（ADR-030）。
//
// 目标：issue 减负。评测对象不再只是「报告」，而是用户真正会用的三样东西：
//   1. 类型判定（对/错）
//   2. 标签建议（是否有用、是否只给了 1 个、是否错过明显标签）
//   3. 动作建议（负责人/里程碑是否合理）
//   4. 摘要（能否 5 秒看懂）
//
// 关键限制：基准集 95 条中只有 10 条带真实 label，且只有 bug/enhancement 两种。
// 无法做有监督评测。因此改用**规则化质量检查**：不判断「对不对」，
// 而判断「有没有明显缺陷」——这恰恰是当前最需要发现的。
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'vitest';

import { filterImplausibleLabels } from '../../src/background/evidence/actions';
import { inferTypePrior } from '../../src/background/evidence/rules';
import { extractErrorSignals, extractPaths } from '../../src/background/evidence/similarity';
import { judgeIssue } from '../../src/background/model/client';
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

const KEY = { owner: 'KKKKhazix', repo: 'agent-autoloop', number: 1 };

/** 该仓库实际存在的 label（来自基准数据的并集 + GitHub 默认集） */
const REPO_LABELS = [
  'bug',
  'enhancement',
  'question',
  'documentation',
  'good first issue',
  'help wanted',
  'duplicate',
  'invalid',
  'wontfix',
  'windows',
  'macos',
  'linux',
  'needs-repro',
  'needs-info',
];

function labelNames(i: RawIssue): string[] {
  return (i.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name));
}

interface Row {
  number: number;
  title: string;
  priorType: string;
  modelType: string;
  typeConfidence: number;
  isSpam: boolean;
  labels: string[];
  owners: string[];
  /** 真实已有的 label，用于对照 */
  realLabels: string[];
  summary: string;
  ms: number;
  issues: string[]; // 发现的问题
  failed?: string;
}

describe('分诊输出质量评测', () => {
  it(`跑 ${issues.length} 条`, async () => {
    const rows: Row[] = [];

    for (const issue of issues) {
      const body = issue.body ?? '';
      const issueText = `${issue.title}\n${body}`;
      const bundle = {
        key: { ...KEY, number: issue.number },
        nodeId: '',
        title: issue.title,
        body,
        state: 'OPEN',
        author: null,
        labels: labelNames(issue),
        assignees: [],
        milestone: null,
        comments: [],
        linkedPrs: [],
        codeowners: null,
        templateFiles: [],
        repoLabels: REPO_LABELS,
        labelIds: {},
        openMilestones: [],
        milestoneIds: {},
      };
      const prior = inferTypePrior(bundle as never);
      const t0 = Date.now();

      let judgement;
      try {
        judgement = await judgeIssue(MODEL, {
          title: issue.title,
          body,
          labels: labelNames(issue),
          commentExcerpts: [],
          knownGaps: [],
          duplicateCandidates: [],
          ownerCandidates: [],
          labelCandidates: REPO_LABELS,
          localSignals: {
            typePrior: {
              type: prior.type,
              confidence: prior.confidence,
              source: prior.source,
              matched: prior.matched,
            },
            spamSignals: [],
            errorSignals: extractErrorSignals(issueText),
            paths: extractPaths(issueText),
            identifiers: [],
          },
        });
      } catch (e) {
        rows.push({
          number: issue.number,
          title: issue.title,
          priorType: prior.type,
          modelType: '',
          typeConfidence: 0,
          isSpam: false,
          labels: [],
          owners: [],
          realLabels: labelNames(issue),
          summary: '',
          ms: Date.now() - t0,
          issues: [],
          failed: e instanceof Error ? e.message : String(e),
        });
        continue;
      }
      const ms = Date.now() - t0;

      // ---- 缺陷检测 ----
      const found: string[] = [];
      // 走生产同款校验层（ADR-030）：评测必须测用户真实看到的标签，
      // 否则测的是「模型想给什么」，而不是「链路实际输出什么」。
      const { kept: modelLabels } = filterImplausibleLabels(judgement.labels ?? [], issueText);

      // 缺陷 1：bug 类型标签过少（feature/question 只需 1 个类型标签，不算缺陷）
      // ADR-030 修正：原规则把「仅 1 个标签」一律算缺陷，误报 20 条——
      // 其中全是 feature/question 请求，给 1 个 enhancement/question 本就正确。
      if (judgement.type === 'bug' && modelLabels.length === 1) {
        found.push('bug 仅 1 个标签');
      }
      // 缺陷 2：完全没给标签（推广贴除外）
      if (modelLabels.length === 0 && !judgement.isSpam) found.push('无标签建议');
      // 缺陷 3：标签与类型不一致（如判 bug 却只给 enhancement）
      const bugLike = /bug|defect/.test(modelLabels.join(' ').toLowerCase());
      if (judgement.type === 'bug' && modelLabels.length > 0 && !bugLike) {
        found.push(`类型 bug 但标签无 bug（${modelLabels.join(',')}）`);
      }
      // 缺陷 4：标签不在仓库已有集合里（会失败）
      for (const l of modelLabels) {
        if (!REPO_LABELS.some((r) => r.toLowerCase() === l.toLowerCase())) {
          found.push(`标签不在仓库：${l}`);
        }
      }
      // 缺陷 5：**问题发生在** Windows 但没给平台标签
      // ADR-030 修正：原规则只要正文出现 Windows 就算缺陷，误报 7 条——
      // 多数只是顺带列举支持平台（如「支持 Windows/macOS/Linux」）。
      // 改为：Windows 出现在标题，或正文提及 ≥2 次，才算「问题发生在该平台」。
      const text = `${issue.title}\n${body}`;
      const winInTitle = /Windows|win32/i.test(issue.title);
      const winCount = (text.match(/Windows|win32/gi) ?? []).length;
      if ((winInTitle || winCount >= 2) && !modelLabels.some((l) => /windows/i.test(l))) {
        found.push('问题在 Windows 但无平台标签');
      }
      // 缺陷 6：信息严重缺失却未建议 needs-info
      const gaps = judgement.semanticGaps ?? [];
      if (gaps.length >= 2 && !modelLabels.some((l) => /needs|info|repro/i.test(l))) {
        found.push('缺 2+ 信息但未建议 needs-info');
      }

      rows.push({
        number: issue.number,
        title: issue.title,
        priorType: prior.type,
        modelType: judgement.type,
        typeConfidence: judgement.typeConfidence,
        isSpam: judgement.isSpam,
        labels: modelLabels,
        owners: judgement.owners ?? [],
        realLabels: labelNames(issue),
        summary: judgement.typeRationale,
        ms,
        issues: found,
      });
    }

    writeFileSync(join(ROOT, 'triage-quality-result.json'), JSON.stringify(rows, null, 2), 'utf8');

    const ok = rows.filter((r) => !r.failed);
    const n = ok.length;

    console.log(`\n\n================ 分诊输出质量 ================`);
    console.log(`模型 ${MODEL.model}，${rows.length} 条，成功 ${n}，失败 ${rows.length - n}`);

    // 类型分布对比
    const typeDist: Record<string, number> = {};
    for (const r of ok) typeDist[r.modelType] = (typeDist[r.modelType] ?? 0) + 1;
    console.log(`\n【模型类型分布】`, JSON.stringify(typeDist));
    const priorDist: Record<string, number> = {};
    for (const r of ok) priorDist[r.priorType] = (priorDist[r.priorType] ?? 0) + 1;
    console.log(`【规则先验分布】`, JSON.stringify(priorDist));

    // 标签数量分布
    const labelCount: Record<number, number> = {};
    for (const r of ok) labelCount[r.labels.length] = (labelCount[r.labels.length] ?? 0) + 1;
    console.log(`\n【每条给几个标签】`, JSON.stringify(labelCount));

    // 缺陷统计
    const issueStats: Record<string, number> = {};
    for (const r of ok) {
      for (const i of r.issues) {
        const key = i.replace(/（.*）/, '').replace(/：.*/, '');
        issueStats[key] = (issueStats[key] ?? 0) + 1;
      }
    }
    console.log(`\n【缺陷统计】（共 ${ok.filter((r) => r.issues.length).length} 条有问题）`);
    for (const [k, v] of Object.entries(issueStats).sort((a, b) => b[1] - a[1])) {
      console.log(`  ${k.padEnd(24)} ${v} 条 (${((v / n) * 100).toFixed(1)}%)`);
    }

    // 有真实 label 的 10 条对照
    console.log(`\n【有真实 label 的样本对照】`);
    for (const r of ok.filter((x) => x.realLabels.length > 0)) {
      console.log(
        `  #${r.number} 真实[${r.realLabels.join(',')}] → 模型[${r.labels.join(',')}] 类型=${r.modelType}`
      );
    }

    // 标签实际取值分布
    const labelFreq: Record<string, number> = {};
    for (const r of ok) for (const l of r.labels) labelFreq[l] = (labelFreq[l] ?? 0) + 1;
    console.log(`\n【标签实际取值分布】`);
    for (const [k, v] of Object.entries(labelFreq).sort((a, b) => b[1] - a[1])) {
      console.log(`  ${k.padEnd(20)} ${v} 条`);
    }

    const times = ok.map((r) => r.ms).sort((a, b) => a - b);
    const at = (p: number) => times[Math.floor((times.length - 1) * p)] ?? 0;
    console.log(`\n【耗时】p50 ${(at(0.5) / 1000).toFixed(1)}s  p90 ${(at(0.9) / 1000).toFixed(1)}s`);
    console.log('==============================================\n');
  }, 1_800_000);
});
