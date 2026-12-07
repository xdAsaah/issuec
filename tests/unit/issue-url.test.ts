import { describe, expect, it } from 'vitest';

import { parseIssueFromUrl } from '../../src/shared/issue-url';

describe('parseIssueFromUrl（shared，供 background/sidepanel 兜底识别）', () => {
  it('识别标准 issue 详情页', () => {
    expect(parseIssueFromUrl('https://github.com/o/r/issues/123')).toEqual({
      owner: 'o',
      repo: 'r',
      number: 123,
    });
  });

  it('忽略查询串与锚点', () => {
    expect(parseIssueFromUrl('https://github.com/o/r/issues/9?foo=1#x')?.number).toBe(9);
  });

  it('尾部斜杠也能识别', () => {
    expect(parseIssueFromUrl('https://github.com/o/r/issues/7/')?.number).toBe(7);
  });

  it('列表页不算 issue 详情页', () => {
    expect(parseIssueFromUrl('https://github.com/o/r/issues')).toBeNull();
  });

  it('PR 页不算 issue', () => {
    expect(parseIssueFromUrl('https://github.com/o/r/pull/1')).toBeNull();
  });

  it('issue 下的子路径（如 #issuecomment 锚点）仍识别', () => {
    expect(parseIssueFromUrl('https://github.com/o/r/issues/5#issuecomment-1')?.number).toBe(5);
  });

  it('非法 URL 返回 null 而非抛错', () => {
    expect(parseIssueFromUrl('not-a-url')).toBeNull();
  });
});
