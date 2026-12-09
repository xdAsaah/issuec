// 代码位置校验（ADR-027）。
//
// 存在的唯一理由：模型会编造看起来合理的行号。
// 实测 #21（try 的失败判定）模型给出 3 个位置，其中 2 个在原文里根本不存在：
//   cli/main.ts:242-248  ❌
//   cli/main.ts:258-260  ❌
//   cli/main.ts:239-251  ✅
// 若不校验，用户会看到一个可信度很高、但一半是假的证据区——
// 这比不给位置更糟，因为它消耗的是用户对整张卡片的信任。
//
// 三道闸：
//   ① 原文校验：位置串必须在 issue 原文中逐字出现，否则丢弃
//   ② 解析路径与行号：从 "path/to/file.ts:123" 拆出 path 和 line
//   ③ 取回代码：用 GitHub contents API 取该文件，取第 line 行
//
// 闸①不过 → 丢弃整条位置；闸②失败 → 保留 raw，path 退化为原串；
// 闸③失败 → 保留位置，code 为 null（UI 只显示位置，不显示代码）。
import { ERROR_CODES } from '@shared/constants';
import type { CodeLocation, IssueKey } from '@shared/types';

import { GithubError } from '../github/client';

/** 匹配 `path/to/file.ext:123` 或 `path/to/file.ext:123-456` */
const LOCATION_RE = /^([\w./\\-]+\.[a-z]{1,6}):(\d+)(?:-\d+)?$/i;

/** 宽松匹配：只要求「看起来像路径 + 行号」，用于从模型输出的杂文本里提取 */
const LOOSE_LOCATION_RE = /([\w./\\-]+\.[a-z]{1,6}):(\d+)(?:-\d+)?/gi;

export interface ParsedLocation {
  raw: string;
  path: string;
  line: number | null;
}

/**
 * 解析单条位置串。
 *
 * 无法识别时返回 path = raw、line = null——不丢弃，
 * 因为模型可能给了个不带行号的路径（如 `worker/agents.ts`），那也有参考价值。
 */
export function parseLocation(raw: string): ParsedLocation {
  const trimmed = raw.trim();
  const m = trimmed.match(LOCATION_RE);
  if (!m) return { raw: trimmed, path: trimmed, line: null };
  const lineNum = Number(m[2]);
  return {
    raw: trimmed,
    path: (m[1] ?? trimmed).replace(/\\/g, '/'),
    line: Number.isFinite(lineNum) && lineNum > 0 ? lineNum : null,
  };
}

/**
 * 从一段自由文本中提取所有位置串。
 *
 * 用途：模型有时不按格式返回，把位置写在 rootCause 或 nextSteps 里。
 * 从全文兜底提取，能救回一部分本会丢失的位置。
 */
export function extractLocationsFromText(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(LOOSE_LOCATION_RE)) {
    if (m[0]) out.add(m[0]);
  }
  return [...out];
}

/**
 * 闸①：位置是否能在 issue 原文中找到。
 *
 * 判定规则：`path:line` 整体出现，或 path 与行号分别出现都算通过。
 * 放宽到「分别出现」是因为模型常把 `file.ts:92` 写成 `file.ts` 在正文、
 * 行号在另一处（如「第 92 行」），这种仍是有效引用。
 */
export function isInIssueText(loc: ParsedLocation, issueText: string): boolean {
  if (issueText.includes(loc.raw)) return true;
  if (!issueText.includes(loc.path)) return false;
  if (loc.line === null) return true;
  // 路径存在但行号写法不同：要求行号数字也出现
  return new RegExp(`\\b${loc.line}\\b`).test(issueText);
}

/**
 * 路径是否在原文中（不管行号）。
 *
 * 用途：全量评测发现 24.7% 的位置被丢弃，其中多数是「路径对、行号错」——
 * 模型在推测行号。整条丢弃会连带丢掉有价值的文件线索。
 * 因此这类降级为「只保留路径、行号置 null」，既不误导也不浪费。
 */
export function isPathInIssueText(loc: ParsedLocation, issueText: string): boolean {
  return issueText.includes(loc.path);
}

