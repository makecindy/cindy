import { AsyncLocalStorage } from 'node:async_hooks';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';

export const PROVIDER_SHARE_WRITER_NOTES = {
  single: '同一物理文件（按 profile 内的真实路径识别，基表和它的 .delta.json 用同一个键）在本进程同一时刻只有一个事务；跨进程独占靠现有 profile 准入，事务开始和每次落盘前都核对它仍有效。队列按需建立，空闲即删除，不留常驻写者和计时器。',
  borrow: '同一租约内借用必须显式调用 tx.borrow：检查叠加外层检查和借用方视图，不重新排队，外层退出后借用随之失效。外层仍开着时对同一文件另开事务会被拒绝（避免自锁）；外层退出后才发起的（含事务内排下的计时器）正常排队。会话租约只作为授权维度进 grant，不当文件锁。',
  check: '事务检查依次核对：本事务未退出、写闸未换代、文档视图仍打开、grant.check()（发起方、租约、hold、代次）、profile 准入。退出、失权、hold、换号、端点或策略换代后旧检查全部失效。',
  view: '每个窗口或文档 openView 一份视图；release 只让本视图捕获的授权失效并中止本视图在途事务，不影响其他视图和写者，也不调用 authority.invalidate。',
  receipt: '事务返回回执。工作抛错但已经 committed 时按已提交处理，不重做；reply() 另验写闸代次、视图和 grant.receipt()（真实属主与实际授权，不看 hold）。带 key 的事务按代次、文件、视图、发起时属主和 key 去重：在途时等同一个事务，已完成就原样返回原回执（送达不了由 reply() 报错，绝不重做）；未提交失败后允许重试；换号后属主不同，落到新槽位。授权必须带 deliveryScope（receiptScoped），否则工厂拒绝构造。',
  handover: '换代顺序：关闸并换代（新写和旧回包同时失效）→ 中止在途事务和登记的计时 → 等旧事务全部退出 → 确认外部旧写者已退出 → 新代取写权 → 开闸。任一步超时、无法确认或抛错都保持关闸，不抢接。回退用 retire 按同一顺序把写权交回，最后不开闸。',
} as const;

type Check = () => void;

export interface ShareWriterAdmission {
  readonly profile: string;
  assertCurrent(): void;
}

export interface ShareWriterGrant {
  readonly owner: string;
  check(): void;
  receipt(): void;
}

export interface ShareWriterAuthority {
  readonly receiptScoped: boolean;
  capture(caller?: () => void): ShareWriterGrant;
}

export interface ShareWriterSources {
  authority: ShareWriterAuthority;
  admission(): ShareWriterAdmission | null;
}

export interface ShareWriteTransaction<T> {
  readonly signal: AbortSignal;
  check(): void;
  committed(value: T): void;
  onCancel(cancel: () => void): void;
  borrow<U>(work: (tx: ShareWriteTransaction<U>) => Promise<U>, options?: Pick<ShareWriteOptions, 'view'>): Promise<ShareWriteReceipt<U>>;
}

export interface ShareWriteReceipt<T> {
  readonly value: T;
  reply(): T;
}

export interface ShareWriteView {
  isOpen(): boolean;
  capture(): ShareWriterGrant;
  release(): void;
}

export interface ShareWriteOptions {
  view?: ShareWriteView;
  key?: string;
}

export interface ShareHandoverStep {
  stopOld?(): void | Promise<void>;
  confirmRetired(): boolean | Promise<boolean>;
  takeOver?(): void | Promise<void>;
  deadline?: Promise<unknown>;
}

interface Active {
  readonly file: string;
  readonly controller: AbortController;
  readonly cancels: Set<() => void>;
  readonly done: Promise<void>;
  readonly receipt: Check;
  check: Check;
  open: boolean;
}

interface Lane { tail: Promise<void>; users: number }

const MAX_RECEIPTS = 128;
const DELTA_SUFFIX = '.delta.json';

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider share scope changed');
}

function outside(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider share writer file outside profile');
}

