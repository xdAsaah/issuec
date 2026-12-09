// 代码位置校验（ADR-027）。
//
// 核心回归用例来自实测：#21 模型给出 3 个位置，其中 2 个在原文中不存在。
// 若不拦截，用户会看到可信度很高但一半是假的证据区。
import { describe, expect, it } from 'vitest';

import {
  extractLocationsFromText,
  isInIssueText,
  parseLocation,
  resolveLocations,
  resolveReportLocations,
} from '../../src/background/evidence/locations';

describe('parseLocation', () => {
  it('解析 path:line', () => {
    const r = parseLocation('worker/agents.ts:92');
    expect(r.path).toBe('worker/agents.ts');
    expect(r.line).toBe(92);
  });

  it('解析行号区间，取起始行', () => {
    const r = parseLocation('cli/main.ts:239-251');
    expect(r.path).toBe('cli/main.ts');
    expect(r.line).toBe(239);
  });

  it('无行号时 line 为 null，path 保留原串', () => {
    const r = parseLocation('worker/agents.ts');
    expect(r.path).toBe('worker/agents.ts');
    expect(r.line).toBeNull();
  });

  it('反斜杠统一成正斜杠', () => {
    const r = parseLocation('src\\worker\\agents.ts:12');
    expect(r.path).toBe('src/worker/agents.ts');
  });

  it('完全无法识别的串不抛错', () => {
    const r = parseLocation('某个地方');
    expect(r.line).toBeNull();
    expect(r.path).toBe('某个地方');
  });
});

describe('extractLocationsFromText', () => {
  it('从自由文本里提取位置', () => {
    const text = '问题在 worker/agents.ts:92 的 tail()，另外 cli/status.ts:141 也受影响';
    const got = extractLocationsFromText(text);
    expect(got).toContain('worker/agents.ts:92');
    expect(got).toContain('cli/status.ts:141');
  });

  it('无位置时返回空数组', () => {
    expect(extractLocationsFromText('这是一段没有路径的说明')).toEqual([]);
  });
});

describe('isInIssueText（闸①：防编造）', () => {
  const issueText = `问题在 worker/agents.ts:92 的 tail()。\n另外 cli/status.ts:141 也受影响。`;

  it('完整串出现 → 通过', () => {
    expect(isInIssueText(parseLocation('worker/agents.ts:92'), issueText)).toBe(true);
  });

  it('原文完全没有的位置 → 拒绝', () => {
    expect(isInIssueText(parseLocation('kernel/decide.ts:379'), issueText)).toBe(false);
  });

  it('路径存在但行号不对 → 拒绝', () => {
    expect(isInIssueText(parseLocation('worker/agents.ts:999'), issueText)).toBe(false);
  });

  it('路径存在且行号数字在原文别处出现 → 通过', () => {
    // 模型把 "worker/agents.ts" 和行号分开写的情况
    const text = '文件 worker/agents.ts 的第 92 行有问题';
    expect(isInIssueText(parseLocation('worker/agents.ts:92'), text)).toBe(true);
  });

  it('无行号但路径存在 → 通过', () => {
    expect(isInIssueText(parseLocation('worker/agents.ts'), issueText)).toBe(true);
  });
});

