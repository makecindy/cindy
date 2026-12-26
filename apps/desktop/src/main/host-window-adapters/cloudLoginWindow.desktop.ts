import { shell, type IpcMainInvokeEvent, type WebContents } from 'electron';
import * as authManager from '../authManager.js';
import { isAppSessionBoundaryPending } from '../appSessionState.js';
import { getClientEndpointForRealm } from '../clientEndpointsService.js';
import type { CloudLoginWindow } from '../cloud-settings-client/login-window.js';
import type { CloudInstanceLoginView } from '../../shared/cloudInstanceLogin.js';
import { CLOUD_LOGIN_WINDOW, type CloudLoginWindowState } from '../../shared/cloudLoginWindow.js';
import { createIpcError } from '../../shared/ipc-errors.js';
import {
  createHostCloudLoginWindowCoordinator,
  isHostCloudLoginChannel,
  type HostCloudLoginChannel,
  type HostCloudLoginDocument,
  type HostCloudLoginOpenReply,
  type HostCloudLoginStepReply,
} from './hostCloudLoginWindowCore.js';

export { isHostCloudLoginChannel };

export type HostCloudLoginCall = (
  channel: HostCloudLoginChannel,
  body: unknown,
  document: HostCloudLoginDocument,
) => Promise<unknown>;

export interface HostCloudLoginRuntimeHooks {
  ownerKey(): string | undefined;
  onManager(manager: CloudLoginWindow): void;
  onRetired(): void;
  onDispose(): void;
}

interface AttachedBridge {
  readonly coordinator: ReturnType<typeof createHostCloudLoginWindowCoordinator<WebContents>>;
  setCall(call: HostCloudLoginCall): void;
}

let attached: AttachedBridge | null = null;

function readHostCloudOwnerKey(): string | undefined {
  const state = authManager.getAuthState();
  if (
    isAppSessionBoundaryPending() ||
    state.ownerBoundaryPending ||
    state.mode !== 'cloud' ||
    !state.isAuthenticated ||
    !state.dataOwnerId
  ) {
    return undefined;
  }
  return JSON.stringify([state.dataOwnerId, state.ownerGeneration, authManager.getActiveAuthRealm()]);
}

function readExpectedAuthOrigin(): string | null {
  try {
    const raw = getClientEndpointForRealm(authManager.getActiveAuthRealm(), 'authApiBaseUrl');
    if (!raw) return null;
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password ? parsed.origin : null;
  } catch {
    return null;
  }
}

export function createHostCloudLoginRuntimeHooks(
  isOpenSender: (sender: WebContents) => boolean,
): HostCloudLoginRuntimeHooks {
  return {
    ownerKey: readHostCloudOwnerKey,
    onManager(manager: CloudLoginWindow) {
      let activeCall: HostCloudLoginCall | null = null;
      const requireCall = (): HostCloudLoginCall => {
        if (!activeCall) throw createIpcError('CLOUD_SETTINGS_UNAVAILABLE', 'Cloud login Host proxy unavailable');
        return activeCall;
      };
      const coordinator = createHostCloudLoginWindowCoordinator<WebContents>({
        manager,
        isOpenSender,
        readOwner() {
          const state = authManager.getAuthState();
          if (state.mode !== 'cloud' || !state.isAuthenticated || !state.dataOwnerId) return null;
          return {
            dataOwnerId: state.dataOwnerId,
            ownerGeneration: state.ownerGeneration,
            realm: authManager.getActiveAuthRealm(),
          };
        },
        boundaryPending: () => isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending === true,
        expectedAuthOrigin: readExpectedAuthOrigin,
        openExternal: url => shell.openExternal(url),
        invokeOpen: (input, doc) => requireCall()(CLOUD_LOGIN_WINDOW.open, input, doc) as Promise<HostCloudLoginOpenReply>,
        invokeReady: (input, doc) => requireCall()(CLOUD_LOGIN_WINDOW.ready, input, doc) as Promise<CloudLoginWindowState>,
        invokeStart: (input, doc) => requireCall()(CLOUD_LOGIN_WINDOW.start, input, doc) as Promise<CloudInstanceLoginView>,
        invokeDispatch: (input, doc) => requireCall()(CLOUD_LOGIN_WINDOW.dispatch, input, doc) as Promise<HostCloudLoginStepReply>,
        invokePoll: (input, doc) => requireCall()(CLOUD_LOGIN_WINDOW.poll, input, doc) as Promise<HostCloudLoginStepReply>,
        invokeEnd: (input, doc) => requireCall()(CLOUD_LOGIN_WINDOW.end, input, doc) as Promise<void>,
        invokeClose: (input, doc) => requireCall()(CLOUD_LOGIN_WINDOW.close, input, doc) as Promise<void>,
      });
      attached = {
        coordinator,
        setCall(call) { activeCall = call; },
      };
    },
    onRetired() {
      attached?.coordinator.onWindowRetired();
    },
    onDispose() {
      attached?.coordinator.onWindowRetired();
      attached = null;
    },
  };
}

export function invokeHostCloudLoginWindow(
  event: IpcMainInvokeEvent,
  channel: HostCloudLoginChannel,
  args: readonly unknown[],
  document: HostCloudLoginDocument,
  call: HostCloudLoginCall,
): Promise<unknown> {
  if (!attached) {
    throw createIpcError('CLOUD_SETTINGS_UNAVAILABLE', 'Cloud login window is unavailable');
  }
  attached.setCall(call);
  return attached.coordinator.invokeChannel(channel, event.sender, args, document);
}
