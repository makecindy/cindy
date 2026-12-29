import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { configureOwnerContext } from '../../ownerContext.js';
import type { SetupSettingsGroup } from '../../setup-migration/settingsGroups.js';
import { SETUP_SETTINGS_GROUPS } from '../../setup-migration/settingsGroups.js';
import { configureUserDataDir, getUserDataDir } from '../../userDataPath.js';
import {
  applyHandoverInbox,
  collectHandoverSettings,
  HANDOVER_SETTINGS_FILE,
  startCloudHandoverSettings,
  writeHandoverSettings,
} from '../handoverSettings.js';

const defaultUserDataDir = getUserDataDir();
const temporary: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  configureUserDataDir(defaultUserDataDir);
  for (const directory of temporary.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});
const directory = () => {
  const created = fs.mkdtempSync(path.join(os.tmpdir(), 'handover-settings-'));
  temporary.push(created);
  return created;
};

function store(customized: Record<string, unknown>, knownKeys: string[] = Object.keys(customized)) {
  const applyPatch = vi.fn(async (select: (here: Record<string, unknown>) => Record<string, unknown>, assertWritable?: () => void) => {
    assertWritable?.();
    const values = Object.fromEntries(Object.entries(select({ ...customized })).filter(([key]) => knownKeys.includes(key)));
    if (Object.keys(values).length === 0) return false;
    assertWritable?.();
    Object.assign(customized, values);
    return true;
  });
  return { customized, settings: { readCustomized: () => ({ ...customized }), applyPatch } };
}
const group = (id: string, settings: SetupSettingsGroup['settings'], platforms?: NodeJS.Platform[]): SetupSettingsGroup => ({ id, settings, ...(platforms ? { platforms } : {}) });
const inbox = (root: string, id: string, body: string) => {
  const target = path.join(root, 'handover-inbox', id);
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, HANDOVER_SETTINGS_FILE), body);
  return target;
};
const bindTestOwner = (root: string, readOwner: () => string | null) => {
  configureUserDataDir(root);
  configureOwnerContext({
    read: () => ({ dataOwnerId: readOwner(), generation: 1, boundaryPending: false }),
    fallbackBaseDir: () => root,
  });
};

describe('handover settings snapshot', () => {
  it('holds what the owner changed, and nothing about how this installation updates or another platform', () => {
    const appearance = store({ theme: 'dark' }), untouched = store({}), update = store({ enabled: false }), menubar = store({ visible: false });
    const broken = { readCustomized: () => { throw new Error('unreadable'); }, applyPatch: async () => false };
    const groups = [group('appearance', appearance.settings), group('collaboration', untouched.settings), group('autoUpdate', update.settings),
      group('updateChannel', update.settings), group('menubar', menubar.settings, ['darwin']), group('gitSafety', broken)];
    expect(collectHandoverSettings(groups, 'linux')).toEqual({ version: 1, groups: { appearance: { theme: 'dark' } } });
  });

  it('never offers the stores that decide how the app updates itself', () => {
    const ids = SETUP_SETTINGS_GROUPS.map((entry) => entry.id);
    expect(ids).toEqual(expect.arrayContaining(['autoUpdate', 'updateChannel']));
    const all = SETUP_SETTINGS_GROUPS.map((entry) => group(entry.id, store({ value: 1 }).settings, entry.platforms ? [...entry.platforms] : undefined));
    const collected = Object.keys(collectHandoverSettings(all, 'linux').groups);
    expect(collected).not.toContain('autoUpdate');
    expect(collected).not.toContain('updateChannel');
    expect(collected).toContain('appearance');
  });

  it('is written where CIS looks for it, privately, and only when it changed', () => {
    const owner = directory(), appearance = store({ theme: 'dark' }), groups = [group('appearance', appearance.settings)];
    expect(writeHandoverSettings(owner, groups, 'linux')).toBe(true);
    const file = path.join(owner, 'handover', HANDOVER_SETTINGS_FILE);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ version: 1, groups: { appearance: { theme: 'dark' } } });
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.dirname(file))).toEqual([HANDOVER_SETTINGS_FILE]);
    expect(writeHandoverSettings(owner, groups, 'linux')).toBe(false);
    appearance.customized.theme = 'light';
    expect(writeHandoverSettings(owner, groups, 'linux')).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).groups.appearance.theme).toBe('light');
  });
});

