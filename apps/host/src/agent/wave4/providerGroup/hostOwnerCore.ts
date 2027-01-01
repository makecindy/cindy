import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import type { RemoteAgentFastPolicy } from '@cindy/device-link';
import type { ProviderGroupDispatchFastPolicy, ProviderGroupLinkedCommands } from './commandCore.js';

export interface ProviderGroupHostCommandOwner {
  command(ctx: HostIpcHandlerContext, raw: unknown): Promise<unknown>;
  close(): Promise<void>;
  readonly inbound?: ProviderGroupLinkedCommands;
  readonly dispatchFastPolicy?: ProviderGroupDispatchFastPolicy;
  receiveFastPolicy?(origin: string, command: RemoteAgentFastPolicy): Promise<unknown>;
  forgetFastPolicy?(hostSessionIds: readonly string[]): Promise<void>;
  startFastPolicyRefresh?(): void;
  captureShareRecovery?(): (agentDeviceIds: readonly string[]) => Promise<void>;
  captureShareWatchConnection?(deviceId: string): () => void;
}

export interface ProviderGroupHostOwnerSources<Owner extends { close(): Promise<void> }> {
  identity(): readonly unknown[] | null;
  open(lifetime: AbortSignal, identity: readonly unknown[]): Owner;
  onInvalidated(listener: () => void): () => void;
  onOpenFailed?(error: unknown): void;
  onCloseFailed?(error: unknown): void;
}

type Live<Owner> = { identity: readonly unknown[]; lifetime: AbortController; owner: Owner };

const sameIdentity = (a: readonly unknown[], b: readonly unknown[]) =>
  a.length === b.length && a.every((part, index) => Object.is(part, b[index]));

export function createProviderGroupHostOwner<Owner extends { close(): Promise<void> }>(sources: ProviderGroupHostOwnerSources<Owner>) {
  let live: Live<Owner> | null = null;
  let disposed = false;
  const retiring = new Set<Promise<void>>();

  function retire() {
    const previous = live;
    if (!previous) return;
    live = null;
    const closing: Promise<void> = Promise.resolve()
      .then(() => previous.owner.close())
      .catch(error => { sources.onCloseFailed?.(error); })
      .finally(() => { retiring.delete(closing); });
    retiring.add(closing);
    previous.lifetime.abort();
  }

  function sync() {
    if (!live) return;
    const identity = disposed ? null : sources.identity();
    if (!identity || !sameIdentity(live.identity, identity)) retire();
  }

  function current(): Owner | null {
    if (disposed) return null;
    const identity = sources.identity();
    if (live && (!identity || !sameIdentity(live.identity, identity))) retire();
    if (!identity) return null;
    if (live) return live.owner;
    if (retiring.size) return null;
    const lifetime = new AbortController();
    try {
      live = { identity, lifetime, owner: sources.open(lifetime.signal, identity) };
    } catch (error) {
      lifetime.abort();
      sources.onOpenFailed?.(error);
      return null;
    }
    const after = sources.identity();
    if (!after || !sameIdentity(identity, after)) {
      retire();
      return null;
    }
    return live.owner;
  }

  async function drained() {
    while (retiring.size) await Promise.allSettled([...retiring]);
  }

  const release = sources.onInvalidated(sync);
  return {
    current,
    sync,
    drained,
    live: () => !!live,
    async dispose() {
      if (!disposed) {
        disposed = true;
        release();
        retire();
      }
      await drained();
    },
  };
}
