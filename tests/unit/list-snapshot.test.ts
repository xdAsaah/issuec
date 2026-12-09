// @vitest-environment jsdom
// 用真实 GitHub 列表页快照验证（ADR-024 / ADR-034）。
//
// 单元测试里的 fixture 是我们自己写的，可能「看起来对」但和真实 DOM 不一致。
// 这份快照是 2026-12 从真实仓库抓下来的（spike/data/list-page.html，95 行），
// 用它跑解析 + 徽标 + 摘要条，才能确认功能在真实页面上真的生效。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { parseIssueList, parseRepoFromUrl } from '../../src/content/list';
import { renderListSummary, renderSignal } from '../../src/content/signals';
import { PROMPT_VERSION } from '../../src/shared/constants';
import type { TriageCard } from '../../src/shared/types';

const SNAPSHOT = readFileSync(join(process.cwd(), 'spike', 'data', 'list-page.html'), 'utf8');

function loadSnapshot(): Document {
  const doc = new DOMParser().parseFromString(SNAPSHOT, 'text/html');
  return doc;
}

function card(over: Partial<TriageCard> = {}): TriageCard {
  return {
    key: { owner: 'KKKKhazix', repo: 'agent-autoloop', number: 463 },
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
    verdict: { severity: 'high', severityReason: '影响多处', oneLiner: '一句话结论' },
    detailLevel: 'light',
    model: { provider: 'ollama', name: 'qwen2.5:7b' },
    generatedAt: 1,
    promptVersion: PROMPT_VERSION,
    ...over,
  };
}

describe('真实列表页快照验证', () => {
  it('能从快照解析出 issue 行（不是 0 行）', () => {
    const doc = loadSnapshot();
    const repo = parseRepoFromUrl('https://github.com/KKKKhazix/agent-autoloop/issues');
    expect(repo).not.toBeNull();
    const rows = parseIssueList(doc, repo!.owner, repo!.repo);
    // 快照是 95 行的真实列表页；只要 > 0 就说明选择器没有失效
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]?.key.number).toBeGreaterThan(0);
    expect(rows[0]?.title.length).toBeGreaterThan(0);
  });

  it('徽标能插进真实行结构，且带出一句话结论', () => {
    const doc = loadSnapshot();
    const repo = parseRepoFromUrl('https://github.com/KKKKhazix/agent-autoloop/issues')!;
    const rows = parseIssueList(doc, repo.owner, repo.repo);
    const row = rows[0]!.element;

    renderSignal(row, card({ key: rows[0]!.key }), () => {});

    const badge = row.querySelector('[data-issuec-signal]');
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toContain('一句话结论');
    expect(badge?.textContent).toContain('高');
  });

  it('摘要条能插到真实列表容器前，且不破坏原有列表', () => {
    const doc = loadSnapshot();
    const repo = parseRepoFromUrl('https://github.com/KKKKhazix/agent-autoloop/issues')!;
    const rows = parseIssueList(doc, repo.owner, repo.repo);
    const beforeCount = doc.querySelectorAll('li').length;

    renderListSummary(
      doc,
      rows.slice(0, 3).map((r) => ({ key: r.key, title: r.title, card: card({ key: r.key }) }))
    );

    const summary = doc.getElementById('issuec-page-summary');
    expect(summary).not.toBeNull();
    expect(summary?.textContent).toContain('本页 3 条已分析');
    expect(summary?.textContent).toContain('高 3');
    // 原有列表行数不变（摘要条只是新增一个兄弟节点）
    expect(doc.querySelectorAll('li').length).toBe(beforeCount);
  });

  it('快照里的 issue 号能被正确解析（抽查首行）', () => {
    const doc = loadSnapshot();
    const rows = parseIssueList(doc, 'KKKKhazix', 'agent-autoloop');
    // 真实快照首行是 #463
    expect(rows[0]?.key.number).toBe(463);
  });
});
