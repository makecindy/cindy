import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { createOverrideSettingsFile, OverrideSettingsError } from '../maker-host/override-settings-file.js';
import { isProviderGroupProviderId, withLocalProviderGroupAccounts } from '../../shared/providerGroup.js';
import { captureProviderManagementScope, withProviderGroupMutation } from './managementScope.js';
import type { ProviderGroupBindingCleanup } from './store.js';


export interface ProviderGroupBinding {
  providerId: string;
  memberKey: string;
  groupDeviceId?: string;
  at: number;
}

interface BindingFile {
  sessions: Record<string, ProviderGroupBinding>;
  released?: Record<string, ProviderGroupRelease>;
}

export interface ProviderGroupRef {
  providerId: string;
  groupDeviceId?: string | null;
}

export interface ProviderGroupRelease {
  providerId: string;
  groupDeviceId?: string;
  at: number;
}

interface ReleaseFile {
  sessions: Record<string, ProviderGroupRelease>;
}

export class ProviderGroupCleanupIncompleteError extends Error {
  readonly code = 'CLEANUP_INCOMPLETE';
  constructor(readonly sessionId: string, readonly retryCleanup: () => Promise<void>, cause: unknown) {
    super('The local binding update completed, but remote binding cleanup failed', { cause });
    this.name = 'ProviderGroupCleanupIncompleteError';
  }
}

export function createProviderGroupBindings(ports: {
  completeProviderGroupBindingCleanup(providerId: string, token: string, assertCaller?: () => void): Promise<void>;
  listProviderGroupBindingCleanups: typeof import('./store.js').listProviderGroupBindingCleanups;
  readProviderGroup: typeof import('./store.js').readProviderGroup;
}) {
const { completeProviderGroupBindingCleanup, listProviderGroupBindingCleanups, readProviderGroup } = ports;


const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MEMBER_KEY_PATTERN = /^[A-Za-z0-9_.:-]{1,300}$/;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/; const MAX_PROVIDER_GROUP_BINDINGS = 4000;

function normalizeBinding(raw: unknown, remote: boolean): ProviderGroupBinding | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (!isProviderGroupProviderId(value.providerId)) return null;
  if (typeof value.memberKey !== 'string' || !MEMBER_KEY_PATTERN.test(value.memberKey)) return null;
  const at = typeof value.at === 'number' && Number.isFinite(value.at) && value.at > 0 ? value.at : 0;
  if (!remote) return { providerId: value.providerId, memberKey: value.memberKey, at };
  if (typeof value.groupDeviceId !== 'string' || !DEVICE_ID_PATTERN.test(value.groupDeviceId)) return null;
  return { providerId: value.providerId, memberKey: value.memberKey, groupDeviceId: value.groupDeviceId, at };
}

function normalizeRelease(raw: unknown): ProviderGroupRelease | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (!isProviderGroupProviderId(value.providerId)) return null;
  const at = typeof value.at === 'number' && Number.isFinite(value.at) && value.at > 0 ? value.at : 0;
  if (value.groupDeviceId === undefined) return { providerId: value.providerId, at };
  if (typeof value.groupDeviceId !== 'string' || !DEVICE_ID_PATTERN.test(value.groupDeviceId)) return null;
  return { providerId: value.providerId, groupDeviceId: value.groupDeviceId, at };
}

function prune<T extends { at: number }>(sessions: Record<string, T>): Record<string, T> {
  const entries = Object.entries(sessions);
  if (entries.length <= MAX_PROVIDER_GROUP_BINDINGS) return sessions;
  entries.sort((a, b) => b[1].at - a[1].at);
  return Object.fromEntries(entries.slice(0, MAX_PROVIDER_GROUP_BINDINGS));
}

function normalizeFile(raw: unknown, remote: boolean): BindingFile {
  const rawSessions = (raw as Partial<BindingFile> | null)?.sessions;
  const sessions = rawSessions && typeof rawSessions === 'object' && !Array.isArray(rawSessions) ? rawSessions : {};
  const out: Record<string, ProviderGroupBinding> = {};
  for (const [sessionId, value] of Object.entries(sessions)) {
    if (!SESSION_ID_PATTERN.test(sessionId)) continue;
    const binding = normalizeBinding(value, remote);
    if (binding) out[sessionId] = binding;
  }
  const released = remote ? {} : Object.fromEntries(Object.entries(normalizeReleased({
    sessions: (raw as Partial<BindingFile> | null)?.released,
  }).sessions).filter(([, release]) => !release.groupDeviceId));
  for (const [sessionId, release] of Object.entries(released)) {
    if (out[sessionId] && sameGroup(release, out[sessionId])) delete out[sessionId];
  }
  return { sessions: prune(out), ...(Object.keys(released).length > 0 ? { released } : {}) };
}

