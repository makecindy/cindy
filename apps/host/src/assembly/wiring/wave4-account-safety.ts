import { AuthApiError, CindyAuthClient } from '@cindy/auth-client';
import { lifecycleFailureCode } from '../../../../desktop/src/main/accountLifecycleMutationCore.js';
import { contactChangeTypeForRealm, readLifecycleContactSession } from '../../../../desktop/src/main/accountLifecycleReadCore.js';
import { AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, AUTH_ACCOUNT_VAULT_KEY } from '../../../../desktop/src/main/authCredentialKeys.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { hostAuthFetch } from '../../auth-fetch.mjs';
import { readAuthEndpoints } from '../../auth/endpoints.mjs';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { AccountSafetyOperation } from '../wave4-account-safety.js';
import type { CoreServices } from './core.js';
import type { SharedWiringServices } from './services.js';

export type Wave4AccountSafetyServices = Pick<SharedWiringServices,
  'captureWave4' | 'captureDocument' | 'account' | 'accountUser' | 'runtime' | 'sessionControlAdmission' | 'captureOwnerCredentials' | 'hostWriteRefusal' | 'inputQueue'
> & Pick<CoreServices, 'currentDeviceId' | 'currentSessionToken'>;

function retired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Account safety request retired');
}

export function wireWave4AccountSafety(ports: Wave4AccountSafetyServices) {
  function capture(request: HostIpcHandlerContext) {
    const doc = ports.captureDocument(request) ?? retired();
    const hold = ports.inputQueue.profileHoldGeneration();
    const lease = ports.sessionControlAdmission?.current() ?? retired();
    const token = ports.currentSessionToken;
    const realm = ports.account.realm;
    const membershipId = request.owner.dataOwnerId;
    const epoch = request.owner.ownerGeneration;
    const passportId = ports.accountUser?.passportId;
    if (!membershipId || (realm !== 'global' && realm !== 'cn')) retired();
    const check = () => {
      doc.assertCurrent();
      if (hold !== ports.inputQueue.profileHoldGeneration() || ports.hostWriteRefusal() ||
          ports.sessionControlAdmission?.current() !== lease || !ports.account.authenticated ||
          ports.runtime.state !== 'ready' || ports.runtime.owner !== membershipId ||
          ports.accountUser?.id !== membershipId || ports.accountUser.passportId !== passportId ||
          ports.account.realm !== realm || ports.currentSessionToken !== token) retired();
      lease.assertCurrent();
    };
    check();
    request.registerReplyCheck!(() => { try { check(); return true; } catch { return false; } });
    return { check, membershipId, epoch, passportId, realm, token, signal: doc.signal } as const;
  }

  function accountSafetyOperation(request: HostIpcHandlerContext, name: AccountSafetyOperation) {
    const invoke = ports.captureWave4(request)?.operation('accountMarket', name) ?? retired();
    if (name !== 'auth:account-deletion:request-challenge' && name !== 'auth:account-deletion:confirm') return invoke;
    return async (args: readonly unknown[]) => {
      try { return await invoke(args); }
      catch (error) {
        if (error instanceof AuthApiError && error.code === 'ACCOUNT_DELETION_BUSY') return { success: false, code: error.code };
        throw error;
      }
    };
  }

  return { accountSafetyOperation, accountSafetyReads: {
    async deletion(request: HostIpcHandlerContext) {
      const { check, realm, token, signal } = capture(request);
      if (!token) return { success: false, code: 'UNAUTHENTICATED' };
      const deviceId = ports.currentDeviceId ?? retired();
      try {
        const client = new CindyAuthClient({
          region: realm, baseUrl: readAuthEndpoints(realm).authApiBaseUrl, deviceId, clientType: 'desktop',
          fetch: (url, init) => hostAuthFetch(url, {
            ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
          }, check),
        });
        const value = await client.getAccountDeletionAvailability(token);
        check();
        return { success: true, value };
      } catch (error) {
        check();
        return { success: false, code: lifecycleFailureCode(error) };
      }
    },
    contact(request: HostIpcHandlerContext) {
      const { check, membershipId, epoch, passportId, realm, token } = capture(request);
      const read = (key: typeof AUTH_ACCOUNT_VAULT_KEY | typeof AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY) => {
        const source = ports.captureOwnerCredentials({ key, access: 'read', authorize(candidate, operation) {
          if (candidate !== key || operation !== 'read') retired();
          check();
        } }, check) ?? retired();
        const value = source.read();
        return value === null ? { status: 'absent' } as const : { status: 'ok', value } as const;
      };
      const session = token && passportId && readLifecycleContactSession({ realm, membershipId, passportId, epoch }, () => read(AUTH_ACCOUNT_VAULT_KEY), () => read(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY));
      check();
      return session ? { available: true, type: contactChangeTypeForRealm(session.realm) } : { available: false, type: null };
    },
  } };
}
