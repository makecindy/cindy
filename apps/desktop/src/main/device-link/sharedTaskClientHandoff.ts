type Check = () => void;

export interface SharedTaskClientIdentity {
  owner: string;
  deviceId: string;
  realm: 'global' | 'cn';
  profile: string;
  ownerGeneration: number;
  dbEpoch: number;
}

interface ClientPorts {
  identity(): SharedTaskClientIdentity;
  assertCurrent(): void;
  holdsWriter(): boolean;
  captureRuntime(): { stopAndDrain(): Promise<void>; assertStopped(): void };
  disconnect(check: Check): Promise<void>;
  disconnected(): boolean;
  releaseWriter(check: Check): void;
  resume(check: Check): Promise<void>;
}

export function createSharedTaskClientHandoff(ports: ClientPorts) {
  const original = Object.freeze({ ...ports.identity() });
  const pending = new Set<Promise<unknown>>();
  let accepting = true;
  let transferring = false;
  const assertOriginal = () => {
    const now = ports.identity();
    if (now.owner !== original.owner || now.deviceId !== original.deviceId || now.realm !== original.realm ||
        now.profile !== original.profile || now.ownerGeneration !== original.ownerGeneration || now.dbEpoch !== original.dbEpoch)
      throw new Error('SharedTask client identity changed');
  };
  const assertRunning = () => {
    assertOriginal();
    ports.assertCurrent();
    if (!accepting || !ports.holdsWriter()) throw new Error('SharedTask client stopped');
  };
  return {
    original,
    async run<T>(work: (check: Check) => Promise<T>) {
      assertRunning();
      const flight = Promise.resolve().then(() => { assertRunning(); return work(assertRunning); });
      pending.add(flight);
      try { return await flight; } finally { pending.delete(flight); }
    },
    async transfer<T>(
      guard: Check, preflight: () => Promise<void>, take: (check: Check) => Promise<T>, canResume: Check = guard,
    ): Promise<T> {
      assertRunning();
      if (transferring) throw new Error('SharedTask handoff in progress');
      const runtime = ports.captureRuntime();
      transferring = true;
      const check = () => { assertOriginal(); guard(); };
      const stopped = () => {
        check();
        runtime.assertStopped();
        if (!ports.disconnected()) throw new Error('SharedTask client still connected');
      };
      const surrendered = () => {
        stopped();
        if (ports.holdsWriter()) throw new Error('SharedTask writer still active');
      };
      try {
        check();
        await preflight();
        check();
        assertRunning();
        accepting = false;
        const drain = (async () => runtime.stopAndDrain())();
        const [result] = await Promise.allSettled([drain, ...pending]);
        if (result.status === 'rejected') throw result.reason;
        check();
        runtime.assertStopped();
        await preflight();
        const beforeRelease = () => {
          check();
          ports.assertCurrent();
          runtime.assertStopped();
          if (!ports.holdsWriter()) throw new Error('SharedTask client lost writer');
        };
        beforeRelease();
        await ports.disconnect(beforeRelease);
        stopped();
        beforeRelease();
        ports.releaseWriter(() => { beforeRelease(); stopped(); });
        surrendered();
        return await take(surrendered);
      } catch (error) {
        if (!accepting) {
          try {
            const recover = () => { assertOriginal(); canResume(); };
            recover();
            runtime.assertStopped();
            await ports.resume(recover);
            recover();
            if (!ports.holdsWriter() || ports.disconnected()) throw new Error('SharedTask client not restored');
            accepting = true;
          } catch (recovery) {
            throw new AggregateError([error, recovery], 'SharedTask handoff aborted without resuming a stale client');
          }
        }
        throw error;
      } finally { transferring = false; }
    },
  };
}

export type SharedTaskClientHandoff = ReturnType<typeof createSharedTaskClientHandoff>;
