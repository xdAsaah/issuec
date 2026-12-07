// 垃圾 / 推广 issue 识别（T3.1）。
//
// 背景：真实 issue #428（"Your repo hit #1 on Upcurrent's rising AI list (badge if you want it)"）
// 被判为 question 0.8 并建议打 question 标签——这是「给垃圾信息做分类」，比不做事更糟。
//
// 设计取舍：用确定性规则而非模型判断。理由——
// 1. 垃圾特征高度模式化（外链密度、徽章、涨星话术），规则足够；
// 2. 这条判断的风险不对称：漏判只是保持现状，误判会把正常 issue 归为 other，
//    因此阈值必须保守（宁漏勿错），并且要求多个信号同时成立。
import type { IssueBundle } from '../github/types';

export interface SpamVerdict {
  isSpam: boolean;
  /** 命中的信号，用于向用户解释为什么这么判 */
  signals: string[];
}

/** 推广话术特征词：出现在标题或正文开头区域才有意义 */
const PROMO_PHRASES = [
  /rising ai (?:list|project|repo)/i,
  /\bbadge\b/i,
  /\bcongrats?\b|\bcongratulations\b/i,
  /\bfastest[- ]rising\b/i,
  /\bstar(?:s|red)?\b[^\n]{0,20}\b(?:grew|increased|jumped)\b/i,
  /(恭喜|上榜|排名第一|首页推荐|免费推广)/,
];

/** 外部链接（非本仓库、非 GitHub 自身） */
function countExternalLinks(body: string, owner: string, repo: string): number {
  const urls = body.match(/https?:\/\/[^\s)\]>"']+/gi) ?? [];
  const own = `github.com/${owner}/${repo}`.toLowerCase();
  return urls.filter((u) => {
    const lower = u.toLowerCase();
    if (lower.includes(own)) return false;
    if (lower.startsWith('https://github.com/') || lower.startsWith('http://github.com/')) return false;
    return true;
  }).length;
}

/**
 * 判断是否为推广 / 垃圾 issue。
 *
 * 保守策略：必须同时满足「推广话术」+「外链密度」两个条件才判定。
 * 单独命中话术（如正常讨论里提到 badge）不判，避免误伤。
 */
export function detectSpam(bundle: IssueBundle): SpamVerdict {
  const text = `${bundle.title}\n${bundle.body}`;
  const signals: string[] = [];

  const phraseHits = PROMO_PHRASES.filter((re) => re.test(text)).length;
  if (phraseHits) signals.push(`推广话术 ×${phraseHits}`);

  const links = countExternalLinks(bundle.body, bundle.key.owner, bundle.key.repo);
  const bodyLen = Math.max(bundle.body.length, 1);
  // 每 400 字符一个外部链接，或绝对数量 ≥3，视为链接密度过高
  const linkDense = links >= 3 || links / (bodyLen / 400) >= 1;
  if (links >= 2) signals.push(`外部链接 ×${links}`);

  // 正文极短且无技术细节，同时带外链——典型的营销投递
  const looksMarketing = bundle.body.length < 1200 && links >= 1 && phraseHits > 0;
  if (looksMarketing) signals.push('正文无技术细节且带外链');

  const isSpam = phraseHits > 0 && (linkDense || looksMarketing);
  return { isSpam, signals };
}