describe('resolveLocations（闸① + 闸③）', () => {
  const key = { owner: 'o', repo: 'r', number: 1 };
  const issueText = '问题在 worker/agents.ts:92 的 tail()。';

  const fetchFile = async (path: string): Promise<string | null> => {
    if (path === 'worker/agents.ts') {
      // 第 92 行故意放一行可识别的内容
      const lines = Array.from({ length: 100 }, (_, i) =>
        i === 91 ? '  const tail = s.slice(-300);' : `// line ${i + 1}`
      );
      return lines.join('\n');
    }
    return null;
  };

  it('#21 回归：编造的位置被丢弃，真实的保留', async () => {
    // 实测模型对 #21 给出的三个位置，其中两个原文中不存在
    const text = '问题在 cli/main.ts:239-251 的判定逻辑。';
    const got = await resolveLocations(
      ['cli/main.ts:242-248', 'cli/main.ts:258-260', 'cli/main.ts:239-251'],
      { key, token: 't', issueText: text, fetchFile }
    );
    // ADR-029：路径存在但行号错的降级为「只保留路径」，故 3 条都保留但只有 1 条带行号
    expect(got.length).toBeGreaterThanOrEqual(1);
    const withLine = got.filter((g) => g.line !== null);
    expect(withLine).toHaveLength(1);
    expect(withLine[0]?.line).toBe(239);
  });

  it('路径在原文但行号是编的 → 降级为只保留路径（ADR-029）', async () => {
    const text = '问题在 worker/agents.ts 的 tail()。';
    const got = await resolveLocations(['worker/agents.ts:999'], {
      key,
      token: 't',
      issueText: text,
      fetchFile: async () => '// code',
    });
    expect(got).toHaveLength(1);
    expect(got[0]?.path).toBe('worker/agents.ts');
    expect(got[0]?.line).toBeNull(); // 行号被剔除，不误导
  });

  it('通过闸①后取回真实代码行', async () => {
    const got = await resolveLocations(['worker/agents.ts:92'], {
      key,
      token: 't',
      issueText,
      fetchFile,
    });
    expect(got).toHaveLength(1);
    expect(got[0]?.code).toBe('const tail = s.slice(-300);');
  });

  it('取不到文件时保留位置，code 为 null', async () => {
    const got = await resolveLocations(['worker/agents.ts:92'], {
      key,
      token: 't',
      issueText,
      fetchFile: async () => null,
    });
    expect(got).toHaveLength(1);
    expect(got[0]?.code).toBeNull();
  });

  it('行号越界时 code 为 null，位置仍保留', async () => {
    const got = await resolveLocations(['worker/agents.ts:999'], {
      key,
      token: 't',
      issueText: '问题在 worker/agents.ts:999 处',
      fetchFile: async () => '只有一行',
    });
    expect(got).toHaveLength(1);
    expect(got[0]?.code).toBeNull();
  });

  it('重复位置去重', async () => {
    const got = await resolveLocations(['worker/agents.ts:92', 'worker/agents.ts:92'], {
      key,
      token: 't',
      issueText,
      fetchFile,
    });
    expect(got).toHaveLength(1);
  });

  it('全部编造时返回空数组', async () => {
    const got = await resolveLocations(['fake/file.ts:1', 'another/fake.ts:2'], {
      key,
      token: 't',
      issueText,
      fetchFile,
    });
    expect(got).toEqual([]);
  });
});

describe('resolveReportLocations（兜底提取）', () => {
  const key = { owner: 'o', repo: 'r', number: 1 };
  const issueText = '问题在 worker/agents.ts:92 的 tail()。';

  it('locations 全被拦掉时，从根因/下一步里再提取', async () => {
    const got = await resolveReportLocations(
      ['nonexistent/x.ts:1'],
      '根因在 worker/agents.ts:92，建议修 tail()',
      { key, token: 't', issueText, fetchFile: async () => '// code' }
    );
    expect(got).toHaveLength(1);
    expect(got[0]?.path).toBe('worker/agents.ts');
  });

  it('locations 有通过项时不再兜底', async () => {
    const got = await resolveReportLocations(
      ['worker/agents.ts:92'],
      '根因在 cli/status.ts:141',
      { key, token: 't', issueText, fetchFile: async () => '// code' }
    );
    expect(got).toHaveLength(1);
    expect(got[0]?.path).toBe('worker/agents.ts');
  });

  it('兜底也找不到时返回空', async () => {
    const got = await resolveReportLocations(['bad.ts:1'], '没有任何位置', {
      key,
      token: 't',
      issueText,
      fetchFile: async () => null,
    });
    expect(got).toEqual([]);
  });
});