describe('handover settings inbox', () => {
  it('fills in what the receiver left at the defaults and keeps every choice they made', async () => {
    const root = directory();
    const appearance = store({ theme: 'light' }, ['theme', 'fontSize']), collaboration = store({}, ['mode']), update = store({}, ['enabled']);
    const groups = [group('appearance', appearance.settings), group('collaboration', collaboration.settings), group('autoUpdate', update.settings)];
    const entry = inbox(root, 'handover-1', JSON.stringify({ version: 1, groups: {
      appearance: { theme: 'dark', fontSize: 15, unknownKey: true }, collaboration: { mode: 'review' }, autoUpdate: { enabled: false }, somethingNew: { a: 1 } } }));
    expect((await applyHandoverInbox(root, groups, 'linux')).sort()).toEqual(['appearance', 'collaboration']);
    expect(appearance.customized).toEqual({ theme: 'light', fontSize: 15 });
    expect(collaboration.customized).toEqual({ mode: 'review' });
    expect(update.settings.applyPatch).not.toHaveBeenCalled();
    expect(fs.existsSync(entry)).toBe(false);
    expect(await applyHandoverInbox(root, groups, 'linux')).toEqual([]);
  });

  it('discards an entry it cannot use without touching any setting', async () => {
    const root = directory(), appearance = store({}, ['theme']), groups = [group('appearance', appearance.settings)];
    const entries = [inbox(root, 'not-json', '{'), inbox(root, 'wrong-version', JSON.stringify({ version: 2, groups: { appearance: { theme: 'dark' } } })),
      inbox(root, 'wrong-shape', JSON.stringify({ version: 1, groups: { appearance: ['dark'] } })), inbox(root, 'too-large', JSON.stringify({ version: 1, groups: { appearance: { theme: 'x'.repeat(300_000) } } }))];
    fs.mkdirSync(path.join(root, 'handover-inbox', 'empty'));
    expect(await applyHandoverInbox(root, groups, 'linux')).toEqual([]);
    expect(appearance.customized).toEqual({});
    for (const entry of entries) expect(fs.existsSync(entry)).toBe(false);
    expect(await applyHandoverInbox(directory(), groups, 'linux')).toEqual([]);
  });
});

