// 列表页信号灯渲染（FR-06 / ADR-009）。
//
// 约束：
// - 只做轻量标记，不改变列表原有布局（徽标 absolute 展开，避免撑开行高）；
// - 点击徽标只展开理由，不跳转；
// - 样式一次性注入，全部类名带 issuec- 前缀，避免污染 GitHub 页面。
import { buildTaskPrompt, isTitleRestatement, usableSeverityReason } from '@shared/taskcard';
import type { TriageCard } from '@shared/types';

const STYLE_ID = 'issuec-signal-style';
const BADGE_SELECTOR = '[data-issuec-signal]';
/** 列表页顶部摘要条的 id（ADR-034） */
const SUMMARY_ID = 'issuec-page-summary';

const TYPE_TEXT: Record<TriageCard['type']['value'], string> = {
  bug: 'Bug',
  feature: '建议',
  question: '提问',
  docs: '文档',
  security: '安全',
  other: '其他',
};

/** 严重度简写，用于列表徽标（ADR-031） */
const SEVERITY_TEXT: Record<string, string> = {
  critical: '严重',
  high: '高',
  medium: '中',
  low: '低',
};

/**
 * 严重度理由空泛时的降级说明（ADR-051）。
 *
 * 直接隐藏会丢信息——实测 9 条空泛理由里 4 条含「不影响核心功能」，
 * 虽然措辞套话，但确实传达了「不严重」。给一句按档位的默认说明，
 * 比一片空白或一句废话都更有用。
 */
const SEVERITY_FALLBACK: Record<string, string> = {
  critical: '数据丢失 / 安全 / 崩溃级别，建议优先处理',
  high: '核心功能受影响，建议尽快处理',
  medium: '局部功能异常，有绕过办法',
  low: '体验或文档层面，不急',
};

/** 严重度色，扫积压时靠颜色排序优先处理哪条 */
function severityColor(sev: string): string {
  switch (sev) {
    case 'critical':
      return '#cf222e';
    case 'high':
      return '#bc4c00';
    case 'medium':
      return '#9a6700';
    default:
      return '#8c959f';
  }
}

const CSS = `
.issuec-signal {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-left: 6px;
  vertical-align: middle;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-size: 11px;
  line-height: 16px;
  cursor: pointer;
  user-select: none;
}
/* 一句话结论（ADR-034）：列表页的核心减负点——
   不点开就能知道这条大概是什么事，而不是只看到「Bug」「建议」两个字。 */
.issuec-oneliner {
  max-width: 260px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #59636e;
  font-weight: 400;
}
.issuec-chip {
  padding: 0 5px;
  border-radius: 999px;
  border: 1px solid #d1d9e0;
  background: #f6f8fa;
  color: #1f2328;
  font-weight: 500;
  white-space: nowrap;
}
.issuec-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
}
.issuec-dup {
  border-color: #d4a72c;
  color: #9a6700;
}
.issuec-pending {
  padding: 0 5px;
  border: 1px dashed #d1d9e0;
  border-radius: 999px;
  color: #59636e;
  white-space: nowrap;
}
.issuec-pending-busy {
  opacity: 0.6;
  cursor: default;
}
.issuec-detail {
  position: absolute;
  top: 100%;
  left: 0;
  margin-top: 4px;
  width: 240px;
  padding: 8px;
  border: 1px solid #d1d9e0;
  border-radius: 6px;
  background: #ffffff;
  color: #1f2328;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
  font-size: 11px;
  line-height: 18px;
  text-align: left;
  white-space: normal;
  z-index: 1000;
}
.issuec-detail[hidden] {
  display: none;
}
.issuec-dismiss {
  display: block;
  width: 100%;
  margin-top: 6px;
  padding: 2px 0;
  border: 1px solid #d1d9e0;
  border-radius: 4px;
  background: transparent;
  color: #59636e;
  font-size: 11px;
  cursor: pointer;
}
.issuec-dismiss:hover {
  border-color: #cf222e;
  color: #cf222e;
}
/* 列表页顶部摘要条（ADR-034）：让用户先看到「本页有多少急事」，
   而不必逐行扫徽标。这是列表页减负的关键一步。 */
.issuec-summary {
  margin: 8px 0 12px;
  padding: 8px 12px;
  border: 1px solid #d1d9e0;
  border-radius: 6px;
  background: #f6f8fa;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-size: 12px;
  line-height: 18px;
  color: #1f2328;
}
.issuec-summary-head {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.issuec-summary-count {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-weight: 500;
}
.issuec-summary-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
}
.issuec-summary-top {
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px dashed #d1d9e0;
}
.issuec-summary-item {
  display: block;
  margin-top: 3px;
  color: #59636e;
  text-decoration: none;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.issuec-summary-item:hover {
  color: #0969da;
  text-decoration: underline;
}
.issuec-summary-empty {
  color: #59636e;
}
@media (prefers-color-scheme: dark) {
  .issuec-summary {
    border-color: #30363d;
    background: #161b22;
    color: #e6edf3;
  }
  .issuec-summary-top {
    border-top-color: #30363d;
  }
  .issuec-summary-item,
  .issuec-summary-empty {
    color: #9198a1;
  }
  .issuec-summary-item:hover {
    color: #4493f8;
  }
}
@media (prefers-color-scheme: dark) {
  .issuec-chip {
    border-color: #30363d;
    background: #161b22;
    color: #e6edf3;
  }
  .issuec-oneliner {
    color: #9198a1;
  }
  .issuec-pending {
    border-color: #30363d;
    color: #9198a1;
  }
  .issuec-detail {
    border-color: #30363d;
    background: #0d1117;
    color: #e6edf3;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.6);
  }
  .issuec-dismiss {
    border-color: #30363d;
    color: #9198a1;
  }
  .issuec-dismiss:hover {
    border-color: #f85149;
    color: #f85149;
  }
}
`;

