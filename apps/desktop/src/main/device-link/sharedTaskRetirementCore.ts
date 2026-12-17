type Check = () => void;

export interface SharedTaskClientIdentity {
  owner: string;
  deviceId: string;
  realm: 'global' | 'cn';
  profile: string;
  ownerGeneration: number;
  dbEpoch: number;
}

export interface SharedTaskDrainPorts {
  identity(): SharedTaskClientIdentity;
  assertCurrent(): void;
  captureRuntime(): { stopAndDrain(): Promise<void>; assertStopped(): void };
  disconnect(check: Check): Promise<void>;
  disconnected(): boolean;
}

export interface ReversibleWriter {
  holdsWriter(): boolean;
  releaseWriter(check: Check): void;
  resume(check: Check): Promise<void>;
}

interface RetirementWriter {
  pending: Set<Promise<unknown>>;
  holdsWriter(): boolean;
  retire(drain: (check: Check) => Promise<Check>): Promise<void>;
  assertReleased(): void;
}

export function createSharedTaskHandoffCore(ports: SharedTaskDrainPorts, writer: ReversibleWriter | RetirementWriter) {
  const original = Object.freeze({ ...ports.identity() });
  const retiringRuntime = 'retire' in writer ? ports.captureRuntime() : undefined;
  const pending = 'retire' in writer ? writer.pending : new Set<Promise<unknown>>();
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
    if (!accepting || !writer.holdsWriter()) throw new Error('SharedTask client stopped');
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
      transferring = true;
      try {
        const runtime = retiringRuntime ?? ports.captureRuntime();
        const check = () => { guard(); assertOriginal(); };
        const stopped = () => {
          check();
          runtime.assertStopped();
          if (!ports.disconnected()) throw new Error('SharedTask client still connected');
        };
        const surrendered = () => {
          stopped();
          if (writer.holdsWriter()) throw new Error('SharedTask writer still active');
          if ('retire' in writer) writer.assertReleased();
        };
        const beforeRelease = () => {
          check();
          ports.assertCurrent();
          if (!writer.holdsWriter()) throw new Error('SharedTask client lost writer');
        };
        const drain = async (assertHeld: Check) => {
          beforeRelease();
          const flight = (async () => runtime.stopAndDrain())();
          const [result, ...commands] = await Promise.allSettled([flight, ...admitted]);
          if (result.status === 'rejected') throw result.reason;
          if ('retire' in writer) {
            for (const command of commands) if (command.status === 'rejected') throw command.reason;
          }
          const drained = () => { beforeRelease(); runtime.assertStopped(); assertHeld(); };
          drained();
          await preflight();
          drained();
          await ports.disconnect(drained);
          return () => { drained(); stopped(); };
        };
        check();
        await preflight();
        check();
        assertRunning();
        accepting = false;
        const admitted = [...pending];
        try {
          if ('retire' in writer) {
            await writer.retire(drain);
          } else {
            const confirm = await drain(check);
            confirm();
            writer.releaseWriter(confirm);
          }
          surrendered();
          const result = await take(surrendered);
          if ('retire' in writer) surrendered();
          return result;
        } catch (error) {
          if ('retire' in writer) throw error;
          try {
            const recover = () => { assertOriginal(); canResume(); };
            recover();
            runtime.assertStopped();
            await writer.resume(recover);
            recover();
            if (!writer.holdsWriter() || ports.disconnected()) throw new Error('SharedTask client not restored');
            accepting = true;
          } catch (recovery) {
            throw new AggregateError([error, recovery], 'SharedTask handoff aborted without resuming a stale client');
          }
          throw error;
        }
      } finally { transferring = false; }
    },
  };
}

export function createSharedTaskRetirementCore(ports: SharedTaskDrainPorts, writer: RetirementWriter) {
  const { original, run, transfer } = createSharedTaskHandoffCore(ports, writer);
  if (!original.owner || !original.profile || !original.deviceId || !['cn', 'global'].includes(original.realm) ||
      !Number.isSafeInteger(original.ownerGeneration) || !Number.isSafeInteger(original.dbEpoch))
    throw new Error('SharedTask retirement identity unavailable');
  return {
    original, run,
    retire(guard: Check, preflight: () => Promise<void>) {
      return transfer(guard, preflight, async assertSurrendered => {
        assertSurrendered();
        return Object.freeze({ original, drained: true, disconnected: true, writerReleased: true, assertSurrendered });
      });
    },
  };
}
