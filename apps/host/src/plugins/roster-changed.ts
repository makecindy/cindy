import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';

interface RosterRuntime<T> {
  list(): Promise<T>;
  reconcile(): Promise<unknown>;
  current(): boolean;
  pluginPauseFailure(): unknown;
}

export function createRosterChanged<T>(ports: {
  owner(): HostIpcOwnerStamp;
  runtime(): RosterRuntime<T> | null;
  held(): boolean;
  publish(ghosts: T): void;
  refresh(): Promise<unknown> | undefined;
}) {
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
    const ghosts = await runtime.list();
    const beforePublish = blocked();
    if (beforePublish) return beforePublish;
    ports.publish(ghosts);
    await runtime.reconcile();
    const beforeRefresh = blocked();
    if (beforeRefresh) return beforeRefresh;
    await ports.refresh();
    return { status: 200, body: { applied: true },
      finalizeReply: () => blocked() ?? { status: 200, body: { applied: true } } };
  };
}
