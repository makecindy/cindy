import { isCompanionShadowed } from '../../../desktop/src/main/companion-cloud/homes.js';
import {
  createImWindowRegistrationCore,
  type ImWindowRegistrationChannel,
  type ImWindowRegistrationCore,
} from '../agent/wave4/imWindowRegistrationCore.js';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';
import type { ImServices } from './wiring/im.js';
import type { SharedWiringServices } from './wiring/services.js';

export type Wave4ImWindowRegistrationServices = Pick<
  SharedWiringServices,
  | 'admission'
  | 'captureDocument'
  | 'captureOfficialIm'
  | 'eventHub'
  | 'hostLog'
  | 'ownerBoundary'
  | 'profileDir'
  | 'profileHolds'
  | 'readSessionOwnerStamp'
  | 'sessionControlAdmission'
  | 'targetedConfirmations'
  | 'taskWriteAdmission'
> & Pick<ImServices, 'telegram'>;

export function createWave4ImWindowRegistrationSource(ports: Wave4ImWindowRegistrationServices) {
  let core: ImWindowRegistrationCore | undefined;
  function ensureCore(): ImWindowRegistrationCore {
    return core ??= createImWindowRegistrationCore({
      profileDir: ports.profileDir,
      admission: () => ports.sessionControlAdmission?.current() ?? ports.admission,
      readOwnerStamp: () => ports.readSessionOwnerStamp(),
      isOwnerBoundaryPending: () => ports.taskWriteAdmission.isOwnerBoundaryPending(),
      assertWritable: () => ports.taskWriteAdmission.assertWritable(),
      holdGeneration: () => ports.taskWriteAdmission.profileHoldGeneration(),
      telegram: () => ports.telegram,
      officialConnection: () => ports.captureOfficialIm(),
      isCompanionShadowed,
      captureDocument: (request, lease) =>
        lease && ports.targetedConfirmations
          ? ports.targetedConfirmations.captureDocument(request, ports.readSessionOwnerStamp, lease)
          : ports.captureDocument(request),
      sendToDocument: () => ports.targetedConfirmations?.sendToDocument,
      publish: event => {
        ports.eventHub.publish(event);
      },
      subscribeHold: typeof ports.profileHolds?.subscribe === 'function'
        ? listener => ports.profileHolds.subscribe(listener)
        : undefined,
      subscribeOwnerStop: typeof ports.ownerBoundary?.onStop === 'function'
        ? listener => ports.ownerBoundary.onStop(listener)
        : undefined,
      log: ports.hostLog,
    });
  }
  return {
    captureImWindowRegistration(request: HostIpcHandlerContext, channel: ImWindowRegistrationChannel) {
      return ensureCore().invoke(request, channel);
    },
  };
}