describe('cloud handover settings lifecycle', () => {
  it('waits for the instance member, applies the inbox once, then keeps the snapshot current until quit', async () => {
    vi.useFakeTimers();
    const root = directory(), owner = path.join(root, 'owners', 'key'), warn = vi.fn();
    inbox(root, 'handover-1', JSON.stringify({ version: 1, groups: {} }));
    let active: string | null = null;
    bindTestOwner(root, () => active);
    const stop = startCloudHandoverSettings({ membershipId: 'member-a', activeOwnerId: () => active, ownerDirectory: () => owner, userDataDirectory: () => root, warn, intervalMs: 60_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fs.existsSync(path.join(root, 'handover-inbox', 'handover-1'))).toBe(true);
    expect(fs.existsSync(path.join(owner, 'handover'))).toBe(false);
    active = 'member-b';
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fs.existsSync(path.join(owner, 'handover'))).toBe(false);
    active = 'member-a';
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fs.existsSync(path.join(root, 'handover-inbox', 'handover-1'))).toBe(false);
    const file = path.join(owner, 'handover', HANDOVER_SETTINGS_FILE);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).version).toBe(1);
    fs.rmSync(file);
    stop();
    expect(fs.existsSync(file)).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(['ebusy-rewrite-ok', 'enospc-rewrite-fails'] as const)('preserves failed groups on partial write error (%s), retries via early polling, and keeps local edits made before retry', async (mode) => {
    vi.useFakeTimers();
    const root = directory(), owner = path.join(root, 'owners', 'member-a'), warn = vi.fn();
    bindTestOwner(root, () => 'member-a');
    const providerOrderGroup = SETUP_SETTINGS_GROUPS.find((entry) => entry.id === 'providerOrder')!;
    const modelVisibilityGroup = SETUP_SETTINGS_GROUPS.find((entry) => entry.id === 'modelVisibility')!;
    const providerOrderState: Record<string, unknown> = {};
    const modelVisibilityState: Record<string, unknown> = {};
    const providerOrderMock = store(providerOrderState, ['providerOrder', 'extra']);
    const modelVisibilityMock = store(modelVisibilityState, ['disabledModels', 'hiddenProviders']);
    vi.spyOn(providerOrderGroup.settings, 'readCustomized').mockImplementation(() => providerOrderMock.settings.readCustomized());
    vi.spyOn(providerOrderGroup.settings, 'applyPatch').mockImplementation((select, assertWritable) =>
      providerOrderMock.settings.applyPatch(select, assertWritable));
    let failVisibility = true;
    vi.spyOn(modelVisibilityGroup.settings, 'readCustomized').mockImplementation(() => modelVisibilityMock.settings.readCustomized());
    vi.spyOn(modelVisibilityGroup.settings, 'applyPatch').mockImplementation(async (select, assertWritable) => {
      if (failVisibility) {
        throw Object.assign(new Error(mode === 'enospc-rewrite-fails' ? 'no space left on device' : 'busy'), {
          code: mode === 'enospc-rewrite-fails' ? 'ENOSPC' : 'EBUSY',
        });
      }
      return modelVisibilityMock.settings.applyPatch(select, assertWritable);
    });
    const entry = inbox(root, 'handover-1', JSON.stringify({
      version: 1,
      groups: {
        providerOrder: { providerOrder: ['openai', 'anthropic'], extra: 'cloud' },
        modelVisibility: { hiddenProviders: ['xd'], disabledModels: ['m1'] },
      },
    }));
    const realRename = fs.renameSync;
    const renameSpy = mode === 'enospc-rewrite-fails'
      ? vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (String(to) === path.join(entry, HANDOVER_SETTINGS_FILE)) {
          throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
        }
        return realRename(from, to);
      })
      : null;

    const stop = startCloudHandoverSettings({
      membershipId: 'member-a',
      activeOwnerId: () => 'member-a',
      ownerDirectory: () => owner,
      userDataDirectory: () => root,
      warn,
      intervalMs: 60_000,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(providerOrderState).toEqual({ providerOrder: ['openai', 'anthropic'], extra: 'cloud' });
    expect(modelVisibilityState).toEqual({});
    expect(fs.existsSync(entry)).toBe(true);
    expect(fs.readdirSync(entry)).toEqual([HANDOVER_SETTINGS_FILE]);
    expect(fs.existsSync(path.join(owner, 'handover', HANDOVER_SETTINGS_FILE))).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);

    renameSpy?.mockRestore();
    providerOrderState.extra = 'local-edit';
    modelVisibilityState.hiddenProviders = ['local-hidden'];
    failVisibility = false;

    await vi.advanceTimersByTimeAsync(5_000);
    expect(fs.existsSync(entry)).toBe(false);
    expect(providerOrderState).toEqual({ providerOrder: ['openai', 'anthropic'], extra: 'local-edit' });
    expect(modelVisibilityState).toEqual({ hiddenProviders: ['local-hidden'], disabledModels: ['m1'] });
    const snapshot = JSON.parse(fs.readFileSync(path.join(owner, 'handover', HANDOVER_SETTINGS_FILE), 'utf8'));
    expect(snapshot.groups.providerOrder).toEqual({ providerOrder: ['openai', 'anthropic'], extra: 'local-edit' });
    expect(snapshot.groups.modelVisibility).toEqual({ hiddenProviders: ['local-hidden'], disabledModels: ['m1'] });
    stop();
  });

  it('preserves handover entry on transient EIO/EBUSY read error and deletes it once a retry succeeds', async () => {
    const root = directory();
    const appearance = store({}, ['theme']);
    const groups = [group('appearance', appearance.settings)];
    const entry = inbox(root, 'handover-eio', JSON.stringify({ version: 1, groups: { appearance: { theme: 'dark' } } }));
    const targetFile = path.join(entry, HANDOVER_SETTINGS_FILE);

    const realLstat = fs.lstatSync;
    const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation((p, options) => {
      if (String(p) === targetFile) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return realLstat(p, options as never);
    });
    expect(await applyHandoverInbox(root, groups, 'linux')).toEqual([]);
    expect(fs.existsSync(entry)).toBe(true);
    expect(appearance.customized).toEqual({});
    lstatSpy.mockRestore();

    const realRead = fs.readFileSync;
    const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation((p, options) => {
      if (String(p) === targetFile) throw Object.assign(new Error('io error'), { code: 'EIO' });
      return realRead(p, options as never);
    });
    expect(await applyHandoverInbox(root, groups, 'linux')).toEqual([]);
    expect(fs.existsSync(entry)).toBe(true);
    expect(appearance.customized).toEqual({});
    readSpy.mockRestore();

    expect(await applyHandoverInbox(root, groups, 'linux')).toEqual(['appearance']);
    expect(appearance.customized).toEqual({ theme: 'dark' });
    expect(fs.existsSync(entry)).toBe(false);
  });

  it('removes a valid no-op or filtered handover package without modifying excluded groups', async () => {
    const root = directory();
    const appearance = store({ theme: 'light' }, ['theme']);
    const update = store({ enabled: true }, ['enabled']);
    const channel = store({ channel: 'stable' }, ['channel']);
    const menubar = store({}, ['visible']);
    const groups = [
      group('appearance', appearance.settings),
      group('autoUpdate', update.settings),
      group('updateChannel', channel.settings),
      group('menubar', menubar.settings, ['darwin']),
    ];
    const entry = inbox(root, 'handover-noop', JSON.stringify({
      version: 1,
      groups: {
        appearance: { theme: 'dark' },
        autoUpdate: { enabled: false },
        updateChannel: { channel: 'beta' },
        menubar: { visible: false },
        somethingNew: { flag: true },
      },
    }));

    expect(await applyHandoverInbox(root, groups, 'linux')).toEqual([]);
    expect(fs.existsSync(entry)).toBe(false);
    expect(appearance.customized).toEqual({ theme: 'light' });
    expect(update.settings.applyPatch).not.toHaveBeenCalled();
    expect(channel.settings.applyPatch).not.toHaveBeenCalled();
    expect(menubar.settings.applyPatch).not.toHaveBeenCalled();
  });

  it.each(['member-b', null] as const)('blocks first-group fixed-path sessionRuntimeFallback write when activeOwnerId switches to %s immediately after start', async (nextOwner) => {
    const root = directory();
    const ownerA = path.join(root, 'owners', 'member-a');
    const ownerB = path.join(root, 'owners', 'member-b');
    const warn = vi.fn();
    let active: string | null = 'member-a';
    bindTestOwner(root, () => active);
    const fallbackGroup = SETUP_SETTINGS_GROUPS.find((item) => item.id === 'sessionRuntimeFallback')!;
    const settled = Promise.withResolvers<void>();
    const originalApplyPatch = fallbackGroup.settings.applyPatch.bind(fallbackGroup.settings);
    vi.spyOn(fallbackGroup.settings, 'applyPatch').mockImplementation((select, assertWritable) =>
      originalApplyPatch(select, assertWritable).finally(() => settled.resolve()),
    );
    const entry = inbox(root, 'handover-fixed', JSON.stringify({
      version: 1,
      groups: { sessionRuntimeFallback: { enabled: true } },
    }));

    const stop = startCloudHandoverSettings({
      membershipId: 'member-a',
      activeOwnerId: () => active,
      ownerDirectory: () => (active === 'member-b' ? ownerB : ownerA),
      userDataDirectory: () => root,
      warn,
      intervalMs: 60_000,
    });
    active = nextOwner;
    await settled.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(fs.existsSync(path.join(root, 'session-runtime-fallback-settings.json'))).toBe(false);
    expect(fs.existsSync(entry)).toBe(true);
    expect(fs.existsSync(path.join(ownerA, 'handover', HANDOVER_SETTINGS_FILE))).toBe(false);
    expect(fs.existsSync(path.join(ownerB, 'handover', HANDOVER_SETTINGS_FILE))).toBe(false);
    stop();
  });

  it.each(['member-b', null] as const)('aborts first and subsequent groups, keeps the package, and skips writing into the new owner when activeOwnerId switches to %s mid-apply', async (nextOwner) => {
    vi.useFakeTimers();
    const root = directory();
    const ownerA = path.join(root, 'owners', 'member-a');
    const ownerB = path.join(root, 'owners', 'member-b');
    const warn = vi.fn();
    let active: string | null = 'member-a';
    bindTestOwner(root, () => active);
    const releaseFirst = Promise.withResolvers<void>();
    const providerOrderGroup = SETUP_SETTINGS_GROUPS.find((entry) => entry.id === 'providerOrder')!;
    const modelVisibilityGroup = SETUP_SETTINGS_GROUPS.find((entry) => entry.id === 'modelVisibility')!;
    const providerOrderState: Record<string, unknown> = {};
    const modelVisibilityState: Record<string, unknown> = {};
    const providerOrderMock = store(providerOrderState, ['providerOrder']);
    const modelVisibilityMock = store(modelVisibilityState, ['hiddenProviders']);
    vi.spyOn(providerOrderGroup.settings, 'readCustomized').mockImplementation(() => providerOrderMock.settings.readCustomized());
    let holdFirst = true;
    const providerApplySpy = vi.spyOn(providerOrderGroup.settings, 'applyPatch').mockImplementation(async (select, assertWritable) => {
      if (holdFirst) {
        holdFirst = false;
        await releaseFirst.promise;
      }
      return providerOrderMock.settings.applyPatch(select, assertWritable);
    });
    vi.spyOn(modelVisibilityGroup.settings, 'readCustomized').mockImplementation(() => modelVisibilityMock.settings.readCustomized());
    const visibilityApplySpy = vi.spyOn(modelVisibilityGroup.settings, 'applyPatch').mockImplementation((select, assertWritable) =>
      modelVisibilityMock.settings.applyPatch(select, assertWritable));
    const entry = inbox(root, 'handover-switch', JSON.stringify({
      version: 1,
      groups: {
        providerOrder: { providerOrder: ['openai'] },
        modelVisibility: { hiddenProviders: ['xd'] },
      },
    }));

    const stop = startCloudHandoverSettings({
      membershipId: 'member-a',
      activeOwnerId: () => active,
      ownerDirectory: () => (active === 'member-b' ? ownerB : ownerA),
      userDataDirectory: () => root,
      warn,
      intervalMs: 60_000,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(providerApplySpy).toHaveBeenCalledTimes(1);

    active = nextOwner;
    releaseFirst.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(providerOrderState).toEqual({});
    expect(visibilityApplySpy).not.toHaveBeenCalled();
    expect(fs.existsSync(entry)).toBe(true);
    expect(fs.existsSync(path.join(ownerB, 'handover', HANDOVER_SETTINGS_FILE))).toBe(false);
    expect(fs.existsSync(path.join(ownerA, 'handover', HANDOVER_SETTINGS_FILE))).toBe(false);

    active = 'member-a';
    await vi.advanceTimersByTimeAsync(5_000);
    expect(providerOrderState).toEqual({ providerOrder: ['openai'] });
    expect(modelVisibilityState).toEqual({ hiddenProviders: ['xd'] });
    expect(fs.existsSync(entry)).toBe(false);
    expect(fs.existsSync(path.join(ownerA, 'handover', HANDOVER_SETTINGS_FILE))).toBe(true);
    expect(fs.existsSync(path.join(ownerB, 'handover', HANDOVER_SETTINGS_FILE))).toBe(false);
    stop();
  });

  it('preserves the previous snapshot and retries when readCustomized throws EIO after inbox retry succeeds', async () => {
    vi.useFakeTimers();
    const root = directory();
    const owner = path.join(root, 'owners', 'member-a');
    const warn = vi.fn();
    bindTestOwner(root, () => 'member-a');
    const snapshotDir = path.join(owner, 'handover');
    const snapshotFile = path.join(snapshotDir, HANDOVER_SETTINGS_FILE);
    const previousSnapshot = JSON.stringify({ version: 1, groups: { providerOrder: { providerOrder: ['xd', 'old'] } } });
    fs.mkdirSync(snapshotDir, { recursive: true });
    fs.writeFileSync(snapshotFile, previousSnapshot);

    const providerOrderGroup = SETUP_SETTINGS_GROUPS.find((entry) => entry.id === 'providerOrder')!;
    const providerOrderState: Record<string, unknown> = {};
    const providerOrderMock = store(providerOrderState, ['providerOrder']);
    let failApply = true;
    let failRead = true;
    vi.spyOn(providerOrderGroup.settings, 'applyPatch').mockImplementation(async (select, assertWritable) => {
      if (failApply) {
        failApply = false;
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      return providerOrderMock.settings.applyPatch(select, assertWritable);
    });
    vi.spyOn(providerOrderGroup.settings, 'readCustomized').mockImplementation(() => {
      if (failRead) throw Object.assign(new Error('io error'), { code: 'EIO' });
      return providerOrderMock.settings.readCustomized();
    });
    const entry = inbox(root, 'handover-read-eio', JSON.stringify({
      version: 1,
      groups: { providerOrder: { providerOrder: ['xd', 'new'] } },
    }));

    const stop = startCloudHandoverSettings({
      membershipId: 'member-a',
      activeOwnerId: () => 'member-a',
      ownerDirectory: () => owner,
      userDataDirectory: () => root,
      warn,
      intervalMs: 60_000,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(fs.existsSync(entry)).toBe(true);
    expect(fs.readFileSync(snapshotFile, 'utf8')).toBe(previousSnapshot);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(providerOrderState).toEqual({ providerOrder: ['xd', 'new'] });
    expect(fs.existsSync(entry)).toBe(false);
    expect(fs.readFileSync(snapshotFile, 'utf8')).toBe(previousSnapshot);

    failRead = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(JSON.parse(fs.readFileSync(snapshotFile, 'utf8')).groups.providerOrder).toEqual({ providerOrder: ['xd', 'new'] });

    failRead = true;
    expect(() => writeHandoverSettings(owner, [providerOrderGroup], 'linux')).toThrow('io error');
    expect(JSON.parse(fs.readFileSync(snapshotFile, 'utf8')).groups.providerOrder).toEqual({ providerOrder: ['xd', 'new'] });
    stop();
  });
});
