import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { configureAppDataDir, configureUserDataDir, getAppDataDir, getUserDataDir } from '../userDataPath.js';
import { newRecycleRecord, readRecycleRecord, writeRecycleRecord, type WorktreeRecycleRecord } from '../worktree/recycleJournal.js';

vi.mock('../worktree/liveSessionRefs', () => ({}));
vi.mock('../worktree/worktreeStore', () => ({}));

import { controlWorktreeRecycle } from '../worktree/recycleControlsCore.js';

let base: string;
let profile: string;
let external: string;
let previousProfile: string;
let previousAppData: string;
const linkType = process.platform === 'win32' ? 'junction' : 'dir';
const ok = () => {};

beforeEach(() => {
  previousProfile = getUserDataDir();
  previousAppData = getAppDataDir();
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'recycle-profile-')));
  profile = path.join(base, 'CindyGlobal');
  external = path.join(base, 'external');
  fs.mkdirSync(external);
  configureAppDataDir(base);
});

afterEach(() => {
  configureUserDataDir(previousProfile);
  configureAppDataDir(previousAppData);
  fs.rmSync(base, { recursive: true, force: true });
});

function recordForProfile() {
  const baseRepo = path.join(base, 'repo');
  return newRecycleRecord({
    sessionId: 'sample', name: 'one', path: path.join(baseRepo, '.cindy-worktrees', 'one'),
    baseRepo, branch: 'cindy/one', sourceBranch: 'main', createdAt: '2026-01-01T00:00:00Z',
  });
}

function setupProfile(kind: 'physical' | 'linked' | 'ancestor'): { configuredProfile: string; physicalProfile: string; appData: string } {
  if (kind === 'physical') {
    fs.mkdirSync(profile);
    return { configuredProfile: profile, physicalProfile: profile, appData: base };
  }
  if (kind === 'linked') {
    fs.symlinkSync(external, profile, linkType);
    return { configuredProfile: profile, physicalProfile: external, appData: base };
  }
  const appData = path.join(base, 'AppData');
  const roaming = path.join(appData, 'Roaming');
  const physicalProfile = path.join(external, 'CindyGlobal');
  fs.mkdirSync(appData);
  fs.mkdirSync(physicalProfile);
  fs.symlinkSync(external, roaming, linkType);
  return { configuredProfile: path.join(roaming, 'CindyGlobal'), physicalProfile, appData };
}

it.each(['physical', 'linked', 'ancestor'] as const)('publishes guarded recycle and history records under a %s configured profile', async (kind) => {
  const { configuredProfile, appData } = setupProfile(kind);
  configureAppDataDir(appData);
  configureUserDataDir(configuredProfile);
  const record = await recordForProfile();
  await writeRecycleRecord(record, undefined, ok, ok);
  expect(await readRecycleRecord(record.meta.path)).toEqual(record);
  const removed: WorktreeRecycleRecord = {
    ...record,
    phase: 'removed',
    snapshot: {
      head: 'a'.repeat(40),
      tree: 'b'.repeat(40),
      indexTree: 'c'.repeat(40),
      commit: 'd'.repeat(40),
      ref: `refs/cindy/worktree-recovery/${record.id}/test`,
      indexHash: 'e'.repeat(40),
    },
  };
  await writeRecycleRecord(removed, undefined, ok, ok);
  expect(await readRecycleRecord(record.meta.path)).toEqual(removed);
  const locations = path.join(appData, 'Cindy', 'shared-worktree-recycle-journals');
  const files = fs.readdirSync(locations);
  expect(files).toHaveLength(1);
  expect(JSON.parse(fs.readFileSync(path.join(locations, files[0]), 'utf8')).root).toBe(path.join(configuredProfile, 'worktree-recycle'));
});

it.each([
  ['linked', 'keep'],
  ['linked', 'retry'],
  ['ancestor', 'keep'],
  ['ancestor', 'retry'],
] as const)('applies %s recycle control (%s) under an approved profile', async (kind, action) => {
  const { configuredProfile, appData } = setupProfile(kind);
  configureAppDataDir(appData);
  configureUserDataDir(configuredProfile);
  const record = await recordForProfile();
  await writeRecycleRecord(record);
  await controlWorktreeRecycle(
    { action, id: record.id, generation: record.generation },
    ok,
    { readRegistry: () => [record.meta], assertDeliveryCurrent: ok, prepareRetry: async () => {} },
  );
  const saved = await readRecycleRecord(record.meta.path);
  expect(saved?.retryPolicy?.state).toBe(action === 'keep' ? 'kept' : 'retrying');
});

it.each(['unconfigured', 'nested', 'replacement'])('refuses unsafe links (%s)', async (kind) => {
  const outside = path.join(base, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(external, profile, linkType);
  configureUserDataDir(kind === 'unconfigured' ? outside : profile);
  if (kind === 'nested') fs.symlinkSync(outside, path.join(external, 'worktree-recycle'), linkType);
  if (kind === 'replacement') {
    fs.renameSync(external, path.join(base, 'old'));
    fs.mkdirSync(external);
  }
  const record = await recordForProfile();
  await expect(writeRecycleRecord(record, path.join(profile, 'worktree-recycle'), ok, ok)).rejects.toThrow();
  expect(fs.readdirSync(outside)).toEqual([]);
  expect(fs.existsSync(path.join(external, 'worktree-recycle', record.id + '.json'))).toBe(false);
});

it.each(['retarget', 'revoke', 'same target', 'ancestor-retarget'])('refuses a profile change before publication (%s)', async (change) => {
  const outside = path.join(base, 'outside');
  fs.mkdirSync(outside);
  const { configuredProfile, physicalProfile, appData } = setupProfile(change === 'ancestor-retarget' ? 'ancestor' : 'linked');
  configureAppDataDir(appData);
  configureUserDataDir(configuredProfile);
  const record = await recordForProfile();
  const directory = path.join(physicalProfile, 'worktree-recycle');

  let switched = false;
  function check() {
    if (switched || !fs.existsSync(directory) || !fs.readdirSync(directory).some((file) => file.endsWith('.tmp'))) return;
    switched = true;
    if (change === 'revoke') {
      configureUserDataDir(outside);
    } else if (change === 'ancestor-retarget') {
      const roaming = path.join(appData, 'Roaming');
      fs.mkdirSync(path.join(outside, 'CindyGlobal'));
      fs.renameSync(roaming, path.join(base, 'original-roaming'));
      fs.symlinkSync(outside, roaming, linkType);
    } else {
      fs.renameSync(profile, path.join(base, 'original-link'));
      fs.symlinkSync(change === 'retarget' ? outside : external, profile, linkType);
    }
  }
  await expect(writeRecycleRecord(record, undefined, check, ok)).rejects.toThrow('Recycle journal directory changed');
  expect(switched).toBe(true);
  expect(fs.readdirSync(directory)).toEqual([]);
  expect(fs.readdirSync(change === 'ancestor-retarget' ? path.join(outside, 'CindyGlobal') : outside)).toEqual([]);
});
