import {
  chatEligibleSourcesForModel,
  getModel,
  isAgentSelectableModel,
  isCodexGatewayWireModel,
  nativeDefaultSourceId,
  type ProviderView,
} from '@cindy/model-providers';
import type { AgentKind } from '@cindy/maker-core';

import { pluginEngineKeyFromProviderId } from '../../../shared/pluginEngines.js';
import { remoteAgentLinkError } from '../../remote-agent/controller/runClient.js';
import type { ImSessionRow } from './sessionRepo';
import { extractRemoteAgentErrorCode } from './turnRetryNoticeCore.js';

type AnyAuthRow = Pick<ImSessionRow, 'agentKind' | 'model' | 'providerId' | 'agentDeviceId'>;
type AuthRow = Omit<AnyAuthRow, 'agentKind'> & { agentKind: AgentKind };

function isBuiltinAuthRow(row: AnyAuthRow): row is AuthRow {
  return row.agentKind !== 'acp';
}

export type ImAuthMissing =
  'gateway-key' | 'agent-oauth' | 'provider-key' | 'provider-disconnected';

export type ImAuthCheckResult = { ok: boolean; missing: ImAuthMissing | null };

export interface ImAuthRouteStatus extends ImAuthCheckResult {
  providerId: string | null;
  providerLabel: string | null;
  remoteError?: unknown;
}

export interface ImAuthCheckDeps {
  readXdGatewayApiKey(): string | null;
  hasCustomProviderKey(providerId: string, agentKind: AgentKind): boolean;
  getAgentAuthState(agentKind: AgentKind): Promise<{ authenticated: boolean }>;
  listProviders(): Promise<ProviderView[]>;
  checkRemoteRoute?(row: AuthRow & { agentDeviceId: string }): Promise<{ provider: ProviderView }>;
  warn(message: string): void;
}

export async function hasAuthForImRoute(
  row: AnyAuthRow,
  providerSnapshot: ProviderView[] | null | undefined,
  deps: ImAuthCheckDeps,
): Promise<boolean> {
  return (await checkImRouteAuth(row, providerSnapshot, deps)).ok;
}

export async function checkImRouteAuth(
  anyRow: AnyAuthRow,
  providerSnapshot: ProviderView[] | null | undefined,
  deps: ImAuthCheckDeps,
): Promise<ImAuthCheckResult> {
  if (!isBuiltinAuthRow(anyRow)) {
    return pluginEngineKeyFromProviderId(anyRow.providerId)
      ? { ok: true, missing: null }
      : { ok: false, missing: 'provider-disconnected' };
  }
  const row = anyRow;
  if (row.agentDeviceId) return checkRemoteAuth(row, deps);
  const resolution = resolveEffectiveProvider(
    row,
    providerSnapshot === undefined ? await listProvidersForAuth(deps) : providerSnapshot,
  );
  return checkImRouteAuthWithResolution(row, resolution, deps);
}

async function checkImRouteAuthWithResolution(
  row: AuthRow,
  resolution: ProviderResolution,
  deps: ImAuthCheckDeps,
): Promise<ImAuthCheckResult> {
  if (resolution.kind === 'provider') {
    const routing = resolution.provider.routing[row.agentKind];
    if (routing?.headerOverrideState === 'unknown') {
      return {
        ok: false,
        missing: routing.authStrategy === 'api-key-header' ? 'provider-key' : 'provider-disconnected',
      };
    }
    if (routing?.authStrategy === 'gateway-key') {
      return deps.readXdGatewayApiKey()
        ? { ok: true, missing: null }
        : { ok: false, missing: 'gateway-key' };
    }
    if (routing?.authStrategy === 'oauth-passthrough') {
      return resolution.provider.connected
        ? { ok: true, missing: null }
        : { ok: false, missing: 'provider-disconnected' };
    }
    if (
      routing?.authStrategy === 'provider-oauth-header' ||
      routing?.authStrategy === 'oauth-token'
    ) {
      return resolution.provider.connected
        ? { ok: true, missing: null }
        : { ok: false, missing: 'provider-disconnected' };
    }
    if (routing?.authStrategy === 'none') {
      return resolution.provider.connected
        ? { ok: true, missing: null }
        : { ok: false, missing: 'provider-disconnected' };
    }
    if (routing?.authStrategy === 'api-key-header') {
      if (!resolution.provider.connected) return { ok: false, missing: 'provider-disconnected' };
      return hasCustomProviderAuth(resolution.provider, row.agentKind, deps)
        ? { ok: true, missing: null }
        : { ok: false, missing: 'provider-key' };
    }
  }
  if (resolution.kind === 'explicit-invalid') {
    return { ok: false, missing: 'provider-disconnected' };
  }
  return fallbackAuthCheckForImRoute(row, deps);
}

