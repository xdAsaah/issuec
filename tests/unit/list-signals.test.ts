// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import {
  clearSignals,
  finalizeBusy,
  renderBusy,
  renderPending,
  renderSignal,
} from '../../src/content/signals';
import { originPatternFromUrl } from '../../src/shared/permissions';
import { PROMPT_VERSION } from '../../src/shared/constants';
import type { TriageCard } from '../../src/shared/types';

function card(over: Partial<TriageCard> = {}): TriageCard {
  return {
    key: { owner: 'o', repo: 'r', number: 7 },
    issueTitle: '标题',
    type: { value: 'bug', confidence: 0.9, rationale: '' },
    quality: { gaps: [] },
    duplicates: [],
    owners: [],
    actions: [],
    evidence: [],
    isSpam: false,
    spamReason: '',
    report: null,
    verdict: null,
    detailLevel: 'full',
    model: { provider: 'ollama', name: 'qwen2.5:7b' },
    generatedAt: 1,
    promptVersion: PROMPT_VERSION,
    ...over,
  };
}

function row(): HTMLElement {
  const doc = document;
  doc.body.innerHTML = `
    <li class="js-issue-row" id="row">
      <a href="/o/r/issues/7">某标题</a>
    </li>
  `;
  const el = doc.getElementById('row');
  if (!el) throw new Error('fixture 缺失');
  return el as HTMLElement;
}

describe('originPatternFromUrl', () => {
  it('保留端口，路径归一为 /*', () => {
    expect(originPatternFromUrl('http://localhost:11434/v1')).toBe('http://localhost:11434/*');
  });

  it('https 云端端点', () => {
    expect(originPatternFromUrl('https://api.openai.com/v1')).toBe('https://api.openai.com/*');
  });

  it('非 http(s) 协议返回 null', () => {
    expect(originPatternFromUrl('file:///c:/x')).toBeNull();
  });

  it('非法地址返回 null', () => {
    expect(originPatternFromUrl('not-a-url')).toBeNull();
  });
});

describe('列表信号灯渲染', () => {
  it('渲染类型、质量点与重复标记', () => {
    const el = row();
    renderSignal(el, card({ duplicates: [{ number: 3, title: 'd', similarity: 0.4, reason: 'r', state: 'open' }] }));

    const badge = el.querySelector('[data-issuec-signal]');
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toContain('Bug');
    expect(badge?.textContent).toContain('重复 1');
    expect(el.querySelector('.issuec-dot')).not.toBeNull();
  });

  it('重复渲染只保留一个徽标', () => {
    const el = row();
    renderSignal(el, card());
    renderSignal(el, card());
    expect(el.querySelectorAll('[data-issuec-signal]')).toHaveLength(1);
  });

  it('点击徽标切换理由面板，且不跳转', () => {
    const el = row();
    renderSignal(el, card());
    const badge = el.querySelector<HTMLElement>('[data-issuec-signal]');
    const detail = el.querySelector<HTMLElement>('.issuec-detail');
    expect(detail?.hidden).toBe(true);

    badge?.click();
    expect(detail?.hidden).toBe(false);

    badge?.click();
    expect(detail?.hidden).toBe(true);
  });

  it('理由面板包含缺失项与建议负责人', () => {
    const el = row();
    renderSignal(
      el,
      card({
        quality: {
          score: 40,
          gaps: [{ field: '复现步骤', description: 'x', severity: 'blocking' }],
          deductions: [],
        },
        owners: [{ login: 'alice', evidenceIds: ['e1'] }],
      })
    );
    const text = el.querySelector('.issuec-detail')?.textContent ?? '';
    expect(text).toContain('复现步骤');
    expect(text).toContain('@alice');
  });

  it('按需模式占位在点击后才触发回调', () => {
    const el = row();
    let called = 0;
    renderPending(el, () => called++);

    const badge = el.querySelector<HTMLElement>('[data-issuec-signal]');
    expect(badge?.textContent).toBe('分析');
    expect(called).toBe(0);

    badge?.click();
    expect(called).toBe(1);
    expect(badge?.textContent).toBe('分析中…');
  });

  it('占位徽标不会重复插入', () => {
    const el = row();
    renderPending(el, () => {});
    renderPending(el, () => {});
    expect(el.querySelectorAll('[data-issuec-signal]')).toHaveLength(1);
  });

  it('预取占位无点击入口，收尾后可点击', () => {
    const el = row();
    renderBusy(el);
    const badge = el.querySelector<HTMLElement>('[data-issuec-signal]');
    expect(badge?.textContent).toBe('分析中…');

    let called = 0;
    finalizeBusy(el, () => called++);
    expect(badge?.textContent).toBe('分析');

    badge?.click();
    expect(called).toBe(1);
  });

  it('clearSignals 清空所有徽标', () => {
    const el = row();
    renderSignal(el, card());
    clearSignals(document);
    expect(document.querySelectorAll('[data-issuec-signal]')).toHaveLength(0);
  });
});
