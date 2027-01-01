import AsyncStorage from '@react-native-async-storage/async-storage';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import { cloudComputerEntry } from '@cindy/maker-shared/device-list';
import type { ApiFetchOptions } from '@/api/client';
import * as authOwnerGeneration from '@/auth/authOwnerGeneration';
import {
  APP_SCHEME,
  getActiveMobileSessionRealm,
  getMobileEndpointForRealm,
} from '@/config/env';

export type CloudComputerEntry = NonNullable<ReturnType<typeof cloudComputerEntry>>;
export type CloudComputerAction = CloudComputerEntry['action'] | 'addCloud';
export type CloudComputerApiFetch = (
  path: string,
  options: Omit<ApiFetchOptions, 'token'>,
) => Promise<unknown>;

export interface CloudComputerUserIdentity {
  id: string;
  membershipKind: 'personal' | 'org';
  orgId: string | null;
}

interface CloudComputerScope {
  key: string;
  member: string;
  org: string;
  realm: ReturnType<typeof getActiveMobileSessionRealm>;
}

interface CachedCloudComputerEntry {
  scopeKey: string;
  entry: CloudComputerEntry | null;
  source: 'hydrated' | 'network';
}

const STORAGE_KEY = 'cindy.mobile.cloudComputerEntry.v1';
const ENTRY_FETCH_TIMEOUT_MS = 5000;

let cached: CachedCloudComputerEntry | null = null;
let hydratedScopeKey: string | null = null;
let hydrating: { scopeKey: string; promise: Promise<CloudComputerEntry | null> } | null = null;
let inflight: {
  scopeKey: string;
  controller: AbortController;
  promise: Promise<CloudComputerEntry | null>;
} | null = null;
let storeGeneration = 0;
let pendingStorageWrite: Promise<void> | null = null;
let unsubscribeOwner: (() => void) | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function resetInMemoryCache(): void {
  storeGeneration += 1;
  inflight?.controller.abort();
  inflight = null;
  hydrating = null;
  hydratedScopeKey = null;
  const hadEntry = cached?.entry != null;
  cached = null;
  if (hadEntry) notify();
}

function ensureOwnerListener(): void {
  if (unsubscribeOwner) return;
  if (typeof authOwnerGeneration.subscribeMobileAuthOwner === 'function') {
    unsubscribeOwner = authOwnerGeneration.subscribeMobileAuthOwner(() => {
      resetInMemoryCache();
    });
  }
}

function resolveScope(
  user: CloudComputerUserIdentity | null | undefined,
  realm: ReturnType<typeof getActiveMobileSessionRealm>,
  owner: authOwnerGeneration.MobileAuthOwnerGeneration,
): CloudComputerScope | null {
  const member = user?.membershipKind === 'org' ? user.id : undefined;
  const org = user?.orgId ?? undefined;
  if (!member || !org || owner.switching) return null;
  return {
    key: JSON.stringify([owner.accountKey ?? '', realm, member, org]),
    member,
    org,
    realm,
  };
}

function areCloudComputerEntriesEqual(
  a: CloudComputerEntry | null,
  b: CloudComputerEntry | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const aCanAdd = 'canAdd' in a && a.canAdd === true;
  const bCanAdd = 'canAdd' in b && b.canAdd === true;
  return a.url === b.url && a.action === b.action && aCanAdd === bCanAdd;
}

function toPersistedPayload(entry: CloudComputerEntry, scope: CloudComputerScope) {
  return {
    enabled: true as const,
    membershipId: scope.member,
    organizationId: scope.org,
    url: entry.url,
    computer:
      entry.action === 'addCloud'
        ? null
        : { status: entry.action === 'preparingCloud' ? 'awaiting_device' : 'linked' },
    ...('canAdd' in entry && entry.canAdd ? { canAdd: true as const } : {}),
  };
}

function parsePersistedEntry(
  raw: string | null,
  scope: CloudComputerScope,
): CloudComputerEntry | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (record.scope !== scope.key) return null;
    return cloudComputerEntry(record.payload, scope.member, scope.org);
  } catch {
    return null;
  }
}