export async function checkImRouteAuthDetailed(
  anyRow: AnyAuthRow,
  providerSnapshot: ProviderView[] | null | undefined,
  deps: ImAuthCheckDeps,
): Promise<ImAuthRouteStatus> {
  if (!isBuiltinAuthRow(anyRow)) {
    const valid = Boolean(pluginEngineKeyFromProviderId(anyRow.providerId));
    return {
      ok: valid,
      missing: valid ? null : 'provider-disconnected',
      providerId: anyRow.providerId ?? null,
      providerLabel: null,
    };
  }
  const row = anyRow;
  if (row.agentDeviceId) return checkRemoteAuth(row, deps);
  const providers =
    providerSnapshot === undefined ? await listProvidersForAuth(deps) : providerSnapshot;
  const resolution = resolveEffectiveProvider(row, providers);
  const result = await checkImRouteAuthWithResolution(row, resolution, deps);
  const explicitProvider = row.providerId
    ? providers?.find((provider) => provider.id === row.providerId)
    : undefined;
  const effectiveProvider =
    explicitProvider ?? (resolution.kind === 'provider' ? resolution.provider : undefined);
  return {
    ...result,
    providerId: row.providerId ?? effectiveProvider?.id ?? null,
    providerLabel: effectiveProvider?.name ?? null,
  };
}

const NON_REMOTE_AUTH_ERROR_CODES = new Set([
  'TURN_DISPATCH_UNCONFIRMED',
  'SESSION_CLOSED',
  'SESSION_CLOSING',
  'SESSION_ERROR',
  'SESSION_RUNNING',
]);

function normalizeRemoteAuthError(error: unknown, agentDeviceId: string): unknown {
  if (error && typeof error === 'object') {
    const rec = error as { name?: unknown; code?: unknown };
    if (rec.name === 'AbortError' || rec.name === 'TurnDispatchUnconfirmedError') return error;
    if (typeof rec.code === 'string' && NON_REMOTE_AUTH_ERROR_CODES.has(rec.code)) return error;
  }
  if (extractRemoteAgentErrorCode(error) !== null) return error;
  return remoteAgentLinkError(error, agentDeviceId);
}

async function checkRemoteAuth(row: AuthRow, deps: ImAuthCheckDeps): Promise<ImAuthRouteStatus> {
  if (!row.agentDeviceId || !deps.checkRemoteRoute) {
    deps.warn('remote provider unavailable: Remote route checker unavailable');
    return {
      ok: false,
      missing: 'provider-disconnected',
      providerId: row.providerId,
      providerLabel: null,
    };
  }
  try {
    const { provider } = await deps.checkRemoteRoute({ ...row, agentDeviceId: row.agentDeviceId });
    return { ok: true, missing: null, providerId: row.providerId, providerLabel: provider.name };
  } catch (error) {
    const remoteError = normalizeRemoteAuthError(error, row.agentDeviceId);
    deps.warn(`remote provider unavailable: ${remoteError instanceof Error ? remoteError.message : String(remoteError)}`);
    return {
      ok: false,
      missing: 'provider-disconnected',
      providerId: row.providerId,
      providerLabel: null,
      remoteError,
    };
  }
}

