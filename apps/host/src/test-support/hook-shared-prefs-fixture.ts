import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from './cleanup.mjs';

export type PrefRow = {
  channel: string; teamId: string | null; workspace: string; model: string | null;
  effort: string | null; agentKind: string | null; permissionMode: string | null; dirty?: boolean;
};
export type PrefsDoc = {
  version: number; migrated?: Record<string, boolean>; sharedAdopted?: Record<string, boolean> | string;
  sharedOrigin?: Record<string, string>; entries: PrefRow[]; padding?: string;
};
export type SourceRow = { channel: string; teamId: string | null; workspace: string; providerId: string; adoptionProof?: string };
export type SourcesDoc = { entries: SourceRow[]; editedProofs?: Record<string, string>; padding?: string };

export const makePref = (channel: string, workspace: string, model: string | null, extra: Partial<PrefRow> = {}): PrefRow =>
  ({ channel, teamId: null, workspace, model, effort: null, agentKind: null, permissionMode: null, ...extra });
export const telegram = makePref('telegram', 'alpha', 'tg-model', { effort: 'high', agentKind: 'codex', permissionMode: 'ask' });
export const routeRow: SourceRow = { channel: 'telegram', teamId: null, workspace: 'alpha', providerId: 'tg-prov' };
export const other: SourceRow = { ...routeRow, workspace: 'other', channel: 'shared', providerId: 'manual-other' };
export const writeJson = (file: string, data: object | string) => fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
export const readJson = <T>(file: string) => JSON.parse(fs.readFileSync(file, 'utf8')) as T;
export const adoptedMap = (doc: PrefsDoc) => typeof doc.sharedAdopted === 'object' && doc.sharedAdopted !== null ? doc.sharedAdopted : undefined;

export async function until(check: () => boolean, timeoutMs = 6000) {
  const signal = AbortSignal.timeout(timeoutMs);
  // real-wait: Cross-process lock files and async disk commits have no shared in-process event; poll until deadline.
  while (!check()) await delay(15, undefined, { signal });
}

export async function createHookStorageFixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hc-p1-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const prev = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (prev === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = prev;
  });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const retired = path.join(root, 'retired');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(retired);
  let held = false, holdGen = 0;
  const gate = await admitHostProfile(profile, root, {
    target: profile, importSource: retired, assertCurrent() {},
    async verifyRetirement(p) { return { profile: p, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }; },
  }, () => held);
  assert.ok(gate.admission);
  t.after(gate.release);
  configureAppDataDir(root);
  const login = (ownerId: string) => configureHostOwner({ userDataDir: profile, ownerId });
  login('fixture');
  const layout = hostRuntimeLayout();
  const sqliteVecExtPath = process.env.CINDY_HOST_SQLITE_VEC_PATH ?? layout.sqliteVecPath;
  configureSqliteVecExtPath(sqliteVecExtPath);
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: 'fixture', isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'fixture');
  t.after(() => {
    clearCurrentDbClient(client);
    opened.db.close();
  });
  const lease = gate.admission;
  const owner = getActiveDataOwnerPushStamp();
  const originalDb = getCurrentDbClientSnapshot()!;
  const current = () => getActiveDataOwnerPushStamp().ownerGeneration === owner.ownerGeneration &&
    getCurrentDbClientSnapshot() === originalDb && getActiveDataOwnerPushStamp().dataOwnerId === owner.dataOwnerId;
  const assertWritable = () => lease.assertCurrent();
  const assertNotHeld = () => {
    if (held) throw new Error('[PRECONDITION_FAILED] Official IM settings held');
    lease.assertCurrent();
    if (!current()) throw new Error('[NOT_FOUND] Account changed');
  };
  const profileHoldGeneration = () => holdGen;
  const taskWriteAdmission = { assertWritable, profileHoldGeneration, readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending };
  const ownerRoot = ownerScopedUserDataPath();
  fs.mkdirSync(ownerRoot, { recursive: true });
  const prefsFile = path.join(ownerRoot, 'hook-workspace-prefs.json');
  const sourceFile = path.join(ownerRoot, 'hook-workspace-provider-source.json');
  return {
    t, root, profile, ownerRoot, prefsFile, sourceFile, lease, owner, originalDb, current,
    assertWritable, assertNotHeld, profileHoldGeneration, taskWriteAdmission, login,
    isHeld: () => held,
    hold(value: boolean) {
      held = value;
      holdGen += 1;
    },
  };
}

export type HookStorageFixture = Awaited<ReturnType<typeof createHookStorageFixture>>;
export type PairFixture = Pick<HookStorageFixture, 'prefsFile' | 'sourceFile'>;

