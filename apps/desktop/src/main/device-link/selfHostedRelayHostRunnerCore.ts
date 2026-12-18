export const RELAY_HOST_LOCK_FILE = 'host-runner.lock.db';

export interface RelayHostLock {
  tryAcquire(): boolean;
  release(): void;
  isHeld(): boolean;
}

export interface RelayHostClosable {
  close(options?: { retire?: boolean }): Promise<void>;
}

export interface RelayHostServer extends RelayHostClosable {
  readonly port: number;
}

export type RelayHostAdopt = <C extends RelayHostClosable>(resource: C) => C;

export type RelayHostLaunch<T extends RelayHostServer> = (check: () => void, signal: AbortSignal, adopt: RelayHostAdopt) => Promise<T>;

export type RelayHostStartResult<T extends RelayHostServer> =
  | { status: 'running'; generation: number; server: T; reused: boolean }
  | { status: 'busy' }
  | { status: 'held' }
  | { status: 'stop-unconfirmed' }
  | { status: 'superseded' }
  | { status: 'failed'; error: unknown };

export type RelayHostStopResult = 'stopped' | 'idle' | 'unconfirmed';

export type RelayHostDrainResult = 'released' | 'unconfirmed';

export interface RelayHostHandOverSteps {
  prepare?(): void;
  seal?(): void;
}

export type RelayHostHandOverResult =
  | { status: 'released' }
  | { status: 'unconfirmed' }
  | { status: 'busy' }
  | { status: 'refused'; error: unknown };

export type RelayHostRunnerState =
  | { status: 'idle'; held: boolean }
  | { status: 'starting'; generation: number }
  | { status: 'running'; generation: number; key: string; port: number }
  | { status: 'stop-unconfirmed' };

export class RelayHostSuperseded extends Error {
  constructor() {
    super('Relay host start was superseded');
    this.name = 'RelayHostSuperseded';
  }
}

export interface RelayHostRunnerOptions {
  lock(): RelayHostLock;
  onCloseFailed?(error: unknown): void;
}