const normalize = (raw: unknown) => normalizeFile(raw, false);
const normalizeRemote = (raw: unknown) => normalizeFile(raw, true);

function normalizeReleased(raw: unknown): ReleaseFile {
  const sessions = (raw as Partial<ReleaseFile> | null)?.sessions;
  if (!sessions || typeof sessions !== 'object' || Array.isArray(sessions)) return { sessions: {} };
  const out: Record<string, ProviderGroupRelease> = {};
  for (const [sessionId, value] of Object.entries(sessions)) {
    if (!SESSION_ID_PATTERN.test(sessionId)) continue;
    const release = normalizeRelease(value);
    if (release) out[sessionId] = release;
  }
  return { sessions: prune(out) };
}

function sameGroup(release: ProviderGroupRelease, group: ProviderGroupRef): boolean {
  return release.providerId === group.providerId && (release.groupDeviceId ?? null) === (group.groupDeviceId ?? null);
}

const log = desktopMakerLogger.child('provider-group-bindings');
const store = createOverrideSettingsFile<BindingFile>({
  filePath: () => ownerScopedUserDataPath('provider-group-bindings.json'),
  scopeKey: activeOwnerScopeKey,
  defaults: { sessions: {} },
  normalize,
  log,
  label: 'provider-group-bindings',
  maxBytes: 2 * 1024 * 1024,
  preserveUnreadableFile: true,
  logLoadedValue: false,
});
const remoteStore = createOverrideSettingsFile<BindingFile>({
  filePath: () => ownerScopedUserDataPath('provider-group-remote-bindings.json'),
  scopeKey: activeOwnerScopeKey,
  defaults: { sessions: {} },
  normalize: normalizeRemote,
  log,
  label: 'provider-group-remote-bindings',
  maxBytes: 2 * 1024 * 1024,
  preserveUnreadableFile: 'until-write',
  logLoadedValue: false,
});
const releasedStore = createOverrideSettingsFile<ReleaseFile>({
  filePath: () => ownerScopedUserDataPath('provider-group-released.json'),
  scopeKey: activeOwnerScopeKey,
  defaults: { sessions: {} },
  normalize: normalizeReleased,
  log,
  label: 'provider-group-released',
  maxBytes: 2 * 1024 * 1024,
  logLoadedValue: false,
});

function readLocalFile(): BindingFile {
  store.invalidateIfChanged();
  return store.read();
}

function pendingRelease(
  binding: ProviderGroupBinding,
  cleanups: Readonly<Record<string, ProviderGroupBindingCleanup>>,
): boolean {
  const cleanup = cleanups[binding.providerId];
  return cleanup !== undefined && (cleanup.keepMemberKeys === null || !cleanup.keepMemberKeys.includes(binding.memberKey));
}

async function finishPendingCleanups(assertCurrent: () => void, assertWritable?: () => void): Promise<void> {
  const lockGuard = assertWritable ? { assertWritable } : undefined;
  for (;;) {
    assertCurrent();
    const cleanups = listProviderGroupBindingCleanups();
    const pending = Object.entries(cleanups);
    if (pending.length === 0) return;
    await store.updateAtomic(({ value }) => {
      assertCurrent();
      const sessions = { ...value.sessions };
      const released = { ...value.released };
      let changed = false;
      for (const [sessionId, binding] of Object.entries(sessions)) {
        if (!pendingRelease(binding, cleanups)) continue;
        delete sessions[sessionId];
        released[sessionId] = { providerId: binding.providerId, at: cleanups[binding.providerId].at };
        changed = true;
      }
      return changed ? { sessions, released: prune(released) } : {};
    }, lockGuard);
    assertCurrent();
    for (const [providerId, cleanup] of pending) {
      await completeProviderGroupBindingCleanup(providerId, cleanup.token, assertWritable);
      assertCurrent();
    }
  }
} function readProviderGroupBinding(sessionId: string): ProviderGroupBinding | null {
  if (!SESSION_ID_PATTERN.test(sessionId)) return null;
  const cleanups = listProviderGroupBindingCleanups();
  const local = readLocalFile().sessions[sessionId];
  if (local) return pendingRelease(local, cleanups) ? null : local;
  remoteStore.invalidateIfChanged();
  return remoteStore.read().sessions[sessionId] ?? null;
} function listProviderGroupBindings(): Record<string, ProviderGroupBinding> {
  const cleanups = listProviderGroupBindingCleanups();
  return Object.fromEntries(Object.entries(readLocalFile().sessions).filter(([, binding]) => !pendingRelease(binding, cleanups)));
} function listRemoteProviderGroupBindings(): Record<string, ProviderGroupBinding> {
  remoteStore.invalidateIfChanged();
  return remoteStore.read().sessions;
}

