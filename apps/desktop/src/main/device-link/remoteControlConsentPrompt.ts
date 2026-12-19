import { onceWebContentsEvent, onWebContentsEvent } from '../webContentsEventHubCore.js';
import { ipcMain, type BrowserWindow, type WebContents } from 'electron';
import {
  DEVICE_LINK_INVOKE,
  DEVICE_LINK_PUSH,
  type RemoteControlConsentPrompt,
} from '../../shared/deviceLinkIpc.js';
import {
  activeOwnerScopeKey,
  isAppSessionBoundaryPending,
  onAppSessionInvalidated,
} from '../appSessionState.js';
import { t } from '../i18n.desktop.js';
import {
  assertTrustedAppRendererEvent,
  isTrustedAppRendererWindow,
} from '../security/trustedAppRenderer.js';
import { WindowConfirmationBridge } from '../windowConfirmationBridge.js';
import { consentDisplayText } from './remoteControlConsent.js';

type Copy = Omit<RemoteControlConsentPrompt, 'requestId'>;
const bridge = new WindowConfirmationBridge<Copy>({
  unavailableMessage: 'Consent window unavailable',
});
const tracked = new WeakSet<WebContents>();

export function registerRemoteControlConsentIpc(): void {
  ipcMain.handle(
    DEVICE_LINK_INVOKE.REMOTE_CONTROL_CONSENT_ANSWER,
    (event, requestId: unknown, confirmed: unknown) => {
      assertTrustedAppRendererEvent(event);
      if (
        typeof requestId !== 'string' ||
        !requestId ||
        requestId.length > 128 ||
        typeof confirmed !== 'boolean'
      ) {
        return false;
      }
      if (isAppSessionBoundaryPending()) return false;
      return bridge.resolve(event.sender.id, requestId, confirmed);
    },
  );
}

export function cancelRemoteControlConsentPrompts(): void {
  bridge.cancelAll();
}

export async function promptRemoteControlConsent(
  parent: BrowserWindow | null,
  device: string,
  purpose: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (
    !parent ||
    parent.isDestroyed() ||
    !isTrustedAppRendererWindow(parent) ||
    signal.aborted ||
    isAppSessionBoundaryPending()
  ) {
    throw new Error('Consent window unavailable');
  }
  const contents = parent.webContents;
  if (typeof contents.isLoadingMainFrame === 'function' && contents.isLoadingMainFrame()) {
    throw new Error('Consent window unavailable');
  }
  if (parent.isMinimized()) parent.restore();
  parent.show();
  parent.focus();
  if (!tracked.has(contents)) {
    tracked.add(contents);
    const cancel = () => bridge.cancelRequester(contents.id);
    parent.on('close', cancel);
    onceWebContentsEvent(contents, 'destroyed', cancel);
    onWebContentsEvent(contents, 'render-process-gone', cancel);
    onWebContentsEvent(contents, 'did-start-navigation', (_event, _url, sameDocument, mainFrame) => {
      if (mainFrame && !sameDocument) cancel();
    });
  }
  const fields: Record<string, string> = {
    device: consentDisplayText(device),
    purpose: consentDisplayText(purpose),
  };
  const copy: Copy = {
    title: t('remoteControlConsent.title'),
    detail: t('remoteControlConsent.detail').replace(
      /\{\{(device|purpose)\}\}/g,
      (_match, key: string) => fields[key]!,
    ),
    confirmText: t('remoteControlConsent.enable'),
    cancelText: t('remoteControlConsent.decline'),
  };
  const owner = activeOwnerScopeKey();
  const current = () =>
    !signal.aborted &&
    !isAppSessionBoundaryPending() &&
    activeOwnerScopeKey() === owner &&
    isTrustedAppRendererWindow(parent);
  const stopSessionWatch = onAppSessionInvalidated(() => bridge.cancelRequester(contents.id));
  try {
    const approved = await bridge.request(
      {
        id: contents.id,
        send: (request) => {
          if (!current()) return false;
          contents.send(DEVICE_LINK_PUSH.REMOTE_CONTROL_CONSENT_REQUEST, request);
          return true;
        },
        dismiss: (requestId) => {
          if (isTrustedAppRendererWindow(parent)) {
            contents.send(DEVICE_LINK_PUSH.REMOTE_CONTROL_CONSENT_DISMISSED, requestId);
          }
        },
      },
      copy,
      { signal },
    );
    return approved && current();
  } finally {
    stopSessionWatch();
  }
}
