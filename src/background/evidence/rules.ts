// 规则层：在模型之前先跑，产出「先验」与「证据」（ADR-008 的顺序保证）。
//
// 纯函数，无网络、无存储，可完整单测。
import { QUALITY_DEDUCTIONS, BODY_MIN_LENGTH } from '@shared/constants';
import type {
  Evidence,
  GapItem,
  IssueType,
  Quality,
  QualityDeduction,
} from '@shared/types';

import type { IssueBundle } from '../github/types';

// ---------- 类型先验 ----------

/** 标签 → 类型的确定性映射，命中即可高置信判断，无需模型 */
const LABEL_TYPE_MAP: Record<string, IssueType> = {
  bug: 'bug',
  'type: bug': 'bug',
  defect: 'bug',
  enhancement: 'feature',
  feature: 'feature',
  'feature request': 'feature',
  question: 'question',
  'help wanted': 'question',
  documentation: 'docs',
  docs: 'docs',
  security: 'security',
};

/**
 * 标题关键词兜底，只在无标签命中时使用。
 *
 * 分两套正则的原因：`\b` 在 JS 中基于 \w（ASCII），对中文字符不成立，
 * 「建议支持…」这类标题用 \b 包裹会完全失配。因此中文单独一组，不加边界。
 * 英文侧用 `\w*` 容忍词形变化（crash / crashes / crashed）。
 */
const TITLE_HINTS: { re: RegExp; type: IssueType }[] = [
  { re: /\b(security|vulnerab\w*|cve|xss|csrf|injection)\b/i, type: 'security' },
  { re: /\b(crash\w*|error\w*|exception\w*|bug\w*|broken|fail\w*|panic\w*|regression)\b/i, type: 'bug' },
  { re: /\b(feature\w*|request\w*|support\w*|enhancement\w*|add)\b/i, type: 'feature' },
  { re: /\b(docs?|documentation|readme|typo)\b/i, type: 'docs' },
  { re: /\b(how|why|question)\b|\?/i, type: 'question' },
  // 中文关键词（无词边界）
  { re: /(安全|漏洞|注入)/, type: 'security' },
  { re: /(崩溃|报错|异常|失败|闪退|错误)/, type: 'bug' },
  { re: /(建议|希望|支持|能否|可以加|功能)/, type: 'feature' },
  { re: /(文档|说明|错别字)/, type: 'docs' },
  { re: /(请问|怎么|为什么|如何|是否)/, type: 'question' },
];

export interface TypePrior {
  type: IssueType;
  confidence: number;
  /** 来源说明，用于向用户解释「为什么这么判」 */
  source: 'label' | 'title' | 'none';
  matched: string | null;
}

/** 规则先验：标签优先，其次标题关键词，都没有则 other/低置信 */
export function inferTypePrior(bundle: IssueBundle): TypePrior {
  for (const label of bundle.labels) {
    const hit = LABEL_TYPE_MAP[label.trim().toLowerCase()];
    if (hit) return { type: hit, confidence: 0.95, source: 'label', matched: label };
  }
  for (const hint of TITLE_HINTS) {
    const m = bundle.title.match(hint.re);
    if (m) return { type: hint.type, confidence: 0.6, source: 'title', matched: m[0] };
  }
  return { type: 'other', confidence: 0.2, source: 'none', matched: null };
}

// ---------- 证据构建 ----------

/**
 * 证据必须可点击、可追溯（SPEC §2.1 铁律 2）。
 * 只收集真实存在的来源，不生成推测性证据。
 */
