// @vitest-environment jsdom
import { describe, expect, it, beforeEach } from 'vitest';

import { clearListSummary, renderListSummary, type SummaryInput } from '../../src/content/signals';
import { PROMPT_VERSION } from '../../src/shared/constants';
import type { TriageCard, Verdict } from '../../src/shared/types';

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
    detailLevel: 'light',
    model: { provider: 'ollama', name: 'qwen2.5:7b' },
    generatedAt: 1,
    promptVersion: PROMPT_VERSION,
    ...over,
  };
}

function verdict(severity: Verdict['severity'], oneLiner = '一句话'): Verdict {
  return { severity, severityReason: '理由', oneLiner };
}

function item(number: number, c: TriageCard): SummaryInput {
  return { key: { owner: 'o', repo: 'r', number }, title: `标题${number}`, card: c };
}

beforeEach(() => {
  document.body.innerHTML = '<div data-testid="issues-list-surface"></div>';
});

describe('列表页顶部摘要条（ADR-034）', () => {
  it('按严重度聚合计数', () => {
    renderListSummary(document, [
      item(1, card({ verdict: verdict('critical') })),
      item(2, card({ verdict: verdict('high') })),
      item(3, card({ verdict: verdict('high') })),
      item(4, card({ verdict: verdict('low') })),
    ]);

    const text = document.getElementById('issuec-page-summary')?.textContent ?? '';
    expect(text).toContain('本页 4 条已分析');
    expect(text).toContain('严重 1');
    expect(text).toContain('高 2');
    expect(text).toContain('低 1');
  });

  it('推广内容单独计数，不占用严重度', () => {
    renderListSummary(document, [
      item(1, card({ isSpam: true })),
      item(2, card({ verdict: verdict('high') })),
    ]);
    const text = document.getElementById('issuec-page-summary')?.textContent ?? '';
    expect(text).toContain('推广 1');
    expect(text).toContain('高 1');
  });

  it('最急三条给出可点击链接与一句话', () => {
    renderListSummary(document, [
      item(1, card({ verdict: verdict('critical', '数据会丢') })),
      item(2, card({ verdict: verdict('high', '功能不可用') })),
      item(3, card({ verdict: verdict('medium', '局部异常') })),
    ]);

    const links = document.querySelectorAll('#issuec-page-summary a.issuec-summary-item');
    // critical + high 两条，medium 不进「最急」
    expect(links.length).toBe(2);
    expect(links[0]?.textContent).toContain('数据会丢');
    expect(links[0]?.getAttribute('href')).toContain('/issues/1');
  });

  it('没有 verdict 的卡片只计数不报错', () => {
    renderListSummary(document, [item(1, card())]);
    const text = document.getElementById('issuec-page-summary')?.textContent ?? '';
    expect(text).toContain('本页 1 条已分析');
  });

  it('重复渲染复用同一节点，不叠加', () => {
    renderListSummary(document, [item(1, card({ verdict: verdict('high') }))]);
    renderListSummary(document, [item(1, card({ verdict: verdict('high') }))]);
    expect(document.querySelectorAll('#issuec-page-summary').length).toBe(1);
  });

  it('clearListSummary 移除节点', () => {
    renderListSummary(document, [item(1, card({ verdict: verdict('high') }))]);
    clearListSummary(document);
    expect(document.getElementById('issuec-page-summary')).toBeNull();
  });

  it('没有列表容器时不插入（详情页调用安全）', () => {
    document.body.innerHTML = '<div></div>';
    renderListSummary(document, [item(1, card({ verdict: verdict('high') }))]);
    expect(document.getElementById('issuec-page-summary')).toBeNull();
  });
});