/** 类型色点（ADR-028：质量分删除后改按类型着色） */
function typeColor(type: TriageCard['type']['value']): string {
  switch (type) {
    case 'bug':
    case 'security':
      return '#cf222e';
    case 'feature':
      return '#1a7f37';
    case 'question':
      return '#0969da';
    case 'docs':
      return '#8250df';
    default:
      return '#8c959f';
  }
}

function ensureStyle(doc: Document): void {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  doc.head?.appendChild(style);
}

function findAnchor(row: HTMLElement): HTMLElement | null {
  return row.querySelector<HTMLElement>('a[href*="/issues/"]');
}

function buildDetail(doc: Document, card: TriageCard, onDismiss: () => void): HTMLElement {
  const box = doc.createElement('div');
  box.className = 'issuec-detail';

  const line = (text: string): void => {
    const el = doc.createElement('div');
    el.textContent = text;
    box.appendChild(el);
  };

  line(`类型 ${TYPE_TEXT[card.type.value]} · 置信度 ${Math.round(card.type.confidence * 100)}%`);
  // 摘要与根因（ADR-031）：展开徽标后应该能直接判断「要不要管」，
  // 而不是只看到类型和缺失项——那不足以做决定。
  // ADR-034：轻量卡片（列表页）没有 report，但有 verdict，同样能给出摘要与严重度。
  if (card.verdict) {
    // 空泛理由降级为按档位的默认说明（ADR-051）
    const r = usableSeverityReason(card.verdict.severityReason);
    const reason = r ? `：${r}` : `：${SEVERITY_FALLBACK[card.verdict.severity] ?? ''}`;
    line(`严重度 ${SEVERITY_TEXT[card.verdict.severity] ?? card.verdict.severity}${reason}`);
    if (card.verdict.oneLiner) line(`摘要：${card.verdict.oneLiner}`);
  }
  if (card.report) {
    if (!card.verdict) {
      const r = usableSeverityReason(card.report.severityReason);
      const reason = r ? `：${r}` : `：${SEVERITY_FALLBACK[card.report.severity] ?? ''}`;
      line(`严重度 ${SEVERITY_TEXT[card.report.severity] ?? card.report.severity}${reason}`);
    }
    if (!card.verdict?.oneLiner) line(`摘要：${card.report.summary}`);
    line(`根因：${card.report.rootCause}`);
    if (card.report.locations.length) {
      line(
        `位置：${card.report.locations
          .slice(0, 3)
          .map((l) => (l.line !== null ? `${l.path}:${l.line}` : l.path))
          .join('、')}`
      );
    }
  }
  // 质量分已删除（ADR-028），只展示缺口
  if (card.quality.gaps.length) {
    line(`缺失：${card.quality.gaps.map((g) => g.field).join('、')}`);
  }
  if (card.duplicates.length) {
    line(`可能重复：${card.duplicates.map((d) => `#${d.number}`).join('、')}`);
  }
  if (card.owners.length) {
    line(`建议负责人：${card.owners.map((o) => `@${o.login}`).join(' ')}`);
  }
  if (card.actions.length) {
    line(`建议动作：${card.actions.map((a) => `${a.kind}:${a.value}`).join('、')}`);
  }

  // 复制任务卡（ADR-034）：列表页扫到值得处理的 issue，不必点进详情页——
  // 直接复制一段可交给智能体的任务描述，是「减负最后一公里」。
  // 已关闭 / 进行中的不提供（ADR-037 / ADR-038）：
  // 让用户去修一个已修好、或别人正在修的问题，只会造成重复劳动。
  if (!card.isSpam && card.issueState !== 'closed' && !card.inProgress) {
    const copy = doc.createElement('button');
    copy.className = 'issuec-dismiss';
    copy.style.marginTop = '6px';
    copy.textContent = '复制任务卡';
    copy.title = '复制一段可直接交给智能体的任务描述';
    copy.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      void navigator.clipboard.writeText(buildTaskPrompt({ card })).then(
        () => {
          copy.textContent = '✓ 已复制';
          setTimeout(() => (copy.textContent = '复制任务卡'), 2000);
        },
        () => {
          copy.textContent = '复制失败';
          setTimeout(() => (copy.textContent = '复制任务卡'), 2000);
        }
      );
    });
    box.appendChild(copy);
  }

  // 扫积压时快速排除误判：隐藏后本页不再显示该行徽标（T3.9）
  const dismiss = doc.createElement('button');
  dismiss.className = 'issuec-dismiss';
  dismiss.textContent = '隐藏此标记';
  dismiss.title = '判定不准确，本次浏览不再显示';
  dismiss.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    onDismiss();
  });
  box.appendChild(dismiss);

  // 点击展开区域时不应触发外层徽标的再次切换
  box.addEventListener('click', (e) => e.stopPropagation());
  return box;
}

