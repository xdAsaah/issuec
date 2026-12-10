// 修复 Ollama 等本地模型服务拒绝扩展来源的问题（ADR-060）。
//
// 根因（实测）：
//   curl 无 Origin              → HTTP 200
//   Origin: chrome-extension://… → HTTP 403   ← Chrome 扩展 fetch 带的就是这个
//   Origin: http://localhost     → HTTP 200
//
// Ollama 用 OLLAMA_ORIGINS 做来源白名单，默认不含 chrome-extension://。
// 用户不可能为了一个插件去改局域网里那台共享 Ollama 的启动参数，
// 因此在扩展侧用 declarativeNetRequest 把 Origin 头移除，
// 让请求等价于「无来源」——这正是上面测到的 200 情形。
//
// 为什么不在 fetch 里处理：Origin 是浏览器设置的受保护头，
// JS 无法删除或改写，只能由 DNR 在网络层移除。
const RULE_ID = 9001;

export interface OriginRule {
  id: number;
  priority: number;
  action: {
    type: 'modifyHeaders';
    requestHeaders: { header: string; operation: 'remove' }[];
  };
  condition: {
    requestDomains: string[];
    resourceTypes: 'xmlhttprequest'[];
  };
}

/**
 * 根据模型端点生成 DNR 规则（纯函数，便于单测）。
 *
 * 只针对该端点所在域名、只针对 XHR/fetch，避免波及无关请求。
 * baseUrl 非法或为空时返回 null（表示不需要任何规则）。
 */
export function buildOriginRule(baseUrl: string | null): OriginRule | null {
  if (!baseUrl) return null;
  let host: string;
  try {
    host = new URL(baseUrl).hostname;
  } catch {
    return null;
  }
  if (!host) return null;

  return {
    id: RULE_ID,
    priority: 1,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [{ header: 'origin', operation: 'remove' }],
    },
    condition: {
      requestDomains: [host],
      resourceTypes: ['xmlhttprequest'],
    },
  };
}

/**
 * 把规则同步到 Chrome。设置变更或扩展启动时调用。
 *
 * 失败不抛错：DNR 不可用（权限未授予 / 测试环境）时，
 * 模型请求仍会走原路径，由 403 的错误提示引导用户手动设 OLLAMA_ORIGINS。
 */
export async function syncModelOriginRule(baseUrl: string | null): Promise<void> {
  const dnr = chrome?.declarativeNetRequest;
  if (!dnr) return;

  try {
    const existing = await dnr.getDynamicRules();
    const removeRuleIds = existing.filter((r) => r.id === RULE_ID).map((r) => r.id);
    const rule = buildOriginRule(baseUrl);
    await dnr.updateDynamicRules({
      removeRuleIds,
      addRules: rule ? [rule as unknown as chrome.declarativeNetRequest.Rule] : [],
    });
  } catch (e) {
    console.warn('[issuec] 同步模型 Origin 规则失败', e);
  }
}
