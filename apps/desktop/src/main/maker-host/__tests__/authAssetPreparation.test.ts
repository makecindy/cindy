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
  migration: vi.fn(),
  links: vi.fn(),
  fingerprint: 'fp-1',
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
vi.mock('../shared-global-skills.js', async (original) => ({
  ...await original<typeof import('../shared-global-skills.js')>(),
  prepareSharedGlobalSkillLinks: state.links,
  sharedGlobalSkillLinksFingerprint: async () => state.fingerprint,
}));
vi.mock('../built-in-skills.js', async (original) => ({
  ...await original<typeof import('../built-in-skills.js')>(),
  resolveBundledSystemSkillsRoot: () => 'unused-bundle',
  prepareBuiltInSkills: state.builtIns,
  migrateBuiltInGlobalSkillLinks: state.migration,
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
  state.migration.mockReset().mockResolvedValue([]);
  state.links.mockReset();
  state.fingerprint = 'fp-1';
  state.logs = [];
});

describe('asset preparation boundaries', () => {
  // Unit regression: a fresh profile creates ~/.agents/skills while preparing.
  // The old completion key described the missing directory, so the next launch
  // repeated all built-in verification. Existing cases kept the key constant.
  it('reuses preparation after its own global projection changes the input fingerprint', async () => {
    state.links.mockImplementation(async () => {
      state.fingerprint = 'created-shared-root';
      return { warnings: [], persistentWarnings: [] };
    });
    const adapter = new DesktopClaudeAuthAdapter();
    await adapter.ensureSharedGlobalSkills();
    await adapter.ensureSharedGlobalSkills();
    expect(state.builtIns).toHaveBeenCalledTimes(1);
    expect(state.links).toHaveBeenCalledTimes(2);
  });

  it('rechecks migration as well as shared links before accepting a changed key', async () => {
    state.builtIns.mockResolvedValue({ descriptors: [], projectionSafe: true, warnings: [], persistentWarnings: [] });
    const seen: string[] = [];
    state.migration.mockImplementation(async () => { seen.push(state.fingerprint); return []; });
    state.links.mockImplementation(async () => {
      state.fingerprint = 'new-legacy-link';
      return { warnings: [], persistentWarnings: [] };
    });
    const adapter = new DesktopClaudeAuthAdapter();
    await adapter.ensureSharedGlobalSkills();
    await adapter.ensureSharedGlobalSkills();
    expect(seen).toEqual(['fp-1', 'new-legacy-link']);
    expect(state.builtIns).toHaveBeenCalledTimes(1);
  });

  it('does not cache an edit during the last verification pass', async () => {
    let pass = 0;
    const seen: string[] = [];
    state.links.mockImplementation(async () => {
      seen.push(state.fingerprint);
      if (++pass <= 2) state.fingerprint = `external-edit-${pass}`;
      return { warnings: [], persistentWarnings: [] };
    });
    const adapter = new DesktopClaudeAuthAdapter();
    await adapter.ensureSharedGlobalSkills();
    expect(seen).toEqual(['fp-1', 'external-edit-1']);
    await adapter.ensureSharedGlobalSkills();
    expect(seen).toEqual(['fp-1', 'external-edit-1', 'external-edit-2']);
    expect(state.builtIns).toHaveBeenCalledTimes(2);
  });

  it('rechecks an external input change after caching its own verified projection key', async () => {
    const seen: string[] = [];
    state.links.mockImplementation(async () => {
      seen.push(state.fingerprint);
      if (state.fingerprint === 'fp-1') state.fingerprint = 'created-shared-root';
      return { warnings: [], persistentWarnings: [] };
    });
    const adapter = new DesktopClaudeAuthAdapter();
    await adapter.ensureSharedGlobalSkills();
    await adapter.ensureSharedGlobalSkills();
    expect(state.builtIns).toHaveBeenCalledOnce();
    state.fingerprint = 'external-edit';
    await adapter.ensureSharedGlobalSkills();
    expect(seen).toEqual(['fp-1', 'created-shared-root', 'external-edit']);
    expect(state.builtIns).toHaveBeenCalledTimes(2);
  });

  it.each(['owner-change', 'transient-warning'])('does not cache a stable final key after %s', async (failure) => {
    let pass = 0;
    state.links.mockImplementation(async () => {
      if (++pass === 1) {
        state.fingerprint = 'created-shared-root';
        if (failure === 'owner-change') state.owner.generation++;
        return { warnings: failure === 'transient-warning' ? ['EACCES'] : [], persistentWarnings: [] };
      }
      return { warnings: [], persistentWarnings: [] };
    });
    const adapter = new DesktopClaudeAuthAdapter();
    await adapter.ensureSharedGlobalSkills();
    await adapter.ensureSharedGlobalSkills();
    expect(state.builtIns).toHaveBeenCalledTimes(2);
  });

  it('joins a request for the changed key only after the pending preparation verifies it', async () => {
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    state.links.mockImplementationOnce(async () => {
      state.fingerprint = 'created-shared-root';
      entered();
      await gate;
      return { warnings: [], persistentWarnings: [] };
    }).mockResolvedValue({ warnings: [], persistentWarnings: [] });
    const adapter = new DesktopClaudeAuthAdapter();
    const first = adapter.ensureSharedGlobalSkills();
    await waiting;
    const second = adapter.ensureSharedGlobalSkills();
    release();
    await Promise.all([first, second]);
    expect(state.builtIns).toHaveBeenCalledTimes(1);
    expect(state.links).toHaveBeenCalledTimes(2);
  });

  it.each([0, 30_000])('keeps the original non-sliding TTL of %i for a verified key', async (ttl) => {
    let now = 0;
    const cache = new PreparationCache(ttl, () => now);
    const prepare = vi.fn(async () => ({ verifiedKey: 'after' }));
    await cache.ensure('before', prepare);
    now = 29_999;
    await cache.ensure('after', prepare);
    expect(prepare).toHaveBeenCalledTimes(ttl ? 1 : 2);
    now = 30_000;
    await cache.ensure('after', prepare);
    expect(prepare).toHaveBeenCalledTimes(ttl ? 2 : 3);
  });

  it('reuses the verified pending key without suppressing a different queued input', async () => {
    const cache = new PreparationCache(30_000);
    let release!: (value: { verifiedKey: string }) => void;
    const gate = new Promise<{ verifiedKey: string }>(resolve => { release = resolve; });
    const different = vi.fn(async () => true);
    const alreadyCovered = vi.fn(async () => true);
    const first = cache.ensure('before', () => gate);
    const covered = cache.ensure('after', alreadyCovered);
    const changed = cache.ensure('external-edit', different);
    release({ verifiedKey: 'after' });
    await Promise.all([first, covered, changed]);
    expect(alreadyCovered).not.toHaveBeenCalled();
    expect(different).toHaveBeenCalledOnce();
    await cache.ensure('external-edit', different);
    expect(different).toHaveBeenCalledOnce();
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
});