/**
 * 渲染分析结果徽标。
 *
 * 同一行重复调用会先移除旧徽标再插入，因此可安全用于「分析中 → 出结果」的替换。
 *
 * @param onDismiss 用户点击「隐藏此标记」时调用；不传则不显示该按钮
 */
export function renderSignal(
  row: HTMLElement,
  card: TriageCard,
  onDismiss?: () => void
): void {
  const doc = row.ownerDocument;
  ensureStyle(doc);

  const anchor = findAnchor(row);
  if (!anchor) return;

  row.querySelectorAll(BADGE_SELECTOR).forEach((n) => n.remove());

  const badge = doc.createElement('span');
  badge.className = 'issuec-signal';
  badge.setAttribute('data-issuec-signal', '');

  const type = doc.createElement('span');
  type.className = 'issuec-chip';
  type.textContent = TYPE_TEXT[card.type.value];
  badge.appendChild(type);

  // 已关闭标记（ADR-037）：实测仓库里绝大多数 issue 是 closed。
  // 不标出来的话，用户在列表页看到「高」会以为要马上处理，
  // 而它其实早就修完了——这是最典型的无效减负。
  if (card.issueState === 'closed') {
    const closed = doc.createElement('span');
    closed.className = 'issuec-chip';
    closed.textContent = '已关闭';
    closed.style.opacity = '0.7';
    closed.title = '这条 issue 已关闭，不需要再处理';
    badge.appendChild(closed);
  } else if (card.inProgress) {
    // 进行中标记（ADR-038）：已指派或已有 open PR。
    // 用户看到后不会再重复劳动，这是比「已关闭」更常见的情况。
    const prog = doc.createElement('span');
    prog.className = 'issuec-chip';
    prog.textContent = '进行中';
    prog.style.opacity = '0.8';
    prog.title = card.inProgressReason;
    badge.appendChild(prog);
  }

  // 严重度徽标（ADR-031 / ADR-034）：扫积压时最需要的信息是「哪条更要紧」，
  // 此前只有类型，看不出轻重。颜色 + 文字双编码，色盲用户也能分辨。
  // 优先用 verdict（列表页轻量分诊就有），老缓存回落到 report。
  const severity = card.verdict?.severity ?? card.report?.severity ?? null;
  const rawReason = card.verdict?.severityReason ?? card.report?.severityReason ?? '';
  // 空泛理由降级为按档位的默认说明（ADR-051）：实测 #10 输出「影响用户体验但无明确损坏」，
  // 提示词连改两轮仍复现，改在展示层确定性兜底。
  const severityReason =
    usableSeverityReason(rawReason) ?? (severity ? SEVERITY_FALLBACK[severity] ?? '' : '');
  if (severity) {
    const sev = doc.createElement('span');
    sev.className = 'issuec-chip';
    sev.textContent = SEVERITY_TEXT[severity] ?? severity;
    // 已关闭的 issue 不排优先级：颜色调淡，避免和「待处理」的高优先级混淆
    const dim = card.issueState === 'closed';
    sev.style.borderColor = severityColor(severity);
    sev.style.color = severityColor(severity);
    sev.style.opacity = dim ? '0.5' : '1';
    sev.title = `严重度：${severityReason}`;
    badge.appendChild(sev);
  }

  // 一句话结论（ADR-034）：这是列表页「减负」的核心——
  // 不点开就能知道这条大概是什么事，而不用逐条点进去看。
  // 摘要若只是复述标题则不显示（ADR-043）：列表里标题就在旁边，重复等于噪音。
  const rawOneLiner = card.isSpam
    ? '疑似推广，可忽略'
    : card.verdict?.oneLiner || card.report?.summary || '';
  const oneLiner =
    !card.isSpam && isTitleRestatement(rawOneLiner, card.issueTitle) ? '' : rawOneLiner;
  if (oneLiner) {
    const line = doc.createElement('span');
    line.className = 'issuec-oneliner';
    line.textContent = oneLiner;
    line.title = oneLiner;
    badge.appendChild(line);
  }

  const dot = doc.createElement('span');
  dot.className = 'issuec-dot';
  // 质量分已删除（ADR-028），色点改为按类型着色——它本来就在表达「这是什么」，
  // 而一个恒为 100 的分数给不出任何区分信息。
  dot.style.background = typeColor(card.type.value);
  dot.title = `${TYPE_TEXT[card.type.value]} · 置信度 ${Math.round(card.type.confidence * 100)}%`;
  badge.appendChild(dot);

  if (card.duplicates.length) {
    const dup = doc.createElement('span');
    dup.className = 'issuec-chip issuec-dup';
    dup.textContent = `重复 ${card.duplicates.length}`;
    badge.appendChild(dup);
  }

  const detail = buildDetail(doc, card, () => {
    badge.remove();
    onDismiss?.();
  });
  detail.hidden = true;
  badge.appendChild(detail);

  badge.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    detail.hidden = !detail.hidden;
  });

  anchor.insertAdjacentElement('afterend', badge);
}

