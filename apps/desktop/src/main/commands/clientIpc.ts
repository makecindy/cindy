import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { MAKER_INVOKE, MAKER_PUSH } from '../maker-ipc/channels.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { DesktopCommandRegistry } from './registry.js';
import { helpCommand, jumpSessionCommand, reviewCommand } from './windowBuiltins.js';

export function registerClientDesktopCommands(
  ipcMain: Pick<IpcMain, 'handle'>,
  readOwnerStamp: () => DataOwnerPushStamp | null,
  assertTrusted: (event: IpcMainInvokeEvent) => void = assertTrustedAppRendererEvent,
  supportsReview: () => Promise<boolean | null> = async () => false,
): void {
  const registry = new DesktopCommandRegistry();
  const help = helpCommand(() => {});
  registry.register(help);
  registry.register(jumpSessionCommand);
  registry.register(reviewCommand);

  ipcMain.handle(MAKER_INVOKE.LIST_DESKTOP_COMMANDS, async (event, ctx?: { deviceId?: string }) => {
    assertTrusted(event);
    const review = !ctx?.deviceId && await supportsReview();
    return { success: true, reviewPending: review === null, commands: registry.list().filter(cmd => cmd.name !== reviewCommand.name || review) };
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
