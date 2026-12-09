// 报告质量全量评测（ADR-029）。
//
// 目的：不再逐条人工判断，而是对基准集每一条 issue 生成报告，
// 用可自动化的规则给每个维度打分，再按维度聚合，定位链路中哪一步最弱。
//
// 评分维度（每个维度 0-1，可自动判定）：
//   summary    摘要：长度是否合理、是否照抄标题
//   rootCause  根因：是否「线索不足」、是否引用原文片段
//   locations  位置：编造率 = (模型给出 - 校验通过) / 模型给出
//   severity   严重度：分布是否集中（全给同一档说明没在区分）
//   nextSteps  下一步：废话率（「提交 PR」「测试一下」这类对任何 issue 都成立的话）
//
// 运行：pnpm vitest run --config vitest.eval.config.ts tests/eval/report-quality.eval.ts
// 需要本地 Ollama；模型通过 EVAL_MODEL 环境变量指定。
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'vitest';

import { resolveReportLocations } from '../../src/background/evidence/locations';
import { inferTypePrior } from '../../src/background/evidence/rules';
import { detectSpam } from '../../src/background/evidence/spam';
import { extractErrorSignals, extractPaths } from '../../src/background/evidence/similarity';
import { generateReport } from '../../src/background/model/client';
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
  model: process.env.EVAL_MODEL ?? 'qwen3:4b-instruct',
  temperature: 0.2,
  maxTokens: 2000,
};

const KEY = { owner: 'KKKKhazix', repo: 'agent-autoloop', number: 1 };

/** 废话模式：对任何 issue 都成立，没有信息量 */
const GENERIC_PATTERNS = [
  /提交\s*PR/i,
  /进行代码审查/,
  /测试一下/,
  /确认.*是否正确/,
  /验证.*是否/,
  /添加日志/,
  /更新文档/,
  /补充测试/,
  /检查是否/,
];

function isGeneric(step: string): boolean {
  return GENERIC_PATTERNS.some((re) => re.test(step));
}

interface Row {
  number: number;
  title: string;
  type: string;
  isSpamRule: boolean;
  ms: number;
  summary: string;
  rootCause: string;
  severity: string;
  severityReason: string;
  nextSteps: string[];
  rawLocations: string[];
  keptLocations: number;
  scores: {
    summary: number;
    rootCause: number;
    locations: number;
    nextSteps: number;
  };
  failed?: string;
}

function labelNames(i: RawIssue): string[] {
  return (i.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name));
}

