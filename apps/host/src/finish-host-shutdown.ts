import { runOwnerBoundary, type OwnerBoundaryStop } from './agent/owner-boundary.ts';

export async function finishHostShutdown(boundary: OwnerBoundaryStop,
  server: { stopAccepting(handoff: Promise<void>): Promise<void>; closeAllConnections(): void },
  ports: {
    handoff(): Promise<void>;
    prepare(errors: unknown[]): Promise<void>;
    dispose(): Promise<void>;
    stopProxy(): Promise<unknown>;
    closeResources(): void;
    releaseService(): void;
  },
) {
  const errors: unknown[] = [];
  try {
    const result = await runOwnerBoundary(boundary, {
      beforeDispose: async () => {
        const requests = server.stopAccepting(ports.handoff());
        const settled = await Promise.allSettled([requests, ports.prepare(errors)]);
        for (const item of settled) if (item.status === 'rejected') errors.push(item.reason);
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