export function hasCustomProviderAuth(
  provider: ProviderView,
  agentKind: AgentKind,
  deps: ImAuthCheckDeps,
): boolean {
  const routing = provider.routing[agentKind];
  if (routing?.headerOverrideState === 'unknown') return false;
  return (
    deps.hasCustomProviderKey(provider.id, agentKind) ||
    hasAuthHeaderOverride(routing?.headerOverride)
  );
}

export function hasAuthHeaderOverride(headers: Record<string, string> | undefined): boolean {
  if (!headers) return false;
  return Object.keys(headers).some((key) => {
    const lower = key.toLowerCase();
    return lower === 'authorization' || lower === 'x-api-key';
  });
}

export type ProviderResolution =
  { kind: 'provider'; provider: ProviderView } | { kind: 'explicit-invalid' } | { kind: 'none' };

export async function listProvidersForAuth(deps: ImAuthCheckDeps): Promise<ProviderView[] | null> {
  try {
    return await deps.listProviders();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    deps.warn(`provider auth route check failed: ${msg}`);
    return null;
  }
}

export function resolveEffectiveProvider(
  anyRow: AnyAuthRow,
  providers: ProviderView[] | null,
): ProviderResolution {
  if (!isBuiltinAuthRow(anyRow)) return { kind: 'none' };
  const row = anyRow;
  if (!providers) return row.providerId ? { kind: 'explicit-invalid' } : { kind: 'none' };
  if (row.providerId) {
    const explicit = providers.find((p) => {
      if (p.id !== row.providerId || !p.connected || !p.agents.includes(row.agentKind)) {
        return false;
      }
      const model = getModel(p, row.model, row.agentKind);
      return (
        model !== undefined &&
        isAgentSelectableModel(model, { userProvider: p.source === 'user' })
      );
    });
    return explicit ? { kind: 'provider', provider: explicit } : { kind: 'explicit-invalid' };
  }
  const sources = chatEligibleSourcesForModel(providers, row.model, row.agentKind);
  const nativeId = nativeDefaultSourceId(sources, row.agentKind);
  const provider = (nativeId ? sources.find((p) => p.id === nativeId) : sources[0]) ?? null;
  return provider ? { kind: 'provider', provider } : { kind: 'none' };
}

export async function fallbackAuthForImRoute(
  anyRow: AnyAuthRow,
  deps: ImAuthCheckDeps,
): Promise<boolean> {
  if (!isBuiltinAuthRow(anyRow)) return Boolean(pluginEngineKeyFromProviderId(anyRow.providerId));
  return (await fallbackAuthCheckForImRoute(anyRow, deps)).ok;
}

async function fallbackAuthCheckForImRoute(
  row: AuthRow,
  deps: ImAuthCheckDeps,
): Promise<ImAuthCheckResult> {
  const hasGatewayKey = Boolean(deps.readXdGatewayApiKey());
  if (row.providerId === 'xd') {
    return hasGatewayKey ? { ok: true, missing: null } : { ok: false, missing: 'gateway-key' };
  }
  if (row.agentKind === 'claude-code') {
    if (!row.model.startsWith('claude-')) {
      return hasGatewayKey ? { ok: true, missing: null } : { ok: false, missing: 'gateway-key' };
    }
    if (hasGatewayKey) return { ok: true, missing: null };
  }
  if (row.agentKind === 'codex' && isCodexGatewayWireModel(row.model)) {
    return hasGatewayKey ? { ok: true, missing: null } : { ok: false, missing: 'gateway-key' };
  }
  try {
    return (await deps.getAgentAuthState(row.agentKind)).authenticated
      ? { ok: true, missing: null }
      : { ok: false, missing: 'agent-oauth' };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    deps.warn(`auth state check failed for agent=${row.agentKind}: ${msg}`);
    return { ok: false, missing: 'agent-oauth' };
  }
}