describe('报告质量全量评测', () => {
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
        repoLabels: [],
        labelIds: {},
        openMilestones: [],
        milestoneIds: {},
      };
      const prior = inferTypePrior(bundle as never);
      const spam = detectSpam(bundle as never);

      const t0 = Date.now();
      let report;
      try {
        report = await generateReport(MODEL, {
          title: issue.title,
          body,
          type: prior.type,
          errorSignals: extractErrorSignals(issueText),
          paths: extractPaths(issueText),
        });
      } catch (e) {
        rows.push({
          number: issue.number,
          title: issue.title,
          type: prior.type,
          isSpamRule: spam.isSpam,
          ms: Date.now() - t0,
          summary: '',
          rootCause: '',
          severity: '',
          severityReason: '',
          nextSteps: [],
          rawLocations: [],
          keptLocations: 0,
          scores: { summary: 0, rootCause: 0, locations: 0, nextSteps: 0 },
          failed: e instanceof Error ? e.message : String(e),
        });
        continue;
      }
      const ms = Date.now() - t0;

      const kept = await resolveReportLocations(
        report.locations,
        `${report.rootCause}\n${report.nextSteps.join('\n')}`,
        { key: { ...KEY, number: issue.number }, token: 't', issueText, fetchFile: async () => null }
      );

      // ---- 打分 ----
      // summary：8–60 字为佳，过短或照抄标题得 0
      const sumLen = [...report.summary].length;
      const summaryScore =
        report.summary.includes(issue.title.slice(0, 12)) && sumLen > 40
          ? 0.3 // 照抄标题
          : sumLen >= 8 && sumLen <= 60
            ? 1
            : sumLen > 60
              ? 0.6
              : 0.4;

      // rootCause：「线索不足」是正确行为，给满分；否则看是否具体
      //
      // 诊断修正（ADR-029）：原规则只认「含 .ts/.json/反引号」，把
      // 「findProgram 仅在非交互式 shell 读取配置」「代码逻辑未区分已确认停止」
      // 这类合理根因判成 0.5。改为分级：
      //   1.0  引用了具体文件/标识符/报错，或明确「线索不足」
      //   0.8  提到了具体函数名/字段名/行为（如 findProgram、next_at）
      //   0.3  纯空泛（「配置未集中管理」「代码逻辑未正确处理」这类换谁都成立的话）
      const noClue = /线索不足/.test(report.rootCause);
      const citesConcrete =
        /\.(ts|js|json|py|go|rs|ps1|yml|yaml|md)\b/.test(report.rootCause) ||
        /`[^`]+`/.test(report.rootCause) ||
        extractErrorSignals(issueText).some((s) => report.rootCause.toLowerCase().includes(s));
      // 具体标识符：驼峰/下划线函数名、带引号的字段
      const hasIdentifier = /\b[a-z]+[A-Z]\w*|\b[a-z]+_[a-z_]+\b/.test(report.rootCause);
      // 空泛短语黑名单
      const isVague = /^(配置未集中管理|代码逻辑未正确处理|存在缺陷|缺少检查|功能需求|需求未被现有功能满足|现有.*不支持)/.test(
        report.rootCause.trim()
      );
      const rootCauseScore = noClue ? 1 : citesConcrete ? 1 : isVague ? 0.3 : hasIdentifier ? 0.8 : 0.6;

      // locations：编造率。模型没给位置且原文也没位置 = 满分；给了但被丢 = 扣分
      const given = report.locations.length;
      const locationsScore = given === 0 ? 1 : kept.length / given;

      // nextSteps：废话率。全部废话得 0，一半得 0.5
      const genericCount = report.nextSteps.filter(isGeneric).length;
      const nextStepsScore =
        report.nextSteps.length === 0 ? 0.5 : 1 - genericCount / report.nextSteps.length;

      rows.push({
        number: issue.number,
        title: issue.title,
        type: prior.type,
        isSpamRule: spam.isSpam,
        ms,
        summary: report.summary,
        rootCause: report.rootCause,
        severity: report.severity,
        severityReason: report.severityReason,
        nextSteps: report.nextSteps,
        rawLocations: report.locations,
        keptLocations: kept.length,
        scores: {
          summary: summaryScore,
          rootCause: rootCauseScore,
          locations: locationsScore,
          nextSteps: nextStepsScore,
        },
      });
    }

    writeFileSync(join(ROOT, 'report-quality-result.json'), JSON.stringify(rows, null, 2), 'utf8');

    // ---- 聚合 ----
    const ok = rows.filter((r) => !r.failed);
    const avg = (f: (r: Row) => number) =>
      ok.length ? ok.reduce((s, r) => s + f(r), 0) / ok.length : 0;

    console.log(`\n\n================ 报告质量评测 ================`);
    console.log(`模型 ${MODEL.model}，${rows.length} 条，成功 ${ok.length}，失败 ${rows.length - ok.length}`);

    console.log(`\n【维度均分】（1.0 为满分）`);
    console.log(`  summary    ${avg((r) => r.scores.summary).toFixed(3)}`);
    console.log(`  rootCause  ${avg((r) => r.scores.rootCause).toFixed(3)}`);
    console.log(`  locations  ${avg((r) => r.scores.locations).toFixed(3)}`);
    console.log(`  nextSteps  ${avg((r) => r.scores.nextSteps).toFixed(3)}`);

    // 严重度分布
    const sevDist: Record<string, number> = {};
    for (const r of ok) sevDist[r.severity] = (sevDist[r.severity] ?? 0) + 1;
    console.log(`\n【严重度分布】`, JSON.stringify(sevDist));

    // 类型分布（规则先验）
    const typeDist: Record<string, number> = {};
    for (const r of ok) typeDist[r.type] = (typeDist[r.type] ?? 0) + 1;
    console.log(`【类型分布（规则先验）】`, JSON.stringify(typeDist));

    // 位置编造
    const withLoc = ok.filter((r) => r.rawLocations.length > 0);
    const totalGiven = withLoc.reduce((s, r) => s + r.rawLocations.length, 0);
    const totalKept = withLoc.reduce((s, r) => s + r.keptLocations, 0);
    console.log(`\n【位置】${withLoc.length} 条给了位置，共 ${totalGiven} 个，校验通过 ${totalKept} 个`);
    console.log(`  编造率 ${(((totalGiven - totalKept) / Math.max(totalGiven, 1)) * 100).toFixed(1)}%`);

    // 线索不足占比
    const noClueRows = ok.filter((r) => /线索不足/.test(r.rootCause));
    console.log(`\n【根因】「线索不足」${noClueRows.length} 条 (${((noClueRows.length / ok.length) * 100).toFixed(1)}%)`);

    // 废话 top
    const genericRows = ok
      .map((r) => ({ r, g: r.nextSteps.filter(isGeneric).length, t: r.nextSteps.length }))
      .filter((x) => x.t > 0 && x.g === x.t);
    console.log(`\n【下一步】全部为废话的 ${genericRows.length} 条`);
    for (const x of genericRows.slice(0, 8)) {
      console.log(`  #${x.r.number} ${x.r.title.slice(0, 40)}`);
    }

    // 耗时
    const times = ok.map((r) => r.ms).sort((a, b) => a - b);
    const at = (p: number) => times[Math.floor((times.length - 1) * p)] ?? 0;
    console.log(`\n【耗时】p50 ${(at(0.5) / 1000).toFixed(1)}s  p90 ${(at(0.9) / 1000).toFixed(1)}s  max ${(at(1) / 1000).toFixed(1)}s`);

    // 失败样本
    const failed = rows.filter((r) => r.failed);
    if (failed.length) {
      console.log(`\n【失败样本】`);
      for (const f of failed.slice(0, 5)) console.log(`  #${f.number} ${f.failed}`);
    }

    console.log('=============================================\n');
  }, 1_800_000);
});
