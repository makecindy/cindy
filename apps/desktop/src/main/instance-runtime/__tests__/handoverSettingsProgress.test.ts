import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SetupSettingsGroup } from '../../setup-migration/settingsGroups.js';
import {
  applyHandoverInbox,
  HANDOVER_INBOX_DIRECTORY,
  HANDOVER_SETTINGS_DIRECTORY,
  HANDOVER_SETTINGS_FILE,
  startCloudHandoverSettings,
} from '../handoverSettings.js';

const temporary: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const dir of temporary.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const created = fs.mkdtempSync(path.join(os.tmpdir(), 'handover-progress-'));
  temporary.push(created);
  return created;
}

function createStore(
  initial: Record<string, unknown>,
  knownKeys: string[],
  onApply?: (attempt: number, assertWritable?: () => void) => void | Promise<void>,
) {
  const customized: Record<string, unknown> = { ...initial };
  let attempts = 0;
  const applyPatch = vi.fn(
    async (
      select: (here: Record<string, unknown>) => Record<string, unknown>,
      assertWritable?: () => void,
    ) => {
      attempts += 1;
      await onApply?.(attempts, assertWritable);
      assertWritable?.();
      const values = Object.fromEntries(
        Object.entries(select({ ...customized })).filter(([key]) => knownKeys.includes(key)),
      );
      if (Object.keys(values).length === 0) return false;
      Object.assign(customized, values);
      return true;
    },
  );
  return {
    customized,
    settings: {
      readCustomized: () => ({ ...customized }),
      applyPatch,
    },
  };
}

function makeGroup(id: string, settings: SetupSettingsGroup['settings']): SetupSettingsGroup {
  return { id, settings };
}

function writeInboxPackage(root: string, name: string, snapshot: unknown): string {
  const dir = path.join(root, HANDOVER_INBOX_DIRECTORY, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, HANDOVER_SETTINGS_FILE), JSON.stringify(snapshot));
  return dir;
}

function failTmpWrites(targetFile: string, failCount: number) {
  const originalWriteFileSync = fs.writeFileSync;
  const expectedPrefix = `${targetFile}.`;
  let remainingFailures = failCount;
  return vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
    if (
      remainingFailures > 0 &&
      typeof file === 'string' &&
      file.startsWith(expectedPrefix) &&
      file.endsWith('.tmp')
    ) {
      remainingFailures -= 1;
      const err = new Error('no space left on device') as NodeJS.ErrnoException;
      err.code = 'ENOSPC';
      throw err;
    }
    return originalWriteFileSync(file, data, options);
  });
}

