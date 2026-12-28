import { existsSync, mkdirSync, mkdtempSync, promises, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ownerScopedPath } from '../dataOwnerPath.js';
import { BOT_TEMPLATE_PRESET_AVATARS, CINDY_DEFAULT_IDENTITY } from '../../shared/botTemplatePreset.js';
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

async function signInAndAcknowledge() {
  host.sent.length = 0;
  const ready = ensure('u1');
  await waitFor('kept');
  answer();
  await expect(ready).resolves.toEqual({ ready: true });
  expect(host.sent.map((entry) => entry.phase)).toEqual(['kept', 'done']);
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

it('never touches the new database once it has content, says so once, and never marks the migration complete', async () => {
  await failThenContinue();
  openDb(target, 'new task');
  const before = readFileSync(source);
  await signInAndAcknowledge();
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
  await signInAndAcknowledge();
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
  if (outcome === 'new-db-in-use') {
    await waitFor('kept');
    answer();
  }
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

  await signInAndAcknowledge();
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
    ['legacy userData migration: record pending migration failed: %s', 'ENOSPC'],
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

  await signInAndAcknowledge();
  expect(openDb(target)).toEqual(['new history']);
  expect(existsSync(marker)).toBe(false);
});

function sql(file: string, statement: string): unknown[] {
  const db = new Database(file);
  try {
    const prepared = db.prepare(statement);
    if (prepared.reader) return prepared.all();
    prepared.run();
    return [];
  } finally {
    db.close();
  }
}

const aside = () => files().filter((name) => name.includes('.before-legacy-migration-'));
const record = () => JSON.parse(readFileSync(join(host.userData, 'mToc-unfinished-u1.json'), 'utf8')) as { db: string };

it.each(['auxiliary_usage_receipts', 'daily_spend', 'table_added_later'])(
  'keeps a new database that only has rows in %s',
  async (table) => {
    await failThenContinue();
    sql(target, `CREATE TABLE ${table}(value TEXT)`);
    sql(target, `INSERT INTO ${table} VALUES ('usage')`);
    await signInAndAcknowledge();
    expect(sql(target, `SELECT value FROM ${table}`)).toEqual([{ value: 'usage' }]);
    expect(aside()).toEqual([]);
    expect(existsSync(marker)).toBe(false);
  },
);

function diskFullWhile(full: () => boolean = () => true) {
  const real = promises.writeFile.bind(promises);
  vi.spyOn(promises, 'writeFile').mockImplementation((async (...args: Parameters<typeof real>) => {
    if (existsSync(`${target}.mtoc-tmp`) && full()) throw failure('ENOSPC');
    return real(...args);
  }) as never);
}

it('removes its own partial database when the record cannot be written on a full disk', async () => {
  const before = readFileSync(source);
  writeFileSync(`${source}-wal`, '');
  diskFullWhile();
  const ready = ensure('u1');
  await waitFor('confirm');
  answer();
  await waitFor('failed');
  expect(files()).toEqual(['mToc-unfinished-u1.json']);
  expect(record().db).toBe('pending');
  vi.restoreAllMocks();
  answer('retry');
  await ready;
  expect(openDb(target)).toEqual(['old history']);
  expect(readFileSync(source)).toEqual(before);
});

it.each([
  { left: 'a partial copy and a pending record', db: 'pending', emptyTarget: false },
  { left: 'a partial copy and no record', db: null, emptyTarget: false },
  { left: 'a full copy waiting to replace an empty database', db: 'committing', emptyTarget: true },
  { left: 'a full copy waiting to be moved into place', db: 'committing', emptyTarget: false },
])('frees the disk after a restart that left $left', async ({ db, emptyTarget }) => {
  if (emptyTarget) openDb(target);
  writeFileSync(`${target}.mtoc-tmp`, 'partial');
  if (db) writeFileSync(join(host.userData, 'mToc-unfinished-u1.json'), JSON.stringify({ db, sourceDb: 'old-u1.db' }));
  diskFullWhile(() => readFileSync(`${target}.mtoc-tmp`, 'utf8') === 'partial');
  const ready = ensure('u1');
  await waitFor('confirm');
  answer();
  await ready;
  expect(openDb(target)).toEqual(['old history']);
  expect(existsSync(`${target}.mtoc-tmp`)).toBe(false);
  expect(aside()).toHaveLength(emptyTarget ? 1 : 0);
  expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({ sourceDb: 'old-u1.db' });
});

it('does not count the migration as done when moving the empty database aside fails on a full disk', async () => {
  await failThenContinue();
  let full = false;
  const realRename = promises.rename.bind(promises);
  vi.spyOn(promises, 'rename').mockImplementation((async (from: string, to: string) => {
    if (to.includes('.before-legacy-migration-') && !full) {
      full = true;
      throw failure('EACCES');
    }
    return realRename(from, to);
  }) as never);
  diskFullWhile(() => full);
  const ready = ensure('u1');
  await waitFor('confirm');
  answer();
  await waitFor('failed');
  expect(files()).toEqual(['current-u1.db', 'mToc-unfinished-u1.json']);
  expect(record().db).toBe('pending');
  answer('continue');
  await ready;
  vi.restoreAllMocks();
  const next = ensure('u1');
  await waitFor('confirm');
  answer();
  await next;
  expect(openDb(target)).toEqual(['old history']);
  expect(aside()).toHaveLength(1);
});

it('shows the notice again when the session ended before the user answered it', async () => {
  await failThenContinue();
  openDb(target, 'new task');
  const ready = ensure('u1');
  const outcome = expect(ready).rejects.toThrow('interrupted');
  await waitFor('kept');
  host.endSession();
  await outcome;
  expect(record()).not.toHaveProperty('keptNoticeShown');
  await signInAndAcknowledge();
  expect(record()).toMatchObject({ db: 'pending', keptNoticeShown: true });
  expect(existsSync(marker)).toBe(false);
});

it('does not show the kept notice again when a committing record already recorded it', async () => {
  openDb(target, 'new task');
  writeFileSync(`${target}.mtoc-tmp`, 'partial');
  writeFileSync(join(host.userData, 'mToc-unfinished-u1.json'), JSON.stringify({
    schemaVersion: 1,
    db: 'committing',
    sourceDb: 'old-u1.db',
  }));

  let ready = ensure('u1');
  await waitFor('kept');
  answer();
  await expect(ready).resolves.toEqual({ ready: true });
  expect(record()).toMatchObject({ db: 'committing', keptNoticeShown: true });
  expect(host.sent.map((entry) => entry.phase)).toEqual(['kept', 'done']);
  host.sent.length = 0;

  ready = ensure('u1');
  let waiting = true;
  const keptAgain = (async () => {
    while (waiting) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (state().phase === 'kept') return 'kept';
    }
    return 'none';
  })();
  const outcome = await Promise.race([
    ready.then(() => {
      waiting = false;
      return 'settled';
    }),
    keptAgain,
  ]);
  waiting = false;
  if (outcome === 'kept') {
    answer();
    await ready;
  }
  expect(outcome).toBe('settled');
  expect(host.sent).toEqual([]);
  expect(openDb(target)).toEqual(['new task']);
  expect(existsSync(marker)).toBe(false);
});

