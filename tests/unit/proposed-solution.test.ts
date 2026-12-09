// 「问题 + 方案」类 issue 的判别信号（ADR-036）。
//
// 背景：很多 issue 同时写「出了什么问题」和「我建议怎么改」。
// 实测 #463 正文里两种表述都有：
//   - 前半：「建议执行 ANALYZE」→ 已给方案，问题仍在
//   - 结尾：「我们的插件也已经改成…不再依赖执行计划」→ 已自行解决
// 只看「有方案」会判错方向，必须区分「已给方案」与「已自行解决」。
import { describe, expect, it } from 'vitest';

import { extractProposedSolution } from '../../src/background/evidence/similarity';

describe('extractProposedSolution', () => {
  it('识别「建议」类表述', () => {
    const r = extractProposedSolution('这里很慢。建议在启动时执行一次 PRAGMA optimize。');
    expect(r.found).toBe(true);
    expect(r.excerpt).toContain('建议');
  });

  it('识别「已尝试」类表述', () => {
    const r = extractProposedSolution('已尝试把超时改成 100 分钟，但仍然失败。');
    expect(r.found).toBe(true);
  });

  it('识别英文 workaround / suggest', () => {
    expect(extractProposedSolution('A workaround is to disable caching.').found).toBe(true);
    expect(extractProposedSolution('I suggest adding a config option.').found).toBe(true);
  });

  it('纯问题描述不误判为「已给方案」', () => {
    const r = extractProposedSolution('点击保存后页面白屏，控制台报 TypeError。');
    expect(r.found).toBe(false);
    expect(r.excerpt).toBe('');
  });

  // 关键区分：作者已自行绕过 → 问题对作者不再存在，剩下的诉求是「要不要做这个改进」
  it('「我们已经改成…」判定为已自行解决', () => {
    const r = extractProposedSolution(
      '我们的插件也已经改成每个 collection 各读一次、在 JS 里拼，不再依赖执行计划。所以这里只是想讨论值不值得做。'
    );
    expect(r.found).toBe(true);
    expect(r.alreadyResolved).toBe(true);
  });

  it('「已自行绕过」判定为已自行解决', () => {
    expect(extractProposedSolution('我们已自行绕过，加了 CROSS JOIN。').alreadyResolved).toBe(true);
    expect(extractProposedSolution('本地已经打补丁绕过了。').alreadyResolved).toBe(true);
    expect(extractProposedSolution("We've already changed it to avoid the JOIN.").alreadyResolved).toBe(true);
  });

  it('只给方案、未自行解决时 alreadyResolved 为 false', () => {
    const r = extractProposedSolution('问题仍在。建议加一个配置项，但还没动手。');
    expect(r.found).toBe(true);
    expect(r.alreadyResolved).toBe(false);
  });

  it('摘录长度受控，不会把整篇正文带出来', () => {
    const long = `${'x'.repeat(5000)}建议改成 Y`;
    const r = extractProposedSolution(long);
    expect(r.excerpt.length).toBeLessThan(260);
  });
});
