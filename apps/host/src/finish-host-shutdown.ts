import { requestDrainFailure, type HostRequestDrain } from './agent/hostStopCore.ts';
import { runOwnerBoundary, type OwnerBoundaryStop } from './agent/owner-boundary.ts';

export const MAC_SHUTDOWN_CUT_REQUESTS_MS = 500;

export async function finishHostShutdown(boundary: OwnerBoundaryStop,
  server: {
    stopAccepting(handoff: Promise<void>, options?: { readonly requestGraceMs?: number; readonly cutRequestsAfterMs?: number }): Promise<HostRequestDrain>;
    closeAllConnections(): void;
  },
  ports: {
    handoff(): Promise<void>;
    prepare(errors: unknown[]): Promise<void>;
    afterDrain?(errors: unknown[], drained: boolean): Promise<void>;
    dispose(): Promise<void>;
    stopProxy(): Promise<unknown>;
    closeResources(): void;
    releaseService(): void;
    requestGraceMs?: number;
    cutRequestsAfterMs?: number;
  },
) {
  const errors: unknown[] = [];
  try {
    const result = await runOwnerBoundary(boundary, {
      beforeDispose: async () => {
        const stopOptions = { requestGraceMs: ports.requestGraceMs, cutRequestsAfterMs: ports.cutRequestsAfterMs };
        const requests = server.stopAccepting(ports.handoff(), stopOptions);
        const drained = requests.then(
          async drain => {
            const undrained = requestDrainFailure(drain);
            if (undrained) errors.push(undrained);
            if (ports.afterDrain) {
              try { await ports.afterDrain(errors, !undrained); }
              catch (error) { errors.push(error); }
            }
          },
          async reason => {
            errors.push(reason);
            if (ports.afterDrain) {
              try { await ports.afterDrain(errors, false); }
              catch (error) { errors.push(error); }
            }
          },
        );
        const [drainSettled, prepared] = await Promise.allSettled([drained, ports.prepare(errors)]);
        if (drainSettled.status === 'rejected') errors.push(drainSettled.reason);
        if (prepared.status === 'rejected') errors.push(prepared.reason);
      },
      dispose: ports.dispose,
    });
    errors.push(...result.errors);
    try { await ports.stopProxy(); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Host shutdown did not complete cleanly');
  } finally {
    try { server.closeAllConnections(); ports.closeResources(); } finally {
      try { ports.releaseService(); } finally { process.removeListener('exit', ports.releaseService); }
    }
  }
}
