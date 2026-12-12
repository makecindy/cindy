const DEFAULT_GATEWAY_PORT = 18789;

export function resolveGatewayPort(_rootConfig?: unknown): number {
  const env = process.env.XDT_BROWSER_GATEWAY_PORT?.trim();
  const parsed = env ? Number.parseInt(env, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 65535 ? parsed : DEFAULT_GATEWAY_PORT;
}
