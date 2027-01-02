import { DeviceLinkError, providerShareHostPeer, type InvokeResultPayload, type ProviderShareReceived } from '@cindy/device-link';
import {
  DeviceLinkRevocationError, shareHostRevocationTarget, type DeviceLinkReadTarget, type DeviceLinkRevocationCapture,
} from '@cindy/maker-shared/device-link-revocation';
import {
  PROVIDER_SHARE_UNAVAILABLE_MESSAGE, isProviderShareRefusal,
} from '../../../desktop/src/main/device-link/providerShareGuestCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { MODEL_CATALOG_READ_CHANNELS, isLiveShareCatalogRead } from '../../../desktop/src/shared/controlledModelCatalog.js';
import type { GuardedDeviceRead } from '../device-link/guarded-read.js';

export const SHARE_DIRECTORY_CHANNEL = 'maker:provider:list';

export interface HostShareDirectoryDeps {
  ownerKey(): string;
  isBoundaryPending(): boolean;
  holdGeneration(): number;
  shares: {
    list(): readonly ProviderShareReceived[];
    accessEpoch(shareId: string): number;
    refreshAfterAccessFailure(): void;
  };
  revocation(): {
    capture(target: DeviceLinkReadTarget): DeviceLinkRevocationCapture;
    assertCurrent(capture: DeviceLinkRevocationCapture): void;
  } | null;
  read(read: GuardedDeviceRead): Promise<InvokeResultPayload>;
}

export interface ShareGuestAccess {
  readonly shareId: string;
  readonly memberId: string;
  readonly hostDeviceId: string;
  readonly accessEpoch: number;
  readonly refusal: number;
  readonly revocation: Extract<DeviceLinkRevocationCapture, { state: 'current' }>;
  assertCurrent(): void;
}

export interface ShareReadGuard {
  readonly signal: AbortSignal;
  assertCurrent(): void;
  captured?(access: ShareGuestAccess): void;
}

const unavailable = () => new DeviceLinkError('ACCESS_REVOKED', PROVIDER_SHARE_UNAVAILABLE_MESSAGE);

function isCatalogArgs(args: unknown[]): boolean {
  if (args.length !== 1 || !args[0] || typeof args[0] !== 'object' || Array.isArray(args[0])) return false;
  const keys = Object.keys(args[0]);
  const capabilities = (args[0] as { capabilities?: unknown }).capabilities;
  return keys.length === 1 && keys[0] === 'capabilities' && Array.isArray(capabilities)
    && capabilities.every(value => typeof value === 'string');
}

function isReply(result: InvokeResultPayload): boolean {
  return result.ok || (typeof result.error?.code === 'string' && typeof result.error.message === 'string');
}

function isCatalogResult(result: InvokeResultPayload): boolean {
  if (!result.ok) return isReply(result);
  const value = result.result as { providers?: unknown } | null;
  return !!value && typeof value === 'object' && Array.isArray(value.providers);
}

export function createHostShareDirectory(deps: HostShareDirectoryDeps) {
  const refusals = new Map<string, number>();

  function activeRow(shareId: string): ProviderShareReceived | undefined {
    return deps.shares.list().find(row => row.shareId === shareId && row.status === 'active');
  }

  function captureShareGuestAccess(shareId: string): ShareGuestAccess {
    const owner = deps.ownerKey();
    const hold = deps.holdGeneration();
    const assertSession = () => {
      if (deps.isBoundaryPending() || deps.ownerKey() !== owner || deps.holdGeneration() !== hold) {
        throw new DeviceLinkError('NOT_CONNECTED', 'shared computer read account changed');
      }
    };
    assertSession();
    const row = activeRow(shareId);
    if (!row) throw unavailable();
    const target = shareHostRevocationTarget({ shareId, hostDeviceId: row.hostDeviceId });
    const revocation = deps.revocation();
    const captured = revocation?.capture(target) ?? { state: 'unknown', target, reason: 'evidence-unavailable' } as const;
    if (!revocation || captured.state !== 'current') throw new DeviceLinkRevocationError(captured);
    const accessEpoch = deps.shares.accessEpoch(shareId);
    const refusal = refusals.get(shareId) ?? 0;
    return {
      shareId, memberId: row.memberId, hostDeviceId: row.hostDeviceId, accessEpoch, refusal, revocation: captured,
      assertCurrent() {
        assertSession();
        const now = activeRow(shareId);
        if (!now || now.memberId !== row.memberId || now.hostDeviceId !== row.hostDeviceId
          || deps.shares.accessEpoch(shareId) !== accessEpoch || (refusals.get(shareId) ?? 0) !== refusal) throw unavailable();
        revocation.assertCurrent(captured);
      },
    };
  }

  function adoptRefusal(access: ShareGuestAccess): void {
    try { access.assertCurrent(); } catch { return; }
    refusals.set(access.shareId, access.refusal + 1);
    deps.shares.refreshAfterAccessFailure();
  }

  async function readShared(shareId: string, channel: string, args: unknown[], guard: ShareReadGuard,
    isExpected: (result: InvokeResultPayload) => boolean): Promise<InvokeResultPayload> {
    const access = captureShareGuestAccess(shareId);
    guard.captured?.(access);
    const assertCurrent = () => { guard.assertCurrent(); access.assertCurrent(); };
    let result: InvokeResultPayload;
    try {
      result = await deps.read({
        peer: providerShareHostPeer(shareId, access.hostDeviceId), channel, args,
        flightKey: JSON.stringify([shareId, access.memberId, access.hostDeviceId, access.accessEpoch]),
        revocationStamp: access.revocation.stamp, signal: guard.signal, assertCurrent,
      });
    } catch (error) {
      if (!(error instanceof DeviceLinkError) || !isProviderShareRefusal(error.code, error.message)) throw error;
      adoptRefusal(access);
      throw Object.assign(new Error(PROVIDER_SHARE_UNAVAILABLE_MESSAGE), { code: error.code });
    }
    if (!isExpected(result)) throwIpcError('INTERNAL', 'unexpected shared computer catalog reply');
    if (result.ok || !isProviderShareRefusal(result.error.code, result.error.message)) return result;
    adoptRefusal(access);
    return { ok: false, error: { code: 'IPC_ERROR', message: PROVIDER_SHARE_UNAVAILABLE_MESSAGE } };
  }

  async function readCatalog(shareId: string, args: unknown[], guard: ShareReadGuard): Promise<InvokeResultPayload> {
    guard.assertCurrent();
    if (!isCatalogArgs(args)) throwIpcError('INVALID_PARAMS', 'unsupported shared computer catalog request');
    return readShared(shareId, SHARE_DIRECTORY_CHANNEL, args, guard, isCatalogResult);
  }

  async function readModelSource(shareId: string, channel: string, args: unknown[], guard: ShareReadGuard): Promise<InvokeResultPayload> {
    guard.assertCurrent();
    if (!MODEL_CATALOG_READ_CHANNELS.some(readable => readable === channel)) {
      throwIpcError('INVALID_PARAMS', 'unsupported shared model source request');
    }
    return readShared(shareId, channel, isLiveShareCatalogRead(channel, args) ? [] : args, guard, isReply);
  }

  return { captureShareGuestAccess, readCatalog, readModelSource };
}

export type HostShareDirectory = ReturnType<typeof createHostShareDirectory>;
