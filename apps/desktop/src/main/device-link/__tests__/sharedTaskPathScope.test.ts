import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sharedTaskGuestPeer, type InvokePayload } from '@cindy/device-link';
import { getSensitiveMediaBlocklist } from '@cindy/file-browser-core';

const world = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, args: unknown) => Promise<unknown>>(),
  workingDir: '', messages: [] as unknown[], ownerId: 'owner-a', profile: '',
}));
const home = vi.hoisted(() => {
  const { mkdtempSync: make, realpathSync: real } = process.getBuiltinModule('node:fs');
  const { tmpdir } = process.getBuiltinModule('node:os');
  const { join } = process.getBuiltinModule('node:path');
  return real(make(join(tmpdir(), 'guest-scope-home-')));
});
const canLinkFile = vi.hoisted(() => {
  const { rmSync, symlinkSync, writeFileSync } = process.getBuiltinModule('node:fs');
  const target = process.getBuiltinModule('node:path').join(home, 'link-probe');
  try {
    writeFileSync(target, 'probe');
    symlinkSync(target, target + '-link', 'file');
    return true;
  } catch {
    return false;
  } finally {
    for (const file of [target, target + '-link']) rmSync(file, { force: true });
  }
});

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => home, default: { ...actual, homedir: () => home } };
});
vi.mock('electron', () => ({
  app: { once: vi.fn(), on: vi.fn(), getPath: (name: string) => name === 'userData' ? world.profile : home, getAppPath: () => home, getVersion: () => 'test' },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
  ipcMain: { handle: (channel: string, run: never) => world.handlers.set(channel, run) },
  utilityProcess: { fork: vi.fn() },
}));
vi.mock('../../appSessionState.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../appSessionState.js')>(),
  getActiveAppSession: () => ({ activeMode: 'cloud', dataOwnerId: world.ownerId, generation: 1 }),
}));
vi.mock('../../localDb/sessionFsSnapshot.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../localDb/sessionFsSnapshot.js')>(),
  getSessionFsSnapshot: async () => ({ workingDir: world.workingDir, remoteHostId: null }),
}));
vi.mock('../../localDb/client/current.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../localDb/client/current.js')>(),
  getDbClient: () => ({
    query: async () => world.messages,
    drizzle: { selectDistinct: () => ({ from: () => ({ where: async () => [] }) }) },
  }),
}));
vi.mock('../remote-workdir-guard.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../remote-workdir-guard.js')>(),
  checkRemoteWorkingDir: async () => ({ allowed: true, source: 'filesystem' }),
}));

import { dataOwnerStorageKey } from '../../dataOwnerPath.js';
import { registerFileBrowserDeviceOp } from '../../file-browser/device-op.js';
import { configureAppDataDir, configureUserDataDir } from '../../userDataPath.js';
import { runDeviceLinkInvokeContext } from '../invoke-context.js';
import { resolveAuthorizedMedia } from '../mediaFetch.desktop.js';
import { assertSharedTaskInvoke, captureSharedTaskPush, setSharedTaskDispatchHost, type SharedTaskPeerCapture } from '../sharedTaskDispatch.js';
import { admitSharedTaskFsWatchTopics } from '../sharedTaskFileAccess.js';
import type { SharedTaskHost } from '../sharedTaskHost.js';
import * as subscriptions from '../subscriptions.js';

const FILES = 'file-browser:remote-op';
const MARK = 'synthetic-marker';
const guestPeer = sharedTaskGuestPeer('share', 'member', 'guest-device');
const guest: SharedTaskPeerCapture = {
  author: { sharedTaskId: 'share', sessionId: 'task', memberId: 'member', accountId: 'guest', displayName: 'Guest' },
  isCurrent: () => true, authorize: () => true,
};
const appData = process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support')
  : process.platform === 'win32' ? path.join(home, 'AppData', 'Roaming') : path.join(home, '.config');
