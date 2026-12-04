import { onAppSessionInvalidated } from '../appSessionState.js';
import { readDeviceLinkSettings } from '../device-link/settings-store.desktop.js';
import { getMultiboxEnvForWorkingDir } from '../worktree/WorktreeManager.js';
import { getDefaultShellPref } from './terminalPrefsStore.js';
import { getDesktopHostTerminalService } from './terminalService.desktop.js';
import { RemoteTerminalHostService } from './remoteTerminalService.js';

let service: RemoteTerminalHostService | undefined;

/** Desktop singleton for Device Link remote terminal sessions. */
export function getDesktopRemoteTerminalService(): RemoteTerminalHostService;
export function getDesktopRemoteTerminalService(create: false): RemoteTerminalHostService | undefined;
export function getDesktopRemoteTerminalService(create = true): RemoteTerminalHostService | undefined {
  if (!service && create) {
    service = new RemoteTerminalHostService({
      terminalService: getDesktopHostTerminalService(),
      isEnabled: () => {
        const settings = readDeviceLinkSettings();
        return settings.remoteControlEnabled && settings.remoteTerminalEnabled === true;
      },
      isControllerAllowed: (controllerDeviceId) =>
        !readDeviceLinkSettings().revokedControllers.includes(controllerDeviceId),
      getDefaultShellPref,
      getEnvForWorkingDir: getMultiboxEnvForWorkingDir,
    });
    onAppSessionInvalidated(() => service?.closeAll('host-shutdown'));
  }
  return service;
}
