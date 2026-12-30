import type { AgentKind, Provider, ProviderView } from '@cindy/model-providers';

export const VERCEL_GATEWAY_CREDITS_ENDPOINT = 'https://ai-gateway.vercel.sh/v1/credits';
const PRESET = 'vercel-ai-gateway';
const DECIMAL = /^-?\d{1,18}(?:\.\d{1,18})?$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export interface VercelGatewayCreditsSnapshot {
  kind: 'vercel-gateway-credits';
  balance: string;
  tokenPass: {
    remaining: string | null;
    resetsAt: number | null;
    window: { used: string; limit: string; resetsAt: number | null } | null;
  } | null;
  fetchedAt: number;
}

function isOfficialRoute(route: Provider['routing'][AgentKind]): boolean {
  if (!route || route.catalogPresetId !== PRESET || route.requestPath || route.authStrategy !== 'api-key-header') return false;
  if (Object.keys(route.headerOverride ?? {}).some(name => /^(?:authorization|x-api-key)$/i.test(name))) return false;
  const url = URL.parse(route.upstream);
  return url?.origin === 'https://ai-gateway.vercel.sh'
    && !url.username && !url.password && !url.search && !url.hash
    && /^\/(?:v1\/?)?$/.test(url.pathname);
}

export function isVercelGatewayProvider(provider: Provider | ProviderView | null | undefined, agent?: AgentKind): boolean {
  if (provider?.source !== 'user' || provider.auth?.method !== 'apiKey') return false;
  if ('connected' in provider && (!provider.connected || provider.removed || provider.suspended)) return false;
  if (agent && (!provider.routing[agent] || provider.routing[agent].disabled)) return false;
  const active = Object.values(provider.routing).filter(route => route && !route.disabled);
  return active.length > 0 && active.every(isOfficialRoute);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function decimal(value: unknown): string | null {
  return typeof value === 'string' && DECIMAL.test(value) ? value : null;
}

function resetTime(value: unknown): number | null {
  const time = typeof value === 'string' && ISO_TIME.test(value) ? Date.parse(value) : NaN;
  return time > 0 ? time : null;
}

export function parseVercelGatewayCredits(value: unknown, fetchedAt: number): VercelGatewayCreditsSnapshot {
  const payload = record(value);
  const balance = decimal(payload?.balance);
  if (!payload || balance === null) throw new Error('Invalid Vercel credits response');
  const kind = 'vercel-gateway-credits';
  if (payload.token_pass === null) return { kind, balance, tokenPass: null, fetchedAt };
  const pass = record(payload.token_pass);
  const window = record(pass?.window);
  const used = decimal(window?.used);
  const limit = decimal(window?.limit);
  return { kind, balance, fetchedAt, tokenPass: {
    remaining: decimal(pass?.remaining),
    resetsAt: resetTime(pass?.resets_at),
    window: used !== null && limit !== null ? { used, limit, resetsAt: resetTime(window?.resets_at) } : null,
  } };
}

export function isVercelGatewayCreditsSnapshot(value: unknown): value is VercelGatewayCreditsSnapshot {
  const time = (input: unknown) => input === null || (typeof input === 'number' && Number.isFinite(input) && input > 0);
  const snapshot = record(value);
  if (snapshot?.kind !== 'vercel-gateway-credits' || decimal(snapshot.balance) === null
    || snapshot.fetchedAt === null || !time(snapshot.fetchedAt)) return false;
  if (snapshot.tokenPass === null) return true;
  const pass = record(snapshot.tokenPass);
  if (!pass || (pass.remaining !== null && decimal(pass.remaining) === null) || !time(pass.resetsAt)) return false;
  if (pass.window === null) return true;
  const window = record(pass.window);
  return !!window && decimal(window.used) !== null && decimal(window.limit) !== null && time(window.resetsAt);
}
