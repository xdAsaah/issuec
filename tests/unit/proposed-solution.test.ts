// 「问题 + 方案」类 issue 的判别信号（ADR-036）。
//
// 背景：很多 issue 同时写「出了什么问题」和「我建议怎么改」。
// 实测 #463 正文里两种表述都有：
//   - 前半：「建议执行 ANALYZE」→ 已给方案，问题仍在
//   - 结尾：「我们的插件也已经改成…不再依赖执行计划」→ 已自行解决
// 只看「有方案」会判错方向，必须区分「已给方案」与「已自行解决」。
import { describe, expect, it } from 'vitest';

import { detectClaimInComments, extractProposedSolution } from '../../src/background/evidence/similarity';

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

/**
 * 评论里的认领（ADR-041）。
 *
 * 实测 95 条真实 issue 里有 6 条评论明确写着「我想接手提 PR」「Working on it」
 * 「Opened #329 for this」，但 assignees 为空、timelineItems 也没抓到 PR，
 * 导致 inProgress=false，插件仍会派活。
 */
describe('detectClaimInComments', () => {
  it('识别中文「我想接手提 PR」', () => {
    const r = detectClaimInComments([
      { author: 'chenjie1129', body: '你好，这个问题我想接手提 PR，如果你已经在做请告诉我。' },
    ]);
    expect(r.claimed).toBe(true);
    expect(r.reason).toContain('@chenjie1129');
  });

  it('识别「Working on it」', () => {
    expect(detectClaimInComments([{ author: 'bob', body: 'Working on it: the cut goes by code point.' }]).claimed).toBe(
      true
    );
  });

  it('识别「Opened #329 for this」', () => {
    expect(detectClaimInComments([{ author: 'bob', body: 'Opened #329 for this, built on the smaller shape.' }]).claimed).toBe(
      true
    );
  });

  it('识别「提了 PR」', () => {
    expect(detectClaimInComments([{ author: 'alice', body: '卡片输入这一半做好了，提了 PR：https://...' }]).claimed).toBe(
      true
    );
  });

  it('普通技术讨论不算认领', () => {
    const r = detectClaimInComments([
      { author: 'x', body: '我也遇到过这个问题，在 Windows 上必现。' },
      { author: 'y', body: '看起来是缓存没清理导致的。' },
    ]);
    expect(r.claimed).toBe(false);
  });

  it('无评论时返回未认领', () => {
    expect(detectClaimInComments([]).claimed).toBe(false);
  });

  it('作者为空时用「有人」兜底，不抛错', () => {
    const r = detectClaimInComments([{ author: null, body: 'I will take this one.' }]);
    expect(r.claimed).toBe(true);
    expect(r.reason).toContain('有人');
  });
});
