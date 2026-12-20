import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { createOverrideSettingsFile, portableOverrideSettings } from '../../maker-host/override-settings-file.js';
import type { GhostManifest } from '../../../shared/ghost.js';
import type { GhostInstallConsentRequest } from '../../../shared/ghostInstallConsent.js';
import type { SetupMigrationProgress } from '../../../shared/setupMigration.js';
import { applySetupPlan, type InstalledGhostRef, type SetupApplyDeps } from '../apply.js';
import { buildSetupPlan } from '../plan.js';
import { captureSetupExecution, type SetupExecution } from '../setupExecutionCore.js';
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

async function runSettled<T>(dir: string, sourceId: string, work: (execution: SetupExecution) => Promise<T>): Promise<T> {
  const execute = await captureSetupExecution(() => dir, () => {});
  return execute(sourceId, async () => async (finish) => {
    finish?.();
  }, async (execution) => {
    const value = await work(execution);
    await execution.finishSummary(async (publishLocked) => {
      await publishLocked(() => {});
    });
    return value;
  });
}

describe('reconciliation resume for disabled skills and plugins', () => {
  it('resumes only the disable step for a disabled market skill after install landed, and refuses manual re-enable once settled', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-disable-skill-'));
    try {
      const source = snapshot({
        skills: [{ name: 'deploy', version: '1.0.0', catalogScope: 'market', origin: 'installed', enabled: false }],
      });
      const plan = buildSetupPlan(planInputs({ snapshot: source }));
      const state: {
        localSkill: { absolutePath: string; enabled: boolean; version: string | null; catalogScope: string | null } | null;
      } = { localSkill: null };
      let failDisable = true;
      const installSkill = vi.fn(async (name: string) => {
        state.localSkill = { absolutePath: `/s/${name}`, enabled: true, version: '1.0.0', catalogScope: 'market' };
        return { absolutePath: `/s/${name}` };
      });
      const setSkillEnabled = vi.fn(async (_path: string, enabled: boolean) => {
        if (failDisable) throw Object.assign(new Error('disk busy'), { code: 'SKILL_WRITE_FAILED' });
        if (state.localSkill) state.localSkill.enabled = enabled;
      });
      const { deps } = harness({
        installSkill,
        setSkillEnabled,
        findSkill: vi.fn(async () => state.localSkill),
      });

      const first = await runSettled(dir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan, snapshot: source, keys: new Set(['skill:deploy']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );
      expect(first.results).toEqual([{ key: 'skill:deploy', outcome: 'failed', code: 'SKILL_WRITE_FAILED' }]);
      expect(state.localSkill).toEqual({ absolutePath: '/s/deploy', enabled: true, version: '1.0.0', catalogScope: 'market' });

      failDisable = false;
      const resumed = await runSettled(dir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan, snapshot: source, keys: new Set(['skill:deploy']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );
      expect(installSkill).toHaveBeenCalledTimes(1);
      expect(setSkillEnabled).toHaveBeenCalledTimes(2);
      expect(setSkillEnabled).toHaveBeenLastCalledWith('/s/deploy', false, expect.anything());
      expect(state.localSkill?.enabled).toBe(false);
      expect(resumed.results).toEqual([{ key: 'skill:deploy', outcome: 'done' }]);

      if (state.localSkill) state.localSkill.enabled = true;
      const afterManualEnable = await runSettled(dir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan, snapshot: source, keys: new Set(['skill:deploy']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );
      expect(setSkillEnabled).toHaveBeenCalledTimes(2);
      expect(afterManualEnable.results).toEqual([{ key: 'skill:deploy', outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resumes only the disable step for a disabled local-transfer skill with its real imported version and freshly rebuilt plan', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-disable-local-skill-'));
    try {
      const source = snapshot({
        transfer: 2,
        skills: [{ name: 'local-off', version: null, catalogScope: null, origin: null, enabled: false }],
      });
      const initialPlan = buildSetupPlan(planInputs({ snapshot: source }));
      const state: {
        localSkill: { absolutePath: string; enabled: boolean; version: string | null; catalogScope: string | null } | null;
      } = { localSkill: null };
      let failDisable = true;
      const transferFn = vi.fn(async () => ({
        secrets: null,
        ssh: null,
        skills: [{ name: 'local-off', outcome: 'approved' as const }],
        fetchSkillArchive: async () => Buffer.from('PK\x03\x04zip'),
        finishSkills: async () => {},
      }));
      const importLocalSkill = vi.fn(async (name: string) => {
        state.localSkill = { absolutePath: `/local/${name}`, enabled: true, version: '0.1.0', catalogScope: null };
        return { absolutePath: `/local/${name}`, version: '0.1.0' };
      });
      const setSkillEnabled = vi.fn(async (_path: string, enabled: boolean) => {
        if (failDisable) throw Object.assign(new Error('failed'), { code: 'SKILL_DISABLE_FAILED' });
        if (state.localSkill) state.localSkill.enabled = enabled;
      });
      const { deps } = harness({
        setSkillEnabled,
        findSkill: vi.fn(async () => state.localSkill),
        transfer: {
          transfer: transferFn,
          createProvider: vi.fn(),
          createMcpServer: vi.fn(),
          hasBuiltinKey: () => false,
          storeBuiltinKey: vi.fn(),
          pluginInstanceKey: () => null,
          storePluginSecrets: vi.fn(),
          generateSshKey: vi.fn(),
          addSshHost: vi.fn(),
          importLocalSkill,
          setSkillEnabled,
        },
      });

      const first = await runSettled(dir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan: initialPlan, snapshot: source, keys: new Set(['skill:local-off']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );
      expect(first.results).toEqual([{ key: 'skill:local-off', outcome: 'failed', code: 'SKILL_DISABLE_FAILED' }]);
      expect(transferFn).toHaveBeenCalledTimes(1);
      expect(importLocalSkill).toHaveBeenCalledTimes(1);

      failDisable = false;
      const retryPlan = buildSetupPlan(
        planInputs({
          snapshot: source,
          localSkills: new Map([['local-off', { enabled: true }]]),
        }),
      );
      const resumed = await runSettled(dir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan: retryPlan, snapshot: source, keys: new Set(['skill:local-off']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );
      expect(transferFn).toHaveBeenCalledTimes(1);
      expect(importLocalSkill).toHaveBeenCalledTimes(1);
      expect(deps.installSkill).not.toHaveBeenCalled();
      expect(setSkillEnabled).toHaveBeenCalledTimes(2);
      expect(state.localSkill?.enabled).toBe(false);
      expect(resumed.results).toEqual([{ key: 'skill:local-off', outcome: 'done' }]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resumes only the disable step for a disabled plugin across rebuilt plans with differing catalog version and fails closed on manual changes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-disable-plugin-'));
    try {
      const source = snapshot({
        plugins: [
          plugin({ ghostId: 'off-plugin', source: 'custom-market', marketName: 'acme', pluginId: 'custom:acme/off-plugin', version: '1.0.0', enabled: false }),
          plugin({ ghostId: 'catalog-off', pluginId: 'plg_catalog-off', version: '1.0.0', enabled: false }),
          plugin({ ghostId: 'on-plugin', pluginId: 'plg_on-plugin', version: '1.0.0', enabled: true }),
        ],
        marketSources: [{ name: 'acme', url: 'https://github.com/acme/m.git', ref: null, sparsePaths: [] }],
      });
      const initialPlan = buildSetupPlan(
        planInputs({
          snapshot: source,
          catalog: new Map([
            ['plg_catalog-off', { pluginId: 'plg_catalog-off', releaseId: 'r2', version: '2.0.0', consent: installFacts('catalog-off') }],
            ['plg_on-plugin', { pluginId: 'plg_on-plugin', releaseId: 'r1', version: '1.0.0', consent: installFacts('on-plugin') }],
          ]),
        }),
      );
      let failDisable = true;
      const installed = new Map<string, InstalledGhostRef>();
      const addMarketSource = vi.fn(async () => {});
      const pluginDetail = vi.fn(async (pluginId: string) => ({
        releaseId: `rel-${pluginId}`,
        manifest: {
          id: pluginId,
          name: pluginId,
          version: pluginId === 'plg_catalog-off' ? '2.0.0' : '1.0.0',
        } as unknown as GhostManifest,
      }));
      const installPlugin = vi.fn(async (pluginId: string) => {
        const ghostId = pluginId.replace(/^plg_/, '').replace(/^custom:[^/]+\//, '');
        const ref: InstalledGhostRef = {
          instanceKey: `_root__${ghostId}`,
          pluginId,
          version: pluginId === 'plg_catalog-off' ? '2.0.0' : '1.0.0',
          enabled: true,
          approval: 'approved:1',
        };
        installed.set(ghostId, ref);
        return ref;
      });
      const setPluginEnabled = vi.fn(async (ghost: InstalledGhostRef, enabled: boolean) => {
        if (failDisable) throw Object.assign(new Error('host busy'), { code: 'PLUGIN_DISABLE_FAILED' });
        ghost.enabled = enabled;
      });
      const { deps } = harness({
        addMarketSource,
        pluginDetail,
        installPlugin,
        setPluginEnabled,
        findGhost: vi.fn((ghostId: string) => installed.get(ghostId) ?? null),
      });

      const first = await runSettled(dir, 'dev-old', (execution) =>
        applySetupPlan(
          {
            plan: initialPlan,
            snapshot: source,
            keys: new Set(['plugin:_root:off-plugin', 'plugin:_root:catalog-off', 'plugin:_root:on-plugin']),
            approvedPluginKeys: new Set(['plugin:_root:catalog-off', 'plugin:_root:on-plugin']),
            emit: () => {},
          },
          { ...deps, execution },
        ),
      );
      expect(first.results).toEqual(
        expect.arrayContaining([
          { key: 'plugin:_root:off-plugin', outcome: 'failed', code: 'PLUGIN_DISABLE_FAILED' },
          { key: 'plugin:_root:catalog-off', outcome: 'failed', code: 'PLUGIN_DISABLE_FAILED' },
          { key: 'plugin:_root:on-plugin', outcome: 'done' },
        ]),
      );

      failDisable = false;
      installed.get('on-plugin')!.enabled = false;
      const retryPlan = buildSetupPlan(
        planInputs({
          snapshot: source,
          ghosts: [...installed.entries()].map(([ghostId, ref]) => ({
            ghostId,
            namespace: null,
            instanceKey: ref.instanceKey,
            enabled: ref.enabled,
            builtin: false,
          })),
        }),
      );
      expect(retryPlan.plugins.find((p) => p.ghostId === 'catalog-off')?.version).toBe('1.0.0');
      const resumed = await runSettled(dir, 'dev-old', (execution) =>
        applySetupPlan(
          {
            plan: retryPlan,
            snapshot: source,
            keys: new Set(['plugin:_root:off-plugin', 'plugin:_root:catalog-off', 'plugin:_root:on-plugin']),
            approvedPluginKeys: new Set(),
            emit: () => {},
          },
          { ...deps, execution },
        ),
      );
      expect(addMarketSource).toHaveBeenCalledTimes(1);
      expect(installPlugin).toHaveBeenCalledTimes(3);
      expect(installed.get('off-plugin')?.enabled).toBe(false);
      expect(installed.get('catalog-off')?.enabled).toBe(false);
      expect(installed.get('on-plugin')?.enabled).toBe(false);
      expect(resumed.results).toEqual(
        expect.arrayContaining([
          { key: 'plugin:_root:off-plugin', outcome: 'done' },
          { key: 'plugin:_root:catalog-off', outcome: 'done' },
          { key: 'plugin:_root:on-plugin', outcome: 'failed', code: 'PRECONDITION_FAILED' },
        ]),
      );

      installed.get('off-plugin')!.enabled = true;
      const afterManualEnable = await runSettled(dir, 'dev-old', (execution) =>
        applySetupPlan(
          {
            plan: retryPlan,
            snapshot: source,
            keys: new Set(['plugin:_root:off-plugin']),
            approvedPluginKeys: new Set(),
            emit: () => {},
          },
          { ...deps, execution },
        ),
      );
      expect(installed.get('off-plugin')?.enabled).toBe(true);
      expect(afterManualEnable.results).toEqual([{ key: 'plugin:_root:off-plugin', outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses with PRECONDITION_FAILED without reinstalling if a resumed disabled skill or plugin disappears before disable runs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-disable-disappeared-'));
    try {
      const source = snapshot({
        skills: [{ name: 'deploy', version: '1.0.0', catalogScope: 'market', origin: 'installed', enabled: false }],
        plugins: [plugin({ ghostId: 'gmail', pluginId: 'plg_gmail', version: '1.0.0', enabled: false })],
      });
      const plan = buildSetupPlan(
        planInputs({
          snapshot: source,
          catalog: new Map([
            ['plg_gmail', { pluginId: 'plg_gmail', releaseId: 'r1', version: '1.0.0', consent: installFacts('gmail') }],
          ]),
        }),
      );
      const state: {
        skill: { absolutePath: string; enabled: boolean; version: string | null; catalogScope: string | null } | null;
        ghost: InstalledGhostRef | null;
      } = { skill: null, ghost: null };
      const installSkill = vi.fn(async (name: string) => {
        state.skill = { absolutePath: `/s/${name}`, enabled: true, version: '1.0.0', catalogScope: 'market' };
        return { absolutePath: `/s/${name}` };
      });
      const installPlugin = vi.fn(async () => {
        state.ghost = { instanceKey: '_root__gmail', pluginId: 'plg_gmail', version: '1.0.0', enabled: true, approval: 'approved:1' };
        return state.ghost;
      });
      const setSkillEnabled = vi.fn(async () => {
        throw Object.assign(new Error('busy'), { code: 'SKILL_BUSY' });
      });
      const setPluginEnabled = vi.fn(async () => {
        throw Object.assign(new Error('busy'), { code: 'PLUGIN_BUSY' });
      });
      let skillLookups = 0;
      let ghostLookups = 0;
      let retryPhase = false;
      const { deps } = harness({
        installSkill,
        installPlugin,
        setSkillEnabled,
        setPluginEnabled,
        findSkill: vi.fn(async () => {
          if (!retryPhase) return state.skill;
          skillLookups += 1;
          return skillLookups > 1 ? null : state.skill;
        }),
        findGhost: vi.fn(() => {
          if (!retryPhase) return state.ghost;
          ghostLookups += 1;
          return ghostLookups > 2 ? null : state.ghost;
        }),
      });

      await runSettled(dir, 'dev-old', (execution) =>
        applySetupPlan(
          {
            plan,
            snapshot: source,
            keys: new Set(['skill:deploy', 'plugin:_root:gmail']),
            approvedPluginKeys: new Set(['plugin:_root:gmail']),
            emit: () => {},
          },
          { ...deps, execution },
        ),
      );

      retryPhase = true;
      const retry = await runSettled(dir, 'dev-old', (execution) =>
        applySetupPlan(
          {
            plan,
            snapshot: source,
            keys: new Set(['skill:deploy', 'plugin:_root:gmail']),
            approvedPluginKeys: new Set(),
            emit: () => {},
          },
          { ...deps, execution },
        ),
      );
      expect(installSkill).toHaveBeenCalledTimes(1);
      expect(installPlugin).toHaveBeenCalledTimes(1);
      expect(setSkillEnabled).toHaveBeenCalledTimes(1);
      expect(setPluginEnabled).toHaveBeenCalledTimes(1);
      expect(retry.results).toEqual(
        expect.arrayContaining([
          { key: 'skill:deploy', outcome: 'failed', code: 'PRECONDITION_FAILED' },
          { key: 'plugin:_root:gmail', outcome: 'failed', code: 'PRECONDITION_FAILED' },
        ]),
      );

      const thirdAttempt = await runSettled(dir, 'dev-old', (execution) =>
        applySetupPlan(
          {
            plan,
            snapshot: source,
            keys: new Set(['skill:deploy', 'plugin:_root:gmail']),
            approvedPluginKeys: new Set(),
            emit: () => {},
          },
          { ...deps, execution },
        ),
      );
      expect(installSkill).toHaveBeenCalledTimes(1);
      expect(installPlugin).toHaveBeenCalledTimes(1);
      expect(thirdAttempt.results).toEqual(
        expect.arrayContaining([
          { key: 'skill:deploy', outcome: 'failed', code: 'PRECONDITION_FAILED' },
          { key: 'plugin:_root:gmail', outcome: 'failed', code: 'PRECONDITION_FAILED' },
        ]),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recovers an unsettled local-transfer import with recorded version and refuses disabling unrelated skills after transfer timeout or conflict', async () => {
    const unsettledDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-unsettled-local-'));
    try {
      const source = snapshot({
        transfer: 2,
        skills: [{ name: 'local-off', version: null, catalogScope: null, origin: null, enabled: false }],
      });
      const initialPlan = buildSetupPlan(planInputs({ snapshot: source }));
      const state: {
        localSkill: { absolutePath: string; enabled: boolean; version: string | null; catalogScope: string | null } | null;
      } = { localSkill: null };
      let crashOnDisable = true;
      const transferFn = vi.fn(async () => ({
        secrets: null,
        ssh: null,
        skills: [{ name: 'local-off', outcome: 'approved' as const }],
        fetchSkillArchive: async () => Buffer.from('PK\x03\x04zip'),
        finishSkills: async () => {},
      }));
      const importLocalSkill = vi.fn(async (name: string) => {
        state.localSkill = { absolutePath: `/local/${name}`, enabled: true, version: '1.0', catalogScope: null };
        return { absolutePath: `/local/${name}`, version: '1.0' };
      });
      const setSkillEnabled = vi.fn(async (_path: string, enabled: boolean) => {
        if (crashOnDisable) throw new Error('simulated crash');
        if (state.localSkill) state.localSkill.enabled = enabled;
      });
      const { deps } = harness({
        setSkillEnabled,
        findSkill: vi.fn(async () => state.localSkill),
        transfer: {
          transfer: transferFn,
          createProvider: vi.fn(),
          createMcpServer: vi.fn(),
          hasBuiltinKey: () => false,
          storeBuiltinKey: vi.fn(),
          pluginInstanceKey: () => null,
          storePluginSecrets: vi.fn(),
          generateSshKey: vi.fn(),
          addSshHost: vi.fn(),
          importLocalSkill,
          setSkillEnabled,
        },
      });

      const execute = await captureSetupExecution(() => unsettledDir, () => {});
      await expect(
        execute('dev-old', async () => async (finish) => {
          finish?.();
        }, async (execution) => {
          await applySetupPlan(
            { plan: initialPlan, snapshot: source, keys: new Set(['skill:local-off']), approvedPluginKeys: new Set(), emit: () => {} },
            { ...deps, execution },
          );
          throw new Error('exited before summary');
        }),
      ).rejects.toThrow('exited before summary');

      crashOnDisable = false;
      const retryPlan = buildSetupPlan(
        planInputs({ snapshot: source, localSkills: new Map([['local-off', { enabled: true }]]) }),
      );
      const recovered = await runSettled(unsettledDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan: retryPlan, snapshot: source, keys: new Set(['skill:local-off']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );
      expect(transferFn).toHaveBeenCalledTimes(1);
      expect(importLocalSkill).toHaveBeenCalledTimes(1);
      expect(state.localSkill?.enabled).toBe(false);
      expect(recovered.results).toEqual([{ key: 'skill:local-off', outcome: 'done' }]);
    } finally {
      fs.rmSync(unsettledDir, { recursive: true, force: true });
    }

    const timeoutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-timeout-local-'));
    try {
      const source = snapshot({
        transfer: 2,
        skills: [{ name: 'local-off', version: null, catalogScope: null, origin: null, enabled: false }],
      });
      const plan = buildSetupPlan(planInputs({ snapshot: source }));
      const setSkillEnabled = vi.fn(async () => {});
      const unrelatedSkill = { absolutePath: '/local/local-off', enabled: true, version: null, catalogScope: null };
      const { deps } = harness({
        setSkillEnabled,
        findSkill: vi.fn(async () => unrelatedSkill),
        transfer: {
          transfer: vi.fn(async () => {
            throw new Error('SETUP_SOURCE_UNAVAILABLE');
          }),
          createProvider: vi.fn(),
          createMcpServer: vi.fn(),
          hasBuiltinKey: () => false,
          storeBuiltinKey: vi.fn(),
          pluginInstanceKey: () => null,
          storePluginSecrets: vi.fn(),
          generateSshKey: vi.fn(),
          addSshHost: vi.fn(),
          importLocalSkill: vi.fn(),
          setSkillEnabled,
        },
      });

      await runSettled(timeoutDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan, snapshot: source, keys: new Set(['skill:local-off']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );

      const retry = await runSettled(timeoutDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan, snapshot: source, keys: new Set(['skill:local-off']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );
      expect(setSkillEnabled).not.toHaveBeenCalled();
      expect(retry.results).toEqual([{ key: 'skill:local-off', outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
    } finally {
      fs.rmSync(timeoutDir, { recursive: true, force: true });
    }

    const conflictDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-conflict-local-'));
    try {
      const source = snapshot({
        transfer: 2,
        skills: [{ name: 'local-off', version: null, catalogScope: null, origin: null, enabled: false }],
      });
      const plan = buildSetupPlan(planInputs({ snapshot: source }));
      const setSkillEnabled = vi.fn(async () => {});
      const userOwnedSkill = { absolutePath: '/local/local-off', enabled: true, version: null, catalogScope: null };
      const { deps } = harness({
        setSkillEnabled,
        findSkill: vi.fn(async () => userOwnedSkill),
        transfer: {
          transfer: vi.fn(async () => ({
            secrets: null,
            ssh: null,
            skills: [{ name: 'local-off', outcome: 'approved' as const }],
            fetchSkillArchive: async () => Buffer.from('PK\x03\x04zip'),
            finishSkills: async () => {},
          })),
          createProvider: vi.fn(),
          createMcpServer: vi.fn(),
          hasBuiltinKey: () => false,
          storeBuiltinKey: vi.fn(),
          pluginInstanceKey: () => null,
          storePluginSecrets: vi.fn(),
          generateSshKey: vi.fn(),
          addSshHost: vi.fn(),
          importLocalSkill: vi.fn(async () => {
            throw Object.assign(new Error('CONFLICT_USER_OWNED'), { code: 'SKILL_CONFLICT_USER_OWNED' });
          }),
          setSkillEnabled,
        },
      });

      const first = await runSettled(conflictDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan, snapshot: source, keys: new Set(['skill:local-off']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );
      expect(first.results).toEqual([{ key: 'skill:local-off', outcome: 'failed', code: 'SKILL_CONFLICT_USER_OWNED' }]);

      const retryPlan = buildSetupPlan(
        planInputs({ snapshot: source, localSkills: new Map([['local-off', { enabled: true }]]) }),
      );
      const retry = await runSettled(conflictDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan: retryPlan, snapshot: source, keys: new Set(['skill:local-off']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );
      expect(setSkillEnabled).not.toHaveBeenCalled();
      expect(retry.results).toEqual([{ key: 'skill:local-off', outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
    } finally {
      fs.rmSync(conflictDir, { recursive: true, force: true });
    }
  });

  it('recovers a disabled catalog skill installed at a newer release, preserves imported version across aborted disable reservation, and rejects a replaced plugin approval', async () => {
    const catalogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-catalog-skill-'));
    try {
      const source = snapshot({
        skills: [{ name: 'deploy', version: '1.0.0', catalogScope: 'market', origin: 'installed', enabled: false }],
      });
      const initialPlan = buildSetupPlan(planInputs({ snapshot: source }));
      const state: {
        localSkill: { absolutePath: string; enabled: boolean; version: string | null; catalogScope: string | null } | null;
      } = { localSkill: null };
      let failDisable = true;
      const installSkill = vi.fn(async (name: string) => {
        state.localSkill = { absolutePath: `/s/${name}`, enabled: true, version: '2.0.0', catalogScope: 'market' };
        return { absolutePath: `/s/${name}`, version: '2.0.0' };
      });
      const setSkillEnabled = vi.fn(async (_path: string, enabled: boolean) => {
        if (failDisable) throw Object.assign(new Error('busy'), { code: 'SKILL_BUSY' });
        if (state.localSkill) state.localSkill.enabled = enabled;
      });
      const { deps } = harness({
        installSkill,
        setSkillEnabled,
        findSkill: vi.fn(async () => state.localSkill),
      });

      const first = await runSettled(catalogDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan: initialPlan, snapshot: source, keys: new Set(['skill:deploy']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );
      expect(first.results).toEqual([{ key: 'skill:deploy', outcome: 'failed', code: 'SKILL_BUSY' }]);

      failDisable = false;
      const retryPlan = buildSetupPlan(
        planInputs({ snapshot: source, localSkills: new Map([['deploy', { enabled: true }]]) }),
      );
      const retry = await runSettled(catalogDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan: retryPlan, snapshot: source, keys: new Set(['skill:deploy']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );
      expect(installSkill).toHaveBeenCalledTimes(1);
      expect(state.localSkill?.enabled).toBe(false);
      expect(retry.results).toEqual([{ key: 'skill:deploy', outcome: 'done' }]);
    } finally {
      fs.rmSync(catalogDir, { recursive: true, force: true });
    }

    const abortReserveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-abort-reserve-'));
    try {
      const source = snapshot({
        transfer: 2,
        skills: [{ name: 'local-off', version: null, catalogScope: null, origin: null, enabled: false }],
      });
      const initialPlan = buildSetupPlan(planInputs({ snapshot: source }));
      const state: {
        localSkill: { absolutePath: string; enabled: boolean; version: string | null; catalogScope: string | null } | null;
      } = { localSkill: null };
      let failDisable = true;
      const transferFn = vi.fn(async () => ({
        secrets: null,
        ssh: null,
        skills: [{ name: 'local-off', outcome: 'approved' as const }],
        fetchSkillArchive: async () => Buffer.from('PK\x03\x04zip'),
        finishSkills: async () => {},
      }));
      const importLocalSkill = vi.fn(async (name: string) => {
        state.localSkill = { absolutePath: `/local/${name}`, enabled: true, version: '0.1.0', catalogScope: null };
        return { absolutePath: `/local/${name}`, version: '0.1.0' };
      });
      const setSkillEnabled = vi.fn(async (_path: string, enabled: boolean) => {
        if (failDisable) throw Object.assign(new Error('busy'), { code: 'SKILL_BUSY' });
        if (state.localSkill) state.localSkill.enabled = enabled;
      });
      const { deps } = harness({
        setSkillEnabled,
        findSkill: vi.fn(async () => state.localSkill),
        transfer: {
          transfer: transferFn,
          createProvider: vi.fn(),
          createMcpServer: vi.fn(),
          hasBuiltinKey: () => false,
          storeBuiltinKey: vi.fn(),
          pluginInstanceKey: () => null,
          storePluginSecrets: vi.fn(),
          generateSshKey: vi.fn(),
          addSshHost: vi.fn(),
          importLocalSkill,
          setSkillEnabled,
        },
      });

      await runSettled(abortReserveDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan: initialPlan, snapshot: source, keys: new Set(['skill:local-off']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );

      const retryPlan = buildSetupPlan(
        planInputs({ snapshot: source, localSkills: new Map([['local-off', { enabled: true }]]) }),
      );
      let checkCount = 0;
      const execute2 = await captureSetupExecution(() => abortReserveDir, () => {});
      await expect(
        execute2('dev-old', async () => async (finish) => {
          checkCount += 1;
          if (checkCount === 8) throw Object.assign(new Error('expired'), { code: 'SETUP_PLAN_EXPIRED' });
          finish?.();
        }, async (execution) => {
          await applySetupPlan(
            { plan: retryPlan, snapshot: source, keys: new Set(['skill:local-off']), approvedPluginKeys: new Set(), emit: () => {} },
            { ...deps, execution },
          );
          await execution.finishSummary(async (publishLocked) => {
            await publishLocked(() => {});
          });
        }),
      ).rejects.toThrow();

      failDisable = false;
      const third = await runSettled(abortReserveDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan: retryPlan, snapshot: source, keys: new Set(['skill:local-off']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );
      expect(transferFn).toHaveBeenCalledTimes(1);
      expect(importLocalSkill).toHaveBeenCalledTimes(1);
      expect(state.localSkill?.enabled).toBe(false);
      expect(third.results).toEqual([{ key: 'skill:local-off', outcome: 'done' }]);
    } finally {
      fs.rmSync(abortReserveDir, { recursive: true, force: true });
    }

    const approvalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-plugin-approval-'));
    try {
      const source = snapshot({
        plugins: [plugin({ ghostId: 'gmail', pluginId: 'plg_gmail', version: '1.0.0', enabled: false })],
      });
      const plan = buildSetupPlan(
        planInputs({
          snapshot: source,
          catalog: new Map([
            ['plg_gmail', { pluginId: 'plg_gmail', releaseId: 'r1', version: '1.0.0', consent: installFacts('gmail') }],
          ]),
        }),
      );
      let currentGhost: InstalledGhostRef | null = null;
      let retryPhase = false;
      let ghostLookups = 0;
      const setPluginEnabled = vi.fn(async () => {
        throw Object.assign(new Error('busy'), { code: 'PLUGIN_BUSY' });
      });
      const installPlugin = vi.fn(async () => {
        currentGhost = { instanceKey: '_root__gmail', pluginId: 'plg_gmail', version: '1.0.0', enabled: true, approval: 'approved:1' };
        return currentGhost;
      });
      const { deps } = harness({
        installPlugin,
        setPluginEnabled,
        findGhost: vi.fn(() => {
          if (!retryPhase) return currentGhost;
          ghostLookups += 1;
          if (ghostLookups > 2 && currentGhost) return { ...currentGhost, approval: 'approved:2' };
          return currentGhost;
        }),
      });

      await runSettled(approvalDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan, snapshot: source, keys: new Set(['plugin:_root:gmail']), approvedPluginKeys: new Set(['plugin:_root:gmail']), emit: () => {} },
          { ...deps, execution },
        ),
      );

      retryPhase = true;
      const retry = await runSettled(approvalDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan, snapshot: source, keys: new Set(['plugin:_root:gmail']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );
      expect(setPluginEnabled).toHaveBeenCalledTimes(1);
      expect(retry.results).toEqual([{ key: 'plugin:_root:gmail', outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
    } finally {
      fs.rmSync(approvalDir, { recursive: true, force: true });
    }
  });

  it('rejects replaced catalog skill version, cross-run plugin approval change, secret writes for failed resumed plugins, and changed skill path', async () => {
    const replacedSkillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-replaced-skill-'));
    try {
      const source = snapshot({
        skills: [{ name: 'deploy', version: '1.0.0', catalogScope: 'market', origin: 'installed', enabled: false }],
      });
      const plan = buildSetupPlan(planInputs({ snapshot: source }));
      const state: {
        skill: { absolutePath: string; enabled: boolean; version: string | null; catalogScope: string | null } | null;
      } = { skill: null };
      const setSkillEnabled = vi.fn(async () => {
        throw Object.assign(new Error('busy'), { code: 'SKILL_BUSY' });
      });
      const { deps } = harness({
        installSkill: vi.fn(async (name: string) => {
          state.skill = { absolutePath: `/s/${name}`, enabled: true, version: '2.0.0', catalogScope: 'market' };
          return { absolutePath: `/s/${name}`, version: '2.0.0' };
        }),
        setSkillEnabled,
        findSkill: vi.fn(async () => state.skill),
      });

      await runSettled(replacedSkillDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan, snapshot: source, keys: new Set(['skill:deploy']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );

      state.skill = { absolutePath: '/s/deploy', enabled: true, version: '1.0.0', catalogScope: 'market' };
      const retry = await runSettled(replacedSkillDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan, snapshot: source, keys: new Set(['skill:deploy']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );
      expect(setSkillEnabled).toHaveBeenCalledTimes(1);
      expect(retry.results).toEqual([{ key: 'skill:deploy', outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
    } finally {
      fs.rmSync(replacedSkillDir, { recursive: true, force: true });
    }

    const crossRunApprovalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-cross-run-approval-'));
    try {
      const source = snapshot({
        plugins: [plugin({ ghostId: 'gmail', pluginId: 'plg_gmail', version: '1.0.0', enabled: false })],
      });
      const plan = buildSetupPlan(
        planInputs({
          snapshot: source,
          catalog: new Map([
            ['plg_gmail', { pluginId: 'plg_gmail', releaseId: 'r1', version: '1.0.0', consent: installFacts('gmail') }],
          ]),
        }),
      );
      let ghost: InstalledGhostRef | null = null;
      const setPluginEnabled = vi.fn(async () => {
        throw Object.assign(new Error('busy'), { code: 'PLUGIN_BUSY' });
      });
      const { deps } = harness({
        installPlugin: vi.fn(async () => {
          ghost = { instanceKey: '_root__gmail', pluginId: 'plg_gmail', version: '1.0.0', enabled: true, approval: 'approved:1' };
          return ghost;
        }),
        setPluginEnabled,
        findGhost: vi.fn(() => ghost),
      });

      await runSettled(crossRunApprovalDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan, snapshot: source, keys: new Set(['plugin:_root:gmail']), approvedPluginKeys: new Set(['plugin:_root:gmail']), emit: () => {} },
          { ...deps, execution },
        ),
      );

      ghost = { instanceKey: '_root__gmail', pluginId: 'plg_gmail', version: '1.0.0', enabled: true, approval: 'approved:2' };
      const retry = await runSettled(crossRunApprovalDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan, snapshot: source, keys: new Set(['plugin:_root:gmail']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );
      expect(setPluginEnabled).toHaveBeenCalledTimes(1);
      expect(retry.results).toEqual([{ key: 'plugin:_root:gmail', outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
    } finally {
      fs.rmSync(crossRunApprovalDir, { recursive: true, force: true });
    }

    const secretSkipDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-secret-skip-'));
    try {
      const source = snapshot({
        transfer: 2,
        plugins: [plugin({ ghostId: 'gmail', pluginId: 'plg_gmail', version: '1.0.0', enabled: false, hasUserSecrets: true })],
      });
      const initialPlan = buildSetupPlan(
        planInputs({
          snapshot: source,
          catalog: new Map([
            ['plg_gmail', { pluginId: 'plg_gmail', releaseId: 'r1', version: '1.0.0', consent: installFacts('gmail') }],
          ]),
        }),
      );
      let ghost: InstalledGhostRef | null = null;
      const storePluginSecrets = vi.fn(() => 1);
      const setPluginEnabled = vi.fn(async () => {
        throw Object.assign(new Error('busy'), { code: 'PLUGIN_BUSY' });
      });
      const { deps } = harness({
        installPlugin: vi.fn(async () => {
          ghost = { instanceKey: '_root__gmail', pluginId: 'plg_gmail', version: '1.0.0', enabled: true, approval: 'approved:1' };
          return ghost;
        }),
        setPluginEnabled,
        findGhost: vi.fn(() => ghost),
        transfer: {
          transfer: vi.fn(async () => {
            if (ghost) ghost = { ...ghost, approval: 'approved:2' };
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
          storePluginSecrets,
          generateSshKey: vi.fn(),
          addSshHost: vi.fn(),
        },
      });

      await runSettled(secretSkipDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan: initialPlan, snapshot: source, keys: new Set(['plugin:_root:gmail']), approvedPluginKeys: new Set(['plugin:_root:gmail']), emit: () => {} },
          { ...deps, execution },
        ),
      );

      const retryPlan = buildSetupPlan(
        planInputs({
          snapshot: source,
          ghosts: [{ ghostId: 'gmail', namespace: null, instanceKey: '_root__gmail', enabled: true, builtin: false }],
        }),
      );
      const retry = await runSettled(secretSkipDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan: retryPlan, snapshot: source, keys: new Set(['plugin:_root:gmail', 'secrets']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );
      expect(storePluginSecrets).not.toHaveBeenCalled();
      expect(retry.results).toEqual(
        expect.arrayContaining([
          { key: 'plugin:_root:gmail', outcome: 'failed', code: 'PRECONDITION_FAILED' },
          { key: 'secrets', outcome: 'failed', code: 'CREDENTIAL_STORAGE_FAILED' },
        ]),
      );
    } finally {
      fs.rmSync(secretSkipDir, { recursive: true, force: true });
    }

    const pathSwapDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-path-swap-'));
    try {
      const source = snapshot({
        skills: [{ name: 'deploy', version: '1.0.0', catalogScope: 'market', origin: 'installed', enabled: false }],
      });
      const plan = buildSetupPlan(planInputs({ snapshot: source }));
      const state: {
        skill: { absolutePath: string; enabled: boolean; version: string | null; catalogScope: string | null } | null;
      } = { skill: null };
      let retryPhase = false;
      let lookups = 0;
      const setSkillEnabled = vi.fn(async () => {
        throw Object.assign(new Error('busy'), { code: 'SKILL_BUSY' });
      });
      const { deps } = harness({
        installSkill: vi.fn(async (name: string) => {
          state.skill = { absolutePath: `/s/${name}`, enabled: true, version: '1.0.0', catalogScope: 'market' };
          return { absolutePath: `/s/${name}`, version: '1.0.0' };
        }),
        setSkillEnabled,
        findSkill: vi.fn(async () => {
          if (!retryPhase) return state.skill;
          lookups += 1;
          if (lookups > 1 && state.skill) return { ...state.skill, absolutePath: '/other/deploy' };
          return state.skill;
        }),
      });

      await runSettled(pathSwapDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan, snapshot: source, keys: new Set(['skill:deploy']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );

      retryPhase = true;
      const retry = await runSettled(pathSwapDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan, snapshot: source, keys: new Set(['skill:deploy']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );
      expect(setSkillEnabled).toHaveBeenCalledTimes(1);
      expect(retry.results).toEqual([{ key: 'skill:deploy', outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
    } finally {
      fs.rmSync(pathSwapDir, { recursive: true, force: true });
    }

    const presentPluginSecretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-present-plugin-secret-'));
    try {
      const source = snapshot({
        transfer: 2,
        plugins: [plugin({ ghostId: 'gmail', pluginId: 'plg_gmail', version: '1.0.0', enabled: false, hasUserSecrets: true })],
      });
      const initialPlan = buildSetupPlan(
        planInputs({
          snapshot: source,
          catalog: new Map([
            ['plg_gmail', { pluginId: 'plg_gmail', releaseId: 'r1', version: '1.0.0', consent: installFacts('gmail') }],
          ]),
        }),
      );
      let ghost: InstalledGhostRef | null = null;
      const transferFn = vi.fn();
      const storePluginSecrets = vi.fn(() => 1);
      const { deps } = harness({
        installPlugin: vi.fn(async () => {
          ghost = { instanceKey: '_root__gmail', pluginId: 'plg_gmail', version: '1.0.0', enabled: true, approval: 'approved:1' };
          return ghost;
        }),
        setPluginEnabled: vi.fn(async () => {
          throw Object.assign(new Error('busy'), { code: 'PLUGIN_BUSY' });
        }),
        findGhost: vi.fn(() => ghost),
        transfer: {
          transfer: transferFn,
          createProvider: vi.fn(),
          createMcpServer: vi.fn(),
          hasBuiltinKey: () => false,
          storeBuiltinKey: vi.fn(),
          pluginInstanceKey: () => '_root__gmail',
          storePluginSecrets,
          generateSshKey: vi.fn(),
          addSshHost: vi.fn(),
        },
      });

      await runSettled(presentPluginSecretDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan: initialPlan, snapshot: source, keys: new Set(['plugin:_root:gmail']), approvedPluginKeys: new Set(['plugin:_root:gmail']), emit: () => {} },
          { ...deps, execution },
        ),
      );

      ghost = { instanceKey: '_root__gmail', pluginId: 'plg_gmail', version: '1.0.0', enabled: false, approval: 'approved:2' };
      const retryPlan = buildSetupPlan(
        planInputs({
          snapshot: source,
          ghosts: [{ ghostId: 'gmail', namespace: null, instanceKey: '_root__gmail', enabled: false, builtin: false }],
        }),
      );
      expect(retryPlan.plugins[0].state).toBe('present');
      const retry = await runSettled(presentPluginSecretDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan: retryPlan, snapshot: source, keys: new Set(['secrets']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );
      expect(transferFn).not.toHaveBeenCalled();
      expect(storePluginSecrets).not.toHaveBeenCalled();
      expect(retry.results).toEqual([{ key: 'secrets', outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
    } finally {
      fs.rmSync(presentPluginSecretDir, { recursive: true, force: true });
    }

    const crossRunPathSwapDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-cross-run-path-'));
    try {
      const source = snapshot({
        skills: [{ name: 'deploy', version: '1.0.0', catalogScope: 'market', origin: 'installed', enabled: false }],
      });
      const plan = buildSetupPlan(planInputs({ snapshot: source }));
      const state: {
        skill: { absolutePath: string; enabled: boolean; version: string | null; catalogScope: string | null } | null;
      } = { skill: null };
      const setSkillEnabled = vi.fn(async () => {
        throw Object.assign(new Error('busy'), { code: 'SKILL_BUSY' });
      });
      const { deps } = harness({
        installSkill: vi.fn(async (name: string) => {
          state.skill = { absolutePath: `/s/${name}`, enabled: true, version: '1.0.0', catalogScope: 'market' };
          return { absolutePath: `/s/${name}`, version: '1.0.0' };
        }),
        setSkillEnabled,
        findSkill: vi.fn(async () => state.skill),
      });

      await runSettled(crossRunPathSwapDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan, snapshot: source, keys: new Set(['skill:deploy']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );

      state.skill = { absolutePath: '/other/deploy', enabled: true, version: '1.0.0', catalogScope: 'market' };
      const retry = await runSettled(crossRunPathSwapDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan, snapshot: source, keys: new Set(['skill:deploy']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );
      expect(setSkillEnabled).toHaveBeenCalledTimes(1);
      expect(retry.results).toEqual([{ key: 'skill:deploy', outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
    } finally {
      fs.rmSync(crossRunPathSwapDir, { recursive: true, force: true });
    }

    const existingToggleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-existing-toggle-'));
    try {
      const source = snapshot({
        skills: [{ name: 'deploy', version: '1.0.0', catalogScope: 'market', origin: 'installed', enabled: false }],
      });
      const plan = buildSetupPlan(
        planInputs({ snapshot: source, localSkills: new Map([['deploy', { enabled: true }]]) }),
      );
      const localSkill = { absolutePath: '/s/deploy', enabled: true, version: '2.0.0', catalogScope: 'market' };
      let failDisable = true;
      const setSkillEnabled = vi.fn(async (_path: string, enabled: boolean) => {
        if (failDisable) throw Object.assign(new Error('busy'), { code: 'SKILL_BUSY' });
        localSkill.enabled = enabled;
      });
      const { deps } = harness({
        setSkillEnabled,
        findSkill: vi.fn(async () => localSkill),
      });

      const first = await runSettled(existingToggleDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan, snapshot: source, keys: new Set(['skill:deploy']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );
      expect(first.results).toEqual([{ key: 'skill:deploy', outcome: 'failed', code: 'SKILL_BUSY' }]);

      failDisable = false;
      const retry = await runSettled(existingToggleDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan, snapshot: source, keys: new Set(['skill:deploy']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );
      expect(localSkill.enabled).toBe(false);
      expect(retry.results).toEqual([{ key: 'skill:deploy', outcome: 'done' }]);
    } finally {
      fs.rmSync(existingToggleDir, { recursive: true, force: true });
    }

    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-legacy-disable-'));
    try {
      const hash = (value: string) => createHash('sha256').update(value).digest('hex');
      const target = JSON.stringify([null, 'plg_gmail', '1.0.0', false]);
      fs.writeFileSync(
        path.join(legacyDir, 'setup-migration-apply.json'),
        JSON.stringify({
          current: {
            run: randomUUID(),
            source: hash('dev-old'),
            effects: [
              { key: hash('plugin:_root:gmail'), target: hash(target), result: 'returned' },
              { key: hash('disable:plugin:_root:gmail'), target: hash(target), result: 'unknown' },
            ],
            settled: true,
          },
        }),
      );
      const source = snapshot({
        plugins: [plugin({ ghostId: 'gmail', pluginId: 'plg_gmail', version: '1.0.0', enabled: false })],
      });
      const plan = buildSetupPlan(
        planInputs({
          snapshot: source,
          ghosts: [{ ghostId: 'gmail', namespace: null, instanceKey: '_root__gmail', enabled: true, builtin: false }],
        }),
      );
      const setPluginEnabled = vi.fn(async () => {});
      const { deps } = harness({
        setPluginEnabled,
        findGhost: vi.fn(() => ({
          instanceKey: '_root__gmail',
          pluginId: 'plg_gmail',
          version: '1.0.0',
          enabled: true,
          approval: 'approved:2',
        })),
      });
      const retry = await runSettled(legacyDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan, snapshot: source, keys: new Set(['plugin:_root:gmail']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );
      expect(setPluginEnabled).not.toHaveBeenCalled();
      expect(retry.results).toEqual([{ key: 'plugin:_root:gmail', outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }

    const builtinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-builtin-plugin-'));
    try {
      const source = snapshot({
        transfer: 2,
        plugins: [plugin({ ghostId: 'builtin-a', source: 'builtin', pluginId: null, version: '1.0.0', enabled: false, hasUserSecrets: true })],
      });
      const ghost: InstalledGhostRef = {
        instanceKey: '_root__builtin-a',
        version: '1.0.0',
        enabled: true,
        approval: 'approved:1',
      };
      const initialPlan = buildSetupPlan(
        planInputs({
          snapshot: source,
          ghosts: [{ ghostId: 'builtin-a', namespace: null, instanceKey: '_root__builtin-a', enabled: true, builtin: true }],
        }),
      );
      const storePluginSecrets = vi.fn(() => 1);
      const { deps } = harness({
        findGhost: vi.fn(() => ghost),
        setPluginEnabled: vi.fn(async (targetGhost, enabled) => {
          targetGhost.enabled = enabled;
        }),
        transfer: {
          transfer: vi.fn(async () => ({
            secrets: {
              providers: [],
              mcpServers: [],
              builtinKeys: [],
              plugins: [{ ghostId: 'builtin-a', namespace: null, secrets: { API_KEY: 'k' } }],
            },
            ssh: null,
          })),
          createProvider: vi.fn(),
          createMcpServer: vi.fn(),
          hasBuiltinKey: () => false,
          storeBuiltinKey: vi.fn(),
          pluginInstanceKey: () => '_root__builtin-a',
          storePluginSecrets,
          generateSshKey: vi.fn(),
          addSshHost: vi.fn(),
        },
      });
      const first = await runSettled(builtinDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan: initialPlan, snapshot: source, keys: new Set(['plugin:_root:builtin-a']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );
      expect(first.results).toEqual([{ key: 'plugin:_root:builtin-a', outcome: 'done' }]);

      const secondPlan = buildSetupPlan(
        planInputs({
          snapshot: source,
          ghosts: [{ ghostId: 'builtin-a', namespace: null, instanceKey: '_root__builtin-a', enabled: false, builtin: true }],
        }),
      );
      const second = await runSettled(builtinDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan: secondPlan, snapshot: source, keys: new Set(['secrets']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );
      expect(storePluginSecrets).toHaveBeenCalledTimes(1);
      expect(second.results).toEqual([{ key: 'secrets', outcome: 'done' }]);
    } finally {
      fs.rmSync(builtinDir, { recursive: true, force: true });
    }

    const blockedReadySecretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-blocked-ready-secret-'));
    try {
      const source = snapshot({
        transfer: 2,
        plugins: [plugin({ ghostId: 'gmail', pluginId: 'plg_gmail', version: '1.0.0', enabled: false, hasUserSecrets: true })],
      });
      const initialPlan = buildSetupPlan(
        planInputs({
          snapshot: source,
          catalog: new Map([
            ['plg_gmail', { pluginId: 'plg_gmail', releaseId: 'r1', version: '1.0.0', consent: installFacts('gmail') }],
          ]),
        }),
      );
      let ghost: InstalledGhostRef | null = null;
      const transferFn = vi.fn();
      const { deps } = harness({
        installPlugin: vi.fn(async () => {
          ghost = { instanceKey: '_root__gmail', pluginId: 'plg_gmail', version: '1.0.0', enabled: true, approval: 'approved:1' };
          return ghost;
        }),
        setPluginEnabled: vi.fn(async () => {
          throw Object.assign(new Error('busy'), { code: 'PLUGIN_BUSY' });
        }),
        findGhost: vi.fn(() => ghost),
        transfer: {
          transfer: transferFn,
          createProvider: vi.fn(),
          createMcpServer: vi.fn(),
          hasBuiltinKey: () => false,
          storeBuiltinKey: vi.fn(),
          pluginInstanceKey: () => '_root__gmail',
          storePluginSecrets: vi.fn(() => 1),
          generateSshKey: vi.fn(),
          addSshHost: vi.fn(),
        },
      });
      await runSettled(blockedReadySecretDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan: initialPlan, snapshot: source, keys: new Set(['plugin:_root:gmail']), approvedPluginKeys: new Set(['plugin:_root:gmail']), emit: () => {} },
          { ...deps, execution },
        ),
      );

      ghost = { instanceKey: '_root__gmail', pluginId: 'plg_gmail', version: '1.0.0', enabled: true, approval: 'approved:2' };
      const retryPlan = buildSetupPlan(
        planInputs({
          snapshot: source,
          ghosts: [{ ghostId: 'gmail', namespace: null, instanceKey: '_root__gmail', enabled: true, builtin: false }],
        }),
      );
      const retry = await runSettled(blockedReadySecretDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan: retryPlan, snapshot: source, keys: new Set(['plugin:_root:gmail', 'secrets']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );
      expect(transferFn).not.toHaveBeenCalled();
      expect(retry.results).toEqual(
        expect.arrayContaining([
          { key: 'plugin:_root:gmail', outcome: 'failed', code: 'PRECONDITION_FAILED' },
          { key: 'secrets', outcome: 'failed', code: 'PRECONDITION_FAILED' },
        ]),
      );
    } finally {
      fs.rmSync(blockedReadySecretDir, { recursive: true, force: true });
    }

    const symlinkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-symlink-skill-'));
    try {
      const realRoot = path.join(symlinkDir, 'real-skills');
      const linkRoot = path.join(symlinkDir, 'link-skills');
      const realSkillDir = path.join(realRoot, 'deploy');
      fs.mkdirSync(realSkillDir, { recursive: true });
      fs.symlinkSync(realRoot, linkRoot);
      const logicalSkillPath = path.join(linkRoot, 'deploy');
      const physicalSkillPath = fs.realpathSync.native(realSkillDir);

      const source = snapshot({
        skills: [{ name: 'deploy', version: '1.0.0', catalogScope: 'market', origin: 'installed', enabled: false }],
      });
      const plan = buildSetupPlan(planInputs({ snapshot: source }));
      const state: {
        skill: { absolutePath: string; enabled: boolean; version: string | null; catalogScope: string | null } | null;
      } = { skill: null };
      let failDisable = true;
      const setSkillEnabled = vi.fn(async (_path: string, enabled: boolean) => {
        if (failDisable) throw Object.assign(new Error('busy'), { code: 'SKILL_BUSY' });
        if (state.skill) state.skill.enabled = enabled;
      });
      const { deps } = harness({
        installSkill: vi.fn(async () => {
          state.skill = { absolutePath: physicalSkillPath, enabled: true, version: '1.0.0', catalogScope: 'market' };
          return { absolutePath: logicalSkillPath, version: '1.0.0' };
        }),
        setSkillEnabled,
        findSkill: vi.fn(async () => state.skill),
      });

      await runSettled(symlinkDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan, snapshot: source, keys: new Set(['skill:deploy']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );

      failDisable = false;
      const retry = await runSettled(symlinkDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan, snapshot: source, keys: new Set(['skill:deploy']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );
      expect(state.skill?.enabled).toBe(false);
      expect(retry.results).toEqual([{ key: 'skill:deploy', outcome: 'done' }]);
    } finally {
      fs.rmSync(symlinkDir, { recursive: true, force: true });
    }

    const postDisableReplaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-post-disable-replace-'));
    try {
      const source = snapshot({
        transfer: 2,
        plugins: [plugin({ ghostId: 'gmail', pluginId: 'plg_gmail', version: '1.0.0', enabled: false, hasUserSecrets: true })],
      });
      const initialPlan = buildSetupPlan(
        planInputs({
          snapshot: source,
          catalog: new Map([
            ['plg_gmail', { pluginId: 'plg_gmail', releaseId: 'r1', version: '1.0.0', consent: installFacts('gmail') }],
          ]),
        }),
      );
      let ghost: InstalledGhostRef | null = null;
      let failDisable = true;
      const storePluginSecrets = vi.fn(() => 1);
      const { deps } = harness({
        installPlugin: vi.fn(async () => {
          ghost = { instanceKey: '_root__gmail', pluginId: 'plg_gmail', version: '1.0.0', enabled: true, approval: 'approved:1' };
          return ghost;
        }),
        setPluginEnabled: vi.fn(async (targetGhost, enabled) => {
          if (failDisable) throw Object.assign(new Error('busy'), { code: 'PLUGIN_BUSY' });
          targetGhost.enabled = enabled;
          ghost = { ...targetGhost, approval: 'approved:2' };
        }),
        findGhost: vi.fn(() => ghost),
        transfer: {
          transfer: vi.fn(async () => ({
            secrets: {
              providers: [],
              mcpServers: [],
              builtinKeys: [],
              plugins: [{ ghostId: 'gmail', namespace: null, secrets: { API_KEY: 'secret' } }],
            },
            ssh: null,
          })),
          createProvider: vi.fn(),
          createMcpServer: vi.fn(),
          hasBuiltinKey: () => false,
          storeBuiltinKey: vi.fn(),
          pluginInstanceKey: () => '_root__gmail',
          storePluginSecrets,
          generateSshKey: vi.fn(),
          addSshHost: vi.fn(),
        },
      });

      await runSettled(postDisableReplaceDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan: initialPlan, snapshot: source, keys: new Set(['plugin:_root:gmail']), approvedPluginKeys: new Set(['plugin:_root:gmail']), emit: () => {} },
          { ...deps, execution },
        ),
      );

      failDisable = false;
      const retryPlan = buildSetupPlan(
        planInputs({
          snapshot: source,
          ghosts: [{ ghostId: 'gmail', namespace: null, instanceKey: '_root__gmail', enabled: true, builtin: false }],
        }),
      );
      const retry = await runSettled(postDisableReplaceDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan: retryPlan, snapshot: source, keys: new Set(['plugin:_root:gmail', 'secrets']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );
      expect(storePluginSecrets).not.toHaveBeenCalled();
      expect(retry.results).toEqual(
        expect.arrayContaining([
          { key: 'plugin:_root:gmail', outcome: 'done' },
          { key: 'secrets', outcome: 'failed', code: 'CREDENTIAL_STORAGE_FAILED' },
        ]),
      );
    } finally {
      fs.rmSync(postDisableReplaceDir, { recursive: true, force: true });
    }

    const localTargetAndHashDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-local-hash-'));
    try {
      const sourceV1 = snapshot({
        transfer: 2,
        skills: [{ name: 'local-off', version: '1.0', catalogScope: null, origin: null, enabled: false }],
      });
      const planV1 = buildSetupPlan(planInputs({ snapshot: sourceV1 }));
      const state: {
        skill: { absolutePath: string; enabled: boolean; version: string | null; catalogScope: string | null; folderHash?: string | null } | null;
      } = { skill: null };
      const setSkillEnabled = vi.fn(async () => {
        throw Object.assign(new Error('busy'), { code: 'SKILL_BUSY' });
      });
      const { deps } = harness({
        setSkillEnabled,
        findSkill: vi.fn(async () => state.skill),
        transfer: {
          transfer: vi.fn(async () => ({
            secrets: null,
            ssh: null,
            skills: [{ name: 'local-off', outcome: 'approved' as const }],
            fetchSkillArchive: async () => Buffer.from('PK\x03\x04zip'),
            finishSkills: async () => {},
          })),
          createProvider: vi.fn(),
          createMcpServer: vi.fn(),
          hasBuiltinKey: () => false,
          storeBuiltinKey: vi.fn(),
          pluginInstanceKey: () => null,
          storePluginSecrets: vi.fn(),
          generateSshKey: vi.fn(),
          addSshHost: vi.fn(),
          importLocalSkill: vi.fn(async (name: string) => {
            state.skill = { absolutePath: `/local/${name}`, enabled: true, version: '0.1.0', catalogScope: null, folderHash: 'hash-a' };
            return { absolutePath: `/local/${name}`, version: '0.1.0', folderHash: 'hash-a' };
          }),
          setSkillEnabled,
        },
      });

      await runSettled(localTargetAndHashDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan: planV1, snapshot: sourceV1, keys: new Set(['skill:local-off']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );

      const sourceV2 = snapshot({
        transfer: 2,
        skills: [{ name: 'local-off', version: '2.0', catalogScope: null, origin: null, enabled: false }],
      });
      const planV2 = buildSetupPlan(
        planInputs({ snapshot: sourceV2, localSkills: new Map([['local-off', { enabled: true }]]) }),
      );
      const wrongSource = await runSettled(localTargetAndHashDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan: planV2, snapshot: sourceV2, keys: new Set(['skill:local-off']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );
      expect(wrongSource.results).toEqual([{ key: 'skill:local-off', outcome: 'failed', code: 'PRECONDITION_FAILED' }]);

      state.skill = { absolutePath: '/local/local-off', enabled: true, version: '0.1.0', catalogScope: null, folderHash: 'hash-b' };
      const retryV1Plan = buildSetupPlan(
        planInputs({ snapshot: sourceV1, localSkills: new Map([['local-off', { enabled: true }]]) }),
      );
      const wrongHash = await runSettled(localTargetAndHashDir, 'dev-old', (execution) =>
        applySetupPlan(
          { plan: retryV1Plan, snapshot: sourceV1, keys: new Set(['skill:local-off']), approvedPluginKeys: new Set(), emit: () => {} },
          { ...deps, execution },
        ),
      );
      expect(setSkillEnabled).toHaveBeenCalledTimes(1);
      expect(wrongHash.results).toEqual([{ key: 'skill:local-off', outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
    } finally {
      fs.rmSync(localTargetAndHashDir, { recursive: true, force: true });
    }
  });
});