/** 给徽标绑定「点击分析」行为；重复绑定前先复位，保证只生效一次 */
function bindAnalyze(badge: HTMLElement, onAnalyze: () => void): void {
  badge.onclick = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (badge.classList.contains('issuec-pending-busy')) return;
    badge.textContent = '分析中…';
    badge.classList.add('issuec-pending-busy');
    onAnalyze();
  };
}

/**
 * 按需模式下的占位徽标：未命中缓存时提示用户点击分析。
 *
 * 若该行已有徽标（结果或正在分析）则跳过，保证幂等。
 */
export function renderPending(row: HTMLElement, onAnalyze: () => void): void {
  const doc = row.ownerDocument;
  ensureStyle(doc);

  if (row.querySelector(BADGE_SELECTOR)) return;

  const anchor = findAnchor(row);
  if (!anchor) return;

  const badge = doc.createElement('span');
  badge.className = 'issuec-signal issuec-pending';
  badge.setAttribute('data-issuec-signal', '');
  badge.textContent = '分析';
  badge.title = '点击用模型分析这条 issue';
  bindAnalyze(badge, onAnalyze);

  anchor.insertAdjacentElement('afterend', badge);
}

/**
 * 预取模式下的「分析中」占位。
 *
 * 预取已在后台排队，这里只做视觉反馈，不提供点击入口。
 * 结果到达时 renderSignal 会先移除本占位。
 */