export function buildEvidence(bundle: IssueBundle): Evidence[] {
  const base = `https://github.com/${bundle.key.owner}/${bundle.key.repo}`;
  const out: Evidence[] = [];

  out.push({
    id: `issue-${bundle.key.number}`,
    kind: 'issue',
    label: `#${bundle.key.number} ${bundle.title}`.slice(0, 120),
    url: `${base}/issues/${bundle.key.number}`,
    snippet: bundle.body.slice(0, 200) || undefined,
  });

  if (bundle.labels.length) {
    out.push({
      id: 'labels',
      kind: 'comment',
      label: `现有标签：${bundle.labels.join(', ')}`,
      url: `${base}/labels`,
    });
  }

  for (const pr of bundle.linkedPrs.slice(0, 3)) {
    out.push({
      id: `pr-${pr.number}`,
      kind: 'pr',
      label: `关联 PR #${pr.number} ${pr.title}`.slice(0, 120),
      url: `${base}/pull/${pr.number}`,
    });
  }

  if (bundle.codeowners) {
    const firstOwnerLine = bundle.codeowners
      .split('\n')
      .find((l) => l.trim() && !l.trim().startsWith('#'));
    out.push({
      id: 'codeowners',
      kind: 'codeowners',
      label: '仓库 CODEOWNERS',
      url: `${base}/blob/HEAD/.github/CODEOWNERS`,
      snippet: firstOwnerLine?.trim(),
    });
  }

  if (bundle.templateFiles.length) {
    out.push({
      id: 'template',
      kind: 'template',
      label: `issue 模板：${bundle.templateFiles.slice(0, 3).join(', ')}`,
      url: `${base}/tree/HEAD/.github/ISSUE_TEMPLATE`,
    });
  }

  return out;
}

// ---------- 质量评分（规则部分） ----------

/**
 * 字段存在性检测。
 *
 * 不用「是否出现某关键词」判断——M1.4 实测这样做只有 70% 一致率，
 * 两类系统性错误：
 *   1. 英文 issue 用 "What happens" 而非「复现步骤」，关键词失配
 *   2. 「版本」「系统」等泛词在推广文案里也会出现，造成误报
 * 改为检测**结构化证据**：标题层级、编号步骤、文件行号、OS 名、版本号、提交号。
 */

