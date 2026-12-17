import type { AuthRegion, LoginOutcome } from '@cindy/auth-client';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { RequestDocumentScope } from '../../assembly/request-document.js';
import { createRestoredNoticeOwner } from './restoredNoticeOwner.js';

type DeliveryLease = AdmissionLease & { assertDeliveryCurrent(): void };

export interface HostAccountRestoredNoticePorts {
  readonly instanceId: string;
  readonly owner: () => {
    readonly id: string | null;
    readonly epoch: number;
    readonly realm: AuthRegion;
    readonly passportId: string | null;
  };
  readonly mode: () => 'local' | 'cloud' | 'signed-out';
  readonly admission: () => AdmissionLease | null;
  readonly assertWritable: () => void;
  readonly profileHoldGeneration: () => number;
  readonly watch?: (changed: () => void) => () => void;
  readonly onStateChange?: (restored: boolean) => void;
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Account restored notice context unavailable');
}

export function createHostAccountRestoredNotice(ports: HostAccountRestoredNoticePorts) {
  const leaseViews = new WeakMap<AdmissionLease, DeliveryLease>();
  let disposed = false;

  function deliveryLease(): DeliveryLease | null {
    const raw = ports.admission();
    if (!raw) return null;
    let view = leaseViews.get(raw);
    if (!view) {
      const candidate = raw as AdmissionLease & { assertDeliveryCurrent?: () => void };
      view = {
        profile: raw.profile,
        release() {
          raw.release();
        },
        assertCurrent() {
          raw.assertCurrent();
        },
        assertDeliveryCurrent() {
          if (typeof candidate.assertDeliveryCurrent === 'function') candidate.assertDeliveryCurrent();
          else raw.assertCurrent();
        },
      };
      leaseViews.set(raw, view);
    }
    return view;
  }

  const notice = createRestoredNoticeOwner({
    owner: () => ports.owner(),
    mode: () => ports.mode(),
    admission: deliveryLease,
    assertWritable: () => ports.assertWritable(),
    profileHoldGeneration: () => ports.profileHoldGeneration(),
    watch: ports.watch,
    onStateChange: ports.onStateChange,
  });

  return {
    loginHook() {
      return {
        startLogin() {
          const attempt = notice.startLogin();
          return {
            accept(outcome: LoginOutcome) {
              attempt.accept(outcome);
            },
            commit(outcome: Extract<LoginOutcome, { status: 'ok' }>, realm: AuthRegion) {
              const current = ports.owner();
              const passportId = current.passportId ?? outcome.membership.passportId ?? null;
              if (!current.id || current.id !== outcome.membership.id || current.realm !== realm || !passportId) {
                attempt.cancel();
                return;
              }
              attempt.commit({
                id: current.id,
                epoch: current.epoch,
                realm,
                passportId,
              }, outcome);
            },
            cancel() {
              attempt.cancel();
            },
          };
        },
      };
    },
    readAuthStateProjection() {
      return notice.readAuthStateProjection();
    },
    consume(
      request: HostIpcHandlerContext,
      captureDocument: (ctx: HostIpcHandlerContext) => RequestDocumentScope | null,
    ): boolean {
      if (
        disposed
        || getDeviceLinkInvokeContext()
        || request.caller !== 'local'
        || !request.nativeHostInstance
        || request.nativeHostInstance !== ports.instanceId
        || !request.registerReplyCheck
      ) {
        unavailable();
      }
      const scope = captureDocument(request) ?? unavailable();
      const lease = deliveryLease() ?? unavailable();
      const hold = ports.profileHoldGeneration();
      const current = ports.owner();
      if (
        ports.mode() !== 'cloud'
        || !current.id
        || !current.passportId
        || (current.realm !== 'cn' && current.realm !== 'global')
        || request.owner.dataOwnerId !== current.id
        || request.owner.ownerGeneration !== current.epoch
        || scope.registration.owner.dataOwnerId !== current.id
        || scope.registration.owner.ownerGeneration !== current.epoch
      ) {
        unavailable();
      }
      const account = {
        id: current.id,
        epoch: current.epoch,
        realm: current.realm,
        passportId: current.passportId,
      };
      const deliver = () => {
        if (disposed || getDeviceLinkInvokeContext() || ports.mode() !== 'cloud' || deliveryLease() !== lease) unavailable();
        const now = ports.owner();
        if (
          now.id !== account.id
          || now.epoch !== account.epoch
          || now.realm !== account.realm
          || now.passportId !== account.passportId
          || ports.profileHoldGeneration() !== hold
        ) {
          unavailable();
        }
        scope.assertCurrent();
        request.assertCallerAuthorized?.();
        lease.assertDeliveryCurrent();
      };
      request.registerReplyCheck(() => {
        try {
          deliver();
          return true;
        } catch {
          return false;
        }
      });
      deliver();
      ports.assertWritable();
      lease.assertCurrent();
      const consumed = notice.consumeForAccount(account);
      deliver();
      return consumed;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      notice.dispose();
    },
  };
}