const profile = path.join(appData, 'CindyGlobal');
const rel = (file: string) => path.relative(home, file).split(path.sep).join('/');
const ssh = path.join(home, '.ssh');
const mine = path.join(profile, 'owners', dataOwnerStorageKey('owner-a'));
const kept = [path.join(profile, 'data.txt'), path.join(appData, 'Cindy', 'state.json'), path.join(ssh, 'config'), path.join(appData, 'CindyClient', 'one', 'state.json')];

async function put(file: string, text = MARK) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
  return file;
}
const asOwner = (request: object) => runDeviceLinkInvokeContext(
  { controllerDeviceId: 'own-phone', channel: FILES }, () => world.handlers.get(FILES)!({}, { workdir: world.workingDir, ...request }));
async function asGuest(request: object) {
  const args = { workdir: world.workingDir, ...request };
  const payload = { channel: FILES, args: [args] } as InvokePayload;
  assertSharedTaskInvoke(guest, payload);
  return runDeviceLinkInvokeContext({ controllerDeviceId: guestPeer, channel: FILES, sharedTask: guest },
    () => world.handlers.get(FILES)!({}, args));
}
const linkFolder = (target: string, link: string) => fs.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
const answer = (run: Promise<unknown>) => run.then(value => JSON.stringify(value), error => 'rejected ' + String(error));
const fetchAs = (sharedTask: SharedTaskPeerCapture | undefined, file: string) => runDeviceLinkInvokeContext(
  { controllerDeviceId: guestPeer, channel: 'device-link:media:fetch', sharedTask },
  () => resolveAuthorizedMedia({ url: 'xdt-file://open?path=' + encodeURIComponent(file) }));

beforeEach(async () => {
  configureAppDataDir(appData);
  configureUserDataDir(profile);
  world.workingDir = home;
  world.ownerId = 'owner-a';
  world.messages = [];
  world.profile = profile;
  registerFileBrowserDeviceOp();
  expect(getSensitiveMediaBlocklist()).toContain(ssh);
  setSharedTaskDispatchHost({ capturePeer: () => guest, peerStatus: () => 'available' } as unknown as SharedTaskHost);
  for (const file of kept) await put(file);
  await put(path.join(home, 'notes', 'plan.md'));
});
afterEach(async () => {
  subscriptions.unsubscribe(guestPeer, ['fs-watch:' + world.workingDir]);
  setSharedTaskDispatchHost(null);
  for (const name of await fs.readdir(home)) await fs.rm(path.join(home, name), { recursive: true, force: true });
});