export function renderBusy(row: HTMLElement): void {
  const doc = row.ownerDocument;
  ensureStyle(doc);

  if (row.querySelector(BADGE_SELECTOR)) return;

  const anchor = findAnchor(row);
  if (!anchor) return;

  const badge = doc.createElement('span');
  badge.className = 'issuec-signal issuec-pending issuec-pending-busy';
  badge.setAttribute('data-issuec-signal', '');
  badge.textContent = '分析中…';

  anchor.insertAdjacentElement('afterend', badge);
}

/**
 * 预取结束仍未出结果的行，把「分析中」改成可点击的「分析」。
 *
 * 预取失败（模型不可达、单条报错）时不会推送结果，若不处理会永久停在「分析中」。
 */
export function finalizeBusy(row: HTMLElement, onAnalyze: () => void): void {
  const badge = row.querySelector<HTMLElement>('[data-issuec-signal].issuec-pending-busy');
  if (!badge) return;

  badge.classList.remove('issuec-pending-busy');
  badge.textContent = '分析';
  badge.title = '预取未完成，点击单独分析';
  bindAnalyze(badge, onAnalyze);
}

/** 把「分析中」复位为可点击的「分析」（分析失败时调用） */
export function resetPending(row: HTMLElement, onAnalyze: () => void): void {
  const badge = row.querySelector<HTMLElement>('[data-issuec-signal].issuec-pending-busy');
  if (!badge) {
    renderPending(row, onAnalyze);
    return;
  }
  badge.classList.remove('issuec-pending-busy');
  badge.textContent = '分析';
  badge.title = '点击用模型分析这条 issue';
  bindAnalyze(badge, onAnalyze);
}

/** 清空当前页所有徽标（导航或重新扫描时调用） */
export function clearSignals(doc: Document): void {
  doc.querySelectorAll(BADGE_SELECTOR).forEach((n) => n.remove());
}

// ---------- 列表页顶部摘要条（ADR-034） ----------

const SEVERITY_ORDER: ('critical' | 'high' | 'medium' | 'low')[] = [
  'critical',
  'high',
  'medium',
  'low',
];

export interface SummaryInput {
  key: { owner: string; repo: string; number: number };
  title: string;
  card: TriageCard;
}

/**
 * 渲染 / 更新列表页顶部摘要条。
 *
 * 减负的关键一步：列表页 30–100 条，即使每行都有徽标，用户仍要逐行扫。
 * 摘要条先回答「本页有多少急事、最急的三条是什么」，把「扫」变成「读两行」。
 *
 * 只在结果累计时更新，空状态也保留（显示「正在分析」），避免用户以为功能没生效。
 */
