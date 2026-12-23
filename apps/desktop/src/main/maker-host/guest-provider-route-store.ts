import { randomBytes } from 'node:crypto';

import { findCatalogModel, type AgentKind, type Catalog } from '@cindy/model-providers';

import { getActiveCatalog } from './active-catalog.js';
import { clearSessionProvider, getSessionProvider, hasHostedSessionModelAccess, hostedSessionModelAllowed, setSessionProvider } from './session-provider-store.js';
import { readPoolExecutionRoute } from '../subscription-accounts/session.js';
import { remoteAccessProviderId } from './mergedProviderPool.js';

let readProviderModelCatalog: () => Catalog = getActiveCatalog;
export function setGuestProviderModelCatalogReader(read: () => Catalog): void {
  readProviderModelCatalog = read;
}

export const GUEST_ROUTE_HEADER = 'x-cindy-guest-route';

export interface GuestProviderRoute {
  sessionId: string;
  providerId: string;
}

export interface GuestRequestUsage {
  model: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreateTokens: number;
}
interface Binding extends GuestProviderRoute {
  token: string;
  abort: AbortController;
  recordUsage?: (sample: GuestRequestUsage) => void;
  allowsModel?: (model: string) => boolean | Promise<boolean>;
  modelAccessRestricted?: () => boolean;
  modelDenial?: (model: string) => { code: string; message: string } | null;
}

const byToken = new Map<string, Binding>();
const bySession = new Map<string, Binding>();

export function registerGuestProviderRoute(
  sessionId: string,
  providerId: string,
  allowsModel?: (model: string) => boolean | Promise<boolean>,
  modelAccessRestricted?: () => boolean,
  modelDenial?: (model: string) => { code: string; message: string } | null,
  recordUsage?: (sample: GuestRequestUsage) => void,
): { token: string; release(): void } {
  const token = randomBytes(32).toString('base64url');
  const binding: Binding = {
    sessionId, providerId, token, abort: new AbortController(), allowsModel, modelAccessRestricted, modelDenial, recordUsage,
  };
  const previous = bySession.get(sessionId);
  if (previous) {
    byToken.delete(previous.token);
    previous.abort.abort();
  }
  byToken.set(token, binding);
  bySession.set(sessionId, binding);
  setSessionProvider(sessionId, providerId);
  let released = false;
  return {
    token,
    release: () => {
      if (released) return;
      released = true;
      byToken.delete(token);
      binding.abort.abort();
      if (bySession.get(sessionId) !== binding) return;
      bySession.delete(sessionId);
      clearSessionProvider(sessionId);
    },
  };
}

export function guestProviderRouteForToken(token: string): GuestProviderRoute | null {
  const binding = byToken.get(token);
  if (!binding || bySession.get(binding.sessionId) !== binding) return null;
  return getSessionProvider(binding.sessionId) === binding.providerId
    ? { sessionId: binding.sessionId, providerId: binding.providerId }
    : null;
}

export function guestProviderRouteForSession(sessionId: string): GuestProviderRoute | null {
  const binding = bySession.get(sessionId);
  return binding ? { sessionId: binding.sessionId, providerId: binding.providerId } : null;
}

export function captureGuestProviderRoute(sessionId: string): {
  sessionId: string;
  providerId: string;
  signal: AbortSignal;
  isCurrent(): boolean;
} | null {
  const binding = bySession.get(sessionId);
  if (!binding || getSessionProvider(sessionId) !== binding.providerId) return null;
  return {
    sessionId: binding.sessionId,
    providerId: binding.providerId,
    signal: binding.abort.signal,
    isCurrent: () => bySession.get(sessionId) === binding && getSessionProvider(sessionId) === binding.providerId,
  };
}

export function poolAuthorizationProvider(sessionId: string | null | undefined, connectionId: string, model?: string): string | null {
  const route = readPoolExecutionRoute(sessionId);
  if (!route) return connectionId;
  if (!sessionId || route.connectionId !== connectionId || getSessionProvider(sessionId) !== route.providerId) return null;
  try { route.assertCurrent(model); } catch { return null; }
  return route.providerId;
}