export function resolveShareWriterFile(file: string, profile: string): string {
  const root = realpathSync.native(profile);
  const rest: string[] = [];
  let dir = path.resolve(file);
  for (;;) {
    try {
      dir = realpathSync.native(dir);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const up = path.dirname(dir);
      if (up === dir) outside();
      rest.unshift(path.basename(dir));
      dir = up;
    }
  }
  const joined = path.join(dir, ...rest);
  const real = joined.endsWith(`.json${DELTA_SUFFIX}`) ? joined.slice(0, -DELTA_SUFFIX.length) : joined;
  if (!real.startsWith(root + path.sep)) outside();
  for (const candidate of [path.resolve(file), joined, real]) {
    try {
      if (lstatSync(candidate).isSymbolicLink()) outside();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return real;
}

export function createShareWriter(sources: ShareWriterSources) {
  if (sources.authority.receiptScoped !== true) throwIpcError('PRECONDITION_FAILED', 'Provider share writer needs a hold-independent delivery scope');
  const scope = new AsyncLocalStorage<ReadonlyMap<string, Active>>();
  const lanes = new Map<string, Lane>();
  const active = new Set<Active>();
  const views = new Map<ShareWriteView, { id: number; controller: AbortController; open: boolean }>();
  const receipts = new Map<string, ShareWriteReceipt<unknown>>();
  const inflight = new Map<string, Promise<ShareWriteReceipt<unknown>>>();
  let generation = 0;
  let viewIds = 0;
  let phase: 'open' | 'blocked' | 'closed' = 'open';
  let steps: Promise<unknown> = Promise.resolve();

  function admit() {
    if (phase !== 'open') changed();
    const admission = sources.admission() ?? changed();
    admission.assertCurrent();
    return admission;
  }

  async function enter(file: string) {
    const lane = lanes.get(file) ?? { tail: Promise.resolve(), users: 0 };
    lanes.set(file, lane);
    lane.users++;
    const previous = lane.tail;
    let leave!: () => void;
    lane.tail = new Promise<void>(resolve => { leave = resolve; });
    await previous;
    return () => {
      leave();
      if (--lane.users === 0 && lanes.get(file) === lane) lanes.delete(file);
    };
  }

  function openView(): ShareWriteView {
    if (phase === 'closed') changed();
    const state = { id: ++viewIds, controller: new AbortController(), open: true };
    const caller = () => { if (!state.open) changed(); };
    const view: ShareWriteView = {
      isOpen: () => state.open,
      capture: () => sources.authority.capture(caller),
      release() {
        if (!state.open) return;
        state.open = false;
        views.delete(view);
        state.controller.abort();
      },
    };
    views.set(view, state);
    return view;
  }

  function stop(tx: Active) {
    tx.controller.abort();
    for (const cancel of [...tx.cancels]) {
      tx.cancels.delete(cancel);
      try { cancel(); } catch { tx.cancels.clear(); }
    }
  }

  function reentered(real: string) {
    if (scope.getStore()?.get(real)?.open) throwIpcError('PRECONDITION_FAILED', 'Provider share writer is already open here; borrow the open transaction');
  }

  async function transact<T>(file: string, work: (tx: ShareWriteTransaction<T>) => Promise<T>, options: ShareWriteOptions = {}): Promise<ShareWriteReceipt<T>> {
    const admission = admit();
    const real = resolveShareWriterFile(file, admission.profile);
    reentered(real);
    const viewState = options.view ? views.get(options.view) : undefined;
    if (options.view && !viewState) changed();
    const grant = options.view ? options.view.capture() : sources.authority.capture();
    const memo = options.key === undefined ? undefined
      : JSON.stringify([generation, real, viewState?.id ?? 0, grant.owner, options.key]);
    if (memo === undefined) return run(real, admission, grant, work, options, viewState);
    const pending = inflight.get(memo);
    if (pending) return pending as Promise<ShareWriteReceipt<T>>;
    const known = receipts.get(memo) as ShareWriteReceipt<T> | undefined;
    if (known) return known;
    const started = run(real, admission, grant, work, options, viewState).then(receipt => {
      receipts.set(memo, receipt);
      if (receipts.size > MAX_RECEIPTS) receipts.delete(receipts.keys().next().value!);
      return receipt;
    }).finally(() => { if (inflight.get(memo) === started) inflight.delete(memo); });
    inflight.set(memo, started);
    return started;
  }

  async function run<T>(real: string, admission: ShareWriterAdmission, grant: ShareWriterGrant, work: (tx: ShareWriteTransaction<T>) => Promise<T>,
    options: ShareWriteOptions, viewState: { controller: AbortController } | undefined): Promise<ShareWriteReceipt<T>> {
    const pinned = generation;
    const release = await enter(real);
    let finish!: () => void;
    const tx: Active = {
      file: real, controller: new AbortController(), cancels: new Set(),
      done: new Promise<void>(resolve => { finish = resolve; }),
      open: true,
      receipt() {
        if (generation !== pinned || phase === 'closed') changed();
        if (options.view && !options.view.isOpen()) changed();
        grant.receipt();
      },
      check() {
        if (!tx.open || generation !== pinned || phase !== 'open') changed();
        grant.check();
        admission.assertCurrent();
        if (sources.admission() !== admission) changed();
      },
    };
    const viewSignal = viewState?.controller.signal;
    const stopView = () => stop(tx);
    viewSignal?.addEventListener('abort', stopView, { once: true });
    active.add(tx);
    try {
      if (viewSignal?.aborted) changed();
      tx.check();
      const map = new Map(scope.getStore() ?? []);
      map.set(real, tx);
      return await scope.run(map, () => settle(tx, work));
    } finally {
      tx.open = false;
      viewSignal?.removeEventListener('abort', stopView);
      active.delete(tx);
      tx.cancels.clear();
      release();
      finish();
    }
  }

  async function settle<T>(tx: Active, work: (tx: ShareWriteTransaction<T>) => Promise<T>): Promise<ShareWriteReceipt<T>> {
    let committed: { value: T } | undefined;
    try {
      const value = await work(handle(tx, value => { committed = { value }; }));
      tx.check();
      committed = { value };
    } catch (error) {
      if (!committed) throw error;
    }
    const value = committed.value;
    return { value, reply() { tx.receipt(); return value; } };
  }

  function handle<T>(tx: Active, commit: (value: T) => void): ShareWriteTransaction<T> {
    return {
      signal: tx.controller.signal,
      check: () => tx.check(),
      committed: commit,
      onCancel(cancel) {
        if (tx.controller.signal.aborted) { cancel(); return; }
        tx.cancels.add(cancel);
      },
      borrow: (work, options) => borrow(tx, work, options?.view),
    };
  }

  async function borrow<U>(outer: Active, work: (tx: ShareWriteTransaction<U>) => Promise<U>, view?: ShareWriteView): Promise<ShareWriteReceipt<U>> {
    if (!outer.open) changed();
    if (view && !views.has(view)) changed();
    const grant = view?.capture();
    let open = true;
    const child: Active = {
      file: outer.file, controller: outer.controller, cancels: outer.cancels, done: outer.done, open: true,
      receipt() {
        if (view && !view.isOpen()) changed();
        grant?.receipt();
        outer.receipt();
      },
      check() {
        if (!open) changed();
        grant?.check();
        outer.check();
      },
    };
    try {
      child.check();
      return await settle(child, work);
    } finally {
      open = false;
    }
  }

  function withWriter(file: string, view?: ShareWriteView) {
    return async (work: (assertWritable: Check) => Promise<void>) => {
      await transact<void>(file, async tx => work(() => tx.check()), { view });
    };
  }

  async function quiesce(step: ShareHandoverStep) {
    generation++;
    receipts.clear();
    for (const tx of [...active]) stop(tx);
    await step.stopOld?.();
    const exited = Promise.all([...active].map(tx => tx.done)).then(() => true);
    const timedOut = step.deadline ? step.deadline.then(() => false, () => false) : new Promise<boolean>(() => undefined);
    if (!await Promise.race([exited, timedOut])) return false;
    if (active.size) return false;
    return await step.confirmRetired() === true;
  }

  function sequence(step: ShareHandoverStep, reopen: boolean): Promise<'handed' | 'refused'> {
    if ([...scope.getStore()?.values() ?? []].some(tx => tx.open)) return Promise.reject(new Error('Provider share writer cannot hand over from inside a transaction'));
    const next = steps.then(async () => {
      if (phase === 'closed') return 'refused' as const;
      phase = 'blocked';
      try {
        if (!await quiesce(step)) return 'refused' as const;
        await step.takeOver?.();
      } catch {
        return 'refused' as const;
      }
      if (reopen && phase === 'blocked') phase = 'open';
      return 'handed' as const;
    });
    steps = next.catch(() => undefined);
    return next;
  }

  return {
    openView,
    transact,
    withWriter,
    effects: (file: string, view?: ShareWriteView) => ({ withWriter: withWriter(file, view) }),
    handover: (step: ShareHandoverStep) => sequence(step, true),
    retire: (step: ShareHandoverStep) => sequence(step, false),
    async close(deadline?: Promise<unknown>) {
      const result = await sequence({ confirmRetired: () => true, deadline }, false);
      phase = 'closed';
      for (const view of [...views.keys()]) view.release();
      return result;
    },
    state: () => ({ phase, generation, writers: active.size, lanes: lanes.size }),
  };
}

export type ShareWriter = ReturnType<typeof createShareWriter>;
