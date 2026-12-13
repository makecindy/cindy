import { linkSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMainInvokeEvent, WebContents } from 'electron';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const electron = vi.hoisted(() => ({ from: vi.fn() }));
vi.mock('electron', () => ({ BrowserWindow: { fromWebContents: electron.from } }));
import { markAppContentWindow } from '../../windowFocusClassifier';
import { isTrustedAppRendererEventForLocation, isTrustedAppRendererWindowForLocation } from '../../security/trustedAppRenderer';
import { throwIpcError } from '../../utils/ipcValidate';
import * as atomic from '../../utils/atomicWriteFile';
import { createBotReadStateIpc, createBotWindowAccess } from '../botReadStateLocalIpc';
import { createBotReadStateStorage } from '../botReadStateStorage';

const location = { devServerUrl: 'http://localhost:5173', packagedRendererFile: '/unused/index.html' };
let root: string;
let main: BrowserWindow;
let secondary: BrowserWindow;
let utility: BrowserWindow;
let owner: { dataOwnerId: string; generation: number };
let roots: ReturnType<typeof vi.fn>;
let currentOwner: ReturnType<typeof vi.fn>;
let access: ReturnType<typeof createBotWindowAccess>;
let storage: ReturnType<typeof createBotReadStateStorage>;
let handler: ReturnType<typeof createBotReadStateIpc>;
function makeWindow(url = 'http://localhost:5173/') {
  const frame = { url, parent: null };
  return { isDestroyed: () => false, webContents: { isDestroyed: () => false, mainFrame: frame } } as unknown as BrowserWindow;
}
const event = (window: BrowserWindow) => ({ sender: window.webContents, senderFrame: window.webContents.mainFrame }) as IpcMainInvokeEvent;
const request = (action: 'snapshot' | 'merge', time = 100) => action === 'snapshot' ? { action, owner: { ...owner } }
  : { action, owner: { ...owner }, positions: [{ identity: { kind: 'group', id: 'room' }, ackAt: time }] };

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'cindy-bot-read-ipc-'));
  owner = { dataOwnerId: 'account-a', generation: 1 };
  main = makeWindow(); secondary = makeWindow(); utility = makeWindow();
  for (const window of [main, secondary, utility]) markAppContentWindow(window);
  const windows = new Map<WebContents, BrowserWindow>([main, secondary, utility].map(window => [window.webContents, window]));
  electron.from.mockImplementation((sender: WebContents) => windows.get(sender) ?? null);
  access = createBotWindowAccess({ mainWindow: () => main, isSecondary: window => window === secondary,
    isTrustedWindow: window => isTrustedAppRendererWindowForLocation(window, location),
    windowFromSender: sender => electron.from(sender),
    assertTrustedSender: incoming => {
      if (!isTrustedAppRendererEventForLocation(incoming, location)) throwIpcError('PERMISSION_DENIED', '测试来源不受信');
    } });
  roots = vi.fn(() => path.join(root, owner.dataOwnerId));
  currentOwner = vi.fn(() => owner);
  storage = createBotReadStateStorage({
    currentOwner, boundaryPending: () => false, ownerRoot: roots,
  });
  handler = createBotReadStateIpc(access.assertSender, storage);
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

const linkDirectory = (target: string, link: string) => symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');

function linkedProfile() {
  const data = path.join(root, 'data');
  const profile = path.join(root, 'profile');
  mkdirSync(data);
  linkDirectory(data, profile);
  roots.mockReturnValue(path.join(profile, 'owners', owner.dataOwnerId, 'bot-read-state'));
  return { data, profile };
}

it('merges and reloads positions through a relocated userData directory', async () => {
  linkedProfile();
  await handler(event(main), request('merge'));
  const reopened = createBotReadStateStorage({ currentOwner, boundaryPending: () => false, ownerRoot: roots });
  const snapshot = await createBotReadStateIpc(access.assertSender, reopened)(event(secondary), request('snapshot'));
  expect(snapshot.positions).toEqual([{ identity: { kind: 'group', id: 'room' }, ackAt: 100 }]);
});

it('pins a relocated profile before a queued merge starts and admits a fresh request after relocation', async () => {
  const { profile } = linkedProfile();
  const other = path.join(root, 'other');
  mkdirSync(other);
  const pending = handler(event(main), request('merge'));
  renameSync(profile, path.join(root, 'previous'));
  linkDirectory(other, profile);
  await expect(pending).rejects.toThrow('Resource root changed');
  expect(readdirSync(other)).toEqual([]);
  await expect(handler(event(main), request('merge'))).resolves.toMatchObject({ revision: 1 });
});

it('rejects hard-linked acknowledgements below a relocated profile', async () => {
  linkedProfile();
  await handler(event(main), request('merge'));
  const directory = roots();
  linkSync(path.join(directory, readdirSync(directory)[0]!), path.join(root, 'alias'));
  await expect(handler(event(main), request('snapshot'))).rejects.toThrow('Unsafe resource path');
  await expect(handler(event(main), request('merge', 200))).rejects.toThrow('Unsafe resource path');
});

