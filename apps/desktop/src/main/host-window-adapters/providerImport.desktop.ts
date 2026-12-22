import { BrowserWindow, dialog, shell } from 'electron';
import { BUILTIN_SECRET_NAMES } from '../../shared/setupMigration.js';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';
import { t } from '../i18n.desktop.js';
import type { confirmInWindow } from '../mainConfirmation.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { installProviderImportWindow } from '../provider-import/providerImportWindowCore.js';

export function installProviderImportDialog(confirm: typeof confirmInWindow) {
  installProviderImportWindow({
    window(event) {
      assertTrustedAppRendererEvent(event);
      return BrowserWindow.fromWebContents(event.sender);
    },
    owner() {
      const { dataOwnerId, ownerGeneration } = getActiveDataOwnerPushStamp();
      return dataOwnerId && !isAppSessionBoundaryPending() ? JSON.stringify([dataOwnerId, ownerGeneration]) : null;
    },
    openAuthorization: url => shell.openExternal(url),
    get dialog() { return dialog; },
    async approve(win, { providerId, action, destination }, signal) {
      const displayName = action === 'replace-key' && Object.hasOwn(BUILTIN_SECRET_NAMES, providerId)
        ? BUILTIN_SECRET_NAMES[providerId] ?? providerId : providerId;
      const message = destination ? t('settings.providers.import.local.confirmDestination')
        : t('settings.providers.import.action.' + action).replace('{{name}}', () => displayName);
      const url = destination ? new URL(destination) : undefined;
      return confirm(win, {
        title: message, message,
        detail: url ? (url.href === url.origin + '/' ? url.origin : url.origin + '\n\n' + url.href) : displayName,
        confirmText: destination ? t('settings.providers.import.local.useSavedCredential') :
          t(action === 'replace-key' ? 'settings.providers.import.replaceKey' : 'settings.providers.import.update'),
        cancelText: t('commonUi.confirmDialog.cancel'),
      }, signal);
    },
  });
}
