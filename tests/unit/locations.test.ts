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

  // ADR-042：issue 里贴 diff 很常见，模型会把 a/ b/ 前缀当成真路径。
  // 实测 95 条样本里 3 处这种，用户点开就是 404。
  it('剥掉 diff 前缀 a/', () => {
    expect(parseLocation('a/worker/worker.ts:207').path).toBe('worker/worker.ts');
  });

  it('剥掉 diff 前缀 b/', () => {
    expect(parseLocation('b/worker/worker.ts:207').path).toBe('worker/worker.ts');
  });

  it('diff 前缀不带行号也剥掉', () => {
    expect(parseLocation('a/tests/plugin-trouble.test.ts').path).toBe('tests/plugin-trouble.test.ts');
  });

  it('只有一层目录的 a/foo.ts 不剥（可能真是这个路径）', () => {
    expect(parseLocation('a/foo.ts').path).toBe('a/foo.ts');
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

  it('路径存在且行号紧邻路径 → 通过', () => {
    // 模型把 "worker/agents.ts" 和行号分开写的情况
    const text = '文件 worker/agents.ts 的第 92 行有问题';
    expect(isInIssueText(parseLocation('worker/agents.ts:92'), text)).toBe(true);
  });

  it('无行号但路径存在 → 通过', () => {
    expect(isInIssueText(parseLocation('worker/agents.ts'), issueText)).toBe(true);
  });

  // ADR-042 回归：实测 23.2% 的「通过」是行号碰巧匹配
  it('行号在原文别处出现、但离路径很远 → 拒绝', () => {
    // 实测 #384：原文是 at(12) + 1，和 kernel/due.ts 的行号毫无关系
    const filler = '这里隔了很长一段无关内容，讲的是别的模块和别的实现细节，需要重复足够的填充文字让距离远超窗口。';
    const text = `kernel/due.ts 的逻辑需要看。\n${filler.repeat(4)}\n最后提到 read the state view at(12) + 1。`;
    expect(isInIssueText(parseLocation('kernel/due.ts:12'), text)).toBe(false);
  });

  it('实测 #375 回归：冒号前缀的行号列表是真位置 → 通过', () => {
    // 原文：`worker/worker.ts`: - `:339`, `:443`, `:454` — ...
    const text =
      '截断发生在五处 `worker/worker.ts`：\n' +
      '- `:339`、`:443`、`:454` — String((error as Error).message)\n' +
      '- `:411` — String(failure).slice(0, 500)';
    // 冒号前缀表示「这是该文件的行号」，窗口内都算真位置
    expect(isInIssueText(parseLocation('worker/worker.ts:339'), text)).toBe(true);
    expect(isInIssueText(parseLocation('worker/worker.ts:411'), text)).toBe(true);
  });

  it('行号超出窗口的极端情况 → 降级为只给路径（可接受的取舍）', () => {
    // 路径与行号相隔极远时无法确认归属，宁可降级也不误标行号
    const text =
      'worker/worker.ts 有问题。\n' + '（填充）'.repeat(60) + '\n另外某处写了 :411';
    expect(isInIssueText(parseLocation('worker/worker.ts:411'), text)).toBe(false);
  });

  it('实测 #386 回归：diff hunk 头里的数字不是行号 → 拒绝', () => {
    // 原文：@@ -23,7 +42,7 @@ export default {
    const text =
      'plugins/codex/agent.ts 需要改。\n' +
      '```diff\n@@ -23,7 +42,7 @@ export default {\n```\n' +
      '（填充文字，描述别的内容）'.repeat(4);
    expect(isInIssueText(parseLocation('plugins/codex/agent.ts:42'), text)).toBe(false);
  });

  it('GitHub URL 的 #L 形式 → 通过', () => {
    const text = '见 kernel/decide.ts#L397-L426 的实现';
    expect(isInIssueText(parseLocation('kernel/decide.ts:397'), text)).toBe(true);
  });

  it('中文「第 N 行」→ 通过', () => {
    const text = 'worker/agents.ts 的第 92 行有问题';
    expect(isInIssueText(parseLocation('worker/agents.ts:92'), text)).toBe(true);
  });

  it('同一路径多次出现时，任一处附近有行号即通过', () => {
    const text =
      'worker/agents.ts 很长。' +
      '（填充文字，描述别的模块的实现细节和背景信息，'.repeat(4) +
      '）另外 worker/agents.ts:92 这里就是问题所在。';
    expect(isInIssueText(parseLocation('worker/agents.ts:92'), text)).toBe(true);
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
