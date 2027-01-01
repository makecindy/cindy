import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, onTestFinished, vi } from 'vitest';

import type { SetupSnapshotRequest } from '@cindy/device-link';
import type { IpcMainInvokeEvent } from 'electron';

import { AppShortcutStore } from '../../app-shortcuts/AppShortcutStore.js';
import { createOverrideSettingsFile } from '../../maker-host/override-settings-file.js';
import { getSkillInstallLockOwner, tryAcquireSkillInstallLock } from '../../skillhub/installLock.js';
import type { Skill } from '../../skillhub/scanner.js';
import { setupLocalSkillState, setupSkillEnabledSetter, setupSkillLookup } from '../setupLocalSkillPortsCore.js';
import {
  createSetupMigrationService,
  type PersistedSetupMigrationState,
  type SetupDeviceFact,
  type SetupMigrationServiceDeps,
} from '../service.js';
import { answerSetupWindow, installSetupWindow, invokeSetupWindow } from '../setupWindowCore.js';
import { snapshot } from './fixtures.js';
import type { SetupTransferApplyDeps } from '../transferApply.js';

const applyLog = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn(), trace: vi.fn(), fatal: vi.fn() }));
vi.mock('../../logger.js', () => ({ createLogger: () => applyLog }));

const device = (overrides: Partial<SetupDeviceFact> = {}): SetupDeviceFact => ({
  deviceId: 'dev-old',
  name: 'Mac mini',
  platform: 'darwin',
  online: true,
  remoteControlEnabled: true,
  controlEnabled: true,
  isSelf: false,
  lastSeenAt: '2026-10-19T00:00:00.000Z',
  ...overrides,
});

function harness(overrides: Partial<SetupMigrationServiceDeps> = {}, apply: Partial<SetupMigrationServiceDeps['apply']> = {}) {
  let owner: string | null = 'owner-a';
  let state: PersistedSetupMigrationState = { lastRun: null, suggestionDismissed: false };
  const remote = vi.fn(async (_deviceId: string, request: SetupSnapshotRequest): Promise<unknown> =>
    request.action === 'caps'
      ? { setupSnapshot: 1 }
      : snapshot({ skills: [{ name: 'deploy', version: '1.0.0', catalogScope: 'market', origin: 'installed', enabled: true }] }),
  );
  const deps: SetupMigrationServiceDeps = {
    platform: 'darwin',
    now: () => 1000,
    ownerKey: () => owner,
    listDevices: async () => [
      device(),
      device({ deviceId: 'phone', platform: 'ios' }),
      device({ deviceId: 'self', isSelf: true }),
      device({ deviceId: 'pc', name: 'Office PC', platform: 'win32', remoteControlEnabled: false }),
    ],
    invokeRemote: remote,
    targetGhosts: () => [],
    catalog: async () => new Map(),
    marketNames: async () => new Set(),
    localSkills: async () => new Map(),
    mcpIds: async () => new Set(),
    providerIds: async () => new Set(),
    builtinTools: async () => new Map(),
    access: () => ({ remoteControlEnabled: false, keepAwake: false }),
    builtinKeys: () => new Set(),
    sshHostIds: async () => new Set(),
    transfer: () => ({
      transfer: vi.fn(),
      createProvider: vi.fn(),
      createMcpServer: vi.fn<SetupTransferApplyDeps['createMcpServer']>(async () => ({
        configurationSaved: true, token: 'not-requested', refreshError: null,
      })),
      hasBuiltinKey: () => false,
      storeBuiltinKey: vi.fn(),
      pluginInstanceKey: () => null,
      storePluginSecrets: vi.fn(),
      generateSshKey: vi.fn(),
      addSshHost: vi.fn(),
    }),
    settingsGroups: [],
    apply: {
      marketNames: async () => new Set(),
      addMarketSource: vi.fn(),
      pluginDetail: vi.fn(),
      installPlugin: vi.fn(),
      findGhost: () => null,
      setPluginEnabled: vi.fn(),
      installSkill: vi.fn(async (name: string) => ({ absolutePath: `/s/${name}` })),
      setSkillEnabled: vi.fn(),
      findSkill: vi.fn(async () => null),
      pluginSetupMissing: () => null,
      ...apply,
    },
    readState: () => state,
    writeState: async (next) => {
      state = next;
    },
    checklistItemDone: () => null,
    looksNew: async () => true,
    legacyMigrated: () => false,
    source: {
      platform: 'darwin',
      now: () => 5,
      settingsGroups: [],
      readRendererPrefs: async () => null,
      readPlugins: async () => ({ ghosts: [], market: [] }),
      pluginSetupReady: () => null,
      readMarketSources: async () => [],
      readSkills: async () => [],
      readMcpServers: async () => [],
      readProviders: async () => [],
      isUserProvider: () => true,
      readBuiltinToolOverrides: async () => [],
      readAccess: () => ({ remoteControlEnabled: true, remoteDesktopEnabled: false, keepAwake: false }),
      readHints: async () => ({ builtinKeys: [], imChannels: [], sshHostCount: 0 }),
      readSshHosts: async () => [],
    },
    ...overrides,
  };
  return {
    service: createSetupMigrationService(deps),
    deps,
    remote,
    setOwner: (next: string | null) => {
      owner = next;
    },
    state: () => state,
  };
}