it('withholds a committed receipt if publishing redirects the profile', async () => {
  const { data, profile } = linkedProfile();
  const other = path.join(root, 'other');
  mkdirSync(other);
  const guarded = createBotReadStateStorage({ currentOwner, boundaryPending: () => false, ownerRoot: roots,
    publish: () => {
      renameSync(profile, path.join(root, 'previous'));
      linkDirectory(other, profile);
    } });
  await expect(createBotReadStateIpc(access.assertSender, guarded)(event(main), request('merge'))).rejects.toThrow('Resource root changed');
  expect(readdirSync(path.join(data, 'owners', owner.dataOwnerId, 'bot-read-state'))).toHaveLength(1);
  expect(readdirSync(other)).toEqual([]);
});

it.each(['redirect', 'entry', 'target'])('rejects a userData %s change before committing a position', async change => {
  const { data, profile } = linkedProfile();
  const other = path.join(root, 'other');
  mkdirSync(other);
  const publish = vi.fn();
  const guarded = createBotReadStateStorage({ currentOwner, boundaryPending: () => false, ownerRoot: roots, publish,
    beforeWrite: async () => {
      if (change === 'target') {
        renameSync(data, path.join(root, 'previous'));
        mkdirSync(data);
      } else {
        renameSync(profile, path.join(root, 'previous'));
        linkDirectory(change === 'entry' ? data : other, profile);
      }
    } });
  await expect(createBotReadStateIpc(access.assertSender, guarded)(event(main), request('merge'))).rejects.toThrow('Resource root changed');
  expect(readdirSync(root)).toContain('previous');
  expect(readdirSync(data)).toEqual([]);
  expect(readdirSync(other)).toEqual([]);
  expect(publish).not.toHaveBeenCalled();
});

it.each(['owners', 'account', 'state'])('refuses a linked %s below relocated userData', async level => {
  const { profile } = linkedProfile();
  const other = path.join(root, 'other');
  mkdirSync(other);
  const owners = path.join(profile, 'owners');
  const account = path.join(owners, owner.dataOwnerId);
  const link = level === 'owners' ? owners : level === 'account' ? account : path.join(account, 'bot-read-state');
  mkdirSync(path.dirname(link), { recursive: true });
  linkDirectory(other, link);
  await expect(handler(event(main), request('snapshot'))).rejects.toThrow('Unsafe resource path');
  await expect(handler(event(main), request('merge'))).rejects.toThrow('Unsafe resource path');
  expect(readdirSync(other)).toEqual([]);
});

it('shares committed positions through real main/secondary IPC entries', async () => {
  await handler(event(main), request('merge'));
  expect((await handler(event(secondary), request('snapshot'))).positions).toEqual([
    { identity: { kind: 'group', id: 'room' }, ackAt: 100 },
  ]);
  const identity = { kind: 'group', id: 'room' } as const;
  await expect(storage.readPosition(owner, identity)).resolves.toBe(100);
  const restartedStorage = createBotReadStateStorage({ currentOwner, boundaryPending: () => false, ownerRoot: roots });
  const readSync = vi.spyOn(atomic, 'readAtomicFileSync');
  await expect(restartedStorage.readPosition(owner, identity)).resolves.toBe(100);
  expect(readSync).not.toHaveBeenCalled();
  const previous = owner;
  owner = { dataOwnerId: 'account-b', generation: 2 };
  await expect(storage.readPosition(previous, identity)).rejects.toThrow('BOT_READ_OWNER_CHANGED');
  await expect(storage.readPosition(owner, identity)).resolves.toBeUndefined();
});

it('rejects a trusted app-content utility before consulting the owner or disk', () => {
  expect(() => handler(event(utility), request('snapshot'))).toThrow('完整应用窗口');
  expect(currentOwner).not.toHaveBeenCalled();
  expect(roots).not.toHaveBeenCalled();
});

it('rejects child frames and external navigation without modifying the saved position', async () => {
  await handler(event(main), request('merge', 100));
  const child = { ...event(secondary), senderFrame: { url: location.devServerUrl, parent: secondary.webContents.mainFrame } } as unknown as IpcMainInvokeEvent;
  expect(() => handler(child, request('merge', 999))).toThrow('来源不受信');
  Object.assign(secondary.webContents.mainFrame, { url: 'https://untrusted.example/' });
  expect(() => handler(event(secondary), request('snapshot'))).toThrow('来源不受信');
  expect((await handler(event(main), request('snapshot'))).positions[0]?.ackAt).toBe(100);
});

it('uses the same complete-window and current-URL filter for local invalidation recipients', () => {
  expect([main, secondary, utility].filter(access.accepts)).toEqual([main, secondary]);
  Object.assign(secondary.webContents.mainFrame, { url: 'https://untrusted.example/' });
  expect([main, secondary, utility].filter(access.accepts)).toEqual([main]);
  expect(access.accepts(null)).toBe(false);
});
