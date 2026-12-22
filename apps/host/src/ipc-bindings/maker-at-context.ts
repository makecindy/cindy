import { readAtContextUsage, scanAtResourceCatalog, type AtContextSession } from '../../../desktop/src/main/maker-ipc/atResourcesCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

export interface AtContextPorts {
  registeredRoots: Parameters<typeof scanAtResourceCatalog>[2];
  readSession(id: string, options: { allowInactive: true }): Promise<{ id: string; agentKind: string; status: string } | null>;
  liveSession(id: string): AtContextSession | undefined;
  restoreSession(id: string, check: () => void): Promise<AtContextSession | undefined>;
}

export function createHostAtContext(ports: AtContextPorts) {
  return {
    scan: (kind: unknown, input: unknown, check: () => void, reply?: Parameters<typeof scanAtResourceCatalog>[5]) =>
      scanAtResourceCatalog(kind, input, ports.registeredRoots, check, undefined, reply),
    async usage(id: unknown, mayRestore: boolean, check: () => void) {
      check();
      if (typeof id !== 'string' || !id.trim()) throwIpcError('INVALID_PARAMS', 'sessionId required');
      const stored = await ports.readSession(id, { allowInactive: true });
      check();
      if (stored?.id !== id || stored.status !== 'active') throwIpcError('NOT_FOUND', 'Session not found');
      let session = ports.liveSession(id);
      if (!session && mayRestore) {
        if (stored.agentKind !== 'claude-code') throwIpcError('UNSUPPORTED_CAPABILITY', 'Inactive agent does not support context usage');
        session = await ports.restoreSession(id, check);
        check();
      }
      if (!session || session.id !== id) throwIpcError('NOT_FOUND', 'Session is not running');
      return readAtContextUsage(session, () => {
        check();
        if (ports.liveSession(id) !== session) throwIpcError('PRECONDITION_FAILED', 'Session changed');
      });
    },
  };
}
