import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { MAKER_INVOKE, MAKER_PUSH } from '../maker-ipc/channels.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { DesktopCommandRegistry } from './registry.js';
import { helpCommand, jumpSessionCommand } from './windowBuiltins.js';

export function registerClientDesktopCommands(
  ipcMain: IpcMain,
  readOwnerStamp: () => DataOwnerPushStamp | null,
  assertTrusted: (event: IpcMainInvokeEvent) => void = assertTrustedAppRendererEvent,
): void {
  const registry = new DesktopCommandRegistry();
  const help = helpCommand(() => {});
  registry.register(help);
  registry.register(jumpSessionCommand);

  ipcMain.handle(MAKER_INVOKE.LIST_DESKTOP_COMMANDS, (event) => {
    assertTrusted(event);
    return { success: true, commands: registry.list() };
  });

  ipcMain.handle(MAKER_INVOKE.EXECUTE_DESKTOP_COMMAND, (event, name: unknown, ctx: unknown) => {
    assertTrusted(event);
    if (name !== help.name)
      throwIpcError('UNSUPPORTED_CAPABILITY', 'This command has no main process execution in client mode');
    const sessionId = (ctx as { sessionId?: unknown } | null)?.sessionId;
    if (typeof sessionId !== 'string' || !sessionId.trim())
      throwIpcError('INVALID_PARAMS', 'sessionId required');
    const ownerStamp = readOwnerStamp();
    if (!ownerStamp) throwIpcError('OWNER_CHANGED', 'Active account changed');
    event.sender.send(MAKER_PUSH.DESKTOP_COMMAND_TRIGGERED, { command: help.name, sessionId, ownerStamp });
  });
}
