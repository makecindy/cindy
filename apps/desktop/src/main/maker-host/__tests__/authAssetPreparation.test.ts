import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PreparationCache } from '../preparation-cache.js';
import { existsSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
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
  projectionHome: '',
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
});

describe('asset preparation boundaries', () => {
  // #14841: previous unit cases kept the fingerprint fixed during projection.
  // A fresh home creates the real shared root on the first adapter call.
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

  // #14841, unit: two changing projection passes cannot establish a reusable result.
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

  // Unit regression: startup must not initialize unused Codex runtime assets.
  // Existing coverage exercised launch preparation only, not the startup entry.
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
    // Avoid constructor credential reconciliation; exercise the real preparation entry points.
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

  // Startup perf regression: Codex skills/rules prep and plugins bridge touch disjoint paths
  // and must start concurrently while keeping skill-catalog failures higher priority. Unit tier.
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
    // The preparation moved into sharedGlobalSkillsPreparationCore.ts (shared with the Host); count
    // its runs through the shared-link step it always reaches, on the real adapter entry.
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

  it('caches past a reused built-in Skill bundle version instead of reprojecting every palette load', async () => {
    const conflict = 'kept built-in Skill cindy-skill-creator because bundle version 85 was reused for different bytes';
    // The reused-version conflict is persistent and is not returned in `warnings` (see built-in-skills.ts).
    state.builtIns.mockResolvedValue({ descriptors: [], projectionSafe: false, warnings: [], persistentWarnings: [conflict] });
    state.links.mockResolvedValue({ warnings: [], persistentWarnings: [] });
    const adapter = new DesktopClaudeAuthAdapter();
    await adapter.ensureSharedGlobalSkills();
    await adapter.ensureSharedGlobalSkills();
    expect(state.links).toHaveBeenCalledTimes(1);
    expect(state.logs.filter((entry) => entry.warning === conflict)).toEqual([
      { level: 'warn', scope: 'auth-adapters:asset-prep', warning: conflict },
    ]);
  });

  // Regression (idle CPU): the default sync opt-out and user-owned conflicting paths were
  // returned as warnings, so the 30s completion cache never held and every agent env build
  // re-ran the whole projection and re-logged the same lines. Unit tier, in-process fakes.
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

    // A settings toggle or root listing change must not be hidden by the cache;
    // the unchanged persistent set is not reported again.
    state.fingerprint = 'fp-2';
    await adapter.ensureSharedGlobalSkills();
    expect(state.links).toHaveBeenCalledTimes(2);
    expect(reported()).toHaveLength(2);

    // A retryable failure still defeats the cache and is reported every run.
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

  // Regression (idle CPU / log spam): keeping a newer installed built-in Skill bundle on an older
  // build is stable state; returning it only as a transient warning defeated the 30s completion cache.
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

    // Even when a fingerprint change triggers a rerun, the unchanged persistent warning is not logged again.
    state.fingerprint = 'fp-2';
    await adapter.ensureSharedGlobalSkills();
    expect(state.builtIns).toHaveBeenCalledTimes(2);
    expect(reported()).toHaveLength(1);
  });

  // Unit regression (maker:list-agent-skills Codex global-assets perf): palette listing
  // caches Codex global skill-link projection while roots and managed skills are unchanged,
  // and immediately re-projects when a managed skill or owner generation changes.
  it('caches Codex listing skill projection across unchanged reads and invalidates on managed skill or owner change', async () => {
    state.links.mockResolvedValue({ warnings: [], persistentWarnings: [] });
    state.managedSkills = [{ claudeCommandName: 'cindy:learn', path: '/skills/learn/SKILL.md' }];
    const adapter = Object.assign(Object.create(DesktopCodexAuthAdapter.prototype), {
      listingSkillsPrep: new PreparationCache(60_000),
    }) as DesktopCodexAuthAdapter;
    Object.defineProperty(adapter, 'codexHome', { value: 'unused-codex-listing-home' });

    await adapter.ensureGlobalCodexSkillsForListing();
    expect(await adapter.ensureGlobalCodexSkillsForListing()).toBe(true);
    expect(state.codexLinks).toHaveBeenCalledTimes(1);
    expect(state.bridge).not.toHaveBeenCalled();

    // New managed skill -> immediate cache invalidation.
    state.managedSkills = [
      { claudeCommandName: 'cindy:learn', path: '/skills/learn/SKILL.md' },
      { claudeCommandName: 'cindy-plugin-a:demo', path: '/skills/demo/SKILL.md' },
    ];
    await adapter.ensureGlobalCodexSkillsForListing();
    expect(state.codexLinks).toHaveBeenCalledTimes(2);

    // Owner generation change -> immediate cache invalidation.
    state.owner.generation += 1;
    await adapter.ensureGlobalCodexSkillsForListing();
    expect(state.codexLinks).toHaveBeenCalledTimes(3);
  });

  // Unit regression (PR #9199 Codex listing cleanliness): the palette must read a boolean
  // it can gate its roster cache on, and a warned projection must stay out of the
  // completion cache so the next read re-projects instead of inheriting a partial roster.
  it('returns listing cleanliness and keeps a warned projection out of the cache', async () => {
    state.links.mockResolvedValue({ warnings: [], persistentWarnings: [] });
    state.managedSkills = [{ claudeCommandName: 'cindy:learn', path: '/skills/learn/SKILL.md' }];
    const adapter = Object.assign(Object.create(DesktopCodexAuthAdapter.prototype), {
      listingSkillsPrep: new PreparationCache(60_000),
    }) as DesktopCodexAuthAdapter;
    Object.defineProperty(adapter, 'codexHome', { value: 'unused-codex-listing-home' });

    state.codexLinks.mockResolvedValueOnce({ changed: false, sources: [], warnings: ['cannot link skill z: EACCES'] });
    expect(await adapter.ensureGlobalCodexSkillsForListing()).toBe(false);
    // The warned completion is not cached, so the next read re-projects (default mock is clean
    // here) and that clean result starts caching again.
    expect(await adapter.ensureGlobalCodexSkillsForListing()).toBe(true);
    expect(state.codexLinks).toHaveBeenCalledTimes(2);

    expect(await adapter.ensureGlobalCodexSkillsForListing()).toBe(true);
    // A clean completion caches: still 2 calls, no re-projection while roots are unchanged.
    expect(state.codexLinks).toHaveBeenCalledTimes(2);
  });
});
