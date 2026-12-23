import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  ProviderShareDirectReceipt, ProviderShareUsageStore,
} from '../../../../desktop/src/main/device-link/providerShareUsageStore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';

export const PROVIDER_SHARE_USAGE_LEDGER_NOTES = {
  single: '同一写闸代次和同一作用域（epoch）内只有一个用量 store 实例；成员结清、直接执行日志和视图读取拿到的都是它，不再各开一份缓存写者。写闸换代、epoch 变化（换号、端点、策略、hold 代次）或事务失败时丢弃实例，下一笔事务从磁盘重新载入。',
  transaction: '所有落盘都在写闸的同一个文件事务里：store 的 transactionCheck 只认当前异步上下文里持有本实例的事务，依次核对写闸检查、epoch 和调用方在 openUsage 传入的检查；事务退出后，或在别的事务里拿到旧实例，再写都会被拒绝。',
  recovery: '每个实例第一次进事务时先在写闸内预载基表和增量，再显式 flush 合并增量、清掉不匹配基表的旧增量和迁移标记，成功后才算恢复完成；恢复失败或台账损坏时实例被丢弃，后续准入、写入和视图读取全部拒绝，磁盘原样保留。',
  read: '每个实例只发一份受保护的视图：读方法随时可用，写方法只在持有本实例的事务里放行，否则在改内存之前就拒绝，并作废该实例，不能借视图把未提交的用量留在共享实例里。事务外只有恢复完成、写闸开着且 epoch 未变的实例可读。',
  receipt: '直接执行回执按执行设备和 usageId 作为事务 key，issuedAt 取本机单调到达时钟而不是对端时钟，不会因设备时钟偏快误判过期。落盘后立即 committed，之后失权也不重做；内存回执清空后同一 usageId 再到达，由台账持久化的去重表判定为已记录，不重复计量。',
  views: 'reader() 给属主视图、insights 和额度读取一份固定的 store 形状：preload 在当前作用域未恢复时进写闸恢复，读方法每次都落到当前已恢复的实例，作用域一变立即拒绝，写方法一律拒绝。',
  owner: '用量文件在 userData 根下跨账号共用，成员代次按属主、设备和加入时间区分。换号时旧属主未落盘的用量随实例丢弃，不会被新账号的事务补写。',
} as const;

type Check = () => void;
type Store = ProviderShareUsageStore;

export interface ShareUsageWriteView {
  isOpen(): boolean;
  capture(): { readonly owner: string; check(): void; receipt(): void };
  release(): void;
}

export interface ShareUsageWriteOptions {
  view?: ShareUsageWriteView;
  key?: string;
  issuedAt?: number;
}

export interface ShareUsageReceipt<T> {
  readonly value: T;
  reply(): T;
}

export interface ShareUsageTransaction<T> {
  readonly signal: AbortSignal;
  check(): void;
  committed(value: T): void;
  onCancel(cancel: () => void): void;
  borrow<U>(work: (tx: ShareUsageTransaction<U>) => Promise<U>, options?: Pick<ShareUsageWriteOptions, 'view'>): Promise<ShareUsageReceipt<U>>;
}

export interface ShareUsageLedgerWriter {
  transact<T>(file: string, work: (tx: ShareUsageTransaction<T>) => Promise<T>, options?: ShareUsageWriteOptions): Promise<ShareUsageReceipt<T>>;
  state(): { phase: 'open' | 'blocked' | 'closed'; generation: number };
}

export interface ShareUsageLedgerSources {
  writer: ShareUsageLedgerWriter;
  file: string;
  epoch(): string | null;
  open(file: string, transactionCheck: Check): Store;
  clock?(): number;
}

export interface ShareUsageReceiptInput {
  ownerScope: string;
  ownerDeviceId: string;
  executorDeviceId: string;
  receipt: ProviderShareDirectReceipt;
  admit: Check;
  view?: ShareUsageWriteView;
}

const READS = new Set<string>([
  'preload', 'memberTokenSnapshot', 'memberGenerationReady', 'listPendingMemberCleanup', 'getDirectTaskLocation',
  'findDirectTaskLocation', 'pendingDirectCleanupFor', 'listPendingDirectCleanup', 'listActiveDirectReceiptRoutes',
  'query', 'history',
]);

interface Instance {
  readonly key: string;
  readonly store: Store;
  readonly view: Store;
  recovered: boolean;
  dropped: boolean;
}

interface Frame {
  readonly instance: Instance;
  readonly checks: Check[];
}

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider share scope changed');
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider share usage ledger is not recovered in this scope');
}

