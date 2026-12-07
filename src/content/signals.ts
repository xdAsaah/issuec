// 列表页信号灯渲染（FR-06 / ADR-009）。
//
// 约束：
// - 只做轻量标记，不改变列表原有布局（徽标 absolute 展开，避免撑开行高）；
// - 点击徽标只展开理由，不跳转；
// - 样式一次性注入，全部类名带 issuec- 前缀，避免污染 GitHub 页面。
import type { TriageCard } from '@shared/types';

const STYLE_ID = 'issuec-signal-style';
const BADGE_SELECTOR = '[data-issuec-signal]';

const TYPE_TEXT: Record<TriageCard['type']['value'], string> = {
  bug: 'Bug',
  feature: '建议',
  question: '提问',
  docs: '文档',
  security: '安全',
  other: '其他',
};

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
@media (prefers-color-scheme: dark) {
  .issuec-chip {
    border-color: #30363d;
    background: #161b22;
    color: #e6edf3;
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

/** 质量色点：高绿、中黄、低红 */
function qualityColor(score: number): string {
  if (score >= 80) return '#1a7f37';
  if (score >= 60) return '#9a6700';
  return '#cf222e';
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
  line(`信息完整度 ${card.quality.score}`);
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

  const dot = doc.createElement('span');
  dot.className = 'issuec-dot';
  dot.style.background = qualityColor(card.quality.score);
  dot.title = `信息完整度 ${card.quality.score}`;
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
