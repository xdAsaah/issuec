import { describe, expect, it } from 'vitest';

import {
  assigneeCandidates,
  filterApplied,
  labelCandidates,
  milestoneCandidates,
  toSuggestedActions,
} from '../../src/background/evidence/actions';
import {
  extractFilePathsFromText,
  matchOwners,
  normalizeOwner,
  parseCodeowners,
} from '../../src/background/evidence/codeowners';
import type { IssueBundle } from '../../src/background/github/types';

function bundle(over: Partial<IssueBundle> = {}): IssueBundle {
  return {
    key: { owner: 'o', repo: 'r', number: 1 },
    title: 't',
    body: 'b',
    state: 'OPEN',
    author: 'alice',
    labels: [],
    assignees: [],
    milestone: null,
    comments: [],
    linkedPrs: [],
    codeowners: null,
    templateFiles: [],
    repoLabels: [],
    openMilestones: [],
    ...over,
  };
}

describe('parseCodeowners', () => {
  it('解析 pattern 与 owners', () => {
    const rules = parseCodeowners('src/auth/** @alice @bob');
    expect(rules[0]?.pattern).toBe('src/auth/**');
    expect(rules[0]?.owners).toEqual(['@alice', '@bob']);
  });

  it('忽略注释与空行', () => {
    const rules = parseCodeowners('# comment\n\nsrc/** @alice');
    expect(rules).toHaveLength(1);
  });

  it('无 owner 的行被忽略', () => {
    expect(parseCodeowners('src/**')).toHaveLength(0);
  });

  it('null 输入返回空数组', () => {
    expect(parseCodeowners(null)).toEqual([]);
  });

  it('行尾注释被剥离', () => {
    const rules = parseCodeowners('src/** @alice # 主负责人');
    expect(rules[0]?.owners).toEqual(['@alice']);
  });
});

describe('matchOwners', () => {
  const rules = parseCodeowners(
    ['* @fallback', 'src/** @alice', 'src/auth/** @bob'].join('\n')
  );

  it('最长匹配优先', () => {
    const m = matchOwners(rules, ['src/auth/login.ts']);
    expect(m[0]?.owners).toEqual(['@bob']);
  });

  it('次长匹配生效', () => {
    const m = matchOwners(rules, ['src/api/user.ts']);
    expect(m[0]?.owners).toEqual(['@alice']);
  });

  it('通配符兜底', () => {
    const m = matchOwners(rules, ['README.md']);
    expect(m[0]?.owners).toEqual(['@fallback']);
  });

  it('多个文件命中不同规则', () => {
    const m = matchOwners(rules, ['src/auth/a.ts', 'README.md']);
    expect(m).toHaveLength(2);
  });

  it('同一规则只出现一次', () => {
    const m = matchOwners(rules, ['src/a.ts', 'src/b.ts']);
    expect(m).toHaveLength(1);
  });

  it('无匹配时返回空数组', () => {
    expect(matchOwners(parseCodeowners('docs/** @x'), ['src/a.ts'])).toEqual([]);
  });
});

describe('extractFilePathsFromText', () => {
  it('提取行内路径', () => {
    expect(extractFilePathsFromText('see worker/agents.ts:92')).toContain('worker/agents.ts');
  });

  it('提取反引号包裹的路径并去掉行号', () => {
    const p = extractFilePathsFromText('in `kernel/decide.ts:287`');
    expect(p).toContain('kernel/decide.ts');
  });

  it('无路径时返回空数组', () => {
    expect(extractFilePathsFromText('no paths here')).toEqual([]);
  });
});

describe('normalizeOwner', () => {
  it('去掉 @ 前缀', () => {
    expect(normalizeOwner('@alice')).toBe('alice');
  });

  it('无前缀时原样返回', () => {
    expect(normalizeOwner('alice')).toBe('alice');
  });
});

describe('labelCandidates', () => {
  it('只返回仓库真实存在的 label', () => {
    const c = labelCandidates('bug', ['bug', 'documentation']);
    expect(c).toHaveLength(1);
    expect(c[0]?.value).toBe('bug');
  });

  it('仓库无匹配 label 时返回空，不凭空造', () => {
    expect(labelCandidates('bug', ['docs', 'help wanted'])).toEqual([]);
  });

  it('大小写不敏感匹配并保留仓库原始写法', () => {
    const c = labelCandidates('bug', ['BUG']);
    expect(c[0]?.value).toBe('BUG');
  });

  it('other 类型无候选', () => {
    expect(labelCandidates('other', ['bug', 'enhancement'])).toEqual([]);
  });

  it('同一 label 不重复', () => {
    const c = labelCandidates('bug', ['bug', 'Bug', 'BUG']);
    expect(c).toHaveLength(1);
  });
});

describe('filterApplied', () => {
  it('过滤已贴上的 label', () => {
    const c = filterApplied(
      [{ kind: 'label', value: 'bug', source: 'label-hint' }],
      bundle({ labels: ['bug'] })
    );
    expect(c).toEqual([]);
  });

  it('保留未贴上的 label', () => {
    const c = filterApplied(
      [{ kind: 'label', value: 'bug', source: 'label-hint' }],
      bundle({ labels: ['docs'] })
    );
    expect(c).toHaveLength(1);
  });
});

describe('assigneeCandidates', () => {
  it('过滤已指派的人', () => {
    const c = assigneeCandidates(['alice', 'bob'], bundle({ assignees: ['alice'] }));
    expect(c.map((x) => x.value)).toEqual(['bob']);
  });

  it('去重', () => {
    const c = assigneeCandidates(['alice', 'Alice'], bundle());
    expect(c).toHaveLength(1);
  });
});

describe('milestoneCandidates', () => {
  it('已有 milestone 时不再建议', () => {
    expect(milestoneCandidates(bundle({ milestone: 'v1' }))).toEqual([]);
  });

  it('只有一个开放 milestone 时才建议', () => {
    const c = milestoneCandidates(bundle({ openMilestones: ['v2'] }));
    expect(c[0]?.value).toBe('v2');
  });

  it('多个开放 milestone 时不做猜测', () => {
    expect(milestoneCandidates(bundle({ openMilestones: ['v2', 'v3'] }))).toEqual([]);
  });
});

describe('toSuggestedActions', () => {
  it('无对应证据的动作被丢弃', () => {
    const actions = toSuggestedActions(
      [{ kind: 'label', value: 'bug', source: 'label-hint' }],
      {}
    );
    expect(actions).toEqual([]);
  });

  it('有证据时生成动作并带 evidenceIds', () => {
    const actions = toSuggestedActions(
      [{ kind: 'label', value: 'bug', source: 'label-hint' }],
      { label: 'labels' }
    );
    expect(actions[0]?.evidenceIds).toEqual(['labels']);
  });

  it('label 候选置信度高于其他来源', () => {
    const a = toSuggestedActions(
      [
        { kind: 'label', value: 'bug', source: 'label-hint' },
        { kind: 'assignee', value: 'alice', source: 'codeowner' },
      ],
      { label: 'l', assignee: 'c' }
    );
    expect(a[0]!.confidence).toBeGreaterThan(a[1]!.confidence);
  });
});
