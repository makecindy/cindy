import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installMarketSourcePickWindow, invokeMarketSourcePickWindow } from '../marketSourcePickWindowCore.js';

type Event = Parameters<typeof invokeMarketSourcePickWindow>[0];

describe('plugin market folder picker for an attached Desktop', () => {
  let root = '';
  let owner: string | null = 'owner-1';
  const showOpenDialog = vi.fn();
  const call = vi.fn();
  const frame = { parent: null, detached: false, isDestroyed: () => false };
  const sender = { mainFrame: frame as object, isDestroyed: () => false };
  const event = { sender, senderFrame: frame } as unknown as Event;
  const document = () => ({ signal: new AbortController().signal });

  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'market-source-pick-')));
    owner = 'owner-1';
    sender.mainFrame = frame;
    showOpenDialog.mockReset();
    call.mockReset().mockResolvedValue({ name: 'team' });
    const window = { isDestroyed: () => false };
    installMarketSourcePickWindow({ window: () => window as never, owner: () => owner, dialog: { showOpenDialog } });
  });
  afterEach(() => {
    installMarketSourcePickWindow(undefined);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('sends only the chosen folder and its identity, and keeps the renderer reply shape', async () => {
    showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
    await expect(invokeMarketSourcePickWindow(event, document(), [], call)).resolves.toEqual({ canceled: true });
    expect(call).not.toHaveBeenCalled();

    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [root] });
    await expect(invokeMarketSourcePickWindow(event, document(), ['/hint'], call)).resolves.toEqual({ canceled: false, summary: { name: 'team' } });
    expect(showOpenDialog.mock.lastCall?.[1]).toEqual({ properties: ['openDirectory'], defaultPath: '/hint' });
    const { dev, ino } = fs.statSync(root, { bigint: true });
    expect(call).toHaveBeenCalledExactlyOnceWith({ path: root, dev: String(dev), ino: String(ino) });
  });

  it.each([
    ['the account', () => { owner = 'owner-2'; }],
    ['the page', () => { sender.mainFrame = { ...frame }; }],
  ])('writes nothing when %s changes while the dialog is open', async (_what, change) => {
    showOpenDialog.mockImplementationOnce(async () => { change(); return { canceled: false, filePaths: [root] }; });
    await expect(invokeMarketSourcePickWindow(event, document(), [], call)).rejects.toThrow('PERMISSION_DENIED');
    expect(call).not.toHaveBeenCalled();
  });
});