function addDefaultCompanion(file: string) {
  const db = new Database(file);
  try {
    db.exec(`CREATE TABLE bot_profiles(id TEXT, display_name TEXT, description TEXT, avatar TEXT, avatar_color TEXT,
      status TEXT, hidden_at INTEGER, pinned_at INTEGER, canonical_session_id TEXT, current_version INTEGER);
      CREATE TABLE bot_profile_versions(bot_id TEXT, version INTEGER, capabilities_json TEXT, identity_source TEXT)`);
    db.prepare("INSERT INTO bot_profiles VALUES ('cindy-default', 'Cindy', '', ?, 'violet', 'active', NULL, NULL, NULL, 1)")
      .run(BOT_TEMPLATE_PRESET_AVATARS.cindy);
    db.prepare("INSERT INTO bot_profile_versions VALUES ('cindy-default', 1, ?, ?)")
      .run(JSON.stringify({ templateId: 'cindy', permissions: 'auto' }), CINDY_DEFAULT_IDENTITY);
  } finally {
    db.close();
  }
}

function addDeletedDefaultCompanion(file: string) {
  addDefaultCompanion(file);
  const db = new Database(file);
  try {
    db.exec(`CREATE TABLE bot_lifecycle_events(id TEXT, bot_id TEXT, event_type TEXT, payload_json TEXT, created_at INTEGER);
      CREATE TABLE project_aliases(project_key TEXT PRIMARY KEY, alias TEXT, updated_at INTEGER);
      INSERT INTO project_aliases VALUES ('local:/data/bots/cindy-default/workspace', 'Buddy Cindy', 1);
      DELETE FROM bot_profiles;
      DELETE FROM bot_profile_versions;
      DELETE FROM bot_lifecycle_events;`);
  } finally {
    db.close();
  }
}

