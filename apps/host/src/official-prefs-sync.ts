import type { HookControlManager } from '../../desktop/src/main/hook-control/manager.js';
import { prefsBindingKey, prefsProjectionTeams, prefsTeamIsCurrent } from '../../desktop/src/main/hook-control/prefsChannelBinding.js';
import { retiredAliasPairs } from '../../desktop/src/main/hook-control/projectWorkspaces.js';
import {
  commitHostSharedProjectPrefs, hasHostSharedAbsorbChanges, hasPendingHostSharedSourceProofs,
  hasSharedChannelProjectionChanges, needsHostSharedAdoption, projectHostSharedOntoChannel,
  settleHostSharedProjectPrefs, type HostSharedSettleSnapshot,
} from '../../desktop/src/main/hook-control/sharedProjectPrefs.js';
import type { SlackHookStore } from '../../desktop/src/main/hook-control/store.js';
import { createWorkspacePrefsMirror } from '../../desktop/src/main/hook-control/workspacePrefsMirror.js';
import {
  applyIncomingServerWorkspacePrefs, clearWorkspacePrefsFor, getHostWorkspacePrefsStore, listWorkspacePrefs,
  markWorkspacePrefsMigrated, moveWorkspacePrefsToRenamed, type HookPrefsChannel, type WorkspacePrefsStoreFile,
} from '../../desktop/src/main/hook-control/workspacePrefsStore.js';
import {
  clearWorkspaceProviderSourcesFor, getHostWorkspaceProviderSourceStore, moveWorkspaceProviderSourcesToRenamed,
} from '../../desktop/src/main/hook-control/workspaceProviderSourceStore.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';
import type { HookWorkspacePrefs } from '../../desktop/src/shared/hookControlIpc.js';

const HOST_PREFS_CHANNELS = ['telegram', 'slack', 'x'] as const satisfies readonly HookPrefsChannel[];
type HostPrefsChannel = (typeof HOST_PREFS_CHANNELS)[number];
const isHostPrefsChannel = (channel: string): channel is HostPrefsChannel =>
  (HOST_PREFS_CHANNELS as readonly string[]).includes(channel);

interface OfficialPrefsSyncPorts {
  store(): SlackHookStore;
  manager(): HookControlManager;
  isListening(): boolean;
  assertAdmitted(): void;
  assertCurrent(): void;
  warn(): void;
}

type SettleOutcome = { ok: boolean; mirror: HostPrefsChannel[] };

