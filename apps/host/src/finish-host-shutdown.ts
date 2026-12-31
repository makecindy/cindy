import { requestDrainFailure, type HostRequestDrain } from './agent/hostStopCore.ts';
import { runOwnerBoundary, type OwnerBoundaryStop } from './agent/owner-boundary.ts';

export async function finishHostShutdown(boundary: OwnerBoundaryStop,
  server: {
    stopAccepting(handoff: Promise<void>, options?: { readonly requestGraceMs?: number }): Promise<HostRequestDrain>;
    closeAllConnections(): void;
  },
  ports: {
    handoff(): Promise<void>;
    prepare(errors: unknown[]): Promise<void>;
    dispose(): Promise<void>;
    stopProxy(): Promise<unknown>;
    closeResources(): void;
    releaseService(): void;
    requestGraceMs?: number;
  },
) {
  const errors: unknown[] = [];
  try {
    const result = await runOwnerBoundary(boundary, {
      beforeDispose: async () => {
        const stopOptions = ports.requestGraceMs !== undefined ? { requestGraceMs: ports.requestGraceMs } : undefined;
        const requests = server.stopAccepting(ports.handoff(), stopOptions);
        const [drain, prepared] = await Promise.allSettled([requests, ports.prepare(errors)]);
        const undrained = drain.status === 'rejected' ? drain.reason : requestDrainFailure(drain.value);
        if (undrained) errors.push(undrained);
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