function bareModelId(model: string): string {
  return model.trim().replace(/\[1m\]$/i, '');
}

export async function guestProviderOffersModel(providerId: string, agent: AgentKind, wireModel: string, sessionId?: string): Promise<boolean> {
  return await checkGuestProviderOffersModel(providerId, agent, wireModel, sessionId) === 'allowed';
}

export async function checkGuestProviderOffersModel(providerId: string, agent: AgentKind, wireModel: string, sessionId?: string): Promise<GuestProviderModelCheck | 'not-offered'> {
  const route = readPoolExecutionRoute(sessionId);
  if (route?.logicalModel && providerId === route.providerId) {
    try {
      const model = route.logicalModel(wireModel);
      return (agent === 'pi' && providerOffersModel(route.connectionId, agent, wireModel)
        && poolAuthorizationProvider(sessionId, route.connectionId, wireModel) === providerId
        && await guestProviderModelAllowed(providerId, model, sessionId)
        && poolAuthorizationProvider(sessionId, route.connectionId, wireModel) === providerId)
        ? 'allowed' : 'denied';
    } catch { return 'denied'; }
  }
  const models: string[] = [];
  providerOffersModel(providerId, agent, wireModel, model => { models.push(model); return false; });
  let refusal: GuestProviderModelCheck | 'not-offered' = 'not-offered';
  for (const model of models) {
    if (!sessionId) return 'allowed';
    const check = await checkGuestProviderModel(providerId, model, sessionId);
    if (check === 'allowed') return check;
    if (refusal !== 'check-failed') refusal = check;
  }
  return refusal;
}

export function hostedPiChildOffersModel(sessionId: string, providerId: string, wireModel: string,
  allowsModel: (providerId: string, model: string) => boolean): boolean {
  return readPoolExecutionRoute(sessionId)?.connectionId !== providerId
    && remoteAccessProviderId(providerId) === providerId
    && providerOffersModel(providerId, 'pi', wireModel, model => allowsModel(providerId, model));
}

export function hostedProviderOffersModel(sessionId: string | null | undefined, providerId: string | null | undefined, agent: AgentKind, wireModel: string): boolean {
  if (!sessionId) return true;
  const route = readPoolExecutionRoute(sessionId);
  const connection = route && providerId === route.providerId ? route.connectionId : providerId;
  const authorized = connection && poolAuthorizationProvider(sessionId, connection, wireModel);
  if (route && !authorized) return false;
  if (!hasHostedSessionModelAccess(sessionId)) return true;
  if (route?.logicalModel && connection && authorized) {
    try {
      return agent === 'pi' && providerOffersModel(connection, agent, wireModel)
        && hostedSessionModelAllowed(sessionId, authorized, route.logicalModel(wireModel));
    } catch { return false; }
  }
  if (connection && authorized && authorized !== connection) {
    return providerOffersModel(connection, agent, wireModel) && providerOffersModel(authorized, agent, wireModel,
      model => hostedSessionModelAllowed(sessionId, authorized, model));
  }
  return !!providerId && providerOffersModel(providerId, agent, wireModel,
    model => hostedSessionModelAllowed(sessionId, providerId, model));
}

function providerOffersModel(providerId: string, agent: AgentKind, wireModel: string, allowsModel?: (model: string) => boolean): boolean {
  const requested = bareModelId(wireModel);
  if (!requested) return false;
  const provider = readProviderModelCatalog().providers.find((candidate) => candidate.id === providerId);
  if (agent === 'pi') {
    const model = findCatalogModel(provider, wireModel, agent, { exact: true });
    return Boolean(model && !model.disabled && (!allowsModel || allowsModel(model.id)));
  }
  const profiles = (provider?.models[agent] ?? []).filter(model => bareModelId(model.id) === requested);
  const longContext = /\[1m\]$/i.test(wireModel.trim());
  const exactProfiles = profiles.filter(model => /\[1m\]$/i.test(model.id.trim()) === longContext);
  return (exactProfiles.length ? exactProfiles : profiles).some((model) => !model.disabled
    && (!allowsModel || allowsModel(model.id)));
}

