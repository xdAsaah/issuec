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
import {
  extractCodeIdentifiers,
  extractErrorSignals,
  extractPaths,
  extractProposedSolution,
} from '../../src/background/evidence/similarity';
import { generateReport } from '../../src/background/model/client';
import { isTitleRestatement } from '../../src/shared/taskcard';
import type { ModelConfig } from '../../src/shared/types';

interface RawIssue {
  number: number;
  title: string;
  body: string | null;
  labels: { name: string }[] | string[];
  /** 真实状态（ADR-044）：生产链路已按状态跳过报告，评测也要如实反映 */
  state?: string;
}

const ROOT = join(process.cwd(), 'spike');
const allIssues: RawIssue[] = JSON.parse(readFileSync(join(ROOT, 'data', 'issues.json'), 'utf8'));

// 分层小样本（EVAL_ONLY=269,42,191）：
// 全量 95 条要跑十几分钟，改完提示词先挑已知有问题的样本确认有效，
// 确认后再全量跑，避免每改一句提示词就付一次全量代价。
const only = (process.env.EVAL_ONLY ?? '')
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n) && n > 0);
const issues = only.length ? allIssues.filter((i) => only.includes(i.number)) : allIssues;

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
  /提\s*(一个)?\s*PR/i,
  /合并\s*(修复)?\s*PR/i,
  /审查并合并/,
  /进行代码审查/,
  /测试一下/,
  /添加测试用例/,
  /补充测试/,
  /验证.*是否/,
  /确认.*是否正确/,
  /确保.*符合预期/,
  /添加日志/,
  /更新文档/,
  /更新.*文档/,
  /检查是否/,
];

function isGeneric(step: string): boolean {
  // 带具体文件路径/行号的步骤不算废话——「验证 worker/agents.ts:92 是否修复」
  // 虽然句式模板化，但它指向了具体位置，用户照着能做事（ADR-043 修正）。
  if (/[\w./-]+\.[a-z]{1,6}(?::\d+)?/i.test(step) || /第\s*\d+\s*行|:\d+/.test(step)) return false;
  return GENERIC_PATTERNS.some((re) => re.test(step));
}

/**
 * 摘要是否只是标题的复述（ADR-043）。
 *
 * 直接复用产品代码里的判据，而不是在评测里再写一份——
 * 两份实现必然漂移，那时评测就会和用户看到的效果对不上。
 */
function copiesTitle(summary: string, title: string): boolean {
  return isTitleRestatement(summary, title);
}

/** 严重度理由是否空泛（换到任何 issue 都成立） */
const VAGUE_REASON_RE = /^(影响用户体验|影响使用|存在问题|需要修复|影响功能|可能导致问题|影响正常运行)/;

function isVagueReason(reason: string): boolean {
  return [...reason.trim()].length < 12 || VAGUE_REASON_RE.test(reason.trim());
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
    severity: number;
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
          // 与生产链路保持一致（ADR-044）：此前评测漏传这三项，
          // 测出来的效果比线上更差，属于「评测失真」。
          identifiers: extractCodeIdentifiers(issueText),
          proposedSolution: extractProposedSolution(issueText),
          state: issue.state === 'CLOSED' ? 'closed' : issue.state === 'OPEN' ? 'open' : 'unknown',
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
          scores: { summary: 0, rootCause: 0, locations: 0, severity: 0, nextSteps: 0 },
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
      // summary：8–60 字为佳；复述标题得 0（ADR-043 收紧）
      const sumLen = [...report.summary].length;
      const summaryScore = copiesTitle(report.summary, issue.title)
        ? 0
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

      // severity：理由必须具体（ADR-043）。空泛理由 = 没在判断，0 分
      const severityScore = isVagueReason(report.severityReason) ? 0 : 1;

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
          severity: severityScore,
          nextSteps: nextStepsScore,
        },
      });
    }

    // 小样本单独落盘，避免覆盖 95 条的全量基线
    const outName = only.length ? 'report-quality-sample.json' : 'report-quality-result.json';
    writeFileSync(join(ROOT, outName), JSON.stringify(rows, null, 2), 'utf8');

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
    console.log(`  severity   ${avg((r) => r.scores.severity).toFixed(3)}`);
    console.log(`  nextSteps  ${avg((r) => r.scores.nextSteps).toFixed(3)}`);

    // 逐条明细（小样本时最关键：分数会掩盖具体文本）
    if (only.length) {
      console.log(`\n【逐条明细】`);
      for (const r of ok) {
        console.log(`\n#${r.number} ${r.title.slice(0, 50)}`);
        console.log(`  summary  [${r.scores.summary}] ${r.summary}`);
        console.log(`  severity [${r.scores.severity}] ${r.severity} — ${r.severityReason}`);
        console.log(`  nextSteps [${r.scores.nextSteps}]`);
        for (const s of r.nextSteps) console.log(`    ${isGeneric(s) ? '❌' : '✅'} ${s}`);
      }
    }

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

    // 摘要复述标题
    const copyRows = ok.filter((r) => copiesTitle(r.summary, r.title));
    console.log(`\n【摘要】复述标题 ${copyRows.length} 条 (${((copyRows.length / ok.length) * 100).toFixed(1)}%)`);
    for (const r of copyRows.slice(0, 8)) console.log(`  #${r.number} ${r.summary}`);

    // 严重度理由空泛
    const vagueRows = ok.filter((r) => isVagueReason(r.severityReason));
    console.log(`\n【严重度】空泛理由 ${vagueRows.length} 条 (${((vagueRows.length / ok.length) * 100).toFixed(1)}%)`);
    for (const r of vagueRows.slice(0, 8)) console.log(`  #${r.number} [${r.severity}] ${r.severityReason}`);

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
