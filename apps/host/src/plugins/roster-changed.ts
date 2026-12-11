import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';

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
