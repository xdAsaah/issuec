// CODEOWNERS 解析与路径匹配（SPEC §7.3 第 1 优先级）。
//
// 只做 MVP 需要的子集：按行解析 pattern → owners，按最长匹配优先。

export interface CodeownersRule {
  pattern: string;
  owners: string[];
}

export interface CodeownersMatch {
  pattern: string;
  owners: string[];
}

/** 解析 CODEOWNERS 文本，忽略注释与空行 */
export function parseCodeowners(text: string | null): CodeownersRule[] {
  if (!text) return [];
  const rules: CodeownersRule[] = [];

  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;

    const parts = line.split(/\s+/);
    const pattern = parts[0];
    const owners = parts.slice(1).filter((p) => p.startsWith('@') || p.includes('@'));
    if (!pattern || owners.length === 0) continue;

    rules.push({ pattern, owners });
  }
  return rules;
}

/** 把 CODEOWNERS 的 glob 转成正则（支持 *, **, ?） */
function patternToRegex(pattern: string): RegExp {
  let p = pattern;
  // 去掉前导 / ，统一为相对仓库根
  if (p.startsWith('/')) p = p.slice(1);

  // 用私有占位符保护 ** 不被后续的 * 规则误替换
  const GLOBSTAR = '\uE000';
  const escaped = p
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, GLOBSTAR)
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(new RegExp(GLOBSTAR, 'g'), '.*');

  // 目录形式（以 / 结尾）匹配其下所有文件
  const suffix = p.endsWith('/') ? '.*' : '(?:/.*)?';
  return new RegExp(`^${escaped}${suffix}$`);
}

/**
 * 在给定文件路径中找出命中的 owner。
 * 按 pattern 长度降序匹配，实现「最长匹配优先」（CODEOWNERS 的标准语义）。
 */
export function matchOwners(rules: CodeownersRule[], filePaths: string[]): CodeownersMatch[] {
  const sorted = [...rules].sort((a, b) => b.pattern.length - a.pattern.length);
  const seen = new Set<string>();
  const out: CodeownersMatch[] = [];

  for (const file of filePaths) {
    const normalized = file.replace(/^\/+/, '');
    for (const rule of sorted) {
      if (!patternToRegex(rule.pattern).test(normalized)) continue;
      const key = `${rule.pattern}|${rule.owners.join(',')}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ pattern: rule.pattern, owners: rule.owners });
      }
      break; // 最长匹配命中即止，不再看更宽的规则
    }
  }
  return out;
}

/** 从 issue 正文与标题中抽取可能的文件路径 */
export function extractFilePathsFromText(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\b((?:[\w.-]+\/)+[\w.-]+\.[a-z]{2,4})\b/g)) {
    out.add((m[1] ?? '').replace(/^\/+/, ''));
  }
  // 形如 `worker/agents.ts:92` 的行内引用
  for (const m of text.matchAll(/`([\w./-]+\.(?:ts|js|tsx|jsx|py|go|rs|java|md|json|yml|yaml))(?:[:#]\d+)?`/g)) {
    out.add((m[1] ?? '').replace(/^\/+/, ''));
  }
  return [...out];
}

/** 去掉 @ 前缀，得到纯 login */
export function normalizeOwner(owner: string): string {
  return owner.replace(/^@/, '').trim();
}
