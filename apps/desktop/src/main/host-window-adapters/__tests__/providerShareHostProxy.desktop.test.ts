import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { BrowserWindow, dialog } from 'electron';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createIpcError } from '../../../shared/ipc-errors';
import { PROVIDER_SHARE_IPC } from '../../../shared/providerShare';
import { getDeviceLinkInvokeContext } from '../../device-link/invoke-context';
import { assertTrustedAppRendererEvent } from '../../security/trustedAppRenderer';
import { createProviderShareHostProxyDesktop } from '../providerShareHostProxy.desktop';
import { providerShareRosterCsv } from '../providerShareRosterSaveCore';

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: vi.fn() },
  dialog: { showSaveDialog: vi.fn() },
}));
vi.mock('../../device-link/invoke-context', () => ({ getDeviceLinkInvokeContext: vi.fn(() => null) }));
vi.mock('../../security/trustedAppRenderer', () => ({ assertTrustedAppRendererEvent: vi.fn() }));

const NOW = Date.parse('2026-12-25T01:02:03.004Z');
const OWNER = { dataOwnerId: 'owner-a', ownerGeneration: 3 };
const ROSTER = {
  providerId: 'anthropic', generation: 'share-runtime:1', membership: '[["m-1"]]',
  rows: [{ shareId: 's-1', memberId: 'm-1', displayName: 'Mia', note: '', status: 'active' }],
};
const event = { sender: { id: 7 } } as unknown as IpcMainInvokeEvent;
const parent = { id: 'caller-window' } as unknown as BrowserWindow;
const dirs: string[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.mocked(BrowserWindow.fromWebContents).mockReset().mockReturnValue(parent);
  vi.mocked(dialog.showSaveDialog).mockReset();
  vi.mocked(getDeviceLinkInvokeContext).mockReset().mockReturnValue(null);
  vi.mocked(assertTrustedAppRendererEvent).mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'share-proxy-desktop-'));
  dirs.push(dir);
  const issuedLink = vi.fn(() => true);
  const proxy = createProviderShareHostProxyDesktop({ currentOwner: () => OWNER, issuedLink });
  const call = vi.fn(async (_args: readonly unknown[]) => ROSTER as unknown);
  const document = { signal: new AbortController().signal };
  return {
    dir, issuedLink, call,
    exportRoster: () => proxy.invoke(event, PROVIDER_SHARE_IPC.EXPORT_ROSTER, ['anthropic', OWNER], document, call),
    command: (command: unknown) => proxy.invoke(event, PROVIDER_SHARE_IPC.COMMAND, [command], document, call),
  };
}

it('asks for a CSV path on the calling window and writes the Host roster there', async () => {
  const s = setup();
  const target = join(s.dir, 'members.csv');
  vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: false, filePath: target });
  await expect(s.exportRoster()).resolves.toBeUndefined();
  expect(BrowserWindow.fromWebContents).toHaveBeenCalledWith(event.sender);
  expect(dialog.showSaveDialog).toHaveBeenCalledExactlyOnceWith(parent, {
    defaultPath: 'cindy-member-roster-2026-12-25T01-02-03-004Z.csv', filters: [{ name: 'CSV', extensions: ['csv'] }],
  });
  expect(readFileSync(target, 'utf8')).toBe(providerShareRosterCsv(ROSTER.rows, '2026-12-25T01:02:03.004Z'));
  expect(assertTrustedAppRendererEvent).toHaveBeenCalledWith(event);
  expect(readdirSync(s.dir)).toEqual(['members.csv']);
});

it('treats a cancelled or empty save dialog as nothing saved', async () => {
  const s = setup();
  vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: true, filePath: join(s.dir, 'x.csv') })
    .mockResolvedValueOnce({ canceled: false, filePath: '' });
  await expect(s.exportRoster()).resolves.toBeUndefined();
  await expect(s.exportRoster()).resolves.toBeUndefined();
  expect(s.call).toHaveBeenCalledTimes(2);
  expect(readdirSync(s.dir)).toEqual([]);
});

it('refuses Device Link callers and untrusted windows before the Host is called', async () => {
  const s = setup();
  vi.mocked(getDeviceLinkInvokeContext).mockReturnValue({ controllerDeviceId: 'phone', channel: PROVIDER_SHARE_IPC.COMMAND } as never);
  await expect(s.command({ action: 'create-link', providerId: 'anthropic' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  await expect(s.exportRoster()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  vi.mocked(getDeviceLinkInvokeContext).mockReturnValue(null);
  vi.mocked(assertTrustedAppRendererEvent).mockImplementation(() => { throw createIpcError('PERMISSION_DENIED', 'Untrusted'); });
  await expect(s.command({ action: 'create-link', providerId: 'anthropic' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  await expect(s.exportRoster()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  expect(s.call).not.toHaveBeenCalled();
  expect(s.issuedLink).not.toHaveBeenCalled();
  expect(dialog.showSaveDialog).not.toHaveBeenCalled();
});
