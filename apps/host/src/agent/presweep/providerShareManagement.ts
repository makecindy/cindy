import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import {
  configureProviderShareGuestPrefs,
  invalidateProviderShareGuestPrefsCache,
  isProviderShareCredentialConsentSkipped,
} from '../../../../desktop/src/main/device-link/providerShareGuestPrefs.js';
import {
  executeProviderSharePureNodeCommand,
  isProviderShareCommandAction,
  isProviderSharePureNodeAction,
  parseProviderSharePureNodeCommand,
  type ProviderShareManagementPorts,
} from '../../../../desktop/src/main/device-link/providerShareManagementRuntimeCore.js';
import { providerShareVisibility } from '../../../../desktop/src/main/device-link/providerShareVisibility.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { captureSessionControlLease, type SessionControlAdmission } from '../session-control-admission.js';

type DeliveryLease = NonNullable<ReturnType<SessionControlAdmission['current']>> & { readonly assertDeliveryCurrent?: () => void };

export const PROVIDER_SHARE_COMMAND_CHANNEL = 'provider-share:command';

export interface ProviderShareManagementSources {
  readonly sessionControl: SessionControlAdmission | undefined;
  readonly holdGeneration: () => number;
  readonly readOwner: () => HostIpcOwnerStamp | null;
  readonly ownedChanged?: (owner: HostIpcOwnerStamp) => void;
  readonly guestPrefsFile?: () => string;
}

export type ProviderShareManagementCaller = Pick<HostIpcHandlerContext,
  'owner' | 'signal' | 'registerReplyCheck' | 'assertCallerAuthorized' | 'callerDocument'>;

function admitted<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (isIpcError(error)) throw error;
    return throwIpcError('PRECONDITION_FAILED', 'Session writer admission changed');
  }
}

function captureScope(sources: ProviderShareManagementSources, caller: ProviderShareManagementCaller) {
  caller.signal.throwIfAborted();
  caller.assertCallerAuthorized?.();
  const owner = caller.owner;
  const assertOwner = () => {
    const current = sources.readOwner();
    if (!current || !matchesHostIpcOwnerStamp(owner, current)) throwIpcError('OWNER_CHANGED', 'Active account changed');
  };
  assertOwner();
  const admission = sources.sessionControl;
  const lease: DeliveryLease | null | undefined = admission?.current();
  const writable = admitted(() => captureSessionControlLease(admission, lease));
  const generation = sources.holdGeneration();
  const delivery = () => {
    if (!admission || !lease || lease.profile !== admission.profile || lease !== admission.current()) {
      throwIpcError('PRECONDITION_FAILED', 'Session writer admission changed');
    }
    if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
    else lease.assertCurrent();
  };
  const deliverable = () => {
    caller.signal.throwIfAborted();
    caller.assertCallerAuthorized?.();
    assertOwner();
    admitted(delivery);
  };
  const check = () => {
    deliverable();
    admitted(writable);
    if (sources.holdGeneration() !== generation) {
      throwIpcError('PRECONDITION_FAILED', 'Profile ownership changed while the request was waiting');
    }
  };
  caller.registerReplyCheck?.(() => {
    try {
      deliverable();
      return true;
    } catch {
      return false;
    }
  });
  return { owner, check, deliverable };
}

export function createProviderShareManagementSource(sources: ProviderShareManagementSources) {
  configureProviderShareGuestPrefs({
    resolvePath: sources.guestPrefsFile ?? (() => ownerScopedUserDataPath('provider-share-guest-prefs.json')),
  });

  async function command(args: readonly unknown[], ctx: ProviderShareManagementCaller): Promise<unknown> {
    if (getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'Provider sharing is local only');
    if (!ctx.callerDocument) throwIpcError('PERMISSION_DENIED', 'Provider sharing document is unavailable');
    const raw = args[0];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throwIpcError('INVALID_PARAMS', 'Invalid command');
    const value = raw as Record<string, unknown>;
    if (!isProviderShareCommandAction(value.action)) throwIpcError('INVALID_PARAMS', 'Unknown command');
    if (!isProviderSharePureNodeAction(value.action)) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'This provider share action is unavailable on this computer');
    }
    const parsed = parseProviderSharePureNodeCommand(value);
    const scope = captureScope(sources, ctx);
    let changed = false;
    const ports: ProviderShareManagementPorts = {
      visibility: providerShareVisibility,
      credentialConsentSkipped: shareId => {
        invalidateProviderShareGuestPrefsCache();
        return isProviderShareCredentialConsentSkipped(shareId);
      },
      ownedChanged: () => { changed = true; },
    };
    const result = await executeProviderSharePureNodeCommand(parsed, ports, {
      beforeCommit: scope.check,
      afterCommit: scope.deliverable,
    });
    scope.deliverable();
    if (changed) sources.ownedChanged?.(scope.owner);
    return result;
  }

  return { [PROVIDER_SHARE_COMMAND_CHANNEL]: command };
}
