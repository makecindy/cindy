type Handler = (event: never) => unknown;
type Subscribe = (handler: Handler) => () => void;
interface InboundSource { onMessage?: Subscribe; onCardAction?: Subscribe }
interface SessionDrain { disposeAllSessions(): Promise<void>; turnRunner?: { hasActiveWork(): boolean } }

export interface ImInboundDrain {
  adoptIm<T extends object>(im: T): T;
  adoptOrchestrator<T extends SessionDrain>(orchestrator: T): T;
  close(): void;
  pending(): number;
}

const thenable = (value: unknown): value is PromiseLike<unknown> =>
  !!value && typeof (value as PromiseLike<unknown>).then === 'function';

export function createImInboundDrain(assertLive: () => void): ImInboundDrain {
  const inflight = new Set<Promise<unknown>>();
  let closed = false;
  const live = () => {
    if (closed) throw new Error('IM_RETIRED');
    assertLive();
  };
  const isLive = () => {
    try { live(); return true; } catch { return false; }
  };
  const track = (result: unknown) => {
    if (!thenable(result)) return;
    const task = Promise.resolve(result);
    inflight.add(task);
    const done = () => { inflight.delete(task); };
    void task.then(done, done);
  };
  const guard = (handler: Handler, scoped: boolean): Handler => event => {
    if (!isLive()) return undefined;
    const source = event as { assertCurrent?(): void } | null;
    const input = scoped && source && typeof source === 'object'
      ? { ...source, assertCurrent() { live(); source.assertCurrent?.(); } }
      : event;
    const result = handler(input as never);
    track(result);
    return result;
  };
  const wrap = (im: InboundSource, key: keyof InboundSource, scoped: boolean) => {
    const subscribe = im[key];
    if (typeof subscribe !== 'function') return;
    im[key] = handler => subscribe.call(im, guard(handler, scoped));
  };
  return {
    adoptIm(im) {
      wrap(im as InboundSource, 'onMessage', true);
      wrap(im as InboundSource, 'onCardAction', false);
      return im;
    },
    adoptOrchestrator(orchestrator) {
      const dispose = orchestrator.disposeAllSessions.bind(orchestrator);
      orchestrator.disposeAllSessions = async () => {
        closed = true;
        await dispose();
        while (inflight.size > 0) {
          await Promise.allSettled([...inflight]);
          await dispose();
        }
      };
      const runner = orchestrator.turnRunner;
      if (runner) {
        const hasActiveWork = runner.hasActiveWork.bind(runner);
        runner.hasActiveWork = () => inflight.size > 0 || hasActiveWork();
      }
      return orchestrator;
    },
    close() { closed = true; },
    pending: () => inflight.size,
  };
}

export function adoptInbound<T extends Record<string, unknown>>(drain: ImInboundDrain, factories: T): T {
  const adopted: Record<string, unknown> = { ...factories };
  for (const [name, factory] of Object.entries(factories)) {
    if (typeof factory !== 'function' || !/^createBot\w*IM$/.test(name)) continue;
    adopted[name] = (...args: unknown[]) => drain.adoptIm((factory as (...input: unknown[]) => object)(...args));
  }
  return adopted as T;
}
