import { AsyncLocalStorage } from 'node:async_hooks';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';

export const PROVIDER_SHARE_WRITER_NOTES = {
  single: '同一物理文件（按 profile 内的真实路径识别，基表和它的 .delta.json 用同一个键）在本进程同一时刻只有一个事务；跨进程独占靠现有 profile 准入，事务开始和每次落盘前都核对它仍有效。队列按需建立，空闲即删除，不留常驻写者和计时器。路径逐级核对：中间段若是悬空链接按越界拒绝，基表和增量的叶子不得是链接；每次 check 重新解析路径，结果必须仍等于开始时的真实路径，并重做逐级链接核对：途中把目录换成指向 profile 外的链接会被拒绝；换成 profile 内的普通目录时写入仍落在 profile 内，不算越权。不比对目录或文件的 inode，目录内文件被替换不在本检查范围，跨进程独占靠 profile 准入。',
  borrow: '同一租约内借用必须显式调用 tx.borrow：检查叠加外层检查和借用方视图，不重新排队，外层退出后借用随之失效。借用工作有自己的 signal 和取消集合：外层中止会传给它，借用方视图关闭只取消这段借用，不误杀外层和其他视图。外层仍开着时对同一文件另开事务会被拒绝（避免自锁）；外层退出后才发起的（含事务内排下的计时器）正常排队。会话租约只作为授权维度进 grant，不当文件锁。',
  check: '事务检查依次核对：本事务未退出、写闸未换代、文档视图仍打开、grant.check()（发起方、租约、hold、代次）、profile 准入。退出、失权、hold、换号、端点或策略换代后旧检查全部失效。',
  view: '每个窗口或文档 openView 一份视图；release 只让本视图捕获的授权失效并中止本视图在途事务，不影响其他视图和写者，也不调用 authority.invalidate。',
  receipt: '事务返回回执。工作抛错但已经 committed 时按已提交处理，不重做；reply() 另验写闸代次、视图和 grant.receipt()（真实属主与实际授权，不看 hold）。带 key 的事务按代次、文件、视图、发起时属主和 key 去重：在途时等同一个事务，已完成就原样返回原回执（送达不了由 reply() 报错，绝不重做）；未提交失败后允许重试；换号后属主不同，落到新槽位。key 必须带 issuedAt：回执缓存按条数淘汰或换代清空时记下被丢弃的最大 issuedAt，不晚于它且不在缓存里的请求按「回执已过期」拒绝，不重放。授权必须带 deliveryScope（receiptScoped），否则工厂拒绝构造。',
  handover: '换代顺序：发起交接时立即关闸并换代（新写和旧回包同时失效），轮到本轮时 → 中止在途事务和登记的计时 → 等旧事务全部退出 → 确认外部旧写者已退出 → 新代取写权 → 开闸。deadline 覆盖排队、等上一轮遗留回调、停止、排空、确认和接管全程，每一步启动前先查本轮是否已超时；任一步超时、无法确认或抛错都保持关闸，不抢接。每轮给 stopOld、confirmRetired、takeOver 传入本轮凭据（signal、assertCurrent），超时、被拒或写闸关闭时立即作废；成功的凭据在下一轮开始或 close 时作废。超时后仍在运行的回调会登记，下一轮先在自己的 deadline 内等它们全部结束再调用 stopOld，等不到就拒绝并保持关闸，任何时候不会有两轮回调重叠。较早的一轮完成时若已有更新的交接请求，不再开闸。close 带 deadline 时到期即在同一同步步骤里关闭写闸、作废所有轮次的凭据并中止在途事务，不等排队返回；事务内调用 close 被拒绝时不挂这个到期处理。handover、retire 到期只作废本轮凭据：更早的一轮仍按它自己的 deadline 运行，但因已有更新请求不会再开闸。回退用 retire 按同一顺序把写权交回，最后不开闸。',
  takeOver: 'takeOver 装上写权前必须调用 round.assertCurrent()，凭据作废后不得安装；异步取得的资源在作废后由回调自己释放（可监听 round.signal）。stopOld 也只能在 assertCurrent() 通过时停止旧写者。',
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
  issuedAt?: number;
}

export interface ShareHandoverRound {
  readonly signal: AbortSignal;
  assertCurrent(): void;
}

export interface ShareHandoverStep {
  stopOld?(round: ShareHandoverRound): void | Promise<void>;
  confirmRetired(round: ShareHandoverRound): boolean | Promise<boolean>;
  takeOver?(round: ShareHandoverRound): void | Promise<void>;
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
const EXPIRED = Symbol('expired');
const DELTA_SUFFIX = '.delta.json';

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider share scope changed');
}

function expired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider share receipt expired; the original request cannot be replayed safely');
}

function outside(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider share writer file outside profile');
}

function present(target: string) {
  try {
    return lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return null;
  }
}

