import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import {
  createPersonalImConnectionsRuntime,
  type PersonalImConnectionChannel,
  type PersonalImConnectionsOverrides,
} from '../../agent/wave4/personalImConnectionsCore.js';
import type { HostAssemblySources } from '../context.js';
import type { ImServices } from './im.js';
import type { SharedWiringServices } from './services.js';

export type Wave4ImPairingServices = Pick<
  SharedWiringServices,
  | 'admission'
  | 'captureOwnerCredentials'
  | 'captureWave4'
  | 'eventHub'
  | 'hostLog'
  | 'ownerBoundary'
  | 'profileDir'
  | 'profileHolds'
  | 'taskWriteAdmission'
> & Pick<ImServices, 'telegram'>;

export function wireWave4ImPairing(ports: Wave4ImPairingServices, overrides?: PersonalImConnectionsOverrides) {
  let personal: ReturnType<typeof createPersonalImConnectionsRuntime> | undefined;
  const runtime = () => personal ??= createPersonalImConnectionsRuntime({
    profileDir: ports.profileDir,
    admission: () => ports.admission,
    readOwnerStamp: () => ports.taskWriteAdmission.readOwnerStamp(),
    isOwnerBoundaryPending: () => ports.taskWriteAdmission.isOwnerBoundaryPending(),
    assertWritable: () => ports.taskWriteAdmission.assertWritable(),
    holdGeneration: () => ports.taskWriteAdmission.profileHoldGeneration(),
    telegram: () => ports.telegram,
    credentials: authorize => ports.captureOwnerCredentials('codec', authorize),
    publish: event => ports.eventHub.publish(event),
    captureScope: request => ports.captureWave4(request)?.scope ?? null,
    delegateRegional(request, channel) {
      const captured = ports.captureWave4(request);
      if (!captured) return null;
      let mounted = false;
      try { mounted = captured.teammate() !== null; } catch { mounted = false; }
      if (!mounted) return null;
      return captured.operation('im', channel) ?? null;
    },
    subscribeHold: listener => typeof ports.profileHolds?.subscribe === 'function'
      ? ports.profileHolds.subscribe(listener)
      : () => undefined,
    subscribeOwnerStop: listener => typeof ports.ownerBoundary?.onStop === 'function'
      ? ports.ownerBoundary.onStop(listener)
      : () => undefined,
    log: ports.hostLog,
  }, overrides);

  return {
    captureImPairing(request, name) {
      const operation = ports.captureWave4(request)?.operation('im', name);
      if (!operation) throwIpcError('PRECONDITION_FAILED', 'IM pairing is unavailable');
      return operation;
    },
    capturePersonalImConnection(request, channel: PersonalImConnectionChannel) {
      return runtime().invoke(request, channel);
    },
  } satisfies Pick<HostAssemblySources, 'captureImPairing' | 'capturePersonalImConnection'>;
}
