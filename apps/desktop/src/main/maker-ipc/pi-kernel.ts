import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { getPiKernelManager } from '../agent-binaries/index.js';
import { piBinaryUpdateFailureStage } from '../agent-binaries/pi-self-update.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { MAKER_INVOKE } from './channels.js';
import { createPiKernelIpc as createCorePiKernelIpc } from './pi-kernel-core.js';
import type { PiKernelManager } from '../agent-binaries/pi-kernel-manager.js';

/** Desktop adapter: the manifest-aware failure stage stays a Desktop-only dependency. */
export function createPiKernelIpc<Event>(deps: {
  assertSender: (event: Event) => void;
  manager: () => Pick<PiKernelManager, 'state' | 'check' | 'install'>;
}) {
  return createCorePiKernelIpc({ failureStage: piBinaryUpdateFailureStage, ...deps });
}

export function registerPiKernelIpc(): void {
  const handlers = createPiKernelIpc<IpcMainInvokeEvent>({ assertSender: assertTrustedAppRendererEvent, manager: getPiKernelManager });
  // Local machine administration, deliberately not exposed through device-link.
  ipcMain.handle(MAKER_INVOKE.PI_KERNEL_STATE, (event, check) => handlers.state(event, check));
  ipcMain.handle(MAKER_INVOKE.PI_KERNEL_INSTALL, (event, body) => handlers.install(event, body));
}
