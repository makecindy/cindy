import { isScopedPeer, PROVIDER_GROUP_REMOTE_CHANNEL } from '@cindy/device-link';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError, type IpcErrorCode } from '../../../../desktop/src/shared/ipc-errors.js';

type Check = () => void;

export interface RemoteShareRequest {
  controller: string;
  raw: unknown;
  check: Check;
  delivery: Check;
}

export interface RemoteShareAccess {
  lifetime: AbortSignal;
  localDeviceId(): string | null;
  ownerStamp(): HostIpcOwnerStamp | null;
  sameAccount(controller: string): boolean;
  remoteControlEnabled(): boolean;
  controllerAllowed(controller: string): boolean;
  linkEpoch(controller: string): number;
  captureController(controller: string): (() => boolean) | null;
  authority: { capture(): { check(): void; receipt(): void } };
  writer: { state(): { phase: string; generation: number } };
}

export interface RemoteShareRoutes {
  access: RemoteShareAccess;
  group(controller: string, raw: unknown): Promise<unknown>;
  manage(request: RemoteShareRequest): Promise<unknown> | undefined;
  receive(controller: string, raw: unknown, assertCurrent: Check, assertDelivery: Check): Promise<unknown>;
}

const denied = (): never => throwIpcError('PERMISSION_DENIED', 'Remote sharing requires an authorized computer');
const stale = (): never => throwIpcError('PRECONDITION_FAILED', 'Remote sharing is no longer available');

const publicErrors = new Set<IpcErrorCode>([
  'PERMISSION_DENIED', 'PRECONDITION_FAILED', 'INVALID_PARAMS', 'NOT_FOUND', 'OWNER_CHANGED',
  'UNSUPPORTED_CAPABILITY', 'DEVICE_LINK_NOT_CONNECTED', 'SHARE_UNAVAILABLE', 'RESULT_UNKNOWN',
  'PROVIDER_SHARE_LINK_USED', 'PROVIDER_SHARE_LINK_EXPIRED', 'PROVIDER_SHARE_SELF',
  'PROVIDER_SHARE_ALREADY_MEMBER', 'PROVIDER_SHARE_CROSS_REGION_DISABLED', 'PROVIDER_SHARE_NOT_HOST_DEVICE',
]);

function fail(error: unknown): never {
  if (error instanceof Error && 'code' in error && error.code === 'SHARE_VAULT_ALIAS_PENDING') {
    throwIpcError('RESULT_UNKNOWN', 'Refresh owned shares before continuing. Do not resend.');
  }
  const code = isIpcError(error) && publicErrors.has(error.code) ? error.code : 'SHARE_UNAVAILABLE';
  throwIpcError(code, 'Remote provider share request failed');
}

function capture(sources: RemoteShareAccess, controller: string) {
  const context = getDeviceLinkInvokeContext();
  const self = sources.localDeviceId();
  const verifyContext = () => {
    if (!context || context !== getDeviceLinkInvokeContext() || context.sharedTask ||
        context.controllerDeviceId !== controller || context.channel !== PROVIDER_GROUP_REMOTE_CHANNEL ||
        !controller || controller.length > 128 || !controller.trim() || isScopedPeer(controller) ||
        !self || self === controller || sources.localDeviceId() !== self) denied();
  };
  verifyContext();
  const owner = { ...sources.ownerStamp() };
  const epoch = sources.linkEpoch(controller);
  const writer = sources.writer.state();
  const generation = writer.generation;
  if (sources.lifetime.aborted || !Number.isSafeInteger(epoch) || epoch < 0 ||
      writer.phase !== 'open' || !Number.isSafeInteger(generation) || generation < 0) stale();
  const alive = sources.captureController(controller) ?? denied();
  let active = true;
  const peer = () => {
    if (!active || sources.lifetime.aborted) stale();
    verifyContext();
    const current = sources.ownerStamp();
    if (!owner.dataOwnerId || !current || !matchesHostIpcOwnerStamp(owner, current)) {
      throwIpcError('OWNER_CHANGED', 'Remote sharing account changed');
    }
    if (!sources.sameAccount(controller) || !sources.remoteControlEnabled() || !sources.controllerAllowed(controller)) denied();
    if (!alive() || sources.linkEpoch(controller) !== epoch) stale();
    const state = sources.writer.state();
    if (state.phase !== 'open' || state.generation !== generation) stale();
  };
  peer();
  const grant = sources.authority.capture();
  const check = () => { peer(); grant.check(); };
  const delivery = () => { peer(); grant.receipt(); };
  return { check, delivery, release: () => { active = false; } };
}

export function createRemoteShareRouting(sources: RemoteShareRoutes) {
  async function share(controller: string, raw: unknown, action: 'manage-share' | 'receive-share') {
    const scope = capture(sources.access, controller);
    try {
      scope.check();
      const pending = action === 'manage-share'
        ? sources.manage({ controller, raw: structuredClone(raw), check: scope.check, delivery: scope.delivery })
        : sources.receive(controller, raw, scope.check, scope.delivery);
      if (!pending) stale();
      const result = await pending;
      scope.delivery();
      if (result === undefined) stale();
      return result;
    } catch (error) {
      scope.delivery();
      throw error;
    } finally {
      scope.release();
    }
  }

  return async (controller: string, raw: unknown): Promise<unknown> => {
    const action = raw && typeof raw === 'object' ? (raw as { action?: unknown }).action : undefined;
    if (action !== 'manage-share' && action !== 'receive-share') return sources.group(controller, raw);
    try {
      if (Array.isArray(raw)) throwIpcError('INVALID_PARAMS', 'Invalid remote share request');
      return await share(controller, raw, action);
    } catch (error) {
      return fail(error);
    }
  };
}