it.each([
  { database: 'the replaced database still holds it', companion: true, content: undefined, offeredAfter: false },
  { database: 'the user had already deleted it from the replaced database', companion: false, content: undefined, offeredAfter: true },
  { database: 'a used database is kept', companion: false, content: 'new task', offeredAfter: true },
])('offers the default companion again only when $database', async ({ companion, content, offeredAfter }) => {
  await failThenContinue();
  if (companion) addDefaultCompanion(target);
  if (content) openDb(target, content);
  const offered = join(ownerScopedPath(host.userData, 'u1'), 'bots', '.initial-companion');
  mkdirSync(dirname(offered), { recursive: true });
  writeFileSync(offered, '1\n');
  const ready = ensure('u1');
  await waitFor(content ? 'kept' : 'confirm');
  answer();
  await ready;
  expect(openDb(target)).toEqual([content ?? 'old history']);
  expect(existsSync(offered)).toBe(offeredAfter);
});

it('replaces the database after the default companion was deleted in the app and keeps its issued record', async () => {
  await failThenContinue();
  addDeletedDefaultCompanion(target);
  const offered = join(ownerScopedPath(host.userData, 'u1'), 'bots', '.initial-companion');
  mkdirSync(dirname(offered), { recursive: true });
  writeFileSync(offered, '1\n');
  const ready = ensure('u1');
  await waitFor('confirm');
  answer();
  await ready;
  expect(openDb(target)).toEqual(['old history']);
  expect(existsSync(offered)).toBe(true);
});

async function ensureWithoutConfirm(id: string): Promise<void> {
  let settled = false;
  const ready = ensure(id).then(() => { settled = true; });
  await vi.waitFor(() => {
    expect(settled || state().phase === 'confirm').toBe(true);
  });
  if (state().phase === 'confirm') answer();
  await ready;
}

it('does not copy another account legacy data when its unfinished migration remains', async () => {
  await failThenContinue();
  sql(target, 'CREATE TABLE auxiliary_usage_receipts(value TEXT)');
  sql(target, "INSERT INTO auxiliary_usage_receipts VALUES ('usage')");
  const before = readFileSync(source);
  let ready = ensure('u1');
  await waitFor('kept');
  answer();
  await expect(ready).resolves.toEqual({ ready: true });
  host.endSession();
  host.sent.length = 0;

  const media = addLegacyFile(join('cindy-media', 'a.png'), 'old media');
  const dialogue = addLegacyFile(join('dialogues', 'd1', 'note.txt'), 'old dialogue');
  const profile = addLegacyFile(join('browser-runtime', 'browser', 'XDMaker', 'Cookies'), 'old profile');

  await ensureWithoutConfirm('u2');

  expect(host.sent).toEqual([]);
  expect(openDb(join(host.userData, 'current-u2.db'))).toEqual([]);
  expect(existsSync(marker)).toBe(false);
  expect(existsSync(media)).toBe(false);
  expect(existsSync(dialogue)).toBe(false);
  expect(existsSync(profile)).toBe(false);
  expect(files()).toContain('mToc-unfinished-u1.json');
  expect(readFileSync(source)).toEqual(before);
});

it('does not copy the previous account legacy data when switching accounts right after continuing', async () => {
  await failThenContinue();
  host.endSession();
  host.sent.length = 0;

  await ensureWithoutConfirm('u2');

  expect(host.sent).toEqual([]);
  expect(openDb(join(host.userData, 'current-u2.db'))).toEqual([]);
  expect(existsSync(marker)).toBe(false);
  expect(files()).toContain('mToc-unfinished-u1.json');
});

it('migrates its own legacy database while another account is unfinished, then lets that account migrate', async () => {
  await failThenContinue();
  openDb(join(root, 'legacy', 'old-u2.db'), 'second account');
  let ready = ensure('u2');
  await waitFor('confirm');
  answer();
  await ready;
  expect(openDb(join(host.userData, 'current-u2.db'))).toEqual(['second account']);
  expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({ userId: 'u2', sourceDb: 'old-u2.db' });
  expect(files()).toContain('mToc-unfinished-u1.json');

  ready = ensure('u1');
  await waitFor('confirm');
  answer();
  await ready;
  expect(openDb(target)).toEqual(['old history']);
  expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({ userId: 'u1', sourceDb: 'old-u1.db' });
  expect(files()).not.toContain('mToc-unfinished-u1.json');
});

