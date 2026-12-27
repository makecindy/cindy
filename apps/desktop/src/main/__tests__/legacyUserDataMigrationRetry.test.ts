import { existsSync, mkdirSync, mkdtempSync, promises, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { createOwnerEnsureCoordinator } from '../localDb/ipc/ownerEnsureCoordinator.js';

type State = { phase: string | null; stage?: string | null; startsEmpty?: boolean };
type Handler = (event: unknown, ...args: unknown[]) => unknown;

const host = vi.hoisted(() => ({
  userData: '',
  warn: vi.fn(),
  sent: [] as Array<{ phase: string; startsEmpty?: boolean }>,
  handlers: new Map<string, unknown>(),
  endSession: () => {},
  frame: {},
  windows: [] as unknown[],
}));

vi.mock('electron', () => ({
  app: { isPackaged: true, getPath: () => host.userData },
  BrowserWindow: { getAllWindows: () => host.windows, fromWebContents: () => host.windows[0] },
  ipcMain: { handle: (channel: string, handler: unknown) => host.handlers.set(channel, handler) },
}));
vi.mock('../../shared/brandRegion.js', () => ({ CURRENT_CINDY_REGION: 'cn' }));
vi.mock('@cindy/maker-shared/brand-identity', () => ({
  BRAND_IDENTITY: { dbFilePrefix: 'current', legacyDbFilePrefixes: ['old'] },
  legacyBrandUserDataDirNames: () => ['legacy'],
}));
vi.mock('../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: host.warn, error: vi.fn() }),
  maskPath: (file: string) => file,
}));
vi.mock('../appSessionState.js', () => ({
  onAppSessionInvalidated: (listener: () => void) => { host.endSession = listener; },
}));
vi.mock('../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: () => {},
  isTrustedAppRendererWindow: () => true,
}));
vi.mock('../webContentsEventHubCore.js', () => ({ subscribeWebContentsEvents: () => () => {} }));

const { registerLegacyMigrationIpc, runLegacyUserDataMigrationForUser } = await import('../legacyUserDataMigration.js');
registerLegacyMigrationIpc();

