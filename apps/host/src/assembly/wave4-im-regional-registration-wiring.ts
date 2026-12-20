import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import {
  isRegionalImHandoffActive,
  resolveActiveRegionalImOperation,
  waitForRegionalImTeamReady,
} from '../agent/wave4/imAccountBoundaryOwners.js';
import type { SendToDocument } from '../agent/wave4/imRegionalPush.js';
import {
  createRegionalRegistrationRuntime,
  type RegionalRegistrationChannel,
  type RegionalRegistrationOverrides,
  type RegionalRegistrationPorts,
} from '../agent/wave4/regionalRegistrationCore.js';
import type { HostImRegionalProductionLifecycle } from './im-regional-production.js';
import type { RegionalRegistrationSources } from './wave4-im-regional-registration.js';
import type { ImServices } from './wiring/im.js';
import type { SharedWiringServices } from './wiring/services.js';

export type Wave4ImRegionalRegistrationServices = Pick<
  SharedWiringServices,
  | 'account'
  | 'admission'
  | 'captureOwnerCredentials'
  | 'captureWave4'
  | 'eventHub'
  | 'hostLog'
  | 'ownerBoundary'
  | 'profileDir'
  | 'profileHolds'
  | 'taskWriteAdmission'
> & Partial<Pick<SharedWiringServices, 'ownerConfirmations' | 'targetedConfirmations'>> & Pick<ImServices, 'telegram'> & {
  readonly sendToDocument?: SendToDocument;
  readonly canSendToDocument?: RegionalRegistrationPorts['canSendToDocument'];
  readonly delegateRegional?: RegionalRegistrationPorts['delegateRegional'];
  readonly requireRegionalHandover?: RegionalRegistrationPorts['requireRegionalHandover'];
};

export function createWave4ImRegionalRegistrationWiring(
  ports: Wave4ImRegionalRegistrationServices,
  overrides?: RegionalRegistrationOverrides,
  fallback: Pick<RegionalRegistrationPorts, 'requireRegionalHandover' | 'delegateRegional'> = {},
) {
  let regional: ReturnType<typeof createRegionalRegistrationRuntime> | undefined;
  const runtime = () => regional ??= createRegionalRegistrationRuntime({
    profileDir: ports.profileDir,
    admission: () => ports.admission,
    readOwnerStamp: () => ports.taskWriteAdmission.readOwnerStamp(),
    readRealm: () => ports.account.realm,
    isOwnerBoundaryPending: () => ports.taskWriteAdmission.isOwnerBoundaryPending(),
    assertWritable: () => ports.taskWriteAdmission.assertWritable(),
    holdGeneration: () => ports.taskWriteAdmission.profileHoldGeneration(),
    telegram: () => ports.telegram,
    credentials: authorize => ports.captureOwnerCredentials('codec', authorize),
    publish: event => ports.eventHub.publish(event),
    sendToDocument: Object.hasOwn(ports, 'sendToDocument') ? ports.sendToDocument : undefined,
    resolveSendToDocument: () => (ports.ownerConfirmations ?? ports.targetedConfirmations)?.sendToDocument,
    canSendToDocument: Object.hasOwn(ports, 'canSendToDocument') ? ports.canSendToDocument : undefined,
    resolveCanSendToDocument: () => (ports.ownerConfirmations ?? ports.targetedConfirmations)?.canSendToDocument,
    requireRegionalHandover: Object.hasOwn(ports, 'requireRegionalHandover')
      ? ports.requireRegionalHandover
      : fallback.requireRegionalHandover,
    delegateRegional: Object.hasOwn(ports, 'delegateRegional') ? ports.delegateRegional : fallback.delegateRegional,
    captureScope: request => ports.captureWave4(request)?.scope ?? null,
    subscribeHold: listener => typeof ports.profileHolds?.subscribe === 'function'
      ? ports.profileHolds.subscribe(listener)
      : () => undefined,
    subscribeOwnerStop: listener => typeof ports.ownerBoundary?.onStop === 'function'
      ? ports.ownerBoundary.onStop(listener)
      : () => undefined,
    log: ports.hostLog,
  }, overrides);

  const sources = {
    captureRegionalRegistration(request, channel: RegionalRegistrationChannel) {
      return runtime().invoke(request, channel);
    },
  } satisfies RegionalRegistrationSources;

  return {
    sources,
    retireForHandoff: () => regional ? regional.retireForHandoff() : Promise.resolve(),
    dispose: () => regional ? regional.dispose() : Promise.resolve(),
    runtime: () => regional,
  };
}

type Fallback = Required<Pick<RegionalRegistrationPorts, 'requireRegionalHandover' | 'delegateRegional'>>;

export function regionalRegistrationFallback(
  ports: Pick<Wave4ImRegionalRegistrationServices, 'captureWave4' | 'profileDir' | 'taskWriteAdmission'>,
  production: Pick<HostImRegionalProductionLifecycle, 'isAttachedHost'>,
): Fallback {
  return {
    requireRegionalHandover: production.isAttachedHost,
    delegateRegional: (request, channel) => delegateRegionalWecom(ports, request, channel),
  };
}

function delegateRegionalWecom(
  ports: Pick<Wave4ImRegionalRegistrationServices, 'captureWave4' | 'profileDir' | 'taskWriteAdmission'>,
  ...[request, channel]: Parameters<Fallback['delegateRegional']>
): ReturnType<Fallback['delegateRegional']> {
  const owner = ports.taskWriteAdmission.readOwnerStamp();
  if (channel.startsWith('wecomBot:')) {
    return resolveActiveRegionalImOperation(ports.profileDir, owner, request, channel);
  }
  if (!isRegionalImHandoffActive(ports.profileDir, owner)) return null;
  return async (args: readonly unknown[]) => {
    await waitForRegionalImTeamReady(ports.profileDir, ports.taskWriteAdmission.readOwnerStamp());
    const captured = ports.captureWave4(request);
    if (!captured) throwIpcError('PRECONDITION_FAILED', 'Regional IM teammate runtime unavailable');
    let mounted = false;
    try { mounted = captured.teammate() !== null; } catch { mounted = false; }
    if (!mounted) throwIpcError('PRECONDITION_FAILED', 'Regional IM teammate runtime unavailable');
    const op = captured.operation('im', channel);
    if (!op) throwIpcError('PRECONDITION_FAILED', 'Regional IM teammate registration unavailable');
    return op(args[0]);
  };
}