it('does not pick another account legacy database when its unfinished record is corrupt', async () => {
  const corrupt = join(host.userData, 'mToc-unfinished-u1.json');
  writeFileSync(corrupt, '{broken');
  host.endSession();
  host.sent.length = 0;

  await ensureWithoutConfirm('u2');

  expect(host.sent).toEqual([]);
  expect(openDb(join(host.userData, 'current-u2.db'))).toEqual([]);
  expect(existsSync(marker)).toBe(false);
  expect(readFileSync(corrupt, 'utf8')).toBe('{broken');
});

it('treats an unreadable userData directory as another unfinished migration', async () => {
  writeFileSync(join(host.userData, 'mToc-unfinished-u1.json'), JSON.stringify({ db: 'pending', sourceDb: null }));
  host.endSession();
  host.sent.length = 0;
  failOnce('readdir', (dir) => dir === host.userData, 'EACCES');

  await ensureWithoutConfirm('u2');

  expect(host.sent).toEqual([]);
  expect(openDb(join(host.userData, 'current-u2.db'))).toEqual([]);
  expect(existsSync(marker)).toBe(false);
});

function fallbackLegacyDb(): string {
  rmSync(source, { force: true });
  const legacyDb = join(root, 'legacy', 'old-u0.db');
  openDb(legacyDb, 'u1 history');
  return legacyDb;
}

function unfinishedRecord(userId: string, record: { db: string; sourceDb: string | null }): void {
  writeFileSync(
    join(host.userData, `mToc-unfinished-${userId}.json`),
    JSON.stringify({ schemaVersion: 1, ...record }),
  );
}

it('keeps migrating an account whose database was copied before another account stayed unfinished', async () => {
  fallbackLegacyDb();
  const media = addLegacyFile(join('cindy-media', 'a.png'), 'old media');
  openDb(target, 'u1 history');
  unfinishedRecord('u1', { db: 'copied', sourceDb: 'old-u0.db' });
  unfinishedRecord('u2', { db: 'pending', sourceDb: null });

  const ready = ensure('u1');
  await waitFor('confirm');
  answer();
  await ready;

  expect(openDb(target)).toEqual(['u1 history']);
  expect(readFileSync(media, 'utf8')).toBe('old media');
  expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({
    userId: 'u1',
    sourceDb: 'old-u0.db',
    mediaCopied: true,
  });
  expect(files()).not.toContain('mToc-unfinished-u1.json');
  expect(files()).toContain('mToc-unfinished-u2.json');
});

it('keeps migrating an account whose database was already in place before another account stayed unfinished', async () => {
  fallbackLegacyDb();
  const media = addLegacyFile(join('cindy-media', 'a.png'), 'old media');
  openDb(target, 'u1 history');
  unfinishedRecord('u1', { db: 'committing', sourceDb: 'old-u0.db' });
  unfinishedRecord('u2', { db: 'pending', sourceDb: null });

  const ready = ensure('u1');
  await waitFor('confirm');
  answer();
  await ready;

  expect(openDb(target)).toEqual(['u1 history']);
  expect(readFileSync(media, 'utf8')).toBe('old media');
  expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({
    userId: 'u1',
    sourceDb: 'old-u0.db',
    mediaCopied: true,
  });
  expect(files()).not.toContain('mToc-unfinished-u1.json');
  expect(files()).toContain('mToc-unfinished-u2.json');
});

it('keeps migrating an account whose database copy was waiting to be renamed before another account stayed unfinished', async () => {
  fallbackLegacyDb();
  openDb(`${target}.mtoc-tmp`, 'u1 history');
  unfinishedRecord('u1', { db: 'committing', sourceDb: 'old-u0.db' });
  unfinishedRecord('u2', { db: 'pending', sourceDb: null });

  const ready = ensure('u1');
  await waitFor('confirm');
  answer();
  await ready;

  expect(openDb(target)).toEqual(['u1 history']);
  expect(existsSync(`${target}.mtoc-tmp`)).toBe(false);
  expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({
    userId: 'u1',
    sourceDb: 'old-u0.db',
  });
  expect(files()).not.toContain('mToc-unfinished-u1.json');
  expect(files()).toContain('mToc-unfinished-u2.json');
});

it('records a pending migration before the confirm dialog and keeps the legacy data away from another account', async () => {
  const media = addLegacyFile(join('cindy-media', 'a.png'), 'old media');
  const ready = ensure('u1');
  const outcome = expect(ready).rejects.toThrow('interrupted');
  await waitFor('confirm');
  expect(JSON.parse(readFileSync(join(host.userData, 'mToc-unfinished-u1.json'), 'utf8'))).toMatchObject({
    db: 'pending',
  });
  host.endSession();
  await outcome;
  host.sent.length = 0;

  await ensureWithoutConfirm('u2');

  expect(host.sent).toEqual([]);
  expect(openDb(join(host.userData, 'current-u2.db'))).toEqual([]);
  expect(existsSync(marker)).toBe(false);
  expect(existsSync(media)).toBe(false);
  expect(openDb(source)).toEqual(['old history']);
  expect(files()).toContain('mToc-unfinished-u1.json');
});

