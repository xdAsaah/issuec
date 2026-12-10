import { describe, expect, it } from 'vitest';

import {
  extractGraphqlError,
  parseIssueBundle,
  parseRepoOpenIssues,
  parseSearchResponse,
} from '../../src/background/github/parsers';

const KEY = { owner: 'o', repo: 'r', number: 7 };

const FULL = {
  data: {
    repository: {
      nameWithOwner: 'o/r',
      issue: {
        title: 'T',
        body: 'B',
        state: 'OPEN',
        author: { login: 'alice' },
        labels: { nodes: [{ name: 'bug' }, { name: 'p1' }] },
        assignees: { nodes: [{ login: 'bob' }] },
        milestone: { title: 'v1' },
        comments: {
          nodes: [{ author: { login: 'carol' }, body: 'hi', createdAt: '2026-01-01' }],
        },
        timelineItems: {
          nodes: [
            { source: { number: 12, title: 'fix it', state: 'MERGED' } },
            { source: { number: 13, title: 'also', state: 'OPEN' } },
          ],
        },
      },
      codeowners: { text: 'src/** @alice' },
      rootCodeowners: null,
      docsCodeowners: null,
      templates: { entries: [{ name: 'bug.yml', type: 'blob' }, { name: 'config.yml', type: 'blob' }] },
    },
  },
};

describe('parseIssueBundle', () => {
  it('完整响应解析出全部字段', () => {
    const b = parseIssueBundle(FULL, KEY);
    expect(b.title).toBe('T');
    expect(b.author).toBe('alice');
    expect(b.labels).toEqual(['bug', 'p1']);
    expect(b.assignees).toEqual(['bob']);
    expect(b.milestone).toBe('v1');
    expect(b.comments).toHaveLength(1);
    expect(b.linkedPrs).toHaveLength(2);
    expect(b.codeowners).toBe('src/** @alice');
    expect(b.templateFiles).toEqual(['bug.yml', 'config.yml']);
  });

  it('缺少 repository 时抛错', () => {
    expect(() => parseIssueBundle({ data: { repository: null } }, KEY)).toThrow('repository not found');
  });

  it('缺少 issue 时抛错', () => {
    expect(() =>
      parseIssueBundle({ data: { repository: { issue: null } } }, KEY)
    ).toThrow('not found');
  });

  it('空 body / 空标签 / 空评论时给安全默认值', () => {
    const b = parseIssueBundle(
      { data: { repository: { issue: { title: 't' } } } },
      KEY
    );
    expect(b.body).toBe('');
    expect(b.labels).toEqual([]);
    expect(b.comments).toEqual([]);
    expect(b.linkedPrs).toEqual([]);
    expect(b.codeowners).toBeNull();
    expect(b.templateFiles).toEqual([]);
  });

  it('CODEOWNERS 按 .github → 根目录 → docs 顺序回退', () => {
    const b = parseIssueBundle(
      {
        data: {
          repository: {
            issue: { title: 't' },
            codeowners: null,
            rootCodeowners: { text: 'root' },
            docsCodeowners: { text: 'docs' },
          },
        },
      },
      KEY
    );
    expect(b.codeowners).toBe('root');
  });

  it('timeline 中缺 number 的节点被忽略', () => {
    const b = parseIssueBundle(
      {
        data: {
          repository: {
            issue: {
              title: 't',
              timelineItems: { nodes: [{ source: { title: 'no number' } }, { source: null }] },
            },
          },
        },
      },
      KEY
    );
    expect(b.linkedPrs).toEqual([]);
  });
});

describe('extractGraphqlError', () => {
  it('有 errors 时返回首条消息', () => {
    expect(extractGraphqlError({ errors: [{ message: 'Bad credentials' }] })).toBe('Bad credentials');
  });

  it('无 errors 时返回 null', () => {
    expect(extractGraphqlError({ data: {} })).toBeNull();
  });
});

describe('parseSearchResponse', () => {
  const res = {
    data: {
      search: {
        nodes: [
          { number: 1, title: 'a', body: 'x', state: 'OPEN' },
          { number: 7, title: 'self', body: 'y', state: 'OPEN' },
          { number: 2, title: 'b', body: 'z', state: 'CLOSED' },
        ],
      },
    },
  };

  it('排除当前 issue 自身', () => {
    const hits = parseSearchResponse(res, 7);
    expect(hits.map((h) => h.number)).toEqual([1, 2]);
  });

  it('缺字段的节点被过滤', () => {
    const hits = parseSearchResponse({ data: { search: { nodes: [{ title: 'no num' }] } } }, 7);
    expect(hits).toEqual([]);
  });

  it('空结果返回空数组', () => {
    expect(parseSearchResponse({ data: { search: { nodes: [] } } }, 7)).toEqual([]);
  });
});

describe('parseRepoOpenIssues（ADR-055）', () => {
  it('解析列表与分页信息', () => {
    const page = parseRepoOpenIssues({
      data: {
        repository: {
          issues: {
            pageInfo: { hasNextPage: true, endCursor: 'c1' },
            nodes: [
              { number: 3, title: 'c', updatedAt: '2026-01-01T00:00:00Z' },
              { number: 1, title: 'a', updatedAt: '2026-01-02T00:00:00Z' },
            ],
          },
        },
      },
    });
    expect(page.items.map((i) => i.number)).toEqual([3, 1]);
    expect(page.hasNextPage).toBe(true);
    expect(page.endCursor).toBe('c1');
  });

  it('跳过 null / 缺字段节点，不让一条坏数据毁掉整页', () => {
    const page = parseRepoOpenIssues({
      data: {
        repository: {
          issues: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [null, { title: 'no num' }, { number: 9, title: 'ok' }],
          },
        },
      },
    });
    expect(page.items.map((i) => i.number)).toEqual([9]);
    expect(page.hasNextPage).toBe(false);
  });

  it('updatedAt 缺失时给空串而不是 undefined', () => {
    const page = parseRepoOpenIssues({
      data: { repository: { issues: { nodes: [{ number: 2, title: 'x' }] } } },
    });
    expect(page.items[0]?.updatedAt).toBe('');
  });

  it('仓库不存在时抛错，由调用方转成用户可见错误', () => {
    expect(() => parseRepoOpenIssues({ data: { repository: null } })).toThrow();
  });
});