async function writeIn(
  target: typeof store,
  sessionId: string,
  binding: ProviderGroupBinding | null,
  assertCurrent: () => void,
): Promise<void> {
  await target.updateAtomic(({ value }) => {
    assertCurrent();
    const sessions = { ...value.sessions };
    if (binding) sessions[sessionId] = binding;
    else if (sessionId in sessions) delete sessions[sessionId];
    else return {};
    const release = value.released?.[sessionId];
    if (binding && release && sameGroup(release, binding)) {
      const released = { ...value.released };
      delete released[sessionId];
      return { sessions: prune(sessions), released };
    }
    return { sessions: prune(sessions) };
  });
}
async function removeRemoteBinding(sessionId: string, assertCurrent: () => void, newerThan?: number): Promise<void> {
  await remoteStore.commitAtomic((_current, { sessions }) => {
    if (!sessions || typeof sessions !== 'object' || Array.isArray(sessions) || !Object.hasOwn(sessions, sessionId)) return {};
    const entry = (sessions as Record<string, { at?: unknown } | null>)[sessionId];
    if (newerThan !== undefined && typeof entry?.at === 'number' && entry.at > newerThan) return {};
    const remaining = { ...sessions };
    delete remaining[sessionId];
    return Object.keys(remaining).length ? { set: { sessions: remaining } } : { clear: ['sessions'] };
  }, { assertCurrent, compactIfOversized: true });
}

async function cleanRemoteBinding(
  sessionId: string,
  committed: ProviderGroupBinding | null,
  writtenAt: number,
  assertCurrent: () => void,
  retrying = false,
): Promise<void> {
  try {
    await removeRemoteBinding(sessionId, assertCurrent, retrying ? writtenAt : undefined);
  } catch (error) {
    assertCurrent();
    throw new ProviderGroupCleanupIncompleteError(
      sessionId, () => retryRemoteCleanup(sessionId, committed, writtenAt, assertCurrent), error);
  }
}

async function retryRemoteCleanup(
  sessionId: string,
  committed: ProviderGroupBinding | null,
  writtenAt: number,
  assertCurrent: () => void,
): Promise<void> {
  assertCurrent();
  await withProviderGroupMutation(async () => {
    assertCurrent();
    const local = readLocalFile().sessions[sessionId] ?? null;
    const unchanged = committed === null ? local === null
      : local !== null && local.providerId === committed.providerId && local.memberKey === committed.memberKey && local.at === committed.at;
    if (!unchanged) return;
    await cleanRemoteBinding(sessionId, committed, writtenAt, assertCurrent, true);
    await dropReassignedRelease(sessionId, committed, assertCurrent);
  });
  assertCurrent();
} async function writeProviderGroupBinding(
  sessionId: string,
  binding: { providerId: string; memberKey: string; groupDeviceId?: string | null } | null,
  now: number = Date.now(),
): Promise<void> {
  const assertCurrent = captureProviderManagementScope();
  if (!SESSION_ID_PATTERN.test(sessionId)) throw new Error('Invalid session id');
  const remote = typeof binding?.groupDeviceId === 'string';
  const normalized = binding ? normalizeBinding({ ...binding, at: now }, remote) : null;
  if (binding && !normalized) throw new Error('Invalid provider group binding');
  await withProviderGroupMutation(async () => {
    const assertLocalBindingWritable = () => {
      assertCurrent();
      if (remoteStore.inspect().status !== 'ready') throw new OverrideSettingsError('UNREADABLE');
    };
    if (remote) assertCurrent();
    else assertLocalBindingWritable();
    await finishPendingCleanups(assertCurrent);
    assertCurrent();
    await writeIn(remote ? remoteStore : store, sessionId, normalized, remote ? assertCurrent : assertLocalBindingWritable);
    assertCurrent();
    if (remote) {
      await writeIn(store, sessionId, null, assertCurrent);
    } else {
      await cleanRemoteBinding(sessionId, normalized, now, assertCurrent);
    }
    await dropReassignedRelease(sessionId, normalized, assertCurrent);
  });
  assertCurrent();
}
async function dropReassignedRelease(sessionId: string, normalized: ProviderGroupBinding | null, assertCurrent: () => void): Promise<void> {
  assertCurrent();
  const release = normalized ? releasedStore.read().sessions[sessionId] : undefined;
  if (normalized && release && sameGroup(release, normalized)) {
    await releasedStore.updateAtomic(({ value }) => {
      assertCurrent();
      const current = value.sessions[sessionId];
      if (!current || !sameGroup(current, normalized)) return {};
      const sessions = { ...value.sessions };
      delete sessions[sessionId];
      return { sessions };
    });
    assertCurrent();
  }
} function isProviderGroupReleased(sessionId: string, group: ProviderGroupRef): boolean {
  if (!SESSION_ID_PATTERN.test(sessionId)) return false;
  const cleanups = listProviderGroupBindingCleanups();
  const localFile = readLocalFile();
  const localRelease = localFile.released?.[sessionId];
  if (localRelease && sameGroup(localRelease, group)) return true;
  const binding = localFile.sessions[sessionId];
  if (binding && sameGroup(binding, group) && pendingRelease(binding, cleanups)) return true;
  const release = releasedStore.read().sessions[sessionId];
  return release !== undefined && sameGroup(release, group);
}