export function createOfficialPrefsSync(ports: OfficialPrefsSyncPorts) {
  let epoch = 0;
  let inFlight = 0;
  let queue: Promise<void> = Promise.resolve();
  const generations = new Map<HookPrefsChannel, number>();
  const activeSharedSyncs = new Set<Promise<void>>();

  function liveKey(channel: HookPrefsChannel): string | null {
    if (!ports.isListening()) return null;
    try { ports.assertAdmitted(); } catch { return null; }
    const manager = ports.manager();
    const view = manager.snapshot();
    if (channel === 'slack' ? view.status !== 'connected' : !manager.providerBindingIsCurrent(channel)) return null;
    return prefsBindingKey(view, channel);
  }
  const teamsOf = (channel: HostPrefsChannel) => prefsProjectionTeams(ports.manager().snapshot(), channel);
  const lostBinding = (): never => throwIpcError('PRECONDITION_FAILED', 'Official IM binding is no longer current');
  const guard = (channel: HostPrefsChannel, key: string, startedAt: number) => () => {
    ports.assertCurrent();
    if (startedAt !== epoch || liveKey(channel) !== key) lostBinding();
  };
  const readStores = () => {
    const prefs = getHostWorkspacePrefsStore().inspect();
    const sources = getHostWorkspaceProviderSourceStore().inspect();
    return prefs.status === 'ready' && sources.status === 'ready' ? { prefs: prefs.value, sources: sources.value } : null;
  };
  const needsProjection = (prefs: WorkspacePrefsStoreFile, channel: HostPrefsChannel) =>
    prefs.sharedAdopted?.[channel] === true && hasSharedChannelProjectionChanges(prefs, channel, teamsOf(channel));

  function reconcileProjectNames(releasedNames: readonly string[]): HostPrefsChannel[] {
    const config = ports.store().get();
    const renames = retiredAliasPairs(config.workspaces, config.retiredWorkspaces ?? {});
    clearWorkspaceProviderSourcesFor(releasedNames);
    const cleared = clearWorkspacePrefsFor(releasedNames);
    moveWorkspaceProviderSourcesToRenamed(renames);
    const moved = moveWorkspacePrefsToRenamed(renames);
    return HOST_PREFS_CHANNELS.filter(channel => cleared.includes(channel) || moved.includes(channel));
  }

  function mirrorLive(channels: Iterable<HostPrefsChannel>) {
    for (const channel of new Set(channels)) if (liveKey(channel)) void mirror(channel);
  }

  function enqueue(
    channel: HostPrefsChannel, key: string, startedAt: number, task: (check: () => void) => Promise<SettleOutcome>,
  ): Promise<SettleOutcome> {
    const check = guard(channel, key, startedAt);
    const failed = (): SettleOutcome => { ports.warn(); return { ok: false, mirror: [] }; };
    try { check(); } catch { return Promise.resolve(failed()); }
    inFlight += 1;
    const next = queue.then(async () => {
      try {
        check();
        return await task(check);
      } catch {
        return failed();
      } finally {
        inFlight -= 1;
      }
    });
    queue = next.then(() => undefined);
    return next;
  }

  async function projectShared(check: () => void): Promise<HostPrefsChannel[]> {
    const changed: HostPrefsChannel[] = [];
    for (const channel of HOST_PREFS_CHANNELS) {
      check();
      const key = liveKey(channel);
      const stores = readStores();
      if (!key || !stores || !needsProjection(stores.prefs, channel)) continue;
      const checkChannel = () => { check(); if (liveKey(channel) !== key) lostBinding(); };
      try {
        if (await projectHostSharedOntoChannel(channel, teamsOf(channel), {
          requireAdopted: true, assertWritable: checkChannel, assertCurrent: checkChannel,
        })) changed.push(channel);
      } catch {
        check();
        ports.warn();
      }
    }
    return changed;
  }

  async function runSettle(
    channel: HostPrefsChannel, check: () => void, snapshot: HostSharedSettleSnapshot | null,
  ): Promise<SettleOutcome> {
    check();
    const stores = readStores();
    if (!stores) return { ok: false, mirror: [] };
    const adoptedAtEntry = stores.prefs.sharedAdopted?.[channel] === true;
    const commit = { assertWritable: check, assertCurrent: check };
    if (hasPendingHostSharedSourceProofs(stores.prefs, stores.sources)) {
      await commitHostSharedProjectPrefs(null, commit);
      check();
    }
    const renamed = reconcileProjectNames([]);
    await settleHostSharedProjectPrefs(channel, adoptedAtEntry ? snapshot : null, commit);
    const projected = await projectShared(check);
    check();
    return { ok: true, mirror: [...renamed, ...projected] };
  }

  function settleThenMirror(channel: HostPrefsChannel, key: string, startedAt: number,
    task: (check: () => void) => Promise<SettleOutcome>) {
    void enqueue(channel, key, startedAt, task).then(outcome => {
      if (outcome.ok && startedAt === epoch && liveKey(channel) === key) mirrorLive(outcome.mirror);
    });
  }

  function settled(channel: HostPrefsChannel, snapshot: HostSharedSettleSnapshot): boolean {
    const stores = readStores();
    if (!stores) return false;
    const { prefs, sources } = stores;
    const config = ports.store().get();
    return prefs.sharedAdopted?.[channel] === true && !needsHostSharedAdoption(prefs) &&
      !hasPendingHostSharedSourceProofs(prefs, sources) &&
      retiredAliasPairs(config.workspaces, config.retiredWorkspaces ?? {}).length === 0 &&
      !hasHostSharedAbsorbChanges(prefs, channel, snapshot) &&
      !HOST_PREFS_CHANNELS.some(other => liveKey(other) && needsProjection(prefs, other));
  }

  const mirror = createWorkspacePrefsMirror({
    getLiveBindingKey: liveKey,
    isMirrorTargetCurrent: (channel, teamId) => liveKey(channel) !== null
      && prefsTeamIsCurrent(ports.manager().snapshot(), channel, teamId),
    getRemoteSnapshotGeneration: channel => generations.get(channel) ?? 0,
    getRemotePrefs: channel => channel === 'slack'
      ? ports.manager().getWorkspacePrefs() : ports.manager().getProviderWorkspacePrefs(channel),
    setRemotePrefs: (channel, workspace, patch, teamId) => channel === 'slack'
      ? ports.manager().setWorkspacePrefs(workspace, patch, teamId)
      : ports.manager().setProviderWorkspacePrefs(channel, workspace, patch),
    onLocalPrefsChanged(channel, change) {
      if (!isHostPrefsChannel(channel)) return;
      const key = liveKey(channel);
      if (!key) return;
      const snapshot = { ...change, after: listWorkspacePrefs(channel) };
      if (inFlight === 0) {
        try {
          ports.assertCurrent();
          if (settled(channel, snapshot)) return;
        } catch {
          ports.warn();
          return;
        }
      }
      settleThenMirror(channel, key, epoch, check => runSettle(channel, check, snapshot));
    },
    onError: () => ports.warn(),
  });

  async function mirrorAfterRecovery(channel: HostPrefsChannel, key: string, startedAt: number) {
    const outcome = await enqueue(channel, key, startedAt, async check => {
      const stores = readStores();
      if (!stores) return { ok: false, mirror: [] };
      return needsHostSharedAdoption(stores.prefs) || hasPendingHostSharedSourceProofs(stores.prefs, stores.sources)
        ? runSettle(channel, check, null) : { ok: true, mirror: [] };
    });
    if (!outcome.ok || startedAt !== epoch) return;
    try {
      ports.assertCurrent();
      if (liveKey(channel) === key) mirrorLive([channel, ...outcome.mirror]);
    } catch { ports.warn(); }
  }

  return {
    ready(channel: string) {
      if (!isHostPrefsChannel(channel)) return;
      const startedAt = epoch;
      queueMicrotask(() => {
        if (startedAt !== epoch) return;
        const key = liveKey(channel);
        if (key) void mirrorAfterRecovery(channel, key, startedAt);
      });
    },
    received(channel: string, server: HookWorkspacePrefs[]) {
      if (!isHostPrefsChannel(channel)) return;
      const key = liveKey(channel);
      if (!key) return;
      generations.set(channel, (generations.get(channel) ?? 0) + 1);
      settleThenMirror(channel, key, epoch, async check => {
        const stores = readStores();
        if (!stores) return { ok: false, mirror: [] };
        if (hasPendingHostSharedSourceProofs(stores.prefs, stores.sources)) {
          await commitHostSharedProjectPrefs(null, { assertWritable: check, assertCurrent: check });
          check();
        }
        const before = listWorkspacePrefs(channel);
        const view = ports.manager().snapshot();
        const here = (row: HookWorkspacePrefs) => prefsTeamIsCurrent(view, channel, row.teamId ?? null);
        const current = [...server.filter(here), ...before.filter(row => !here(row))];
        applyIncomingServerWorkspacePrefs(channel, current);
        const after = listWorkspacePrefs(channel);
        markWorkspacePrefsMigrated(channel);
        return runSettle(channel, check, { before, after, server: current });
      });
    },
    async syncShared(assertRequest?: () => void) {
      const startedAt = epoch;
      const failures: unknown[] = [];
      const check = () => { ports.assertCurrent(); assertRequest?.(); if (startedAt !== epoch) lostBinding(); };
      check();
      for (const channel of HOST_PREFS_CHANNELS) {
        const key = liveKey(channel);
        if (!key) continue;
        const checkChannel = () => { check(); if (liveKey(channel) !== key) lostBinding(); };
        try {
          const projecting = projectHostSharedOntoChannel(channel, teamsOf(channel), {
            requireAdopted: true, assertWritable: checkChannel, assertCurrent: checkChannel,
          });
          const tracked = projecting.then(() => undefined, () => undefined);
          activeSharedSyncs.add(tracked);
          const projected = await projecting.finally(() => activeSharedSyncs.delete(tracked));
          if (!projected) continue;
          checkChannel();
          void mirror(channel);
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 0) throw failures[0];
    },
    projectsChanged(releasedNames: readonly string[]) {
      try { mirrorLive(reconcileProjectNames(releasedNames)); } catch { ports.warn(); }
    },
    stop() {
      epoch += 1;
      mirror.invalidateOwnerBoundary();
    },
    pending: () => [queue, ...activeSharedSyncs],
  };
}
