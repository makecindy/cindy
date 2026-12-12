import { isLoopbackIpAddress, normalizeIpAddress } from '../_generated/packages/net-policy/ip.js';

export function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  const normalized = normalizeIpAddress(h) ?? h;
  return isLoopbackIpAddress(normalized);
}

export type GatewayAuthResolved = {
  token?: string;
  password?: string;
  mode: 'none' | 'token' | 'password' | 'trusted-proxy';
};

export function resolveGatewayAuth(_opts?: unknown): GatewayAuthResolved {
  return { mode: 'none' };
}

export async function ensureGatewayStartupAuth(
  _params?: unknown,
): Promise<{ auth: { token?: string; password?: string }; generatedToken?: string }> {
  return { auth: {} };
}

export function safeParseJson<T = unknown>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

export function errorShape(error: unknown): { error: string } {
  return { error: error instanceof Error ? error.message : String(error) };
}

export const ErrorCodes = {
  UNAVAILABLE: 'UNAVAILABLE',
  NOT_FOUND: 'NOT_FOUND',
  INVALID: 'INVALID',
} as const;

function dropped(name: string): never {
  throw new Error(`gateway-runtime.${name} is not available in the in-process browser runtime`);
}
export function addGatewayClientOptions(): never {
  return dropped('addGatewayClientOptions');
}
export function callGatewayFromCli(): never {
  return dropped('callGatewayFromCli');
}
export function isNodeCommandAllowed(): boolean {
  return false;
}
export function resolveNodeCommandAllowlist(): string[] {
  return [];
}
export function respondUnavailableOnNodeInvokeError(): never {
  return dropped('respondUnavailableOnNodeInvokeError');
}

export type GatewayRequestHandlers = Record<string, never>;
export type GatewayRpcOpts = Record<string, never>;
export type NodeSession = Record<string, never>;