export function resolveShareWriterFile(file: string, profile: string): string {
  const root = realpathSync.native(profile);
  const rest: string[] = [];
  let dir = path.resolve(file);
  for (;;) {
    if (present(dir)) {
      try {
        dir = realpathSync.native(dir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') outside();
        throw error;
      }
      break;
    }
    const up = path.dirname(dir);
    if (up === dir) outside();
    rest.unshift(path.basename(dir));
    dir = up;
  }
  const joined = path.join(dir, ...rest);
  const real = joined.endsWith(`.json${DELTA_SUFFIX}`) ? joined.slice(0, -DELTA_SUFFIX.length) : joined;
  if (!real.startsWith(root + path.sep)) outside();
  for (const candidate of [path.resolve(file), joined, real, `${real}${DELTA_SUFFIX}`]) {
    if (present(candidate)?.isSymbolicLink()) outside();
  }
  return real;
}

function pinFile(file: string, real: string, profile: string): Check {
  return () => {
    if (resolveShareWriterFile(file, profile) !== real) outside();
  };
}

export function createShareWriter(sources: ShareWriterSources) {
  if (sources.authority.receiptScoped !== true) throwIpcError('PRECONDITION_FAILED', 'Provider share writer needs a hold-independent delivery scope');
  const scope = new AsyncLocalStorage<ReadonlyMap<string, Active>>();
  const lanes = new Map<string, Lane>();
  const active = new Set<Active>();
  const views = new Map<ShareWriteView, { id: number; controller: AbortController; open: boolean }>();
  const receipts = new Map<string, { receipt: ShareWriteReceipt<unknown>; issuedAt: number; generation: number }>();
  const inflight = new Map<string, Promise<ShareWriteReceipt<unknown>>>();
  let generation = 0;
  let viewIds = 0;
  let evictedThrough = Number.NEGATIVE_INFINITY;
  let phase: 'open' | 'blocked' | 'closed' = 'open';
  let steps: Promise<unknown> = Promise.resolve();
  let tickets = 0;
  const rounds = new Set<AbortController>();
  const lingering = new Set<Promise<void>>();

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
    if (options.key !== undefined && !Number.isFinite(options.issuedAt)) throw new TypeError('Provider share writer key needs issuedAt');
    const admission = admit();
    const real = resolveShareWriterFile(file, admission.profile);
    reentered(real);
    const viewState = options.view ? views.get(options.view) : undefined;
    if (options.view && !viewState) changed();
    const grant = options.view ? options.view.capture() : sources.authority.capture();
    const pinned = pinFile(file, real, admission.profile);
    if (options.key === undefined) return run(real, admission, grant, pinned, work, options, viewState);
    const issuedAt = options.issuedAt!;
    const born = generation;
    const memo = JSON.stringify([born, real, viewState?.id ?? 0, grant.owner, options.key]);
    const pending = inflight.get(memo);
    if (pending) return pending as Promise<ShareWriteReceipt<T>>;
    const known = receipts.get(memo);
    if (known) return known.receipt as ShareWriteReceipt<T>;
    if (issuedAt <= evictedThrough) expired();
    const started = run(real, admission, grant, pinned, work, options, viewState).then(receipt => {
      if (born !== generation) evictedThrough = Math.max(evictedThrough, issuedAt);
      else remember(memo, { receipt, issuedAt, generation: born });
      return receipt;
    }).finally(() => { if (inflight.get(memo) === started) inflight.delete(memo); });
    inflight.set(memo, started);
    return started;
  }

  function remember(memo: string, entry: { receipt: ShareWriteReceipt<unknown>; issuedAt: number; generation: number }) {
    receipts.set(memo, entry);
    while (receipts.size > MAX_RECEIPTS) {
      const [oldest, dropped] = receipts.entries().next().value!;
      receipts.delete(oldest);
      evictedThrough = Math.max(evictedThrough, dropped.issuedAt);
    }
  }

  function forgetAll() {
    for (const entry of receipts.values()) evictedThrough = Math.max(evictedThrough, entry.issuedAt);
    receipts.clear();
  }

  async function run<T>(real: string, admission: ShareWriterAdmission, grant: ShareWriterGrant, pinned: Check, work: (tx: ShareWriteTransaction<T>) => Promise<T>,
    options: ShareWriteOptions, viewState: { controller: AbortController } | undefined): Promise<ShareWriteReceipt<T>> {
    const born = generation;
    const release = await enter(real);
    let finish!: () => void;
    const tx: Active = {
      file: real, controller: new AbortController(), cancels: new Set(),
      done: new Promise<void>(resolve => { finish = resolve; }),
      open: true,
      receipt() {
        if (generation !== born || phase === 'closed') changed();
        if (options.view && !options.view.isOpen()) changed();
        grant.receipt();
      },
      check() {
        if (!tx.open || generation !== born || phase !== 'open') changed();
        grant.check();
        admission.assertCurrent();
        if (sources.admission() !== admission) changed();
        pinned();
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
    const viewSignal = view ? views.get(view)?.controller.signal ?? changed() : undefined;
    const grant = view?.capture();
    let open = true;
    const child: Active = {
      file: outer.file, controller: new AbortController(), cancels: new Set(), done: outer.done, open: true,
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
    const cancel = () => stop(child);
    const sources = [outer.controller.signal, ...(viewSignal ? [viewSignal] : [])];
    for (const signal of sources) signal.addEventListener('abort', cancel, { once: true });
    try {
      if (sources.some(signal => signal.aborted)) changed();
      child.check();
      return await settle(child, work);
    } finally {
      open = false;
      for (const signal of sources) signal.removeEventListener('abort', cancel);
      child.cancels.clear();
    }
  }

  function withWriter(file: string, view?: ShareWriteView) {
    return async (work: (assertWritable: Check) => Promise<void>) => {
      await transact<void>(file, async tx => work(() => tx.check()), { view });
    };
  }

  function shut() {
    phase = 'closed';
    for (const round of rounds) round.abort();
    rounds.clear();
    for (const tx of [...active]) stop(tx);
  }

  function sequence(step: ShareHandoverStep, mode: 'handover' | 'retire' | 'close'): Promise<'handed' | 'refused'> {
    if ([...scope.getStore()?.values() ?? []].some(tx => tx.open)) return Promise.reject(new Error('Provider share writer cannot hand over from inside a transaction'));
    const ticket = ++tickets;
    const controller = new AbortController();
    const round: ShareHandoverRound = { signal: controller.signal, assertCurrent() { if (controller.signal.aborted) changed(); } };
    let late = false;
    let finished = false;
    const deadline = step.deadline?.then(() => EXPIRED, () => EXPIRED);
    void deadline?.then(() => {
      if (finished) return;
      late = true;
      controller.abort();
      if (mode === 'close') shut();
    });
    const expire = (): never => { throw new Error('Provider share handover deadline passed'); };
    const wait = async <V>(pending: Promise<V>): Promise<V> => {
      if (late) expire();
      const result = deadline ? await Promise.race([pending, deadline]) : await pending;
      if (result === EXPIRED) expire();
      return result as V;
    };
    const call = <V>(task: (round: ShareHandoverRound) => V | Promise<V>): Promise<V> => {
      if (late || controller.signal.aborted) expire();
      let running: Promise<V>;
      try { running = Promise.resolve(task(round)); } catch (error) { running = Promise.reject(error); }
      const settled = running.then(() => undefined, () => undefined);
      lingering.add(settled);
      void settled.then(() => lingering.delete(settled));
      return wait(running);
    };
    const quiet = async () => { while (lingering.size) await Promise.all([...lingering]); };
    if (phase !== 'closed') {
      phase = 'blocked';
      generation++;
      forgetAll();
      for (const tx of [...active]) stop(tx);
    }
    const prior = steps;
    const next = (async () => {
      try {
        await wait(prior);
        if (phase === 'closed' || controller.signal.aborted) return 'refused' as const;
        phase = 'blocked';
        for (const old of rounds) old.abort();
        rounds.clear();
        rounds.add(controller);
        for (const tx of [...active]) stop(tx);
        await wait(quiet());
        await call(r => step.stopOld?.(r));
        await wait(Promise.all([...active].map(tx => tx.done)));
        if (active.size) return 'refused' as const;
        if (await call(r => step.confirmRetired(r)) !== true) return 'refused' as const;
        await call(r => step.takeOver?.(r));
        if (controller.signal.aborted) return 'refused' as const;
        finished = true;
      } catch {
        return 'refused' as const;
      }
      if (mode === 'handover' && phase === 'blocked' && ticket === tickets) phase = 'open';
      return 'handed' as const;
    })().then(result => {
      finished = true;
      if (result === 'refused') { controller.abort(); rounds.delete(controller); }
      return result;
    });
    steps = Promise.all([prior, next]);
    return next;
  }

  return {
    openView,
    transact,
    withWriter,
    effects: (file: string, view?: ShareWriteView) => ({ withWriter: withWriter(file, view) }),
    handover: (step: ShareHandoverStep) => sequence(step, 'handover'),
    retire: (step: ShareHandoverStep) => sequence(step, 'retire'),
    async close(deadline?: Promise<unknown>) {
      const result = await sequence({ confirmRetired: () => true, deadline }, 'close');
      shut();
      for (const view of [...views.keys()]) view.release();
      return result;
    },
    state: () => ({ phase, generation, writers: active.size, lanes: lanes.size }),
  };
}

export type ShareWriter = ReturnType<typeof createShareWriter>;
