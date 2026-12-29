import {
  getActiveAppSession,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  onAppSessionCommitted,
} from '../../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { createHostAccountRestoredNotice } from '../../agent/wave4/accountRestoredNoticeCore.js';
import type { projectHostAuthState } from '../../auth-state.js';
import { hostPackageRegion } from '../../auth/region-policy.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { SharedWiringServices } from './services.js';

export type AccountRestoredNoticeServices = Pick<
  SharedWiringServices,
  'account' | 'accountUser' | 'admission' | 'captureDocument' | 'eventHub' | 'taskWriteAdmission'
> & {
  readonly projectAuthState: () => ReturnType<typeof projectHostAuthState>;
  readonly instanceId?: string;
};

export function wireAccountRestoredNotice(ports: AccountRestoredNoticeServices) {
  let runtime: ReturnType<typeof createHostAccountRestoredNotice> | undefined;
  let disposed = false;

  const ensure = () => runtime ??= createHostAccountRestoredNotice({
    instanceId: ports.instanceId,
    owner() {
      const { dataOwnerId: id, ownerGeneration: epoch } = getActiveDataOwnerPushStamp();
      const realm = ports.account.realm === 'cn' || ports.account.realm === 'global' ? ports.account.realm : null;
      const accountUser = ports.accountUser;
      return {
        id: realm ? id : null,
        epoch,
        realm: realm ?? hostPackageRegion(),
        passportId: realm && accountUser?.id === id ? accountUser.passportId ?? null : null,
      };
    },
    mode: () => getActiveAppSession().mode,
    admission: () => ports.admission,
    assertWritable: () => ports.taskWriteAdmission.assertWritable(),
    profileHoldGeneration: () => ports.taskWriteAdmission.profileHoldGeneration(),
    watch: onAppSessionCommitted,
    onStateChange() {
      if (!disposed && !isAppSessionBoundaryPending()) {
        ports.eventHub.publish({ type: 'auth_changed', ...ports.projectAuthState() });
      }
    },
  });

  return {
    accountRestoredNotice: {
      consume(request: HostIpcHandlerContext): boolean {
        if (disposed) throwIpcError('PRECONDITION_FAILED', 'Account restored notice context unavailable');
        if (getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'Local session only');
        return ensure().consume(request, ctx => ports.captureDocument(ctx));
      },
      loginHook() {
        return {
          startLogin: () => ensure().loginHook().startLogin(),
        };
      },
      readAuthStateProjection(): boolean {
        return !disposed && (runtime?.readAuthStateProjection() ?? false);
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        runtime?.dispose();
      },
    },
  };
}
