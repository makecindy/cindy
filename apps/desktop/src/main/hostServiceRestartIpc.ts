import { app, type IpcMainInvokeEvent } from 'electron';

import type { HostServiceRestartMode } from '../shared/windowSlashCommands.js';
import { stripHandoverResultArg } from './attachedWindowDataCopyCore.js';
import {
  isProfileLockFreeSync,
  readEndpointFileSafe,
  requestControlledHostStop,
} from './hostAttachConsistencyCore.js';
import type { EndpointIdentity } from './hostReleaseIdentityCore.js';
import {
  createHostServiceRestart,
  desktopManagedHostTarget,
  type HostServiceRestart,
  type HostServiceRestartOfferInput,
} from './hostServiceRestartCore.js';
import { createLogger } from './logger.js';
import { assertTrustedAppRendererEvent } from './security/trustedAppRenderer.js';
import { throwIpcError } from './utils/ipcValidate.js';

const log = createLogger('host-service-restart');

function isRestartMode(value: unknown): value is HostServiceRestartMode {
  return value === 'if-idle' || value === 'drain';
}

export function reopenDesktopOnNewHost(): void {
  app.relaunch({ args: stripHandoverResultArg(process.argv.slice(1)) });
  app.quit();
}

export interface DesktopHostServiceRestartOptions {
  readonly profile: string;
  readonly endpoint: Pick<EndpointIdentity, 'instanceId' | 'baseUrl' | 'pid'>;
  readonly holdConnectionNotice: () => () => void;
  readonly mayReopen: () => boolean;
  readonly settled: () => void;
}

export function createDesktopHostServiceRestart(options: DesktopHostServiceRestartOptions): HostServiceRestart {
  const { profile, endpoint, holdConnectionNotice, mayReopen, settled } = options;
  return createHostServiceRestart({
    stop: conditions => requestControlledHostStop(profile, endpoint, { upgrade: false, ...conditions }),
    stoppedCleanly: () => readEndpointFileSafe(profile).state === 'absent' && isProfileLockFreeSync(profile),
    mayReopen,
    holdConnectionNotice,
    reopen: reopenDesktopOnNewHost,
    settled,
    log,
  });
}

export function desktopHostServiceRestartFor(
  input: HostServiceRestartOfferInput & Pick<DesktopHostServiceRestartOptions, 'mayReopen' | 'settled'>,
): HostServiceRestart | null {
  const target = desktopManagedHostTarget(input);
  return target ? createDesktopHostServiceRestart({
    ...target, holdConnectionNotice: input.holdConnectionNotice, mayReopen: input.mayReopen, settled: input.settled,
  }) : null;
}

export function hostServiceRestartHandler(restart: HostServiceRestart) {
  return (event: IpcMainInvokeEvent, mode: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (!isRestartMode(mode)) throwIpcError('INVALID_PARAMS', 'mode must be if-idle or drain');
    return restart.run(mode);
  };
}