async function writeReleases(
  sessionIds: readonly string[],
  group: ProviderGroupRef,
  now: number,
  assertCurrent: () => void = () => undefined,
): Promise<void> {
  assertCurrent();
  const release = normalizeRelease({ ...group, groupDeviceId: group.groupDeviceId ?? undefined, at: now });
  const ids = sessionIds.filter((id) => SESSION_ID_PATTERN.test(id));
  if (!release || ids.length === 0) return;
  await releasedStore.updateAtomic(({ value }) => {
    assertCurrent();
    const sessions = { ...value.sessions };
    for (const id of ids) sessions[id] = release;
    return { sessions: prune(sessions) };
  });
  assertCurrent();
} async function markProviderGroupReleased(
  sessionId: string,
  group: ProviderGroupRef,
  now: number = Date.now(),
): Promise<void> {
  await writeReleases([sessionId], group, now);
} async function pruneProviderGroupBindings(
  providerId: string,
  keepMemberKeys: ReadonlySet<string> | null,
  now: number = Date.now(),
  options?: { assertWritable?: () => void },
): Promise<void> {
  const ownerScope = captureProviderManagementScope();
  const guard = options?.assertWritable;
  const assertCurrent = guard ? () => { ownerScope(); guard(); } : ownerScope;
  await withProviderGroupMutation(async () => {
    await finishPendingCleanups(assertCurrent, guard);
    assertCurrent();
    const stored = readProviderGroup(providerId);
    const current = stored ? withLocalProviderGroupAccounts(stored, providerId) : null;
    if (current && (keepMemberKeys === null || current.members.length !== keepMemberKeys.size
      || current.members.some((member) => !keepMemberKeys.has(member.key)))) return;
    await store.updateAtomic(({ value }) => {
      assertCurrent();
      const sessions = { ...value.sessions };
      const released = { ...value.released };
      let changed = false;
      for (const [sessionId, binding] of Object.entries(sessions)) {
        if (binding.providerId !== providerId) continue;
        if (keepMemberKeys?.has(binding.memberKey)) continue;
        delete sessions[sessionId];
        released[sessionId] = { providerId, at: now };
        changed = true;
      }
      return changed ? { sessions, released: prune(released) } : {};
    }, guard ? { assertWritable: guard } : undefined);
  }, guard ? { assertWritable: guard } : undefined);
} const __testing = { normalize, normalizeRemote, normalizeReleased, prune };
return { MAX_PROVIDER_GROUP_BINDINGS, readProviderGroupBinding, listProviderGroupBindings, listRemoteProviderGroupBindings, writeProviderGroupBinding, isProviderGroupReleased, markProviderGroupReleased, pruneProviderGroupBindings, __testing };
}
