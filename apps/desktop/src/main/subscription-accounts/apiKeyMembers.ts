import { runDesktopProviderWork } from '../provider-group/writeBarrierCore.js';
import { createHash } from 'node:crypto';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { concurrencyLimitPatch, isProviderGroupProviderId } from '../../shared/providerGroup.js';
import { DEFAULT_SUBSCRIPTION_ACCOUNT, type SubscriptionAccountConfig } from '../../shared/subscriptionAccounts.js';

export interface ApiKeyPoolMember extends SubscriptionAccountConfig {
  connectionId: string;
  providerId: string;
}

interface MembershipFile {
  members: Record<string, ApiKeyPoolMember>;
  order: Record<string, string[]>;
  migrated?: string[];
  pendingNativeImports?: Record<string, Record<string, string[]>>;
  legacyBindings?: Record<string, { source: string; connectionId: string }>;
  disabledAutoSwitch?: string[];
}

const store = createOverrideSettingsFile<MembershipFile>({
  filePath: () => ownerScopedUserDataPath('subscription-api-key-members.json'),
  scopeKey: activeOwnerScopeKey,
  label: 'subscription-api-key-members',
  log: desktopMakerLogger,
  defaults: { members: {}, order: {} },
  maxBytes: 1024 * 1024,
  preserveUnreadableFile: true,
  logLoadedValue: false,
  normalize(raw) {
    const saved = raw as Partial<MembershipFile> | null;
    const members: MembershipFile['members'] = {};
    const order: MembershipFile['order'] = {};
    for (const [connectionId, member] of Object.entries(saved?.members ?? {}).slice(0, 512)) {
      if (!isProviderGroupProviderId(connectionId) || !isProviderGroupProviderId(member?.providerId)) continue;
      members[connectionId] = {
        id: keyAccountId(connectionId), connectionId, providerId: member.providerId,
        paused: member.paused === true,
        ...concurrencyLimitPatch(member.limitSet === true && Number.isInteger(member.limit)
          && member.limit >= 1 && member.limit <= 16 ? member.limit : null),
        weight: Number.isInteger(member.weight) && member.weight >= 1 && member.weight <= 100 ? member.weight : 1,
      };
    }
    for (const [providerId, ids] of Object.entries(saved?.order ?? {}).slice(0, 512)) {
      if (!isProviderGroupProviderId(providerId) || !Array.isArray(ids)) continue;
      order[providerId] = [...new Set(ids.filter(id => typeof id === 'string' && id.length <= 64))].slice(0, 512);
    }
    const legacyBindings: NonNullable<MembershipFile['legacyBindings']> = {};
    for (const [id, binding] of Object.entries(saved?.legacyBindings ?? {}).slice(0, 4000)) {
      if (!/^[a-zA-Z0-9_-]{1,256}$/.test(id) || !isProviderGroupProviderId(binding?.source)
        || !isProviderGroupProviderId(binding?.connectionId)) continue;
      legacyBindings[id] = binding;
    }
    const pendingNativeImports: NonNullable<MembershipFile['pendingNativeImports']> = {};
    for (const [destination, sources] of Object.entries(saved?.pendingNativeImports ?? {}).slice(0, 512)) {
      if (!isProviderGroupProviderId(destination) || !sources || typeof sources !== 'object') continue;
      pendingNativeImports[destination] = Object.fromEntries(Object.entries(sources).slice(0, 512)
        .filter(([source, ids]) => isProviderGroupProviderId(source) && Array.isArray(ids))
        .map(([source, ids]) => [source, ids.filter(id => typeof id === 'string'
          && /^(?:default|cindy-[a-f0-9]{12}-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/.test(id)).slice(0, 512)]));
    }
    return { members, order, legacyBindings, pendingNativeImports, ...(Array.isArray(saved?.disabledAutoSwitch) ? {
      disabledAutoSwitch: [...new Set(saved.disabledAutoSwitch.filter(isProviderGroupProviderId))].slice(0, 512),
    } : {}), ...(Array.isArray(saved?.migrated) ? {
      migrated: [...new Set(saved.migrated.filter(isProviderGroupProviderId))].slice(0, 512),
    } : {}) };
  },
});

function updateAtomically(...args: Parameters<typeof store.updateAtomic>) {
  return runDesktopProviderWork(() => store.updateAtomic(...args));
}


function keyAccountId(connectionId: string): string {
  const hash = createHash('sha256').update('api-key-account\0' + connectionId).digest('hex');
  return `cindy-${hash.slice(0, 12)}-${hash.slice(12, 48)}`;
}

export const isRemovedApiKeyAccount = (id: string): boolean => /^cindy-[a-f0-9]{12}-[a-f0-9]{36}$/.test(id)
  && !Object.values(store.readStrict().members).some(member => member.id === id);

function read(): MembershipFile {
  store.invalidateIfChanged();
  return store.read();
}

export function apiKeyPoolMember(id: string): ApiKeyPoolMember | undefined {
  return Object.values(read().members).find(member => member.id === id);
}

export function apiKeyMemberForConnection(connectionId: string): ApiKeyPoolMember | undefined {
  const members = read().members;
  return Object.hasOwn(members, connectionId) ? members[connectionId] : undefined;
}

export function apiKeyPoolMembers(providerId?: string): ApiKeyPoolMember[] {
  return Object.values(read().members).filter(member => providerId === undefined || member.providerId === providerId);
}

export function poolSessionAccountNumber(
  providerId: string,
  accountId: string,
  native: readonly { id: string }[],
  apiKeys: readonly ApiKeyPoolMember[],
): number {
  const members = poolDispatchOrder(providerId, [...native, ...apiKeys]);
  return members.findIndex(member => member.id === accountId) + 1;
}

export function hasApiKeyPoolWithMultipleMembers(): boolean {
  const owners = new Set<string>();
  return Object.values(read().members).some(member => {
    if (owners.has(member.providerId)) return true;
    owners.add(member.providerId);
    return false;
  });
}

export function migratedLocalAccountGroup(providerId: string): boolean {
  return read().migrated?.includes(providerId) === true;
}

export function pendingNativePoolImport(providerId: string): Record<string, string[]> | undefined {
  return read().pendingNativeImports?.[providerId];
}

export function apiKeyPoolAllowsAutoSwitch(providerId: string): boolean {
  return !read().disabledAutoSwitch?.includes(providerId);
}

export function legacyApiKeyPoolBinding(sessionId: string | undefined, source: string): string | undefined {
  if (!sessionId) return;
  const saved = read().legacyBindings;
  const binding = saved && Object.hasOwn(saved, sessionId) ? saved[sessionId] : undefined;
  if (binding && (binding.source === source || binding.connectionId === source))
    return apiKeyMemberForConnection(binding.connectionId)?.id;
}

export function legacyApiKeyPoolBindingRemoved(sessionId: string, source?: string): boolean {
  const { legacyBindings: saved, members } = store.readStrict();
  const binding = saved && Object.hasOwn(saved, sessionId) ? saved[sessionId] : undefined;
  return !!binding && (source === undefined || [binding.source, binding.connectionId].includes(source))
    && !Object.hasOwn(members, binding.connectionId);
}

export async function clearLegacyApiKeyPoolBinding(
  sessionId: string,
  assertCurrent: () => void,
): Promise<(() => Promise<void>) | undefined> {
  if (!Object.hasOwn(read().legacyBindings ?? {}, sessionId)) return;
  let removed: NonNullable<MembershipFile['legacyBindings']>[string] | undefined;
  await updateAtomically(({ value }) => {
    const bindings = value.legacyBindings;
    if (!bindings || !Object.hasOwn(bindings, sessionId)) return null;
    removed = bindings[sessionId];
    const legacyBindings = { ...bindings };
    delete legacyBindings[sessionId];
    return { legacyBindings };
  }, { assertWritable: assertCurrent });
  const previous = removed;
  if (!previous) return;
  return async () => {
    await updateAtomically(({ value }) => {
      const bindings = value.legacyBindings ?? {};
      if (Object.hasOwn(bindings, sessionId)) return null;
      return { legacyBindings: { ...bindings, [sessionId]: previous } };
    }, { assertWritable: assertCurrent });
  };
}

export function poolDispatchOrder<T extends { id: string }>(providerId: string, members: T[]): T[] {
  if (members.length < 2) return members;
  const order = read().order[providerId];
  if (!order?.length) return members;
  const position = new Map(order.map((id, index) => [id, index]));
  return [...members].sort((a, b) => (position.get(a.id) ?? Infinity) - (position.get(b.id) ?? Infinity));
}

export async function saveApiKeyPoolMembers(
  providerId: string,
  inputs: readonly (Pick<ApiKeyPoolMember, 'connectionId'> & Partial<Pick<ApiKeyPoolMember, 'weight' | 'limit' | 'limitSet' | 'paused'>>)[],
  assertCurrent: () => void,
  order?: readonly string[],
  legacyBindings?: MembershipFile['legacyBindings'],
  autoSwitch?: boolean,
  moveStandalone = false,
  nativeImport?: Record<string, string[]>,
): Promise<void> {
  const owner = activeOwnerScopeKey();
  await updateAtomically(({ value }) => {
    if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) throw new Error('Subscription account owner changed');
    assertCurrent();
    const members = { ...value.members };
    if (Object.keys(members).length + inputs.filter(input => !Object.hasOwn(members, input.connectionId)).length > 512)
      throw new Error('Too many subscription accounts');
    for (const input of inputs) {
      if (!isProviderGroupProviderId(providerId) || !isProviderGroupProviderId(input.connectionId)) throw new Error('Invalid provider');
      const previous = Object.hasOwn(members, input.connectionId) ? members[input.connectionId] : undefined;
      if (previous && previous.providerId !== providerId && (!moveStandalone || previous.providerId !== previous.connectionId))
        throw new Error('Account already belongs to another provider');
      members[input.connectionId] = { ...DEFAULT_SUBSCRIPTION_ACCOUNT, ...previous, ...input,
        id: keyAccountId(input.connectionId), providerId };
    }
    const pendingNativeImports = { ...value.pendingNativeImports };
    if (nativeImport) pendingNativeImports[providerId] = nativeImport;
    if (legacyBindings) delete pendingNativeImports[providerId];
    return { members, pendingNativeImports, ...(order ? { order: { ...value.order, [providerId]: order.map(id =>
      inputs.some(input => input.connectionId === id) ? keyAccountId(id) : id) } } : {}),
      ...(legacyBindings ? { migrated: [...new Set([...(value.migrated ?? []), providerId])],
        legacyBindings: { ...value.legacyBindings, ...legacyBindings } } : {}),
      ...(autoSwitch === false ? { disabledAutoSwitch: [...new Set([...(value.disabledAutoSwitch ?? []), providerId])] } : {}),
    };
  });
}

