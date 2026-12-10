// 任务卡片生成（ADR-031）。
//
// 目标：让使用者把一段现成的任务描述复制到智能体（Claude Code / Cursor / Copilot）
// 里就能直接开工，不用自己重新组织上下文。
//
// 关键决策：**纯本地拼装，不调用模型**。理由：
// 1. 报告里的根因、位置、下一步都已经过校验（ADR-027 三闸），可直接复用；
// 2. 再调一次模型只会引入新的编造风险，且要多等几秒；
// 3. 拼装是确定性的，同样的 issue 永远得到同样的任务卡，便于复现与比对。
//
// 内容组织原则：智能体需要的是「问题是什么 + 在哪 + 做什么 + 怎么算做完」，
// 而不是 issue 的完整原文——原文太长反而稀释重点。
import type { TriageCard } from './types';

const SEVERITY_TEXT: Record<string, string> = {
  critical: '严重',
  high: '高',
  medium: '中',
  low: '低',
};

const TYPE_TEXT: Record<string, string> = {
  bug: '缺陷',
  feature: '功能请求',
  question: '提问',
  docs: '文档',
  security: '安全问题',
  other: '其他',
};

/** 正文中可直接引用的原文片段（用于让智能体看到第一手描述） */
function pickBodyExcerpt(body: string, limit = 800): string {
  const trimmed = body.trim();
  if (!trimmed) return '';
  if (trimmed.length <= limit) return trimmed;
  // 取前 limit 字，尽量在换行处截断，避免切断句子
  const slice = trimmed.slice(0, limit);
  const lastBreak = Math.max(slice.lastIndexOf('\n'), slice.lastIndexOf('。'));
  return lastBreak > limit * 0.6 ? slice.slice(0, lastBreak) : slice;
}

export interface TaskCardInput {
  card: TriageCard;
  /** issue 正文，用于附上第一手描述 */
  body?: string;
}

/**
 * 这张卡是否有足够内容值得交给智能体（ADR-045）。
 *
 * 反例（实测 xdAsaah/issuec#1，类型 other、无报告）生成的任务卡是：
 *   请处理 GitHub issue xdAsaah/issuec#1
 *   ## 问题 写操作链路验证：标签添加与撤销
 *   ## 类型 其他
 *   ## 验收标准
 *   - 按上述要求完成，不破坏既有功能        ← 没有「要求」段
 *   - 改动范围尽量局限在上述位置            ← 没有「位置」段
 *   ---
 *
 * 两处「上述」全是悬空引用，智能体拿到后无从下手，用户也以为插件坏了。
 * 与其生成一张看起来完整、实则空洞的卡，不如明确告诉用户「这条没什么可交代的」。
 *
 * 判定标准：至少要有根因、已核实位置、下一步要求三者之一，且不是 other 类型
 * （other 按 ADR-040 本就不产出任何动作建议）。
 */
export function isTaskCardUseful(card: TriageCard): boolean {
  if (card.isSpam || card.issueState === 'closed' || card.inProgress) return false;
  if (card.type.value === 'other') return false;
  const r = card.report;
  if (!r) return false;
  return Boolean(r.rootCause?.trim()) || r.locations.length > 0 || r.nextSteps.length > 0;
}

/**
 * 生成可直接复制给智能体的任务描述（Markdown）。
 *
 * 只包含智能体真正需要的东西：
 * - 明确的目标（修什么）
 * - 已核实的代码位置（不用它自己找）
 * - 具体要求（来自报告的下一步）
 * - 验收标准（怎么算做完）
 *
 * 不包含：issue 的全部评论、标签建议、负责人建议——那些是维护者的事，
 * 不是执行任务的智能体需要关心的。
 */
