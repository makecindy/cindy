import type { LockedPublication } from '../../../../desktop/src/main/maker-host/override-settings-file.js';
import type { SessionRequestScope } from '../../agent/wave4/helpAskRuntime.js';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { createLspWriteOwner } from '../../agent/wave4/lspWriteOwner.js';
import type { SharedWiringServices } from './services.js';

export type Wave4CredentialsServices = Pick<SharedWiringServices,
  'captureWave4' | 'profileDir' | 'admission' | 'sessionControlAdmission' | 'taskWriteAdmission' | 'hostLog'> & {
  llamaCppOwner: import('../family-ports.js').HostFamilySources['llamaCppOwner'] & {
    ollama?: import('../family-ports.js').HostFamilySources['ollamaOwner'];
  };
};

export function wireWave4Credentials(ports: Wave4CredentialsServices) {
  return {
    ollamaOwner: () => ports.llamaCppOwner.ollama?.() ?? null,
    llamaCppOwner: () => ports.llamaCppOwner(),
    captureCredentialsRequest: (req: HostIpcHandlerContext) => ports.captureWave4(req),
    setLspMode(req: HostIpcHandlerContext, enabled: unknown) {
      return writeHostLspMode(ports, req, ports.captureWave4(req)?.scope, enabled);
    },
  };
}

export function writeHostLspMode(
  ports: Pick<Wave4CredentialsServices, 'profileDir' | 'admission' | 'sessionControlAdmission' | 'taskWriteAdmission' | 'hostLog'>,
  req: HostIpcHandlerContext,
  scope: SessionRequestScope | undefined,
  enabled: unknown,
  publishLocked?: LockedPublication,
) {
  const lease = ports.admission;
  const admission = ports.sessionControlAdmission;
  const session = admission?.current();
  if (!scope || !lease || !session || !admission || session.profile !== lease.profile ||
      admission.profile !== lease.profile || !('assertDeliveryCurrent' in session) ||
      typeof session.assertDeliveryCurrent !== 'function') {
    throwIpcError('PRECONDITION_FAILED', 'Exclusive LSP session unavailable');
  }
  scope.assertBeforeCommit();
  session.assertCurrent();
  const proof = { profile: session.profile, lease, assertCurrent: session.assertDeliveryCurrent.bind(session) };
  const write = createLspWriteOwner({
    get profileDir() { return ports.profileDir; },
    log: ports.hostLog,
    admission: () => ports.admission,
    holdGeneration: () => ports.taskWriteAdmission.profileHoldGeneration(),
    exclusive: () => ports.sessionControlAdmission === admission && admission.current() === session ? proof : null,
  });
  return write(req, scope, enabled, publishLocked);
}
