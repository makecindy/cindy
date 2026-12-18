
export const RELAY_HOST_LOCK_FILE = 'host-runner.lock.db';

export interface RelayHostLock {
  tryAcquire(): boolean;
  release(): void;
  isHeld(): boolean;
}

export interface RelayHostServer {
  readonly port: number;
  close(options?: { retire?: boolean }): Promise<void>;
}

export type RelayHostLaunch<T extends RelayHostServer> = (check: () => void, signal: AbortSignal) => Promise<T>;

export type RelayHostStartResult<T extends RelayHostServer> =
  | { status: 'running'; generation: number; server: T; reused: boolean }
  | { status: 'busy' }
  | { status: 'stop-unconfirmed' }
  | { status: 'superseded' }
  | { status: 'failed'; error: unknown };

export type RelayHostStopResult = 'stopped' | 'idle' | 'unconfirmed';

export type RelayHostRunnerState =
  | { status: 'idle' }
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
  let current: { generation: number; key: string; server: T } | null = null;
  let starting: { generation: number; abort: AbortController } | null = null;
  let unconfirmed = false;
  let queuedStarts = 0;
  let closing: Promise<RelayHostStopResult> | null = null;

  function serial<R>(operation: () => Promise<R>): Promise<R> {
    const run = tail.then(operation, operation);
    tail = run.catch(() => undefined);
    return run;
  }

  function releaseLock() {
    const held = lock;
    lock = null;
    held?.release();
  }

  async function closeServer(server: T, retire: boolean): Promise<boolean> {
    try {
      await server.close({ retire });
      return true;
    } catch (error) {
      unconfirmed = true;
      options.onCloseFailed?.(error);
      return false;
    }
  }

  async function stopServer(running: { server: T } | null, retire: boolean): Promise<RelayHostStopResult> {
    if (unconfirmed) return 'unconfirmed';
    if (!running) {
      if (lock && !current) releaseLock();
      return 'idle';
    }
    if (!await closeServer(running.server, retire)) return 'unconfirmed';
    if (!current) releaseLock();
    return 'stopped';
  }

  function start(key: string, launch: RelayHostLaunch<T>): Promise<RelayHostStartResult<T>> {
    const mine = ++generation;
    starting?.abort.abort();
    queuedStarts++;
    return serial(async (): Promise<RelayHostStartResult<T>> => {
      queuedStarts--;
      if (mine !== generation) return { status: 'superseded' };
      if (unconfirmed) return { status: 'stop-unconfirmed' };
      if (current && current.key === key && lock?.isHeld()) {
        current.generation = mine;
        return { status: 'running', generation: mine, server: current.server, reused: true };
      }
      const previous = current;
      current = null;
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
      const check = () => {
        if (mine !== generation || abort.signal.aborted || lock !== candidate || !candidate.isHeld()) throw new RelayHostSuperseded();
      };
      let server: T;
      try {
        server = await launch(check, abort.signal);
      } catch (error) {
        if (starting?.generation === mine) starting = null;
        releaseLock();
        return mine === generation && !(error instanceof RelayHostSuperseded) ? { status: 'failed', error } : { status: 'superseded' };
      }
      if (starting?.generation === mine) starting = null;
      try {
        check();
      } catch {
        if (await closeServer(server, false)) releaseLock();
        return { status: 'superseded' };
      }
      current = { generation: mine, key, server };
      return { status: 'running', generation: mine, server, reused: false };
    });
  }

  function stop(options: { retire?: boolean } = {}): Promise<RelayHostStopResult> {
    ++generation;
    starting?.abort.abort();
    const running = current;
    current = null;
    if (!running && !starting && queuedStarts === 0 && closing) return Promise.resolve('idle');
    const result = serial(() => stopServer(running, options.retire === true));
    if (running) {
      closing = result;
      void result.finally(() => { if (closing === result) closing = null; });
    }
    return result;
  }

  function state(): RelayHostRunnerState {
    if (unconfirmed) return { status: 'stop-unconfirmed' };
    if (current) return { status: 'running', generation: current.generation, key: current.key, port: current.server.port };
    if (starting) return { status: 'starting', generation: starting.generation };
    return { status: 'idle' };
  }

  return {
    start,
    stop,
    state,
    drained: () => tail.then(() => undefined),
    server: () => current?.server ?? null,
    holdsLock: () => !!lock?.isHeld(),
  };
}

export type RelayHostRunner<T extends RelayHostServer> = ReturnType<typeof createRelayHostRunner<T>>;
