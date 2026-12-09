// JSON 提取加固（ADR-032）。
//
// 背景：小样本验证中 #325 出现「连续 3 次 schema 失败」，但单独重跑 6/6 成功——
// 说明是偶发。真实弱点是原提取逻辑太朴素：用「第一个 { 到最后一个 }」切分，
// 一旦输出被 max_tokens 截断（末尾没有 }）就整个放弃，而截断前的字段往往完好。
//
// 改为括号配平 + 多级修复流水线。以下逐个覆盖真实出现过的损坏形态。
import { describe, expect, it } from 'vitest';

import { extractJsonObject } from '../../src/background/model/client';

describe('extractJsonObject 正常路径', () => {
  it('纯 JSON', () => {
    expect(extractJsonObject('{"a":1}')).toEqual({ a: 1 });
  });

  it('剥离 markdown 代码块', () => {
    expect(extractJsonObject('```json\n{"a":1}\n```')).toEqual({ a: 1 });
  });

  it('忽略前后噪声文字', () => {
    expect(extractJsonObject('结果如下：{"a":1} 以上。')).toEqual({ a: 1 });
  });

  it('嵌套对象与数组', () => {
    const got = extractJsonObject('{"a":{"b":[1,2]},"c":"x"}');
    expect(got).toEqual({ a: { b: [1, 2] }, c: 'x' });
  });

  it('字符串内的花括号不被误判为结束', () => {
    expect(extractJsonObject('{"a":"}"}')).toEqual({ a: '}' });
  });

  it('字符串内的转义引号不打断解析', () => {
    expect(extractJsonObject('{"a":"say \\"hi\\""}')).toEqual({ a: 'say "hi"' });
  });

  it('末尾带含 } 的说明文字时不切多', () => {
    // 朴素 lastIndexOf('}') 会把说明里的 } 也切进来
    expect(extractJsonObject('{"a":1}\n以上是结果 }')).toEqual({ a: 1 });
  });
});

describe('extractJsonObject 损坏修复', () => {
  it('尾随逗号', () => {
    expect(extractJsonObject('{"a":1,}')).toEqual({ a: 1 });
    expect(extractJsonObject('{"a":[1,2,]}')).toEqual({ a: [1, 2] });
  });

  it('正则中的非法转义 \\s（#232 回归）', () => {
    const got = extractJsonObject('{"a":"command.split(/\\s+/)"}') as Record<string, unknown>;
    expect(got.a).toContain('command.split');
  });

  it('中文弯引号', () => {
    const got = extractJsonObject('{"a":“你好”}') as Record<string, unknown>;
    expect(got.a).toBe('你好');
  });

  it('输出被截断在字符串中途', () => {
    // 模拟 max_tokens 截断：字符串未闭合
    const got = extractJsonObject('{"summary":"这是一段被截断的说') as Record<string, unknown> | null;
    expect(got).not.toBeNull();
    expect(String(got?.summary)).toContain('被截断');
  });

  it('输出被截断在对象中途', () => {
    const got = extractJsonObject('{"summary":"ok","rootCause":"因为') as Record<string, unknown> | null;
    expect(got).not.toBeNull();
    expect(got?.summary).toBe('ok');
  });

  it('截断 + 尾随逗号', () => {
    const got = extractJsonObject('{"a":1,"b":[1,2,') as Record<string, unknown> | null;
    expect(got).not.toBeNull();
    expect(got?.a).toBe(1);
  });

  it('截断在嵌套数组内', () => {
    const got = extractJsonObject('{"locations":["a.ts:1","b.ts:2') as Record<string, unknown> | null;
    expect(got).not.toBeNull();
    expect(Array.isArray(got?.locations)).toBe(true);
  });

  it('多个字段的完整截断恢复', () => {
    const got = extractJsonObject(
      '{"summary":"摘要","rootCause":"根因","severity":"high","severityReason":"理由","nextSteps":["一步","二'
    ) as Record<string, unknown> | null;
    expect(got).not.toBeNull();
    expect(got?.summary).toBe('摘要');
    expect(got?.severity).toBe('high');
  });
});

describe('extractJsonObject 不该误修的情况', () => {
  it('完全无 JSON 返回 null', () => {
    expect(extractJsonObject('这不是 JSON')).toBeNull();
  });

  it('空字符串返回 null', () => {
    expect(extractJsonObject('')).toBeNull();
  });

  it('只有左花括号也尝试补全', () => {
    // 只有 "{" 时补齐为 "{}"，是合法的空对象——优于返回 null
    const got = extractJsonObject('{');
    expect(got).toEqual({});
  });

  it('合法 JSON 不被改坏', () => {
    const obj = { a: '含"引号"', b: '含\\反斜杠', c: [1, 2, 3] };
    expect(extractJsonObject(JSON.stringify(obj))).toEqual(obj);
  });

  it('合法转义保持原样', () => {
    const got = extractJsonObject('{"a":"line1\\nline2"}') as Record<string, unknown>;
    expect(got.a).toBe('line1\nline2');
  });
});
