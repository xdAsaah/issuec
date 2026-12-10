// ADR-058：Ollama 等本地服务拒绝 chrome-extension:// 来源。
//
// 实测：
//   无 Origin              → 200
//   Origin: chrome-extension://… → 403
//   Origin: http://localhost     → 200
//
// 因此在扩展侧用 DNR 移除 Origin 头，让请求等价于「无来源」。
import { describe, expect, it } from 'vitest';

import { buildOriginRule } from '../../src/background/model/origin-rule';

describe('模型端点 Origin 规则（ADR-058）', () => {
  it('从端点提取域名并移除 origin 头', () => {
    const rule = buildOriginRule('http://192.168.1.50:11434/v1');
    expect(rule).not.toBeNull();
    expect(rule!.condition.requestDomains).toEqual(['192.168.1.50']);
    expect(rule!.action.requestHeaders[0]).toEqual({ header: 'origin', operation: 'remove' });
  });

  it('只作用于 XHR/fetch，不波及其他请求类型', () => {
    const rule = buildOriginRule('http://127.0.0.1:11434/v1');
    expect(rule!.condition.resourceTypes).toEqual(['xmlhttprequest']);
  });

  it('云端 https 端点同样处理', () => {
    const rule = buildOriginRule('https://api.deepseek.com/v1');
    expect(rule!.condition.requestDomains).toEqual(['api.deepseek.com']);
  });

  it('未配置端点时返回 null（不装任何规则）', () => {
    expect(buildOriginRule(null)).toBeNull();
    expect(buildOriginRule('')).toBeNull();
  });

  it('非法 URL 返回 null 而不是抛错', () => {
    expect(buildOriginRule('not a url')).toBeNull();
  });
});
