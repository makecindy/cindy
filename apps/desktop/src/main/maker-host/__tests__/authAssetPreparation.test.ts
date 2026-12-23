import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PreparationCache } from '../preparation-cache.js';
import { existsSync, mkdtempSync, mkdirSync, promises as fs, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const state = vi.hoisted(() => ({
  owner: { dataOwnerId: 'a', generation: 1, mode: 'cloud' },
  boundary: false,
  bridge: vi.fn(),
  builtIns: vi.fn(),
  links: vi.fn(),
  codexLinks: vi.fn(),
  managedSkills: [] as Array<{ claudeCommandName: string; path?: string }>,
  fingerprint: 'fp-1',
  readFingerprint: vi.fn(),
  projectionHome: '',
  homeDir: '',
  logs: [] as Array<{ level: string; scope: string; warning?: unknown }>,
}));
vi.mock('electron', () => ({ app: { getPath: () => '', getAppPath: () => '', isPackaged: true }, safeStorage: {} }));
vi.mock('@cindy/maker-core', () => ({}));
vi.mock('../../appCapabilities.js', () => ({ getAppCapabilities: () => ({ canUseCindyGateway: false }) }));
vi.mock('../../appSessionState.js', async (original) => ({
  ...await original<typeof import('../../appSessionState.js')>(),
  getActiveAppSession: () => ({ ...state.owner }),
  isAppSessionBoundaryPending: () => state.boundary,
}));
vi.mock('../codex-global-plugins.js', () => ({ prepareCodexGlobalPluginsBridge: state.bridge }));
vi.mock('../codex-global-rules.js', async (original) => {
  const actual = await original<typeof import('../codex-global-rules.js')>();
  return {
    ...actual,
    prepareCodexGlobalRulesCopy: (
      codexHome: string,
      opts?: { homeDir?: string; sourceCodexHome?: string },
    ) => actual.prepareCodexGlobalRulesCopy(
      codexHome,
      state.homeDir && !opts?.homeDir && !opts?.sourceCodexHome ? { ...opts, homeDir: state.homeDir } : opts,
    ),
  };
});
vi.mock('../codex-global-skills.js', async (original) => ({
  ...await original<typeof import('../codex-global-skills.js')>(),
  prepareCodexGlobalSkillsLinks: state.codexLinks,
}));
vi.mock('../managed-skills.js', () => ({
  cindyManagedSkillRoots: async () => [],
  listCindyManagedSkills: async () => state.managedSkills,
}));
vi.mock('../shared-global-skills.js', async (original) => ({
  ...await original<typeof import('../shared-global-skills.js')>(),
  prepareSharedGlobalSkillLinks: state.links,
  sharedGlobalSkillLinksFingerprint: async () => {
    const snapshot = state.fingerprint;
    await state.readFingerprint();
    return state.projectionHome
      ? (await original<typeof import('../shared-global-skills.js')>()).sharedGlobalSkillLinksFingerprint({
          homeDir: state.projectionHome, isCrossAgentSyncEnabled: () => true,
        })
      : snapshot;
  },
}));
vi.mock('../built-in-skills.js', async (original) => ({
  ...await original<typeof import('../built-in-skills.js')>(),
  resolveBundledSystemSkillsRoot: () => 'unused-bundle',
  prepareBuiltInSkills: state.builtIns,
}));
vi.mock('../../authBoundaryQuarantine.js', async (original) => ({
  ...await original<typeof import('../../authBoundaryQuarantine.js')>(),
  withSharedGlobalSkillProjectionMutation: (_owner: unknown, run: () => unknown) => run(),
}));
vi.mock('../../logger.js', async (original) => {
  const record = (scope: string, level: string) => (_msg: string, meta?: { warning?: unknown }) => {
    state.logs.push({ level, scope, warning: meta?.warning });
  };
  return {
    ...await original<typeof import('../../logger.js')>(),
    createLogger: (scope: string) => Object.fromEntries(
      ['trace', 'debug', 'info', 'warn', 'error', 'fatal'].map((level) => [level, record(scope, level)]),
    ),
  };
});

import { DesktopClaudeAuthAdapter, DesktopCodexAuthAdapter } from '../auth-adapters.js';
import { SHARED_GLOBAL_SKILL_SYNC_DISABLED_NOTICE } from '../shared-global-skills.js';

beforeEach(() => {
  state.owner = { dataOwnerId: 'a', generation: 1, mode: 'cloud' };
  state.boundary = false;
  state.bridge.mockReset().mockResolvedValue({ warnings: [], routingFailures: [] });
  state.builtIns.mockReset().mockResolvedValue({ descriptors: [], projectionSafe: false, warnings: [], persistentWarnings: [] });
  state.links.mockReset();
  state.codexLinks.mockReset().mockResolvedValue({ changed: false, sources: [], warnings: [] });
  state.managedSkills = [];
  state.fingerprint = 'fp-1';
  state.homeDir = '';
  state.readFingerprint.mockReset();
  state.logs = [];
});

describe('asset preparation boundaries', () => {
  it('projects skills and instructions from each linked profile to its own private home', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-linked-codex-assets-'));
    const { prepareCodexGlobalSkillsLinks } = await vi.importActual<typeof import('../codex-global-skills.js')>('../codex-global-skills.js');
    state.codexLinks.mockImplementation((home, options) => prepareCodexGlobalSkillsLinks(home, { ...options, homeDir: root }));
    const adapter = new DesktopCodexAuthAdapter();
    try {
      const profiles = ['work', 'personal'].map(id => {
        const configDir = path.join(root, `.codex-${id}`);
        const historyDir = path.join(root, 'private', id);
        mkdirSync(path.join(configDir, 'skills', id), { recursive: true });
        writeFileSync(path.join(configDir, 'skills', id, 'SKILL.md'), id);
        writeFileSync(path.join(configDir, 'AGENTS.md'), `Use ${id} instructions.`);
        return {
          id, configDir, historyDir, defaultProfile: false, assertCurrent() {},
          readState: async () => ({ authenticated: true }),
        };
      });
      await Promise.all(profiles.map(async nativeSubscriptionAccount => {
        const { id, configDir, historyDir } = nativeSubscriptionAccount;
        expect(await adapter.getAuthEnv({ nativeSubscriptionAccount })).toEqual({ CODEX_HOME: configDir });
        expect(readFileSync(path.join(historyDir, 'AGENTS.md'), 'utf8')).toBe(`Use ${id} instructions.`);
        const { legacyCodexSkillsLink } = (await import('../codex-global-skills.js')).codexGlobalSkillsPaths(historyDir);
        expect(readFileSync(path.join(legacyCodexSkillsLink, id, 'SKILL.md'), 'utf8')).toBe(id);
        expect(state.bridge).toHaveBeenCalledWith(historyDir, expect.objectContaining({ sourceCodexHome: configDir }));
      }));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reuses preparation after checking the newly created shared root', async () => {
    const actual = await vi.importActual<typeof import('../shared-global-skills.js')>('../shared-global-skills.js');
    const homeDir = mkdtempSync(path.join(os.tmpdir(), 'cindy-skill-cache-'));
    try {
      state.projectionHome = homeDir;
      state.links.mockImplementation(() => actual.prepareSharedGlobalSkillLinks({
        homeDir, isCrossAgentSyncEnabled: () => true,
      }));
      const adapter = new DesktopClaudeAuthAdapter();
      await adapter.ensureSharedGlobalSkills();
      expect(existsSync(path.join(homeDir, '.agents', 'skills'))).toBe(true);
      await adapter.ensureSharedGlobalSkills();
      expect(state.builtIns).toHaveBeenCalledTimes(1);
      expect(state.links).toHaveBeenCalledTimes(2);
    } finally {
      state.projectionHome = '';
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it.each([0, 50, 256])('shares a burst at %i directories but rechecks later requests', async count => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'cindy-skill-burst-'));
    try {
      state.projectionHome = home;
      for (let i = 0; i < count; i++) mkdirSync(path.join(home, '.agents', 'skills', String(i)), { recursive: true });
      state.links.mockResolvedValue({ changed: false, warnings: [], persistentWarnings: [] });
      const adapter = new DesktopClaudeAuthAdapter();
      await Promise.all(Array.from({ length: 10 }, () => adapter.ensureSharedGlobalSkills()));
      expect(state.links).toHaveBeenCalledOnce();
      expect(state.readFingerprint).toHaveBeenCalledTimes(2);
      await adapter.ensureSharedGlobalSkills();
      expect(state.readFingerprint).toHaveBeenCalledTimes(3);
      expect(state.links).toHaveBeenCalledOnce();
    } finally {
      state.projectionHome = '';
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('shares staggered requests through the first fingerprint but checks again after preparation', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'cindy-skill-overlap-'));
    const root = path.join(home, '.agents', 'skills');
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const readdir = fs.readdir;
    const reader = vi.spyOn(fs, 'readdir').mockImplementation(async (...args: Parameters<typeof readdir>) => {
      if (args[0] === root) {
        started.resolve();
        await gate.promise;
      }
      return readdir(...args);
    });
    try {
      state.projectionHome = home;
      mkdirSync(root, { recursive: true });
      state.links.mockResolvedValue({ changed: false, warnings: [], persistentWarnings: [] });
      const adapter = new DesktopClaudeAuthAdapter();
      const first = adapter.ensureSharedGlobalSkills();
      await started.promise;
      const second = adapter.ensureSharedGlobalSkills();
      await new Promise<void>(resolve => setImmediate(resolve));
      const readsBeforeRelease = state.readFingerprint.mock.calls.length;
      gate.resolve();
      await Promise.all([first, second]);
      expect(readsBeforeRelease).toBe(1);
      expect(state.readFingerprint).toHaveBeenCalledTimes(2);
      expect(state.links).toHaveBeenCalledOnce();
      await adapter.ensureSharedGlobalSkills();
      expect(state.readFingerprint).toHaveBeenCalledTimes(3);
    } finally {
      gate.resolve();
      reader.mockRestore();
      state.projectionHome = '';
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('rechecks a warm snapshot once for all requests arriving after a change during the read', async () => {
    state.links.mockResolvedValue({ changed: false, warnings: [], persistentWarnings: [] });
    const adapter = new DesktopClaudeAuthAdapter();
    await adapter.ensureSharedGlobalSkills();
    const gate = Promise.withResolvers<void>();
    state.readFingerprint.mockClear().mockReturnValueOnce(gate.promise);
    const first = adapter.ensureSharedGlobalSkills();
    await new Promise<void>(resolve => setImmediate(resolve));
    state.fingerprint = 'fp-2';
    const second = adapter.ensureSharedGlobalSkills();
    await new Promise<void>(resolve => setImmediate(resolve));
    const third = adapter.ensureSharedGlobalSkills();
    gate.resolve();
    await Promise.all([first, second, third]);
    expect(state.readFingerprint).toHaveBeenCalledTimes(3);
    expect(state.links).toHaveBeenCalledTimes(2);
  });

  it('does not count a verification already in progress as a check for a later change', async () => {
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    state.readFingerprint.mockReturnValueOnce(undefined).mockImplementationOnce(() => {
      started.resolve();
      return gate.promise;
    });
    state.links.mockResolvedValue({ changed: false, warnings: [], persistentWarnings: [] });
    const adapter = new DesktopClaudeAuthAdapter();
    const first = adapter.ensureSharedGlobalSkills();
    await started.promise;
    state.fingerprint = 'fp-2';
    const second = adapter.ensureSharedGlobalSkills();
    gate.resolve();
    await Promise.all([first, second]);
    expect(state.links).toHaveBeenCalledTimes(2);
    expect(state.readFingerprint).toHaveBeenCalledTimes(4);
  });

  it('releases a failed fingerprint for retry without clearing another generation in flight', async () => {
    const oldRead = Promise.withResolvers<void>();
    const newRead = Promise.withResolvers<void>();
    state.readFingerprint.mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(newRead.promise);
    state.links.mockResolvedValue({ changed: false, warnings: [], persistentWarnings: [] });
    const adapter = new DesktopClaudeAuthAdapter();
    const first = adapter.ensureSharedGlobalSkills();
    await new Promise<void>(resolve => setImmediate(resolve));
    state.owner.generation++;
    const next = adapter.ensureSharedGlobalSkills();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(state.readFingerprint).toHaveBeenCalledTimes(2);
    oldRead.reject(new Error('read failed'));
    await expect(first).rejects.toThrow('read failed');
    const joined = adapter.ensureSharedGlobalSkills();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(state.readFingerprint).toHaveBeenCalledTimes(2);
    newRead.reject(new Error('retry'));
    await expect(Promise.all([next, joined])).rejects.toThrow('retry');
    await adapter.ensureSharedGlobalSkills();
    expect(state.links).toHaveBeenCalledOnce();
  });

  it('prepares oversized trees once per request without caching an unverifiable result', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'cindy-skill-budget-'));
    try {
      state.projectionHome = home;
      for (let i = 0; i < 257; i++) mkdirSync(path.join(home, '.agents', 'skills', String(i)), { recursive: true });
      state.links.mockResolvedValue({ changed: false, warnings: [], persistentWarnings: [] });
      const adapter = new DesktopClaudeAuthAdapter();
      await adapter.ensureSharedGlobalSkills();
      expect(state.links).toHaveBeenCalledOnce();
      expect(state.readFingerprint).toHaveBeenCalledOnce();
      await adapter.ensureSharedGlobalSkills();
      expect(state.links).toHaveBeenCalledTimes(2);
      state.links.mockResolvedValueOnce({ changed: true, warnings: [], persistentWarnings: [] });
      await adapter.ensureSharedGlobalSkills();
      expect(state.links).toHaveBeenCalledTimes(4);
    } finally {
      state.projectionHome = '';
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('retries full preparation when the roots keep changing during reconciliation', async () => {
    let revision = 0;
    state.links.mockImplementation(async () => {
      state.fingerprint = String(++revision);
      return { warnings: [], persistentWarnings: [] };
    });
    const adapter = new DesktopClaudeAuthAdapter();
    await adapter.ensureSharedGlobalSkills();
    await adapter.ensureSharedGlobalSkills();
    expect(state.links).toHaveBeenCalledTimes(4);
    expect(state.builtIns).toHaveBeenCalledTimes(2);
  });

  it('reconciles existing login at startup without preparing runtime assets', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-codex-lazy-assets-'));
    const home = path.join(root, 'codex-home');
    try {
      const reconcile = vi.fn().mockResolvedValue(undefined);
      const adapter = Object.assign(Object.create(DesktopCodexAuthAdapter.prototype), {
        ensureInvalidationMarkerLoaded: vi.fn(),
        reconcileWithSystemCodex: reconcile,
        ensureGlobalCodexAssets: async () => { mkdirSync(home); },
      }) as DesktopCodexAuthAdapter;
      Object.defineProperty(adapter, 'codexHome', { value: home });
      await adapter.warmUp();
      expect(existsSync(home)).toBe(false);
      expect(reconcile).toHaveBeenCalledOnce();
      expect(await adapter.getAuthEnv({ credentialMode: 'gateway-key' })).toEqual({ CODEX_HOME: home });
      expect(existsSync(home)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rechecks plugin capability revocation and Skill projections at each launch', async () => {
    const skills = vi.fn(async () => true);
    const adapter = Object.assign(Object.create(DesktopCodexAuthAdapter.prototype), {
      pendingAssetsPrep: new PreparationCache(0),
      runEnsureGlobalCodexSkills: skills,
    }) as DesktopCodexAuthAdapter;
    Object.defineProperty(adapter, 'codexHome', { value: 'unused-test-home' });
    await adapter.ensureGlobalCodexAssets();
    state.bridge.mockResolvedValueOnce({ warnings: [], routingFailures: ['revoked'] });
    await expect(adapter.ensureGlobalCodexAssets()).rejects.toThrow('Cannot start Codex safely');
    expect(skills).toHaveBeenCalledTimes(2);
    expect(state.bridge).toHaveBeenCalledTimes(2);
    state.bridge.mockRejectedValueOnce(new Error('unreadable'));
    await expect(adapter.ensureGlobalCodexAssets()).rejects.toThrow('unreadable');
  });

  it('runs Codex skills and plugins preparation concurrently and prioritizes skill failures', async () => {
    let releaseSkills!: () => void;
    let releasePlugins!: () => void;
    let skillsStarted = false;
    let pluginsStartedWhileSkillsPending = false;
    const skills = vi.fn(
      () => new Promise<boolean>((resolve) => {
        skillsStarted = true;
        releaseSkills = () => resolve(true);
      }),
    );
    state.bridge.mockImplementationOnce(
      () => new Promise((resolve) => {
        pluginsStartedWhileSkillsPending = skillsStarted;
        releasePlugins = () => resolve({ warnings: [], routingFailures: [] });
      }),
    );
    const adapter = Object.assign(Object.create(DesktopCodexAuthAdapter.prototype), {
      pendingAssetsPrep: new PreparationCache(0),
      runEnsureGlobalCodexSkills: skills,
    }) as DesktopCodexAuthAdapter;
    Object.defineProperty(adapter, 'codexHome', { value: 'unused-test-home' });

    const pending = adapter.ensureGlobalCodexAssets();
    await Promise.resolve();
    expect(pluginsStartedWhileSkillsPending).toBe(true);
    releasePlugins();
    releaseSkills();
    await pending;

    skills.mockRejectedValueOnce(new Error('catalog-failed'));
    state.bridge.mockResolvedValueOnce({ warnings: [], routingFailures: ['revoked'] });
    await expect(adapter.ensureGlobalCodexAssets()).rejects.toThrow('catalog-failed');
  });

  it('does not reuse a completion across owner generations or an in-progress boundary', async () => {
    const prepare = state.links.mockResolvedValue({ warnings: [], persistentWarnings: [] });
    const adapter = new DesktopClaudeAuthAdapter();
    await adapter.ensureSharedGlobalSkills();
    await adapter.ensureSharedGlobalSkills();
    expect(prepare).toHaveBeenCalledTimes(1);
    state.boundary = true;
    await adapter.ensureSharedGlobalSkills();
    await adapter.ensureSharedGlobalSkills();
    expect(prepare).toHaveBeenCalledTimes(3);
    state.boundary = false; state.owner.generation++;
    await adapter.ensureSharedGlobalSkills();
    expect(prepare).toHaveBeenCalledTimes(4);
  });

  it('caches past persistent projection warnings, reports them once, and reruns on input changes', async () => {
    const conflict = 'cannot link skill x from a to b: path exists and is not a managed symlink/junction';
    const persistent = [SHARED_GLOBAL_SKILL_SYNC_DISABLED_NOTICE, conflict];
    state.links.mockResolvedValue({ warnings: persistent, persistentWarnings: persistent });
    const adapter = new DesktopClaudeAuthAdapter();
    await adapter.ensureSharedGlobalSkills();
    await adapter.ensureSharedGlobalSkills();
    expect(state.links).toHaveBeenCalledTimes(1);
    const reported = () => state.logs.filter((entry) => entry.scope === 'auth-adapters:asset-prep');
    expect(reported()).toEqual([
      { level: 'info', scope: 'auth-adapters:asset-prep', warning: SHARED_GLOBAL_SKILL_SYNC_DISABLED_NOTICE },
      { level: 'warn', scope: 'auth-adapters:asset-prep', warning: conflict },
    ]);

    state.fingerprint = 'fp-2';
    await adapter.ensureSharedGlobalSkills();
    expect(state.links).toHaveBeenCalledTimes(2);
    expect(reported()).toHaveLength(2);

    state.fingerprint = 'fp-3';
    state.links.mockResolvedValue({ warnings: ['cannot link skill y: EACCES'], persistentWarnings: [] });
    await adapter.ensureSharedGlobalSkills();
    await adapter.ensureSharedGlobalSkills();
    expect(state.links).toHaveBeenCalledTimes(4);
    expect(reported().slice(2).map((entry) => entry.warning)).toEqual([
      'cannot link skill y: EACCES',
      'cannot link skill y: EACCES',
    ]);
  });

  it('caches past persistent built-in Skill bundle warnings and logs them once', async () => {
    const kept = 'kept built-in Skill bundle 237; this build only carries older bundle 228';
    state.builtIns.mockResolvedValue({
      descriptors: [],
      projectionSafe: true,
      warnings: [kept],
      persistentWarnings: [kept],
    });
    state.links.mockResolvedValue({ warnings: [], persistentWarnings: [] });
    const adapter = new DesktopClaudeAuthAdapter();
    await adapter.ensureSharedGlobalSkills();
    await adapter.ensureSharedGlobalSkills();
    expect(state.builtIns).toHaveBeenCalledTimes(1);
    expect(state.links).toHaveBeenCalledTimes(1);
    const reported = () => state.logs.filter((entry) => entry.scope === 'auth-adapters:asset-prep');
    expect(reported()).toEqual([{ level: 'warn', scope: 'auth-adapters:asset-prep', warning: kept }]);

    state.fingerprint = 'fp-2';
    await adapter.ensureSharedGlobalSkills();
    expect(state.builtIns).toHaveBeenCalledTimes(2);
    expect(reported()).toHaveLength(1);
  });

  it('caches Codex listing skill projection across unchanged reads and invalidates on managed skill or owner change', async () => {
    state.links.mockResolvedValue({ warnings: [], persistentWarnings: [] });
    state.managedSkills = [{ claudeCommandName: 'cindy:learn', path: '/skills/learn/SKILL.md' }];
    const adapter = Object.assign(Object.create(DesktopCodexAuthAdapter.prototype), {
      listingSkillsPrep: new PreparationCache(60_000),
    }) as DesktopCodexAuthAdapter;
    Object.defineProperty(adapter, 'codexHome', { value: 'unused-codex-listing-home' });

    await adapter.ensureGlobalCodexSkillsForListing();
    await adapter.ensureGlobalCodexSkillsForListing();
    expect(state.codexLinks).toHaveBeenCalledTimes(1);
    expect(state.bridge).not.toHaveBeenCalled();

    state.managedSkills = [
      { claudeCommandName: 'cindy:learn', path: '/skills/learn/SKILL.md' },
      { claudeCommandName: 'cindy-plugin-a:demo', path: '/skills/demo/SKILL.md' },
    ];
    await adapter.ensureGlobalCodexSkillsForListing();
    expect(state.codexLinks).toHaveBeenCalledTimes(2);

    state.owner.generation += 1;
    await adapter.ensureGlobalCodexSkillsForListing();
    expect(state.codexLinks).toHaveBeenCalledTimes(3);
  });
});

describe('isolated OpenAI subscription account global rules', () => {
  const accountId = 'cindy-0123456789ab-11111111-1111-4111-8111-111111111111';

  function makeAccount(configDir: string, assertCurrent = vi.fn()) {
    return {
      id: 'cindy-0123456789ab:openai:office',
      configDir,
      defaultProfile: false,
      assertCurrent,
      readState: async () => ({ authenticated: true }),
    };
  }

  it('copies, updates, and removes managed rules for an independent pool account', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-isolated-pool-rules-'));
    const homeDir = path.join(root, 'home');
    const sourceDir = path.join(homeDir, '.codex');
    const configDir = path.join(homeDir, `.codex-${accountId}`);
    mkdirSync(sourceDir, { recursive: true });
    state.homeDir = homeDir;
    writeFileSync(path.join(sourceDir, 'AGENTS.md'), 'POOL-RULES-VERSION-ONE');
    const assertCurrent = vi.fn();
    const account = makeAccount(configDir, assertCurrent);
    const adapter = new DesktopCodexAuthAdapter();
    try {
      expect(await adapter.getAuthEnv({ nativeSubscriptionAccount: account }))
        .toEqual({ CODEX_HOME: configDir });
      expect(readFileSync(path.join(configDir, 'AGENTS.md'), 'utf8')).toBe('POOL-RULES-VERSION-ONE');
      expect(existsSync(path.join(configDir, 'AGENTS.md.xdt-managed'))).toBe(true);
      expect(assertCurrent.mock.calls.length).toBeGreaterThanOrEqual(2);

      writeFileSync(path.join(sourceDir, 'AGENTS.md'), 'POOL-RULES-VERSION-TWO-UPDATED');
      await adapter.getAuthEnv({ nativeSubscriptionAccount: account });
      expect(readFileSync(path.join(configDir, 'AGENTS.md'), 'utf8')).toBe('POOL-RULES-VERSION-TWO-UPDATED');
      expect(existsSync(path.join(configDir, 'AGENTS.md.xdt-managed'))).toBe(true);

      rmSync(path.join(sourceDir, 'AGENTS.md'));
      await adapter.getAuthEnv({ nativeSubscriptionAccount: account });
      expect(existsSync(path.join(configDir, 'AGENTS.md'))).toBe(false);
      expect(existsSync(path.join(configDir, 'AGENTS.md.xdt-managed'))).toBe(false);
    } finally {
      state.homeDir = '';
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('copies, updates, and removes managed AGENTS.override.md copies for an independent pool account', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-isolated-pool-override-'));
    const homeDir = path.join(root, 'home');
    const sourceDir = path.join(homeDir, '.codex');
    const configDir = path.join(homeDir, `.codex-${accountId}`);
    mkdirSync(sourceDir, { recursive: true });
    state.homeDir = homeDir;
    writeFileSync(path.join(sourceDir, 'AGENTS.override.md'), 'POOL-OVERRIDE-ONE');
    const account = makeAccount(configDir);
    const adapter = new DesktopCodexAuthAdapter();
    try {
      await adapter.getAuthEnv({ nativeSubscriptionAccount: account });
      expect(readFileSync(path.join(configDir, 'AGENTS.override.md'), 'utf8')).toBe('POOL-OVERRIDE-ONE');
      expect(existsSync(path.join(configDir, 'AGENTS.override.md.xdt-managed'))).toBe(true);

      writeFileSync(path.join(sourceDir, 'AGENTS.override.md'), 'POOL-OVERRIDE-TWO-UPDATED');
      await adapter.getAuthEnv({ nativeSubscriptionAccount: account });
      expect(readFileSync(path.join(configDir, 'AGENTS.override.md'), 'utf8')).toBe('POOL-OVERRIDE-TWO-UPDATED');

      rmSync(path.join(sourceDir, 'AGENTS.override.md'));
      await adapter.getAuthEnv({ nativeSubscriptionAccount: account });
      expect(existsSync(path.join(configDir, 'AGENTS.override.md'))).toBe(false);
      expect(existsSync(path.join(configDir, 'AGENTS.override.md.xdt-managed'))).toBe(false);
    } finally {
      state.homeDir = '';
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps unmarked user rules in an independent pool account home', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-isolated-pool-user-rules-'));
    const homeDir = path.join(root, 'home');
    const sourceDir = path.join(homeDir, '.codex');
    const configDir = path.join(homeDir, `.codex-${accountId}`);
    mkdirSync(sourceDir, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    state.homeDir = homeDir;
    writeFileSync(path.join(sourceDir, 'AGENTS.md'), 'GLOBAL BASE RULES');
    writeFileSync(path.join(sourceDir, 'AGENTS.override.md'), 'GLOBAL OVERRIDE RULES');
    writeFileSync(path.join(configDir, 'AGENTS.md'), 'LOCAL USER BASE RULES');
    writeFileSync(path.join(configDir, 'AGENTS.override.md'), 'LOCAL USER OVERRIDE RULES');
    const adapter = new DesktopCodexAuthAdapter();
    try {
      await adapter.getAuthEnv({ nativeSubscriptionAccount: makeAccount(configDir) });
      expect(readFileSync(path.join(configDir, 'AGENTS.md'), 'utf8')).toBe('LOCAL USER BASE RULES');
      expect(readFileSync(path.join(configDir, 'AGENTS.override.md'), 'utf8')).toBe('LOCAL USER OVERRIDE RULES');
      expect(existsSync(path.join(configDir, 'AGENTS.md.xdt-managed'))).toBe(false);
      expect(existsSync(path.join(configDir, 'AGENTS.override.md.xdt-managed'))).toBe(false);
    } finally {
      state.homeDir = '';
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not write into the user Codex home or unmanaged directories', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-isolated-pool-skip-'));
    const homeDir = path.join(root, 'home');
    const userCodexHome = path.join(homeDir, '.codex');
    mkdirSync(userCodexHome, { recursive: true });
    state.homeDir = homeDir;
    writeFileSync(path.join(userCodexHome, 'AGENTS.md'), 'USER CODEX RULES');
    const unknownDir = path.join(root, '.codex-cindy-0123456789ab-not-a-uuid');
    mkdirSync(unknownDir, { recursive: true });
    const adapter = new DesktopCodexAuthAdapter();
    try {
      await adapter.getAuthEnv({ nativeSubscriptionAccount: makeAccount(userCodexHome) });
      expect(readFileSync(path.join(userCodexHome, 'AGENTS.md'), 'utf8')).toBe('USER CODEX RULES');
      expect(existsSync(path.join(userCodexHome, 'AGENTS.md.xdt-managed'))).toBe(false);
      expect(existsSync(path.join(userCodexHome, 'AGENTS.override.md'))).toBe(false);

      await adapter.getAuthEnv({ nativeSubscriptionAccount: makeAccount(unknownDir) });
      expect(existsSync(path.join(unknownDir, 'AGENTS.md'))).toBe(false);
      expect(existsSync(path.join(unknownDir, 'AGENTS.md.xdt-managed'))).toBe(false);
    } finally {
      state.homeDir = '';
      rmSync(root, { recursive: true, force: true });
    }
  });
});
