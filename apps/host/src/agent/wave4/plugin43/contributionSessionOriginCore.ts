import { getDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import { createContributionDeviceOrigins, type ContributionDeviceCaller, type ContributionDeviceOriginPorts } from './contributionDeviceOriginCore.js';

export interface ContributionSessionCaller {
  readonly sessionId: string;
  readonly sessionInstanceId: string;
  current(): boolean;
  assert(): Promise<void>;
  assertAccepted(): Promise<void>;
}

export interface ContributionSessionConfirmation {
  readonly preparedId: string;
  readonly ghostId: string;
  readonly version: string;
  readonly sha256: string;
}

const SESSION_KEY = /^[A-Za-z0-9._:-]{1,256}$/;

export function contributionSessionKey(caller: Pick<ContributionSessionCaller, 'sessionId' | 'sessionInstanceId'>): string {
  if (!SESSION_KEY.test(caller.sessionId) || !SESSION_KEY.test(caller.sessionInstanceId))
    throwIpcError('PERMISSION_DENIED', 'A current account task is required');
  return `session\u0000${caller.sessionId}\u0000${caller.sessionInstanceId}`;
}

export function createContributionSessionOrigins(ports: Omit<ContributionDeviceOriginPorts, 'assertSource'>) {
  const callers = new WeakMap<ContributionDeviceCaller, string>();
  const origins = createContributionDeviceOrigins({
    ...ports,
    assertSource(caller) {
      const key = callers.get(caller);
      if (!key || getDeviceLinkInvokeContext() || caller.peer !== key || !caller.current())
        throwIpcError('PERMISSION_DENIED', 'A current account task is required');
    },
  });
  function bind(session: ContributionSessionCaller, reading = false): ContributionDeviceCaller {
    const key = (reading ? 'read\u0000' : '') + contributionSessionKey(session);
    const live = () => {
      try { return session.current(); }
      catch { return false; }
    };
    const caller: ContributionDeviceCaller = { peer: key, current: live, visible: live };
    callers.set(caller, key);
    return caller;
  }
  return { ...origins, bind };
}
