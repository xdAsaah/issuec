// 错误对象到用户可见文案的映射（ADR-045）。
//
// 回归来源：xdAsaah/issuec#1 的真实反馈——侧边栏直接显示了
//   [{"received":"none","code":"invalid_enum_value","options":["high","low"],...}]
// 这是 ZodError.message 的内容（整个 issues 数组的 JSON 序列化）。
// 用户看不懂，且暴露了内部字段名。
import { describe, expect, it } from 'vitest';
import { ZodError, z } from 'zod';

import { toErrorPayload } from '../../src/background/router';

function zodErrorFrom(): ZodError {
  const schema = z.object({ confidence: z.enum(['high', 'low']) });
  const r = schema.safeParse({ confidence: 'none' });
  if (r.success) throw new Error('测试构造失败：预期校验不通过');
  return r.error;
}

describe('toErrorPayload', () => {
  it('ZodError 不把 issues 数组直接当文案', () => {
    const payload = toErrorPayload(zodErrorFrom());
    // 这是实测出现在侧边栏里的原始内容，必须消失
    expect(payload.message).not.toContain('invalid_enum_value');
    expect(payload.message).not.toContain('received');
    expect(payload.message).not.toContain('[');
  });

  it('ZodError 转成可读文案并标出出错字段', () => {
    const payload = toErrorPayload(zodErrorFrom());
    expect(payload.code).toBe('SCHEMA_INVALID');
    expect(payload.message).toContain('confidence');
    expect(payload.retryable).toBe(true);
  });

  it('ZodError 无 path 时给通用文案', () => {
    const schema = z.object({ a: z.string() });
    const r = schema.safeParse({});
    if (r.success) throw new Error('测试构造失败');
    const payload = toErrorPayload(r.error);
    expect(payload.message).toContain('数据结构校验失败');
    expect(payload.message).not.toContain('Required');
  });

  it('普通 Error 保留原文案', () => {
    const payload = toErrorPayload(new Error('模型未返回有效内容'));
    expect(payload.message).toBe('模型未返回有效内容');
    expect(payload.code).toBe('PARSE_FAILED');
  });

  it('非 Error 值也能转成字符串', () => {
    expect(toErrorPayload('裸字符串').message).toBe('裸字符串');
  });

  it('带上 issue key 便于批量场景定位', () => {
    const key = { owner: 'o', repo: 'r', number: 1 };
    expect(toErrorPayload(new Error('x'), key).key).toEqual(key);
  });
});
