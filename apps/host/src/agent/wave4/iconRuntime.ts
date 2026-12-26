import { AsyncLocalStorage } from 'node:async_hooks';
import { createIconCacheTransactions, type IconDirectoryWriter } from '../../../../desktop/src/main/plugin-market/iconCacheTransactions.js';
import { assemblePluginMarketIcons } from '../../assembly/plugin-market-icons-stage5.js';

type Options = Parameters<typeof assemblePluginMarketIcons>[0];
type Bind = ReturnType<typeof assemblePluginMarketIcons>;
type Storage = ReturnType<typeof createIconCacheTransactions>;

export interface IconRuntimePorts extends Pick<Options, 'current' | 'profile' | 'guardedFetch'> {
  partition?(owner: string): {
    readonly directory: string;
    readonly secret: Uint8Array;
    readonly writer?: IconDirectoryWriter;
  } | null;
}

function unavailable(): never {
  throw new Error('[UNSUPPORTED_CAPABILITY] Owner icon partition unavailable');
}

export function createIconRuntime(ports: IconRuntimePorts) {
  const { profile, partition } = ports;
  const publication = new AsyncLocalStorage<{ complete: boolean }>();
  let active: { storage: Storage; partition: ReturnType<NonNullable<typeof partition>>; generation: number } | undefined;
  let closed = false;
  function current() {
    if (closed || profile !== ports.profile) unavailable();
    return ports.current();
  }
  function storage(owner: string) {
    const { ownerGeneration, owner: id } = current();
    if (!id || id !== owner || !partition) unavailable();
    const slot = partition(owner) ?? unavailable();
    if (active?.partition === slot && active.generation === ownerGeneration && active.storage.owner === owner)
      return active.storage;
    active?.storage.close();
    active = undefined;
    const writer = slot.writer;
    const transactions = createIconCacheTransactions({
      owner, profile, directory: slot.directory, secret: slot.secret,
      writer: writer && {
        runExclusive<T>(run: () => T) {
          const phase = publication.getStore();
          return writer.runExclusive(() => {
            const result = run();
            if (phase) phase.complete = true;
            return result;
          });
        },
      },
    });
    active = { storage: transactions, partition: slot, generation: ownerGeneration };
    return transactions;
  }
  const bindIcons = assemblePluginMarketIcons({
    profile, current, guardedFetch: ports.guardedFetch, storage: partition && storage,
    canPublish: storage => active?.storage === storage && !!active.partition?.writer &&
      (process.platform === 'linux' || process.platform === 'darwin'),
    publicationComplete: () => publication.getStore()?.complete === true,
  });
  return {
    bind(document: Parameters<Bind>[0], lease: Parameters<Bind>[1], local?: Parameters<Bind>[2]) {
      const handlers = bindIcons(document, lease, local);
      return {
        ...handlers,
        'plugin-market:cached-server-icon'(input: unknown) {
          return publication.run({ complete: false }, () => handlers['plugin-market:cached-server-icon'](input));
        },
      };
    },
    close() { closed = true; active?.storage.close(); active = undefined; },
  };
}