export async function guestProviderModelAllowed(providerId: string, model: string, sessionId: string | null | undefined): Promise<boolean> {
  return await checkGuestProviderModel(providerId, model, sessionId) === 'allowed';
}

export type GuestProviderModelCheck = 'allowed' | 'denied' | 'binding-mismatch' | 'check-failed';

export async function checkGuestProviderModel(providerId: string, model: string, sessionId: string | null | undefined): Promise<GuestProviderModelCheck> {
  if (sessionId) {
    const binding = bySession.get(sessionId);
    const authorized = binding?.providerId === providerId ? providerId : poolAuthorizationProvider(sessionId, providerId, model);
    if (!authorized || binding?.providerId !== authorized) return 'binding-mismatch';
    const current = (): boolean => bySession.get(sessionId) === binding && getSessionProvider(sessionId) === authorized
      && (authorized === providerId || poolAuthorizationProvider(sessionId, providerId, model) === authorized);
    try {
      if (binding.allowsModel && !await binding.allowsModel(model)) return 'denied';
      return current() ? 'allowed' : 'binding-mismatch';
    } catch {
      try { return current() ? 'check-failed' : 'binding-mismatch'; }
      catch { return 'binding-mismatch'; }
    }
  }
  return [...bySession.values()].some((binding) => binding.providerId === providerId && binding.modelAccessRestricted?.())
    ? 'denied' : 'allowed';
}

export function restrictCodexRoutesToGuestProvider<T extends { providerId: string }>(
  routes: T[],
  guestProviderId: string | undefined,
): T[] {
  return guestProviderId === undefined ? routes : routes.filter((route) => route.providerId === guestProviderId);
}

export function resetGuestProviderRoutesForTest(): void {
  for (const binding of bySession.values()) {
    binding.abort.abort();
    clearSessionProvider(binding.sessionId);
  }
  byToken.clear();
  bySession.clear();
  readProviderModelCatalog = getActiveCatalog;
}

export function guestProviderModelDenial(sessionId: string | null | undefined, model: string, kind?: AgentKind) {
  if (!sessionId) return null;
  const binding = bySession.get(sessionId);
  if (!binding || getSessionProvider(sessionId) !== binding.providerId) return null;
  try {
    const provider = readProviderModelCatalog().providers.find(item => item.id === binding.providerId);
    const catalogModel = kind ? findCatalogModel(provider, model, kind)?.id ?? model : model;
    return binding.modelDenial?.(catalogModel) ?? null;
  } catch { return null; }
}

export function captureGuestRequestUsage(sessionId: string | null | undefined, model: string) {
  const binding = sessionId ? bySession.get(sessionId) : undefined;
  if (!binding?.recordUsage || !model) return undefined;
  let settled = false;
  return (value: unknown) => {
    if (settled || bySession.get(binding.sessionId) !== binding || getSessionProvider(binding.sessionId) !== binding.providerId) return;
    const record = (v: unknown): Record<string, unknown> | null => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
    const frame = record(value);
    if (!frame || (typeof frame.type === 'string' && frame.type.startsWith('response.')
      && frame.type !== 'response.completed' && frame.type !== 'response.incomplete')) return;
    const response = record(frame.response) ?? frame;
    const usage = record(response.usage);
    if (!usage) return;
    const input = usage.input_tokens ?? usage.prompt_tokens;
    const output = usage.output_tokens ?? usage.completion_tokens;
    const cache = record(usage.input_tokens_details)?.cached_tokens ?? record(usage.prompt_tokens_details)?.cached_tokens ?? 0;
    const valid = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
    if (!valid(input) || !valid(output) || !valid(cache) || cache > input) return;
    settled = true;
    binding.recordUsage!({ model, inputTokens: input - cache, outputTokens: output, cacheReadTokens: cache, cacheCreateTokens: 0 });
  };
}