it('shows the confirm dialog and migrates as before when the account returns after leaving at the confirm dialog', async () => {
  const media = addLegacyFile(join('cindy-media', 'a.png'), 'old media');
  let ready = ensure('u1');
  let outcome = expect(ready).rejects.toThrow('interrupted');
  await waitFor('confirm');
  host.endSession();
  await outcome;
  host.sent.length = 0;

  ready = ensure('u1');
  await waitFor('confirm');
  answer();
  await ready;

  expect(openDb(target)).toEqual(['old history']);
  expect(readFileSync(media, 'utf8')).toBe('old media');
  expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({
    userId: 'u1',
    sourceDb: 'old-u1.db',
    mediaCopied: true,
  });
  expect(files()).not.toContain('mToc-unfinished-u1.json');
});

it('does not fall back to another account legacy database when that account already has a new database', async () => {
  const media = addLegacyFile(join('cindy-media', 'a.png'), 'old media');
  openDb(target, 'u1 new task');
  const before = readFileSync(source);

  await ensureWithoutConfirm('u2');

  expect(host.sent).toEqual([]);
  expect(openDb(join(host.userData, 'current-u2.db'))).toEqual([]);
  expect(existsSync(marker)).toBe(false);
  expect(existsSync(media)).toBe(false);
  expect(readFileSync(source)).toEqual(before);
  expect(openDb(target)).toEqual(['u1 new task']);
});

it('still falls back to the legacy database when the other account has no new database', async () => {
  const media = addLegacyFile(join('cindy-media', 'a.png'), 'old media');

  const ready = ensure('u2');
  await waitFor('confirm');
  answer();
  await ready;

  expect(openDb(join(host.userData, 'current-u2.db'))).toEqual(['old history']);
  expect(readFileSync(media, 'utf8')).toBe('old media');
  expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({
    userId: 'u2',
    sourceDb: 'old-u1.db',
  });
  expect(existsSync(join(host.userData, 'current-u1.db'))).toBe(false);
});

it.each([
  { db: 'copied', state: 'in place', suffix: '', others: [] },
  { db: 'committing', state: 'in place', suffix: '', others: [] },
  { db: 'committing', state: 'not renamed yet', suffix: '.mtoc-tmp', others: [] },
  { db: 'committing', state: 'not renamed yet, another legacy database', suffix: '.mtoc-tmp', others: ['old-u3.db'] },
])('resumes from the recorded legacy database after its owner gets a new database ($db, $state)', async ({ db, suffix, others }) => {
  const legacyDb = fallbackLegacyDb();
  for (const name of others) openDb(join(root, 'legacy', name), 'u3 history');
  const media = addLegacyFile(join('cindy-media', 'a.png'), 'old media');
  openDb(`${target}${suffix}`, 'u1 history');
  openDb(join(host.userData, 'current-u0.db'), 'u0 new task');
  unfinishedRecord('u1', { db, sourceDb: 'old-u0.db' });

  const ready = ensure('u1');
  await waitFor('confirm');
  answer();
  await ready;

  expect(openDb(target)).toEqual(['u1 history']);
  expect(openDb(legacyDb)).toEqual(['u1 history']);
  expect(openDb(join(host.userData, 'current-u0.db'))).toEqual(['u0 new task']);
  expect(readFileSync(media, 'utf8')).toBe('old media');
  expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({ userId: 'u1', sourceDb: 'old-u0.db', mediaCopied: true });
  expect(files()).not.toContain('mToc-unfinished-u1.json');
});

it('finishes the media of a copied account when every legacy database belongs to an account with a new database', async () => {
  fallbackLegacyDb();
  const media = addLegacyFile(join('cindy-media', 'a.png'), 'old media');
  openDb(target, 'u1 history');
  openDb(join(host.userData, 'current-u0.db'), 'u0 new task');
  unfinishedRecord('u1', { db: 'copied', sourceDb: null });

  const ready = ensure('u1');
  await waitFor('confirm');
  answer();
  await ready;

  expect(openDb(target)).toEqual(['u1 history']);
  expect(readFileSync(media, 'utf8')).toBe('old media');
  expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({ userId: 'u1', mediaCopied: true });
});