let root = '';
let source = '';
let target = '';
let marker = '';
let opened = 0;
let ensure: ReturnType<typeof createOwnerEnsureCoordinator>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'legacy-retry-'));
  host.userData = join(root, 'current');
  host.sent.length = 0;
  host.warn.mockClear();
  host.windows = [{
    webContents: { mainFrame: host.frame, send: (_channel: string, state: { phase: string }) => host.sent.push(state) },
  }];
  source = join(root, 'legacy', 'old-u1.db');
  target = join(host.userData, 'current-u1.db');
  marker = join(host.userData, 'mToc');
  opened = 0;
  mkdirSync(host.userData);
  mkdirSync(join(root, 'legacy'));
  openDb(source, 'old history');
  ensure = createOwnerEnsureCoordinator({
    isOwnerCurrent: () => true,
    discardReadyOwner: vi.fn(),
    beforeEnsureReady: async (id) => { await runLegacyUserDataMigrationForUser(id); },
    ensureReady: async (id) => {
      opened += 1;
      openDb(join(host.userData, `current-${id}.db`));
      return { ready: true };
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function openDb(file: string, title?: string): string[] {
  const db = new Database(file);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS sessions(title TEXT)');
    if (title) db.prepare('INSERT INTO sessions VALUES (?)').run(title);
    return db.prepare('SELECT title FROM sessions').pluck().all() as string[];
  } finally {
    db.close();
  }
}

function addLegacyFile(name: string, content: string): string {
  const file = join(root, 'legacy', name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return join(host.userData, name);
}

const invoke = (channel: string, ...args: unknown[]) =>
  (host.handlers.get(channel) as Handler)({ senderFrame: host.frame, sender: {} }, ...args);
const state = () => invoke('legacy-migration:get-state') as State;
const answer = (choice?: string) => invoke('legacy-migration:confirm', choice);
const waitFor = (phase: string) => vi.waitFor(() => expect(state().phase).toBe(phase));
const files = () => readdirSync(host.userData).sort();
const failure = (code: string) => Object.assign(new Error(code), { code });

function failOnce(method: 'copyFile' | 'rename' | 'access' | 'readdir', match: (file: string) => boolean, code = 'EACCES') {
  const real = (promises[method] as unknown as (...args: unknown[]) => Promise<unknown>).bind(promises);
  let failed = false;
  vi.spyOn(promises, method as 'copyFile').mockImplementation((async (...args: unknown[]) => {
    const file = String(args[method === 'copyFile' || method === 'rename' ? 1 : 0]);
    if (!failed && match(file)) {
      failed = true;
      throw failure(code);
    }
    return real(...args);
  }) as never);
}

it('waits in the dialog without creating a database, then migrates on retry', async () => {
  const before = readFileSync(source);
  failOnce('copyFile', (file) => file.startsWith(target), 'EBUSY');
  const ready = ensure('u1');
  await waitFor('confirm');
  answer();
  await waitFor('failed');
  expect(state().startsEmpty).toBe(true);
  expect(files()).toEqual(['mToc-unfinished-u1.json']);
  expect(opened).toBe(0);

  const accessSpy = vi.spyOn(promises, 'access');
  const accessCallsBeforeLateClick = accessSpy.mock.calls.length;
  const copyCallsBeforeLateClick = vi.mocked(promises.copyFile).mock.calls.length;
  const sentBeforeLateClick = host.sent.length;
  let settled = false;
  void ready.then(() => { settled = true; });
  answer();
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(state().phase).toBe('failed');
  expect(host.sent.length).toBe(sentBeforeLateClick);
  expect(accessSpy.mock.calls.length).toBe(accessCallsBeforeLateClick);
  expect(vi.mocked(promises.copyFile).mock.calls.length).toBe(copyCallsBeforeLateClick);
  expect(settled).toBe(false);
  expect(opened).toBe(0);
  accessSpy.mockRestore();

  answer('retry');
  await expect(ready).resolves.toEqual({ ready: true });
  expect(host.sent.filter((entry) => entry.phase === 'done')).toHaveLength(1);
  expect(state()).toEqual({ phase: null, stage: null });
  expect(openDb(target)).toEqual(['old history']);
  expect(files()).toEqual(['current-u1.db', 'mToc']);
  expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({ sourceDb: 'old-u1.db' });
  expect(readFileSync(source)).toEqual(before);

  const copies = vi.mocked(promises.copyFile).mock.calls.length;
  await ensure('u1');
  expect(vi.mocked(promises.copyFile).mock.calls.length).toBe(copies);
});

async function failThenContinue() {
  failOnce('copyFile', (file) => file.startsWith(target), 'EBUSY');
  const ready = ensure('u1');
  await waitFor('confirm');
  answer();
  await waitFor('failed');
  answer('continue');
  await expect(ready).resolves.toEqual({ ready: true });
  expect(openDb(target)).toEqual([]);
  expect(existsSync(marker)).toBe(false);
  expect(host.sent.at(-1)?.phase).toBe('done');
  expect(state().phase).toBeNull();
}

it('continues with an empty database and replaces it at the next sign-in while it is still empty', async () => {
  await failThenContinue();
  const ready = ensure('u1');
  await waitFor('confirm');
  answer();
  await ready;
  expect(openDb(target)).toEqual(['old history']);
  expect(existsSync(marker)).toBe(true);
  const aside = files().filter((name) => name.includes('.before-legacy-migration-'));
  expect(aside).toHaveLength(1);
  expect(openDb(join(host.userData, aside[0]!))).toEqual([]);
});

it('never touches the new database once it has content, and never marks the migration complete', async () => {
  await failThenContinue();
  openDb(target, 'new task');
  const before = readFileSync(source);
  host.sent.length = 0;
  for (let round = 0; round < 2; round += 1) await ensure('u1');
  expect(host.sent).toEqual([]);
  expect(openDb(target)).toEqual(['new task']);
  expect(existsSync(marker)).toBe(false);
  expect(readFileSync(source)).toEqual(before);
});

it.each(['current-u1.db-wal', 'current-u1.db'])('leaves no partial database when moving %s into place fails', async (name) => {
  writeFileSync(`${source}-wal`, 'wal');
  failOnce('rename', (file) => file === join(host.userData, name));
  const ready = ensure('u1');
  await waitFor('confirm');
  answer();
  await waitFor('failed');
  expect(files()).toEqual(['mToc-unfinished-u1.json']);
  answer('continue');
  await ready;
});

it.each([
  ['the old folder', 'access', () => join(root, 'legacy')],
  ['the old database', 'access', () => source],
  ['the media folder', 'access', () => join(root, 'legacy', 'cindy-media')],
  ['a media subfolder', 'readdir', () => join(root, 'legacy', 'cindy-media', 'sub')],
] as const)('does not mark the migration complete when %s cannot be read', async (_name, method, file) => {
  const media = addLegacyFile('cindy-media/sub/a.png', 'image');
  failOnce(method, (path) => path === file());
  const ready = ensure('u1');
  await vi.waitFor(() => {
    if (state().phase === 'confirm') answer();
    expect(state().phase).toBe('failed');
  });
  expect(existsSync(marker)).toBe(false);
  expect(opened).toBe(0);
  answer('retry');
  await vi.waitFor(() => {
    if (state().phase === 'confirm') answer();
    expect(existsSync(marker)).toBe(true);
  });
  await ready;
  expect(openDb(target)).toEqual(['old history']);
  expect(readFileSync(media, 'utf8')).toBe('image');
});

it('remembers an unreadable old folder when the user continues before confirming', async () => {
  failOnce('access', (file) => file === join(root, 'legacy'));
  const ready = ensure('u1');
  await waitFor('failed');
  answer('continue');
  await ready;
  openDb(target, 'new task');
  await ensure('u1');
  expect(existsSync(marker)).toBe(false);
  expect(openDb(target)).toEqual(['new task']);
});

it('resumes unfinished files without copying the database or edited files again', async () => {
  const note = addLegacyFile('dialogues/d1/a.txt', 'old');
  const rest = addLegacyFile('dialogues/d1/b.txt', 'rest');
  failOnce('copyFile', (file) => file.startsWith(rest));
  let ready = ensure('u1');
  await waitFor('confirm');
  answer();
  await waitFor('failed');
  expect(state().startsEmpty).toBe(false);
  expect(existsSync(`${rest}.mtoc-tmp`)).toBe(false);
  answer('continue');
  await ready;
  openDb(target, 'new task');
  writeFileSync(note, 'edited after migration');

  ready = ensure('u1');
  await waitFor('confirm');
  answer();
  await ready;
  expect(openDb(target)).toEqual(['old history', 'new task']);
  expect(readFileSync(note, 'utf8')).toBe('edited after migration');
  expect(readFileSync(rest, 'utf8')).toBe('rest');
  expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({ sourceDb: 'old-u1.db', dialoguesCopied: true });
  expect(files()).not.toContain('mToc-unfinished-u1.json');
});

it.each([
  { crash: 'after', tmp: false, expected: ['already here'], sourceDb: 'old-u1.db' },
  { crash: 'before', tmp: true, expected: ['old history'], sourceDb: 'old-u1.db' },
])('recognises a crash $crash the database was moved into place', async ({ tmp, expected, sourceDb }) => {
  openDb(target, tmp ? undefined : 'already here');
  if (tmp) writeFileSync(`${target}.mtoc-tmp`, 'partial');
  writeFileSync(join(host.userData, 'mToc-unfinished-u1.json'), JSON.stringify({ db: 'committing', sourceDb: 'old-u1.db' }));
  const ready = ensure('u1');
  await waitFor('confirm');
  answer();
  await ready;
  expect(openDb(target)).toEqual(expected);
  expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({ sourceDb });
});

it('does not open a database when the account session ends at the failure question', async () => {
  failOnce('copyFile', (file) => file.startsWith(target), 'EBUSY');
  const ready = ensure('u1');
  const outcome = expect(ready).rejects.toThrow('interrupted');
  await waitFor('confirm');
  answer();
  await waitFor('failed');
  host.endSession();
  await outcome;
  expect(opened).toBe(0);
  expect(existsSync(target)).toBe(false);
  expect(host.sent.at(-1)?.phase).toBe('done');
  expect(host.sent.filter((entry) => entry.phase === 'done')).toHaveLength(1);
  expect(state()).toEqual({ phase: null, stage: null });
});

it.each([
  'no-legacy-dir',
  'new-db-in-use',
  'marker-exists',
] as const)('closes the dialog and clears state when retry ends in %s', async (outcome) => {
  if (outcome === 'no-legacy-dir') {
    failOnce('access', (file) => file === join(root, 'legacy'));
  } else {
    failOnce('copyFile', (file) => file.startsWith(target), 'EBUSY');
  }
  const ready = ensure('u1');
  if (outcome !== 'no-legacy-dir') {
    await waitFor('confirm');
    answer();
  }
  await waitFor('failed');

  if (outcome === 'no-legacy-dir') {
    rmSync(join(root, 'legacy'), { recursive: true, force: true });
  } else if (outcome === 'new-db-in-use') {
    openDb(target, 'created elsewhere');
  } else {
    writeFileSync(marker, JSON.stringify({ schemaVersion: 1, userId: 'u2' }));
    rmSync(join(host.userData, 'mToc-unfinished-u1.json'), { force: true });
  }

  answer('retry');
  await expect(ready).resolves.toEqual({ ready: true });
  expect(host.sent.at(-1)?.phase).toBe('done');
  expect(host.sent.filter((entry) => entry.phase === 'done')).toHaveLength(1);
  expect(state()).toEqual({ phase: null, stage: null });
  expect(invoke('legacy-migration:get-state')).toEqual({ phase: null, stage: null });
});

it('does not write the marker after a marker read error if the user continues and writes to the new database', async () => {
  failOnce('access', (file) => file === marker);
  const ready = ensure('u1');
  await waitFor('failed');
  expect(state().startsEmpty).toBe(true);
  answer('continue');
  await ready;
  openDb(target, 'new task');
  host.sent.length = 0;

  await ensure('u1');
  expect(host.sent).toEqual([]);
  expect(existsSync(marker)).toBe(false);
  expect(openDb(target)).toEqual(['new task']);
  expect(openDb(source)).toEqual(['old history']);
});

it('clears the temporary marker-read-error record without remigrating when the marker already exists', async () => {
  writeFileSync(marker, JSON.stringify({ schemaVersion: 1, userId: 'u1' }));
  openDb(target, 'existing migrated data');
  failOnce('access', (file) => file === marker);
  const ready = ensure('u1');
  await waitFor('failed');
  answer('continue');
  await ready;
  expect(existsSync(join(host.userData, 'mToc-unfinished-u1.json'))).toBe(true);

  host.sent.length = 0;
  await ensure('u1');
  expect(host.sent).toEqual([]);
  expect(existsSync(join(host.userData, 'mToc-unfinished-u1.json'))).toBe(false);
  expect(openDb(target)).toEqual(['existing migrated data']);
});

it('stays on the failed dialog when the unfinished record cannot be written on continue', async () => {
  const realWrite = promises.writeFile.bind(promises);
  let blockRecord = true;
  vi.spyOn(promises, 'writeFile').mockImplementation((async (...args: Parameters<typeof realWrite>) => {
    if (blockRecord && String(args[0]).includes('mToc-unfinished')) {
      throw Object.assign(new Error(`private failure at ${args[0]}`), { code: 'ENOSPC' });
    }
    return realWrite(...args);
  }) as never);

  const ready = ensure('u1');
  await waitFor('confirm');
  answer();
  await waitFor('failed');
  expect(opened).toBe(0);

  const failedBeforeContinue = host.sent.filter((entry) => entry.phase === 'failed').length;
  answer('continue');
  await vi.waitFor(() => {
    expect(host.sent.filter((entry) => entry.phase === 'failed').length).toBe(failedBeforeContinue + 1);
  });
  expect(state().phase).toBe('failed');
  expect(state().startsEmpty).toBe(true);
  expect(opened).toBe(0);
  expect(existsSync(target)).toBe(false);
  expect(existsSync(marker)).toBe(false);

  expect(host.warn.mock.calls).toEqual([
    ['legacy userData migration: migrate failed: %s', 'ENOSPC'],
    ['legacy userData migration: record progress failed: %s', 'ENOSPC'],
  ]);

  blockRecord = false;
  answer('retry');
  await expect(ready).resolves.toEqual({ ready: true });
  expect(openDb(target)).toEqual(['old history']);
  expect(existsSync(marker)).toBe(true);
});

it('warns that continuing may start empty when the unfinished record cannot be probed', async () => {
  failOnce('access', (file) => file.includes('mToc-unfinished'), 'EPERM');
  const ready = ensure('u1');
  await waitFor('failed');
  expect(state().startsEmpty).toBe(true);
  answer('retry');
  await waitFor('confirm');
  answer();
  await expect(ready).resolves.toEqual({ ready: true });
  expect(openDb(target)).toEqual(['old history']);
});

it('still retries an account whose migration failed after another account finished', async () => {
  await failThenContinue();
  openDb(join(root, 'legacy', 'old-u2.db'), 'second account');
  let ready = ensure('u2');
  await waitFor('confirm');
  answer();
  await ready;
  expect(existsSync(marker)).toBe(true);
  ready = ensure('u1');
  await waitFor('confirm');
  answer();
  await ready;
  expect(openDb(target)).toEqual(['old history']);
});

it('finishes the remaining files later when the new database was already in use', async () => {
  const copied = addLegacyFile(join('cindy-media', 'a.bin'), 'media');
  openDb(target, 'existing history');
  failOnce('copyFile', (file) => file.startsWith(copied));
  const ready = ensure('u1');
  await waitFor('confirm');
  answer();
  await waitFor('failed');
  expect(state().startsEmpty).toBe(false);
  answer('continue');
  await ready;
  expect(existsSync(marker)).toBe(false);

  const next = ensure('u1');
  await waitFor('confirm');
  answer();
  await next;
  expect(readFileSync(copied, 'utf8')).toBe('media');
  expect(openDb(target)).toEqual(['existing history']);
  expect(existsSync(marker)).toBe(true);
});

it('opens a database that already has content even when the record cannot be written', async () => {
  addLegacyFile(join('cindy-media', 'a.bin'), 'media');
  openDb(target, 'existing history');
  vi.spyOn(promises, 'copyFile').mockRejectedValue(failure('ENOSPC'));
  vi.spyOn(promises, 'writeFile').mockRejectedValue(failure('ENOSPC'));
  const ready = ensure('u1');
  await waitFor('confirm');
  answer();
  await waitFor('failed');
  answer('continue');
  expect(await ready).toEqual({ ready: true });
  expect(opened).toBe(1);
  expect(openDb(target)).toEqual(['existing history']);
});

it('stays silent without old data when the completion marker cannot be written', async () => {
  rmSync(join(root, 'legacy'), { recursive: true });
  vi.spyOn(promises, 'writeFile').mockRejectedValue(failure('ENOSPC'));
  expect(await ensure('u1')).toEqual({ ready: true });
  expect(host.sent).toEqual([]);
  expect(existsSync(marker)).toBe(false);
});

it('keeps a real failure on record after an earlier marker read error', async () => {
  failOnce('access', (file) => file === marker, 'EPERM');
  const first = ensure('u1');
  await waitFor('failed');
  answer('continue');
  await first;
  failOnce('access', (file) => file === join(root, 'legacy'), 'EPERM');
  const second = ensure('u1');
  await waitFor('failed');
  answer('continue');
  await second;
  writeFileSync(marker, '{}');

  const third = ensure('u1');
  await waitFor('confirm');
  answer();
  await third;
  expect(openDb(target)).toEqual(['old history']);
});

it('never treats a new database as the old one after an earlier marker read error', async () => {
  failOnce('access', (file) => file === marker, 'EPERM');
  const first = ensure('u1');
  await waitFor('failed');
  answer('continue');
  await first;
  openDb(target, 'new history');
  failOnce('access', (file) => file === join(root, 'legacy'), 'EPERM');
  const second = ensure('u1');
  await waitFor('failed');
  answer('continue');
  await second;

  await ensure('u1');
  expect(openDb(target)).toEqual(['new history']);
  expect(existsSync(marker)).toBe(false);
});
