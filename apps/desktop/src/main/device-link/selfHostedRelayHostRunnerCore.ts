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

export type RelayHostHandOverProof =
  | { status: 'released'; lockFile: string; releasedAt: number }
  | { status: 'unconfirmed' };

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
  let current: { generation: number; key: string; server: T } | null = null;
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

  function start(key: string, launch: RelayHostLaunch<T>): Promise<RelayHostStartResult<T>> {
    const mine = ++generation;
    starting?.abort.abort();
    queuedStarts++;
    return serial(async (): Promise<RelayHostStartResult<T>> => {
      queuedStarts--;
      if (mine !== generation) return { status: 'superseded' };
      if (unconfirmed) return { status: 'stop-unconfirmed' };
      if (held) return { status: 'held' };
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
      const opened: RelayHostClosable[] = [];
      const adopt: RelayHostAdopt = resource => {
        opened.push(resource);
        return resource;
      };
      const check = () => {
        if (mine !== generation || held || abort.signal.aborted || lock !== candidate || !candidate.isHeld()) {
          throw new RelayHostSuperseded();
        }
      };
      let server: T;
      try {
        server = await launch(check, abort.signal, adopt);
      } catch (error) {
        if (starting?.generation === mine) starting = null;
        if (!await closeAll(opened, false)) return { status: 'stop-unconfirmed' };
        releaseLock();
        const superseded = mine !== generation || held || error instanceof RelayHostSuperseded;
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
      current = { generation: mine, key, server };
      return { status: 'running', generation: mine, server, reused: false };
    });
  }

  function stop(stopOptions: { retire?: boolean } = {}): Promise<RelayHostStopResult> {
    ++generation;
    starting?.abort.abort();
    const running = current;
    current = null;
    if (unconfirmed && !running) return Promise.resolve('unconfirmed');
    if (!running && !starting && queuedStarts === 0 && closing) return Promise.resolve('idle');
    const result = serial(() => stopServer(running, stopOptions.retire === true));
    if (running) {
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

  async function handOver(): Promise<RelayHostDrainResult> {
    held = true;
    await stop();
    const result = await drained();
    return result === 'released' && !lock && !unconfirmed ? 'released' : 'unconfirmed';
  }

  function resume() {
    held = false;
  }

  function state(): RelayHostRunnerState {
    if (unconfirmed) return { status: 'stop-unconfirmed' };
    if (current) return { status: 'running', generation: current.generation, key: current.key, port: current.server.port };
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
    server: () => current?.server ?? null,
    holdsLock: () => !!lock?.isHeld(),
  };
}

export type RelayHostRunner<T extends RelayHostServer> = ReturnType<typeof createRelayHostRunner<T>>;