/** 复现信号：章节标题、编号步骤、文件行号、具体举例 */
export function hasReproSignal(body: string): boolean {
  // 章节标题（中英）
  if (/(复现|重现|最小复现|现象|reproduc|steps to reproduce|what happens|concretely)/i.test(body)) {
    return true;
  }
  // 至少两步的编号列表
  const steps = body.match(/^\s*\d+[.、)]\s+\S/gm);
  if (steps && steps.length >= 2) return true;
  // 精确的代码位置引用，如 worker/agents.ts:92
  if (/[\w./-]+\.(?:ts|js|tsx|jsx|py|go|rs|java|md|json|yml|yaml|sh):\d+/.test(body)) return true;
  // 具体举例（例如/比如/for example）
  if (/(例如|比如|for example|e\.g\.)/i.test(body)) return true;
  return false;
}
/** 环境信号：OS 名、语义化版本号、运行时+版本、提交号 */
export function hasEnvSignal(body: string): boolean {
  if (/\b(windows|macos|mac os|linux|debian|ubuntu|centos|fedora|alpine|wsl|darwin)\b/i.test(body)) {
    return true;
  }
  // v1.6.3 这类带 v 前缀的版本号（不带前缀的 88.78 ms 不算）
  if (/\bv\d+\.\d+(?:\.\d+)?\b/i.test(body)) return true;
  // 运行时名紧跟版本号，如 Node.js v24.22.1
  if (/\b(node(?:\.js)?|npm|pnpm|yarn|python|go|rust|java|deno|bun|sqlite)\b[^\n]{0,12}?v?\d+\.\d+/i.test(body)) {
    return true;
  }
  // 提交号：commit/提交/main@/at `hash`
  if (/(commit|提交|main@|\bat\s+`)[^\n]{0,4}[0-9a-f]{7,40}/i.test(body)) return true;
  // 分支名 + 空格 + 反引号 hash，如 `upstream/main` `62feecc`
  // （真实 issue #398 / #405 的写法，原规则漏判导致环境信息被误报为缺失）
  if (/`[^`\n]{1,40}(?:main|master|develop|release[^`\n]*)`\s*`[0-9a-f]{7,40}`/i.test(body)) return true;
  // 独立成段的反引号 hash：`62feecc`（7-40 位十六进制，且前后不是单词字符）
  if (/(?<![\w])`[0-9a-f]{7,40}`(?![\w])/i.test(body)) return true;
  return false;
}

/**
 * 预期与实际信号：需要「期望」与「偏差」两侧同时出现，
 * 或出现明确的偏差措辞（报成/误报/仍会/却/instead of）。
 *
 * 两处易错点（均由真实 issue 暴露）：
 * 1. 单靠「实际」一词会把「没有实际跑一轮」这类误判为已覆盖；
 * 2. 「实际：待验证 / TBD / N/A」是占位符而非真实结果——若只匹配关键词，
 *    这类未填写的模板会被判为「信息完整」，导致质量分虚高。
 *    因此先剥离占位符，再判断偏差侧是否还有实质内容。
 */
export function hasExpectedActualSignal(body: string): boolean {
  const expect = /(预期|期望|应该|本应|希望|建议|想要|expected|should|want)/i.test(body);
  if (!expect) {
    return /(报成|误报|误判|仍会|仍未|却|反而|instead of|wrongly|incorrectly|failed to)/i.test(body);
  }

  // 取「实际 / actual / currently」之后的一段文本，检查是否只是占位符
  const deviationSection = body.match(
    /(?:实际|actual|currently|现在|目前)[:：]?\s*([^\n]{0,40})/i
  )?.[1];

  if (deviationSection !== undefined && isPlaceholder(deviationSection)) {
    // 偏差侧是占位符 → 视为「实际结果未填写」
    return false;
  }

  return /(实际|现在|当前|目前|但是|但|却|然而|仍然|仍|反而|只有|actual|instead|currently)/i.test(body)
    || /(报成|误报|误判|仍会|仍未|却|反而|instead of|wrongly|incorrectly|failed to)/i.test(body);
}

/** 占位符判定：这些词说明字段只是模板残留，没有真实内容 */
function isPlaceholder(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  return /^(待验证|待补充|待确认|待填|未验证|未测试|todo|tbd|n\/a|na|无|none|null|-{1,3}|_{1,3}|…+|\.{3,})/i.test(
    trimmed
  );
}

/** 常见模板必填项的文本特征 */
const FIELD_PATTERNS: {
  field: string;
  detect: (body: string) => boolean;
  severity: 'blocking' | 'nice-to-have';
}[] = [
  { field: '复现步骤', detect: hasReproSignal, severity: 'blocking' },
  { field: '环境信息', detect: hasEnvSignal, severity: 'nice-to-have' },
  { field: '预期与实际', detect: hasExpectedActualSignal, severity: 'nice-to-have' },
];

/**
 * 规则层质量分：只算能确定性判断的项。
 * LLM 补充项（是否 AI 生成、有无复现逻辑）在 M1.2 接入。
 */
export function scoreQualityByRules(body: string): Quality {
  const deductions: QualityDeduction[] = [];
  const gaps: GapItem[] = [];
  let score = 100;

  if (body.trim().length < BODY_MIN_LENGTH) {
    deductions.push({ reason: `正文不足 ${BODY_MIN_LENGTH} 字`, points: QUALITY_DEDUCTIONS.BODY_TOO_SHORT });
    score -= QUALITY_DEDUCTIONS.BODY_TOO_SHORT;
  }

  for (const p of FIELD_PATTERNS) {
    if (!p.detect(body)) {
      const points =
        p.field === '复现步骤'
          ? QUALITY_DEDUCTIONS.NO_REPRO_STEPS
          : p.field === '环境信息'
            ? QUALITY_DEDUCTIONS.NO_ENV_INFO
            : QUALITY_DEDUCTIONS.NO_EXPECTED_ACTUAL;
      deductions.push({ reason: `缺少${p.field}`, points });
      gaps.push({ field: p.field, description: `正文未提及${p.field}`, severity: p.severity });
      score -= points;
    }
  }

  return { score: Math.max(0, score), gaps, deductions };
}
