import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { AppShortcutStore } from '../../app-shortcuts/AppShortcutStore.js';
import { agentResourcePortableSettings, readAgentResourceSettings, writeAgentResourceSetting } from '../../maker-host/agent-resource-settings-store.js';
import { createCollaborationPortableSettings } from '../../maker-ipc/collaborationSettingsCore.js';
import { createOverrideSettingsFile, portableOverrideSettings } from '../../maker-host/override-settings-file.js';
import { configureUserDataDir, getUserDataDir } from '../../userDataPath.js';
import { UNLIMITED_AGENT_RESOURCES } from '../../../shared/agentResourcePresets.js';
import type { GhostManifest } from '../../../shared/ghost.js';
import type { GhostInstallConsentRequest } from '../../../shared/ghostInstallConsent.js';
import type { SetupMigrationProgress } from '../../../shared/setupMigration.js';
import { applySetupPlan, type InstalledGhostRef, type SetupApplyDeps } from '../apply.js';
import { buildSetupPlan } from '../plan.js';
import { captureSetupExecution } from '../setupExecutionCore.js';
import { installFacts, planInputs, plugin, snapshot } from './fixtures.js';

const manifest = (id: string) => ({ id, name: id, version: '1.0.0' }) as unknown as GhostManifest;

function harness(overrides: Partial<SetupApplyDeps> = {}) {
  const installed = new Map<string, InstalledGhostRef>();
  const prompts: Array<Omit<GhostInstallConsentRequest, 'requestId'>> = [];
  const deps: SetupApplyDeps = {
    marketNames: vi.fn(async () => new Set<string>()),
    addMarketSource: vi.fn(async () => {}),
    pluginDetail: vi.fn(async (pluginId: string) => ({ releaseId: `rel-${pluginId}`, manifest: manifest(pluginId) })),
    installPlugin: vi.fn(async (pluginId, _options, prompt) => {
      const ghostId = pluginId.replace(/^plg_/, '').replace(/^custom:[^/]+\//, '');
      const accepted = await prompt({ initiator: 'user', origin: 'market', facts: installFacts(ghostId) });
      if (!accepted) throw Object.assign(new Error('cancelled'), { code: 'MUTATION_CANCELLED' });
      const ref = { instanceKey: `_root__${ghostId}`, enabled: true, approval: 'approved:1' };
      installed.set(ghostId, ref);
      return ref;
    }),
    findGhost: vi.fn((ghostId: string) => installed.get(ghostId) ?? null),
    setPluginEnabled: vi.fn(async (ghost, enabled) => {
      ghost.enabled = enabled;
    }),
    windowPrompt: vi.fn(async (request) => {
      prompts.push(request);
      return true;
    }),
    installSkill: vi.fn(async (name: string) => ({ absolutePath: `/home/u/.agents/skills/${name}` })),
    setSkillEnabled: vi.fn(async () => {}),
    findSkill: vi.fn(async () => null),
    settingsGroup: vi.fn(() => null),
    pluginSetupMissing: vi.fn(() => null),
    assertCurrent: vi.fn(),
    ...overrides,
  };
  return { deps, installed, prompts };
}

describe('applySetupPlan', () => {
  it('installs confirmed plugins without asking again, and keeps a source-disabled plugin off', async () => {
    const source = snapshot({ plugins: [plugin({ ghostId: 'gmail', enabled: false })] });
    const plan = buildSetupPlan(
      planInputs({
        snapshot: source,
        catalog: new Map([['plg_gmail', { pluginId: 'plg_gmail', releaseId: 'r', version: '1.0.0', consent: installFacts('gmail') }]]),
      }),
    );
    const { deps, installed, prompts } = harness();
    const progress: SetupMigrationProgress[] = [];
    const result = await applySetupPlan(
      { plan, snapshot: source, keys: new Set(['plugin:_root:gmail']), approvedPluginKeys: new Set(['plugin:_root:gmail']), emit: (p) => progress.push(p) },
      deps,
    );
    expect(result.results).toEqual([{ key: 'plugin:_root:gmail', outcome: 'done' }]);
    expect(prompts).toEqual([]);
    expect(installed.get('gmail')?.enabled).toBe(false);
    expect(deps.installPlugin).toHaveBeenCalledWith('plg_gmail', { expectedReleaseId: 'rel-plg_gmail' }, expect.any(Function));
    expect(progress.map((p) => p.phase)).toEqual(['running', 'done']);
  });

  it('falls back to the ordinary confirmation when the real package asks for different permissions', async () => {
    const source = snapshot({ plugins: [plugin({ ghostId: 'gmail' })] });
    const plan = buildSetupPlan(
      planInputs({
        snapshot: source,
        catalog: new Map([['plg_gmail', { pluginId: 'plg_gmail', releaseId: 'r', version: '1.0.0', consent: installFacts('gmail', 'old') }]]),
      }),
    );
    const { deps, prompts } = harness();
    await applySetupPlan(
      { plan, snapshot: source, keys: new Set([plan.plugins[0].key]), approvedPluginKeys: new Set([plan.plugins[0].key]), emit: () => {} },
      deps,
    );
    expect(prompts).toHaveLength(1);
  });

  it('asks per plugin when the user did not confirm the batch', async () => {
    const source = snapshot({ plugins: [plugin({ ghostId: 'gmail' })] });
    const plan = buildSetupPlan(
      planInputs({
        snapshot: source,
        catalog: new Map([['plg_gmail', { pluginId: 'plg_gmail', releaseId: 'r', version: '1.0.0', consent: installFacts('gmail') }]]),
      }),
    );
    const { deps, prompts } = harness({ windowPrompt: vi.fn(async () => false) });
    const result = await applySetupPlan(
      { plan, snapshot: source, keys: new Set([plan.plugins[0].key]), approvedPluginKeys: new Set(), emit: () => {} },
      deps,
    );
    expect(prompts).toEqual([]);
    expect(deps.windowPrompt).toHaveBeenCalledTimes(1);
    expect(result.results).toEqual([{ key: plan.plugins[0].key, outcome: 'failed', code: 'MUTATION_CANCELLED' }]);
  });

  it('adds a portable custom marketplace before installing from it, and reports a failed one per plugin', async () => {
    const source = snapshot({
      plugins: [
        plugin({ ghostId: 'a', source: 'custom-market', marketName: 'acme', pluginId: 'custom:acme/a' }),
        plugin({ ghostId: 'b', source: 'custom-market', marketName: 'broken', pluginId: 'custom:broken/b' }),
      ],
      marketSources: [
        { name: 'acme', url: 'https://github.com/acme/m.git', ref: null, sparsePaths: [] },
        { name: 'broken', url: 'https://github.com/acme/broken.git', ref: null, sparsePaths: [] },
      ],
    });
    const plan = buildSetupPlan(planInputs({ snapshot: source }));
    const { deps } = harness({
      addMarketSource: vi.fn(async (market) => {
        if (market.name === 'broken') throw Object.assign(new Error('x'), { code: 'GIT_CLONE_FAILED' });
      }),
    });
    const result = await applySetupPlan(
      { plan, snapshot: source, keys: new Set(plan.plugins.map((p) => p.key)), approvedPluginKeys: new Set(), emit: () => {} },
      deps,
    );
    expect(deps.addMarketSource).toHaveBeenCalledTimes(2);
    expect(deps.installPlugin).toHaveBeenCalledWith(
      'custom:acme/a',
      expect.objectContaining({ expectedManifest: expect.anything() }),
      expect.any(Function),
    );
    expect(result.results).toEqual([
      { key: 'plugin:_root:a', outcome: 'done' },
      { key: 'plugin:_root:b', outcome: 'failed', code: 'GIT_CLONE_FAILED' },
    ]);
  });

  it('keeps a value another process changed after the preview, deciding inside the write lock', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-apply-'));
    try {
      const file = path.join(dir, 'settings.json');
      const open = () =>
        createOverrideSettingsFile<{ limit: number; depth: number }>({
          filePath: () => file,
          defaults: { limit: 1, depth: 1 },
          normalize: (raw) => {
            const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
            return {
              limit: typeof r.limit === 'number' ? r.limit : 1,
              depth: typeof r.depth === 'number' ? r.depth : 1,
            };
          },
          log: { info: vi.fn(), warn: vi.fn() },
          label: 'setup-apply-test',
        });
      const here = portableOverrideSettings(open());
      const source = snapshot({ settings: [{ id: 'collaboration', values: { limit: 3, depth: 2 } }] });
      const plan = buildSetupPlan(
        planInputs({ snapshot: source, settings: [{ id: 'collaboration', customized: here.readCustomized() }] }),
      );
      await open().writePatchAtomic({ limit: 9 });
      const { deps } = harness({ settingsGroup: () => here });
      const result = await applySetupPlan(
        { plan, snapshot: source, keys: new Set(['settings:collaboration']), approvedPluginKeys: new Set(), emit: () => {} },
        deps,
      );
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ limit: 9, depth: 2 });
      expect(result.results).toEqual([{ key: 'settings:collaboration', outcome: 'done' }]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    { maxConcurrentCommands: 7 },
    { processPriority: 'lowest' },
    { capToolchainThreads: true },
  ])('imports a legacy resource override with its original defaults: %j', async (values) => {
    const previousDir = getUserDataDir();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-agent-resource-'));
    configureUserDataDir(dir);
    onTestFinished(() => {
      configureUserDataDir(previousDir);
      fs.rmSync(dir, { recursive: true, force: true });
    });
    writeAgentResourceSetting('maxDelegationDepth', 6);
    const source = snapshot({ settings: [{ id: 'agentResource', values: { ...values, maxDelegationDepth: 2 } }] });
    const plan = buildSetupPlan(planInputs({
      snapshot: source, settings: [{ id: 'agentResource', customized: agentResourcePortableSettings.readCustomized() }],
    }));
    const key = 'settings:agentResource';
    const migrate = async (interrupt = false) => {
      const execute = await captureSetupExecution(() => dir, () => {});
      return execute(plan.source.deviceId, async () => async publish => publish?.(), async execution => {
        const { deps } = harness({ execution, settingsGroup: () => agentResourcePortableSettings });
        const result = await applySetupPlan(
          { plan, snapshot: source, keys: new Set([key]), approvedPluginKeys: new Set(), emit: () => {} }, deps,
        );
        if (interrupt) {
          expect(result.results).toEqual([{ key, outcome: 'done' }]);
          throw new Error('interrupted before summary');
        }
        await execution.finishSummary(publish => publish(() => {}));
        return result.results;
      });
    };
    await expect(migrate(true)).rejects.toThrow('interrupted before summary');
    const expected = { ...UNLIMITED_AGENT_RESOURCES, ...values, maxDelegationDepth: 6, saveWhenPowerIsShort: true };
    expect(readAgentResourceSettings()).toEqual(expected);
    expect(plan.settings).toEqual([{ key, id: 'agentResource', changeCount: 3, keptCount: 1, state: 'ready' }]);

    const editedCap = !expected.capToolchainThreads;
    writeAgentResourceSetting('capToolchainThreads', editedCap);
    expect(await migrate()).toEqual([{ key, outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
    expect(readAgentResourceSettings()).toEqual({ ...expected, capToolchainThreads: editedCap });
  });

  it.each([
    { values: { remoteWorkerModel: null }, outcome: 'skipped', saved: {} },
    { values: { remoteWorkerModel: null, workerSoftLimit: 3 }, outcome: 'done', saved: { workerSoftLimit: 3 } },
  ])('does not record a null remote Worker model as written when importing $values', async ({ values, outcome, saved }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-collaboration-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    const settings = createCollaborationPortableSettings(dir, { info() {}, warn() {} });
    const source = snapshot({ settings: [{ id: 'collaboration', values }] });
    const key = 'settings:collaboration';
    const migrate = async () => {
      const plan = buildSetupPlan(planInputs({
        snapshot: source, settings: [{ id: 'collaboration', customized: settings.readCustomized() }],
      }));
      const execute = await captureSetupExecution(() => dir, () => {});
      return execute(plan.source.deviceId, async () => async publish => publish?.(), async execution => {
        const { deps } = harness({ execution, settingsGroup: () => settings });
        const result = await applySetupPlan(
          { plan, snapshot: source, keys: new Set([key]), approvedPluginKeys: new Set(), emit: () => {} }, deps,
        );
        await execution.finishSummary(publish => publish(() => {}));
        return result.results;
      });
    };
    expect(await migrate()).toEqual([{ key, outcome }]);
    expect(settings.readCustomized()).toEqual(saved);
    expect(await migrate()).toEqual([{ key, outcome: 'skipped' }]);
  });

  describe('same-source shortcut migration', () => {
    const key = 'settings:appShortcuts';
    const combo = { code: 'KeyJ', ctrl: true, alt: true, shift: true, meta: false };
    const edited = { ...combo, code: 'KeyU' };

    function shortcuts(values: Record<string, unknown>) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-shortcuts-'));
      onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
      const onChanged = vi.fn();
      const target = new AppShortcutStore({ getFilePath: () => path.join(dir, 'target.json'), platform: 'darwin', onChanged });
      const source = snapshot({ settings: [{ id: 'appShortcuts', values }] });
      const migrate = async ({ interrupt = false, beforeWrite }: { interrupt?: boolean; beforeWrite?: () => void } = {}) => {
        const settings = target.portableSettings();
        const plan = buildSetupPlan(planInputs({
          snapshot: source, settings: [{ id: 'appShortcuts', samePlatformOnly: true, customized: settings.readCustomized() }],
        }));
        const execute = await captureSetupExecution(() => dir, () => {});
        return execute(plan.source.deviceId, async () => async publish => publish?.(), async execution => {
          const { deps } = harness({ execution, settingsGroup: () => settings });
          const result = await applySetupPlan(
            { plan, snapshot: source, keys: new Set([key]), approvedPluginKeys: new Set(), emit: progress => {
              if (progress.phase === 'running') beforeWrite?.();
            } }, deps,
          );
          if (interrupt) throw new Error('interrupted before summary');
          await execution.finishSummary(publish => publish(() => {}));
          return result.results;
        });
      };
      expect(target.setOverride('open-terminal', combo)).toBeNull();
      onChanged.mockClear();
      return { target, onChanged, migrate };
    }

    it.each([1, 2])('retries only missing shortcuts after %i conflicting attempts', async attempts => {
      const { target, onChanged, migrate } = shortcuts({ 'toggle-sidebar': combo });
      for (let attempt = 0; attempt < attempts; attempt++) {
        expect(await migrate()).toEqual([{ key, outcome: 'skipped' }]);
        expect(onChanged).not.toHaveBeenCalled();
        expect(target.getOverrides()).toEqual({ 'open-terminal': combo });
      }
      target.clearOverride('open-terminal');
      onChanged.mockClear();
      expect(await migrate()).toEqual([{ key, outcome: 'done' }]);
      expect(target.getOverrides()).toEqual({ 'toggle-sidebar': combo });
      expect(await migrate()).toEqual([{ key, outcome: 'skipped' }]);
      expect(target.getOverrides()).toEqual({ 'toggle-sidebar': combo });
      expect(onChanged).toHaveBeenCalledTimes(1);
    });

    it('keeps a user edit when completing a partial shortcut import', async () => {
      const { target, onChanged, migrate } = shortcuts({ 'toggle-sidebar': combo, 'save-file': null });
      expect(await migrate()).toEqual([{ key, outcome: 'done' }]);
      expect(target.getOverrides()).toEqual({ 'open-terminal': combo, 'save-file': null });
      expect(target.setOverride('save-file', edited)).toBeNull();
      target.clearOverride('open-terminal');
      onChanged.mockClear();
      expect(await migrate()).toEqual([{ key, outcome: 'done' }]);
      expect(await migrate()).toEqual([{ key, outcome: 'skipped' }]);
      expect(target.getOverrides()).toEqual({ 'toggle-sidebar': combo, 'save-file': edited });
      expect(onChanged).toHaveBeenCalledTimes(1);
      target.clearOverride('save-file');
      onChanged.mockClear();
      expect(await migrate()).toEqual([{ key, outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
      expect(target.getOverrides()).toEqual({ 'toggle-sidebar': combo });
      expect(onChanged).not.toHaveBeenCalled();
    });

    it('rejects a second edit between readback and the retry without overwriting it', async () => {
      const { target, onChanged, migrate } = shortcuts({ 'toggle-sidebar': combo, 'save-file': null });
      expect(await migrate()).toEqual([{ key, outcome: 'done' }]);
      expect(target.setOverride('save-file', edited)).toBeNull();
      target.clearOverride('open-terminal');
      const newer = { ...edited, code: 'KeyY' };
      const result = await migrate({ beforeWrite: () => {
        expect(target.setOverride('save-file', newer)).toBeNull();
        onChanged.mockClear();
      } });
      expect(result).toEqual([{ key, outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
      expect(target.getOverrides()).toEqual({ 'save-file': newer });
      expect(onChanged).not.toHaveBeenCalled();
    });

    it.each([
      { completed: false, reset: 'save-file' },
      { completed: true, reset: 'save-file' },
      { completed: true, reset: 'toggle-sidebar' },
    ])('protects $reset after repeated partial imports (completed: $completed)', async ({ completed, reset }) => {
      const { target, onChanged, migrate } = shortcuts({ 'toggle-sidebar': combo, 'save-file': null });
      expect(await migrate()).toEqual([{ key, outcome: 'done' }]);
      onChanged.mockClear();
      expect(await migrate()).toEqual([{ key, outcome: 'skipped' }]);
      expect(await migrate()).toEqual([{ key, outcome: 'skipped' }]);
      expect(onChanged).not.toHaveBeenCalled();
      target.clearOverride('open-terminal');
      if (completed) expect(await migrate()).toEqual([{ key, outcome: 'done' }]);
      target.clearOverride(reset);
      const before = target.getOverrides();
      expect(before).not.toHaveProperty(reset);
      onChanged.mockClear();
      expect(await migrate()).toEqual([{ key, outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
      expect(target.getOverrides()).toEqual(before);
      expect(onChanged).not.toHaveBeenCalled();
    });

    it('keeps the partial receipt if interrupted between readback and the next write', async () => {
      const { target, onChanged, migrate } = shortcuts({ 'toggle-sidebar': combo, 'save-file': null });
      expect(await migrate()).toEqual([{ key, outcome: 'done' }]);
      await expect(migrate({ beforeWrite: () => { throw new Error('before write'); } })).rejects.toThrow('before write');
      target.clearOverride('save-file');
      onChanged.mockClear();
      expect(await migrate()).toEqual([{ key, outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
      expect(target.getOverrides()).toEqual({ 'open-terminal': combo });
      expect(onChanged).not.toHaveBeenCalled();
    });

    it('rejects a reset between readback and the shortcut write lock', async () => {
      const { target, onChanged, migrate } = shortcuts({ 'toggle-sidebar': combo, 'save-file': null });
      expect(await migrate()).toEqual([{ key, outcome: 'done' }]);
      target.clearOverride('open-terminal');
      const result = await migrate({ beforeWrite: () => {
        target.clearOverride('save-file');
        onChanged.mockClear();
      } });
      expect(result).toEqual([{ key, outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
      expect(target.getOverrides()).toEqual({});
      expect(onChanged).not.toHaveBeenCalled();
    });

    it('does not replay an imported shortcut that the user reset to its default', async () => {
      const { target, onChanged, migrate } = shortcuts({ 'toggle-sidebar': combo });
      target.clearOverride('open-terminal');
      expect(await migrate()).toEqual([{ key, outcome: 'done' }]);
      target.clearOverride('toggle-sidebar');
      onChanged.mockClear();
      expect(await migrate()).toEqual([{ key, outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
      expect(target.getOverrides()).toEqual({});
      expect(onChanged).not.toHaveBeenCalled();
    });

    it('requires an exact readback when a partial import was interrupted', async () => {
      const { target, onChanged, migrate } = shortcuts({ 'toggle-sidebar': combo, 'save-file': null });
      await expect(migrate({ interrupt: true })).rejects.toThrow('interrupted before summary');
      expect(target.getOverrides()).toEqual({ 'open-terminal': combo, 'save-file': null });
      expect(target.setOverride('save-file', edited)).toBeNull();
      target.clearOverride('open-terminal');
      onChanged.mockClear();
      expect(await migrate()).toEqual([{ key, outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
      expect(target.getOverrides()).toEqual({ 'save-file': edited });
      expect(onChanged).not.toHaveBeenCalled();
    });
  });

  it('keeps going after one failure and installs disabled skills as disabled', async () => {
    const source = snapshot({
      skills: [
        { name: 'deploy', version: '1.0.0', catalogScope: 'market', origin: 'installed', enabled: false },
        { name: 'review', version: '1.0.0', catalogScope: 'team', origin: 'installed', enabled: true },
      ],
    });
    const plan = buildSetupPlan(planInputs({ snapshot: source }));
    const { deps } = harness({
      installSkill: vi.fn(async (name: string) => {
        if (name === 'review') throw Object.assign(new Error('x'), { code: 'SKILL_NETWORK' });
        return { absolutePath: `/s/${name}` };
      }),
    });
    const result = await applySetupPlan(
      { plan, snapshot: source, keys: new Set(['skill:deploy', 'skill:review']), approvedPluginKeys: new Set(), emit: () => {} },
      deps,
    );
    expect(deps.setSkillEnabled).toHaveBeenCalledWith('/s/deploy', false);
    expect(result.results).toEqual([
      { key: 'skill:deploy', outcome: 'done' },
      { key: 'skill:review', outcome: 'failed', code: 'SKILL_NETWORK' },
    ]);
  });

  it('copies only the on/off choice of a skill that is already installed here', async () => {
    const source = snapshot({
      skills: [{ name: 'deploy', version: '1.0.0', catalogScope: 'market', origin: 'installed', enabled: false }],
    });
    const plan = buildSetupPlan(
      planInputs({ snapshot: source, localSkills: new Map([['deploy', { enabled: true }]]) }),
    );
    expect(plan.skills[0].state).toBe('ready');
    const { deps } = harness({ findSkill: vi.fn(async () => ({ absolutePath: '/s/deploy', enabled: true })) });
    const result = await applySetupPlan(
      { plan, snapshot: source, keys: new Set(['skill:deploy']), approvedPluginKeys: new Set(), emit: () => {} },
      deps,
    );
    expect(deps.installSkill).not.toHaveBeenCalled();
    expect(deps.setSkillEnabled).toHaveBeenCalledWith('/s/deploy', false);
    expect(result.results).toEqual([{ key: 'skill:deploy', outcome: 'done' }]);
  });

  it('stops writing once the account changes', async () => {
    const source = snapshot({ skills: [{ name: 'deploy', version: null, catalogScope: null, origin: 'installed', enabled: true }] });
    const plan = buildSetupPlan(planInputs({ snapshot: source }));
    const { deps } = harness({
      assertCurrent: () => {
        throw Object.assign(new Error('x'), { code: 'SETUP_PLAN_EXPIRED' });
      },
    });
    const result = await applySetupPlan(
      { plan, snapshot: source, keys: new Set(['skill:deploy']), approvedPluginKeys: new Set(), emit: () => {} },
      deps,
    );
    expect(deps.installSkill).not.toHaveBeenCalled();
    expect(result.results[0]).toEqual({ key: 'skill:deploy', outcome: 'failed', code: 'SETUP_PLAN_EXPIRED' });
  });

  it('lists accounts to reconnect only for plugins that were set up on the other computer', async () => {
    const source = snapshot({
      plugins: [plugin({ ghostId: 'gmail', setupReady: true }), plugin({ ghostId: 'notes', setupReady: false })],
      providers: [{ id: 'or', name: 'OpenRouter', auth: 'apiKey', config: { id: 'or', runtimes: {} } }],
    });
    const plan = buildSetupPlan(
      planInputs({
        snapshot: source,
        catalog: new Map([
          ['plg_gmail', { pluginId: 'plg_gmail', releaseId: 'r', version: '1.0.0', consent: installFacts('gmail') }],
          ['plg_notes', { pluginId: 'plg_notes', releaseId: 'r', version: '1.0.0', consent: installFacts('notes') }],
        ]),
      }),
    );
    const { deps } = harness({ pluginSetupMissing: () => ['Gmail account'] });
    const result = await applySetupPlan(
      {
        plan,
        snapshot: source,
        keys: new Set(['plugin:_root:gmail', 'plugin:_root:notes']),
        approvedPluginKeys: new Set(['plugin:_root:gmail', 'plugin:_root:notes']),
        emit: () => {},
      },
      deps,
    );
    expect(result.checklist).toEqual([
      { id: 'plugin-setup:_root__gmail', kind: 'plugin-setup', label: 'gmail', ref: '_root__gmail', details: ['Gmail account'] },
    ]);
  });

  it('requests transfer confirmation before installing plugins, writes plugin secrets after install, and preserves builtin OAuth sign-in hints', async () => {
    const order: string[] = [];
    const source = snapshot({
      transfer: 2,
      plugins: [plugin({ ghostId: 'gmail', hasUserSecrets: true })],
      hints: {
        builtinKeys: [],
        builtinOAuthProviders: [{ id: 'anthropic', name: 'Claude' }],
        imChannels: [],
        sshHostCount: 0,
      },
    });
    const plan = buildSetupPlan(
      planInputs({
        snapshot: source,
        catalog: new Map([
          ['plg_gmail', { pluginId: 'plg_gmail', releaseId: 'r', version: '1.0.0', consent: installFacts('gmail') }],
        ]),
      }),
    );
    const { deps } = harness({
      installPlugin: vi.fn(async () => {
        order.push('install-plugin');
        return { instanceKey: '_root__gmail', enabled: true, approval: 'a' };
      }),
      transfer: {
        transfer: vi.fn(async ({ onCode }) => {
          order.push('transfer-confirm');
          onCode('123456');
          return {
            secrets: {
              providers: [],
              mcpServers: [],
              builtinKeys: [],
              plugins: [{ ghostId: 'gmail', namespace: null, secrets: { API_KEY: 'secret' } }],
            },
            ssh: null,
          };
        }),
        createProvider: vi.fn(),
        createMcpServer: vi.fn(),
        hasBuiltinKey: () => false,
        storeBuiltinKey: vi.fn(),
        pluginInstanceKey: () => '_root__gmail',
        storePluginSecrets: vi.fn(() => {
          order.push('store-plugin-secrets');
          return 1;
        }),
        generateSshKey: vi.fn(),
        addSshHost: vi.fn(),
      },
    });
    const events: Array<{ key: string; confirmCode?: string; confirmDeadlineAt?: number }> = [];
    const result = await applySetupPlan(
      {
        plan,
        snapshot: source,
        keys: new Set(['plugin:_root:gmail', 'secrets']),
        approvedPluginKeys: new Set(['plugin:_root:gmail']),
        emit: (p) => events.push({ key: p.key, confirmCode: p.confirmCode, confirmDeadlineAt: p.confirmDeadlineAt }),
      },
      deps,
    );
    expect(order).toEqual(['transfer-confirm', 'install-plugin', 'store-plugin-secrets']);
    expect(events.some((e) => e.confirmCode === '123456' && typeof e.confirmDeadlineAt === 'number')).toBe(true);
    expect(result.checklist).toContainEqual({
      id: 'provider-sign-in:anthropic',
      kind: 'provider-sign-in',
      label: 'Claude',
      ref: 'anthropic',
    });
  });
});
