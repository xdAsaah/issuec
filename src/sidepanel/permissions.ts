// 模型端点的动态权限申请（ADR-021）。
//
// 必须在用户手势内调用（点击「保存」的同一个事件循环），否则 Chrome 会拒绝。
// 因此这里不先做 contains 查询——多一次 await 可能丢掉手势。
// 已授权的 origin 再 request 不会弹窗，直接返回 true。
import { originPatternFromUrl } from '@shared/permissions';

export type PermissionResult =
  | { ok: true }
  | { ok: false; reason: 'invalid-url' | 'denied' };

/** 确保已获得 baseUrl 对应 origin 的 host 权限；无权限时在本次点击中申请 */
export async function ensureEndpointPermission(baseUrl: string): Promise<PermissionResult> {
  const pattern = originPatternFromUrl(baseUrl);
  if (!pattern) return { ok: false, reason: 'invalid-url' };

  try {
    const granted = await chrome.permissions.request({ origins: [pattern] });
    return granted ? { ok: true } : { ok: false, reason: 'denied' };
  } catch {
    // 非手势上下文或 manifest 未声明该模式时 request 会抛错
    return { ok: false, reason: 'denied' };
  }
}
