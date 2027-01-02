import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import type { createInvokeRegistry } from '../../../desktop/src/main/device-link/invokeRegistryCore.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import {
  DEVICE_SESSION_CONTROLS, isDeviceSessionControl, type DeviceSessionControlChannel, type DeviceSessionQueue,
} from '../agent/deviceSessionControlCore.js';
import { captureReplyIdentity } from './reply-scope.js';
import type { SessionsServices } from './wiring/sessions.js';

type Source = Pick<SessionsServices, 'hostGoal' | 'inputQueue' | 'sessionControlAdmission'>;
type HoldGeneration = () => number;
const sources = new WeakMap<HoldGeneration, Source>();

export function wireDeviceSessionControls(ports: Source): void {
  const key = ports.inputQueue?.profileHoldGeneration;
  if (typeof key === 'function') sources.set(key, ports);
}

export function registerDeviceSessionControls(options: {
  registry: Pick<ReturnType<typeof createInvokeRegistry>, 'register'>;
  holdGeneration: HoldGeneration | undefined;
  controller(channel: string): { controllerDeviceId: string };
  captureAccess(peer: string, write: boolean): () => void;
}) {
  const { registry, holdGeneration, controller, captureAccess } = options;
  const wired = () => holdGeneration && sources.get(holdGeneration);

  async function invoke(channel: DeviceSessionControlChannel, args: unknown[]) {
    const { access, run } = DEVICE_SESSION_CONTROLS[channel];
    const { controllerDeviceId } = controller(channel);
    const source = wired();
    if (!source || !holdGeneration) throwIpcError('PRECONDITION_FAILED', 'Session controls are unavailable');
    const write = access !== 'read';
    const assertPeer = captureAccess(controllerDeviceId, write);
    const hold = holdGeneration();
    const sameProfile = captureReplyIdentity(wired, getCurrentDbClientSnapshot);
    const assertAllowed = () => {
      assertPeer();
      if (!sameProfile() || (write && holdGeneration() !== hold))
        throwIpcError('PRECONDITION_FAILED', 'Profile ownership changed');
    };
    assertAllowed();
    const result = await run({ queue: source.inputQueue as unknown as DeviceSessionQueue, goal: source.hostGoal }, args, {
      owner: getActiveDataOwnerPushStamp(), signal: new AbortController().signal, assertAllowed,
    });
    if (!write) assertAllowed();
    return result;
  }

  for (const channel of Object.keys(DEVICE_SESSION_CONTROLS) as DeviceSessionControlChannel[]) {
    registry.register(channel, args => invoke(channel, args));
  }
  return {
    offers(channel: string): boolean {
      if (!isDeviceSessionControl(channel)) return true;
      const source = wired();
      if (!source || getDeviceLinkInvokeContext()?.sharedTask) return false;
      return DEVICE_SESSION_CONTROLS[channel].access !== 'profile-writer' || source.sessionControlAdmission !== undefined;
    },
  };
}