export function buildTaskPrompt({ card, body }: TaskCardInput): string {
  const { owner, repo, number } = card.key;
  const report = card.report;
  const verdict = card.verdict;
  const lines: string[] = [];

  lines.push(`请处理 GitHub issue ${owner}/${repo}#${number}`);
  lines.push('');
  lines.push(`## 问题`);
  lines.push(card.issueTitle);
  lines.push('');

  // 摘要：报告优先，其次一句话结论（ADR-034）
  // 与标题重复时跳过（ADR-043）：上面「## 问题」已经写了标题，重复没有信息量
  const rawSummary = report?.summary || verdict?.oneLiner || '';
  const summary =
    rawSummary && !isTitleRestatement(rawSummary, card.issueTitle) ? rawSummary : '';
  if (summary) {
    lines.push(`## 摘要`);
    lines.push(summary);
    lines.push('');
  }

  if (card.type.value) {
    const typeName = TYPE_TEXT[card.type.value] ?? card.type.value;
    const sev = report?.severity ?? verdict?.severity;
    const sevText = sev ? ` · 严重度 ${SEVERITY_TEXT[sev] ?? sev}` : '';
    lines.push(`## 类型`);
    lines.push(`${typeName}${sevText}`);
    if (card.type.rationale) lines.push(`判定理由：${card.type.rationale}`);
    lines.push('');
  }

  if (report?.rootCause) {
    lines.push(`## 推断根因`);
    lines.push(report.rootCause);
    lines.push('');
  }

  // 记录实际输出了哪些段落：验收标准不能引用不存在的段落（ADR-045）
  const hasLocations = Boolean(report?.locations.length);
  if (report?.locations.length) {
    lines.push(`## 涉及位置（已核实）`);
    for (const loc of report.locations) {
      const at = loc.line !== null ? `${loc.path}:${loc.line}` : loc.path;
      lines.push(`- \`${at}\``);
      if (loc.code) lines.push(`  \`\`\``);
      if (loc.code) lines.push(`  ${loc.code}`);
      if (loc.code) lines.push('  ```');
    }
    lines.push('');
  }

  const hasRequirements = Boolean(report?.nextSteps.length);
  if (report?.nextSteps.length) {
    lines.push(`## 要求`);
    report.nextSteps.forEach((s, i) => lines.push(`${i + 1}. ${s}`));
    lines.push('');
  }

  // 验收标准：给智能体一个明确的完成信号，避免它改一半就停。
  // 措辞必须与实际输出了哪些段落一致，否则会出现「上述位置」但没有位置段的悬空引用。
  lines.push(`## 验收标准`);
  if (card.type.value === 'bug') {
    lines.push('- 按上面的复现路径验证，问题不再出现');
    lines.push('- 现有测试全部通过；若该问题无测试覆盖，补一个能复现的测试');
  } else if (card.type.value === 'feature') {
    lines.push('- 新功能按上述要求可用，且不影响既有行为');
    lines.push('- 补充对应的测试与文档');
  } else {
    lines.push('- 按上述要求完成，不破坏既有功能');
  }
  // 只有真的给了位置，才说「局限在上述位置」
  lines.push(
    hasLocations
      ? '- 改动范围尽量局限在上述位置，不要顺手重构无关代码'
      : '- 改动范围尽量局限，不要顺手重构无关代码'
  );
  // 只有真的给了要求，才提「上述要求」；否则让智能体先自己确认要做什么
  if (!hasRequirements) {
    lines.push('- 先确认要做什么再动手；若信息不足，先说明缺什么，不要猜');
  }
  lines.push('');

  if (body) {
    const excerpt = pickBodyExcerpt(body);
    if (excerpt) {
      lines.push(`## 原始描述（节选）`);
      lines.push('```');
      lines.push(excerpt);
      lines.push('```');
      lines.push('');
    }
  }

  lines.push(`---`);
  lines.push(`来源：https://github.com/${owner}/${repo}/issues/${number}`);

  return lines.join('\n');
}

/**
 * 摘要是否只是标题的复述（ADR-043）。
 *
 * 实测 #42：模型把标题去掉空格、原样当作摘要返回。列表页和详情页都已经
 * 显示了标题，摘要再重复一遍既占空间又没信息，属于纯粹的噪音。
 *
 * 提示词已要求「换一种说法」，但小模型仍会偶发照抄。这里做确定性兜底：
 * 展示层不重复渲染，而不是指望模型每次都遵守。
 *
 * 判定分两级（ADR-044 补充第二级）：
 * 1. 去标点空格后完全相等 → 复述
 * 2. 摘要覆盖了标题的大部分字符 → 复述
 *
 * 为什么需要第 2 级：实测 #233 摘要「init 不校验 --command 里的程序是否存在，
 * 导致规则永远跑不起来」，标题「...：装好了但规则永远跑不起来」——
 * 只把「装好了但」换成「导致」，第 1 级判不出来，用户仍会看到两句几乎一样的话。
 */
