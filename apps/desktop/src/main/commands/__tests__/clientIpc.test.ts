import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import { expect, it, vi } from 'vitest';
import { registerClientDesktopCommands } from '../clientIpc';

// §3.2 unit: actual client registrar, two synthetic windows and a forged sender id.
// Embedded registry coverage does not prove the client menu or its execution scope.
it('lists only window commands and sends help to the calling window', () => {
  type Listener = Parameters<IpcMain['handle']>[1];
  const handlers = new Map<string, Listener>();
  const ipcMain = { handle: (channel: string, listener: Listener) =>
    handlers.set(channel, listener) } as unknown as IpcMain;
  const send = vi.fn();
  const trusted = { sender: { id: 1, send } } as unknown as IpcMainInvokeEvent;
  const other = { sender: { id: 2, send: vi.fn() } } as unknown as IpcMainInvokeEvent;
  const ownerStamp = { dataOwnerId: 'fixture-owner', ownerGeneration: 1 };
  registerClientDesktopCommands(ipcMain, () => ownerStamp, (event) => {
    if (event !== trusted) throw new Error('untrusted window');
  });
  const list = handlers.get('maker:list-desktop-commands')!;
  const execute = handlers.get('maker:execute-desktop-command')!;
  expect(list(trusted)).toMatchObject({
    success: true,
    commands: [{ kind: 'desktop', name: 'help' }, { kind: 'desktop', name: 'jump-session' }],
  });
  expect(() => list(other)).toThrow('untrusted window');
  expect(() => execute(other, 'help', { sessionId: 'task' })).toThrow('untrusted window');
  expect(() => execute(trusted, 'cmd', { args: 'unused' })).toThrow('[UNSUPPORTED_CAPABILITY]');
  expect(() => execute(trusted, 'jump-session', {})).toThrow('[UNSUPPORTED_CAPABILITY]');
  expect(() => execute(trusted, 'help', {})).toThrow('[INVALID_PARAMS]');
  expect(send).not.toHaveBeenCalled();
  execute(trusted, 'help', { sessionId: 'task', senderWebContentsId: 2 });
  expect(send).toHaveBeenCalledExactlyOnceWith(
    'maker:desktop-command-triggered', { command: 'help', sessionId: 'task', ownerStamp },
  );
  expect(other.sender.send).not.toHaveBeenCalled();
});
