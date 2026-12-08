import { eq } from 'drizzle-orm';
import type { AgentKind } from '@cindy/maker-core';
import type { DbClient } from '../localDb/client/DbClient.js';
import { sessions } from '../localDb/schema.js';
import { dbToMakerAgentKind } from '../../shared/agentKindConversion.js';
import { isPluginEngineKind } from '../../shared/pluginEngines.js';
import {
  providerGroupLocalAccountKey,
  providerGroupMemberKey,
  type ProviderGroupSessionGroup,
} from '../../shared/providerGroup.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';

export interface ProviderGroupSessionRow {
  agentKind: AgentKind;
  model: string | null;
  providerId: string | null;
  agentDeviceId: string | null;
  remoteHostId: string | null;
  sdkSessionId: string | null;
}

export const PROVIDER_GROUP_ADOPT_TIMEOUT_MS = 3_000;

export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.catch(() => undefined),
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export interface ProviderGroupMemberLocator {
  resolveImplicitProvider(agentKind: AgentKind, model: string, agentDeviceId?: string): Promise<string | null>;
  localDeviceId?(): string | null;
}

export async function localGroupMemberKey(
  locator: ProviderGroupMemberLocator,
  groupProviderId: string,
  row: ProviderGroupSessionRow,
): Promise<string | null> {
  if (row.agentDeviceId) {
    return row.providerId ? providerGroupMemberKey(row.agentDeviceId, row.providerId) : null;
  }
  const provider = row.providerId
    ?? (row.model ? await locator.resolveImplicitProvider(row.agentKind, row.model) : null);
  if (!provider) return null;
  return provider === groupProviderId ? providerGroupMemberKey(null, provider) : providerGroupLocalAccountKey(provider);
}

export async function remoteGroupProviderId(
  locator: ProviderGroupMemberLocator,
  row: ProviderGroupSessionRow,
): Promise<string | null> {
  if (row.providerId) return row.providerId;
  if (!row.model || !row.agentDeviceId || row.remoteHostId || isProviderShareAgentDeviceId(row.agentDeviceId)) return null;
  return await withTimeout(
    locator.resolveImplicitProvider(row.agentKind, row.model, row.agentDeviceId), PROVIDER_GROUP_ADOPT_TIMEOUT_MS,
  ).catch(() => null) ?? null;
}

export async function remoteGroupMemberKey(
  locator: ProviderGroupMemberLocator,
  ownerDeviceId: string,
  groupProviderId: string,
  row: ProviderGroupSessionRow,
): Promise<string | null> {
  if (row.agentDeviceId === ownerDeviceId) {
    return await remoteGroupProviderId(locator, row) === groupProviderId ? providerGroupMemberKey(null, groupProviderId) : null;
  }
  if (row.agentDeviceId) {
    return row.providerId ? providerGroupMemberKey(row.agentDeviceId, row.providerId) : null;
  }
  const me = locator.localDeviceId?.() ?? null;
  if (!me) return null;
  const provider = row.providerId
    ?? (row.model ? await locator.resolveImplicitProvider(row.agentKind, row.model) : null);
  return provider ? providerGroupMemberKey(me, provider) : null;
}

export interface ProviderGroupSessionGroupPorts {
  readBinding(sessionId: string): { providerId: string; memberKey: string; groupDeviceId?: string | null } | null;
  readSessionRow(sessionId: string): Promise<ProviderGroupSessionRow | null>;
  sourceFor(groupDeviceId: string | null | undefined):
    { memberKeyOf(groupProviderId: string, row: ProviderGroupSessionRow): Promise<string | null> } | null;
}

export async function readProviderGroupSessionGroup(
  ports: ProviderGroupSessionGroupPorts,
  sessionId: string,
): Promise<ProviderGroupSessionGroup> {
  const binding = ports.readBinding(sessionId);
  if (!binding) return null;
  const source = ports.sourceFor(binding.groupDeviceId);
  const row = source ? await ports.readSessionRow(sessionId) : null;
  if (!source || !row) return null;
  const located = row.remoteHostId ? null : await source.memberKeyOf(binding.providerId, row);
  return located === binding.memberKey
    ? { groupDeviceId: binding.groupDeviceId ?? null, providerId: binding.providerId }
    : null;
}

export async function readProviderGroupSessionRow(
  db: DbClient['drizzle'],
  sessionId: string,
): Promise<ProviderGroupSessionRow | null> {
  const [row] = await db
    .select({
      agentKind: sessions.agentKind,
      model: sessions.model,
      providerId: sessions.providerId,
      agentDeviceId: sessions.agentDeviceId,
      remoteHostId: sessions.remoteHostId,
      sdkSessionId: sessions.sdkSessionId,
      source: sessions.source,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  if (!row || row.source === 'review' || isPluginEngineKind(row.agentKind)) return null;
  return {
    agentKind: dbToMakerAgentKind(row.agentKind),
    model: row.model ?? null,
    providerId: row.providerId ?? null,
    agentDeviceId: row.agentDeviceId ?? null,
    remoteHostId: row.remoteHostId ?? null,
    sdkSessionId: row.sdkSessionId ?? null,
  };
}

export function providerGroupSessionRowReader(
  getDb: () => DbClient['drizzle'],
): (sessionId: string) => Promise<ProviderGroupSessionRow | null> {
  return async (sessionId) => readProviderGroupSessionRow(getDb(), sessionId);
}
