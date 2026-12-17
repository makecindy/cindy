import type { AuthorizedLibraryWindow, DesktopLibraryWindows } from './libraryWindowRoute.js';
import { GhostLibrarySlot, type GhostLibrarySlotDeps } from './librarySlot.js';

export interface LibraryMaintenance {
  readonly operationId: string;
  readonly generation: number;
  readonly ids: readonly string[];
}

function untilAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export function createLibraryDrainEndpoint(deps: GhostLibrarySlotDeps & { windowManager?: DesktopLibraryWindows },
  isCurrent: (generation: number) => boolean,
  windows?: DesktopLibraryWindows) {
  const issuer = windows ?? deps.windowManager;
  const held = new Map<string, { generation: number; retired: boolean; barrier?: Promise<void> }>();
  const pending = new Map<string, Set<Promise<unknown>>>();
  const liveHold = (id: string) => {
    const entry = held.get(id);
    return entry && !entry.retired ? entry : undefined;
  };
  const assertAdmitted = (id: string) => {
    if (held.has(id)) throw new Error('Library is held for maintenance');
  };
  const slot = new GhostLibrarySlot({ ...deps, assertAdmitted, routedWindows: true,
    invalidateLibraryReadonly: issuer ? sessionId => {
      try { issuer.invalidateLibraryReadonly(sessionId); }
      finally { deps.invalidateLibraryReadonly?.(sessionId); }
    } : deps.invalidateLibraryReadonly });
  function run<T>(id: string, work: () => Promise<T>): Promise<T> {
    assertAdmitted(id);
    const jobs = pending.get(id) ?? new Set();
    pending.set(id, jobs);
    const job = Promise.resolve().then(() => {
      assertAdmitted(id);
      return work();
    });
    jobs.add(job);
    return job.finally(() => {
      jobs.delete(job);
      if (!jobs.size) pending.delete(id);
    });
  }
  function checkAvailable(op: LibraryMaintenance) {
    if (!op.operationId || !op.ids.length || !isCurrent(op.generation)) throw new Error('Invalid library maintenance');
    for (const id of op.ids) if (liveHold(id)) throw new Error('Library is held for maintenance');
  }
  return {
    async library(id: string, payload: unknown, window?: AuthorizedLibraryWindow) {
      if (held.has(id)) return { ok: false as const, errorCode: 'LIBRARY_UNAVAILABLE' as const, message: '资料库正在维护' };
      return run(id, () => slot.handleLibraryRequest(id, payload, issuer && window?.isIssuedBy(issuer) ? window : undefined));
    },
    async importStream(id: string, input: Parameters<GhostLibrarySlot['importStream']>[1]) {
      return run(id, () => slot.importStream(id, input));
    },
    async resolvePanelFilePath(id: string, relative: string) {
      return run(id, () => slot.resolvePanelFilePath(id, relative));
    },
    checkAvailable,
    hold(op: LibraryMaintenance) {
      checkAvailable(op);
      const ids = [...new Set(op.ids)];
      const generation = op.generation;
      const barriers = ids.map(id => held.get(id)?.barrier).filter(barrier => barrier !== undefined);
      const inheritedClose = barriers.length ? Promise.all(barriers).then(() => {}) : undefined;
      const token: NonNullable<ReturnType<typeof held.get>> = { generation, retired: false };
      for (const id of ids) held.set(id, token);
      let inFlightClose: Promise<void> | undefined;
      let closingSignal: AbortSignal | undefined;
      let closeCompleted = false;
      let drained = false;
      const assertHeld = () => {
        if (token.retired || !isCurrent(generation) || ids.some(id => held.get(id) !== token)) throw new Error('Library hold expired');
      };
      return {
        async drain(signal: AbortSignal) {
          assertHeld();
          signal.throwIfAborted();
          if (inFlightClose && closingSignal?.aborted) await untilAbort(inFlightClose.catch(() => {}),signal);
          assertHeld();
          if (!closeCompleted) {
            inFlightClose ??= (async () => {
              closingSignal = signal;
              if (inheritedClose) await inheritedClose;
              assertHeld();
              for (const id of ids) issuer?.invalidateInstallation(id);
              for (const id of ids) {
                await Promise.allSettled(pending.get(id) ?? []);
                assertHeld();
                await slot.closeForMaintenance(id, signal, assertHeld);
              }
              closeCompleted = true;
            })().finally(() => { inFlightClose = undefined; closingSignal = undefined; });
            await untilAbort(inFlightClose, signal);
          }
          assertHeld();
          drained = true;
        },
        retire() {
          token.retired = true;
          token.barrier = inFlightClose?.catch(() => {}) ?? inheritedClose;
          const barrier = token.barrier;
          const settle = () => { for (const id of ids) if (held.get(id) === token) held.delete(id); };
          if (barrier) void barrier.then(settle, settle); else settle();
        },
        assertDrained() {
          assertHeld();
          if (!drained) throw new Error('Library drain has not completed');
        },
        release() {
          this.assertDrained();
          for (const id of ids) held.delete(id);
        },
      };
    },
  };
}

export function holdBothLibrarySlots(op: LibraryMaintenance,
  desktop: ReturnType<typeof createLibraryDrainEndpoint>, host: ReturnType<typeof createLibraryDrainEndpoint>) {
  if (desktop === host) throw new Error('Two distinct library owners are required');
  const receipt = { operationId: op.operationId, generation: op.generation, ids: [...op.ids] };
  desktop.checkAvailable(op);
  host.checkAvailable(op);
  const holds = [desktop.hold(op), host.hold(op)];
  return {
    async drain(signal = AbortSignal.timeout(15_000)) {
      await Promise.all(holds.map(hold => hold.drain(signal)));
      for (const hold of holds) hold.assertDrained();
      return { ...receipt, ids: [...receipt.ids] };
    },
    retire() { for (const hold of holds) hold.retire(); },
    assertDrained() { for (const hold of holds) hold.assertDrained(); },
    release() {
      for (const hold of holds) hold.assertDrained();
      for (const hold of holds) hold.release();
    },
  };
}
