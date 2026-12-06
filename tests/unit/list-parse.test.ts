// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import { parseIssueList, parseRepoFromUrl } from '../../src/content/list';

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
  const modernHtml = `
    <div data-testid="issue-row">
      <a href="/o/r/issues/11">修复登录崩溃</a>
    </div>
    <div data-testid="issue-row">
      <a href="/o/r/issues/12">增加深色模式</a>
    </div>
  `;

  const legacyHtml = `
    <li class="js-issue-row">
      <a href="/o/r/issues/21">旧版标题一</a>
    </li>
  `;

  it('解析新版 data-testid 行', () => {
    const rows = parseIssueList(docFrom(modernHtml), 'o', 'r');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.key.number).toBe(11);
    expect(rows[0]?.title).toBe('修复登录崩溃');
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
      <div data-testid="issue-row"><a href="/o/r/issues/1">A</a></div>
      <div data-testid="issue-row"><a href="/o/r/issues/1">A</a></div>
    `;
    expect(parseIssueList(docFrom(html), 'o', 'r')).toHaveLength(1);
  });

  it('缺少 issue 链接的行被跳过', () => {
    const html = `<div data-testid="issue-row"><span>无链接</span></div>`;
    expect(parseIssueList(docFrom(html), 'o', 'r')).toEqual([]);
  });

  it('owner/repo 使用调用方传入值，不信任 href 中的路径', () => {
    const html = `<div data-testid="issue-row"><a href="/other/repo/issues/5">X</a></div>`;
    const rows = parseIssueList(docFrom(html), 'o', 'r');
    expect(rows[0]?.key.owner).toBe('o');
    expect(rows[0]?.key.repo).toBe('r');
  });
});