function queueStorageWrite(write: () => Promise<void>): Promise<void> {
  const run = pendingStorageWrite ? pendingStorageWrite.then(write) : write();
  const tail: Promise<void> = run
    .catch(() => undefined)
    .then(() => {
      if (pendingStorageWrite === tail) pendingStorageWrite = null;
    });
  pendingStorageWrite = tail;
  return tail;
}

async function persistEntry(
  scope: CloudComputerScope,
  entry: CloudComputerEntry | null,
  generation: number,
  owner: authOwnerGeneration.MobileAuthOwnerGeneration,
): Promise<void> {
  if (
    storeGeneration !== generation ||
    !authOwnerGeneration.isMobileAuthOwnerCurrent(owner) ||
    getActiveMobileSessionRealm() !== scope.realm
  ) {
    return;
  }
  await queueStorageWrite(() =>
    entry
      ? AsyncStorage.setItem(
          STORAGE_KEY,
          JSON.stringify({
            scope: scope.key,
            payload: toPersistedPayload(entry, scope),
          }),
        )
      : AsyncStorage.removeItem(STORAGE_KEY),
  );
}

function writeCachedEntry(
  scopeKey: string,
  entry: CloudComputerEntry | null,
  source: 'hydrated' | 'network',
): void {
  const previous = cached?.scopeKey === scopeKey ? cached.entry : null;
  if (
    cached?.scopeKey === scopeKey &&
    cached.source === 'network' &&
    source === 'hydrated'
  ) {
    return;
  }
  const changed = !areCloudComputerEntriesEqual(previous, entry);
  cached = {
    scopeKey,
    entry: changed ? entry : previous,
    source,
  };
  if (changed) notify();
}

function subscribe(listener: () => void): () => void {
  ensureOwnerListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function readCachedEntryForScope(scopeKey: string | null): CloudComputerEntry | null {
  if (!scopeKey) return null;
  return cached?.scopeKey === scopeKey ? cached.entry : null;
}

async function hydrateForScope(
  scope: CloudComputerScope,
): Promise<CloudComputerEntry | null> {
  ensureOwnerListener();
  if (hydratedScopeKey === scope.key) {
    return readCachedEntryForScope(scope.key);
  }
  if (hydrating?.scopeKey === scope.key) {
    return hydrating.promise;
  }
  const generation = storeGeneration;
  const owner = authOwnerGeneration.getMobileAuthOwner();
  const read = () => AsyncStorage.getItem(STORAGE_KEY);
  const promise = (pendingStorageWrite ? pendingStorageWrite.then(read) : read())
    .then((raw) => {
      if (
        storeGeneration !== generation ||
        !authOwnerGeneration.isMobileAuthOwnerCurrent(owner) ||
        getActiveMobileSessionRealm() !== scope.realm
      ) {
        return null;
      }
      hydratedScopeKey = scope.key;
      const entry = parsePersistedEntry(raw, scope);
      writeCachedEntry(scope.key, entry, 'hydrated');
      return readCachedEntryForScope(scope.key);
    })
    .catch(() => readCachedEntryForScope(scope.key))
    .finally(() => {
      if (hydrating?.promise === promise) hydrating = null;
    });
  hydrating = { scopeKey: scope.key, promise };
  return promise;
}

function isEntryUnavailableError(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('status' in error)) return false;
  return error.status === 403 || error.status === 404;
}

async function refreshForScope(
  apiFetch: CloudComputerApiFetch,
  scope: CloudComputerScope,
): Promise<CloudComputerEntry | null> {
  ensureOwnerListener();
  if (inflight?.scopeKey === scope.key) {
    return inflight.promise;
  }
  const baseUrl = getMobileEndpointForRealm(scope.realm, 'modelAccessApiBaseUrl');
  if (!baseUrl) return readCachedEntryForScope(scope.key);
  const generation = storeGeneration;
  const owner = authOwnerGeneration.getMobileAuthOwner();
  const controller = new AbortController();
  const isCurrent = () =>
    !controller.signal.aborted &&
    storeGeneration === generation &&
    authOwnerGeneration.isMobileAuthOwnerCurrent(owner) &&
    getActiveMobileSessionRealm() === scope.realm;
  const check = () => {
    if (!isCurrent()) {
      throw new Error('OWNER_CHANGED');
    }
  };
  const promise = (async () => {
    try {
      const value = await apiFetch('/api/model-access/personal/cloud-computer/entry', {
        baseUrl,
        timeoutMs: ENTRY_FETCH_TIMEOUT_MS,
        signal: controller.signal,
        redirect: 'error',
        cache: 'no-store',
        assertCurrent: check,
      });
      check();
      const next = cloudComputerEntry(value, scope.member, scope.org);
      hydratedScopeKey = scope.key;
      writeCachedEntry(scope.key, next, 'network');
      void persistEntry(scope, next, generation, owner);
      return next;
    } catch (error) {
      if (isCurrent() && isEntryUnavailableError(error)) {
        hydratedScopeKey = scope.key;
        writeCachedEntry(scope.key, null, 'network');
        void persistEntry(scope, null, generation, owner);
        return null;
      }
      return readCachedEntryForScope(scope.key);
    } finally {
      if (inflight?.controller === controller) inflight = null;
    }
  })();
  inflight = { scopeKey: scope.key, controller, promise };
  return promise;
}

