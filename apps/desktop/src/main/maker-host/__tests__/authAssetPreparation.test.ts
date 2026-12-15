import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PreparationCache } from '../preparation-cache.js';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configureUserDataDir } from '../../userDataPath.js';
import { createSharedGlobalSkillsPreparation } from '../sharedGlobalSkillsPreparationCore.js';

const state = vi.hoisted(() => ({
  owner: { dataOwnerId: 'a', generation: 1, mode: 'cloud' },
  boundary: false,
  bridge: vi.fn(),
  builtIns: vi.fn(),
  links: vi.fn(),
  codexLinks: vi.fn(),
  managedSkills: [] as Array<{ claudeCommandName: string; path?: string }>,
  fingerprint: 'fp-1',
  projectionHome: '',
  appData: '',
  logs: [] as Array<{ level: string; scope: string; warning?: unknown }>,
}));
vi.mock('electron', () => ({ app: { getPath: (name: string) => name === 'appData' ? state.appData : '', getAppPath: () => '', isPackaged: true }, safeStorage: {} }));
vi.mock('@cindy/maker-core', () => ({}));
vi.mock('../../appCapabilities.js', () => ({ getAppCapabilities: () => ({ canUseCindyGateway: false }) }));
vi.mock('../../appSessionState.js', async (original) => ({
  ...await original<typeof import('../../appSessionState.js')>(),
  getActiveAppSession: () => ({ ...state.owner }),
  isAppSessionBoundaryPending: () => state.boundary,
}));
vi.mock('../codex-global-plugins.js', () => ({ prepareCodexGlobalPluginsBridge: state.bridge }));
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
  sharedGlobalSkillLinksFingerprint: async () => state.projectionHome
    ? (await original<typeof import('../shared-global-skills.js')>()).sharedGlobalSkillLinksFingerprint({
      homeDir: state.projectionHome, isCrossAgentSyncEnabled: () => true,
    })
    : state.fingerprint,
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
  state.logs = [];
  state.appData = '';
});

describe('asset preparation boundaries', () => {
  it.each(['listing', 'runtime', 'linked-history'])('replaces relocated formal links with private skills during %s preparation', async (entry) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-codex-legacy-ownership-'));
    const homeSpy = vi.spyOn(os, 'homedir').mockReturnValue(path.join(root, 'user-home'));
    const real = await vi.importActual<typeof import('../codex-global-skills.js')>('../codex-global-skills.js');
    const profile = path.join(root, 'custom-profile');
    const home = path.join(profile, 'codex-home');
    const source = path.join(profile, 'system-skills', '.versions', 'private', 'skills', 'learn');
    const legacy = path.join(root, 'external', 'shared-system-skills');
    const oldSource = path.join(legacy, 'skills', 'learn');
    state.appData = path.join(root, 'app-data');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    for (const dir of [source, oldSource, path.join(home, 'skills'), path.join(state.appData, 'Cindy')]) mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(source, 'SKILL.md'), 'private');
    writeFileSync(path.join(oldSource, 'SKILL.md'), 'formal');
    symlinkSync(legacy, path.join(state.appData, 'Cindy', 'shared-system-skills'), linkType);
    const link = path.join(home, 'skills', real.codexManagedSkillLinkName('cindy:learn'));
    const obsolete = path.join(home, 'skills', 'cindy-obsolete');
    for (const candidate of [link, obsolete]) symlinkSync(realpathSync(oldSource), candidate, linkType);
    state.managedSkills = [{ claudeCommandName: 'cindy:learn', path: path.join(source, 'SKILL.md') }];
    state.codexLinks.mockImplementation((target, options) => real.prepareCodexGlobalSkillsLinks(target, { ...options, homeDir: path.join(root, 'user-home') }));
    state.links.mockResolvedValue({ warnings: [], persistentWarnings: [] });
    const adapter = Object.assign(Object.create(DesktopCodexAuthAdapter.prototype), {
      pendingAssetsPrep: new PreparationCache(0), listingSkillsPrep: new PreparationCache(0),
    }) as DesktopCodexAuthAdapter;
    Object.defineProperty(adapter, 'codexHome', { value: home });
    try {
      if (entry === 'listing') await adapter.ensureGlobalCodexSkillsForListing();
      else if (entry === 'runtime') await adapter.ensureGlobalCodexAssets();
      else await adapter.getAuthEnv({ nativeSubscriptionAccount: {
        id: 'fixture', configDir: path.join(root, 'linked-config'), historyDir: home,
        defaultProfile: false, assertCurrent() {}, readState: async () => ({ authenticated: true }),
      } });
      expect(realpathSync(link)).toBe(realpathSync(source));
      expect(existsSync(obsolete)).toBe(false);
      expect(readFileSync(path.join(oldSource, 'SKILL.md'), 'utf8')).toBe('formal');
    } finally {
      homeSpy.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('invalidates isolated preparation from the private manifest rather than the formal manifest', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-private-skill-fingerprint-'));
    const profile = path.join(root, 'isolated-profile');
    const privateManifest = path.join(profile, 'system-skills', '.cindy-system-skills.json');
    const formalManifest = path.join(root, 'Cindy', 'shared-system-skills', '.cindy-system-skills.json');
    mkdirSync(path.dirname(privateManifest), { recursive: true });
    mkdirSync(path.dirname(formalManifest), { recursive: true });
    writeFileSync(privateManifest, 'private-1');
    writeFileSync(formalManifest, 'formal-1');
    configureUserDataDir(profile, { isolated: true });
    state.links.mockResolvedValue({ warnings: [], persistentWarnings: [] });
    const preparation = createSharedGlobalSkillsPreparation({
      preparationScope: () => ({ key: 'isolated', ownerId: 'a', current: () => true }),
      bundledSystemSkillsRoot: () => 'unused-bundle', userDataDir: () => profile, appDataDir: () => root,
    });
    try {
      await preparation.ensureSharedGlobalSkills();
      expect(state.builtIns).toHaveBeenCalledTimes(1);
      writeFileSync(formalManifest, 'formal-2-longer');
      await preparation.ensureSharedGlobalSkills();
      expect(state.builtIns).toHaveBeenCalledTimes(1);
      writeFileSync(privateManifest, 'private-2-longer');
      await preparation.ensureSharedGlobalSkills();
      expect(state.builtIns).toHaveBeenCalledTimes(2);
    } finally {
      configureUserDataDir(path.join(root, 'inactive'));
      rmSync(root, { recursive: true, force: true });
    }
  });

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
