export const ALLOW_NON_LOOPBACK_ENV = 'XDT_PROXY_ALLOW_NON_LOOPBACK';

export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === '127.0.0.1' || h === '::1' || h === 'localhost';
}

export type HostGuardResult =
  | { readonly ok: true; readonly host: string; readonly warning?: string }
  | { readonly ok: false; readonly host: string; readonly error: string };

export function resolveListenHost(
  requestedHost: string,
  allowNonLoopback: boolean,
): HostGuardResult {
  const normalizedHost = requestedHost.trim();
  if (isLoopbackHost(normalizedHost)) {
    return { ok: true, host: normalizedHost };
  }
  if (allowNonLoopback) {
    return {
      ok: true,
      host: normalizedHost,
      warning:
        `--host '${normalizedHost}' 不是 loopback 地址;因 ${ALLOW_NON_LOOPBACK_ENV}=1 放行。` +
        ` 该代理会把 authorization / x-api-key 逐字转发到上游,绑非 loopback 会把携带凭证的端点` +
        `暴露到网络,请确保这是在受信任网络里有意为之。`,
    };
  }
  return {
    ok: false,
    host: normalizedHost,
    error:
      `拒绝启动:--host '${normalizedHost}' 不是 loopback 地址。` +
      ` 该代理会把 authorization / x-api-key 逐字转发到上游,默认只允许绑 127.0.0.1 / ::1 / localhost,` +
      `否则会把携带凭证的转发端点暴露到网络(凭证泄露风险)。` +
      ` 如确需绑非 loopback(如受信任内网的 remote 场景),显式设置 ${ALLOW_NON_LOOPBACK_ENV}=1 后重试。`,
  };
}