export interface ResolveLocationsOptions {
  key: IssueKey;
  token: string;
  /** 原始 issue 文本（标题 + 正文） */
  issueText: string;
  /** 取文件内容；返回 null 表示取不到（404 / 无权限 / 非文本文件） */
  fetchFile: (path: string) => Promise<string | null>;
  signal?: AbortSignal;
}

/**
 * 校验并补全位置列表。
 *
 * 顺序：解析 → 闸①（原文校验）→ 闸③（取码）。
 *
 * 闸①的两级处理（ADR-029 全量评测后调整）：
 * - 整串（含行号）可查 → 完整保留
 * - 仅路径可查、行号查不到 → **降级为只保留路径**（line 置 null），不整条丢弃
 * - 路径都查不到 → 丢弃
 *
 * 这样做的理由：实测 24.7% 的位置被丢弃，其中多数是「路径对、行号错」。
 * 整条丢弃等于把有价值的文件线索一起扔了，而用户看到「worker/agents.ts」
 * 仍然知道去哪个文件找，比什么都看不到有用。
 */
export async function resolveLocations(
  rawLocations: string[],
  opts: ResolveLocationsOptions
): Promise<CodeLocation[]> {
  const passed: ParsedLocation[] = [];
  const seen = new Set<string>();

  for (const raw of rawLocations) {
    const loc = parseLocation(raw);
    if (!loc.path) continue;

    if (!isInIssueText(loc, opts.issueText)) {
      // 行号不匹配但路径在原文：降级为「只给路径」
      if (loc.line !== null && isPathInIssueText(loc, opts.issueText)) {
        const degraded: ParsedLocation = { raw: loc.path, path: loc.path, line: null };
        const key = `${degraded.path}:`;
        if (seen.has(key)) continue;
        seen.add(key);
        passed.push(degraded);
      }
      continue; // 路径也不在原文：编造，丢弃
    }

    // 去重：同一路径同一行只保留一条
    const dedupKey = `${loc.path}:${loc.line ?? ''}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    passed.push(loc);
  }

  // 闸③：并发取码。任一失败只影响该条，不阻断其余。
  const codes = await Promise.all(
    passed.map(async (loc) => {
      try {
        const content = await opts.fetchFile(loc.path);
        if (content === null || loc.line === null) return null;
        const lines = content.split(/\r?\n/);
        const target = lines[loc.line - 1];
        return target === undefined ? null : target.trim().slice(0, 200);
      } catch {
        return null;
      }
    })
  );

  return passed.map((loc, i) => ({
    raw: loc.raw,
    path: loc.path,
    line: loc.line,
    inIssueText: true, // 走到这里的一定通过了闸①
    code: codes[i] ?? null,
  }));
}

/**
 * 组装报告的位置字段。
 *
 * 兜底策略：模型显式给的 locations 若全部被闸①拦掉，
 * 就从 rootCause + nextSteps 的自由文本里再提取一次。
 * 理由——位置写在正文里比写在 locations 里更常见，直接丢弃太浪费。
 */
export async function resolveReportLocations(
  rawLocations: string[],
  fallbackText: string,
  opts: ResolveLocationsOptions
): Promise<CodeLocation[]> {
  const primary = await resolveLocations(rawLocations, opts);
  if (primary.length > 0) return primary;

  const rescued = extractLocationsFromText(fallbackText);
  if (!rescued.length) return [];
  return resolveLocations(rescued, opts);
}

/** 位置校验失败时的空报告位置（供编排层降级使用） */
export function emptyLocations(): CodeLocation[] {
  return [];
}

/**
 * 把 GithubError 转成「取不到」而不是抛出。
 *
 * 理由：取码是增强信息，失败不应让整份报告作废。
 * 但 401 这类鉴权错误要向上暴露——那说明整个 token 有问题，继续跑下去全是错。
 */
export function isFatalFetchError(e: unknown): boolean {
  return e instanceof GithubError && e.code === ERROR_CODES.AUTH_REQUIRED;
}