export function createShareUsageLedger(sources: ShareUsageLedgerSources) {
  const { writer, file } = sources;
  const frames = new AsyncLocalStorage<Frame>();
  const clock = sources.clock ?? (() => performance.now());
  let cache: Instance | null = null;
  let recoveries = 0;

  function keyOf(epoch: string) {
    return JSON.stringify([writer.state().generation, epoch]);
  }

  function drop(instance: Instance) {
    instance.dropped = true;
    if (cache === instance) cache = null;
  }

  function owned(instance: Instance) {
    const frame = frames.getStore();
    if (frame?.instance === instance && !instance.dropped) return frame;
    drop(instance);
    return changed();
  }

  function protect(store: Store, instance: () => Instance): Store {
    const view: Record<string, unknown> = {};
    for (const [name, member] of Object.entries(store)) {
      if (typeof member !== 'function') continue;
      const call = member as (...args: unknown[]) => unknown;
      view[name] = READS.has(name) ? call.bind(store) : (...args: unknown[]) => {
        owned(instance());
        return call.apply(store, args);
      };
    }
    return view as Store;
  }

  function acquire(key: string): Instance {
    if (cache && cache.key === key && !cache.dropped) return cache;
    if (cache) drop(cache);
    const store = sources.open(file, () => {
      for (const check of owned(instance).checks) check();
    });
    const instance: Instance = { key, store, view: protect(store, () => instance), recovered: false, dropped: false };
    cache = instance;
    return instance;
  }

  function readable(): Instance | null {
    const epoch = sources.epoch();
    if (!epoch || writer.state().phase !== 'open' || !cache || cache.dropped || !cache.recovered) return null;
    return cache.key === keyOf(epoch) ? cache : null;
  }

  function wrap<T>(tx: ShareUsageTransaction<T>, frame: Frame, current: Check): ShareUsageTransaction<T> {
    return {
      signal: tx.signal,
      check: current,
      committed: value => tx.committed(value),
      onCancel: cancel => tx.onCancel(cancel),
      borrow: (work, options) => tx.borrow(child => {
        const check = () => { current(); child.check(); };
        const inner: Frame = { instance: frame.instance, checks: [...frame.checks, check] };
        return frames.run(inner, () => work(wrap(child, inner, check)));
      }, options),
    };
  }

  async function recover(instance: Instance, current: Check) {
    await instance.store.preload();
    current();
    await instance.store.flush();
    current();
    instance.recovered = true;
    recoveries++;
  }

  async function transact<T>(work: (store: Store, tx: ShareUsageTransaction<T>) => Promise<T>, options: ShareUsageWriteOptions = {}) {
    const epoch = sources.epoch() ?? changed();
    return writer.transact<T>(file, async tx => {
      const current = () => {
        tx.check();
        if (sources.epoch() !== epoch) changed();
      };
      current();
      const instance = acquire(keyOf(epoch));
      const frame: Frame = { instance, checks: [current] };
      let clean = false;
      try {
        const value = await frames.run(frame, async () => {
          if (!instance.recovered) await recover(instance, current);
          if (instance.dropped) changed();
          const result = await work(instance.view, wrap(tx, frame, current));
          current();
          return result;
        });
        clean = true;
        return value;
      } finally {
        if (!clean) drop(instance);
      }
    }, options);
  }

  async function withWriter(work: (assertWritable: Check) => Promise<void>) {
    await transact<void>(async (_store, tx) => work(tx.check));
  }

  function openUsage(check: Check): Store {
    const frame = frames.getStore();
    if (!frame) return (readable() ?? unavailable()).view;
    if (frame.instance.dropped) changed();
    frame.checks.push(check);
    return frame.instance.view;
  }

  async function recordReceipt(input: ShareUsageReceiptInput): Promise<ShareUsageReceipt<boolean>> {
    const { ownerScope, ownerDeviceId, executorDeviceId, admit } = input;
    const receipt = structuredClone(input.receipt);
    const issuedAt = clock();
    admit();
    return transact<boolean>(async (store, tx) => {
      admit();
      const recorded = await store.recordDirectReceipt(ownerScope, ownerDeviceId, executorDeviceId, receipt);
      tx.check();
      admit();
      if (recorded) await store.flush();
      tx.committed(recorded);
      tx.check();
      admit();
      return recorded;
    }, {
      key: JSON.stringify(['direct-usage', ownerScope, ownerDeviceId, executorDeviceId, receipt.usageId]),
      issuedAt, view: input.view,
    });
  }

  const reader = new Proxy({} as Store, {
    get(_target, name) {
      if (typeof name !== 'string' || name === 'then') return undefined;
      if (name === 'preload') return async () => { if (!readable()) await transact<void>(async () => undefined); };
      if (!READS.has(name)) return () => changed();
      return (...args: unknown[]) => {
        const view = (readable() ?? unavailable()).view as unknown as Record<string, (...input: unknown[]) => unknown>;
        return view[name]!(...args);
      };
    },
  });

  return {
    transact,
    reader: () => reader,
    withWriter,
    openUsage,
    recordReceipt,
    async preload() {
      await transact<void>(async () => undefined);
    },
    read<T>(read: (store: Store) => T): T | null {
      const instance = readable();
      return instance ? read(instance.view) : null;
    },
    invalidate() {
      if (cache) drop(cache);
    },
    state() {
      return { ready: !!readable(), recoveries };
    },
  };
}

export type ShareUsageLedger = ReturnType<typeof createShareUsageLedger>;
