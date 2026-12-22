import type { IpcMainInvokeEvent } from 'electron';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../appSessionState.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { currentFileDocument } from '../cindy-files/localFileActionsCore.js';
import { assertAndroidDispatch, createAndroidSettingsActions, type AndroidActionLease, type AndroidAutomationHandlerDeps } from './androidSettingsActionsCore.js';
export { normalizeAndroidStatusResult, type AndroidAutomationHandlerDeps } from './androidSettingsActionsCore.js';
import {
  readAndroidAutomationSettingsState,
  updateAndroidSetting,
} from '../android-automation-settings-store.js';
import { getAndroidStatusSummary, prepareAndroidAdb } from '../mcp-integrations/android.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { MAKER_INVOKE } from './channels.js';
import type { IpcHandlerRegistry } from './ipcHandlerRegistry.js';

const defaultDeps: AndroidAutomationHandlerDeps = {
  getStatusSummary: getAndroidStatusSummary,
  getSettingsState: readAndroidAutomationSettingsState,
  setDefaultDeviceSerial: value => updateAndroidSetting('defaultDeviceSerial', value, assertAndroidDispatch),
  setAdbPathOverride: value => updateAndroidSetting('adbPathOverride', value, assertAndroidDispatch),
  prepareAdb: prepareAndroidAdb,
};

let lifetime = 0;
onAppSessionInvalidated(() => { lifetime++; });

function captureAndroidCaller(raw: unknown): AndroidActionLease {
  const event = raw as IpcMainInvokeEvent;
  if (!event?.sender || !event.senderFrame) throwIpcError('PERMISSION_DENIED', 'Android action requires a calling document');
  assertTrustedAppRendererEvent(event);
  const document = currentFileDocument(event.sender);
  const owner = activeOwnerScopeKey();
  const generation = lifetime;
  const assertDelivery = () => {
    if (!document || currentFileDocument(event.sender) !== document || isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner)
      throwIpcError('PRECONDITION_FAILED', 'Android action caller changed');
  };
  return { assertDelivery, assertCurrent() {
    assertDelivery();
    if (generation !== lifetime) throwIpcError('PRECONDITION_FAILED', 'Android action expired');
  } };
}

export function registerAndroidAutomationHandlers(
  registry: IpcHandlerRegistry,
  deps: Partial<AndroidAutomationHandlerDeps> = {},
  capture = captureAndroidCaller,
): void {
  const ports = { ...defaultDeps, ...deps };
  const actions = createAndroidSettingsActions(ports);
  const handle = (channel: string, action: (event: unknown, input: unknown) => unknown) => {
    registry.handle(channel, async (event, input) => {
      try { return await action(event, input); }
      catch (error) {
        if (error && typeof error === 'object' && 'code' in error) throw error;
        throwIpcError('INTERNAL', error instanceof Error ? error.message : String(error));
      }
    });
  };
  handle(MAKER_INVOKE.ANDROID_STATUS, event => actions.status(capture(event)));
  handle(MAKER_INVOKE.ANDROID_PREPARE_ADB, event => actions.prepare(capture(event)));
  handle(MAKER_INVOKE.ANDROID_GET_CONFIG, () => ports.getSettingsState());
  handle(MAKER_INVOKE.ANDROID_SET_DEFAULT_DEVICE, (event, payload) => actions.configure(() => capture(event), 'defaultDeviceSerial', payload));
  handle(MAKER_INVOKE.ANDROID_SET_ADB_PATH, (event, payload) => actions.configure(() => capture(event), 'adbPathOverride', payload));
}
