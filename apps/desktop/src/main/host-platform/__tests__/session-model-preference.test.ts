import type { BrowserWindow, IpcMain, IpcMainEvent } from 'electron';
import { expect, it, vi } from 'vitest';
import type { SessionPreferenceAck, SessionPreferenceReceipt } from '../../../shared/sessionModelPreference';
import { createSessionPreferenceWindow } from '../session-model-preference.desktop';
vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent() {},
  isTrustedAppRendererWindow: () => true,
}));

it('binds each ready and saved acknowledgement to its frame and only consumes a prepared ticket once', async () => {
  const frame = { send: vi.fn() };
  const contents = { mainFrame: frame };
  const window = { isDestroyed: () => false, webContents: contents } as unknown as BrowserWindow;
  const owner = { dataOwnerId: 'a', ownerGeneration: 1 };
  const signal = new AbortController().signal;
  let reply!: (event: Partial<IpcMainEvent>, receipt: SessionPreferenceReceipt, result: SessionPreferenceAck) => void;
  const ipc = { on(_channel: string, listener: typeof reply) { reply = listener; } };
  const handle = createSessionPreferenceWindow(ipc as unknown as IpcMain, () => window, () => owner);
  const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
  const prepare = () => handle({ method: 'preference.prepareSessionModel', owner,
    pref: { sessionId: 'task', agent: 'pi', providerId: 'p', model: 'm', fast: false } }, signal);
  const first = prepare();
  const { receipt } = frame.send.mock.lastCall![1];
  reply({}, receipt, 'failed');
  reply(event, { ...receipt, ticket: 'old' }, 'failed');
  reply(event, receipt, 'ready');
  const ticket = await first;
  const commit = { method: 'preference.applySessionModel', owner, ticket } as const;
  const applied = handle(commit, signal);
  reply(event, receipt, 'failed');
  await expect(applied).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  await expect(handle(commit, signal)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

  const next = prepare();
  const second = frame.send.mock.lastCall![1].receipt;
  reply(event, second, 'ready');
  await next;
  contents.mainFrame = { send: vi.fn() };
  await expect(handle({ ...commit, ticket: second.ticket }, signal)).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
  expect(contents.mainFrame.send).not.toHaveBeenCalled();
});