export function createRelayHostRunner<T extends RelayHostServer>(options: RelayHostRunnerOptions) {
  let generation = 0;
  let tail: Promise<unknown> = Promise.resolve();
  let lock: RelayHostLock | null = null;
  type Running = { generation: number; key: string; server: T };
  let current: Running | null = null;
  let retiring: Running | null = null;
  let starting: { generation: number; abort: AbortController } | null = null;
  let unconfirmed = false;
  let held = false;
  let queuedStarts = 0;
  let closing: Promise<RelayHostStopResult> | null = null;

  function serial<R>(operation: () => Promise<R>): Promise<R> {
    const run = tail.then(operation, operation);
    tail = run.catch(() => undefined);
    return run;
  }

  function releaseLock() {
    if (unconfirmed) return;
    const heldLock = lock;
    lock = null;
    heldLock?.release();
  }

  async function closeAll(resources: readonly RelayHostClosable[], retire: boolean): Promise<boolean> {
    let confirmed = true;
    for (const resource of [...new Set(resources)].reverse()) {
      try {
        await resource.close({ retire });
      } catch (error) {
        confirmed = false;
        options.onCloseFailed?.(error);
      }
    }
    if (!confirmed) unconfirmed = true;
    return confirmed;
  }

  async function stopServer(running: { server: T } | null, retire: boolean): Promise<RelayHostStopResult> {
    if (unconfirmed) return 'unconfirmed';
    if (!running) {
      if (lock && !current) releaseLock();
      return 'idle';
    }
    if (!await closeAll([running.server], retire)) return 'unconfirmed';
    if (!current) releaseLock();
    return 'stopped';
  }

  function start(key: string, launch: RelayHostLaunch<T>, claimHandover?: (check: () => void) => void): Promise<RelayHostStartResult<T>> {
    const mine = ++generation;
    starting?.abort.abort();
    queuedStarts++;
    return serial(async (): Promise<RelayHostStartResult<T>> => {
      queuedStarts--;
      if (mine !== generation) return { status: 'superseded' };
      if (unconfirmed) return { status: 'stop-unconfirmed' };
      if (held && !claimHandover) return { status: 'held' };
      if (claimHandover && current) return { status: 'busy' };
      if (current && current.key === key && lock?.isHeld()) {
        current.generation = mine;
        return { status: 'running', generation: mine, server: current.server, reused: true };
      }
      const previous = take();
      if ((await stopServer(previous, false)) === 'unconfirmed') return { status: 'stop-unconfirmed' };
      const candidate = options.lock();
      let acquired = false;
      try {
        acquired = candidate.tryAcquire();
      } catch (error) {
        return { status: 'failed', error };
      }
      if (!acquired) return { status: 'busy' };
      lock = candidate;
      const abort = new AbortController();
      starting = { generation: mine, abort };
      const opened: RelayHostClosable[] = [];
      const adopt: RelayHostAdopt = resource => {
        opened.push(resource);
        return resource;
      };
      const check = () => {
        if (mine !== generation || (held && !claimHandover) || abort.signal.aborted || lock !== candidate || !candidate.isHeld()) {
          throw new RelayHostSuperseded();
        }
      };
      let server: T;
      try {
        if (claimHandover) {
          check();
          claimHandover(check);
        }
        server = await launch(check, abort.signal, adopt);
      } catch (error) {
        if (starting?.generation === mine) starting = null;
        if (!await closeAll(opened, false)) return { status: 'stop-unconfirmed' };
        releaseLock();
        const superseded = mine !== generation || (held && !claimHandover) || error instanceof RelayHostSuperseded;
        return superseded ? { status: 'superseded' } : { status: 'failed', error };
      }
      if (starting?.generation === mine) starting = null;
      try {
        check();
      } catch {
        if (!await closeAll([server], false)) return { status: 'stop-unconfirmed' };
        releaseLock();
        return { status: 'superseded' };
      }
      if (claimHandover) held = false;
      current = { generation: mine, key, server };
      return { status: 'running', generation: mine, server, reused: false };
    });
  }

  function take() {
    const running = current;
    current = null;
    if (retiring === running) retiring = null;
    return running;
  }

  function live() {
    return current && current !== retiring ? current : null;
  }

  function stop(stopOptions: { retire?: boolean } = {}): Promise<RelayHostStopResult> {
    ++generation;
    starting?.abort.abort();
    if (unconfirmed && !current) return Promise.resolve('unconfirmed');
    if (!starting && queuedStarts === 0 && closing) return Promise.resolve('idle');
    const willClose = current !== null;
    retiring = current;
    const result = serial(() => stopServer(take(), stopOptions.retire === true));
    if (willClose) {
      closing = result;
      void result.finally(() => { if (closing === result) closing = null; });
    }
    return result;
  }

  async function drained(): Promise<RelayHostDrainResult> {
    let seen: Promise<unknown>;
    do {
      seen = tail;
      await seen;
    } while (seen !== tail);
    return unconfirmed || lock || current || starting ? 'unconfirmed' : 'released';
  }

  function handOver(steps: RelayHostHandOverSteps = {}): Promise<RelayHostHandOverResult> {
    return serial(async (): Promise<RelayHostHandOverResult> => {
      if (unconfirmed) return { status: 'unconfirmed' };
      if (!lock) {
        const candidate = options.lock();
        try {
          if (!candidate.tryAcquire()) return { status: 'busy' };
        } catch (error) {
          return { status: 'refused', error };
        }
        lock = candidate;
      }
      try {
        steps.prepare?.();
      } catch (error) {
        if (!current) releaseLock();
        return { status: 'refused', error };
      }
      held = true;
      ++generation;
      const running = take();
      if (running && !await closeAll([running.server], false)) return { status: 'unconfirmed' };
      try {
        steps.seal?.();
      } catch (error) {
        releaseLock();
        return { status: 'refused', error };
      }
      releaseLock();
      return { status: 'released' };
    });
  }

  function resume() {
    held = false;
  }

  function state(): RelayHostRunnerState {
    if (unconfirmed) return { status: 'stop-unconfirmed' };
    const running = live();
    if (running) return { status: 'running', generation: running.generation, key: running.key, port: running.server.port };
    if (starting) return { status: 'starting', generation: starting.generation };
    return { status: 'idle', held };
  }

  return {
    start,
    stop,
    drained,
    handOver,
    resume,
    state,
    server: () => live()?.server ?? null,
    holdsLock: () => !!lock?.isHeld(),
  };
}

export type RelayHostRunner<T extends RelayHostServer> = ReturnType<typeof createRelayHostRunner<T>>;
