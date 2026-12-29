import { realpathSync } from 'node:fs';
import { app, type IpcMainInvokeEvent, type WebContents } from 'electron';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import { isAppSessionBoundaryPending, onAppSessionInvalidated, peekCommittedAppSession } from '../appSessionState.js';
import { isCindyPersonalRuntime } from '../cindy-make/versionRuntimeIdentity.js';
import { matchesLocalAgentService, type LocalAgentServiceStamp } from '../local-agent/settingsCore.js';
import { localAgentDeveloperConnection, localAgentServiceStamp, captureLocalAgentInstallation } from '../local-agent/service.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { getUserDataDir } from '../userDataPath.js';
import { throwIpcError } from '../utils/ipcValidate.js';

type LiveLease = Pick<AdmissionLease, 'profile' | 'assertCurrent'> & {
  assertDeliveryCurrent?(): void;
};

export interface LocalAgentReadAuthority extends LocalAgentServiceStamp {
  readonly sender: WebContents;
  readonly document: object;
  readonly owner: string;
  readonly ownerGeneration: number;
  readonly lease: LiveLease;
  readonly developerWindow: boolean;
}

export interface LocalAgentReadCaller {
  readonly event: IpcMainInvokeEvent;
  readonly original: LocalAgentReadAuthority;
  readonly signal: AbortSignal;
  assertCallerAuthorized(): void;
  registerReplyCheck(check: () => boolean): void;
}

let boundaryRevision = 0;
onAppSessionInvalidated(() => { boundaryRevision++; });

function deny(): never {
  throwIpcError('PERMISSION_DENIED', 'Local agent read unavailable');
}

function matchesProfile(profile: string): boolean {
  try {
    const root = getUserDataDir();
    const desktop = app.getPath('userData');
    return realpathSync.native(root) === profile && (root === desktop || realpathSync.native(desktop) === profile);
  } catch {
    return false;
  }
}

export function createLocalAgentLiveReads(
  current: (senderId: number) => LocalAgentReadAuthority | null,
) {
  function capture(caller: LocalAgentReadCaller, developer: boolean) {
    const { event, original, signal } = caller;
    const { sender, document, owner, ownerGeneration, lease, serviceGeneration, developerWindow } = original;
    const instance = { serviceGeneration, serviceInstance: original.serviceInstance };
    const captured = captureLocalAgentInstallation();
    const frame = event.senderFrame;
    const revision = boundaryRevision;
    if (!sender || !frame || !document || !lease || !owner || !matchesLocalAgentService(localAgentServiceStamp(), instance) || (developer && developerWindow !== true)) deny();
    const senderId = sender.id;
    const profile = lease.profile;
    const packaged = app.isPackaged;
    const personal = isCindyPersonalRuntime();

    function recipient() {
      if (signal.aborted) deny();
      caller.assertCallerAuthorized();
      assertTrustedAppRendererEvent(event);
      const next = current(senderId);
      const session = peekCommittedAppSession();
      if (revision !== boundaryRevision || isAppSessionBoundaryPending() || !session
        || session.dataOwnerId !== owner || session.generation !== ownerGeneration
        || event.sender !== sender || event.senderFrame !== frame || sender.mainFrame !== frame
        || !next || next.sender !== sender || next.document !== document
        || next.owner !== owner || next.ownerGeneration !== ownerGeneration
        || !captured.current() || !matchesLocalAgentService(next, instance)
        || !matchesLocalAgentService(localAgentServiceStamp(), instance) || next.lease !== lease
        || lease.profile !== profile || !matchesProfile(profile)
        || (developer && (next.developerWindow !== true || app.isPackaged !== packaged
          || isCindyPersonalRuntime() !== personal))) deny();
    }
    function delivery() {
      recipient();
      if (lease.assertDeliveryCurrent) lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    }
    recipient();
    lease.assertCurrent();
    caller.registerReplyCheck(() => {
      try { delivery(); return true; } catch { return false; }
    });
    return { delivery, captured };
  }

  return {
    async 'local-agent:connections'(caller: LocalAgentReadCaller) {
      const { delivery, captured } = capture(caller, false);
      const connections = captured.eligible ? await captured.settings.localAgentConnections(delivery) : [];
      delivery();
      return connections;
    },
    async 'local-agent:developer-connection'(caller: LocalAgentReadCaller) {
      const { delivery } = capture(caller, true);
      const result = await localAgentDeveloperConnection(delivery);
      delivery();
      if (!result) deny();
      return result;
    },
  };
}
