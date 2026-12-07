// 模型端点的动态权限（ADR-021）。
//
// manifest 只在安装时索要 github.com；其余模型端点通过 optional_host_permissions
// 在用户点击「保存」时按具体 origin 申请，避免安装时索要全站权限。

/**
 * 把 baseUrl 归一化成 match pattern（`origin/*`）。
 *
 * 只接受 http/https——其他协议（如 file:）无法作为 host permission 申请。
 * 非法 URL 返回 null，由调用方决定如何提示。
 */
export function originPatternFromUrl(baseUrl: string): string | null {
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return `${url.protocol}//${url.host}/*`;
  } catch {
    return null;
  }
}