export function renderListSummary(doc: Document, items: SummaryInput[]): void {
  ensureStyle(doc);

  const anchor = doc.querySelector('[data-testid="issues-list-surface"]');
  if (!anchor) return;

  const existing = doc.getElementById(SUMMARY_ID);
  const box = existing ?? doc.createElement('div');
  if (!existing) {
    box.id = SUMMARY_ID;
    box.className = 'issuec-summary';
    anchor.insertAdjacentElement('beforebegin', box);
  }
  box.textContent = '';

  const counts: Record<string, number> = {};
  let spam = 0;
  let closed = 0;
  let inProgress = 0;
  const urgent: SummaryInput[] = [];
  for (const item of items) {
    if (item.card.isSpam) {
      spam++;
      continue;
    }
    // 已关闭的不计入「本页有多少急事」（ADR-037）：
    // 它们不需要处理，混进计数会让用户误以为积压很多。
    if (item.card.issueState === 'closed') {
      closed++;
      continue;
    }
    // 进行中的也不算「要你处理」（ADR-038）：有人在做，你不必插手。
    // 单独计数，让用户知道「这些在推进」，而不是混进待办里虚增积压。
    if (item.card.inProgress) {
      inProgress++;
      continue;
    }
    const sev = item.card.verdict?.severity;
    if (sev) {
      counts[sev] = (counts[sev] ?? 0) + 1;
      if (sev === 'critical' || sev === 'high') urgent.push(item);
    }
  }

  const head = doc.createElement('div');
  head.className = 'issuec-summary-head';

  const label = doc.createElement('span');
  label.textContent = `本页 ${items.length} 条已分析`;
  head.appendChild(label);

  for (const sev of SEVERITY_ORDER) {
    const n = counts[sev];
    if (!n) continue;
    const chip = doc.createElement('span');
    chip.className = 'issuec-summary-count';
    const dot = doc.createElement('span');
    dot.className = 'issuec-summary-dot';
    dot.style.background = severityColor(sev);
    chip.appendChild(dot);
    chip.appendChild(doc.createTextNode(`${SEVERITY_TEXT[sev] ?? sev} ${n}`));
    head.appendChild(chip);
  }

  if (spam) {
    const s = doc.createElement('span');
    s.className = 'issuec-summary-empty';
    s.textContent = `推广 ${spam}`;
    head.appendChild(s);
  }

  if (closed) {
    const c = doc.createElement('span');
    c.className = 'issuec-summary-empty';
    c.textContent = `已关闭 ${closed}`;
    head.appendChild(c);
  }

  if (inProgress) {
    const p = doc.createElement('span');
    p.className = 'issuec-summary-empty';
    p.textContent = `进行中 ${inProgress}`;
    head.appendChild(p);
  }

  // 全页没有需要动手的：明确说出来，比让用户自己数更有价值
  const actionable = items.length - spam - closed - inProgress;
  if (items.length > 0 && urgent.length === 0 && actionable <= 0) {
    const done = doc.createElement('div');
    done.className = 'issuec-summary-top';
    done.textContent =
      closed === items.length
        ? '本页 issue 均已关闭，无需处理。'
        : '本页没有需要你处理的 issue。';
    box.appendChild(head);
    box.appendChild(done);
    return;
  }

  box.appendChild(head);

  // 最急的三条：给出可点击直达链接，用户不必自己找
  if (urgent.length) {
    urgent.sort((a, b) => {
      const rank = (c: TriageCard) => SEVERITY_ORDER.indexOf(c.verdict?.severity ?? 'low');
      return rank(a.card) - rank(b.card);
    });
    const top = doc.createElement('div');
    top.className = 'issuec-summary-top';
    for (const item of urgent.slice(0, 3)) {
      const a = doc.createElement('a');
      a.className = 'issuec-summary-item';
      a.href = `https://github.com/${item.key.owner}/${item.key.repo}/issues/${item.key.number}`;
      a.textContent = `#${item.key.number} ${item.card.verdict?.oneLiner || item.title}`;
      top.appendChild(a);
    }
    box.appendChild(top);
  }
}

/** 移除摘要条（离开列表页时调用） */
export function clearListSummary(doc: Document): void {
  doc.getElementById(SUMMARY_ID)?.remove();
}