describe('guest file scope', () => {
  it.each(kept.map((file, index) => [index, rel(file)] as const))('keeps place %i out of reach for guests and unchanged for own devices', async (_index, relPath) => {
    for (const op of ['readFile', 'stat', 'fileUrl', 'thumbnail']) {
      expect(await answer(asGuest({ op, relPath }))).toContain('PERMISSION_DENIED');
    }
    expect(await answer(asGuest({ op: 'listDir', relPath: path.posix.dirname(relPath) }))).toContain('PERMISSION_DENIED');
    expect(await answer(asOwner({ op: 'readFile', relPath }))).toContain(MARK);
  });

  it('refuses changes to kept places and to the folders that hold them', async () => {
    const top = rel(appData).split('/')[0]!;
    for (const request of [
      { op: 'writeFile', relPath: rel(kept[0]!), content: 'x' },
      { op: 'createFile', relPath: rel(ssh) + '/authorized_keys' },
      { op: 'createFolder', relPath: rel(profile) + '/extra' },
      { op: 'renameEntry', fromRel: rel(kept[0]!), toRel: 'notes/copy.md' },
      { op: 'renameEntry', fromRel: 'notes/plan.md', toRel: rel(ssh) + '/config' },
      { op: 'renameEntry', fromRel: top, toRel: 'moved' },
      { op: 'deleteEntry', relPath: rel(ssh) },
      { op: 'deleteEntry', relPath: top },
    ]) expect(await answer(asGuest(request)), JSON.stringify(request)).toContain('PERMISSION_DENIED');
    for (const file of kept) expect(await fs.readFile(file, 'utf8')).toBe(MARK);
    expect(await answer(asGuest({ op: 'writeFile', relPath: 'notes/plan.md', content: 'edited' }))).toContain('"ok":true');
    expect(await answer(asGuest({ op: 'renameEntry', fromRel: 'notes/plan.md', toRel: 'notes/done.md' }))).toContain('"ok":true');
    expect(await answer(asGuest({ op: 'deleteEntry', relPath: 'notes/done.md' }))).toContain('"ok":true');
  });

  it('leaves kept places out of lists, searches and totals for guests only', async () => {
    const list = (request: object, as = asGuest) => as(request) as Promise<Array<{ name: string }>>;
    const names = async (request: object, as = asGuest) => (await list(request, as)).map(entry => entry.name);
    expect(await names({ op: 'listDir', relPath: '', includeIgnored: true })).not.toContain('.ssh');
    expect(await names({ op: 'listDir', relPath: '', includeIgnored: true }, asOwner)).toContain('.ssh');
    expect(await names({ op: 'listDir', relPath: rel(appData) })).toEqual([]);
    expect(await names({ op: 'listDir', relPath: rel(appData), maxEntries: 1 })).toEqual([]);
    const all = await asGuest({ op: 'listAllFiles' }) as { files: string[]; error?: string };
    expect(all.error).toBeUndefined();
    expect(all.files).toEqual(['notes/plan.md']);
    const found = await asGuest({ op: 'searchCollect', query: MARK }) as { matches: Array<{ relPath: string }> };
    expect(found).toMatchObject({ totalMatches: 1, totalFiles: 1 });
    expect(found.matches.map(match => match.relPath)).toEqual(['notes/plan.md']);
    const owned = await asOwner({ op: 'searchCollect', query: MARK }) as { totalFiles: number };
    expect(owned.totalFiles).toBeGreaterThan(1);
  });

  it('treats other spellings of a kept name as the same place', async ctx => {
    if (process.platform !== 'darwin' && process.platform !== 'win32') return ctx.skip();
    await fs.rm(ssh, { recursive: true });
    for (const name of ['.SSH', ...(process.platform === 'darwin' ? ['.\u017fsh'] : ['.ssh.', '.ssh::$INDEX_ALLOCATION'])]) {
      expect(await answer(asGuest({ op: 'createFolder', relPath: name })), name).toContain('PERMISSION_DENIED');
      expect(await answer(asGuest({ op: 'createFile', relPath: name + '/config' })), name).toContain('PERMISSION_DENIED');
    }
    expect(await answer(asGuest({ op: 'createFolder', relPath: '.sshd' }))).toContain('"ok":true');
  });

  it('judges a link by where it leads', async () => {
    await linkFolder(ssh, path.join(home, 'notes', 'keys'));
    if (canLinkFile) await fs.symlink(kept[0]!, path.join(home, 'notes', 'data.md'), 'file');
    for (const relPath of ['notes/keys/config', ...(canLinkFile ? ['notes/data.md'] : [])]) {
      expect(await answer(asGuest({ op: 'readFile', relPath }))).toContain('PERMISSION_DENIED');
      expect(await answer(fetchAs(guest, path.join(home, relPath)))).toContain('rejected');
    }
    expect(await answer(asGuest({ op: 'deleteEntry', relPath: 'notes/keys' }))).toContain('PERMISSION_DENIED');
    expect(await answer(asGuest({ op: 'listDir', relPath: 'notes' }))).not.toContain('keys');
    expect(await answer(asOwner({ op: 'listDir', relPath: 'notes' }))).toContain('keys');
  });

  it('keeps a profile that is itself a link in place', async () => {
    const legacy = path.join(appData, 'Cindy');
    const moved = path.join(home, 'notes', 'moved');
    await fs.rename(legacy, moved);
    await linkFolder(moved, legacy);
    expect(await answer(asGuest({ op: 'readFile', relPath: 'notes/moved/state.json' }))).toContain('PERMISSION_DENIED');
    for (const relPath of ['notes', rel(legacy), rel(appData)]) {
      expect(await answer(asGuest({ op: 'deleteEntry', relPath })), relPath).toContain('PERMISSION_DENIED');
    }
  });

  it('follows a kept place that becomes a link while the app is running', async () => {
    const moved = path.join(home, 'notes', 'moved');
    await fs.rename(ssh, moved);
    await linkFolder(moved, ssh);
    expect(await answer(asGuest({ op: 'readFile', relPath: 'notes/moved/config' }))).toContain('PERMISSION_DENIED');
    expect(await answer(asGuest({ op: 'listDir', relPath: 'notes' }))).not.toContain('moved');
    expect(await answer(asGuest({ op: 'readFile', relPath: 'notes/plan.md' }))).toContain(MARK);
  });

  it.each([
    ['dialogues', path.join(mine, 'dialogues', '2026-12-27', 'task')],
    ['bot', path.join(mine, 'bots', 'bot-1', 'workspace')],
    ['group', path.join(mine, 'bot-groups', 'group-1', 'files')],
    ['im', path.join(profile, 'im-working-dir', 'chat')],
    ['chat', path.join(profile, 'chat-workspaces', 'room')],
    ['moved', path.join(mine, 'task-copies', 'project-abc')],
  ])('keeps a %s workspace inside the profile usable without opening the rest', async (_kind, workspace) => {
    world.workingDir = workspace;
    await put(path.join(workspace, 'report.md'));
    expect(await answer(asGuest({ op: 'readFile', relPath: 'report.md' }))).toContain(MARK);
    expect(await answer(asGuest({ op: 'listDir', relPath: '' }))).toContain('report.md');
    expect(await asGuest({ op: 'listAllFiles' })).toMatchObject({ files: ['report.md'] });
    expect(await answer(asGuest({ op: 'writeFile', relPath: 'report.md', content: 'edited' }))).toContain('"ok":true');
    await expect(fetchAs(guest, path.join(workspace, 'report.md'))).resolves.toMatchObject({ absPath: path.join(workspace, 'report.md') });
    await expect(fetchAs(guest, kept[0]!)).rejects.toThrow('PERMISSION_DENIED');
    world.messages = [{ rowid: 1, role: 'assistant', content: JSON.stringify({ text: 'See `' + kept[0] + '`' }), agentMeta: null, toolUseId: null, createdAt: 1 }];
    await expect(fetchAs(guest, kept[0]!)).rejects.toThrow('PERMISSION_DENIED');
    const topic = 'fs-watch:' + workspace;
    expect([...(await admitSharedTaskFsWatchTopics(guest, [topic])).verified]).toEqual([topic]);
    subscriptions.subscribe(guestPeer, [topic] as never);
    expect(captureSharedTaskPush(guestPeer, 'maker:file-browser:event', { workdir: workspace, type: 'change', relPath: 'report.md' })?.()).toBe(true);
  });

  it('refuses profile folders that are not a workspace of the signed-in account', async () => {
    const other = path.join(profile, 'owners', dataOwnerStorageKey('owner-b'), 'dialogues', '2026-12-27', 'task');
    for (const folder of [other, profile, path.join(mine, 'bots', 'bot-1'), path.join(mine, 'task-copies', 'records'), ssh]) {
      world.workingDir = folder;
      await put(path.join(folder, 'report.md'));
      expect(await answer(asGuest({ op: 'readFile', relPath: 'report.md' })), folder).toContain('PERMISSION_DENIED');
      expect(await answer(asGuest({ op: 'listDir', relPath: '' })), folder).toContain('PERMISSION_DENIED');
    }
  });

  it('serves kept files only as real attachments or deliveries of the task', async () => {
    const attached = await put(path.join(mine, 'attachments', 'photo.png'));
    const said = (role: string, content: unknown, more: object = {}) => [{ rowid: 1, role, content: JSON.stringify(content), agentMeta: null, toolUseId: null, createdAt: 1, ...more }];
    await expect(fetchAs(guest, attached)).rejects.toThrow('PERMISSION_DENIED');
    world.messages = said('assistant', { text: 'See `' + attached + '`' });
    await expect(fetchAs(guest, attached)).rejects.toThrow('PERMISSION_DENIED');
    world.messages = said('user', { files: [{ path: attached }] });
    await expect(fetchAs(guest, attached)).resolves.toMatchObject({ absPath: attached });
    world.messages = said('assistant', { text: 'See `' + kept[2] + '`' });
    await expect(fetchAs(guest, kept[2]!)).rejects.toThrow();
    for (const [inside, folder] of [
      [true, path.join(profile, 'cc-agent', 'shared-media', 'task')], [true, path.join(profile, 'hook-attachments', 'task')],
      [true, path.join(mine, 'im-attachments', 'telegram', 'sessions', 'task')],
      [false, path.join(profile, 'cc-agent', 'shared-media', 'other')], [false, path.join(profile, 'cc-agent', 'task')],
      [false, path.join(profile, 'owners', dataOwnerStorageKey('owner-b'), 'im-attachments', 'telegram', 'sessions', 'task')],
    ] as const) {
      const file = await put(path.join(folder, 'spec.pdf'));
      world.messages = [];
      await expect(fetchAs(guest, file), folder).rejects.toThrow('PERMISSION_DENIED');
      world.messages = said('assistant', { text: '[spec](<' + file.split(path.sep).join('/') + '>)' });
      if (inside) await expect(fetchAs(guest, file), folder).resolves.toMatchObject({ absPath: file });
      else await expect(fetchAs(guest, file), folder).rejects.toThrow('PERMISSION_DENIED');
    }
    const stored = await put(path.join(profile, 'cc-agent', 'images', 'task', 'upload.pdf'));
    const byGuest = { agentMeta: JSON.stringify({ sharedTaskAuthor: { memberId: 'member' } }) };
    world.messages = said('user', { files: [{ path: attached }] }, byGuest);
    await expect(fetchAs(guest, attached)).rejects.toThrow('PERMISSION_DENIED');
    world.messages = said('assistant', { files: [{ path: attached }] });
    await expect(fetchAs(guest, attached)).rejects.toThrow('PERMISSION_DENIED');
    world.messages = said('user', { files: [{ path: stored }] }, byGuest);
    await expect(fetchAs(guest, stored)).resolves.toMatchObject({ absPath: stored });
    await expect(fetchAs(undefined, kept[0]!)).resolves.toMatchObject({ absPath: kept[0] });
    await expect(fetchAs(guest, path.join(home, 'notes', 'plan.md'))).resolves.toMatchObject({ absPath: path.join(home, 'notes', 'plan.md') });
  });

  it('sends guests no change notices for kept places', async () => {
    const topic = 'fs-watch:' + home;
    const admitted = await admitSharedTaskFsWatchTopics(guest, [topic]);
    expect([...admitted.verified]).toEqual([topic]);
    subscriptions.subscribe(guestPeer, [topic] as never);
    const heard = (relPath: string) => captureSharedTaskPush(guestPeer, 'maker:file-browser:event', { workdir: home, type: 'change', relPath })?.() === true;
    expect(kept.map(rel).map(heard)).toEqual(kept.map(() => false));
    expect(heard(rel(ssh))).toBe(false);
    expect(heard('notes/plan.md')).toBe(true);
    world.workingDir = profile;
    expect([...(await admitSharedTaskFsWatchTopics(guest, ['fs-watch:' + profile])).verified]).toEqual([]);
    world.workingDir = '~';
    await admitSharedTaskFsWatchTopics(guest, ['fs-watch:~']);
    subscriptions.subscribe(guestPeer, ['fs-watch:~'] as never);
    const heardAtHome = (relPath: string) => captureSharedTaskPush(guestPeer, 'maker:file-browser:event', { workdir: '~', type: 'change', relPath })?.() === true;
    expect([...kept.map(rel), 'notes/plan.md'].map(heardAtHome)).toEqual([...kept.map(() => false), true]);
  });
});