describe('handover inbox retry progress tracking', () => {
  it('does not re-apply an already completed group after user resets it to default when shrinking the package fails', async () => {
    vi.useFakeTimers();
    const root = makeTempDir();
    const owner = path.join(root, 'owners', 'member-a');
    const warn = vi.fn();

    const groupA = createStore({}, ['theme']);
    let failB = true;
    const groupB = createStore({}, ['mode'], () => {
      if (failB) throw new Error('store B unavailable');
    });
    const groups = [makeGroup('appearance', groupA.settings), makeGroup('collaboration', groupB.settings)];

    const pkgDir = writeInboxPackage(root, 'pkg-1', {
      version: 1,
      groups: {
        appearance: { theme: 'dark' },
        collaboration: { mode: 'review' },
      },
    });
    const pkgFile = path.join(pkgDir, HANDOVER_SETTINGS_FILE);
    failTmpWrites(pkgFile, 1);

    const stop = startCloudHandoverSettings({
      membershipId: 'member-a',
      activeOwnerId: () => 'member-a',
      ownerDirectory: () => owner,
      userDataDirectory: () => root,
      warn,
      groups,
      platform: 'linux',
      intervalMs: 60_000,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(groupA.customized).toEqual({ theme: 'dark' });
    expect(groupB.customized).toEqual({});
    expect(fs.existsSync(pkgDir)).toBe(true);
    expect(JSON.parse(fs.readFileSync(pkgFile, 'utf8')).groups).toEqual({
      appearance: { theme: 'dark' },
      collaboration: { mode: 'review' },
    });
    expect(warn).toHaveBeenCalledTimes(1);

    delete groupA.customized.theme;
    failB = false;

    await vi.advanceTimersByTimeAsync(5_000);
    expect(groupA.customized).toEqual({});
    expect(groupA.settings.applyPatch).toHaveBeenCalledTimes(1);
    expect(groupB.customized).toEqual({ mode: 'review' });
    expect(groupB.settings.applyPatch).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(pkgDir)).toBe(false);

    const published = path.join(owner, HANDOVER_SETTINGS_DIRECTORY, HANDOVER_SETTINGS_FILE);
    expect(JSON.parse(fs.readFileSync(published, 'utf8'))).toEqual({
      version: 1,
      groups: { collaboration: { mode: 'review' } },
    });

    stop();
  });

  it('accumulates completed groups across consecutive shrink ENOSPC failures without re-applying earlier resets', async () => {
    vi.useFakeTimers();
    const root = makeTempDir();
    const owner = path.join(root, 'owners', 'member-a');
    const warn = vi.fn();

    const groupA = createStore({}, ['theme']);
    let failB = true;
    const groupB = createStore({}, ['mode'], () => {
      if (failB) throw new Error('store B unavailable');
    });
    let failC = true;
    const groupC = createStore({}, ['level'], () => {
      if (failC) throw new Error('store C unavailable');
    });
    const groups = [
      makeGroup('appearance', groupA.settings),
      makeGroup('collaboration', groupB.settings),
      makeGroup('gitSafety', groupC.settings),
    ];

    const pkgDir = writeInboxPackage(root, 'pkg-1', {
      version: 1,
      groups: {
        appearance: { theme: 'dark' },
        collaboration: { mode: 'review' },
        gitSafety: { level: 'strict' },
      },
    });
    const pkgFile = path.join(pkgDir, HANDOVER_SETTINGS_FILE);
    failTmpWrites(pkgFile, 2);

    const stop = startCloudHandoverSettings({
      membershipId: 'member-a',
      activeOwnerId: () => 'member-a',
      ownerDirectory: () => owner,
      userDataDirectory: () => root,
      warn,
      groups,
      platform: 'linux',
      intervalMs: 60_000,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(groupA.customized).toEqual({ theme: 'dark' });
    expect(groupB.customized).toEqual({});
    expect(groupC.customized).toEqual({});
    expect(fs.existsSync(pkgDir)).toBe(true);

    delete groupA.customized.theme;
    failB = false;

    await vi.advanceTimersByTimeAsync(5_000);
    expect(groupA.customized).toEqual({});
    expect(groupB.customized).toEqual({ mode: 'review' });
    expect(groupC.customized).toEqual({});
    expect(fs.existsSync(pkgDir)).toBe(true);

    delete groupB.customized.mode;
    failC = false;

    await vi.advanceTimersByTimeAsync(5_000);
    expect(groupA.customized).toEqual({});
    expect(groupB.customized).toEqual({});
    expect(groupC.customized).toEqual({ level: 'strict' });
    expect(groupA.settings.applyPatch).toHaveBeenCalledTimes(1);
    expect(groupB.settings.applyPatch).toHaveBeenCalledTimes(2);
    expect(groupC.settings.applyPatch).toHaveBeenCalledTimes(3);
    expect(fs.existsSync(pkgDir)).toBe(false);

    const published = path.join(owner, HANDOVER_SETTINGS_DIRECTORY, HANDOVER_SETTINGS_FILE);
    expect(JSON.parse(fs.readFileSync(published, 'utf8'))).toEqual({
      version: 1,
      groups: { gitSafety: { level: 'strict' } },
    });

    stop();
  });

  it('omits skipped groups from remaining snapshot when a later shrink succeeds', async () => {
    vi.useFakeTimers();
    const root = makeTempDir();
    const owner = path.join(root, 'owners', 'member-a');
    const warn = vi.fn();

    const groupA = createStore({}, ['theme']);
    let failB = true;
    const groupB = createStore({}, ['mode'], () => {
      if (failB) throw new Error('store B unavailable');
    });
    let failC = true;
    const groupC = createStore({}, ['level'], () => {
      if (failC) throw new Error('store C unavailable');
    });
    const groups = [
      makeGroup('appearance', groupA.settings),
      makeGroup('collaboration', groupB.settings),
      makeGroup('gitSafety', groupC.settings),
    ];

    const pkgDir = writeInboxPackage(root, 'pkg-1', {
      version: 1,
      groups: {
        appearance: { theme: 'dark' },
        collaboration: { mode: 'review' },
        gitSafety: { level: 'strict' },
      },
    });
    const pkgFile = path.join(pkgDir, HANDOVER_SETTINGS_FILE);
    failTmpWrites(pkgFile, 1);

    const stop = startCloudHandoverSettings({
      membershipId: 'member-a',
      activeOwnerId: () => 'member-a',
      ownerDirectory: () => owner,
      userDataDirectory: () => root,
      warn,
      groups,
      platform: 'linux',
      intervalMs: 60_000,
    });

    await vi.advanceTimersByTimeAsync(0);
    delete groupA.customized.theme;

    await vi.advanceTimersByTimeAsync(5_000);
    expect(groupA.customized).toEqual({});
    expect(JSON.parse(fs.readFileSync(pkgFile, 'utf8'))).toEqual({
      version: 1,
      groups: {
        collaboration: { mode: 'review' },
        gitSafety: { level: 'strict' },
      },
    });

    failB = false;
    failC = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(groupA.customized).toEqual({});
    expect(groupA.settings.applyPatch).toHaveBeenCalledTimes(1);
    expect(groupB.customized).toEqual({ mode: 'review' });
    expect(groupC.customized).toEqual({ level: 'strict' });
    expect(fs.existsSync(pkgDir)).toBe(false);

    stop();
  });

  it('applies group A from a replaced package with different content under the same directory name', async () => {
    vi.useFakeTimers();
    const root = makeTempDir();
    const owner = path.join(root, 'owners', 'member-a');
    const warn = vi.fn();

    const groupA = createStore({}, ['theme']);
    let failB = true;
    const groupB = createStore({}, ['mode'], () => {
      if (failB) throw new Error('store B unavailable');
    });
    const groups = [makeGroup('appearance', groupA.settings), makeGroup('collaboration', groupB.settings)];

    const pkgDir = writeInboxPackage(root, 'pkg-1', {
      version: 1,
      groups: {
        appearance: { theme: 'dark' },
        collaboration: { mode: 'review' },
      },
    });
    const pkgFile = path.join(pkgDir, HANDOVER_SETTINGS_FILE);
    failTmpWrites(pkgFile, 1);

    const stop = startCloudHandoverSettings({
      membershipId: 'member-a',
      activeOwnerId: () => 'member-a',
      ownerDirectory: () => owner,
      userDataDirectory: () => root,
      warn,
      groups,
      platform: 'linux',
      intervalMs: 60_000,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(groupA.customized).toEqual({ theme: 'dark' });
    expect(fs.existsSync(pkgDir)).toBe(true);

    delete groupA.customized.theme;
    fs.writeFileSync(
      pkgFile,
      JSON.stringify({
        version: 1,
        groups: {
          appearance: { theme: 'solarized' },
          collaboration: { mode: 'review' },
        },
      }),
    );
    failB = false;

    await vi.advanceTimersByTimeAsync(5_000);
    expect(groupA.customized).toEqual({ theme: 'solarized' });
    expect(groupA.settings.applyPatch).toHaveBeenCalledTimes(2);
    expect(groupB.customized).toEqual({ mode: 'review' });
    expect(fs.existsSync(pkgDir)).toBe(false);

    stop();
  });

  it('isolates completed group progress across separate packages even with identical content', async () => {
    vi.useFakeTimers();
    const root = makeTempDir();
    const owner = path.join(root, 'owners', 'member-a');
    const warn = vi.fn();

    let failSecondA = true;
    const groupA = createStore({}, ['theme'], (attempt) => {
      if (attempt === 2 && failSecondA) throw new Error('store A transient failure on pkg-2');
    });
    let failB = true;
    const groupB = createStore({}, ['mode'], () => {
      if (failB) throw new Error('store B unavailable');
    });
    const groups = [makeGroup('appearance', groupA.settings), makeGroup('collaboration', groupB.settings)];

    const payload = {
      version: 1,
      groups: {
        appearance: { theme: 'dark' },
        collaboration: { mode: 'review' },
      },
    };
    const pkg1Dir = writeInboxPackage(root, 'pkg-1', payload);
    const pkg2Dir = writeInboxPackage(root, 'pkg-2', payload);
    failTmpWrites(path.join(pkg1Dir, HANDOVER_SETTINGS_FILE), 1);

    const stop = startCloudHandoverSettings({
      membershipId: 'member-a',
      activeOwnerId: () => 'member-a',
      ownerDirectory: () => owner,
      userDataDirectory: () => root,
      warn,
      groups,
      platform: 'linux',
      intervalMs: 60_000,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(groupA.customized).toEqual({ theme: 'dark' });
    expect(groupA.settings.applyPatch).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(pkg1Dir)).toBe(true);
    expect(fs.existsSync(pkg2Dir)).toBe(true);

    delete groupA.customized.theme;
    failSecondA = false;
    failB = false;

    await vi.advanceTimersByTimeAsync(5_000);
    expect(groupA.customized).toEqual({ theme: 'dark' });
    expect(groupA.settings.applyPatch).toHaveBeenCalledTimes(3);
    expect(groupB.customized).toEqual({ mode: 'review' });
    expect(fs.existsSync(pkg1Dir)).toBe(false);
    expect(fs.existsSync(pkg2Dir)).toBe(false);

    stop();
  });

  it('isolates completed group progress across separate packages with distinct group A keys', async () => {
    vi.useFakeTimers();
    const root = makeTempDir();
    const owner = path.join(root, 'owners', 'member-a');
    const warn = vi.fn();

    let failSecondA = true;
    const groupA = createStore({}, ['theme', 'fontSize'], (attempt) => {
      if (attempt === 2 && failSecondA) throw new Error('store A transient failure on pkg-2');
    });
    let failB = true;
    const groupB = createStore({}, ['mode'], () => {
      if (failB) throw new Error('store B unavailable');
    });
    let failC = true;
    const groupC = createStore({}, ['level'], () => {
      if (failC) throw new Error('store C unavailable');
    });
    const groups = [
      makeGroup('appearance', groupA.settings),
      makeGroup('collaboration', groupB.settings),
      makeGroup('gitSafety', groupC.settings),
    ];

    const pkg1Dir = writeInboxPackage(root, 'pkg-1', {
      version: 1,
      groups: {
        appearance: { theme: 'dark' },
        collaboration: { mode: 'review' },
      },
    });
    const pkg2Dir = writeInboxPackage(root, 'pkg-2', {
      version: 1,
      groups: {
        appearance: { fontSize: 16 },
        gitSafety: { level: 'strict' },
      },
    });
    failTmpWrites(path.join(pkg1Dir, HANDOVER_SETTINGS_FILE), 1);

    const stop = startCloudHandoverSettings({
      membershipId: 'member-a',
      activeOwnerId: () => 'member-a',
      ownerDirectory: () => owner,
      userDataDirectory: () => root,
      warn,
      groups,
      platform: 'linux',
      intervalMs: 60_000,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(groupA.customized).toEqual({ theme: 'dark' });

    delete groupA.customized.theme;
    failSecondA = false;
    failB = false;
    failC = false;

    await vi.advanceTimersByTimeAsync(5_000);
    expect(groupA.customized).toEqual({ fontSize: 16 });
    expect(groupA.settings.applyPatch).toHaveBeenCalledTimes(3);
    expect(groupB.customized).toEqual({ mode: 'review' });
    expect(groupC.customized).toEqual({ level: 'strict' });
    expect(fs.existsSync(pkg1Dir)).toBe(false);
    expect(fs.existsSync(pkg2Dir)).toBe(false);

    stop();
  });

  it('does not carry progress across stop and restart', async () => {
    vi.useFakeTimers();
    const root = makeTempDir();
    const owner = path.join(root, 'owners', 'member-a');
    const warn = vi.fn();

    const groupA = createStore({}, ['theme']);
    let failB = true;
    const groupB = createStore({}, ['mode'], () => {
      if (failB) throw new Error('store B unavailable');
    });
    const groups = [makeGroup('appearance', groupA.settings), makeGroup('collaboration', groupB.settings)];

    const pkgDir = writeInboxPackage(root, 'pkg-1', {
      version: 1,
      groups: {
        appearance: { theme: 'dark' },
        collaboration: { mode: 'review' },
      },
    });
    failTmpWrites(path.join(pkgDir, HANDOVER_SETTINGS_FILE), 1);

    const stopFirst = startCloudHandoverSettings({
      membershipId: 'member-a',
      activeOwnerId: () => 'member-a',
      ownerDirectory: () => owner,
      userDataDirectory: () => root,
      warn,
      groups,
      platform: 'linux',
      intervalMs: 60_000,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(groupA.customized).toEqual({ theme: 'dark' });
    expect(fs.existsSync(pkgDir)).toBe(true);

    stopFirst();
    expect(fs.existsSync(path.join(owner, HANDOVER_SETTINGS_DIRECTORY, HANDOVER_SETTINGS_FILE))).toBe(false);

    delete groupA.customized.theme;
    failB = false;

    const stopSecond = startCloudHandoverSettings({
      membershipId: 'member-a',
      activeOwnerId: () => 'member-a',
      ownerDirectory: () => owner,
      userDataDirectory: () => root,
      warn,
      groups,
      platform: 'linux',
      intervalMs: 60_000,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(groupA.customized).toEqual({ theme: 'dark' });
    expect(groupA.settings.applyPatch).toHaveBeenCalledTimes(2);
    expect(groupB.customized).toEqual({ mode: 'review' });
    expect(fs.existsSync(pkgDir)).toBe(false);

    stopSecond();
  });

  it('clears progress when active owner switches away and back', async () => {
    vi.useFakeTimers();
    const root = makeTempDir();
    const owner = path.join(root, 'owners', 'member-a');
    const warn = vi.fn();

    const groupA = createStore({}, ['theme']);
    let failB = true;
    const groupB = createStore({}, ['mode'], () => {
      if (failB) throw new Error('store B unavailable');
    });
    const groups = [makeGroup('appearance', groupA.settings), makeGroup('collaboration', groupB.settings)];

    const pkgDir = writeInboxPackage(root, 'pkg-1', {
      version: 1,
      groups: {
        appearance: { theme: 'dark' },
        collaboration: { mode: 'review' },
      },
    });
    failTmpWrites(path.join(pkgDir, HANDOVER_SETTINGS_FILE), 1);

    let activeOwner: string | null = 'member-a';
    const stop = startCloudHandoverSettings({
      membershipId: 'member-a',
      activeOwnerId: () => activeOwner,
      ownerDirectory: () => owner,
      userDataDirectory: () => root,
      warn,
      groups,
      platform: 'linux',
      intervalMs: 60_000,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(groupA.customized).toEqual({ theme: 'dark' });
    expect(fs.existsSync(pkgDir)).toBe(true);

    activeOwner = 'member-b';
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fs.existsSync(pkgDir)).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);

    delete groupA.customized.theme;
    failB = false;
    activeOwner = 'member-a';

    await vi.advanceTimersByTimeAsync(5_000);
    expect(groupA.customized).toEqual({ theme: 'dark' });
    expect(groupA.settings.applyPatch).toHaveBeenCalledTimes(2);
    expect(groupB.customized).toEqual({ mode: 'review' });
    expect(fs.existsSync(pkgDir)).toBe(false);

    stop();
  });

  it('does not shrink, delete, publish, or record progress when stopped during an in-flight applyPatch', async () => {
    vi.useFakeTimers();
    const root = makeTempDir();
    const owner = path.join(root, 'owners', 'member-a');
    const warn = vi.fn();

    let releaseB: (() => void) | null = null;
    const groupA = createStore({}, ['theme']);
    const groupB = createStore({}, ['mode'], () => new Promise<void>((resolve) => {
      releaseB = resolve;
    }));
    const groups = [makeGroup('appearance', groupA.settings), makeGroup('collaboration', groupB.settings)];

    const initialPayload = {
      version: 1,
      groups: {
        appearance: { theme: 'dark' },
        collaboration: { mode: 'review' },
      },
    };
    const pkgDir = writeInboxPackage(root, 'pkg-1', initialPayload);
    const pkgFile = path.join(pkgDir, HANDOVER_SETTINGS_FILE);

    const stop = startCloudHandoverSettings({
      membershipId: 'member-a',
      activeOwnerId: () => 'member-a',
      ownerDirectory: () => owner,
      userDataDirectory: () => root,
      warn,
      groups,
      platform: 'linux',
      intervalMs: 60_000,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(releaseB).not.toBeNull();
    stop();
    releaseB!();
    await Promise.resolve();
    await Promise.resolve();

    expect(fs.existsSync(pkgDir)).toBe(true);
    expect(JSON.parse(fs.readFileSync(pkgFile, 'utf8'))).toEqual(initialPayload);
    expect(fs.existsSync(path.join(owner, HANDOVER_SETTINGS_DIRECTORY, HANDOVER_SETTINGS_FILE))).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('invalidates an in-flight pass and clears progress when an owner switch is observed while awaiting applyPatch', async () => {
    vi.useFakeTimers();
    const root = makeTempDir();
    const owner = path.join(root, 'owners', 'member-a');
    const warn = vi.fn();

    let releaseB: (() => void) | null = null;
    let failBFirst = true;
    const groupA = createStore({}, ['theme']);
    const groupB = createStore({}, ['mode'], (attempt) => {
      if (attempt === 1 && failBFirst) throw new Error('store B unavailable');
      if (attempt === 2) {
        return new Promise<void>((resolve) => {
          releaseB = resolve;
        });
      }
      return undefined;
    });
    const groups = [makeGroup('appearance', groupA.settings), makeGroup('collaboration', groupB.settings)];

    const initialPayload = {
      version: 1,
      groups: {
        appearance: { theme: 'dark' },
        collaboration: { mode: 'review' },
      },
    };
    const pkgDir = writeInboxPackage(root, 'pkg-1', initialPayload);
    const pkgFile = path.join(pkgDir, HANDOVER_SETTINGS_FILE);
    failTmpWrites(pkgFile, 1);

    let activeOwner: string | null = 'member-a';
    const stop = startCloudHandoverSettings({
      membershipId: 'member-a',
      activeOwnerId: () => activeOwner,
      ownerDirectory: () => owner,
      userDataDirectory: () => root,
      warn,
      groups,
      platform: 'linux',
      intervalMs: 60_000,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(groupA.customized).toEqual({ theme: 'dark' });
    delete groupA.customized.theme;
    failBFirst = false;

    await vi.advanceTimersByTimeAsync(5_000);
    expect(releaseB).not.toBeNull();
    expect(groupA.settings.applyPatch).toHaveBeenCalledTimes(1);

    activeOwner = 'member-b';
    await vi.advanceTimersByTimeAsync(5_000);
    activeOwner = 'member-a';
    releaseB!();
    await Promise.resolve();
    await Promise.resolve();

    expect(fs.existsSync(pkgDir)).toBe(true);
    expect(JSON.parse(fs.readFileSync(pkgFile, 'utf8'))).toEqual(initialPayload);
    expect(fs.existsSync(path.join(owner, HANDOVER_SETTINGS_DIRECTORY, HANDOVER_SETTINGS_FILE))).toBe(false);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(groupA.customized).toEqual({ theme: 'dark' });
    expect(groupA.settings.applyPatch).toHaveBeenCalledTimes(2);
    expect(groupB.customized).toEqual({ mode: 'review' });
    expect(fs.existsSync(pkgDir)).toBe(false);

    stop();
  });

  it('permanently invalidates the pass when assertWritable observes a transient owner switch without any timer tick', async () => {
    vi.useFakeTimers();
    const root = makeTempDir();
    const owner = path.join(root, 'owners', 'member-a');
    const warn = vi.fn();

    let activeOwner: string | null = 'member-a';
    let flipOnB = true;
    const groupA = createStore({}, ['theme']);
    const groupB = createStore({}, ['mode'], async (_attempt, assertWritable) => {
      if (!flipOnB) return;
      activeOwner = 'member-b';
      try {
        assertWritable?.();
      } finally {
        activeOwner = 'member-a';
      }
    });
    const groupC = createStore({}, ['level']);
    const groups = [
      makeGroup('appearance', groupA.settings),
      makeGroup('collaboration', groupB.settings),
      makeGroup('gitSafety', groupC.settings),
    ];

    const initialPayload = {
      version: 1,
      groups: {
        appearance: { theme: 'dark' },
        collaboration: { mode: 'review' },
        gitSafety: { level: 'strict' },
      },
    };
    const pkgDir = writeInboxPackage(root, 'pkg-1', initialPayload);
    const pkgFile = path.join(pkgDir, HANDOVER_SETTINGS_FILE);
    const published = path.join(owner, HANDOVER_SETTINGS_DIRECTORY, HANDOVER_SETTINGS_FILE);

    const stop = startCloudHandoverSettings({
      membershipId: 'member-a',
      activeOwnerId: () => activeOwner,
      ownerDirectory: () => owner,
      userDataDirectory: () => root,
      warn,
      groups,
      platform: 'linux',
      intervalMs: 60_000,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(groupA.customized).toEqual({ theme: 'dark' });
    expect(groupB.customized).toEqual({});
    expect(groupC.customized).toEqual({});
    expect(groupC.settings.applyPatch).toHaveBeenCalledTimes(0);
    expect(fs.existsSync(pkgDir)).toBe(true);
    expect(JSON.parse(fs.readFileSync(pkgFile, 'utf8'))).toEqual(initialPayload);
    expect(fs.existsSync(published)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(0);

    delete groupA.customized.theme;
    flipOnB = false;

    await vi.advanceTimersByTimeAsync(5_000);
    expect(groupA.customized).toEqual({ theme: 'dark' });
    expect(groupA.settings.applyPatch).toHaveBeenCalledTimes(2);
    expect(groupB.customized).toEqual({ mode: 'review' });
    expect(groupB.settings.applyPatch).toHaveBeenCalledTimes(2);
    expect(groupC.customized).toEqual({ level: 'strict' });
    expect(groupC.settings.applyPatch).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(pkgDir)).toBe(false);
    expect(JSON.parse(fs.readFileSync(published, 'utf8'))).toEqual(initialPayload);
    expect(warn).toHaveBeenCalledTimes(0);

    stop();
  });

  it('clears prior ENOSPC progress and stops remaining groups when assertWritable observes a transient owner switch on retry', async () => {
    vi.useFakeTimers();
    const root = makeTempDir();
    const owner = path.join(root, 'owners', 'member-a');
    const warn = vi.fn();

    let activeOwner: string | null = 'member-a';
    let failBFirst = true;
    let flipBSecond = true;
    let failCFirst = true;
    const groupA = createStore({}, ['theme']);
    const groupB = createStore({}, ['mode'], async (attempt, assertWritable) => {
      if (attempt === 1 && failBFirst) throw new Error('store B unavailable');
      if (attempt === 2 && flipBSecond) {
        activeOwner = 'member-b';
        try {
          assertWritable?.();
        } finally {
          activeOwner = 'member-a';
        }
      }
    });
    const groupC = createStore({}, ['level'], () => {
      if (failCFirst) throw new Error('store C unavailable');
    });
    const groups = [
      makeGroup('appearance', groupA.settings),
      makeGroup('collaboration', groupB.settings),
      makeGroup('gitSafety', groupC.settings),
    ];

    const initialPayload = {
      version: 1,
      groups: {
        appearance: { theme: 'dark' },
        collaboration: { mode: 'review' },
        gitSafety: { level: 'strict' },
      },
    };
    const pkgDir = writeInboxPackage(root, 'pkg-1', initialPayload);
    const pkgFile = path.join(pkgDir, HANDOVER_SETTINGS_FILE);
    const published = path.join(owner, HANDOVER_SETTINGS_DIRECTORY, HANDOVER_SETTINGS_FILE);
    failTmpWrites(pkgFile, 1);

    const stop = startCloudHandoverSettings({
      membershipId: 'member-a',
      activeOwnerId: () => activeOwner,
      ownerDirectory: () => owner,
      userDataDirectory: () => root,
      warn,
      groups,
      platform: 'linux',
      intervalMs: 60_000,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(groupA.customized).toEqual({ theme: 'dark' });
    expect(fs.existsSync(pkgDir)).toBe(true);
    expect(JSON.parse(fs.readFileSync(pkgFile, 'utf8'))).toEqual(initialPayload);
    const cCallsAfterPass1 = groupC.settings.applyPatch.mock.calls.length;
    const warnCountAfterPass1 = warn.mock.calls.length;
    expect(cCallsAfterPass1).toBe(1);
    expect(warnCountAfterPass1).toBe(1);

    delete groupA.customized.theme;
    failBFirst = false;

    await vi.advanceTimersByTimeAsync(5_000);
    expect(groupA.customized).toEqual({});
    expect(groupA.settings.applyPatch).toHaveBeenCalledTimes(1);
    expect(groupC.settings.applyPatch.mock.calls.length - cCallsAfterPass1).toBe(0);
    expect(warn.mock.calls.length - warnCountAfterPass1).toBe(0);
    expect(fs.existsSync(pkgDir)).toBe(true);
    expect(JSON.parse(fs.readFileSync(pkgFile, 'utf8'))).toEqual(initialPayload);
    expect(fs.existsSync(published)).toBe(false);

    flipBSecond = false;
    failCFirst = false;

    await vi.advanceTimersByTimeAsync(5_000);
    expect(groupA.customized).toEqual({ theme: 'dark' });
    expect(groupA.settings.applyPatch).toHaveBeenCalledTimes(2);
    expect(groupB.customized).toEqual({ mode: 'review' });
    expect(groupB.settings.applyPatch).toHaveBeenCalledTimes(3);
    expect(groupC.customized).toEqual({ level: 'strict' });
    expect(groupC.settings.applyPatch).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(pkgDir)).toBe(false);
    expect(JSON.parse(fs.readFileSync(published, 'utf8'))).toEqual(initialPayload);
    expect(warn.mock.calls.length - warnCountAfterPass1).toBe(0);

    stop();
  });

  it('retries package deletion without re-applying completed groups when rmSync fails after all groups succeed', async () => {
    vi.useFakeTimers();
    const root = makeTempDir();
    const owner = path.join(root, 'owners', 'member-a');
    const warn = vi.fn();

    const groupA = createStore({}, ['theme']);
    const groupB = createStore({}, ['mode']);
    const groups = [makeGroup('appearance', groupA.settings), makeGroup('collaboration', groupB.settings)];

    const pkgDir = writeInboxPackage(root, 'pkg-1', {
      version: 1,
      groups: {
        appearance: { theme: 'dark' },
        collaboration: { mode: 'review' },
      },
    });

    const originalRmSync = fs.rmSync;
    let failRmOnce = true;
    vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
      if (failRmOnce && target === pkgDir) {
        failRmOnce = false;
        const err = new Error('resource busy') as NodeJS.ErrnoException;
        err.code = 'EBUSY';
        throw err;
      }
      return originalRmSync(target, options);
    });

    const stop = startCloudHandoverSettings({
      membershipId: 'member-a',
      activeOwnerId: () => 'member-a',
      ownerDirectory: () => owner,
      userDataDirectory: () => root,
      warn,
      groups,
      platform: 'linux',
      intervalMs: 60_000,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(groupA.customized).toEqual({ theme: 'dark' });
    expect(groupB.customized).toEqual({ mode: 'review' });
    expect(fs.existsSync(pkgDir)).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);

    delete groupA.customized.theme;

    await vi.advanceTimersByTimeAsync(5_000);
    expect(groupA.customized).toEqual({});
    expect(groupB.customized).toEqual({ mode: 'review' });
    expect(groupA.settings.applyPatch).toHaveBeenCalledTimes(1);
    expect(groupB.settings.applyPatch).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(pkgDir)).toBe(false);

    const published = path.join(owner, HANDOVER_SETTINGS_DIRECTORY, HANDOVER_SETTINGS_FILE);
    expect(JSON.parse(fs.readFileSync(published, 'utf8'))).toEqual({
      version: 1,
      groups: { collaboration: { mode: 'review' } },
    });

    stop();
  });

  it('treats a no-op applyPatch return of false as completed so a later reset to default is preserved', async () => {
    vi.useFakeTimers();
    const root = makeTempDir();
    const owner = path.join(root, 'owners', 'member-a');
    const warn = vi.fn();

    const groupA = createStore({ theme: 'light' }, ['theme']);
    let failB = true;
    const groupB = createStore({}, ['mode'], () => {
      if (failB) throw new Error('store B unavailable');
    });
    const groups = [makeGroup('appearance', groupA.settings), makeGroup('collaboration', groupB.settings)];

    const pkgDir = writeInboxPackage(root, 'pkg-1', {
      version: 1,
      groups: {
        appearance: { theme: 'dark' },
        collaboration: { mode: 'review' },
      },
    });
    failTmpWrites(path.join(pkgDir, HANDOVER_SETTINGS_FILE), 1);

    const stop = startCloudHandoverSettings({
      membershipId: 'member-a',
      activeOwnerId: () => 'member-a',
      ownerDirectory: () => owner,
      userDataDirectory: () => root,
      warn,
      groups,
      platform: 'linux',
      intervalMs: 60_000,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(groupA.customized).toEqual({ theme: 'light' });
    expect(groupA.settings.applyPatch).toHaveBeenCalledTimes(1);

    delete groupA.customized.theme;
    failB = false;

    await vi.advanceTimersByTimeAsync(5_000);
    expect(groupA.customized).toEqual({});
    expect(groupA.settings.applyPatch).toHaveBeenCalledTimes(1);
    expect(groupB.customized).toEqual({ mode: 'review' });
    expect(fs.existsSync(pkgDir)).toBe(false);

    stop();
  });

  it('preserves progress across a transient readFileSync error and skips completed groups after recovery', async () => {
    vi.useFakeTimers();
    const root = makeTempDir();
    const owner = path.join(root, 'owners', 'member-a');
    const warn = vi.fn();

    const groupA = createStore({}, ['theme']);
    let failB = true;
    const groupB = createStore({}, ['mode'], () => {
      if (failB) throw new Error('store B unavailable');
    });
    const groups = [makeGroup('appearance', groupA.settings), makeGroup('collaboration', groupB.settings)];

    const pkgDir = writeInboxPackage(root, 'pkg-1', {
      version: 1,
      groups: {
        appearance: { theme: 'dark' },
        collaboration: { mode: 'review' },
      },
    });
    const pkgFile = path.join(pkgDir, HANDOVER_SETTINGS_FILE);
    failTmpWrites(pkgFile, 1);

    const stop = startCloudHandoverSettings({
      membershipId: 'member-a',
      activeOwnerId: () => 'member-a',
      ownerDirectory: () => owner,
      userDataDirectory: () => root,
      warn,
      groups,
      platform: 'linux',
      intervalMs: 60_000,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(groupA.customized).toEqual({ theme: 'dark' });
    delete groupA.customized.theme;

    const originalReadFileSync = fs.readFileSync;
    let failReadOnce = true;
    vi.spyOn(fs, 'readFileSync').mockImplementation((...args: Parameters<typeof fs.readFileSync>) => {
      if (failReadOnce && args[0] === pkgFile) {
        failReadOnce = false;
        const err = new Error('transient read error') as NodeJS.ErrnoException;
        err.code = 'EIO';
        throw err;
      }
      return originalReadFileSync(...args);
    });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(groupA.customized).toEqual({});
    expect(groupA.settings.applyPatch).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(pkgDir)).toBe(true);

    failB = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(groupA.customized).toEqual({});
    expect(groupA.settings.applyPatch).toHaveBeenCalledTimes(1);
    expect(groupB.customized).toEqual({ mode: 'review' });
    expect(fs.existsSync(pkgDir)).toBe(false);

    stop();
  });

  it('prunes progress when a package vanishes so a re-created package with identical content applies fresh', async () => {
    vi.useFakeTimers();
    const root = makeTempDir();
    const owner = path.join(root, 'owners', 'member-a');
    const warn = vi.fn();

    const groupA = createStore({}, ['theme']);
    let failB = true;
    const groupB = createStore({}, ['mode'], () => {
      if (failB) throw new Error('store B unavailable');
    });
    const groups = [makeGroup('appearance', groupA.settings), makeGroup('collaboration', groupB.settings)];

    const payload = {
      version: 1,
      groups: {
        appearance: { theme: 'dark' },
        collaboration: { mode: 'review' },
      },
    };
    const pkg1Dir = writeInboxPackage(root, 'pkg-1', payload);
    const pkg2Dir = writeInboxPackage(root, 'pkg-2', {
      version: 1,
      groups: {
        collaboration: { mode: 'review' },
      },
    });
    failTmpWrites(path.join(pkg1Dir, HANDOVER_SETTINGS_FILE), 1);

    const stop = startCloudHandoverSettings({
      membershipId: 'member-a',
      activeOwnerId: () => 'member-a',
      ownerDirectory: () => owner,
      userDataDirectory: () => root,
      warn,
      groups,
      platform: 'linux',
      intervalMs: 60_000,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(groupA.customized).toEqual({ theme: 'dark' });
    delete groupA.customized.theme;

    fs.rmSync(pkg1Dir, { recursive: true, force: true });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fs.existsSync(pkg2Dir)).toBe(true);

    writeInboxPackage(root, 'pkg-1', payload);
    failB = false;

    await vi.advanceTimersByTimeAsync(5_000);
    expect(groupA.customized).toEqual({ theme: 'dark' });
    expect(groupA.settings.applyPatch).toHaveBeenCalledTimes(2);
    expect(groupB.customized).toEqual({ mode: 'review' });
    expect(fs.existsSync(pkg1Dir)).toBe(false);
    expect(fs.existsSync(pkg2Dir)).toBe(false);

    stop();
  });

  it('keeps public applyHandoverInbox return value and single-shot semantics unchanged', async () => {
    const root = makeTempDir();
    const groupA = createStore({}, ['theme']);
    let failB = true;
    const groupB = createStore({}, ['mode'], () => {
      if (failB) throw new Error('store B unavailable');
    });
    const groups = [makeGroup('appearance', groupA.settings), makeGroup('collaboration', groupB.settings)];

    const pkgDir = writeInboxPackage(root, 'pkg-1', {
      version: 1,
      groups: {
        appearance: { theme: 'dark' },
        collaboration: { mode: 'review' },
      },
    });
    failTmpWrites(path.join(pkgDir, HANDOVER_SETTINGS_FILE), 1);

    expect(await applyHandoverInbox(root, groups, 'linux')).toEqual(['appearance']);
    delete groupA.customized.theme;
    failB = false;
    expect((await applyHandoverInbox(root, groups, 'linux')).sort()).toEqual(['appearance', 'collaboration']);
    expect(groupA.customized).toEqual({ theme: 'dark' });
    expect(groupB.customized).toEqual({ mode: 'review' });
    expect(fs.existsSync(pkgDir)).toBe(false);
  });
});