describe('installed skill migration receipts', () => {
  const key = 'skill:deploy';

  function installedSkill() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-enabled-'));
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
    const entry: NonNullable<Skill['registryEntry']> = {
      catalogScope: 'market', origin: 'installed', version: '1.0.0', authorId: 'a', folderHash: 'hash', installedAt: 1, updatedAt: 1,
    };
    const skill: Skill = {
      id: 'deploy', name: 'deploy', registrySkillName: 'deploy', registryEntry: entry, cindyEnabled: false,
      scope: 'global', kind: 'skill', engine: 'codex', linkedEngines: [], files: [], urlKey: 'deploy',
      absolutePath: '/s/deploy', discoveredPath: '/s/deploy', mdPath: '/s/deploy/SKILL.md',
    };
    const scan = async () => [skill];
    const lookup = setupSkillLookup(scan, getSkillInstallLockOwner);
    const installSkill = vi.fn<SetupMigrationServiceDeps['apply']['installSkill']>();
    const write = vi.fn((enabled: boolean) => { skill.cindyEnabled = enabled; });
    const changed = vi.fn(() => { expect(getSkillInstallLockOwner(skill.name)).toBeNull(); });
    const setSkillEnabled = setupSkillEnabledSetter({
      acquire: name => tryAcquireSkillInstallLock(name, 'market-uninstall'),
      async setEnabled(_path, enabled, canMutate, _paths, publish) {
        expect(canMutate()).toBe(true);
        expect(getSkillInstallLockOwner(skill.name)).toBe('market-uninstall');
        await publish!(() => write(enabled));
      },
      changed,
    });
    function open(afterLookup?: () => void) {
      const state = createOverrideSettingsFile<PersistedSetupMigrationState>({
        filePath: () => path.join(root, 'setup-migration-state.json'),
        defaults: { lastRun: null, suggestionDismissed: false },
        normalize: raw => raw as PersistedSetupMigrationState,
        log: { info: vi.fn(), warn: vi.fn() }, label: 'setup-migration',
      });
      const { service, setOwner } = harness({
        executionRoot: () => root, localSkills: setupLocalSkillState(scan),
        readState: () => state.read(),
        updateState: (edit, assertWritable, publishLocked) => state.updateAtomic(
          ({ value }) => edit(value), { preserveDefaults: true, assertWritable, publishLocked },
        ),
      }, {
        installSkill, setSkillEnabled,
        async findSkill(...args) {
          const local = await lookup(...args);
          afterLookup?.();
          return local;
        },
      });
      return {
        setOwner,
        preview: () => service.preview('dev-old', 7),
        apply: async (planId: string) => (await service.applyWindowRequest(
          { planId, keys: [key], approvedPluginKeys: [] }, 7, async () => true, () => {},
        )).results,
      };
    }
    return { open, skill, entry, installSkill, write, changed };
  }

  it('retries a refused lock only with a fresh plan and reads back the single change after restart', async () => {
    const { open, entry, installSkill, write, changed } = installedSkill();
    const other: { release?: (() => void) | null } = {};
    const first = open(() => { other.release = tryAcquireSkillInstallLock('deploy', 'market-install'); });
    const plan = await first.preview();
    try {
      expect(await first.apply(plan.planId)).toEqual([{ key, outcome: 'failed', code: 'SKILL_BUSY' }]);
      expect(write).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled();
    } finally {
      other.release?.();
    }
    await expect(first.apply(plan.planId)).rejects.toMatchObject({ code: 'SETUP_PLAN_EXPIRED' });
    const retry = open();
    entry.catalogScope = 'team';
    const differentSource = await retry.preview();
    expect(differentSource.skills[0].state).toBe('kept');
    expect(await retry.apply(differentSource.planId)).toEqual([]);
    entry.catalogScope = 'market';
    const revoked = await retry.preview();
    retry.setOwner('owner-b');
    await expect(retry.apply(revoked.planId)).rejects.toMatchObject({ code: 'SETUP_PLAN_EXPIRED' });
    expect(write).not.toHaveBeenCalled();
    retry.setOwner('owner-a');
    expect(await retry.apply((await retry.preview()).planId)).toEqual([{ key, outcome: 'done' }]);
    const restarted = open();
    const readback = await restarted.preview();
    expect(readback.skills[0].state).toBe('present');
    expect(await restarted.apply(readback.planId)).toEqual([{ key, outcome: 'skipped' }]);
    expect(write.mock.calls).toEqual([[true]]);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(installSkill).not.toHaveBeenCalled();
  });

  it.each([true, false])('does not replay a published change after a local edit (lost reply: %s)', async lost => {
    const { open, skill, entry, installSkill, write, changed } = installedSkill();
    if (lost) changed.mockImplementationOnce(() => { throw Object.assign(new Error('Lost reply'), { code: 'SKILL_BUSY' }); });
    const first = open();
    expect(await first.apply((await first.preview()).planId)).toEqual([
      lost ? { key, outcome: 'failed', code: 'SKILL_BUSY' } : { key, outcome: 'done' },
    ]);
    expect(skill.cindyEnabled).toBe(true);
    for (const version of ['2.0.0', '1.0.0']) {
      entry.version = version;
      if (version === '1.0.0') skill.cindyEnabled = false;
      const retry = open();
      expect(await retry.apply((await retry.preview()).planId)).toEqual([{ key, outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
    }
    expect(write.mock.calls).toEqual([[true]]);
    expect(installSkill).not.toHaveBeenCalled();
  });
});

describe('shortcut migration receipts', () => {
  const key = 'settings:appShortcuts';
  const combo = { code: 'KeyJ', key: 'j', meta: true, shift: false, alt: false, ctrl: false };
  const f20 = { ...combo, code: 'F20', key: 'F20', meta: false };

  function shortcuts(occupied?: ReadonlySet<string>) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-shortcuts-'));
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
    const changed = vi.fn();
    const open = (name: string, onChanged?: () => void) => new AppShortcutStore({
      platform: 'darwin', getFilePath: () => path.join(root, name), onChanged,
    });
    const source = open('source.json');
    const target = () => open('target.json');
    expect(source.setOverride('toggle-sidebar', combo)).toBeNull();
    expect(target().setOverride('open-terminal', combo)).toBeNull();
    async function migrate(deviceId = 'dev-old', afterPatch?: (signOut: () => void) => void, beforeWrite?: () => void, failPatchCall?: number) {
      const state = createOverrideSettingsFile<PersistedSetupMigrationState>({
        filePath: () => path.join(root, 'setup-migration-state.json'),
        defaults: { lastRun: null, suggestionDismissed: false },
        normalize: raw => raw as PersistedSetupMigrationState,
        log: { info: vi.fn(), warn: vi.fn() }, label: 'setup-migration',
      });
      const local = open('target.json', changed);
      if (occupied) local.setGlobalShortcutReservation((_previous, next) => {
        const binding = next['show-main-window'];
        return binding && occupied.has(binding.code) ? { unavailable: binding } : undefined;
      });
      const settings = local.portableSettings();
      const { service, setOwner } = harness({
        executionRoot: () => root,
        readState: () => state.read(),
        updateState: (edit, assertWritable, publishLocked) => state.updateAtomic(
          ({ value }) => edit(value), { preserveDefaults: true, assertWritable, publishLocked },
        ),
        listDevices: async () => [device({ deviceId })],
        settingsGroups: [{ id: 'appShortcuts', samePlatformOnly: true, settings }],
        invokeRemote: async (_id, request) => request.action === 'caps' ? { setupSnapshot: 1 }
          : snapshot({ settings: [{ id: 'appShortcuts', values: source.portableSettings().readCustomized() }] }),
      });
      const plan = await service.preview(deviceId, 7);
      expect(plan.settings).toMatchObject([{ key, state: 'ready' }]);
      if (afterPatch) {
        const apply = settings.applyPatch;
        settings.applyPatch = async (...args) => {
          const written = await apply(...args);
          afterPatch(() => setOwner(null));
          return written;
        };
      }
      if (failPatchCall !== undefined) {
        const apply = settings.applyPatch;
        let calls = 0;
        settings.applyPatch = async (...args) => {
          calls += 1;
          if (calls === failPatchCall) throw new Error('app-shortcuts settings are busy in another process');
          return apply(...args);
        };
      }
      const result = await service.applyWindowRequest(
        { planId: plan.planId, keys: [key], approvedPluginKeys: [] }, 7, async () => true,
        progress => { if (progress.key === key && progress.phase === 'running') beforeWrite?.(); },
      );
      return result.results;
    }
    return { source, target, migrate, changed };
  }

  it.each([false, true])('retries only the shortcut skipped due to a conflict after reopening (partial write: %s)', async partial => {
    const { source, target, migrate, changed } = shortcuts();
    if (partial) expect(source.setOverride('save-file', null)).toBeNull();
    expect(await migrate()).toEqual([{ key, outcome: partial ? 'done' : 'skipped' }]);
    expect(target().getOverrides()).toEqual({ 'open-terminal': combo, ...(partial ? { 'save-file': null } : {}) });
    target().clearOverride('open-terminal');
    changed.mockClear();
    expect(await migrate()).toEqual([{ key, outcome: 'done' }]);
    expect(target().getOverrides()).toEqual(source.getOverrides());
    expect(changed).toHaveBeenCalledTimes(1);
    target().clearOverride('toggle-sidebar');
    expect(await migrate()).toEqual([{ key, outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('keeps prior shortcut writes when a retry fails before the shortcut store writes', async () => {
    const { source, target, migrate } = shortcuts();
    expect(source.setOverride('save-file', null)).toBeNull();
    expect(await migrate()).toEqual([{ key, outcome: 'done' }]);
    target().clearOverride('open-terminal');
    expect(await migrate('dev-old', undefined, undefined, 2))
      .toEqual([{ key, outcome: 'failed', code: 'FAILED' }]);
    expect(target().getOverrides()).toEqual({ 'save-file': null });
    expect(await migrate()).toEqual([{ key, outcome: 'done' }]);
    expect(target().getOverrides()).toEqual(source.getOverrides());
  });

  it('retries a partial shortcut migration after the target file rename fails', async () => {
    const { source, target, migrate } = shortcuts();
    expect(source.setOverride('save-file', null)).toBeNull();
    expect(await migrate()).toEqual([{ key, outcome: 'done' }]);
    target().clearOverride('open-terminal');
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (path.basename(String(to)) === 'target.json') {
        throw Object.assign(new Error('No space left on device'), { code: 'ENOSPC' });
      }
      rename(from, to);
    });
    try {
      expect(await migrate()).toEqual([{ key, outcome: 'failed', code: 'ENOSPC' }]);
    } finally {
      spy.mockRestore();
    }
    expect(target().getOverrides()).toEqual({ 'save-file': null });
    expect(await migrate()).toEqual([{ key, outcome: 'done' }]);
    expect(target().getOverrides()).toEqual(source.getOverrides());
  });

  it('does not replay a shortcut reset after a retry published but lost its session before settling', async () => {
    const { source, target, migrate } = shortcuts();
    expect(source.setOverride('save-file', null)).toBeNull();
    expect(await migrate()).toEqual([{ key, outcome: 'done' }]);
    target().clearOverride('open-terminal');
    await expect(migrate('dev-old', signOut => {
      if (target().getOverrides()['toggle-sidebar']) signOut();
    })).rejects.toMatchObject({ code: 'SETUP_PLAN_EXPIRED' });
    expect(target().getOverrides()).toEqual(source.getOverrides());
    target().clearOverride('toggle-sidebar');
    expect(await migrate()).toEqual([{ key, outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
    expect(target().getOverrides()).toEqual({ 'save-file': null });
  });

  it('retries a main window shortcut from the same source after another app releases it', async () => {
    const occupied = new Set(['F20']);
    const { source, target, migrate } = shortcuts(occupied);
    source.clearOverride('toggle-sidebar');
    expect(source.setOverride('show-main-window', f20)).toBeNull();
    const before = target().getOverrides();

    const first = await migrate().catch((error: Error) => error);
    expect.soft(first).toEqual([{ key, outcome: 'failed', code: 'APP_SHORTCUT_UNAVAILABLE' }]);
    expect(target().getOverrides()).toEqual(before);

    occupied.delete('F20');
    expect.soft(await migrate()).toEqual([{ key, outcome: 'done' }]);
    expect(target().getOverrides()).toEqual({ ...before, 'show-main-window': f20 });
  });

  it('keeps a prior shortcut receipt when a later reservation fails and the user removes the imported setting', async () => {
    const occupied = new Set(['F20']);
    const { source, target, migrate } = shortcuts(occupied);
    source.clearOverride('toggle-sidebar');
    expect(source.setOverride('show-main-window', f20)).toBeNull();
    expect(source.setOverride('save-file', null)).toBeNull();
    expect(target().setOverride('open-terminal', f20)).toBeNull();
    expect(await migrate()).toEqual([{ key, outcome: 'done' }]);
    expect(target().getOverrides()).toEqual({ 'open-terminal': f20, 'save-file': null });

    target().clearOverride('open-terminal');
    const retry = await migrate().catch((error: Error) => error);
    expect.soft(retry).toEqual([{ key, outcome: 'failed', code: 'APP_SHORTCUT_UNAVAILABLE' }]);
    expect(target().getOverrides()).toEqual({ 'save-file': null });

    occupied.delete('F20');
    target().clearOverride('save-file');
    expect(await migrate()).toEqual([{ key, outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
    expect(target().getOverrides()).toEqual({});
  });

  it('refuses a removed write in a partial batch without blocking a different source', async () => {
    const { source, target, migrate } = shortcuts();
    expect(source.setOverride('save-file', null)).toBeNull();
    expect(await migrate()).toEqual([{ key, outcome: 'done' }]);
    expect(await migrate()).toEqual([{ key, outcome: 'skipped' }]);
    target().clearOverride('save-file');
    target().clearOverride('open-terminal');
    expect(await migrate()).toEqual([{ key, outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
    expect(target().getOverrides()).toEqual({});
    expect(await migrate('other-mac')).toEqual([{ key, outcome: 'done' }]);
    expect(target().getOverrides()).toEqual(source.getOverrides());
  });

  it('rechecks prior writes when a local edit lands between readback and the retry', async () => {
    const { source, target, migrate } = shortcuts();
    expect(source.setOverride('save-file', null)).toBeNull();
    expect(await migrate()).toEqual([{ key, outcome: 'done' }]);
    target().clearOverride('open-terminal');
    expect(await migrate('dev-old', () => target().clearOverride('save-file')))
      .toEqual([{ key, outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
    expect(target().getOverrides()).toEqual({});
  });

  it.each([false, true])('keeps prior writes across an interruption before reserving the retry (removed: %s)', async removed => {
    const { source, target, migrate } = shortcuts();
    expect(source.setOverride('save-file', null)).toBeNull();
    expect(await migrate()).toEqual([{ key, outcome: 'done' }]);
    target().clearOverride('open-terminal');
    await expect(migrate('dev-old', undefined, () => { throw new Error('Window closed'); })).rejects.toThrow('Window closed');
    if (removed) target().clearOverride('save-file');
    expect(await migrate()).toEqual([removed
      ? { key, outcome: 'failed', code: 'PRECONDITION_FAILED' }
      : { key, outcome: 'done' }]);
    expect(target().getOverrides()).toEqual(removed ? {} : source.getOverrides());
  });

  it('does not replay a published shortcut with an unknown outcome after removal', async () => {
    const { target, migrate, changed } = shortcuts();
    target().clearOverride('open-terminal');
    expect(await migrate('dev-old', () => { throw new Error('Lost result'); }))
      .toEqual([{ key, outcome: 'failed', code: 'FAILED' }]);
    expect(target().getOverrides()).toEqual({ 'toggle-sidebar': combo });
    target().clearOverride('toggle-sidebar');
    expect(await migrate()).toEqual([{ key, outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
    expect(changed).toHaveBeenCalledTimes(1);
  });
});

describe('setup migration service', () => {
  it('scans target Skills only when an older Host omits the preview facts', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-window-'));
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
    const localSkills = vi.fn<SetupMigrationServiceDeps['localSkills']>()
      .mockResolvedValueOnce(new Map())
      .mockResolvedValueOnce(new Map([['notes', { enabled: false }]]))
      .mockRejectedValueOnce(new Error('scan unavailable'));
    const { service } = harness({ hostClient: true, executionRoot: () => root, localSkills });
    const frame = { parent: null, detached: false, isDestroyed: () => false };
    const sender = { id: 7, mainFrame: frame, isDestroyed: () => false };
    const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
    const document = { id: 'preview', signal: new AbortController().signal };
    const channel = 'setup-migration:preview';
    const source = snapshot({
      skills: [{ name: 'notes', version: '1.0.0', catalogScope: 'market', origin: 'installed', enabled: false }],
    });
    const attach = (canScanHostSkills: boolean) => installSetupWindow({
      owner: () => 'owner-a', service, canScanHostSkills,
      accountState: () => ({ generation: 1, boundaryPending: false }),
      capture: () => ({ document: frame, senderId: sender.id, generation: 1, assertCurrent: vi.fn(), assertDelivery: vi.fn() }),
    });
    const read = (facts: Record<string, unknown>, data = source) =>
      invokeSetupWindow(event, document, channel, ['dev-old'], async intent => {
        const request = { ...(intent as object), channel, document: document.id };
        await answerSetupWindow({ ...request, action: 'open' }, document.signal);
        return answerSetupWindow({ ...request, action: 'plan', name: 'Source', snapshot: data, ...facts }, document.signal);
      });

    attach(false);
    expect(await read({})).toMatchObject({ skills: [{ state: 'unavailable' }] });
    expect(localSkills).not.toHaveBeenCalled();
    attach(true);
    expect(await read({})).toMatchObject({ skills: [{ state: 'ready', enabledOnSource: false }] });
    expect(localSkills).toHaveBeenCalledWith(source.skills);
    expect(await read({})).toMatchObject({ skills: [{ state: 'present' }] });
    expect(await read({})).toMatchObject({ skills: [{ state: 'unavailable' }] });
    expect(localSkills).toHaveBeenCalledTimes(3);

    expect(await read({}, snapshot())).toMatchObject({ skills: [] });
    expect(await read({ targetSkillsV1: [false] })).toMatchObject({ skills: [{ state: 'present' }] });
    expect(await read({ targetSkillsV2: ['conflict'] })).toMatchObject({ skills: [{ state: 'kept' }] });
    expect(await read({ targetSkillsV1: null })).toMatchObject({ skills: [{ state: 'unavailable' }] });
    expect(await read({ targetSkillsV2: null })).toMatchObject({ skills: [{ state: 'unavailable' }] });
    expect(await read({ targetSkillsV2: [], targetSkillsV1: [false] })).toMatchObject({ skills: [{ state: 'unavailable' }] });
    expect(localSkills).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['missing', null, 'NOT_FOUND'],
    ['offline', { online: false }, 'SETUP_SOURCE_UNAVAILABLE'],
    ['remote control off', { remoteControlEnabled: false }, 'SETUP_SOURCE_UNAVAILABLE'],
    ['control disabled', { controlEnabled: false }, 'SETUP_SOURCE_UNAVAILABLE'],
    ['self', { isSelf: true }, 'NOT_FOUND'],
    ['mobile', { platform: 'ios' }, 'NOT_FOUND'],
    ['harmony mobile', { platform: 'harmonyos' }, 'NOT_FOUND'],
  ] as const)('rejects a %s source before remote reads', async (_name, changes, code) => {
    const listDevices = vi.fn(async () => [
      ...(changes === null ? [] : [device(changes)]),
      device({ deviceId: 'another', name: 'Another Mac' }),
    ]);
    const { service, remote } = harness({ listDevices });
    await expect(service.preview('dev-old', 1)).rejects.toMatchObject({ code });
    expect(listDevices).toHaveBeenCalledTimes(1);
    expect(remote).not.toHaveBeenCalled();
  });

  it('rechecks standalone Skills and distinguishes an unavailable scan from an empty installation', async () => {
    const localSkills = vi.fn<SetupMigrationServiceDeps['localSkills']>()
      .mockResolvedValueOnce(new Map([['deploy', { enabled: true }]]))
      .mockRejectedValueOnce(new Error('scan failed'))
      .mockResolvedValueOnce(new Map());
    const { service } = harness({ localSkills });
    const read = async () => (await service.preview('dev-old', 1)).skills[0].state;
    expect(await read()).toBe('present');
    expect(await read()).toBe('unavailable');
    expect(await read()).toBe('ready');
  });

  it('uses one directory read to validate and preview exactly the chosen source', async () => {
    const listDevices = vi.fn(async () => [device({ deviceId: 'another' }), device()]);
    const { service, remote } = harness({ listDevices });
    const plan = await service.preview('dev-old', 1);
    expect(listDevices).toHaveBeenCalledTimes(1);
    expect(plan.source.deviceId).toBe('dev-old');
    expect(remote.mock.calls).toEqual([
      ['dev-old', { action: 'caps' }],
      ['dev-old', { action: 'snapshot' }],
    ]);
  });

  it('lists other desktops of the account, readable ones first, with why the rest are not', async () => {
    const { service } = harness();
    expect(await service.sources()).toEqual([
      { deviceId: 'dev-old', name: 'Mac mini', platform: 'darwin', online: true, lastSeenAt: '2026-10-19T00:00:00.000Z' },
      {
        deviceId: 'pc',
        name: 'Office PC',
        platform: 'win32',
        online: true,
        lastSeenAt: '2026-10-19T00:00:00.000Z',
        unavailable: 'remote-control-off',
      },
    ]);
  });

  it('asks to update an older computer instead of treating it as unreachable', async () => {
    const { service } = harness({
      invokeRemote: async () => {
        throw Object.assign(new Error('not allowed'), { code: 'CHANNEL_NOT_ALLOWED' });
      },
    });
    await expect(service.preview('dev-old', 1)).rejects.toMatchObject({ code: 'SETUP_SOURCE_OUTDATED' });
  });

  describe.each(['caps', 'snapshot'])('preview failure during %s', (action) => {
    it.each([
      ['SETUP_LOCAL_CONNECTION_UNAVAILABLE', 'SETUP_LOCAL_CONNECTION_UNAVAILABLE'],
      ['DEVICE_OFFLINE', 'SETUP_SOURCE_UNAVAILABLE'],
      ['INVOKE_TIMEOUT', 'SETUP_SOURCE_UNAVAILABLE'],
      ['REMOTE_DISABLED', 'SETUP_SOURCE_UNAVAILABLE'],
      ['CHANNEL_NOT_ALLOWED', 'SETUP_SOURCE_OUTDATED'],
      ['NOT_CONNECTED', 'SETUP_READ_FAILED'],
      [undefined, 'SETUP_READ_FAILED'],
    ])('maps %s to %s', async (code, expected) => {
      const { service } = harness({
        invokeRemote: async (_id, request) => {
          if (request.action === action) throw Object.assign(new Error('read failed'), { code });
          return { setupSnapshot: 1 };
        },
      });
      await expect(service.preview('dev-old', 1)).rejects.toMatchObject({ code: expected });
    });
  });

  it('keeps a local connection failure eligible for retry without marking the source offline', async () => {
    const { service, state } = harness({
      invokeRemote: async () => {
        throw Object.assign(new Error('local connection unavailable'), { code: 'SETUP_LOCAL_CONNECTION_UNAVAILABLE' });
      },
    });
    const guide = await service.firstRunGuide();
    const source = guide.otherDesktops?.find(item => item.deviceId === 'dev-old');
    expect(source).toMatchObject({ online: true });
    expect(source?.unavailable).toBeUndefined();
    expect(state().pendingMigrationOffer).toBe(true);
  });

  it('reports an unreadable reply as invalid, not as a working snapshot', async () => {
    const { service } = harness({
      invokeRemote: async (_id, request) => (request.action === 'caps' ? { setupSnapshot: 1 } : { version: 99 }),
    });
    await expect(service.preview('dev-old', 1)).rejects.toMatchObject({ code: 'SETUP_SNAPSHOT_INVALID' });
  });

  it('applies a plan only from the window and account that previewed it, once', async () => {
    const { service, setOwner, state } = harness();
    const plan = await service.preview('dev-old', 7);
    const request = { planId: plan.planId, keys: ['skill:deploy'], approvedPluginKeys: [] };
    const prompt = vi.fn(async () => true);
    await expect(service.apply(request, 8, prompt, () => {})).rejects.toMatchObject({ code: 'SETUP_PLAN_EXPIRED' });
    setOwner('owner-b');
    await expect(service.apply(request, 7, prompt, () => {})).rejects.toMatchObject({ code: 'SETUP_PLAN_EXPIRED' });
    setOwner('owner-a');
    const result = await service.apply(request, 7, prompt, () => {});
    expect(result.results).toEqual([{ key: 'skill:deploy', outcome: 'done' }]);
    expect(state().lastRun?.sourceName).toBe('Mac mini');
    await expect(service.apply(request, 7, prompt, () => {})).rejects.toMatchObject({ code: 'SETUP_PLAN_EXPIRED' });
  });

  it('ignores selection keys and permission approvals the plan never offered', async () => {
    const { service } = harness();
    const plan = await service.preview('dev-old', 7);
    const result = await service.apply(
      { planId: plan.planId, keys: ['skill:deploy', 'plugin:_root:evil'], approvedPluginKeys: ['plugin:_root:evil'] },
      7,
      vi.fn(),
      () => {},
    );
    expect(result.results.map((r) => r.key)).toEqual(['skill:deploy']);
  });

  it('answers another computer with caps without an account, and a snapshot only with one', async () => {
    const { service, setOwner } = harness();
    expect(await service.handleRemote({ action: 'caps' })).toEqual({ setupSnapshot: 1 });
    expect(await service.handleRemote({ action: 'snapshot' })).toMatchObject({ version: 1, createdAt: 5 });
    setOwner(null);
    await expect(service.handleRemote({ action: 'snapshot' })).rejects.toThrow();
    await expect(service.handleRemote({ action: 'write' })).rejects.toThrow('SETUP_SNAPSHOT_INVALID');
  });

  it.each(['switch', 'return', 'pending'])('keeps guide state intact during an owner %s', async (change) => {
    const gate = Promise.withResolvers<boolean>();
    const seeded = harness({ looksNew: () => gate.promise });
    const pending = change === 'pending';
    seeded.state().pendingMigrationOffer = pending;
    let generation = 1;
    const scope = {
      document: {}, senderId: 1, generation,
      assertDelivery: vi.fn(),
      assertCurrent() { if (generation !== 1) throw new Error('stale'); },
    };
    const answer = seeded.service.firstRunGuide(pending ? { pendingOnly: true } : undefined, scope);
    seeded.setOwner('owner-b');
    generation++;
    if (change === 'return') seeded.setOwner('owner-a');
    gate.resolve(!pending);
    await expect(answer).resolves.toMatchObject({ show: false });
    expect(seeded.state()).toMatchObject({ suggestionDismissed: false, pendingMigrationOffer: pending });
    if (!pending) {
      const current = { ...scope, generation, assertCurrent: vi.fn() };
      await expect(seeded.service.firstRunGuide(undefined, current)).resolves.toMatchObject({ show: true });
      await expect(seeded.service.firstRunGuide(undefined, current)).resolves.toMatchObject({ show: false });
    }
  });

  it('shows the guide once on a new computer, caches the probed snapshot for immediate preview, and leads with migration', async () => {
    const { service, remote, state } = harness();
    const first = await service.firstRunGuide();
    expect(first).toMatchObject({
      show: true,
      migration: true,
      legacyMigrated: false,
      hasOtherDesktops: true,
      recommendedSource: {
        deviceId: 'dev-old',
        name: 'Mac mini',
        platform: 'darwin',
        skills: 1,
      },
    });
    expect(state().suggestionDismissed).toBe(true);
    expect(remote).toHaveBeenCalledTimes(2);

    const cachedPlan = await service.preview('dev-old', 1);
    expect(cachedPlan.source.deviceId).toBe('dev-old');
    expect(remote).toHaveBeenCalledTimes(2);

    await service.preview('dev-old', 1);
    expect(remote).toHaveBeenCalledTimes(4);

    expect(await service.firstRunGuide()).toEqual({ show: false, migration: false, legacyMigrated: false });
  });

  it('evicts a cached snapshot when forceRefresh is requested', async () => {
    const { service, remote } = harness();
    await service.firstRunGuide();
    expect(remote).toHaveBeenCalledTimes(2);
    await service.preview('dev-old', 1, { forceRefresh: true });
    expect(remote).toHaveBeenCalledTimes(4);
    await service.preview('dev-old', 1);
    expect(remote).toHaveBeenCalledTimes(6);
  });

  it('does not treat online-but-empty desktops as unreachable or set pendingMigrationOffer', async () => {
    const { service, state } = harness({
      listDevices: async () => [device(), device({ deviceId: 'self', isSelf: true })],
      invokeRemote: async (_deviceId, request) =>
        request.action === 'caps' ? { setupSnapshot: 1 } : snapshot({ settings: [{ id: 'appearance', values: { theme: 'dark' } }] }),
    });
    const result = await service.firstRunGuide();
    expect(result).toEqual({ show: true, migration: false, legacyMigrated: false });
    expect(state().pendingMigrationOffer).toBe(false);
  });

  it.each([
    ['dev-old', 'Old name', true],
    ['another-device', 'Mac mini', false],
    [undefined, 'Mac mini', false],
  ] as const)('merges the prior checklist only for the same device ID (%s, %s)', async (sourceDeviceId, sourceName, sameSource) => {
    const { service, state } = harness({
      invokeRemote: async (_deviceId, request) =>
        request.action === 'caps'
          ? { setupSnapshot: 1 }
          : snapshot({
              skills: [{ name: 'deploy', version: '1.0.0', catalogScope: 'market', origin: 'installed', enabled: true }],
              hints: { builtinKeys: ['gemini'], imChannels: ['telegram'], sshHostCount: 0 },
            }),
    });
    state().lastRun = {
      sourceDeviceId,
      sourceName,
      finishedAt: 1,
      checklist: [
        { id: 'provider-sign-in:custom-oauth', kind: 'provider-sign-in', label: 'Custom OAuth', ref: 'custom-oauth' },
        { id: 'im-channel:telegram', kind: 'im-channel', label: 'telegram', ref: 'telegram', done: true },
        { id: 'skill-manual:deploy', kind: 'skill-manual', label: 'deploy', ref: 'deploy' },
      ],
    };
    const plan = await service.preview('dev-old', 7);
    const result = await service.apply({ planId: plan.planId, keys: ['skill:deploy'], approvedPluginKeys: [] }, 7, async () => true, () => {});
    expect(result.checklist.some((item) => item.id === 'provider-sign-in:custom-oauth')).toBe(sameSource);
    expect(!!result.checklist.find((item) => item.id === 'im-channel:telegram')?.done).toBe(sameSource);
    expect(result.checklist.find((item) => item.id === 'skill-manual:deploy')).toBeUndefined();
    expect(state().lastRun?.sourceDeviceId).toBe('dev-old');
    expect(await service.state()).not.toHaveProperty('lastRun.sourceDeviceId');
  });

  it('records pendingMigrationOffer when all other desktops are unreachable and supports recheck, pendingOnly, and dismiss', async () => {
    let online = false;
    const { service, state } = harness({
      listDevices: async () => [
        device({ online, remoteControlEnabled: online }),
        device({ deviceId: 'self', isSelf: true }),
      ],
    });
    const initial = await service.firstRunGuide();
    expect(initial).toMatchObject({
      show: true,
      migration: false,
      hasOtherDesktops: true,
    });
    expect(initial.recommendedSource).toBeUndefined();
    expect(initial.otherDesktops?.[0]?.unavailable).toBe('offline');
    expect(state().pendingMigrationOffer).toBe(true);
    expect((await service.state()).pendingMigrationOffer).toBe(true);

    expect(await service.firstRunGuide({ pendingOnly: true })).toEqual({
      show: false,
      migration: false,
      legacyMigrated: false,
    });
    expect(state().pendingMigrationOffer).toBe(true);

    online = true;
    const rechecked = await service.firstRunGuide({ recheck: true });
    expect(rechecked).toMatchObject({
      show: true,
      migration: true,
      hasOtherDesktops: true,
      recommendedSource: { deviceId: 'dev-old', name: 'Mac mini', skills: 1 },
    });
    expect(state().pendingMigrationOffer).toBe(true);

    const deferred = await service.firstRunGuide({ pendingOnly: true });
    expect(deferred).toMatchObject({
      show: true,
      migration: true,
      recommendedSource: { deviceId: 'dev-old', name: 'Mac mini' },
    });

    await service.dismiss({ kind: 'pending-offer' });
    expect(state().pendingMigrationOffer).toBe(false);
    expect(await service.firstRunGuide({ pendingOnly: true })).toEqual({
      show: false,
      migration: false,
      legacyMigrated: false,
    });
  });

  it('stays hidden on a computer that is already set up, unless earlier-version data was just brought over', async () => {
    const used = harness({ looksNew: async () => false });
    expect(await used.service.firstRunGuide()).toEqual({ show: false, migration: false, legacyMigrated: false });
    expect(used.remote).not.toHaveBeenCalled();
    expect(used.state().suggestionDismissed).toBe(false);

    const upgraded = harness({ looksNew: async () => false, legacyMigrated: () => true });
    expect(await upgraded.service.firstRunGuide()).toMatchObject({ show: true, legacyMigrated: true });
  });

  it.each(['owner-b', 'owner-a:next-generation', null])('rejects a stale migration summary when the owner changes to %s during a checklist read', async next => {
    let finish!: (done: boolean) => void;
    const checking = new Promise<boolean>(resolve => { finish = resolve; });
    const check = vi.fn(() => checking);
    const seeded = harness({ checklistItemDone: check });
    seeded.state().lastRun = {
      sourceName: 'Original computer',
      finishedAt: 1,
      checklist: [{ id: 'skill-manual:original', kind: 'skill-manual', label: 'Original skill' }],
    };
    const pending = seeded.service.state();
    expect(check).toHaveBeenCalledTimes(1);
    seeded.setOwner(next);
    finish(true);
    const error = await pending.then(() => null, (reason: unknown) => reason as Error);
    expect(error).toMatchObject({ code: 'SETUP_PLAN_EXPIRED' });
    expect(`${error?.message} ${JSON.stringify(error)}`).not.toMatch(/Original/);
    seeded.state().lastRun = null;
    await expect(seeded.service.state()).resolves.toEqual({ lastRun: null });
  });

  it('marks checklist items done from live state or by the user', async () => {
    const seeded = harness({ checklistItemDone: (item) => (item.kind === 'plugin-setup' ? true : null) });
    seeded.state().lastRun = {
      sourceName: 'Mac mini',
      finishedAt: 1,
      checklist: [
        { id: 'plugin-setup:x', kind: 'plugin-setup', label: 'X', ref: 'x' },
        { id: 'ssh', kind: 'ssh', label: '2' },
      ],
    };
    const live = await seeded.service.state();
    expect(live.lastRun?.checklist.map((item) => [item.id, item.done ?? false])).toEqual([
      ['plugin-setup:x', true],
      ['ssh', false],
    ]);
    const dismissed = await seeded.service.dismiss({ kind: 'checklist-item', id: 'ssh' });
    expect(dismissed.lastRun?.checklist.find((item) => item.id === 'ssh')?.done).toBe(true);
  });
});


describe('MCP copy evidence through the service state boundary', () => {
  it.each(['saved', 'failed'] as const)('persists receipt evidence for %s without treating a fixture as register verification', async (token) => {
    let stored: PersistedSetupMigrationState = { lastRun: null, suggestionDismissed: false };
    const live = vi.fn<SetupMigrationServiceDeps['checklistItemDone']>(() => false);
    const source = snapshot({ transfer: 1, mcpServers: [{ id: 'docs', name: 'Docs', transport: 'http', url: 'https://example.test/mcp', headers: {}, hasToken: true, credentialKinds: { bearer: true, headers: true, url: false } }] });
    const createMcpServer = vi.fn<SetupTransferApplyDeps['createMcpServer']>(async () => ({ configurationSaved: true, token, refreshError: null }));
    const overrides: Partial<SetupMigrationServiceDeps> = {
      invokeRemote: async (_device, request) => request.action === 'caps' ? { setupSnapshot: 1 } : source,
      readState: () => JSON.parse(JSON.stringify(stored)) as PersistedSetupMigrationState,
      writeState: async (next) => { stored = JSON.parse(JSON.stringify(next)) as PersistedSetupMigrationState; },
      checklistItemDone: live,
      transfer: () => ({
        transfer: async () => ({ secrets: { providers: [], builtinKeys: [], plugins: [], mcpServers: [{ id: 'docs', url: 'https://example.test/mcp', headers: { 'X-Key': 'fake' }, token: 'fake-token' }] }, ssh: null }),
        createProvider: vi.fn(), createMcpServer, hasBuiltinKey: () => false,
        storeBuiltinKey: vi.fn(), pluginInstanceKey: () => null, storePluginSecrets: vi.fn(),
        generateSshKey: vi.fn(), addSshHost: vi.fn(),
      }),
    };
    const first = harness(overrides).service;
    const plan = await first.preview('dev-old', 7);
    const result = await first.apply({ planId: plan.planId, keys: ['mcp:docs', 'secrets'], approvedPluginKeys: [] }, 7, async () => true, () => {});
    expect(result.handledKeys).toEqual(['mcp:docs']);
    expect(createMcpServer).toHaveBeenCalledTimes(1);
    expect(stored.lastRun?.checklist.find((item) => item.id === 'mcp-token:docs')?.mcpCredentialsCopied === true).toBe(token === 'saved');
    const reloaded = harness(overrides).service;
    expect((await reloaded.state()).lastRun?.checklist.find((item) => item.id === 'mcp-token:docs')?.mcpCredentialsCopied === true).toBe(token === 'saved');
    if (token === 'failed') {
      expect(result.results).toContainEqual({ key: 'secrets', outcome: 'failed', code: 'CREDENTIAL_STORAGE_FAILED' });
      expect((await reloaded.state()).lastRun?.checklist.find((item) => item.id === 'mcp-token:docs')?.done).not.toBe(true);
    }
    await reloaded.dismiss({ kind: 'checklist-item', id: 'mcp-token:docs' });
    live.mockClear();
    expect((await reloaded.state()).lastRun?.checklist.find((item) => item.id === 'mcp-token:docs')?.done).toBe(true);
    expect(live).not.toHaveBeenCalled();
  });

  it('keeps pre-existing done while unknown MCP items remain available for manual completion', async () => {
    const state: PersistedSetupMigrationState = { suggestionDismissed: false, lastRun: { sourceName: 'Old', finishedAt: 1, checklist: [
      { id: 'mcp-token:old', kind: 'mcp-token', label: 'Old', ref: 'old', done: true },
      { id: 'mcp-token:unknown', kind: 'mcp-token', label: 'Unknown', ref: 'unknown' },
    ] } };
    const live = vi.fn<SetupMigrationServiceDeps['checklistItemDone']>(() => false);
    const { service } = harness({ readState: () => state, checklistItemDone: live });
    expect((await service.state()).lastRun?.checklist.map((item) => !!item.done)).toEqual([true, false]);
    expect(live).toHaveBeenCalledTimes(1);
    expect(live.mock.calls[0][0]).toMatchObject({ ref: 'unknown' });
  });

  it('allocates one checklist checker per state() pass and skips it when every item is already done', async () => {
    const state: PersistedSetupMigrationState = {
      suggestionDismissed: false,
      lastRun: {
        sourceName: 'Old',
        finishedAt: 1,
        checklist: [
          { id: 'skill-manual:a', kind: 'skill-manual', label: 'a', ref: 'a' },
          { id: 'skill-manual:b', kind: 'skill-manual', label: 'b', ref: 'b' },
          { id: 'skill-manual:done', kind: 'skill-manual', label: 'done', ref: 'done', done: true },
        ],
      },
    };
    const scan = vi.fn(async () => new Set(['a']));
    const createChecklistDoneChecker = vi.fn(() => {
      let cached: Promise<Set<string>> | null = null;
      return async (item: { ref?: string }) => (await (cached ??= scan())).has(item.ref ?? '');
    });
    const { service } = harness({ readState: () => state, createChecklistDoneChecker });

    const first = await service.state();
    expect(first.lastRun?.checklist.map((item) => !!item.done)).toEqual([true, false, true]);
    expect(createChecklistDoneChecker).toHaveBeenCalledTimes(1);
    expect(scan).toHaveBeenCalledTimes(1);

    state.lastRun!.checklist = state.lastRun!.checklist.map((item) => ({ ...item, done: true }));
    const second = await service.state();
    expect(second.lastRun?.checklist.every((item) => item.done)).toBe(true);
    expect(createChecklistDoneChecker).toHaveBeenCalledTimes(1);
    expect(scan).toHaveBeenCalledTimes(1);
  });
});


const HOST_OWNED_GROUPS = [
  { id: 'browserBackend', values: { kind: 'external' } },
  { id: 'appearance', values: { density: 1.1 } },
  { id: 'lspMode', values: { enabled: true } },
  { id: 'memory', values: { maker: true } },
  { id: 'auxiliaryModels', values: { models: ['codex-gpt-5.4-mini'] } },
];
for (const group of HOST_OWNED_GROUPS) {
  for (const hostClient of [true, false]) {
    it(`${hostClient ? 'skips' : 'imports'} the ${group.id} settings ${hostClient ? 'in a Host client without calling the Desktop writer' : 'when embedded'}`, async () => {
      const applyPatch = vi.fn(async () => true);
      const { service } = harness({
        hostClient,
        settingsGroups: [{ id: group.id, settings: { applyPatch, readCustomized: () => ({}) } }],
        invokeRemote: async (_id, request) => request.action === 'caps'
          ? { setupSnapshot: 1 } : snapshot({ settings: [{ id: group.id, values: group.values }] }),
      });
      const plan = await service.preview('dev-old', 7);
      const key = plan.settings.find(item => item.id === group.id)!.key;
      const result = await service.apply({ planId: plan.planId, keys: [key], approvedPluginKeys: [] }, 7, async () => true, () => {});
      expect(result.results).toContainEqual({ key, outcome: hostClient ? 'skipped' : 'done' });
      expect(applyPatch).toHaveBeenCalledTimes(hostClient ? 0 : 1);
    });
  }
}

it.each(['download', 'restart', 'checksum', 'busy', 'cancel', 'partial', 'unknown', 'unreadable', 'installed', 'success'])(
  'catalog skill retry after %s',
  async (mode) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-retry-'));
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
    const state = createOverrideSettingsFile<PersistedSetupMigrationState>({
      filePath: () => path.join(root, 'setup-migration-state.json'),
      defaults: { lastRun: null, suggestionDismissed: false },
      normalize: (raw) => raw as PersistedSetupMigrationState,
      log: { info: vi.fn(), warn: vi.fn() },
      label: 'setup-migration',
    });
    const { deps, service } = harness({
      executionRoot: () => root,
      readState: () => state.read(),
      updateState: (edit, assertWritable, publishLocked) =>
        state.updateAtomic(({ value }) => edit(value), { preserveDefaults: true, assertWritable, publishLocked }),
    });
    applyLog.warn.mockClear();
    const install = vi.mocked(deps.apply.installSkill);
    if (mode !== 'success')
      install.mockImplementationOnce(async (_name, _scope, writer) => {
        if (mode === 'checksum') throw Object.assign(new Error('bad archive'), { code: 'SKILL_CHECKSUM_MISMATCH' });
        if (mode === 'busy') throw Object.assign(new Error('busy'), { code: 'SKILL_BUSY' });
        if (mode === 'cancel') throw Object.assign(new Error('cancel'), { code: 'CANCELLED' });
        if (mode === 'partial') writer!.recordWritten(['SKILL.md']);
        if (mode === 'unknown') throw new Error('install outcome unknown');
        if (mode === 'unreadable')
          vi.mocked(deps.apply.findSkill).mockRejectedValueOnce(Object.assign(new Error('cannot inspect skill at /private/secret'), { code: 'PRIVATE_DETAIL' }));
        if (mode === 'installed')
          vi.mocked(deps.apply.findSkill).mockResolvedValueOnce({
            absolutePath: '/s/deploy',
            enabled: true,
            version: '1.0.0',
            catalogScope: 'market',
          });
        throw Object.assign(new Error('download failed'), { code: 'SKILL_DOWNLOAD_FAILED' });
      });
    async function attempt(s: typeof service) {
      const plan = await s.preview('dev-old', 7);
      const result = await s.applyWindowRequest(
        { planId: plan.planId, keys: ['skill:deploy'], approvedPluginKeys: [] },
        7,
        async () => true,
        () => {},
      );
      return result.results[0]?.outcome;
    }
    expect(await attempt(service)).toBe(mode === 'success' ? 'done' : 'failed');
    expect(install).toHaveBeenCalledTimes(1);
    if (mode === 'success') return;
    const next = await attempt(mode === 'restart' ? createSetupMigrationService(deps) : service);
    if (mode === 'download' || mode === 'restart' || mode === 'checksum') {
      expect(next).toBe('done');
      expect(install).toHaveBeenCalledTimes(2);
    } else {
      expect(install).toHaveBeenCalledTimes(1);
      expect(next).toBe('failed');
    }
    if (mode === 'unreadable') {
      expect(applyLog.warn).toHaveBeenCalledTimes(1);
      expect(applyLog.warn).toHaveBeenCalledWith('setup skill absence check failed', {
        operation: 'confirmSkillAbsent',
        stage: 'findSkill',
        code: 'UNKNOWN',
      });
    } else {
      expect(applyLog.warn).not.toHaveBeenCalled();
    }
    if (mode === 'unreadable' || mode === 'installed') {
      const ledger = JSON.parse(fs.readFileSync(path.join(root, 'setup-migration-apply.json'), 'utf8')) as {
        current: { effects: unknown[] };
        interrupted?: { effects: unknown[] };
        outstanding?: Array<{ effects: unknown[] }>;
      };
      const effects = [ledger.current, ledger.interrupted, ...(ledger.outstanding ?? [])]
        .flatMap((run) => run?.effects ?? []);
      expect(effects).toContainEqual(expect.objectContaining({
        key: createHash('sha256').update('skill:deploy').digest('hex'),
        result: 'unknown',
      }));
    }
  },
);
