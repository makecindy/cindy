import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { readGhostActivityTimestampsById } from '../../../desktop/src/main/cindy-brain/ghostOrderMetadata.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import type { DesktopInstalledGhost, InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';

type ReconnectLookup = (ghost: InstalledGhost) => InstalledGhost['oauthReauthorizationSuggested'];
type RestartLookup = (storagePart: string) => boolean;

const log = createLogger('host-plugin-roster');
let reconnectLookup: ReconnectLookup | null = null;
let restartLookup: RestartLookup | null = null;

export function provideGhostReconnectLookup(lookup: ReconnectLookup): () => void {
  reconnectLookup = lookup;
  return () => { if (reconnectLookup === lookup) reconnectLookup = null; };
}

export function provideGhostRestartLookup(lookup: RestartLookup): () => void {
  restartLookup = lookup;
  return () => { if (restartLookup === lookup) restartLookup = null; };
}

export const ghostReconnectSuggestion: ReconnectLookup = ghost => reconnectLookup?.(ghost);

export function projectGhostRoster(ghosts: InstalledGhost[]): DesktopInstalledGhost[] {
  if (!ghosts.length) return ghosts;
  const activity = readGhostActivityTimestampsById(ghosts);
  const lookup = reconnectLookup;
  const restart = restartLookup;
  let warned = false;
  return ghosts.map(ghost => {
    const storagePart = installedGhostStoragePart(ghost);
    const timestamps = activity.get(storagePart);
    let oauthReauthorizationSuggested: ReturnType<ReconnectLookup>;
    try { oauthReauthorizationSuggested = lookup?.(ghost); }
    catch {
      if (!warned) log.warn('plugin reconnect suggestions omitted', { code: 'RECONNECT_HINT_UNREADABLE' });
      warned = true;
    }
    const restartRequired = restart?.(storagePart) === true;
    return timestamps || oauthReauthorizationSuggested || restartRequired
      ? { ...ghost, ...timestamps, ...(oauthReauthorizationSuggested ? { oauthReauthorizationSuggested } : {}),
        ...(restartRequired ? { restartRequired: true as const } : {}) } : ghost;
  });
}

export async function listGhostRoster(runtime: { current(): boolean; list(): Promise<InstalledGhost[]> } | null) {
  if (!runtime?.current()) return [];
  const ghosts = await runtime.list();
  return runtime.current() ? projectGhostRoster(ghosts) : [];
}

interface RosterRuntime<T> {
  reconcileRoster(admitted: () => boolean): Promise<T | undefined>;
  current(): boolean;
  pluginPauseFailure(): unknown;
}

export function createRosterChanged<T>(ports: {
  owner(): HostIpcOwnerStamp;
  runtime(): RosterRuntime<T> | null;
  held(): boolean;
  publish(ghosts: T): void;
  refresh(ghosts: T): Promise<unknown> | undefined;
}) {
  let sequence = 0;
  let published = 0;
  return async (request: { ownerId?: unknown; ownerGeneration?: unknown } | null) => {
    const stamp = { dataOwnerId: request?.ownerId, ownerGeneration: request?.ownerGeneration };
    const runtime = ports.runtime();
    const blocked = () => {
      if (typeof stamp.dataOwnerId !== 'string' || !matchesHostIpcOwnerStamp(stamp, ports.owner())) {
        return { status: 409, body: { error: 'owner_scope_changed' } };
      }
      if (!runtime || ports.runtime() !== runtime || !runtime.current() || ports.held() || runtime.pluginPauseFailure()) {
        return { status: 202, body: { deferred: true } };
      }
    };
    const atEntry = blocked();
    if (atEntry || !runtime) return atEntry;
    const ticket = ++sequence;
    const ghosts = await runtime.reconcileRoster(() => !blocked());
    const beforePublish = blocked();
    if (beforePublish) return beforePublish;
    if (!ghosts) return { status: 202, body: { deferred: true, updating: true } };
    if (ticket > published) {
      published = ticket;
      ports.publish(ghosts);
      const beforeRefresh = blocked();
      if (beforeRefresh) return beforeRefresh;
      await ports.refresh(ghosts);
    }
    return { status: 200, body: { applied: true },
      finalizeReply: () => blocked() ?? { status: 200, body: { applied: true } } };
  };
}