function withoutRemovedProviders(value: MembershipFile, isRemoved: (providerId: string) => boolean): Partial<MembershipFile> | null {
  const affected = Object.values(value.members).filter(member => isRemoved(member.connectionId) || isRemoved(member.providerId));
  if (!affected.length && !Object.keys(value.order).some(isRemoved)) return null;
  const members = { ...value.members };
  for (const member of affected) {
    if (isRemoved(member.connectionId)) delete members[member.connectionId];
    else members[member.connectionId] = { ...member, providerId: member.connectionId };
  }
  const moved = new Set(affected.map(member => member.id));
  return { members, order: Object.fromEntries(Object.entries(value.order).filter(([providerId]) => !isRemoved(providerId))
    .map(([providerId, ids]) => [providerId, ids.filter(id => !moved.has(id))])) };
}

export async function detachApiKeyMembersOfRemovedProviders(
  isRemoved: (providerId: string) => boolean,
  assertCurrent: () => void,
): Promise<void> {
  if (!withoutRemovedProviders(read(), isRemoved)) return;
  const owner = activeOwnerScopeKey();
  await updateAtomically(({ value }) => {
    if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) throw new Error('Subscription account owner changed');
    assertCurrent();
    return withoutRemovedProviders(value, isRemoved);
  });
}

export async function restoreStandaloneApiKeyMember(member: ApiKeyPoolMember, assertCurrent: () => void): Promise<void> {
  const owner = activeOwnerScopeKey();
  await updateAtomically(({ value }) => {
    if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) throw new Error('Subscription account owner changed');
    assertCurrent();
    const current = value.members[member.connectionId];
    if (current?.providerId !== member.providerId || member.providerId === member.connectionId)
      throw new Error('The account is already standalone');
    const order = { ...value.order, [member.providerId]: (value.order[member.providerId] ?? []).filter(id => id !== member.id) };
    return { members: { ...value.members, [member.connectionId]: { ...current, providerId: member.connectionId } }, order };
  });
}
