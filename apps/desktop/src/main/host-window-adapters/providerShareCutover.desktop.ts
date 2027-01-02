import { BrowserWindow } from 'electron';
import { HOST_IPC_ENTRIES, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { focusMainWindow, getDeepLinkMainWindow, openMainWindowVoiceSettings } from '../deepLink.js';
import { isLegacyProviderShareActive, retireLegacyProviderShareRuntime } from '../device-link/providerShareRuntime.js';
import { t } from '../i18n.desktop.js';
import { isRsbWindowWebContentsId } from '../right-sidebar-window/registry.js';
import { isPrewarmedSecondaryWindow } from '../secondaryWindowRegistry.js';
import { isTrustedAppRendererWindow, isTrustedCindyRendererWindow } from '../security/trustedAppRenderer.js';
import { rememberIssuedClipboardText } from '../textClipboard.js';
import { createM7ProviderShareWindow } from './m7ProviderShareWindow.js';
import { createProviderShareCutover } from './providerShareCutoverCore.js';
import { providerShareDesktopNotify } from './providerShareDesktopNotify.js';
import { createProviderShareHostProxyDesktop } from './providerShareHostProxy.desktop.js';
import { providerShareWindowRole } from './providerShareWindowDispatchCore.js';

export function createProviderShareDesktopCutover(input: { hostClientMode: boolean; currentOwner(): HostIpcOwnerStamp | null }) {
  const notes = createM7ProviderShareWindow();
  return createProviderShareCutover<BrowserWindow, ReturnType<typeof createProviderShareHostProxyDesktop>>({
    hostClientMode: input.hostClientMode,
    entries: HOST_IPC_ENTRIES,
    legacy: { isActive: () => isLegacyProviderShareActive(), retire: () => retireLegacyProviderShareRuntime() },
    currentOwner: () => input.currentOwner(),
    windows: {
      windows: () => BrowserWindow.getAllWindows(),
      role: win => providerShareWindowRole({
        sidebar: isRsbWindowWebContentsId(win.webContents.id),
        trustedApp: isTrustedAppRendererWindow(win),
        trustedRenderer: isTrustedCindyRendererWindow(win),
        prewarmed: isPrewarmedSecondaryWindow(win),
      }),
      focusMain: () => { focusMainWindow(); return getDeepLinkMainWindow(); },
      openProviders: () => openMainWindowVoiceSettings('providers'),
      notify: (title, body, onClick) => { void providerShareDesktopNotify(title, body, onClick); },
      translate: (key, params) => Object.entries(params).reduce((text, [name, value]) => text.replaceAll(`{{${name}}}`, value), t(key)),
      notesChanged: owner => notes.receivedNotesChanged(owner),
      rememberIssued: (text, expiresAt) => rememberIssuedClipboardText(text, expiresAt),
      now: () => Date.now(),
    },
    proxy: ports => createProviderShareHostProxyDesktop(ports),
  });
}