export const readPrefs = (f: PairFixture) => readJson<PrefsDoc>(f.prefsFile);
export const readSources = (f: PairFixture) => readJson<SourcesDoc>(f.sourceFile);
export const readPair = (f: PairFixture) => [f.prefsFile, f.sourceFile].map(file => fs.readFileSync(file, 'utf8'));
export const hasPref = (f: PairFixture, pred: (e: PrefRow) => boolean) => readPrefs(f).entries.some(pred);
export const hasSource = (f: PairFixture, pred: (e: SourceRow) => boolean) => readSources(f).entries.some(pred);
export const padJson = <T extends { padding?: string }>(obj: T, bytes: number) => {
  const padded = { ...obj, padding: '' };
  if (bytes) padded.padding = 'a'.repeat(bytes - Buffer.byteLength(JSON.stringify(padded)));
  return JSON.stringify(padded);
};
export const writePair = (f: PairFixture, prefs: PrefsDoc | string, sources: SourcesDoc | string) => {
  writeJson(f.prefsFile, prefs);
  writeJson(f.sourceFile, sources);
};
export const seedAlphaTelegram = (f: PairFixture) => writePair(f,
  { version: 1, migrated: { telegram: true }, entries: [makePref('telegram', 'alpha', 'tg-model', { agentKind: 'codex', permissionMode: 'ask' })] },
  { entries: [routeRow] });
export const seedEmpty = (f: PairFixture) => writePair(f, { version: 1, migrated: {}, entries: [] }, { entries: [] });
export const seedAdopted = (f: PairFixture, rows: PrefRow[] = []) =>
  writePair(f, { version: 1, migrated: { telegram: true }, sharedAdopted: { telegram: true }, entries: rows }, { entries: [] });
export const seedPair = (f: PairFixture, routes = [routeRow, other], bytes = 0) => {
  writePair(f, padJson({ version: 1, migrated: { telegram: true }, entries: [telegram] } as PrefsDoc, bytes), { entries: routes });
  return readPair(f);
};
export function seedTelegramOwnedWithPendingFeishu(f: PairFixture) {
  writePair(
    f,
    {
      version: 1,
      migrated: { telegram: true, feishu: true },
      sharedAdopted: { telegram: true },
      sharedOrigin: { alpha: 'telegram' },
      entries: [
        makePref('shared', 'alpha', 'tg-model', { effort: 'high', agentKind: 'codex', permissionMode: 'ask' }),
        makePref('telegram', 'alpha', 'tg-model', { effort: 'high', agentKind: 'codex', permissionMode: 'ask', dirty: false }),
        makePref('feishu', 'alpha', 'fs-model', { effort: 'low', agentKind: 'claude-code', permissionMode: 'default', dirty: false }),
      ],
    },
    {
      entries: [
        routeRow,
        { channel: 'shared', teamId: null, workspace: 'alpha', providerId: 'tg-prov' },
        { channel: 'feishu', teamId: null, workspace: 'alpha', providerId: 'fs-prov' },
        other,
      ],
    },
  );
}

export async function runUnderLock<T>(
  lockFile: string, label: string, invoke: () => Promise<T>,
  opts: { onRelease?: () => void; whileHeld?: () => Promise<void>; holdMs?: number } = {},
): Promise<T> {
  const release = Promise.withResolvers<void>(), acquired = Promise.withResolvers<void>();
  const holder = withCrossProcessLock(lockFile, { label, waitMs: 5000 }, async (status) => {
    assert.equal(status.held, true);
    acquired.resolve();
    await release.promise;
    opts.onRelease?.();
  });
  await Promise.race([acquired.promise, holder]);
  let pending: Promise<{ ok: true; value: T } | { ok: false; error: unknown }>;
  try {
    pending = invoke().then(
      value => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    if (opts.whileHeld) await opts.whileHeld();
    else {
      // real-wait: Hold cross-process lock past 40ms retry interval to verify waiter blocks on lock.
      await delay(opts.holdMs ?? 150);
    }
  } finally {
    release.resolve();
    await holder;
  }
  const result = await pending;
  if (!result.ok) throw result.error;
  return result.value;
}

export async function waitThenTrigger(trigger: () => void, beforeTrigger?: () => Promise<void>) {
  if (beforeTrigger) await beforeTrigger();
  // real-wait: Hold lock past retry interval before mutating authority so retry loop observes the transition.
  await delay(120);
  trigger();
  // real-wait: Allow lock retry loop to observe authority loss before releasing the lock.
  await delay(120);
}

export function spawnChildScript(script: string, args: string[]) {
  const href = (rel: string) => new URL(rel, import.meta.url).href;
  return spawnSync(process.execPath, [
    '--import', 'tsx', '--import', href('../loaders/register-raw.mjs'), '--input-type=module', '-e', script, ...args,
  ], { encoding: 'utf8' });
}

export function expireLocks(files: string[], expectedPid: number) {
  for (const file of files) {
    const lock = `${file}.lock`;
    assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, expectedPid);
    fs.utimesSync(lock, 0, 0);
  }
}

export const modHref = (rel: string) => new URL(rel, import.meta.url).href;
