import { createStandbyReceipts, type StandbyReceiptSource, type StandbyRecordKey } from '../agent/wave4/providerShareStandbyReceiptCore.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { createHostShareVault } from './provider-share-vault.js';
import type { ServiceWriter } from './provider-share-wiring.js';

type Check = () => void;
type Guard = { current: Check; check: Check; signal: AbortSignal };
type Vault = ReturnType<typeof createHostShareVault>;
type StandbyFiles = { members: string; usage: string };
type Login = { owner: string; device: string; signal: AbortSignal };
type StandbyLogin = Login & { endpoint: string; current(): boolean; guard(): Guard };

export interface StandbyConnection {
  connected(): Promise<boolean>;
  disconnected(): void;
  refresh(): Promise<boolean>;
  ready(): boolean;
  halt(): void;
  close(): void;
}

interface StandbyInput<T extends unknown[], R> {
  endpoint(): string;
  files(): StandbyFiles;
  queue(input: StandbyLogin & { file: string; routes(): Vault['routeView'] }): {
    record(...args: T): Promise<R>;
    flush(options: { fresh: boolean }): Promise<unknown>;
  };
  guests(input: StandbyLogin & { file: string }): { refreshStandbyGuests(): Promise<boolean> };
  reconnect(input: { members(): Promise<boolean>; usage(): Promise<unknown>; halted(): boolean }): StandbyConnection;
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Share action unavailable');
}

export function bindShareStandby<T extends unknown[], R>(
  context: Login & { writer: ServiceWriter; vault: Vault; check: Check; capture(): Check },
  input: StandbyInput<T, R>,
) {
  const { writer, vault, owner, device, signal } = context;
  const endpoint = input.endpoint();
  const files = { ...input.files() };
  if (!files.members || !files.usage || files.members === files.usage || !endpoint) unavailable();
  let link: symbol | undefined;
  let online = false;
  const local = new AsyncLocalStorage<{ file: string; guard: Guard; round?: symbol }>();
  const current = () => {
    try {
      context.check();
      const latest = input.files();
      return !signal.aborted && endpoint === input.endpoint() && latest.members === files.members && latest.usage === files.usage;
    } catch { return false; }
  };
  const login = (file: string) => ({
    owner, device, signal, endpoint, current, file,
    guard() {
      const frame = local.getStore();
      if (!frame || frame.file !== file) unavailable();
      frame.guard.check();
      return frame.guard;
    },
  });
  const queue = input.queue({
    ...login(files.usage),
    routes() {
      const frame = local.getStore();
      if (!link || frame?.round !== link || frame.file !== files.usage) unavailable();
      frame.guard.check();
      return vault.routeView;
    },
  });
  const guests = input.guests(login(files.members));
  async function within<V>(file: string, action: () => Promise<V>, round?: symbol) {
    const pinned = context.capture();
    const check = () => {
      pinned();
      if (!current() || (file === files.members && (!round || round !== link))) unavailable();
    };
    check();
    const receipt = await writer.transact<V>(file, async tx => {
      const guard = { current: check, check() { check(); tx.check(); }, signal: AbortSignal.any([signal, tx.signal]) };
      guard.check();
      const value = await local.run({ file, guard, round }, action);
      guard.check();
      tx.committed(value);
      return value;
    });
    return receipt.reply();
  }
  const connection = input.reconnect({
    members: () => within(files.members, () => guests.refreshStandbyGuests(), link),
    usage: () => within(files.usage, () => queue.flush({ fresh: true }), link),
    halted: () => !current(),
  });
  function connected() {
    online = true;
    link = Symbol();
    return connection.connected();
  }
  return {
    connected,
    disconnected() {
      online = false;
      link = undefined;
      connection.disconnected();
    },
    halt() {
      link = undefined;
      connection.halt();
      connection.disconnected();
    },
    close() {
      online = false;
      link = undefined;
      connection.close();
    },
    refresh: () => online && !link && current() ? connected() : connection.refresh(),
    ready: () => !!link && current() && connection.ready(),
    record: (...args: T) => within(files.usage, () => queue.record(...args)),
  };
}

type ExecutorPorts<S> = StandbyInput<[StandbyRecordKey, S], void>;

export function bindExecutorStandby<S>(
  context: Parameters<typeof bindShareStandby>[0],
  input: Omit<ExecutorPorts<S>, 'queue'> & {
    leases: StandbyReceiptSource;
    queue(scope: Parameters<ExecutorPorts<S>['queue']>[0] & {
      executor: ReturnType<typeof createStandbyReceipts>['executor'];
    }): ReturnType<ExecutorPorts<S>['queue']>;
  },
) {
  const receipts = createStandbyReceipts(context.device, input.leases);
  const { record, ...connection } = bindShareStandby<[StandbyRecordKey, S], void>(context, {
    ...input, queue: scope => input.queue({ ...scope, executor: receipts.executor }),
  });
  function capture(peer: string, sessionId: string) {
    context.check();
    const key = receipts.capture(peer, sessionId);
    if (!key) return null;
    return async (samples: S) => {
      await record(key, samples);
      void connection.refresh().catch(() => false);
    };
  }
  return { ...connection, capture };
}

type Owner = import('../agent/wave4/providerShareLifecycleCore.js').ShareOwnerHandle;
type Routes = Parameters<Parameters<Vault['withRoutes']>[1]>[0];
type Pending = NonNullable<Parameters<Routes['link']['aliasPorts']>[1]>;
type View = NonNullable<Parameters<Vault['withRoutes']>[2]>;

export async function withOwnerPost<T>(input: {
  action: string; check: Check; owner(): Owner | null; view(): View; vault: Vault;
  onPending: Pending; refresh(): Promise<unknown>;
  fresh(): Promise<Check>;
}, use: (owner: () => Owner | null, ports: Pick<Routes, 'agentNet' | 'link'>) => Promise<T>) {
  const { action, check, vault, view } = input;
  check();
  const live = input.owner() ?? unavailable();
  const fresh = action === 'create-link' ? check : await input.fresh();
  const before = () => {
    check();
    if (input.owner() !== live) unavailable();
  };
  before();
  let refresh = false;
  const pinned = {
    ...live,
    async refresh(reason: string) {
      if (reason === 'management') { before(); fresh(); }
      else refresh = true;
    },
  };
  const owner = () => input.owner() === live ? pinned : null;
  let pending: Parameters<Pending>[0] | undefined;
  try {
    return await vault.withRoutes(before, async routes => {
      fresh();
      return use(owner, {
        agentNet: routes.agentNet,
        link: {
          linkFor: routes.link.linkFor,
          aliasPorts: dispatch => routes.link.aliasPorts(dispatch, error => {
            pending = error;
            input.onPending(error);
          }),
        },
      });
    }, view());
  } catch (error) {
    throw pending ?? error;
  } finally {
    if ((refresh || pending) && owner()) await input.refresh().catch(() => false);
  }
}