export function cloudComputerActions(entry: CloudComputerEntry): CloudComputerAction[] {
  return 'canAdd' in entry && entry.canAdd ? [entry.action, 'addCloud'] : [entry.action];
}

export function buildCloudComputerUrl(
  entry: CloudComputerEntry,
  action: CloudComputerAction,
): string {
  const url = new URL(entry.url);
  url.searchParams.set('app', APP_SCHEME);
  if (action === 'addCloud') url.searchParams.set('add', '1');
  return url.href;
}

export function prefetchCloudComputerEntry(
  apiFetch: CloudComputerApiFetch,
  user: CloudComputerUserIdentity | null | undefined,
): Promise<CloudComputerEntry | null> {
  ensureOwnerListener();
  const realm = getActiveMobileSessionRealm();
  const owner = authOwnerGeneration.getMobileAuthOwner();
  const scope = resolveScope(user, realm, owner);
  if (!scope) return Promise.resolve(null);
  void hydrateForScope(scope);
  if (AppState.currentState === 'background') {
    return Promise.resolve(readCachedEntryForScope(scope.key));
  }
  return refreshForScope(apiFetch, scope);
}

export async function clearCloudComputerEntryCache(): Promise<void> {
  resetInMemoryCache();
  const behindOlderWrite = pendingStorageWrite !== null;
  const removal = queueStorageWrite(() => AsyncStorage.removeItem(STORAGE_KEY));
  if (!behindOlderWrite) await removal;
}

export function useCloudComputerEntry({
  user,
  apiFetch,
  active = true,
}: {
  user: CloudComputerUserIdentity | null | undefined;
  apiFetch: CloudComputerApiFetch;
  active?: boolean;
}): CloudComputerEntry | null {
  const realm = getActiveMobileSessionRealm();
  const owner = authOwnerGeneration.getMobileAuthOwner();
  const scope = resolveScope(user, realm, owner);
  const scopeKey = scope?.key ?? null;
  const scopeMember = scope?.member;
  const scopeOrg = scope?.org;
  const scopeRealm = scope?.realm;

  const entry = useSyncExternalStore(
    subscribe,
    () => readCachedEntryForScope(scopeKey),
    () => readCachedEntryForScope(scopeKey),
  );

  const latestRef = useRef({ active, apiFetch, scope });
  latestRef.current = { active, apiFetch, scope };

  useEffect(() => {
    if (!scopeKey || !scopeMember || !scopeOrg || !scopeRealm) return;
    const currentScope: CloudComputerScope = {
      key: scopeKey,
      member: scopeMember,
      org: scopeOrg,
      realm: scopeRealm,
    };
    void hydrateForScope(currentScope);
    if (active && AppState.currentState !== 'background') {
      void refreshForScope(apiFetch, currentScope);
    }
  }, [active, apiFetch, scopeKey, scopeMember, scopeOrg, scopeRealm]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return;
      const current = latestRef.current;
      if (!current.active || !current.scope) return;
      void refreshForScope(current.apiFetch, current.scope);
    });
    return () => subscription.remove();
  }, []);

  return entry;
}

export const __testing = {
  reset(): void {
    resetInMemoryCache();
    pendingStorageWrite = null;
    unsubscribeOwner?.();
    unsubscribeOwner = null;
  },
  storageKey: STORAGE_KEY,
};
