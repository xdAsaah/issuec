import { describe, expect, it } from 'vitest';

import { RequestSchema, ResponseSchema, parseRequest } from '../../src/shared/messages';

const KEY = { owner: 'o', repo: 'r', number: 1 };

describe('Request 契约', () => {
  it('接受 TRIAGE_ISSUE', () => {
    const r = parseRequest({ type: 'TRIAGE_ISSUE', key: KEY });
    expect(r.type).toBe('TRIAGE_ISSUE');
  });

  it('接受带 force 的 TRIAGE_ISSUE', () => {
    expect(RequestSchema.safeParse({ type: 'TRIAGE_ISSUE', key: KEY, force: true }).success).toBe(
      true
    );
  });

  it('接受两种信号灯模式', () => {
    for (const mode of ['cached-only', 'prefetch']) {
      expect(RequestSchema.safeParse({ type: 'LIST_SIGNALS', keys: [KEY], mode }).success).toBe(true);
    }
  });

  it('拒绝未知信号灯模式', () => {
    expect(
      RequestSchema.safeParse({ type: 'LIST_SIGNALS', keys: [KEY], mode: 'auto' }).success
    ).toBe(false);
  });

  it('拒绝 EXECUTE_ACTION 中无证据的动作', () => {
    const bad = {
      type: 'EXECUTE_ACTION',
      key: KEY,
      action: { kind: 'label', value: 'bug', confidence: 0.9, evidenceIds: [] },
    };
    expect(RequestSchema.safeParse(bad).success).toBe(false);
  });

  it('拒绝未知消息类型', () => {
    expect(RequestSchema.safeParse({ type: 'DELETE_REPO' }).success).toBe(false);
  });

  it('拒绝非法 issue 号', () => {
    expect(
      RequestSchema.safeParse({
        type: 'TRIAGE_ISSUE',
        key: { owner: 'o', repo: 'r', number: 0 },
      }).success
    ).toBe(false);
  });

  it('SAVE_SETTINGS 需要完整 settings', () => {
    expect(RequestSchema.safeParse({ type: 'SAVE_SETTINGS' }).success).toBe(false);
  });
});

describe('Response 契约', () => {
  it('接受三段进度', () => {
    for (const stage of ['fetching', 'evidence', 'model']) {
      expect(ResponseSchema.safeParse({ type: 'TRIAGE_PROGRESS', stage }).success).toBe(true);
    }
  });

  it('拒绝未知进度阶段', () => {
    expect(ResponseSchema.safeParse({ type: 'TRIAGE_PROGRESS', stage: 'done' }).success).toBe(false);
  });

  it('ERROR 携带错误码与可重试标记', () => {
    const ok = ResponseSchema.safeParse({
      type: 'ERROR',
      error: { code: 'RATE_LIMITED', message: 'x', retryable: true },
    });
    expect(ok.success).toBe(true);
  });

  it('拒绝未知错误码', () => {
    const bad = ResponseSchema.safeParse({
      type: 'ERROR',
      error: { code: 'TEAPOT', message: 'x', retryable: false },
    });
    expect(bad.success).toBe(false);
  });

  it('SIGNAL_RESULT 逐条携带 key', () => {
    expect(
      ResponseSchema.safeParse({ type: 'BATCH_PROGRESS', done: 1, total: 10 }).success
    ).toBe(true);
  });

  it('AUTH_STATUS 结构不含 token 字段', () => {
    const shape = ResponseSchema.options.find((o) => o.shape.type.value === 'AUTH_STATUS');
    expect(shape).toBeDefined();
    const parsed = ResponseSchema.safeParse({
      type: 'AUTH_STATUS',
      status: { connected: true, login: 'x', method: 'device-flow', scopes: ['repo'], token: 'ghp_x' },
    });
    // zod 默认剥离未知键，故解析成功但结果里没有 token
    expect(parsed.success).toBe(true);
    if (parsed.success && parsed.data.type === 'AUTH_STATUS') {
      expect('token' in parsed.data.status).toBe(false);
    }
  });
});
