import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  ProviderShareDirectReceipt, ProviderShareUsageStore,
} from '../../../../desktop/src/main/device-link/providerShareUsageStore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';

export const PROVIDER_SHARE_USAGE_LEDGER_NOTES = {
  single: '同一写闸代次和同一作用域（epoch）内只有一个用量 store 实例；成员结清、直接执行日志和视图读取拿到的都是它，不再各开一份缓存写者。写闸换代、epoch 变化（换号、端点、策略、hold 代次）或事务失败时丢弃实例，下一笔事务从磁盘重新载入。',
  transaction: '所有落盘都在写闸的同一个文件事务里：store 的 transactionCheck 只认当前异步上下文里持有本实例的事务，依次核对写闸检查、epoch 和调用方在 openUsage 传入的检查；事务退出后，或在别的事务里拿到旧实例，再写都会被拒绝。',
  recovery: '每个实例第一次进事务时先在写闸内预载基表和增量，再显式 flush 合并增量、清掉不匹配基表的旧增量和迁移标记，成功后才算恢复完成；恢复失败或台账损坏时实例被丢弃，后续准入、写入和视图读取全部拒绝，磁盘原样保留。',
  read: '每个实例只发一份受保护的视图。写方法只在持有本实例且仍开着的事务帧里放行，放行前先跑本帧（含借用链和 openUsage 登记）的全部检查，失败时不改内存、不计写入。事务（含借用）退出即关帧，之后残留回调的写入、无帧上下文的写入都在改内存之前拒绝，实例保持可用。store 内部已在途的落盘遇到已关的帧时拒绝并作废实例，因为内存可能已改。事务外只有恢复完成、写闸开着且 epoch 未变的实例可读。',
  stale: '调用方留着的旧视图（如成员结清的 usage）在实例作废后：之后还没开过新实例时照读本实例内存，因为磁盘没有被别的实例改过；已开过新实例时改读当前已恢复的实例，没有可读实例时 memberGenerationReady 返回未就绪，其余读方法拒绝。这样别的实例落盘的待清理不会被旧内存漏看，一次日志失败也不会让全体成员长期不可用。',
  failure: '事务失败时只在可能留下未落盘内存时作废实例：恢复未完成、本事务调用过写方法（对端回执在改内存前就判为非法的除外）或失权、换代、作用域变化。借用失败且借用期间写过内存时立即作废，外层接住异常再落盘会被拒绝，不会把被拒的借用写入带进去。写入前的准入失败、对端非法回执不作废，视图和事务外读取照常；拿不准时按作废处理。',
  receipt: '直接执行回执的 admit 登记进本帧检查，落盘替换前的最后一次核对也会拦住准入撤销。按执行设备和 usageId 作为事务 key，issuedAt 取本机单调到达时钟而不是对端时钟，不会因设备时钟偏快误判过期。落盘后立即 committed，之后失权也不重做；内存回执清空后同一 usageId 再到达，由台账持久化的去重表判定为已记录，不重复计量。',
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
  readonly writes: readonly { count: number }[];
  open: boolean;
}

const UNCHANGED: Readonly<Record<string, RegExp>> = { recordDirectReceipt: /^REMOTE_AGENT_INVALID$/ };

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
  let latest: Instance | null = null;
  let recoveries = 0;

  function keyOf(epoch: string) {
    return JSON.stringify([writer.state().generation, epoch]);
  }

  function drop(instance: Instance) {
    instance.dropped = true;
    if (cache === instance) cache = null;
  }

  function owned(instance: Instance, inFlight: boolean) {
    const frame = frames.getStore();
    if (frame?.instance === instance && frame.open && !instance.dropped) return frame;
    if (inFlight) drop(instance);
    return changed();
  }

  function protect(store: Store, instance: () => Instance): Store {
    const view: Record<string, unknown> = {};
    for (const [name, member] of Object.entries(store)) {
      if (typeof member !== 'function') continue;
      const call = member as (...args: unknown[]) => unknown;
      const unchanged = UNCHANGED[name];
      view[name] = READS.has(name) ? (...args: unknown[]) => {
        const self = instance();
        const source = self.dropped && latest !== self ? readable() : self;
        if (!source) return name === 'memberGenerationReady' ? false : unavailable();
        return (source.store as unknown as Record<string, (...input: unknown[]) => unknown>)[name]!(...args);
      } : (...args: unknown[]) => {
        const { writes, checks } = owned(instance(), false);
        for (const check of checks) check();
        for (const counter of writes) counter.count++;
        const settle = (error: unknown) => {
          if (unchanged && error instanceof Error && unchanged.test(error.message)) for (const counter of writes) counter.count--;
          throw error;
        };
        let result: unknown;
        try { result = call.apply(store, args); } catch (error) { settle(error); }
        return result instanceof Promise ? result.catch(settle) : result;
      };
    }
    return view as Store;
  }

  function acquire(key: string): Instance {
    if (cache && cache.key === key && !cache.dropped) return cache;
    if (cache) drop(cache);
    const store = sources.open(file, () => {
      for (const check of owned(instance, true).checks) check();
    });
    const instance: Instance = { key, store, view: protect(store, () => instance), recovered: false, dropped: false };
    cache = instance;
    latest = instance;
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
      borrow: <U>(work: (tx: ShareUsageTransaction<U>) => Promise<U>, options?: Pick<ShareUsageWriteOptions, 'view'>) => {
        const own = { count: 0 };
        return tx.borrow<U>(child => {
          const check = () => { current(); child.check(); };
          const inner: Frame = { instance: frame.instance, checks: [...frame.checks, check], writes: [...frame.writes, own], open: true };
          return frames.run(inner, async () => {
            try { return await work(wrap(child, inner, check)); }
            finally { inner.open = false; }
          });
        }, options).catch((error: unknown) => {
          if (own.count > 0) drop(frame.instance);
          throw error;
        });
      },
    };
  }

  function intact(current: Check) {
    try {
      current();
      return true;
    } catch {
      return false;
    }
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
      const writes = { count: 0 };
      const frame: Frame = { instance, checks: [current], writes: [writes], open: true };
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
        frame.open = false;
        if (!clean && (!instance.recovered || writes.count > 0 || !intact(current))) drop(instance);
      }
    }, options);
  }

  async function withWriter(work: (assertWritable: Check) => Promise<void>) {
    await transact<void>(async (_store, tx) => work(tx.check));
  }

  function openUsage(check: Check): Store {
    const frame = frames.getStore();
    if (!frame) return (readable() ?? unavailable()).view;
    if (!frame.open || frame.instance.dropped) changed();
    frame.checks.push(check);
    return frame.instance.view;
  }

  async function recordReceipt(input: ShareUsageReceiptInput): Promise<ShareUsageReceipt<boolean>> {
    const { ownerScope, ownerDeviceId, executorDeviceId, admit } = input;
    const receipt = structuredClone(input.receipt);
    const issuedAt = clock();
    admit();
    return transact<boolean>(async (_store, tx) => {
      const store = openUsage(admit);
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
