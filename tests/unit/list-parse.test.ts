// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import { listStateFromUrl, parseIssueList, parseRepoFromUrl } from '../../src/content/list';

function docFrom(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html');
}

describe('parseRepoFromUrl', () => {
  it('识别仓库 issues 列表页', () => {
    expect(parseRepoFromUrl('https://github.com/facebook/react/issues')).toEqual({
      owner: 'facebook',
      repo: 'react',
    });
  });

  it('带查询串也能识别', () => {
    expect(parseRepoFromUrl('https://github.com/o/r/issues?q=is%3Aopen'))?.toEqual({
      owner: 'o',
      repo: 'r',
    });
  });

  it('详情页不当作列表页', () => {
    expect(parseRepoFromUrl('https://github.com/o/r/issues/123')).toBeNull();
  });

  it('非法 URL 返回 null', () => {
    expect(parseRepoFromUrl('nope')).toBeNull();
  });
});

describe('parseIssueList', () => {
  // 2026-12 实测的真实结构（跨 5 个页面/仓库验证，每页 25 行）
  const modernHtml = `
    <div data-testid="issues-list-surface">
      <ul role="list" data-listview-component="items-list">
        <li class="listItem__X41oTe" id="_R_6jqkqm5_-list-view-node-1_">
          <div data-listview-item-title-container="true">
            <h4><a data-testid="issue-listitem-title-link" href="https://github.com/o/r/issues/11">修复登录崩溃</a></h4>
          </div>
        </li>
        <li class="listItem__X41oTe" id="_R_6jqkqm5_-list-view-node-2_">
          <div data-listview-item-title-container="true">
            <h4><a data-testid="issue-listitem-title-link" href="https://github.com/o/r/issues/12">增加深色模式</a></h4>
          </div>
        </li>
      </ul>
    </div>
  `;

  // PR 列表的 testid 是 listitem-title-link（无 issue- 前缀），需同样支持
  const prListHtml = `
    <ul data-listview-component="items-list">
      <li id="x-list-view-node-1_">
        <div data-listview-item-title-container="true">
          <h3><a data-testid="listitem-title-link" href="https://github.com/o/r/issues/31">PR 列表里的 issue 链接</a></h3>
        </div>
      </li>
    </ul>
  `;

  // 旧版结构（2026-12 前），验证兜底仍可用
  const legacyHtml = `
    <li class="js-issue-row">
      <a href="/o/r/issues/21">旧版标题一</a>
    </li>
  `;

  it('解析真实新版列表结构（25 行同款 DOM）', () => {
    const rows = parseIssueList(docFrom(modernHtml), 'o', 'r');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.key.number).toBe(11);
    expect(rows[0]?.title).toBe('修复登录崩溃');
    expect(rows[1]?.key.number).toBe(12);
  });

  it('兼容 PR 列表的 listitem-title-link（无 issue- 前缀）', () => {
    const rows = parseIssueList(docFrom(prListHtml), 'o', 'r');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.key.number).toBe(31);
  });

  it('新版为空时回退旧版类名', () => {
    const rows = parseIssueList(docFrom(legacyHtml), 'o', 'r');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.key.number).toBe(21);
  });

  it('两种 DOM 都不存在时返回空数组', () => {
    expect(parseIssueList(docFrom('<div></div>'), 'o', 'r')).toEqual([]);
  });

  it('同一 issue 重复出现只保留一次', () => {
    const html = `
      <ul data-listview-component="items-list">
        <li id="a-list-view-node-1_"><a data-testid="issue-listitem-title-link" href="/o/r/issues/1">A</a></li>
        <li id="b-list-view-node-2_"><a data-testid="issue-listitem-title-link" href="/o/r/issues/1">A</a></li>
      </ul>
    `;
    expect(parseIssueList(docFrom(html), 'o', 'r')).toHaveLength(1);
  });

  it('缺少 issue 链接的行被跳过', () => {
    const html = `
      <ul data-listview-component="items-list">
        <li id="a-list-view-node-1_"><span>无链接</span></li>
      </ul>
    `;
    expect(parseIssueList(docFrom(html), 'o', 'r')).toEqual([]);
  });

  it('owner/repo 使用调用方传入值，不信任 href 中的路径', () => {
    const html = `
      <ul data-listview-component="items-list">
        <li id="a-list-view-node-1_"><a data-testid="issue-listitem-title-link" href="/other/repo/issues/5">X</a></li>
      </ul>
    `;
    const rows = parseIssueList(docFrom(html), 'o', 'r');
    expect(rows[0]?.key.owner).toBe('o');
    expect(rows[0]?.key.repo).toBe('r');
  });

  it('旧选择器 issue-row 已失效，但仍在兜底列表中', () => {
    // 保留这条是为了提醒：2026-12 实测该选择器命中 0，
    // 若未来 GitHub 回滚结构仍能工作。
    const html = `<div data-testid="issue-row"><a href="/o/r/issues/9">X</a></div>`;
    expect(parseIssueList(docFrom(html), 'o', 'r')).toHaveLength(1);
  });
});

/**
 * 已关闭列表页识别（ADR-037）。
 *
 * 场景：用户点「Closed」翻历史 issue，整页都是已解决的。
 * 不识别的话，预取会对 30 条各跑一次模型（单条 4–20s），纯属浪费。
 */
describe('listStateFromUrl', () => {
  it('识别 is:closed', () => {
    expect(listStateFromUrl('https://github.com/o/r/issues?q=is%3Aissue+is%3Aclosed')).toBe('closed');
  });

  it('识别未编码的 is:closed', () => {
    expect(listStateFromUrl('https://github.com/o/r/issues?q=is:issue+is:closed')).toBe('closed');
  });

  it('识别 is:open', () => {
    expect(listStateFromUrl('https://github.com/o/r/issues?q=is%3Aissue+is%3Aopen')).toBe('open');
  });

  it('默认列表页（无状态筛选）返回 null，按 open 处理', () => {
    expect(listStateFromUrl('https://github.com/o/r/issues')).toBeNull();
  });

  it('只按关键词筛（无 is:closed）返回 null', () => {
    expect(listStateFromUrl('https://github.com/o/r/issues?q=crashes')).toBeNull();
  });

  it('非法 URL 返回 null 而不抛错', () => {
    expect(listStateFromUrl('not-a-url')).toBeNull();
  });
});