export function isTitleRestatement(summary: string, title: string): boolean {
  const norm = (s: string) =>
    s
      .replace(/[\s，。、：；！？,.:;!?"'`（）()[\]【】—\-…]/g, '')
      .toLowerCase();
  const a = norm(summary);
  const b = norm(title);
  if (!a) return false;
  if (a === b) return true;
  // 标题太短时（如「修复崩溃」）字符重合是必然的，不能用覆盖率判断
  if (b.length < 12) return false;
  return longestCommonSubsequence(a, b) / b.length >= 0.75;
}

/**
 * 最长公共子序列长度（字符级）。
 *
 * 中文没有空格分词，用 LCS 比「包含」判断更合适：
 * 「查找失败的结果被缓存」与「worker 一直报找不到」的 LCS 很低，不会被误杀；
 * 而「把连接词换掉」的复述，LCS 接近标题全长。
 *
 * 输入长度都在 120 字以内（schema 上限），O(n·m) 完全够用。
 */
function longestCommonSubsequence(a: string, b: string): number {
  const A = [...a];
  const B = [...b];
  let prev = new Array<number>(B.length + 1).fill(0);
  for (let i = 1; i <= A.length; i++) {
    const cur = new Array<number>(B.length + 1).fill(0);
    for (let j = 1; j <= B.length; j++) {
      cur[j] = A[i - 1] === B[j - 1] ? (prev[j - 1] ?? 0) + 1 : Math.max(prev[j] ?? 0, cur[j - 1] ?? 0);
    }
    prev = cur;
  }
  return prev[B.length] ?? 0;
}

/**
 * 一句话结论：让使用者在列表或卡片顶部 3 秒内判断「要不要管」。
 *
 * 优先用报告摘要；没有报告时退化为标题 + 类型。
 */
export function buildOneLiner(card: TriageCard): string {
  if (card.isSpam) return '疑似推广内容，可忽略';
  if (card.verdict?.oneLiner) return card.verdict.oneLiner;
  // 摘要只是复述标题时不显示——那等于把标题再说一遍（ADR-043）
  if (card.report?.summary && !isTitleRestatement(card.report.summary, card.issueTitle)) {
    return card.report.summary;
  }
  return `${TYPE_TEXT[card.type.value] ?? card.type.value}：${card.issueTitle}`;
}

/**
 * 严重度理由是否空泛到没有展示价值（ADR-051）。
 *
 * 为什么要在展示层兜底：提示词已经连续两轮要求「必须说具体影响面」，
 * 并明确禁止「影响用户体验」出现在句首或句中，但实测仍复现：
 *   #10「缺少保存提示，影响用户体验但无明确损坏」
 * 这说明**小模型对否定式指令的遵守有上限**。与其继续加提示词（可能引入新问题），
 * 不如在展示层做确定性过滤——废话不该占用用户的注意力。
 *
 * ⚠️ 只认已知空泛短语，不做「是否含具体信息」的通用判断。
 *
 * 首版曾加过第二级：不含路径/行号/英文标识符/数字就判空泛。
 * 回放 95 条历史数据发现它**误杀 47/94**，例如：
 *   「影响所有使用该模板的插件，导致发送方最后字符被截断为替换字符；无绕过办法」
 * 这句一个英文词、一个数字都没有，但信息量很高。
 * 中文的具体描述经常不含英文和数字，用「有无具体物」做判据在中文上根本行不通。
 *
 * 所以退回到黑名单：**宁可漏掉几句废话，也不能把有效信息过滤掉**。
 */
export function isVagueReason(reason: string): boolean {
  const t = reason.trim();
  if (!t) return true;

  // 先看有没有「具体线索」：文件路径、行号、函数调用、英文标识符。
  // 有的话即使含黑名单短语也不算空泛——实测 #3
  // 「tail() 在 worker/agents.ts 和 worker/worker.ts 两处截断…需要变通办法」
  // 整句信息量很高，只因尾部带了「需要变通办法」就被误杀。
  //
  // 注意：这里只认**强信号**（路径/行号/函数调用/驼峰标识符），
  // 不认「随便一个英文词」——首版用英文词做判据时误杀了 47/94，
  // 因为中文 issue 里 token、API 这类词太常见。
  const hasConcrete =
    /[\w.-]+\/[\w.-]+\.\w{1,6}/.test(t) || // worker/agents.ts
    /[:#]\d+/.test(t) || // :42 / #L42
    /\w+\(\)/.test(t) || // tail()
    /\b[a-z]+[A-Z]\w*\b/.test(t); // findProgram
  if (hasConcrete) return false;

  // 已知空泛短语。共同特征：换到任何一条 issue 上都成立。
  const vaguePhrases = [
    '影响用户体验',
    '影响使用',
    '影响核心功能',
    '需要变通办法',
    '存在缺陷',
    '功能不正常',
    '无明确损坏',
    '可能导致问题',
    '影响功能正常',
    '仅涉及具体场景',
    // ADR-053：提示词里的**类别词**被模型当成答案抄了回来。
    // 实测「具体界面操作后无反馈，用户无法确认操作结果」——
    // 「具体界面」不是任何界面，是提示词里描述「该写什么」的占位说法。
    // 这类词单独出现时没有任何信息量，必须拦住。
    //
    // 注意要覆盖模型可能自造的变体：改完「具体界面」它写「具体页面」，
    // 所以用正则匹配「具体/某个/某处 + 名词」这个模式，而不是穷举。
    '相关代码',
    '某处逻辑',
  ];

  // 类别词模式：具体X / 某个X / 某处X，X 是「界面/页面/操作/功能/场景/模块」这类类别名。
  // 单独使用时不指向任何真实对象。回放 95 条确认零误杀（唯一命中的 #275 本就是废话）。
  if (/(?:具体|某个|某处|相关)(?:界面|页面|操作|功能|场景|模块|逻辑|代码|位置)/.test(t)) {
    return true;
  }
  return vaguePhrases.some((p) => t.includes(p));
}

/**
 * 给展示层用的严重度理由：空泛时返回 null，由调用方决定如何降级。
 *
 * 为什么不直接「不显示」：实测 9 条空泛理由里有 4 条含「不影响核心功能」，
 * 它们虽然措辞套话，但确实传达了「不严重」这个判断——直接隐藏会丢信息。
 * 返回 null 让调用方可以降级成「按严重度档位给的默认说明」，而不是一片空白。
 */
export function usableSeverityReason(reason: string): string | null {
  return isVagueReason(reason) ? null : reason;
}
