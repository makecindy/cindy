import crypto from 'node:crypto';
import { runMarketOperation } from '../stage5MarketCatalogCore.js';
import { discoveredPackageReads } from '../sources/discover.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { trackPluginEngineSession } from '../../cindy-brain/pluginHarnesses.js';
import { createGhostBackgroundRefresh } from '../../cindy-brain/ghostBackgroundRefresh.js';
import { emptyPluginInstanceRegistry } from '../../cindy-brain/pluginInstanceRegistry.js';
import type { InstalledGhost } from '../../../shared/ghost.js';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import { GHOST_MANIFEST_SUMMARY_MAX_CHARS } from '@cindy/plugin-protocol';

const runtime = vi.hoisted(() => ({
  userDataRoot: '',
  ghosts: [] as Array<{
    manifest: Record<string, unknown>;
    dir: string;
    enabled: boolean;
    approval?:
      | { state: 'approved'; revision: string }
      | { state: 'legacy-unapproved' }
      | { state: 'invalid' };
  }>,
  listSequence: null as null | (() => Array<{
    manifest: Record<string, unknown>;
    dir: string;
    enabled: boolean;
    approval?:
      | { state: 'approved'; revision: string }
      | { state: 'legacy-unapproved' }
      | { state: 'invalid' };
  }>),
  install: vi.fn(),
  failAfterCommit: false,
  scans: 0,
  mutations: 0,
  inspect: vi.fn(),
  uninstall: vi.fn(),
  builtinRemoved: new Set<string>(),
  accountGhostAvailable: true,
  pendingCalls: false,
  runningErrand: false,
  cindyWork: false,
  generatedInstallDirs: [] as string[],
  boundaryPending: false,
  pluginApiBaseUrl: 'https://plugin.test.invalid' as string | null,
  session: {
    mode: 'cloud' as 'signed-out' | 'local' | 'cloud',
    dataOwnerId: 'user-1' as string | null,
    generation: 1,
  },
}));

const pickerDialog = vi.hoisted(() => ({
  showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] as string[] })),
}));
vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => os.tmpdir()),
    getVersion: vi.fn(() => '1.0.0'),
  },
  dialog: pickerDialog,
}));
vi.mock('../../authManager.js', () => ({
  getAuthState: () => ({ user: { orgSlug: 'acme' } }),
  getCurrentUserId: vi.fn(() =>
    runtime.session.mode === 'cloud' ? runtime.session.dataOwnerId : null,
  ),
}));
vi.mock('../../appSessionState.js', () => ({
  getActiveAppSession: vi.fn(() => ({ ...runtime.session })),
  peekCommittedAppSession: () => ({ ...runtime.session }),
  isAppSessionBoundaryPending: vi.fn(() => runtime.boundaryPending),
  ownerScopedUserDataPath: vi.fn((...parts: string[]) =>
    path.join(runtime.userDataRoot, 'owners', runtime.session.dataOwnerId ?? 'local', ...parts),
  ),
}));
vi.mock('../../clientEndpointsService.js', () => ({
  getClientEndpoint: vi.fn(() => runtime.pluginApiBaseUrl),
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../cindy-brain/index.js', () => ({
  readInitializedGhostUninstallRoster: vi.fn(() => runtime.ghosts),
  refreshPluginUsageBindings: vi.fn(async () => undefined),
  confirmLegacyLibraryReattach: async () => false,
  getGhostManager: () => ({
    createBackgroundRefresh() {
      const state = () => ({ owner: JSON.stringify(runtime.session), mutation: runtime, identity: JSON.stringify(runtime.ghosts) });
      return createGhostBackgroundRefresh({ state, scan: async () => {
        runtime.scans++;
        return { ghosts: this.list() as unknown as InstalledGhost[], registry: emptyPluginInstanceRegistry(), state: state() };
      } });
    },
    async listAsync() { return this.list(); },
    list: () =>
      (runtime.listSequence ? runtime.listSequence() : runtime.ghosts).map((ghost) => ({
        ...ghost,
        approval: ghost.approval ?? {
          state: 'approved',
          revision: '00000000-0000-4000-8000-000000000001',
        },
      })),
    inspect: runtime.inspect,
    approvedInstallEvidence: () => null,
    installationRevision: () => runtime.mutations,
  }),
  isGhostAvailableForActiveSession: vi.fn(() => runtime.accountGhostAvailable),
  installOrUpdateMarketGhostPackage: async (
    filePath: string,
    options: {
      afterCommitInLock?: (
        installed: { manifest: Record<string, unknown>; dir: string },
        evidence: {
          rawManifestSha256: string;
          legacyManifestDigest: string;
          canonicalManifest: Record<string, unknown>;
        },
      ) => void | Promise<void>;
    },
  ) => {
    const installed = await runtime.install(filePath, options);
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(path.join(installed.dir, 'ghost.json'));
    } catch {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-installed-'));
      runtime.generatedInstallDirs.push(dir);
      bytes = Buffer.from(JSON.stringify(installed.manifest));
      fs.writeFileSync(path.join(dir, 'ghost.json'), bytes);
      installed.dir = dir;
      const runtimeGhost = runtime.ghosts.find(
        (ghost) => ghost.manifest.id === installed.manifest.id,
      );
      if (runtimeGhost) runtimeGhost.dir = dir;
    }
    await options.afterCommitInLock?.({
      ...installed,
      approval: (installed as { approval?: unknown }).approval ?? { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
    } as typeof installed, {
      rawManifestSha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      legacyManifestDigest: ghostManifestDigest(
        ghostManifestToLegacyV2DigestFormat(
          installed.manifest,
          JSON.parse(bytes.toString('utf8')) as unknown,
        ),
      ),
      canonicalManifest: installed.manifest,
    });
    runtime.mutations++;
    if (runtime.failAfterCommit) throw new Error('post-commit step failed');
    return installed;
  },
  hasAdditionalGhostActivity: vi.fn(() => false),
  hasPendingGhostCalls: vi.fn(() => runtime.pendingCalls),
  hasRunningGhostErrand: vi.fn(() => runtime.runningErrand),
  hasRunningGhostCindyWork: vi.fn(() => runtime.cindyWork),
  rejectReservedGhostIdForCustomMarket: vi.fn(),
  isBuiltinGhostRemovedByUser: (id: string) => runtime.builtinRemoved.has(id),
  uninstallGhostAndCleanup: (id: string, options: unknown, withLedger?: (remove: (commit: () => void) => Promise<void>) => Promise<void>) =>
    withLedger ? withLedger(async commit => { await runtime.uninstall(id, options); commit(); }) : runtime.uninstall(id, options),
}));
vi.mock('../download.js', () => ({
  downloadVerifiedPlugin: vi.fn(async () => undefined),
}));

import { downloadVerifiedPlugin } from '../download.js';
import type { VisiblePluginDetail, VisiblePluginSummary } from '@cindy/plugin-protocol';

import {
  GHOST_ICON_MAX_BYTES,
  ghostInstallApprovalToken,
  ghostManifestToLegacyV2DigestFormat,
  type GhostManifest,
} from '../../../shared/ghost';
import {
  customMarketPluginId,
  customMarketReleaseId,
  marketSourceKey,
  pluginMarketCustomIconProjectionToken,
  pluginMarketCustomIconSourceToken,
} from '../../../shared/pluginMarket';
import {
  PluginMarketLedger,
  ghostManifestDigest,
  type PluginMarketInstallationRecord,
} from '../ledger';
import { PluginMarketService, type PluginMarketInstallContext } from '../service.desktop.js';

const TEST_INSTALL_CONTEXT: PluginMarketInstallContext = {
  consent: { prompt: async () => true, initiator: 'user' },
};
import { MarketSourceManager } from '../sources';
import { MarketSourceStore } from '../sources/store';
import { confirmedTaskCapability, type GhostInstallConsentDecision } from '../../cindy-brain/ghostInstallConsent';
import { createMarketSourceIdOf, SOURCE_ID_KEY_DIR } from '../sources/sourceId';
import { RemotePluginManagement } from '../../cindy-brain/remotePluginManagement';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity';
import type { PluginMarketApi } from '../api';

const roots: string[] = [];
beforeEach(() => {
  runtime.userDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-plugin-userdata-'));
  roots.push(runtime.userDataRoot);
});
const PLUGIN_ID = `c${'a'.repeat(24)}`;
const APPROVED_INSTALL_TOKEN = 'approved:00000000-0000-4000-8000-000000000001';

afterEach(() => {
  runtime.ghosts = [];
  runtime.failAfterCommit = false;
  runtime.scans = 0;
  runtime.mutations = 0;
  runtime.listSequence = null;
  runtime.install.mockReset();
  runtime.inspect.mockReset();
  runtime.uninstall.mockReset();
  runtime.builtinRemoved.clear();
  runtime.accountGhostAvailable = true;
  runtime.pendingCalls = false;
  runtime.runningErrand = false;
  runtime.cindyWork = false;
  for (const dir of runtime.generatedInstallDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  runtime.boundaryPending = false;
  runtime.pluginApiBaseUrl = 'https://plugin.test.invalid';
  runtime.session = { mode: 'cloud', dataOwnerId: 'user-1', generation: 1 };
  vi.mocked(downloadVerifiedPlugin).mockReset();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function ghostManifest(id: string, version = '1.0.0', overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 3 as const,
    minCindyVersion: '0.1.61',
    id,
    name: `Plugin ${id}`,
    description: 'Custom market plugin',
    author: 'Community',
    version,
    kind: 'chip' as const,
    entry: 'main.js',
    notify: true as const,
    ...overrides,
  };
}

function installedGhost(root: string, id: string, version = '1.0.0') {
  const dir = path.join(root, 'installed', id);
  fs.mkdirSync(dir, { recursive: true });
  const manifest = ghostManifest(id, version);
  fs.writeFileSync(path.join(dir, 'ghost.json'), JSON.stringify(manifest));
  return { manifest, dir, enabled: true };
}

function serverSummary(overrides: Partial<VisiblePluginSummary> = {}): VisiblePluginSummary {
  return {
    id: PLUGIN_ID,
    ghostId: 'server-plugin',
    name: 'Server Plugin',
    description: 'Server description',
    author: 'Cindy',
    scope: 'public',
    organizationId: null,
    defaultInstall: false,
    currentRelease: {
      id: 'release-1',
      version: '1.0.0',
      sha256: 'a'.repeat(64),
      sizeBytes: 42,
      publishedAt: '2026-07-23T00:00:00.000Z',
      icon: null,
    },
    ...overrides,
  };
}

function writeLocalMarket(
  root: string,
  marketName: string,
  plugins: Array<{
    rel: string;
    id: string;
    version?: string;
    minCindyVersion?: string;
    whenToUse?: string;
    icon?: string;
    iconBytes?: string | Buffer;
  }>,
): string {
  const dir = path.join(root, marketName);
  for (const plugin of plugins) {
    const pluginDir = path.join(dir, ...plugin.rel.split('/'));
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, 'ghost.json'),
      JSON.stringify({
        ...ghostManifest(
          plugin.id,
          plugin.version ?? '1.0.0',
          plugin.icon ? { icon: plugin.icon } : {},
        ),
        ...(plugin.minCindyVersion ? { minCindyVersion: plugin.minCindyVersion } : {}),
        ...(plugin.whenToUse ? { whenToUse: plugin.whenToUse } : {}),
      }),
    );
    fs.writeFileSync(path.join(pluginDir, 'main.js'), '// entry');
    if (plugin.icon) {
      const iconPath = path.join(pluginDir, ...plugin.icon.split('/'));
      fs.mkdirSync(path.dirname(iconPath), { recursive: true });
      fs.writeFileSync(iconPath, plugin.iconBytes ?? 'icon-bytes');
    }
  }
  fs.mkdirSync(path.join(dir, '.agents', 'plugins'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.agents', 'plugins', 'marketplace.json'),
    JSON.stringify({
      name: marketName,
      plugins: plugins.map((plugin) => ({ name: plugin.id, source: plugin.rel })),
    }),
  );
  return dir;
}

function harness(items: VisiblePluginSummary[], marketDirs: Array<{ name: string; dir: string }>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-plugin-custom-'));
  roots.push(root);
  const ledger = new PluginMarketLedger(path.join(root, 'ledger.json'));
  const sourceStore = new MarketSourceStore(path.join(root, 'sources.v1.json'));
  for (const market of marketDirs) {
    sourceStore.add({
      name: market.name,
      addedAt: '2026-07-30T00:00:00.000Z',
      lastSyncedAt: '2026-07-30T01:00:00.000Z',
      lastRevision: null,
      source: { type: 'local', path: market.dir },
    });
  }
  const api = {
    read: vi.fn(async () => ({ plugins: items, removals: [] })),
    listAll: vi.fn(async () => api.read()),
    catalog: vi.fn(async (options: NonNullable<Parameters<PluginMarketApi['catalog']>[0]> = {}): Promise<Awaited<ReturnType<PluginMarketApi['catalog']>>> => {
      const value = await api.read();
      const matches = value.plugins.filter(item => !options.query || [item.name, item.description, item.author, item.ghostId]
        .some(text => text?.toLocaleLowerCase().includes(options.query!.toLocaleLowerCase())));
      const counts = { all: matches.length, public: 0, organization: 0, personal: 0 };
      for (const item of matches) counts[item.scope]++;
      const selected = matches.filter(item => !options.scope || options.scope === 'all' || options.scope === item.scope);
      const offset = Number(options.cursor ?? 0), limit = options.limit ?? 12;
      return { schemaVersion: 2, plugins: selected.slice(offset, offset + limit), currentOrganization: null,
        counts: options.counts === false ? null : counts, nextCursor: offset + limit < selected.length ? String(offset + limit) : null };
    }),
    defaults: vi.fn(async () => {
      const value = await api.read();
      return { schemaVersion: 2, plugins: value.plugins.filter(item => item.defaultInstall), nextCursor: null, currentOrganization: null };
    }),
    resolve: vi.fn(async (targets: Parameters<PluginMarketApi['resolve']>[0]) => {
      const value = await api.read();
      return { schemaVersion: 2, currentOrganization: null, removals: [], results: targets.map(target => {
        const found = value.plugins.filter(item => target.pluginId ? item.id === target.pluginId
          : item.ghostId === target.ghostId && (item.namespace ?? null) === target.namespace);
        return found.length === 1 ? { key: target.key, status: 'available', plugin: found[0]!, matchesQuery: true }
          : { key: target.key, status: 'unavailable' };
      }) };
    }),
    detail: vi.fn(async (pluginId: string) => {
      const item = items.find((candidate) => candidate.id === pluginId);
      if (!item) throw new Error('not found');
      return {
        ...item,
        currentRelease: {
          ...item.currentRelease,
          manifest: ghostManifest(item.ghostId, item.currentRelease.version),
        },
      } satisfies VisiblePluginDetail;
    }),
    download: vi.fn(),
  };
  vi.mocked(downloadVerifiedPlugin).mockImplementation(async (url, _expected, targetPath) => {
    const item = items.find((candidate) => String(url).includes(`/${candidate.id}.`)) ?? items[0];
    if (!item) throw new Error('missing server Plugin fixture');
    const zip = new JSZip();
    zip.file('ghost.json', JSON.stringify(ghostManifest(item.ghostId, item.currentRelease.version)));
    zip.file('main.js', '// server package fixture');
    await fs.promises.writeFile(targetPath, await zip.generateAsync({ type: 'nodebuffer' }), {
      flag: 'wx',
      mode: 0o600,
    });
  });
  runtime.inspect.mockImplementation(async (filePath: string) => {
    const zip = await JSZip.loadAsync(await fs.promises.readFile(filePath));
    const manifestEntry = zip.file('ghost.json');
    if (!manifestEntry) throw new Error('missing ghost.json in test package');
    const inspectedManifest = JSON.parse(await manifestEntry.async('text')) as GhostManifest;
    return {
      manifest: inspectedManifest,
      canonicalManifest: inspectedManifest,
      unsupportedLegacySlots: [],
      trust: {
        level: 'unverified',
        publisherSigned: false,
        publisherVerified: false,
        reviewed: false,
      },
      packageSha256: 'a'.repeat(64),
    };
  });
  return {
    api,
    ledger,
    ledgerDir: root,
    sourceStore,
    service: new PluginMarketService(api as unknown as PluginMarketApi, ledger, sourceStore),
  };
}

describe('PluginMarketService 自定义市场聚合', () => {
  function gitSource(h: ReturnType<typeof harness>, name: string, addedAt = '2026-07-30T00:00:00.000Z') {
    h.sourceStore.add({ name, addedAt, lastSyncedAt: null, lastRevision: null,
      source: { type: 'git', url: `https://example.invalid/${name}.git`, sparsePaths: [] } });
  }

  it('refreshes due Git sources once across overlapping background syncs, then reconciles new contents', async () => {
    const h = harness([], []);
    gitSource(h, 'team');
    h.sourceStore.add({ name: 'local', addedAt: '2026-07-30T00:00:00.000Z',
      lastSyncedAt: null, lastRevision: null, source: { type: 'local', path: '/unused-fixture' } });
    const snapshot = vi.spyOn(h.service, 'snapshot').mockResolvedValue({ items: [], unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [] });
    const refresh = vi.spyOn(MarketSourceManager.prototype, 'refreshSource').mockImplementation(async name => {
      h.sourceStore.update(name, { lastSyncedAt: new Date().toISOString(), lastRevision: 'new-revision' });
      return {} as never;
    });
    try {
      await Promise.all([h.service.refreshCustomGitSourcesForBackground(), h.service.refreshCustomGitSourcesForBackground()]);
      expect(refresh).toHaveBeenCalledExactlyOnceWith('team');
      expect(snapshot).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ customSourcesOnly: true }));
      expect(snapshot.mock.invocationCallOrder[0]).toBeGreaterThan(refresh.mock.invocationCallOrder[0]!);
      expect(h.sourceStore.get('team')?.lastRevision).toBe('new-revision');
      await h.service.refreshCustomGitSourcesForBackground();
      expect(refresh).toHaveBeenCalledOnce();
    } finally { refresh.mockRestore(); snapshot.mockRestore(); }
  });

  it('backs off a failed source while refreshing healthy sources and keeps manual retries available', async () => {
    const h = harness([], []);
    gitSource(h, 'broken'); gitSource(h, 'healthy');
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const snapshot = vi.spyOn(h.service, 'snapshot').mockResolvedValue({ items: [], unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [] });
    const refresh = vi.spyOn(MarketSourceManager.prototype, 'refreshSource').mockImplementation(async name => {
      if (name === 'broken') throw new Error('fixture network failure');
      h.sourceStore.update(name, { lastSyncedAt: new Date(now).toISOString() });
      return {} as never;
    });
    try {
      await h.service.refreshCustomGitSourcesForBackground();
      expect(refresh.mock.calls.map(call => call[0])).toEqual(['broken', 'healthy']);
      expect(h.sourceStore.get('broken')?.lastSyncedAt).toBeNull();
      expect(snapshot).toHaveBeenCalledOnce();
      await h.service.refreshCustomGitSourcesForBackground();
      expect(refresh).toHaveBeenCalledTimes(2);
      await expect(h.service.refreshSource('broken')).rejects.toThrow('fixture network failure');
      expect(refresh).toHaveBeenCalledTimes(3);
      now += 30 * 60 * 1000;
      await h.service.refreshCustomGitSourcesForBackground();
      expect(refresh.mock.calls.filter(call => call[0] === 'broken')).toHaveLength(3);
      now += 30 * 60 * 1000;
      await h.service.refreshCustomGitSourcesForBackground();
      expect(refresh.mock.calls.filter(call => call[0] === 'broken')).toHaveLength(3);
      gitSource(h, 'broken', new Date(now).toISOString());
      await h.service.refreshCustomGitSourcesForBackground();
      expect(refresh.mock.calls.filter(call => call[0] === 'broken')).toHaveLength(4);
    } finally { refresh.mockRestore(); snapshot.mockRestore(); clock.mockRestore(); }
  });

  it('resumes the normal interval after a successful manual retry clears a long backoff', async () => {
    const h = harness([], []);
    gitSource(h, 'team');
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const snapshot = vi.spyOn(h.service, 'snapshot').mockResolvedValue({ items: [], unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [] });
    const refresh = vi.spyOn(MarketSourceManager.prototype, 'refreshSource').mockRejectedValue(new Error('offline'));
    try {
      await h.service.refreshCustomGitSourcesForBackground();
      now += 30 * 60 * 1000;
      await h.service.refreshCustomGitSourcesForBackground();
      refresh.mockImplementation(async () => {
        h.sourceStore.update('team', { lastSyncedAt: new Date(now).toISOString() });
        return {} as never;
      });
      await h.service.refreshSource('team');
      await h.service.refreshCustomGitSourcesForBackground();
      expect(refresh).toHaveBeenCalledTimes(3);
      now += 30 * 60 * 1000;
      await h.service.refreshCustomGitSourcesForBackground();
      expect(refresh).toHaveBeenCalledTimes(4);
    } finally { refresh.mockRestore(); snapshot.mockRestore(); clock.mockRestore(); }
  });

  it('prunes retry entries across source replacement, owner generations and removal', async () => {
    const h = harness([], []);
    gitSource(h, 'team');
    const retries = (h.service as unknown as { customGitRefreshRetries: Map<string, unknown> }).customGitRefreshRetries;
    const refresh = vi.spyOn(MarketSourceManager.prototype, 'refreshSource').mockRejectedValue(new Error('offline'));
    const remove = vi.spyOn(MarketSourceManager.prototype, 'removeSource').mockImplementation(async name => {
      h.sourceStore.remove(name); return { ok: true };
    });
    try {
      for (let generation = 1; generation <= 8; generation += 1) {
        runtime.session = { ...runtime.session, generation };
        gitSource(h, 'team', `2026-09-15T12:00:0${generation}.000Z`);
        await h.service.refreshCustomGitSourcesForBackground();
        expect(retries.size).toBe(1);
      }
      expect(refresh).toHaveBeenCalledTimes(8);
      await h.service.removeSource('team');
      expect(retries.size).toBe(0);
      await h.service.refreshCustomGitSourcesForBackground();
      expect(refresh).toHaveBeenCalledTimes(8);
    } finally { refresh.mockRestore(); remove.mockRestore(); }
  });

  it('does not reconcile or start another source after the owner changes during refresh', async () => {
    const h = harness([], []);
    gitSource(h, 'first'); gitSource(h, 'second');
    const snapshot = vi.spyOn(h.service, 'snapshot');
    const refresh = vi.spyOn(MarketSourceManager.prototype, 'refreshSource').mockImplementation(async () => {
      runtime.session = { mode: 'cloud', dataOwnerId: 'user-2', generation: 2 };
      return {} as never;
    });
    try {
      await expect(h.service.refreshCustomGitSourcesForBackground()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(refresh).toHaveBeenCalledExactlyOnceWith('first');
      expect(snapshot).not.toHaveBeenCalled();
    } finally { refresh.mockRestore(); snapshot.mockRestore(); }
  });

  it('does not refresh a removed/replaced source captured before waiting for the mutation lock', async () => {
    const h = harness([], []);
    gitSource(h, 'team');
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const refresh = vi.spyOn(MarketSourceManager.prototype, 'refreshSource').mockImplementation(async () => {
      await blocked;
      return {} as never;
    });
    try {
      const manual = h.service.refreshSource('team');
      await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
      const background = h.service.refreshCustomGitSourcesForBackground();
      h.sourceStore.remove('team');
      gitSource(h, 'team', '2026-09-15T12:00:00.000Z');
      release();
      await manual;
      expect(await background).toBeNull();
      expect(refresh).toHaveBeenCalledOnce();
    } finally { release(); refresh.mockRestore(); }
  });

  it('upgrades refreshed custom contents without requesting the official catalog again', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-refresh-requests-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha', version: '1.0.0' }]);
    const h = harness([serverSummary()], [{ name: 'team-lib', dir }]);
    gitSource(h, 'team');
    const installedDir = path.join(root, 'installed-alpha');
    fs.mkdirSync(installedDir, { recursive: true });
    fs.writeFileSync(path.join(installedDir, 'ghost.json'), JSON.stringify(ghostManifest('alpha', '1.0.0')));
    runtime.ghosts = [{ manifest: ghostManifest('alpha', '1.0.0'), dir: installedDir, enabled: true }];
    h.ledger.upsertInstallation({
      pluginId: customMarketPluginId('team-lib', 'alpha'), ghostId: 'alpha',
      releaseId: customMarketReleaseId('team-lib', 'alpha', '1.0.0'), version: '1.0.0',
      sha256: 'custom-unverified', scope: 'public', organizationId: null, source: 'local-market',
      installed: true, updatedAt: '2026-07-30T02:00:00.000Z',
      sourceKey: marketSourceKey({ type: 'local', path: dir }),
      manifestDigest: ghostManifestDigest(ghostManifest('alpha', '1.0.0')),
    });
    const refresh = vi.spyOn(MarketSourceManager.prototype, 'refreshSource').mockImplementation(async name => {
      writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha', version: '2.0.0' }]);
      h.sourceStore.update(name, { lastSyncedAt: new Date().toISOString() });
      return {} as never;
    });
    runtime.install.mockImplementation(async () => {
      const upgraded = installedGhost(root, 'alpha', '2.0.0');
      runtime.ghosts = [upgraded];
      return upgraded;
    });
    try {
      await h.service.snapshot();
      const official = () => h.api.defaults.mock.calls.length + h.api.resolve.mock.calls.length
        + h.api.catalog.mock.calls.length + h.api.listAll.mock.calls.length;
      const officialAfterFullPass = official();
      expect(officialAfterFullPass).toBeGreaterThan(0);
      runtime.install.mockClear();
      await h.service.refreshCustomGitSourcesForBackground();
      expect(refresh).toHaveBeenCalledExactlyOnceWith('team');
      expect(runtime.install).toHaveBeenCalledOnce();
      expect(h.ledger.installationForGhost('alpha')?.version).toBe('2.0.0');
      expect(official()).toBe(officialAfterFullPass);
    } finally { refresh.mockRestore(); }
  });

  it('never starts Git refresh from ordinary or discovery-only snapshots', async () => {
    const h = harness([], []);
    const refresh = vi.spyOn(MarketSourceManager.prototype, 'refreshSource');
    try {
      await h.service.snapshot();
      await h.service.snapshot({ discoveryOnly: true });
      expect(refresh).not.toHaveBeenCalled();
    } finally { refresh.mockRestore(); }
  });

  it.each(
    (['PLUGIN_NAMESPACE_CLIENT_REQUIRED', 'PLUGIN_NAMESPACE_CONFIG_REQUIRED'] as const)
      .flatMap(code => (['all', 'custom'] as const).map(scope => ({ code, scope }))),
  )('keeps local plugins for $code in the $scope source', async ({ code, scope }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-namespace-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    h.api.catalog.mockRejectedValue(Object.assign(new Error('namespace unavailable'), { code }));
    const page = await h.service.query({ scope });
    expect(page.items).toMatchObject([{ ghostId: 'alpha', sourceType: 'local-market' }]);
    expect(page.organizationAccessError).toBe(code);
    expect(page.unavailableReason).toBeNull();
  });

  it('reads only the selected source when search-wide counts are already known', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-source-filter-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([serverSummary()], [{ name: 'team-lib', dir }]);
    const discovery = vi.spyOn(MarketSourceManager.prototype, 'forEachDiscoveredSource');
    const server = await h.service.query({ scope: 'public', counts: false });
    expect(server.items).toHaveLength(1);
    expect(discovery).not.toHaveBeenCalled();
    const custom = await h.service.query({ scope: 'custom', counts: false });
    expect(custom.items).toMatchObject([{ ghostId: 'alpha', sourceType: 'local-market' }]);
    expect(h.api.catalog).toHaveBeenCalledTimes(1);
  });

  it.each(['organization', 'personal', 'unavailable'] as const)('renews visible public cards and skips a %s target', async (scope) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-recommendation-renewal-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const official = serverSummary({ publisherKind: 'official' });
    const icon = { url: 'https://plugin.test.invalid/renewed.png', mimeType: 'image/png' as const,
      sha256: 'a'.repeat(64), sizeBytes: 42, expiresAt: '2026-11-27T00:00:00.000Z' };
    const community = serverSummary({ id: `c${'d'.repeat(24)}`, ghostId: 'community', publisherKind: 'personal',
      currentRelease: { ...official.currentRelease, icon } });
    const excludedId = `c${'e'.repeat(24)}`;
    const excluded = scope === 'unavailable' ? [] : [serverSummary({ id: excludedId, scope, publisherKind: null,
      organizationId: scope === 'organization' ? 'org-1' : null })];
    const h = harness([official, community, ...excluded], [{ name: 'team-lib', dir }]);
    const discovery = vi.spyOn(MarketSourceManager.prototype, 'forEachDiscoveredSource');

    const renewed = await h.service.recommendations([official.id, community.id, excludedId], 'public');
    expect(renewed.map(item => item.pluginId)).toEqual([official.id, community.id]);
    expect(renewed[1]).toMatchObject({ sourceType: 'server', publisherKind: 'personal', icon });
    expect(h.api.resolve).toHaveBeenCalledExactlyOnceWith([
      { key: '0', pluginId: official.id }, { key: '1', pluginId: community.id }, { key: '2', pluginId: excludedId },
    ]);
    expect(h.api.catalog).not.toHaveBeenCalled();
    expect(discovery).not.toHaveBeenCalled();
  });

  it('looks up a local market plugin when the server target read fails', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-offline-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    Object.assign(h.api, { resolve: vi.fn().mockRejectedValue(new Error('server offline')) });
    const result = await h.service.lookup(['alpha']);
    expect(result.items).toMatchObject([{ ghostId: 'alpha', sourceType: 'local-market', sourceMarketName: 'team-lib' }]);
    expect(result.unavailableReason).toBe('server offline');
  });

  it('skips complete counts without losing the requested page or its continuation', async () => {
    const items = Array.from({ length: 21 }, (_, index) => ({ ...serverSummary(),
      id: `c${String(index).padStart(24, '0')}`, ghostId: `server-${index}` }));
    const h = harness(items, []);
    const first = await h.service.query({ limit: 10, counts: false });
    expect(first.items).toHaveLength(10);
    expect(first.counts).toBeNull();
    expect(first.nextCursor).not.toBeNull();
    expect(h.api.catalog).toHaveBeenLastCalledWith(expect.objectContaining({ counts: false }));
    const second = await h.service.query({ limit: 10, cursor: first.nextCursor, counts: false });
    expect(second.items).toHaveLength(10);
    expect(second.counts).toBeNull();
    expect(new Set([...first.items, ...second.items].map(item => item.pluginId)).size).toBe(20);
  });
  it('discovers local sources for counts and the local page, without rescanning them on intermediate server pages', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-paging-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const items = Array.from({ length: 30 }, (_, index) => ({ ...serverSummary(),
      id: `c${String(index).padStart(24, '0')}`, ghostId: `server-${index}` }));
    const h = harness(items, [{ name: 'team-lib', dir }]);
    const discovery = vi.spyOn(MarketSourceManager.prototype, 'forEachDiscoveredSource');
    const first = await h.service.query({ limit: 12 });
    expect(first.counts?.all).toBe(31);
    expect(discovery).toHaveBeenCalledTimes(1);
    const second = await h.service.query({ limit: 12, cursor: first.nextCursor });
    expect(second.items).toHaveLength(12);
    expect(discovery).toHaveBeenCalledTimes(1);
    const third = await h.service.query({ limit: 12, cursor: second.nextCursor });
    expect(third.items).toHaveLength(7);
    expect(third.items.at(-1)?.sourceType).toBe('local-market');
    expect(discovery).toHaveBeenCalledTimes(2);
    expect(h.api.listAll).not.toHaveBeenCalled();
  });
  it('appends custom market items after server items with source identity', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([serverSummary()], [{ name: 'team-lib', dir }]);

    const snapshot = await h.service.query();
    expect(snapshot.unavailableReason).toBeNull();
    expect(snapshot.customSourceNames).toEqual(['team-lib']);
    expect(snapshot.items).toHaveLength(2);
    const [server, custom] = snapshot.items;
    expect(server?.sourceType).toBe('server');
    expect(server?.sourceMarketName).toBeNull();
    expect(server?.sizeBytes).toBe(serverSummary().currentRelease.sizeBytes);
    expect(custom).not.toHaveProperty('sizeBytes');
    expect(custom).toMatchObject({
      pluginId: customMarketPluginId('team-lib', 'alpha'),
      ghostId: 'alpha',
      releaseId: customMarketReleaseId('team-lib', 'alpha', '1.0.0'),
      installState: 'not-installed',
      sourceType: 'local-market',
      sourceMarketName: 'team-lib',
    });
  });

  it('keeps official items visible and reports only the unavailable custom source', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-missing-'));
    roots.push(root);
    const h = harness(
      [serverSummary()],
      [{ name: 'offline-market', dir: path.join(root, 'does-not-exist') }],
    );

    const snapshot = await h.service.query();

    expect(snapshot.items).toHaveLength(1);
    expect(snapshot.items[0]?.sourceType).toBe('server');
    expect(snapshot.unavailableReason).toBeNull();
    expect(snapshot.unavailableCustomSourceNames).toEqual(['offline-market']);
  });

  it('preserves completed custom sources when a later source exceeds the snapshot timeout', async () => {
    vi.useFakeTimers();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-timeout-'));
    roots.push(root);
    const readyDir = writeLocalMarket(root, 'ready-market', [
      { rel: 'plugins/ready', id: 'ready' },
    ]);
    const slowDir = writeLocalMarket(root, 'slow-market', [{ rel: 'plugins/slow', id: 'slow' }]);
    const h = harness(
      [],
      [
        { name: 'ready-market', dir: readyDir },
        { name: 'slow-market', dir: slowDir },
      ],
    );
    const original = MarketSourceManager.prototype.forEachDiscoveredSource;
    let resolveReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    const discover = vi
      .spyOn(MarketSourceManager.prototype, 'forEachDiscoveredSource')
      .mockImplementation(async function (this: MarketSourceManager, fn) {
        await original.call(this, async (entry) => {
          if (entry.config.name === 'slow-market') {
            await new Promise<void>(() => undefined);
            return;
          }
          await fn(entry);
          resolveReady();
        });
      });

    try {
      const snapshotPromise = h.service.snapshot();
      await ready;
      await vi.advanceTimersByTimeAsync(3_100);
      const snapshot = await snapshotPromise;

      expect(snapshot.items.map((item) => item.ghostId)).toEqual(['ready']);
      expect(snapshot.unavailableCustomSourceNames).toEqual(['slow-market']);
    } finally {
      discover.mockRestore();
      vi.useRealTimers();
    }
  });

  it('does not mark a custom market installation removed when discovery is temporarily empty', async () => {
    const h = harness([], []);
    const pluginId = customMarketPluginId('team-lib', 'alpha');
    h.ledger.upsertInstallation({
      pluginId,
      ghostId: 'alpha',
      releaseId: customMarketReleaseId('team-lib', 'alpha', '1.0.0'),
      version: '1.0.0',
      sha256: 'custom-unverified',
      scope: 'public',
      organizationId: null,
      source: 'local-market',
      installed: true,
      updatedAt: '2026-07-30T02:00:00.000Z',
    });

    await expect(h.service.snapshot()).resolves.toMatchObject({ items: [] });

    expect(h.ledger.installationForGhost('alpha')?.installed).toBe(true);
    expect(h.ledger.isDefaultInstallSuppressed('user-1', pluginId)).toBe(false);
  });

  it('keeps custom releases visible without a client min-version filter', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [
      { rel: 'plugins/compatible', id: 'compatible' },
      {
        rel: 'plugins/requires-newer',
        id: 'requires-newer',
        minCindyVersion: '2.0.0',
      },
    ]);
    const h = harness([], [{ name: 'team-lib', dir }]);

    const snapshot = await h.service.snapshot();

    expect(snapshot.items.map((item) => item.ghostId)).toEqual(['compatible', 'requires-newer']);
  });

  it('strips bidi/control chars from custom plugin name/description/author in snapshot', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = path.join(root, 'team-lib');
    const pluginDir = path.join(dir, 'plugins', 'alpha');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, 'ghost.json'),
      JSON.stringify({
        ...ghostManifest('alpha'),
        name: 'Alpha‮EVIL',
        description: 'line1‏‭trick',
        author: 'me⁦x⁩',
      }),
    );
    fs.writeFileSync(path.join(pluginDir, 'main.js'), '// entry');
    fs.mkdirSync(path.join(dir, '.agents', 'plugins'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.agents', 'plugins', 'marketplace.json'),
      JSON.stringify({ name: 'team-lib', plugins: [{ name: 'alpha', source: 'plugins/alpha' }] }),
    );
    const h = harness([], [{ name: 'team-lib', dir }]);

    const snapshot = await h.service.snapshot();
    const custom = snapshot.items.find((item) => item.ghostId === 'alpha');
    expect(custom?.name).toBe('AlphaEVIL');
    expect(custom?.description).toBe('line1trick');
    expect(custom?.author).toBe('mex');
    for (const field of [custom?.name, custom?.description, custom?.author]) {
      expect(field).not.toMatch(/[‎‏‪-‮⁦-⁩]/);
    }
  });

  it('keeps custom items available when the server market is not configured', async () => {
    runtime.pluginApiBaseUrl = null;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);

    const snapshot = await h.service.snapshot();
    expect(snapshot.unavailableReason).toBeNull();
    expect(snapshot.items).toHaveLength(1);
    expect(snapshot.items[0]?.sourceType).toBe('local-market');
  });

  it('keeps the not-configured reason when neither source has anything', async () => {
    runtime.pluginApiBaseUrl = null;
    const h = harness([], []);
    const snapshot = await h.service.snapshot();
    expect(snapshot).toEqual({
      items: [],
      unavailableReason: 'not-configured',
      customSourceNames: [],
      unavailableCustomSourceNames: [],
    });
  });

  it('keeps uninstalled cross-source ghostId duplicates available', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/x', id: 'server-plugin' }]);
    const h = harness([serverSummary()], [{ name: 'team-lib', dir }]);

    const snapshot = await h.service.query();
    expect(snapshot.items.find((item) => item.sourceType === 'server')?.installState).toBe(
      'not-installed',
    );
    expect(snapshot.items.find((item) => item.sourceType === 'local-market')?.installState).toBe(
      'not-installed',
    );
  });

  it('pauses a custom update that adds permissions until the user confirms it', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-consent-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [
      { rel: 'plugins/alpha', id: 'alpha', version: '2.0.0' },
    ]);
    fs.writeFileSync(
      path.join(dir, 'plugins', 'alpha', 'ghost.json'),
      JSON.stringify(ghostManifest('alpha', '2.0.0', { fs: true })),
    );
    const h = harness([], [{ name: 'team-lib', dir }]);
    const installedDir = path.join(root, 'installed-alpha');
    fs.mkdirSync(installedDir, { recursive: true });
    fs.writeFileSync(
      path.join(installedDir, 'ghost.json'),
      JSON.stringify(ghostManifest('alpha', '1.0.0')),
    );
    runtime.ghosts = [{ manifest: ghostManifest('alpha', '1.0.0'), dir: installedDir, enabled: true }];
    h.ledger.upsertInstallation({
      pluginId: customMarketPluginId('team-lib', 'alpha'),
      ghostId: 'alpha',
      releaseId: customMarketReleaseId('team-lib', 'alpha', '1.0.0'),
      version: '1.0.0',
      sha256: 'custom-unverified',
      scope: 'public',
      organizationId: null,
      source: 'local-market',
      installed: true,
      updatedAt: '2026-07-30T02:00:00.000Z',
      sourceKey: marketSourceKey({ type: 'local', path: dir }),
      manifestDigest: ghostManifestDigest(ghostManifest('alpha', '1.0.0')),
    });

    const snapshot = await h.service.snapshot();

    expect(snapshot.items[0]).toMatchObject({
      installState: 'update-available',
      updateRequiresConsent: true,
    });
    expect(runtime.install).not.toHaveBeenCalled();
    expect(h.ledger.installationForGhost('alpha')).toMatchObject({ version: '1.0.0' });
  });

  it('hides and blocks same-route downgrade of a tracked custom plugin', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [
      { rel: 'plugins/alpha', id: 'alpha', version: '0.9.0' },
    ]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    const installedDir = path.join(root, 'installed-alpha');
    fs.mkdirSync(installedDir, { recursive: true });
    fs.writeFileSync(
      path.join(installedDir, 'ghost.json'),
      JSON.stringify(ghostManifest('alpha', '1.0.0')),
    );
    runtime.ghosts = [
      {
        manifest: { ...ghostManifest('alpha', '1.0.0'), name: 'アルファ(localized)' },
        dir: installedDir,
        enabled: true,
      },
    ];
    const pluginId = customMarketPluginId('team-lib', 'alpha');
    h.ledger.upsertInstallation({
      pluginId,
      ghostId: 'alpha',
      releaseId: customMarketReleaseId('team-lib', 'alpha', '1.0.0'),
      version: '1.0.0',
      sha256: 'custom-unverified',
      scope: 'public',
      organizationId: null,
      source: 'local-market',
      installed: true,
      updatedAt: '2026-07-30T02:00:00.000Z',
      sourceKey: marketSourceKey({ type: 'local', path: dir }),
      manifestDigest: ghostManifestDigest(ghostManifest('alpha', '1.0.0')),
    });
    const snapshot = await h.service.snapshot();
    const detail = await h.service.detail(pluginId);
    expect(snapshot.items[0]?.installState).toBe('installed');
    expect(detail.installState).toBe('installed');
    await expect(
      h.service.install(pluginId, {
        expectedReleaseId: detail.releaseId,
        expectedManifest: detail.manifest,
        expectedInstalledApproval: APPROVED_INSTALL_TOKEN,
      }, TEST_INSTALL_CONTEXT),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(runtime.install).not.toHaveBeenCalled();
    expect(runtime.ghosts[0]?.manifest.version).toBe('1.0.0');
    expect(h.ledger.installationForGhost('alpha')?.version).toBe('1.0.0');
  });

  it('silently updates a tracked custom plugin when the marketplace version advances', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [
      { rel: 'plugins/alpha', id: 'alpha', version: '2.0.0' },
    ]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    const installedDir = path.join(root, 'installed-alpha');
    fs.mkdirSync(installedDir, { recursive: true });
    fs.writeFileSync(
      path.join(installedDir, 'ghost.json'),
      JSON.stringify(ghostManifest('alpha', '1.0.0')),
    );
    runtime.ghosts = [
      {
        manifest: { ...ghostManifest('alpha', '1.0.0'), name: 'アルファ(localized)' },
        dir: installedDir,
        enabled: true,
      },
    ];
    h.ledger.upsertInstallation({
      pluginId: customMarketPluginId('team-lib', 'alpha'),
      ghostId: 'alpha',
      releaseId: customMarketReleaseId('team-lib', 'alpha', '1.0.0'),
      version: '1.0.0',
      sha256: 'custom-unverified',
      scope: 'public',
      organizationId: null,
      source: 'local-market',
      installed: true,
      updatedAt: '2026-07-30T02:00:00.000Z',
      sourceKey: marketSourceKey({ type: 'local', path: dir }),
      manifestDigest: ghostManifestDigest(ghostManifest('alpha', '1.0.0')),
    });
    runtime.install.mockImplementationOnce(async () => {
      const upgraded = installedGhost(root, 'alpha', '2.0.0');
      runtime.ghosts = [upgraded];
      return upgraded;
    });

    const snapshot = await h.service.snapshot();
    expect(snapshot.items[0]).toMatchObject({
      installState: 'installed',
      version: '2.0.0',
      enabled: true,
    });
    expect(runtime.install).toHaveBeenCalledTimes(1);
    expect(runtime.install.mock.calls[0]?.[1]).not.toHaveProperty('sourceChanged');
  });
});

describe('PluginMarketService 自定义市场图标', () => {
  it('rejects an unsafe icon path before stat or byte read even if discovery validation is bypassed', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const pluginDir = path.join(root, 'plugin');
    const outsideIcon = path.join(root, 'outside.png');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(outsideIcon, 'PRIVATE');
    const h = harness([], []);
    const config = {
      name: 'team-lib',
      addedAt: '2026-07-30T00:00:00.000Z',
      lastSyncedAt: '2026-07-30T01:00:00.000Z',
      lastRevision: null,
      source: { type: 'local' as const, path: root },
    };
    const discovered = {
      sourceIdentity: null,
      sourceId: null,
      config,
      result: {
        ok: true as const,
        marketplace: {
          name: 'team-lib',
          displayName: null,
          skippedCount: 0,
          unreadableCount: 0,
          plugins: [
            {
              ghostId: 'alpha',
              version: '1.0.0',
              dir: pluginDir,
              manifest: ghostManifest('alpha', '1.0.0', {
                icon: '../outside.png',
              }) as GhostManifest,
            },
          ],
        },
      },
    };
    const forEachSpy = vi
      .spyOn(MarketSourceManager.prototype, 'forEachDiscoveredSource')
      .mockImplementation(async (visitor) => visitor(discovered));
    const withSourceSpy = vi
      .spyOn(MarketSourceManager.prototype, 'withDiscoveredSource')
      .mockImplementation(async (_name, visitor) => visitor(discovered));
    const lstatSpy = vi.spyOn(fs.promises, 'lstat');
    const openSpy = vi.spyOn(fs.promises, 'open');
    try {
      const item = (await h.service.snapshot()).items[0]!;
      expect(item.ghostId).toBe('alpha');
      expect(item.customIconKey).toBeUndefined();

      const request = {
        pluginId: item.pluginId,
        expectedIconKey: 'a'.repeat(64),
      };
      await expect(h.service.localIcons([request])).resolves.toEqual([
        { ...request, status: 'missing' },
      ]);
      expect(lstatSpy.mock.calls.some(([file]) => String(file) === outsideIcon)).toBe(false);
      expect(openSpy.mock.calls.some(([file]) => String(file) === outsideIcon)).toBe(false);
    } finally {
      openSpy.mockRestore();
      lstatSpy.mockRestore();
      withSourceSpy.mockRestore();
      forEachSpy.mockRestore();
    }
  });

  it('projects opaque icon keys and batches one discovery per marketplace', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [
      { rel: 'plugins/alpha', id: 'alpha', icon: 'assets/icon.png', iconBytes: 'ALPHA' },
      { rel: 'plugins/beta', id: 'beta', icon: 'assets/icon.webp', iconBytes: 'BETA' },
    ]);
    const h = harness([], [{ name: 'team-lib', dir }]);

    const snapshot = await h.service.snapshot();
    const alpha = snapshot.items.find((item) => item.ghostId === 'alpha');
    const beta = snapshot.items.find((item) => item.ghostId === 'beta');
    expect(alpha?.icon).toBeNull();
    expect(alpha?.customIconKey).toMatch(/^[a-f0-9]{64}$/);
    expect(beta?.customIconKey).toMatch(/^[a-f0-9]{64}$/);
    expect(pluginMarketCustomIconSourceToken(alpha!.customIconKey!)).toBe(
      pluginMarketCustomIconSourceToken(beta!.customIconKey!),
    );
    expect(pluginMarketCustomIconProjectionToken(alpha!.customIconKey!)).toBe(
      pluginMarketCustomIconProjectionToken(beta!.customIconKey!),
    );
    const detail = await h.service.detail(customMarketPluginId('team-lib', 'alpha'));
    expect(detail.customIconKey).toBe(alpha?.customIconKey);
    const repeatedDetail = await h.service.detail(customMarketPluginId('team-lib', 'alpha'));
    expect(repeatedDetail.customIconKey).toBe(detail.customIconKey);

    const discoverSpy = vi.spyOn(MarketSourceManager.prototype, 'withDiscoveredSource');
    try {
      const results = await h.service.localIcons([
        { pluginId: alpha!.pluginId, expectedIconKey: alpha!.customIconKey! },
        { pluginId: beta!.pluginId, expectedIconKey: beta!.customIconKey! },
      ]);
      expect(discoverSpy).toHaveBeenCalledTimes(1);
      expect(results).toEqual([
        {
          pluginId: alpha!.pluginId,
          expectedIconKey: alpha!.customIconKey,
          status: 'loaded',
          dataUrl: `data:image/png;base64,${Buffer.from('ALPHA').toString('base64')}`,
        },
        {
          pluginId: beta!.pluginId,
          expectedIconKey: beta!.customIconKey,
          status: 'loaded',
          dataUrl: `data:image/webp;base64,${Buffer.from('BETA').toString('base64')}`,
        },
      ]);
    } finally {
      discoverSpy.mockRestore();
    }
  });

  it('keeps the source token across refreshes and changes it for a new owner generation', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [
      { rel: 'plugins/alpha', id: 'alpha', icon: 'assets/icon.png', iconBytes: 'AAAA' },
    ]);
    const h = harness([], [{ name: 'team-lib', dir }]);

    const first = (await h.service.snapshot()).items[0]!;
    const iconPath = path.join(dir, 'plugins', 'alpha', 'assets', 'icon.png');
    const before = fs.statSync(iconPath);
    await new Promise((resolve) => setTimeout(resolve, 5));
    fs.writeFileSync(iconPath, 'BBBB');
    fs.utimesSync(iconPath, before.atime, before.mtime);

    const second = (await h.service.snapshot()).items[0]!;
    expect(second.version).toBe(first.version);
    expect(second.customIconKey).not.toBe(first.customIconKey);
    expect(pluginMarketCustomIconSourceToken(second.customIconKey!)).toBe(
      pluginMarketCustomIconSourceToken(first.customIconKey!),
    );
    expect(pluginMarketCustomIconProjectionToken(second.customIconKey!)).not.toBe(
      pluginMarketCustomIconProjectionToken(first.customIconKey!),
    );
    await expect(
      h.service.localIcons([{ pluginId: first.pluginId, expectedIconKey: first.customIconKey! }]),
    ).resolves.toEqual([
      { pluginId: first.pluginId, expectedIconKey: first.customIconKey, status: 'missing' },
    ]);

    runtime.session = { ...runtime.session, generation: 2 };
    const nextOwner = (await h.service.snapshot()).items[0]!;
    expect(nextOwner.customIconKey).not.toBe(second.customIconKey);
    expect(pluginMarketCustomIconSourceToken(nextOwner.customIconKey!)).not.toBe(
      pluginMarketCustomIconSourceToken(second.customIconKey!),
    );
  });

  it('changes the projection key when same-length icon bytes change but stats collide', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [
      { rel: 'plugins/alpha', id: 'alpha', icon: 'assets/icon.png', iconBytes: 'AAAA' },
    ]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    const first = (await h.service.snapshot()).items[0]!;
    const iconPath = path.join(dir, 'plugins', 'alpha', 'assets', 'icon.png');
    const stableStat = await fs.promises.stat(iconPath, { bigint: true });
    await fs.promises.writeFile(iconPath, 'BBBB');

    const realLstat = fs.promises.lstat;
    const lstatSpy = vi.spyOn(fs.promises, 'lstat').mockImplementation((async (
      target: fs.PathLike,
      options?: fs.StatOptions,
    ) => {
      if (String(target).endsWith(path.join('plugins', 'alpha', 'assets', 'icon.png'))) {
        return stableStat;
      }
      return realLstat(target, options as never);
    }) as typeof fs.promises.lstat);
    const realOpen = fs.promises.open;
    const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation((async (
      ...args: Parameters<typeof fs.promises.open>
    ) => {
      const handle = await realOpen(...args);
      if (!String(args[0]).endsWith(path.join('plugins', 'alpha', 'assets', 'icon.png'))) {
        return handle;
      }
      return new Proxy(handle, {
        get(target, key) {
          if (key === 'stat') return async () => stableStat;
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    }) as typeof fs.promises.open);
    try {
      const second = (await h.service.snapshot()).items[0]!;
      expect(second.customIconKey).not.toBe(first.customIconKey);
      await expect(
        h.service.localIcons([
          { pluginId: second.pluginId, expectedIconKey: second.customIconKey! },
        ]),
      ).resolves.toEqual([
        {
          pluginId: second.pluginId,
          expectedIconKey: second.customIconKey,
          status: 'loaded',
          dataUrl: `data:image/png;base64,${Buffer.from('BBBB').toString('base64')}`,
        },
      ]);
    } finally {
      openSpy.mockRestore();
      lstatSpy.mockRestore();
    }
  });

  it('does not attach bytes from a raced file handle to an older icon key', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [
      { rel: 'plugins/alpha', id: 'alpha', icon: 'assets/icon.png', iconBytes: 'AAAA' },
    ]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    const item = (await h.service.snapshot()).items[0]!;
    const iconPath = await fs.promises.realpath(
      path.join(dir, 'plugins', 'alpha', 'assets', 'icon.png'),
    );
    const backupPath = `${iconPath}.old-generation`;
    const realOpen = fs.promises.open;
    let restoredOldGeneration = false;
    const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation((async (
      ...args: Parameters<typeof fs.promises.open>
    ) => {
      if (String(args[0]) !== iconPath) return realOpen(...args);
      fs.renameSync(iconPath, backupPath);
      fs.writeFileSync(iconPath, 'BBBB');
      const handle = await realOpen(...args);
      const realRead = handle.read.bind(handle);
      return new Proxy(handle, {
        get(target, key) {
          if (key === 'read') {
            return async (buffer: Buffer, offset: number, length: number, position: number) => {
              const result = await realRead(buffer, offset, length, position);
              if (!restoredOldGeneration) {
                fs.rmSync(iconPath);
                fs.renameSync(backupPath, iconPath);
                restoredOldGeneration = true;
              }
              return result;
            };
          }
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    }) as typeof fs.promises.open);
    try {
      const results = await h.service.localIcons([
        { pluginId: item.pluginId, expectedIconKey: item.customIconKey! },
      ]);
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({
        pluginId: item.pluginId,
        expectedIconKey: item.customIconKey,
      });
      expect(['missing', 'retryable']).toContain(results[0]?.status);
      expect(results[0]?.status).not.toBe('loaded');
      expect(restoredOldGeneration).toBe(true);
    } finally {
      openSpy.mockRestore();
      if (fs.existsSync(backupPath)) {
        fs.rmSync(iconPath, { force: true });
        fs.renameSync(backupPath, iconPath);
      }
    }
  });

  it('loads a protected icon through a saved source alias and keeps its original directory binding', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-market-icon-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [
      { rel: 'plugins/alpha', id: 'alpha', icon: 'icon.png', iconBytes: 'ALPHA' },
    ]);
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const alias = path.join(root, 'alias');
    fs.symlinkSync(dir, alias, linkType);
    const h = harness([], [{ name: 'team-lib', dir: alias }]);
    const run = <T>(fn: () => Promise<T>) => runMarketOperation({ assertCurrent() {}, scope: () => ({
      owner: 'owner', holdGeneration: 1, serverRoot: 'https://fixture.invalid', document: 'fixture', realm: 'global',
    }) }, fn);
    const item = (await run(() => h.service.snapshot({ customSourcesOnly: true }))).items[0]!;
    expect(item.customIconKey).toBeTruthy();
    const request = { pluginId: item.pluginId, expectedIconKey: item.customIconKey! };
    const original = MarketSourceManager.prototype.withDiscoveredSource;
    let replace = false;
    let calls = 0;
    const discovery = vi.spyOn(MarketSourceManager.prototype, 'withDiscoveredSource')
      .mockImplementation(function (this: MarketSourceManager, name, visitor, options) {
        return original.call(this, name, async entry => {
          if (!entry.result.ok) throw new Error('expected fixture');
          const plugin = entry.result.marketplace.plugins[0]!;
          const reads = discoveredPackageReads.get(plugin)!;
          const read = reads.read.bind(reads);
          reads.read = async (file, limit) => {
            calls++;
            if (replace) {
              fs.renameSync(plugin.dir, plugin.dir + '-original');
              fs.symlinkSync(fs.realpathSync(plugin.dir + '-original'), plugin.dir, linkType);
            }
            return read(file, limit);
          };
          return visitor(entry);
        }, options);
      });
    try {
      expect(await run(() => h.service.localIcons([request]))).toMatchObject([{ status: 'loaded', dataUrl: 'data:image/png;base64,QUxQSEE=' }]);
      replace = true;
      const result = await run(() => h.service.localIcons([request]));
      expect(result[0]?.status).not.toBe('loaded');
      expect(calls).toBe(2);
    } finally { discovery.mockRestore(); }
  });

  it('treats missing, oversized and invalid-extension icons as deterministic absence', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [
      { rel: 'plugins/missing', id: 'missing', icon: 'assets/icon.png' },
      {
        rel: 'plugins/oversized',
        id: 'oversized',
        icon: 'assets/icon.png',
        iconBytes: Buffer.alloc(GHOST_ICON_MAX_BYTES + 1),
      },
      { rel: 'plugins/svg', id: 'svg', icon: 'assets/icon.svg', iconBytes: '<svg />' },
    ]);
    fs.rmSync(path.join(dir, 'plugins', 'missing', 'assets', 'icon.png'));
    const h = harness([], [{ name: 'team-lib', dir }]);

    const snapshot = await h.service.snapshot();
    expect(snapshot.items.some((item) => item.ghostId === 'svg')).toBe(false);
    const requests = snapshot.items.map((item) => ({
      pluginId: item.pluginId,
      expectedIconKey: item.customIconKey!,
    }));
    expect(requests).toHaveLength(2);
    await expect(h.service.localIcons(requests)).resolves.toEqual(
      requests.map((request) => ({ ...request, status: 'missing' })),
    );
  });

  it('returns retryable for uncertain icon I/O and failed marketplace rediscovery', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [
      { rel: 'plugins/alpha', id: 'alpha', icon: 'assets/icon.png', iconBytes: 'ALPHA' },
    ]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    const item = (await h.service.snapshot()).items[0]!;
    const request = { pluginId: item.pluginId, expectedIconKey: item.customIconKey! };
    const iconPath = await fs.promises.realpath(
      path.join(dir, 'plugins', 'alpha', 'assets', 'icon.png'),
    );
    const realOpen = fs.promises.open;
    const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation((async (
      ...args: Parameters<typeof fs.promises.open>
    ) => {
      if (String(args[0]) === iconPath) {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }
      return realOpen(...args);
    }) as typeof fs.promises.open);
    try {
      await expect(h.service.localIcons([request])).resolves.toEqual([
        { ...request, status: 'retryable' },
      ]);
    } finally {
      openSpy.mockRestore();
    }

    fs.rmSync(path.join(dir, '.agents', 'plugins', 'marketplace.json'));
    await expect(h.service.localIcons([request])).resolves.toEqual([
      { ...request, status: 'retryable' },
    ]);
  });

  it('returns retryable when the icon changes during the verified read', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [
      { rel: 'plugins/alpha', id: 'alpha', icon: 'assets/icon.png', iconBytes: 'ALPHA' },
    ]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    const item = (await h.service.snapshot()).items[0]!;
    const request = { pluginId: item.pluginId, expectedIconKey: item.customIconKey! };
    const iconPath = await fs.promises.realpath(
      path.join(dir, 'plugins', 'alpha', 'assets', 'icon.png'),
    );
    const realOpen = fs.promises.open;
    const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation((async (
      ...args: Parameters<typeof fs.promises.open>
    ) => {
      const handle = await realOpen(...args);
      if (String(args[0]) !== iconPath) return handle;
      const realStat = handle.stat.bind(handle);
      let statCalls = 0;
      return new Proxy(handle, {
        get(target, key) {
          if (key === 'stat') {
            return async (options?: fs.StatOptions) => {
              const stat = (await realStat(options as never)) as unknown as fs.BigIntStats;
              statCalls += 1;
              if (statCalls !== 2) return stat;
              return new Proxy(stat, {
                get(statTarget, statKey) {
                  if (statKey === 'mtimeNs') return statTarget.mtimeNs + 1n;
                  const value = Reflect.get(statTarget, statKey);
                  return typeof value === 'function' ? value.bind(statTarget) : value;
                },
              }) as fs.BigIntStats;
            };
          }
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    }) as typeof fs.promises.open);
    try {
      await expect(h.service.localIcons([request])).resolves.toEqual([
        { ...request, status: 'retryable' },
      ]);
    } finally {
      openSpy.mockRestore();
    }
  });

  it('keeps discovery and projection uncertainty retryable', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [
      { rel: 'plugins/alpha', id: 'alpha', icon: 'assets/icon.png', iconBytes: 'ALPHA' },
    ]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    const item = (await h.service.snapshot()).items[0]!;
    const request = { pluginId: item.pluginId, expectedIconKey: item.customIconKey! };

    const discoverSpy = vi
      .spyOn(MarketSourceManager.prototype, 'withDiscoveredSource')
      .mockImplementationOnce(async (_name, consume) =>
        consume({
          sourceIdentity: null,
          sourceId: null,
          config: {
            name: 'team-lib',
            source: { type: 'local', path: dir },
            addedAt: '2026-07-30T00:00:00.000Z',
            lastRevision: null,
            lastSyncedAt: null,
          },
          result: {
            ok: true,
            marketplace: {
              name: 'team-lib',
              displayName: null,
              plugins: [],
              skippedCount: 0,
              unreadableCount: 1,
            },
          },
        }),
      );
    await expect(h.service.localIcons([request])).resolves.toEqual([
      { ...request, status: 'retryable' },
    ]);
    discoverSpy.mockRestore();

    const realLstat = fs.promises.lstat;
    const currentProjectionSpy = vi.spyOn(fs.promises, 'lstat').mockImplementation((async (
      target: fs.PathLike,
      options?: fs.StatOptions,
    ) => {
      if (String(target).endsWith(path.join('plugins', 'alpha', 'assets', 'icon.png'))) {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }
      return realLstat(target, options as never);
    }) as typeof fs.promises.lstat);
    try {
      await expect(h.service.localIcons([request])).resolves.toEqual([
        { ...request, status: 'retryable' },
      ]);
    } finally {
      currentProjectionSpy.mockRestore();
    }

    const lstatSpy = vi.spyOn(fs.promises, 'lstat').mockImplementation((async (
      target: fs.PathLike,
      options?: fs.StatOptions,
    ) => {
      if (String(target).endsWith(path.join('plugins', 'alpha', 'assets', 'icon.png'))) {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }
      return realLstat(target, options as never);
    }) as typeof fs.promises.lstat);
    const uncertainItem = (await h.service.snapshot()).items[0]!;
    lstatSpy.mockRestore();
    await expect(
      h.service.localIcons([
        { pluginId: uncertainItem.pluginId, expectedIconKey: uncertainItem.customIconKey! },
      ]),
    ).resolves.toEqual([
      {
        pluginId: uncertainItem.pluginId,
        expectedIconKey: uncertainItem.customIconKey,
        status: 'retryable',
      },
    ]);
  });

  it.runIf(process.platform !== 'win32')(
    'does not stat an icon through a parent-directory symlink outside the plugin directory',
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
      roots.push(root);
      const dir = writeLocalMarket(root, 'team-lib', [
        { rel: 'plugins/alpha', id: 'alpha', icon: 'assets/icon.png', iconBytes: 'ALPHA' },
      ]);
      const externalAssets = path.join(root, 'external-assets');
      fs.mkdirSync(externalAssets);
      fs.writeFileSync(path.join(externalAssets, 'icon.png'), 'PRIVATE');
      const assetsDir = path.join(dir, 'plugins', 'alpha', 'assets');
      fs.rmSync(assetsDir, { recursive: true });
      fs.symlinkSync(externalAssets, assetsDir, 'dir');
      const h = harness([], [{ name: 'team-lib', dir }]);
      const lstatSpy = vi.spyOn(fs.promises, 'lstat');
      try {
        const item = (await h.service.snapshot()).items[0]!;
        expect(item.customIconKey).toBeUndefined();
        expect(
          lstatSpy.mock.calls.some(([file]) => String(file) === path.join(assetsDir, 'icon.png')),
        ).toBe(false);
      } finally {
        lstatSpy.mockRestore();
      }
    },
  );

  it.runIf(process.platform !== 'win32')(
    'does not follow a marketplace icon symlink outside the plugin directory',
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
      roots.push(root);
      const dir = writeLocalMarket(root, 'team-lib', [
        { rel: 'plugins/alpha', id: 'alpha', icon: 'assets/icon.png', iconBytes: 'ALPHA' },
      ]);
      const secret = path.join(root, 'secret.txt');
      fs.writeFileSync(secret, 'PRIVATE');
      const iconPath = path.join(dir, 'plugins', 'alpha', 'assets', 'icon.png');
      fs.rmSync(iconPath);
      fs.symlinkSync(secret, iconPath);
      const h = harness([], [{ name: 'team-lib', dir }]);
      const item = (await h.service.snapshot()).items[0]!;
      expect(item.customIconKey).toBeUndefined();
      const request = { pluginId: item.pluginId, expectedIconKey: 'a'.repeat(64) };

      const results = await h.service.localIcons([request]);
      expect(results).toEqual([{ ...request, status: 'missing' }]);
      expect(JSON.stringify(results)).not.toContain(Buffer.from('PRIVATE').toString('base64'));
    },
  );

  it('does not return bytes from a marketplace icon hard-linked to a file outside the plugin directory', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [
      { rel: 'plugins/alpha', id: 'alpha', icon: 'assets/icon.png', iconBytes: 'ALPHA' },
    ]);
    const secret = path.join(root, 'secret.txt');
    fs.writeFileSync(secret, 'PRIVATE');
    const iconPath = path.join(dir, 'plugins', 'alpha', 'assets', 'icon.png');
    fs.rmSync(iconPath);
    try {
      fs.linkSync(secret, iconPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EPERM' || code === 'ENOTSUP' || code === 'EOPNOTSUPP') return;
      throw error;
    }
    const h = harness([], [{ name: 'team-lib', dir }]);
    const item = (await h.service.snapshot()).items[0]!;

    const results = await h.service.localIcons([
      { pluginId: item.pluginId, expectedIconKey: item.customIconKey! },
    ]);
    expect(results).toEqual([
      { pluginId: item.pluginId, expectedIconKey: item.customIconKey, status: 'missing' },
    ]);
    expect(JSON.stringify(results)).not.toContain(Buffer.from('PRIVATE').toString('base64'));
  });
});

describe('PluginMarketService 自定义市场 snapshot 账户作用域', () => {
  it('rejects the snapshot when the account switches during custom discovery', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);

    h.api.read.mockImplementation(async () => {
      runtime.session = { mode: 'cloud', dataOwnerId: 'user-2', generation: 2 };
      return { plugins: [], removals: [] };
    });
    await expect(h.service.snapshot()).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    runtime.session = { mode: 'cloud', dataOwnerId: 'user-1', generation: 1 };
  });

  it('returns empty custom items instead of reading the previous account store when session is switching', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);

    runtime.boundaryPending = true;
    const snap = await h.service.snapshot();
    expect(snap.items).toEqual([]);
    expect(snap.customSourceNames).toEqual([]);
    expect(snap.unavailableReason).toBe('session-switching');
    runtime.boundaryPending = false;
  });
});

describe('PluginMarketService 自定义市场 detail/install', () => {
  it('installs a custom market package without a client version gate', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [
      {
        rel: 'plugins/requires-newer',
        id: 'requires-newer',
        minCindyVersion: '2.0.0',
      },
    ]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    const pluginId = customMarketPluginId('team-lib', 'requires-newer');

    const selected = await h.service.detail(pluginId);
    expect(selected).toMatchObject({
      pluginId,
      manifest: { id: 'requires-newer', minCindyVersion: '2.0.0' },
    });
    const releaseId = customMarketReleaseId('team-lib', 'requires-newer', '1.0.0');
    runtime.install.mockResolvedValue(installedGhost(root, 'requires-newer'));
    await expect(
      h.service.install(pluginId, {
        expectedReleaseId: releaseId,
        expectedManifest: selected.manifest,
      }, TEST_INSTALL_CONTEXT),
    ).resolves.toMatchObject({ ghost: { manifest: { id: 'requires-newer' } } });
    expect(runtime.install.mock.calls[0]?.[1]).toMatchObject({
      ghostId: 'requires-newer',
    });
  });

  it('does not turn custom package min-version drift into a confirmation flow', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    const pluginId = customMarketPluginId('team-lib', 'alpha');
    const selected = await h.service.detail(pluginId);
    const actualManifest = ghostManifest('alpha', '1.0.0', { minCindyVersion: '2.0.0' });
    runtime.inspect.mockResolvedValueOnce({
      manifest: actualManifest,
      canonicalManifest: actualManifest,
      unsupportedLegacySlots: [],
      trust: {
        level: 'unverified',
        publisherSigned: false,
        publisherVerified: false,
        reviewed: false,
      },
      packageSha256: 'a'.repeat(64),
    });
    runtime.install.mockResolvedValue(installedGhost(root, 'alpha'));

    await expect(
      h.service.install(pluginId, {
        expectedReleaseId: customMarketReleaseId('team-lib', 'alpha', '1.0.0'),
        expectedManifest: selected.manifest,
      }, TEST_INSTALL_CONTEXT),
    ).resolves.toMatchObject({ ghost: { manifest: { id: 'alpha' } } });
    expect(runtime.install).toHaveBeenCalledTimes(1);
  });

  it('returns capability guidance from the validated custom plugin manifest', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const whenToUse = 'Inspect project release schedules';
    const rawHint = ` \u202e${whenToUse}\u2069 `;
    const dir = writeLocalMarket(root, 'team-lib', [
      { rel: 'plugins/alpha', id: 'alpha', whenToUse: rawHint },
      { rel: 'plugins/beta', id: 'beta', whenToUse: ' \u202e \u2069 ' },
    ]);
    const h = harness([], [{ name: 'team-lib', dir }]);

    const detail = await h.service.detail(customMarketPluginId('team-lib', 'alpha'));
    expect(detail.manifest).toMatchObject({ id: 'alpha', whenToUse: rawHint });
    expect(detail.sourceType).toBe('local-market');
    expect(detail.whenToUse).toBe(whenToUse);
    const { items } = await h.service.query({ scope: 'custom' });
    expect(items.find(item => item.ghostId === 'alpha')).toMatchObject({ whenToUse });
    const beta = items.find(item => item.ghostId === 'beta');
    expect(beta).toBeDefined();
    expect(beta).not.toHaveProperty('whenToUse');
    await expect(h.service.detail(customMarketPluginId('team-lib', 'beta'))).resolves.not.toHaveProperty('whenToUse');
    await expect(
      h.service.detail(customMarketPluginId('team-lib', 'missing')),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      h.service.detail(customMarketPluginId('no-such-market', 'alpha')),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('omits whitespace-only and oversized hints at the custom catalog projection boundary', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [
      { rel: 'plugins/blank', id: 'blank' },
      { rel: 'plugins/long', id: 'long' },
    ]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    const discover = MarketSourceManager.prototype.forEachDiscoveredSource;
    const discovery = vi.spyOn(MarketSourceManager.prototype, 'forEachDiscoveredSource')
      .mockImplementation(function (this: MarketSourceManager, visit) {
        return discover.call(this, entry => {
          if (entry.result.ok) {
            const [blank, long] = entry.result.marketplace.plugins;
            blank!.manifest.whenToUse = ' \n\t ';
            long!.manifest.whenToUse = 'x'.repeat(GHOST_MANIFEST_SUMMARY_MAX_CHARS + 1);
          }
          return visit(entry);
        });
      });
    try {
      const { items } = await h.service.query({ scope: 'custom' });
      expect(items.map(item => item.ghostId).sort()).toEqual(['blank', 'long']);
      for (const item of items) expect(item).not.toHaveProperty('whenToUse');
    } finally {
      discovery.mockRestore();
    }
  });

  it('matches custom market search queries against manifest whenToUse', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [
      { rel: 'plugins/alpha', id: 'alpha', whenToUse: 'Inspect Jira sprints and triage backlog tickets' },
      { rel: 'plugins/beta', id: 'beta', whenToUse: 'Generate diagrams' },
    ]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    const { items } = await h.service.query({ scope: 'custom', query: 'triage backlog' });
    expect(items.map(item => item.ghostId)).toEqual(['alpha']);
  });

  it('installs a custom market plugin and records local-market provenance', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    runtime.install.mockResolvedValue(installedGhost(root, 'alpha'));

    const pluginId = customMarketPluginId('team-lib', 'alpha');
    const detail = await h.service.detail(pluginId);
    const result = await h.service.install(pluginId, {
      expectedReleaseId: customMarketReleaseId("team-lib", "alpha", "1.0.0"),
      expectedManifest: detail.manifest,
    }, TEST_INSTALL_CONTEXT);
    expect(result.ghost?.manifest.id).toBe('alpha');
    expect(runtime.install).toHaveBeenCalledTimes(1);
    expect(runtime.install.mock.calls[0]?.[1]).not.toHaveProperty('pendingMarketRecord');
    expect(runtime.install.mock.calls[0]?.[0]).toMatch(/cindy-custom-market-alpha-.*\.cindy$/);
    expect(fs.existsSync(runtime.install.mock.calls[0]?.[0] as string)).toBe(false);

    const record = h.ledger.installationForGhost('alpha');
    expect(record).toMatchObject({
      pluginId,
      source: 'local-market',
      installed: true,
      version: '1.0.0',
    });
  });

  it('rejects a custom update when the receipt changes during packaging', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    const installedManifest = ghostManifest('alpha');
    const installedDir = path.join(root, 'installed-alpha');
    fs.mkdirSync(installedDir, { recursive: true });
    fs.writeFileSync(path.join(installedDir, 'ghost.json'), JSON.stringify(installedManifest));
    h.ledger.upsertInstallation({
      pluginId: customMarketPluginId('team-lib', 'alpha'),
      ghostId: 'alpha',
      releaseId: customMarketReleaseId('team-lib', 'alpha', '1.0.0'),
      version: '1.0.0',
      sha256: 'custom-unverified',
      scope: 'public',
      organizationId: null,
      source: 'local-market',
      installed: true,
      updatedAt: '2026-08-01T00:00:00.000Z',
      sourceKey: marketSourceKey({ type: 'local', path: dir }),
      manifestDigest: ghostManifestDigest(installedManifest),
    });
    const calls = { n: 0 };
    runtime.listSequence = () => {
      calls.n += 1;
      return [
        {
          manifest: installedManifest,
          dir: installedDir,
          enabled: true,
          approval:
            calls.n >= 2
              ? { state: 'invalid' as const }
              : {
                  state: 'approved' as const,
                  revision: '00000000-0000-4000-8000-000000000001',
                },
        },
      ];
    };
    const pluginId = customMarketPluginId('team-lib', 'alpha');
    const reviewed = await h.service.detail(pluginId);

    await expect(
      h.service.install(pluginId, {
        expectedReleaseId: reviewed.releaseId,
        expectedManifest: reviewed.manifest,
        expectedInstalledApproval: APPROVED_INSTALL_TOKEN,
      }, TEST_INSTALL_CONTEXT),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(runtime.install).not.toHaveBeenCalled();
  });

  it('custom market 即使自报 cindy-github 也不会获得 server-market 官方标记', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-github-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/github', id: 'cindy-github' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    runtime.install.mockResolvedValue({
      manifest: ghostManifest('cindy-github'),
      dir: '/ghosts/cindy-github',
      enabled: true,
    });
    const pluginId = customMarketPluginId('team-lib', 'cindy-github');
    const detail = await h.service.detail(pluginId);

    await h.service.install(pluginId, {
      expectedReleaseId: customMarketReleaseId("team-lib", "cindy-github", "1.0.0"),
      expectedManifest: detail.manifest,
    }, TEST_INSTALL_CONTEXT);

    expect(runtime.install.mock.calls[0]?.[1]).toMatchObject({
      ghostId: 'cindy-github',
      version: '1.0.0',
      manifestCap: ghostManifest('cindy-github'),
    });
    expect(runtime.install.mock.calls[0]?.[1]).not.toHaveProperty('officialCindyGithub');
  });

  it('rejects install when the selected release no longer matches', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    const detail = await h.service.detail(customMarketPluginId('team-lib', 'alpha'));

    await expect(
      h.service.install(customMarketPluginId('team-lib', 'alpha'), {
        expectedReleaseId: 'custom:stale',
        expectedManifest: detail.manifest,
      }, TEST_INSTALL_CONTEXT),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(runtime.install).not.toHaveBeenCalled();
  });

  it('requires every custom install to bind the selected manifest', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);

    const detail = await h.service.detail(customMarketPluginId('team-lib', 'alpha'));

    await expect(
      h.service.install(customMarketPluginId('team-lib', 'alpha'), {
        expectedReleaseId: detail.releaseId,
      }, TEST_INSTALL_CONTEXT),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(runtime.install).not.toHaveBeenCalled();
  });

  it('rejects install when the manifest changed after selection', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);

    const detail = await h.service.detail(customMarketPluginId('team-lib', 'alpha'));
    const ghostFile = path.join(dir, 'plugins', 'alpha', 'ghost.json');
    const tampered = { ...ghostManifest('alpha'), description: 'tampered after review' };
    fs.writeFileSync(ghostFile, JSON.stringify(tampered));

    await expect(
      h.service.install(customMarketPluginId('team-lib', 'alpha'), {
        expectedReleaseId: detail.releaseId,
        expectedManifest: detail.manifest,
      }, TEST_INSTALL_CONTEXT),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(runtime.install).not.toHaveBeenCalled();
  });

  it('rejects install when the account switches during packaging', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    const detail = await h.service.detail(customMarketPluginId('team-lib', 'alpha'));

    h.api.read.mockImplementation(async () => {
      runtime.session = { mode: 'cloud', dataOwnerId: 'user-2', generation: 2 };
      return { plugins: [], removals: [] };
    });
    const installPromise = h.service.install(customMarketPluginId('team-lib', 'alpha'), {
      expectedReleaseId: detail.releaseId,
      expectedManifest: detail.manifest,
    }, TEST_INSTALL_CONTEXT);
    runtime.session = { mode: 'cloud', dataOwnerId: 'user-2', generation: 2 };
    await expect(installPromise).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(runtime.install).not.toHaveBeenCalled();
    runtime.session = { mode: 'cloud', dataOwnerId: 'user-1', generation: 1 };
  });

  it('commits custom provenance to the captured ledger after a terminal switch timeout', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    const pluginId = customMarketPluginId('team-lib', 'alpha');
    const detail = await h.service.detail(pluginId);
    runtime.install.mockImplementationOnce(async () => {
      const installed = installedGhost(root, 'alpha');
      runtime.session = { mode: 'cloud', dataOwnerId: 'user-2', generation: 2 };
      return installed;
    });

    await expect(
      h.service.install(pluginId, {
        expectedReleaseId: detail.releaseId,
        expectedManifest: detail.manifest,
      }, TEST_INSTALL_CONTEXT),
    ).resolves.toMatchObject({ ghost: { manifest: { id: 'alpha' } } });
    expect(h.ledger.installationForGhost('alpha')).toMatchObject({
      pluginId,
      releaseId: detail.releaseId,
      source: 'local-market',
      installed: true,
    });
  });

  it('rejects install when the plugin is uninstalled during packaging (runtime 复核)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    const pluginId = customMarketPluginId('team-lib', 'alpha');
    const reviewed = await h.service.detail(pluginId);
    const installedGhost = [
      { manifest: ghostManifest('alpha'), dir: path.join(dir, 'plugins', 'alpha'), enabled: true },
    ];
    h.ledger.upsertInstallation({
      pluginId,
      ghostId: 'alpha',
      releaseId: reviewed.releaseId,
      version: '1.0.0',
      sha256: 'custom-unverified',
      scope: 'public',
      organizationId: null,
      source: 'local-market',
      installed: true,
      updatedAt: '2026-07-30T02:00:00.000Z',
      sourceKey: marketSourceKey({ type: 'local', path: dir }),
      manifestDigest: ghostManifestDigest(ghostManifest('alpha')),
    });
    const calls = { n: 0 };
    runtime.listSequence = () => {
      calls.n += 1;
      return calls.n >= 2 ? [] : installedGhost;
    };
    await expect(
      h.service.install(pluginId, {
        expectedReleaseId: reviewed.releaseId,
        expectedManifest: reviewed.manifest,
      }, TEST_INSTALL_CONTEXT),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(runtime.install).not.toHaveBeenCalled();
  });

  it('rejects listSources when the account switches during discovery', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);

    const listPromise = h.service.listSources();
    runtime.session = { mode: 'cloud', dataOwnerId: 'user-2', generation: 2 };
    await expect(listPromise).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    runtime.session = { mode: 'cloud', dataOwnerId: 'user-1', generation: 1 };
  });

  it('rejects the snapshot when listAll fails after an account switch', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);

    h.api.read.mockImplementation(async () => {
      runtime.session = { mode: 'cloud', dataOwnerId: 'user-2', generation: 2 };
      throw new Error('session changed');
    });
    await expect(h.service.snapshot()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    runtime.session = { mode: 'cloud', dataOwnerId: 'user-1', generation: 1 };
  });

  it('rejects refreshSource when the account switches during refresh', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);

    const refreshPromise = h.service.refreshSource('team-lib');
    runtime.session = { mode: 'cloud', dataOwnerId: 'user-2', generation: 2 };
    await expect(refreshPromise).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    runtime.session = { mode: 'cloud', dataOwnerId: 'user-1', generation: 1 };
  });

  it('rejects custom detail when the account switches during discovery', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);

    const detailPromise = h.service.detail(customMarketPluginId('team-lib', 'alpha'));
    runtime.session = { mode: 'cloud', dataOwnerId: 'user-2', generation: 2 };
    await expect(detailPromise).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    runtime.session = { mode: 'cloud', dataOwnerId: 'user-1', generation: 1 };
  });

  it('allows an explicit custom install to replace the same ghostId from another source', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    const current = installedGhost(root, 'alpha');
    runtime.ghosts = [current];
    const previousRecord = {
      pluginId: PLUGIN_ID,
      ghostId: 'alpha',
      releaseId: 'release-1',
      version: '1.0.0',
      sha256: 'a'.repeat(64),
      scope: 'public',
      organizationId: null,
      source: 'market',
      installed: true,
      updatedAt: '2026-07-30T02:00:00.000Z',
    } satisfies PluginMarketInstallationRecord;
    h.ledger.upsertInstallation(previousRecord);

    const detail = await h.service.detail(customMarketPluginId('team-lib', 'alpha'));
    await expect(
      h.service.install(customMarketPluginId('team-lib', 'alpha'), {
        expectedReleaseId: customMarketReleaseId("team-lib", "alpha", "1.0.0"),
        expectedManifest: detail.manifest,
      }, TEST_INSTALL_CONTEXT),
    ).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
    runtime.install.mockImplementationOnce(async (_file, options) => {
      options.beforeCommitInLock?.();
      expect(h.ledger.installationForGhost('alpha')).toMatchObject({ installed: false });
      throw new Error('placement failed');
    });
    await expect(
      h.service.install(customMarketPluginId('team-lib', 'alpha'), {
        expectedReleaseId: customMarketReleaseId("team-lib", "alpha", "1.0.0"),
        expectedManifest: detail.manifest,
        expectedInstalledApproval: APPROVED_INSTALL_TOKEN,
        allowSourceReplacement: true,
      }, TEST_INSTALL_CONTEXT),
    ).rejects.toThrow('placement failed');
    expect(h.ledger.installationForGhost('alpha')).toEqual(previousRecord);
    expect(h.ledger.isDefaultInstallSuppressed('user-1', PLUGIN_ID)).toBe(false);
    runtime.install.mockImplementationOnce(async (_file, options) => {
      options.beforeCommitInLock?.();
      options.onPackagePlacedInLock?.();
      throw new Error('notification failed after placement');
    });
    await expect(
      h.service.install(customMarketPluginId('team-lib', 'alpha'), {
        expectedReleaseId: customMarketReleaseId("team-lib", "alpha", "1.0.0"),
        expectedManifest: detail.manifest,
        expectedInstalledApproval: APPROVED_INSTALL_TOKEN,
        allowSourceReplacement: true,
      }, TEST_INSTALL_CONTEXT),
    ).rejects.toThrow('notification failed after placement');
    expect(h.ledger.installationForGhost('alpha')).toMatchObject({ installed: false });
    expect(h.ledger.isDefaultInstallSuppressed('user-1', PLUGIN_ID)).toBe(true);
    runtime.install.mockImplementationOnce(async (_file, options) => {
      options.beforeCommitInLock?.();
      expect(h.ledger.installationForGhost('alpha')).toMatchObject({ installed: false });
      return {
        manifest: ghostManifest('alpha'),
        dir: '/ghosts/replaced-alpha',
        enabled: true,
      };
    });
    await expect(
      h.service.install(customMarketPluginId('team-lib', 'alpha'), {
        expectedReleaseId: customMarketReleaseId("team-lib", "alpha", "1.0.0"),
        expectedManifest: detail.manifest,
        expectedInstalledApproval: APPROVED_INSTALL_TOKEN,
        allowSourceReplacement: true,
      }, TEST_INSTALL_CONTEXT),
    ).resolves.toMatchObject({ ghost: { manifest: { id: 'alpha' } } });
    expect(runtime.install.mock.calls[0]?.[1]).toMatchObject({
      manifestCap: ghostManifest('alpha'),
      sourceChanged: true,
    });
    expect(h.ledger.installationForGhost('alpha')).toMatchObject({
      pluginId: customMarketPluginId('team-lib', 'alpha'),
      source: 'local-market',
      installed: true,
    });
  });

  it('lets the user choose between uninstalled custom sources with the same ghostId', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const rival = writeLocalMarket(root, 'rival-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness(
      [],
      [
        { name: 'team-lib', dir },
        { name: 'rival-lib', dir: rival },
      ],
    );

    runtime.install.mockResolvedValue(installedGhost(root, 'alpha'));

    const snapshot = await h.service.snapshot();
    expect(snapshot.items.map((item) => item.installState)).toEqual([
      'not-installed',
      'not-installed',
    ]);

    const detail = await h.service.detail(customMarketPluginId('team-lib', 'alpha'));
    await expect(
      h.service.install(customMarketPluginId('team-lib', 'alpha'), {
        expectedReleaseId: customMarketReleaseId("team-lib", "alpha", "1.0.0"),
        expectedManifest: detail.manifest,
      }, TEST_INSTALL_CONTEXT),
    ).resolves.toMatchObject({ ghost: { manifest: { id: 'alpha' } } });
    expect(runtime.install).toHaveBeenCalledTimes(1);
  });

  it('records which remote operation installed a custom-market plugin and shows it only to that controller', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    let version = '1.0.0';
    runtime.install.mockImplementation(async () => {
      const ghost = installedGhost(root, 'alpha', version);
      runtime.ghosts = [ghost];
      return ghost;
    });
    const pluginId = customMarketPluginId('team-lib', 'alpha');
    const install = async (remoteOperation?: { operationId: string; controller: string }) => {
      const detail = await h.service.detail(pluginId);
      const installed = runtime.ghosts.find((ghost) => ghost.manifest.id === 'alpha');
      await h.service.install(pluginId, {
        expectedReleaseId: detail.releaseId, expectedManifest: detail.manifest,
        ...(installed ? { expectedInstalledApproval: APPROVED_INSTALL_TOKEN } : {}),
      }, { ...TEST_INSTALL_CONTEXT, ...(remoteOperation ? { remoteOperation } : {}) });
    };
    const seenBy = async (service: PluginMarketService, controller: string) =>
      (await service.withInstalledOperationIds([await service.detail(pluginId)], controller))[0]?.installedOperationId;

    await install({ operationId: 'op-0000000000000001', controller: 'phone-a' });
    expect(await seenBy(h.service, 'phone-a')).toBe('op-0000000000000001');
    expect(await seenBy(h.service, 'desktop-b')).toBeUndefined();
    expect(JSON.stringify(h.ledger.read())).not.toContain('phone-a');
    expect(await seenBy(new PluginMarketService(h.api as unknown as PluginMarketApi, h.ledger, h.sourceStore), 'phone-a'))
      .toBe('op-0000000000000001');

    version = '2.0.0';
    writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha', version }]);
    await install({ operationId: 'op-0000000000000002', controller: 'desktop-b' });
    expect(await seenBy(h.service, 'phone-a')).toBeUndefined();
    expect(await seenBy(h.service, 'desktop-b')).toBe('op-0000000000000002');

    version = '3.0.0';
    writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha', version }]);
    await install();
    expect(await seenBy(h.service, 'desktop-b')).toBeUndefined();
    expect(h.ledger.installationForGhost('alpha')).not.toHaveProperty('remoteOperationBinding');
  });

  it('records the remote operation for a server-market install as well', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const h = harness([serverSummary()], []);
    h.api.download.mockResolvedValue({
      url: 'https://downloads.test.invalid/plugin.cindy', expiresAt: '2099-01-01T00:00:00.000Z',
      sha256: 'a'.repeat(64), sizeBytes: 42,
    });
    runtime.install.mockImplementation(async () => {
      const ghost = installedGhost(root, 'server-plugin');
      runtime.ghosts = [ghost];
      return ghost;
    });
    await h.service.install(PLUGIN_ID, { expectedReleaseId: serverSummary().currentRelease.id },
      { ...TEST_INSTALL_CONTEXT, remoteOperation: { operationId: 'op-0000000000000003', controller: 'phone-a' } });
    const [item] = await h.service.withInstalledOperationIds([await h.service.detail(PLUGIN_ID)], 'phone-a');
    expect(item).toMatchObject({ installState: 'installed', installedOperationId: 'op-0000000000000003' });
    const [other] = await h.service.withInstalledOperationIds([await h.service.detail(PLUGIN_ID)], 'desktop-b');
    expect(other).not.toHaveProperty('installedOperationId');
    const [elsewhere] = await h.service.withInstalledOperationIds(
      [{ ...(await h.service.detail(PLUGIN_ID)), namespace: 'other' }], 'phone-a');
    expect(elsewhere).not.toHaveProperty('installedOperationId');
  });

  it('lets a selected custom source install when the server catalog declares the same ghostId', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/x', id: 'server-plugin' }]);
    const h = harness([serverSummary()], [{ name: 'team-lib', dir }]);
    runtime.install.mockResolvedValue(installedGhost(root, 'server-plugin'));

    const detail = await h.service.detail(customMarketPluginId('team-lib', 'server-plugin'));
    await expect(
      h.service.install(customMarketPluginId('team-lib', 'server-plugin'), {
        expectedReleaseId: customMarketReleaseId("team-lib", "server-plugin", "1.0.0"),
        expectedManifest: detail.manifest,
      }, TEST_INSTALL_CONTEXT),
    ).resolves.toMatchObject({ ghost: { manifest: { id: 'server-plugin' } } });
    expect(runtime.install).toHaveBeenCalledTimes(1);
  });

  it('lets a selected server plugin install when a custom source declares the same ghostId', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/x', id: 'server-plugin' }]);
    const h = harness([serverSummary()], [{ name: 'team-lib', dir }]);
    const item = serverSummary();
    h.api.download.mockResolvedValue({
      url: 'https://downloads.test.invalid/plugin.cindy',
      expiresAt: '2099-01-01T00:00:00.000Z',
      sha256: 'a'.repeat(64),
      sizeBytes: 42,
    });
    runtime.install.mockResolvedValue({
      manifest: ghostManifest('server-plugin'),
      dir: '/ghosts/server-plugin',
      enabled: true,
    });

    const snapshot = await h.service.query();
    expect(snapshot.items.find((entry) => entry.sourceType === 'server')?.installState).toBe(
      'not-installed',
    );

    await expect(
      h.service.install(item.id, {
        expectedReleaseId: item.currentRelease.id,
      }, TEST_INSTALL_CONTEXT),
    ).resolves.toMatchObject({ ghost: { manifest: { id: 'server-plugin' } } });
    expect(h.api.download).toHaveBeenCalledTimes(1);
  });

  it('keeps an uninstalled duplicate available on the server detail view', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/x', id: 'server-plugin' }]);
    const h = harness([serverSummary()], [{ name: 'team-lib', dir }]);

    const detail = await h.service.detail(serverSummary().id);
    expect(detail.installState).toBe('not-installed');
  });

  it('does not let an uninstalled custom catalog entry block an official default install', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/x', id: 'server-plugin' }]);
    const h = harness([serverSummary({ defaultInstall: true })], [{ name: 'team-lib', dir }]);
    h.api.download.mockResolvedValue({
      url: 'https://downloads.test.invalid/plugin.cindy',
      expiresAt: '2099-01-01T00:00:00.000Z',
      sha256: 'a'.repeat(64),
      sizeBytes: 42,
    });
    runtime.install.mockResolvedValue({
      manifest: ghostManifest('server-plugin'),
      dir: '/ghosts/server-plugin',
      enabled: true,
    });

    await h.service.snapshot();
    expect(h.api.download).toHaveBeenCalledTimes(1);
    expect(runtime.install).toHaveBeenCalledTimes(1);
  });

  it('does not rescan unrelated catalogs while committing a selected install', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    runtime.install.mockResolvedValue(installedGhost(root, 'alpha'));
    const pluginId = customMarketPluginId('team-lib', 'alpha');
    const detail = await h.service.detail(pluginId);

    const realList = MarketSourceStore.prototype.list;
    let reads = 0;
    const listSpy = vi.spyOn(MarketSourceStore.prototype, 'list').mockImplementation(function (
      this: MarketSourceStore,
    ) {
      reads += 1;
      return realList.call(this);
    });

    try {
      await expect(
        h.service.install(pluginId, {
          expectedReleaseId: customMarketReleaseId("team-lib", "alpha", "1.0.0"),
          expectedManifest: detail.manifest,
        }, TEST_INSTALL_CONTEXT),
      ).resolves.toMatchObject({ ghost: { manifest: { id: 'alpha' } } });
      expect(runtime.install).toHaveBeenCalledTimes(1);
      expect(reads).toBe(0);
    } finally {
      listSpy.mockRestore();
    }
  });

  it('holds the source lock across the install commit so sources cannot interleave', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const rivalDir = writeLocalMarket(root, 'rival-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    const pluginId = customMarketPluginId('team-lib', 'alpha');
    const detail = await h.service.detail(pluginId);

    const order: string[] = [];
    let markInstallEntered!: () => void;
    const installEntered = new Promise<void>((resolve) => {
      markInstallEntered = resolve;
    });
    let releaseInstall!: () => void;
    const installMayFinish = new Promise<void>((resolve) => {
      releaseInstall = resolve;
    });
    const installed = installedGhost(root, 'alpha');
    runtime.install.mockImplementation(async () => {
      order.push('install-entered');
      markInstallEntered();
      await installMayFinish;
      order.push('install-finished');
      return installed;
    });

    const installing = h.service.install(pluginId, {
      expectedReleaseId: customMarketReleaseId("team-lib", "alpha", "1.0.0"),
      expectedManifest: detail.manifest,
    }, TEST_INSTALL_CONTEXT);
    await installEntered;
    let addSourceSettled = false;
    const adding = h.service
      .addSource({ source: rivalDir })
      .then(() => {
        addSourceSettled = true;
        order.push('source-settled');
      })
      .catch(() => {
        addSourceSettled = true;
        order.push('source-settled');
      });

    await new Promise((resolve) => setTimeout(resolve, 0));
    const settledWhileInstallHeld = addSourceSettled;
    releaseInstall();
    await Promise.all([installing, adding]);

    expect(settledWhileInstallHeld).toBe(false);
    expect(order).toEqual(['install-entered', 'install-finished', 'source-settled']);
  });

  it('keeps a re-added same-name source out of automatic updates but allows explicit replacement', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dirB = writeLocalMarket(root, 'team-lib', [
      { rel: 'plugins/alpha', id: 'alpha', version: '2.0.0' },
    ]);
    const h = harness([], [{ name: 'team-lib', dir: dirB }]);
    const current = installedGhost(root, 'alpha', '1.0.0');
    runtime.ghosts = [current];
    runtime.install.mockResolvedValue({
      manifest: ghostManifest('alpha', '2.0.0'),
      dir: '/ghosts/replaced-alpha',
      enabled: true,
    });
    h.ledger.upsertInstallation({
      pluginId: customMarketPluginId('team-lib', 'alpha'),
      ghostId: 'alpha',
      releaseId: customMarketReleaseId('team-lib', 'alpha', '1.0.0'),
      version: '1.0.0',
      sha256: 'custom-unverified',
      scope: 'public',
      organizationId: null,
      source: 'local-market',
      installed: true,
      updatedAt: '2026-07-30T02:00:00.000Z',
      sourceKey: marketSourceKey({ type: 'local', path: path.join(root, 'origin-a') }),
    });

    const snapshot = await h.service.snapshot();
    expect(snapshot.items[0]?.installState).toBe('conflict');

    const detail = await h.service.detail(customMarketPluginId('team-lib', 'alpha'));
    await expect(
      h.service.install(customMarketPluginId('team-lib', 'alpha'), {
        expectedReleaseId: customMarketReleaseId("team-lib", "alpha", "2.0.0"),
        expectedManifest: detail.manifest,
        expectedInstalledApproval: APPROVED_INSTALL_TOKEN,
        allowSourceReplacement: true,
      }, TEST_INSTALL_CONTEXT),
    ).resolves.toMatchObject({ ghost: { manifest: { version: '2.0.0' } } });
    expect(runtime.install.mock.calls[0]?.[1]).toMatchObject({
      manifestCap: ghostManifest('alpha', '2.0.0'),
      sourceChanged: true,
    });
    expect(h.ledger.installationForGhost('alpha')).toMatchObject({
      sourceKey: marketSourceKey({ type: 'local', path: dirB }),
      version: '2.0.0',
      installed: true,
    });
  });

  it('shows the identity of the packed source and rejects a same-name source swap during the confirmation', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dirA = writeLocalMarket(path.join(root, 'a'), 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const dirB = writeLocalMarket(path.join(root, 'b'), 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir: dirA }]);
    runtime.install.mockResolvedValue(installedGhost(root, 'alpha'));
    const pluginId = customMarketPluginId('team-lib', 'alpha');
    const detail = await h.service.detail(pluginId);
    expect(detail.sourceIdentity).toEqual({ kind: 'local', sourceId: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/) });
    expect(JSON.stringify(detail)).not.toContain(root);
    const prompt = vi.fn<PluginMarketInstallContext['consent']['prompt']>(async () => {
      h.sourceStore.remove('team-lib');
      h.sourceStore.add({ name: 'team-lib', addedAt: '2026-07-30T00:00:00.000Z', lastSyncedAt: '2026-07-30T01:00:00.000Z',
        lastRevision: null, source: { type: 'local', path: dirB } });
      return true;
    });
    await expect(h.service.install(pluginId, { expectedReleaseId: customMarketReleaseId('team-lib', 'alpha', '1.0.0'),
      expectedManifest: detail.manifest }, { consent: { prompt, initiator: 'user' } })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(prompt.mock.calls[0]?.[0]).toMatchObject({ origin: 'custom-market', originLabel: 'team-lib', originSource: detail.sourceIdentity });
    expect(JSON.stringify(prompt.mock.calls[0]?.[0])).not.toContain(root);
    expect(runtime.install).not.toHaveBeenCalled();
  });

  it('reports which source the installed copy came from so a lost receipt for A never matches B', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dirA = writeLocalMarket(path.join(root, 'a'), 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const dirB = writeLocalMarket(path.join(root, 'b'), 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir: dirA }]);
    runtime.install.mockImplementation(async () => {
      const ghost = installedGhost(root, 'alpha');
      runtime.ghosts = [ghost];
      return ghost;
    });
    const pluginId = customMarketPluginId('team-lib', 'alpha');
    const releaseId = customMarketReleaseId('team-lib', 'alpha', '1.0.0');
    const prompt = vi.fn<PluginMarketInstallContext['consent']['prompt']>(async () => true);
    await h.service.install(pluginId, { expectedReleaseId: releaseId, expectedManifest: (await h.service.detail(pluginId)).manifest },
      { consent: { prompt, initiator: 'user' } });
    const attemptA = (prompt.mock.calls[0]?.[0] as { originSource?: { sourceId?: string } }).originSource?.sourceId;
    expect(attemptA).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(await h.service.detail(pluginId)).toMatchObject({ installState: 'installed', installedSourceId: attemptA });

    h.sourceStore.remove('team-lib');
    h.sourceStore.add({ name: 'team-lib', addedAt: '2026-07-30T00:00:00.000Z', lastSyncedAt: '2026-07-30T01:00:00.000Z',
      lastRevision: null, source: { type: 'local', path: dirB } });
    const beforeB = await h.service.detail(pluginId);
    expect(beforeB.sourceIdentity?.sourceId).not.toBe(attemptA);
    expect(beforeB).toMatchObject({ installState: 'conflict', installedSourceId: attemptA });
    await h.service.install(pluginId, { expectedReleaseId: releaseId, expectedManifest: beforeB.manifest,
      expectedInstalledApproval: APPROVED_INSTALL_TOKEN, allowSourceReplacement: true }, TEST_INSTALL_CONTEXT);

    const afterB = await h.service.detail(pluginId);
    expect(afterB).toMatchObject({ installState: 'installed', releaseId, installedSourceId: beforeB.sourceIdentity?.sourceId });
    expect(afterB.installedSourceId).not.toBe(attemptA);
    expect(JSON.stringify(afterB)).not.toContain(root);
  });

  async function currentSourceKeyId(): Promise<string> {
    const sourceIds = createMarketSourceIdOf(
      path.join(runtime.userDataRoot, 'owners', runtime.session.dataOwnerId ?? 'local', 'plugin-market', SOURCE_ID_KEY_DIR),
    );
    await sourceIds.prepare!();
    return sourceIds.keyId()!;
  }

  async function installedAlphaWithUpdate(record: { source?: 'local-market' | 'git-market'; binding?: (sourceKey: string, rawManifestSha256: string) => object; oldFields?: Record<string, unknown>; nextFields?: Record<string, unknown> }) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha', version: '2.0.0' }]);
    if (record.nextFields) {
      fs.writeFileSync(path.join(dir, 'plugins', 'alpha', 'ghost.json'), JSON.stringify(ghostManifest('alpha', '2.0.0', record.nextFields)));
    }
    const h = harness([], [{ name: 'team-lib', dir }]);
    const installedDir = path.join(root, 'installed-alpha');
    fs.mkdirSync(installedDir, { recursive: true });
    const rawManifest = JSON.stringify(ghostManifest('alpha', '1.0.0', record.oldFields));
    fs.writeFileSync(path.join(installedDir, 'ghost.json'), rawManifest);
    runtime.ghosts = [{ manifest: ghostManifest('alpha', '1.0.0', record.oldFields), dir: installedDir, enabled: true }];
    const sourceKey = marketSourceKey({ type: 'local', path: dir });
    const rawManifestSha256 = crypto.createHash('sha256').update(rawManifest).digest('hex');
    const pluginId = customMarketPluginId('team-lib', 'alpha');
    h.ledger.upsertInstallation({
      pluginId, ghostId: 'alpha', releaseId: customMarketReleaseId('team-lib', 'alpha', '1.0.0'), version: '1.0.0',
      sha256: 'custom-unverified', scope: 'public', organizationId: null, source: record.source ?? 'local-market',
      installed: true, updatedAt: '2026-07-30T02:00:00.000Z', sourceKey,
      manifestDigest: ghostManifestDigest(ghostManifest('alpha', '1.0.0', record.oldFields)), rawManifestSha256,
      ...(record.binding
        ? { sourceIdBinding: record.binding(sourceKey, rawManifestSha256) as NonNullable<PluginMarketInstallationRecord['sourceIdBinding']> }
        : {}),
    });
    runtime.install.mockImplementation(async () => {
      const upgraded = installedGhost(root, 'alpha', '2.0.0');
      runtime.ghosts = [upgraded];
      return upgraded;
    });
    return { h, pluginId, sourceKey };
  }

  it.each(['installed', 'failed', 'superseded'] as const)(
    'keeps the reviewed custom archive until the delayed attempt is %s',
    async (outcome) => {
      const { h, pluginId } = await installedAlphaWithUpdate({});
      const detail = await h.service.detail(pluginId);
      const onProgress = vi.fn();
      const prompt = Object.assign(vi.fn(async () => true), {
        requestOutcome: vi.fn(async () => 'defer' as const),
      });
      let turnRunning = true;
      const untrack = trackPluginEngineSession('alpha', { isTurnRunning: () => turnRunning });
      const schedule = () => h.service.install(pluginId, {
        expectedManifest: detail.manifest,
        expectedReleaseId: detail.releaseId,
        expectedInstalledApproval: APPROVED_INSTALL_TOKEN,
      }, { consent: { prompt, initiator: 'user' }, onProgress });
      try {
        expect((await schedule()).deferred).toBe(true);
        const reviewed = runtime.inspect.mock.lastCall?.[0] as string;
        expect(fs.existsSync(reviewed)).toBe(true);
        const bytes = fs.readFileSync(reviewed);
        expect(runtime.install).not.toHaveBeenCalled();
        onProgress.mockClear();

        const install = runtime.install.getMockImplementation()!;
        let finishStarted: (() => void) | undefined;
        const started = new Promise<void>(resolve => { finishStarted = resolve; });
        let unblock: (() => void) | undefined;
        const blocked = new Promise<void>(resolve => { unblock = resolve; });
        runtime.install.mockImplementationOnce(async (archive, options) => {
          if (outcome === 'superseded') finishStarted?.();
          expect(archive).toBe(reviewed);
          expect(fs.readFileSync(archive)).toEqual(bytes);
          if (outcome === 'failed') throw new Error('local installation rejected');
          if (outcome === 'superseded') {
            await blocked;
          }
          options.beforeRuntimeStopInLock?.();
          return install(archive, options);
        });

        turnRunning = false;
        const drain = h.service.drainDeferredManualUpgrades('alpha');
        if (outcome === 'superseded') {
          await Promise.race([started, drain]);
          try {
            turnRunning = true;
            expect((await schedule()).deferred).toBe(true);
            const replacement = runtime.inspect.mock.lastCall?.[0] as string;
            expect(replacement).not.toBe(reviewed);
            expect(fs.existsSync(reviewed)).toBe(true);
          } finally {
            turnRunning = false;
            unblock?.();
            await drain;
          }
          expect(h.ledger.installationForGhost('alpha')?.version).toBe('1.0.0');
          expect(h.service.pendingManualUpgradeCount()).toBe(1);
          await h.service.drainDeferredManualUpgrades('alpha');
        } else {
          await drain;
          expect(runtime.inspect).toHaveBeenCalledTimes(1);
        }
        expect(fs.existsSync(reviewed)).toBe(false);
        expect(h.service.pendingManualUpgradeCount()).toBe(0);
        expect(h.ledger.installationForGhost('alpha')?.version).toBe(outcome === 'failed' ? '1.0.0' : '2.0.0');
        const failed = onProgress.mock.calls.some(([progress]) => progress.download.phase === 'failed');
        expect(failed).toBe(outcome === 'failed');
      } finally {
        untrack();
        h.service.disposeIdleUpgradeGate();
      }
    },
  );

  it('waits for the user when an update turns off the task settings card', async () => {
    const { h, pluginId } = await installedAlphaWithUpdate({
      oldFields: { agent: { tasks: true } },
      nextFields: { agent: { tasks: true }, showTaskPreferences: false },
    });
    const old = runtime.ghosts[0];
    const prompt = vi.fn<PluginMarketInstallContext['consent']['prompt']>(async () => false);

    const held = await h.service.snapshot();
    expect(held.items[0]).toMatchObject({ installState: 'update-available', updateRequiresConsent: true });
    const detail = await h.service.detail(pluginId);
    const update = () => h.service.install(pluginId, { expectedReleaseId: detail.releaseId, expectedManifest: detail.manifest,
      expectedInstalledApproval: APPROVED_INSTALL_TOKEN }, { consent: { prompt, initiator: 'user' } });
    await expect(update()).rejects.toMatchObject({ code: 'MUTATION_CANCELLED' });
    expect(runtime.install).not.toHaveBeenCalled();
    expect(runtime.ghosts).toEqual([old]);
    expect(h.ledger.installationForGhost('alpha')?.version).toBe('1.0.0');

    prompt.mockResolvedValue(true);
    await update();
    expect(prompt.mock.lastCall?.[0]).toMatchObject({
      origin: 'custom-market',
      facts: { kind: 'update', added: [{ key: 'agent:tasks' }], risks: [{ consequence: 'unrestrictedTasks' }] },
    });
    expect(runtime.install).toHaveBeenCalledOnce();
  });

  it('holds a background update whose actual source changed and asks before switching', async () => {
    const keyId = await currentSourceKeyId();
    const { h, pluginId } = await installedAlphaWithUpdate({
      binding: (sourceKey, rawManifestSha256) => ({
        sourceId: 'AAAAAAAAAAAAAAAAAAAAAA', sourceKey, rawManifestSha256, keyId, approval: APPROVED_INSTALL_TOKEN,
      }),
    });

    const held = await h.service.snapshot();
    expect(runtime.install).not.toHaveBeenCalled();
    expect(held.items[0]).toMatchObject({ installState: 'update-available', updateRequiresConsent: true,
      installedSourceId: 'AAAAAAAAAAAAAAAAAAAAAA' });

    const detail = await h.service.detail(pluginId);
    const prompt = vi.fn<PluginMarketInstallContext['consent']['prompt']>(async () => true);
    await h.service.install(pluginId, { expectedReleaseId: detail.releaseId, expectedManifest: detail.manifest,
      expectedInstalledApproval: APPROVED_INSTALL_TOKEN }, { consent: { prompt, initiator: 'user' } });
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(prompt.mock.calls[0]?.[0]).toMatchObject({ origin: 'custom-market', originSourceChanged: true,
      originSource: detail.sourceIdentity, facts: { kind: 'install', version: '2.0.0' } });
    expect(runtime.install).toHaveBeenCalledTimes(1);
    expect(runtime.install.mock.calls[0]?.[1]).toMatchObject({ sourceChanged: true });
    expect(h.ledger.installationForGhost('alpha')?.sourceIdBinding?.sourceId).toBe(detail.sourceIdentity?.sourceId);
    expect(await h.service.detail(pluginId)).not.toHaveProperty('updateRequiresConsent');
  });

  it('shows mutated same-version holds while an older deferred package is queued and clears them once that release installs', async () => {
    const { h, pluginId } = await installedAlphaWithUpdate({});
    const detail = await h.service.detail(pluginId);
    const source = h.sourceStore.list()[0]!;
    const marketDir = source.source.type === 'local' ? source.source.path : '';
    const untrack = trackPluginEngineSession('alpha', { isTurnRunning: () => true });
    const prompt = Object.assign(vi.fn(async () => true), { requestOutcome: vi.fn(async () => 'defer' as const) });
    try {
      const result = await h.service.install(pluginId, {
        expectedManifest: detail.manifest, expectedReleaseId: detail.releaseId,
        expectedInstalledApproval: APPROVED_INSTALL_TOKEN,
      }, { consent: { prompt, initiator: 'user' } });
      expect(result.deferred).toBe(true);
      fs.writeFileSync(path.join(marketDir, 'plugins', 'alpha', 'ghost.json'),
        JSON.stringify({ ...ghostManifest('alpha', '2.0.0'), agent: { tasks: true } }));
      untrack();
      const snapshot = await h.service.snapshot();
      const newer = h.service.listAutomaticUpdateAttention();
      expect(newer).toHaveLength(1);
      expect(snapshot.items.find(item => item.pluginId === pluginId)?.updateScheduled).toBeUndefined();
      await h.service.drainDeferredManualUpgrades('alpha');
      expect(h.service.pendingManualUpgradeCount()).toBe(0);
      expect(h.ledger.installationForGhost('alpha')?.version).toBe('2.0.0');
      expect(h.service.listAutomaticUpdateAttention()).toEqual([]);
      const after = await h.service.snapshot({ discoveryOnly: true });
      expect(after.items.find(item => item.pluginId === pluginId)?.installState).toBe('installed');
    } finally {
      untrack();
      h.service.disposeIdleUpgradeGate();
    }
  });

  it('clears the matching custom hold after its deferred package completes', async () => {
    const { h, pluginId } = await installedAlphaWithUpdate({});
    const source = h.sourceStore.list()[0]!;
    const marketDir = source.source.type === 'local' ? source.source.path : '';
    fs.writeFileSync(path.join(marketDir, 'plugins', 'alpha', 'ghost.json'),
      JSON.stringify({ ...ghostManifest('alpha', '2.0.0'), agent: { tasks: true } }));
    await h.service.snapshot();
    expect(h.service.listAutomaticUpdateAttention()).toHaveLength(1);
    const detail = await h.service.detail(pluginId);
    const untrack = trackPluginEngineSession('alpha', { isTurnRunning: () => true });
    const prompt = Object.assign(vi.fn(async () => true), { requestOutcome: vi.fn(async () => 'defer' as const) });
    try {
      const result = await h.service.install(pluginId, {
        expectedManifest: detail.manifest, expectedReleaseId: detail.releaseId,
        expectedInstalledApproval: APPROVED_INSTALL_TOKEN,
      }, { consent: { prompt, initiator: 'user' } });
      expect(result.deferred).toBe(true);
      expect(h.service.listAutomaticUpdateAttention()).toEqual([]);
      untrack();
      await h.service.drainDeferredManualUpgrades('alpha');
      expect(h.service.pendingManualUpgradeCount()).toBe(0);
      expect(h.service.listAutomaticUpdateAttention()).toEqual([]);
      await h.service.snapshot({ discoveryOnly: true });
      expect(h.service.listAutomaticUpdateAttention()).toEqual([]);
    } finally {
      untrack();
      h.service.disposeIdleUpgradeGate();
    }
  });

  it('clears unactionable same-version custom holds when that release completes immediately', async () => {
    const { h, pluginId } = await installedAlphaWithUpdate({});
    const detail = await h.service.detail(pluginId);
    const source = h.sourceStore.list()[0]!;
    const marketDir = source.source.type === 'local' ? source.source.path : '';
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const install = runtime.install.getMockImplementation()!;
    runtime.install.mockImplementationOnce(async (archive, options) => {
      entered.resolve();
      await release.promise;
      return install(archive, options);
    });
    const pending = h.service.install(pluginId, {
      expectedManifest: detail.manifest, expectedReleaseId: detail.releaseId,
      expectedInstalledApproval: APPROVED_INSTALL_TOKEN,
    }, TEST_INSTALL_CONTEXT);
    try {
      await entered.promise;
      fs.writeFileSync(path.join(marketDir, 'plugins', 'alpha', 'ghost.json'),
        JSON.stringify({ ...ghostManifest('alpha', '2.0.0'), agent: { tasks: true } }));
      await h.service.snapshot();
      expect(h.service.listAutomaticUpdateAttention()).toHaveLength(1);
      release.resolve();
      await pending;
      expect(h.service.listAutomaticUpdateAttention()).toEqual([]);
      const after = await h.service.snapshot({ discoveryOnly: true });
      expect(after.items.find(item => item.pluginId === pluginId)?.installState).toBe('installed');
    } finally {
      release.resolve();
      await pending.catch(() => undefined);
      h.service.disposeIdleUpgradeGate();
    }
  });

  it('preserves a newer-version custom hold when an older automatic custom upgrade finishes', async () => {
    const { h, pluginId } = await installedAlphaWithUpdate({});
    const source = h.sourceStore.list()[0]!;
    const marketDir = source.source.type === 'local' ? source.source.path : '';
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const install = runtime.install.getMockImplementation()!;
    runtime.install.mockImplementationOnce(async (archive, options) => {
      entered.resolve();
      await release.promise;
      return install(archive, options);
    });
    const pendingAuto = h.service.snapshot();
    try {
      await entered.promise;
      fs.writeFileSync(path.join(marketDir, 'plugins', 'alpha', 'ghost.json'),
        JSON.stringify({ ...ghostManifest('alpha', '3.0.0'), agent: { tasks: true } }));
      await h.service.snapshot({ customSourcesOnly: true });
      const heldV3 = h.service.listAutomaticUpdateAttention();
      expect(heldV3).toEqual([expect.objectContaining({
        pluginId,
        releaseKey: customMarketReleaseId(source.name, 'alpha', '3.0.0'),
      })]);
      release.resolve();
      await pendingAuto;
      expect(h.ledger.installationForGhost('alpha')?.version).toBe('2.0.0');
      expect(h.service.listAutomaticUpdateAttention()).toEqual(heldV3);
      h.service.settleManualMarketInstall(pluginId, false, 'alpha', customMarketReleaseId(source.name, 'alpha', '2.0.0'));
      expect(h.service.listAutomaticUpdateAttention()).toEqual(heldV3);
      const after = await h.service.snapshot({ discoveryOnly: true });
      expect(after.items.find(item => item.pluginId === pluginId)).toMatchObject({
        version: '3.0.0',
        installState: 'update-available',
        updateRequiresConsent: true,
      });
      h.service.settleManualMarketInstall(pluginId, false, 'alpha', customMarketReleaseId(source.name, 'alpha', '3.0.0'));
      expect(h.service.listAutomaticUpdateAttention()).toEqual([]);
    } finally {
      release.resolve();
      await pendingAuto.catch(() => undefined);
      h.service.disposeIdleUpgradeGate();
    }
  });

  it('prunes custom attention holds when a plugin disappears from a healthy source while keeping holds for unavailable sources', async () => {
    const { h } = await installedAlphaWithUpdate({});
    const onConsentHoldsChanged = vi.fn();
    h.service.setConsentHoldsChangedListener(onConsentHoldsChanged);
    const sourceEntry = h.sourceStore.list()[0]!;
    const marketDir = sourceEntry.source.type === 'local' ? sourceEntry.source.path : '';
    const backupDir = `${marketDir}-offline`;
    fs.writeFileSync(
      path.join(marketDir, 'plugins', 'alpha', 'ghost.json'),
      JSON.stringify({ ...ghostManifest('alpha', '2.0.0'), agent: { tasks: true } }),
    );

    await h.service.snapshot();
    const initial = h.service.listAutomaticUpdateAttention();
    expect(initial).toHaveLength(1);
    expect(initial[0]?.sourceUnavailable).toBeUndefined();

    onConsentHoldsChanged.mockClear();
    fs.renameSync(marketDir, backupDir);
    try {
      await h.service.snapshot({ discoveryOnly: true });
      expect(h.service.listAutomaticUpdateAttention()).toEqual([{ ...initial[0], sourceUnavailable: true }]);
      expect(onConsentHoldsChanged).toHaveBeenCalledOnce();
    } finally {
      fs.renameSync(backupDir, marketDir);
    }

    onConsentHoldsChanged.mockClear();
    await h.service.snapshot({ discoveryOnly: true });
    expect(h.service.listAutomaticUpdateAttention()).toEqual(initial);
    expect(onConsentHoldsChanged).toHaveBeenCalledOnce();

    onConsentHoldsChanged.mockClear();
    fs.writeFileSync(
      path.join(marketDir, '.agents', 'plugins', 'marketplace.json'),
      JSON.stringify({ name: 'team-lib', plugins: [] }),
    );
    await h.service.snapshot({ discoveryOnly: true });
    expect(h.service.listAutomaticUpdateAttention()).toEqual([]);
    expect(onConsentHoldsChanged).toHaveBeenCalledOnce();
  });

  it('ignores an older custom discovery after a newer discovery retains the hold', async () => {
    const { h } = await installedAlphaWithUpdate({});
    const source = h.sourceStore.list()[0]!;
    const marketDir = source.source.type === 'local' ? source.source.path : '';
    fs.writeFileSync(path.join(marketDir, 'plugins', 'alpha', 'ghost.json'),
      JSON.stringify({ ...ghostManifest('alpha', '2.0.0'), agent: { tasks: true } }));
    try {
      await h.service.snapshot();
      expect(h.service.listAutomaticUpdateAttention()).toHaveLength(1);
      const older = h.service.beginAttentionDiscovery();
      const newer = h.service.beginAttentionDiscovery();
      h.service.noteAttentionAvailability({ ...runtime.session }, {
        discoveryGeneration: newer, customDiscovery: { entries: [], unavailableSourceNames: ['team-lib'] },
      });
      h.service.noteAttentionAvailability({ ...runtime.session }, {
        discoveryGeneration: older, customDiscovery: { entries: [], unavailableSourceNames: [] },
      });
      expect(h.service.listAutomaticUpdateAttention()).toHaveLength(1);
      h.service.noteAttentionAvailability({ ...runtime.session }, {
        discoveryGeneration: h.service.beginAttentionDiscovery(), customDiscovery: { entries: [], unavailableSourceNames: [] },
      });
      expect(h.service.listAutomaticUpdateAttention()).toEqual([]);
    } finally {
      h.service.disposeIdleUpgradeGate();
    }
  });

  it.each([
    ['an installation recorded before source ids', { source: 'git-market' as const }],
    ['a binding made with an earlier key', {
      source: 'git-market' as const,
      binding: (sourceKey: string, rawManifestSha256: string) => ({
        sourceId: 'AAAAAAAAAAAAAAAAAAAAAA', sourceKey, rawManifestSha256, keyId: 'oldKeyOldKey', approval: APPROVED_INSTALL_TOKEN,
      }),
    }],
    ['the same source', { source: 'local-market' as const, binding: 'current' as const }],
  ])('updates %s in the background and keeps its data', async (_label, input) => {
    const keyId = await currentSourceKeyId();
    let currentSourceId = '';
    const { h, pluginId } = await installedAlphaWithUpdate({
      source: input.source,
      ...('binding' in input
        ? {
            binding: input.binding === 'current'
              ? (sourceKey: string, rawManifestSha256: string) => ({
                  sourceId: currentSourceId, sourceKey, rawManifestSha256, keyId, approval: APPROVED_INSTALL_TOKEN,
                })
              : input.binding,
          }
        : {}),
    });
    currentSourceId = (await h.service.detail(pluginId)).sourceIdentity!.sourceId;
    if ('binding' in input && input.binding === 'current') {
      const record = h.ledger.installationForGhost('alpha')!;
      h.ledger.upsertInstallation({ ...record, sourceIdBinding: { ...record.sourceIdBinding!, sourceId: currentSourceId } });
    }
    await h.service.snapshot();
    expect(runtime.install).toHaveBeenCalledTimes(1);
    expect(runtime.install.mock.calls[0]?.[1]).not.toHaveProperty('sourceChanged');
    expect(h.ledger.installationForGhost('alpha')?.sourceIdBinding).toMatchObject({ sourceId: currentSourceId, keyId });
  });

  it('binds the installed source id to the record it was written with', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    runtime.install.mockImplementation(async () => {
      const ghost = installedGhost(root, 'alpha');
      runtime.ghosts = [ghost];
      return ghost;
    });
    const pluginId = customMarketPluginId('team-lib', 'alpha');
    const detail = await h.service.detail(pluginId);
    await h.service.install(pluginId, { expectedReleaseId: detail.releaseId, expectedManifest: detail.manifest }, TEST_INSTALL_CONTEXT);
    const record = h.ledger.installationForGhost('alpha')!;
    expect(record.sourceIdBinding).toEqual({
      sourceId: detail.sourceIdentity?.sourceId, sourceKey: record.sourceKey, rawManifestSha256: record.rawManifestSha256,
      keyId: await currentSourceKeyId(), approval: 'approved:00000000-0000-4000-8000-000000000001',
    });
    expect((await h.service.detail(pluginId)).installedSourceId).toBe(detail.sourceIdentity?.sourceId);

    h.ledger.upsertInstallation({ ...record, sourceKey: marketSourceKey({ type: 'local', path: path.join(root, 'elsewhere') }) });
    expect(await h.service.detail(pluginId)).not.toHaveProperty('installedSourceId');
    h.ledger.upsertInstallation({ ...record, sourceIdBinding: { ...record.sourceIdBinding!, rawManifestSha256: 'f'.repeat(64) } });
    expect(await h.service.detail(pluginId)).not.toHaveProperty('installedSourceId');
    h.ledger.upsertInstallation({ ...record, sourceIdBinding: 'broken' as unknown as typeof record.sourceIdBinding });
    expect(h.ledger.installationForGhost('alpha')).toMatchObject({ installed: true, pluginId });
    expect(await h.service.detail(pluginId)).not.toHaveProperty('installedSourceId');
    const legacy = { ...record };
    delete legacy.sourceIdBinding;
    h.ledger.upsertInstallation(legacy);
    expect((await h.service.detail(pluginId)).installedSourceId).toBe(detail.sourceIdentity?.sourceId);
  });

  it('pauses background updates and requires isolated confirmation when sourceIdBinding mismatches the committed approval under the same manifest', async () => {
    const keyId = await currentSourceKeyId();
    const { h, pluginId } = await installedAlphaWithUpdate({
      source: 'git-market',
      binding: (sourceKey, rawManifestSha256) => ({
        sourceId: 'AAAAAAAAAAAAAAAAAAAAAA',
        sourceKey,
        rawManifestSha256,
        keyId,
        approval: APPROVED_INSTALL_TOKEN,
      }),
    });

    const alignedDetail = await h.service.detail(pluginId);
    expect(alignedDetail).toMatchObject({
      installState: 'update-available',
      installedSourceId: 'AAAAAAAAAAAAAAAAAAAAAA',
      updateRequiresConsent: true,
    });
    const candidateSourceId = alignedDetail.sourceIdentity!.sourceId;

    const rotatedApproval = { state: 'approved' as const, revision: '00000000-0000-4000-8000-000000000002' };
    const rotatedToken = ghostInstallApprovalToken(rotatedApproval);
    runtime.ghosts = [{ ...runtime.ghosts[0]!, approval: rotatedApproval }];

    const mismatchedDiffSourceDetail = await h.service.detail(pluginId);
    expect(mismatchedDiffSourceDetail).toMatchObject({
      installState: 'update-available',
      updateRequiresConsent: true,
    });
    expect(mismatchedDiffSourceDetail).not.toHaveProperty('installedSourceId');

    const heldSnapshot = await h.service.snapshot();
    expect(runtime.install).not.toHaveBeenCalled();
    expect(heldSnapshot.items[0]).toMatchObject({
      installState: 'update-available',
      updateRequiresConsent: true,
    });
    expect(heldSnapshot.items[0]).not.toHaveProperty('installedSourceId');

    const recordBefore = h.ledger.installationForGhost('alpha')!;
    h.ledger.upsertInstallation({
      ...recordBefore,
      sourceIdBinding: { ...recordBefore.sourceIdBinding!, sourceId: candidateSourceId },
    });
    const mismatchedSameSourceDetail = await h.service.detail(pluginId);
    expect(mismatchedSameSourceDetail).toMatchObject({
      installState: 'update-available',
      updateRequiresConsent: true,
    });
    expect(mismatchedSameSourceDetail).not.toHaveProperty('installedSourceId');
    await h.service.snapshot();
    expect(runtime.install).not.toHaveBeenCalled();

    const bindingWithoutApproval = { ...recordBefore.sourceIdBinding! };
    delete bindingWithoutApproval.approval;
    h.ledger.upsertInstallation({ ...recordBefore, sourceIdBinding: bindingWithoutApproval });
    const missingApprovalDetail = await h.service.detail(pluginId);
    expect(missingApprovalDetail).toMatchObject({
      installState: 'update-available',
      updateRequiresConsent: true,
    });
    expect(missingApprovalDetail).not.toHaveProperty('installedSourceId');
    await h.service.snapshot();
    expect(runtime.install).not.toHaveBeenCalled();

    h.ledger.upsertInstallation({
      ...recordBefore,
      sourceIdBinding: { ...recordBefore.sourceIdBinding!, sourceId: candidateSourceId, approval: rotatedToken },
    });
    const alignedSameDetail = await h.service.detail(pluginId);
    expect(alignedSameDetail).toMatchObject({ installState: 'update-available', installedSourceId: candidateSourceId });
    expect(alignedSameDetail).not.toHaveProperty('updateRequiresConsent');

    runtime.install.mockImplementationOnce(async (_filePath: string, options: { beforeCommitInLock?: () => void }) => {
      h.ledger.upsertInstallation(recordBefore);
      options.beforeCommitInLock?.();
      throw new Error('should have rejected in beforeCommitInLock');
    });
    const racePrompt = vi.fn<PluginMarketInstallContext['consent']['prompt']>(async () => true);
    await expect(
      h.service.install(
        pluginId,
        {
          expectedReleaseId: alignedSameDetail.releaseId,
          expectedManifest: alignedSameDetail.manifest,
          expectedInstalledApproval: rotatedToken,
        },
        { consent: { prompt: racePrompt, initiator: 'user' } },
      ),
    ).rejects.toThrow('The installed Plugin came from another source');
    expect(racePrompt).not.toHaveBeenCalled();

    h.ledger.upsertInstallation(recordBefore);
    runtime.install.mockReset();
    runtime.install.mockImplementation(async (_filePath: string, options: { beforeCommitInLock?: () => void }) => {
      options.beforeCommitInLock?.();
      const upgraded = {
        ...installedGhost(path.dirname(runtime.ghosts[0]!.dir), 'alpha', '2.0.0'),
        approval: { state: 'approved' as const, revision: '00000000-0000-4000-8000-000000000003' },
      };
      runtime.ghosts = [upgraded];
      return upgraded;
    });
    const prompt = vi.fn<PluginMarketInstallContext['consent']['prompt']>(async () => true);
    await h.service.install(
      pluginId,
      {
        expectedReleaseId: mismatchedDiffSourceDetail.releaseId,
        expectedManifest: mismatchedDiffSourceDetail.manifest,
        expectedInstalledApproval: rotatedToken,
      },
      { consent: { prompt, initiator: 'user' } },
    );
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(prompt.mock.calls[0]?.[0]).toMatchObject({
      origin: 'custom-market',
      originSourceChanged: true,
      originSource: mismatchedDiffSourceDetail.sourceIdentity,
      facts: { kind: 'install', version: '2.0.0' },
    });
    expect(runtime.install).toHaveBeenCalledTimes(1);
    expect(runtime.install.mock.calls[0]?.[1]).toMatchObject({ sourceChanged: true });

    const afterUpdateDetail = await h.service.detail(pluginId);
    expect(afterUpdateDetail).toMatchObject({ installState: 'installed', installedSourceId: candidateSourceId });
    expect(afterUpdateDetail).not.toHaveProperty('updateRequiresConsent');

    const latestRecord = h.ledger.installationForGhost('alpha')!;
    const legacyGit = { ...latestRecord, source: 'git-market' as const };
    delete legacyGit.sourceIdBinding;
    h.ledger.upsertInstallation(legacyGit);
    expect(await h.service.detail(pluginId)).not.toHaveProperty('installedSourceId');

    h.ledger.upsertInstallation({ ...legacyGit, source: 'local-market' });
    expect((await h.service.detail(pluginId)).installedSourceId).toBe(candidateSourceId);
  });

  it('blocks a queued idle custom update when the approval receipt mismatches sourceIdBinding before drain, while still draining legacy unverified records', async () => {
    const keyId = await currentSourceKeyId();
    const { h, pluginId } = await installedAlphaWithUpdate({
      source: 'git-market',
      binding: (sourceKey, rawManifestSha256) => ({
        sourceId: 'AAAAAAAAAAAAAAAAAAAAAA',
        sourceKey,
        rawManifestSha256,
        keyId,
        approval: APPROVED_INSTALL_TOKEN,
      }),
    });
    const candidateSourceId = (await h.service.detail(pluginId)).sourceIdentity!.sourceId;
    const recordV1 = h.ledger.installationForGhost('alpha')!;
    h.ledger.upsertInstallation({
      ...recordV1,
      sourceIdBinding: { ...recordV1.sourceIdBinding!, sourceId: candidateSourceId },
    });

    let globalBusy = true;
    let nowMs = 1_000_000;
    h.service.configureIdleUpgradeGate({
      readSyncGlobalBusy: () => globalBusy,
      readAsyncGlobalBusy: async () => globalBusy,
      readPluginLastActivityAt: () => null,
      readSystemIdle: () => ({ idleState: 'active', idleTimeSeconds: 0 }),
      now: () => nowMs,
      setIntervalFn: () => 0 as unknown as ReturnType<typeof setInterval>,
      clearIntervalFn: () => undefined,
    });
    try {
      await h.service.snapshot({ trigger: 'foreground' });
      expect(runtime.install).not.toHaveBeenCalled();
      expect(h.service.pendingIdleUpgradeCount()).toBe(1);

      const rotatedApproval = { state: 'approved' as const, revision: '00000000-0000-4000-8000-000000000002' };
      runtime.ghosts = [{ ...runtime.ghosts[0]!, approval: rotatedApproval }];

      globalBusy = false;
      nowMs += 10 * 60_000;
      await h.service.runIdleUpgradeCheck();
      expect(runtime.install).not.toHaveBeenCalled();
      expect(h.service.pendingIdleUpgradeCount()).toBe(0);
      const detailAfterDrain = await h.service.detail(pluginId);
      expect(detailAfterDrain).toMatchObject({ installState: 'update-available', updateRequiresConsent: true });
      expect(detailAfterDrain).not.toHaveProperty('installedSourceId');

      const legacyRecord = { ...h.ledger.installationForGhost('alpha')! };
      delete legacyRecord.sourceIdBinding;
      h.ledger.upsertInstallation(legacyRecord);
      globalBusy = true;
      await h.service.snapshot({ trigger: 'foreground' });
      expect(runtime.install).not.toHaveBeenCalled();
      expect(h.service.pendingIdleUpgradeCount()).toBe(1);

      globalBusy = false;
      nowMs += 10 * 60_000;
      await h.service.runIdleUpgradeCheck();
      expect(runtime.install).toHaveBeenCalledTimes(1);
      expect(runtime.install.mock.calls[0]?.[1]).not.toHaveProperty('sourceChanged');
      expect(h.service.pendingIdleUpgradeCount()).toBe(0);
    } finally {
      h.service.disposeIdleUpgradeGate();
    }
  });

  it('requires confirmation and isolation when sourceIdBinding.keyId is missing or malformed, while preserving valid earlier keyId and legacy records', async () => {
    for (const badKeyId of [undefined, '', 'bad', 'not-valid!!!'] as const) {
      runtime.install.mockReset();
      const { h, pluginId } = await installedAlphaWithUpdate({
        source: 'git-market',
        binding: (sourceKey, rawManifestSha256) => ({
          sourceId: 'AAAAAAAAAAAAAAAAAAAAAA',
          sourceKey,
          rawManifestSha256,
          ...(badKeyId !== undefined ? { keyId: badKeyId } : {}),
          approval: APPROVED_INSTALL_TOKEN,
        }),
      });
      const detail = await h.service.detail(pluginId);
      expect(detail).toMatchObject({ installState: 'update-available', updateRequiresConsent: true });
      expect(detail).not.toHaveProperty('installedSourceId');

      await h.service.snapshot();
      expect(runtime.install).not.toHaveBeenCalled();

      const prompt = vi.fn<PluginMarketInstallContext['consent']['prompt']>(async () => true);
      await h.service.install(
        pluginId,
        {
          expectedReleaseId: detail.releaseId,
          expectedManifest: detail.manifest,
          expectedInstalledApproval: APPROVED_INSTALL_TOKEN,
        },
        { consent: { prompt, initiator: 'user' } },
      );
      expect(prompt).toHaveBeenCalledTimes(1);
      expect(prompt.mock.calls[0]?.[0]).toMatchObject({
        origin: 'custom-market',
        originSourceChanged: true,
        facts: { kind: 'install', version: '2.0.0' },
      });
      expect(runtime.install).toHaveBeenCalledTimes(1);
      expect(runtime.install.mock.calls[0]?.[1]).toMatchObject({ sourceChanged: true });
    }

    runtime.install.mockReset();
    const earlierKey = await installedAlphaWithUpdate({
      source: 'git-market',
      binding: (sourceKey, rawManifestSha256) => ({
        sourceId: 'AAAAAAAAAAAAAAAAAAAAAA',
        sourceKey,
        rawManifestSha256,
        keyId: 'oldKeyOldKey',
        approval: APPROVED_INSTALL_TOKEN,
      }),
    });
    const earlierDetail = await earlierKey.h.service.detail(earlierKey.pluginId);
    expect(earlierDetail).toMatchObject({ installState: 'update-available' });
    expect(earlierDetail).not.toHaveProperty('installedSourceId');
    expect(earlierDetail).not.toHaveProperty('updateRequiresConsent');
    await earlierKey.h.service.snapshot();
    expect(runtime.install).toHaveBeenCalledTimes(1);
    expect(runtime.install.mock.calls[0]?.[1]).not.toHaveProperty('sourceChanged');

    runtime.install.mockReset();
    const legacy = await installedAlphaWithUpdate({ source: 'git-market' });
    const legacyDetail = await legacy.h.service.detail(legacy.pluginId);
    expect(legacyDetail).toMatchObject({ installState: 'update-available' });
    expect(legacyDetail).not.toHaveProperty('installedSourceId');
    expect(legacyDetail).not.toHaveProperty('updateRequiresConsent');
    await legacy.h.service.snapshot();
    expect(runtime.install).toHaveBeenCalledTimes(1);
    expect(runtime.install.mock.calls[0]?.[1]).not.toHaveProperty('sourceChanged');
  });

  it('exposes explicit isolated recovery from market detail when the marketplace still serves the same version under a sourceIdBinding receipt mismatch', async () => {
    const keyId = await currentSourceKeyId();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha', version: '1.0.0' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    const installedDir = path.join(root, 'installed-alpha');
    fs.mkdirSync(installedDir, { recursive: true });
    const rawManifest = JSON.stringify(ghostManifest('alpha', '1.0.0'));
    fs.writeFileSync(path.join(installedDir, 'ghost.json'), rawManifest);
    runtime.ghosts = [{ manifest: ghostManifest('alpha', '1.0.0'), dir: installedDir, enabled: true }];
    const sourceKey = marketSourceKey({ type: 'local', path: dir });
    const rawManifestSha256 = crypto.createHash('sha256').update(rawManifest).digest('hex');
    const pluginId = customMarketPluginId('team-lib', 'alpha');
    const releaseId = customMarketReleaseId('team-lib', 'alpha', '1.0.0');
    const candidateSourceId = (await h.service.detail(pluginId)).sourceIdentity!.sourceId;

    h.ledger.upsertInstallation({
      pluginId, ghostId: 'alpha', releaseId, version: '1.0.0',
      sha256: 'custom-unverified', scope: 'public', organizationId: null, source: 'git-market',
      installed: true, updatedAt: '2026-11-30T12:00:00.000Z', sourceKey,
      manifestDigest: ghostManifestDigest(ghostManifest('alpha', '1.0.0')), rawManifestSha256,
      sourceIdBinding: {
        sourceId: candidateSourceId, sourceKey, rawManifestSha256, keyId, approval: APPROVED_INSTALL_TOKEN,
      },
    });

    const aligned = await h.service.detail(pluginId);
    expect(aligned).toMatchObject({ installState: 'installed', installedSourceId: candidateSourceId });
    expect(aligned).not.toHaveProperty('updateRequiresConsent');

    const rotatedApproval = { state: 'approved' as const, revision: '00000000-0000-4000-8000-000000000002' };
    const rotatedToken = ghostInstallApprovalToken(rotatedApproval);
    runtime.ghosts = [{ ...runtime.ghosts[0]!, approval: rotatedApproval }];

    const recoveryDetail = await h.service.detail(pluginId);
    expect(recoveryDetail).toMatchObject({
      releaseId,
      version: '1.0.0',
      installState: 'update-available',
      updateRequiresConsent: true,
    });
    expect(recoveryDetail).not.toHaveProperty('installedSourceId');

    const heldSnap = await h.service.snapshot();
    expect(runtime.install).not.toHaveBeenCalled();
    expect(heldSnap.items[0]).toMatchObject({
      releaseId,
      installState: 'update-available',
      updateRequiresConsent: true,
    });
    expect(heldSnap.items[0]).not.toHaveProperty('installedSourceId');

    runtime.install.mockImplementation(async (_filePath: string, options: { beforeCommitInLock?: () => void }) => {
      options.beforeCommitInLock?.();
      const recovered = {
        ...installedGhost(root, 'alpha', '1.0.0'),
        approval: { state: 'approved' as const, revision: '00000000-0000-4000-8000-000000000003' },
      };
      runtime.ghosts = [recovered];
      return recovered;
    });
    const prompt = vi.fn<PluginMarketInstallContext['consent']['prompt']>(async () => true);
    await h.service.install(
      pluginId,
      {
        expectedReleaseId: recoveryDetail.releaseId,
        expectedManifest: recoveryDetail.manifest,
        expectedInstalledApproval: rotatedToken,
        allowSourceReplacement: false,
      },
      { consent: { prompt, initiator: 'user' } },
    );
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(prompt.mock.calls[0]?.[0]).toMatchObject({
      origin: 'custom-market',
      originSourceChanged: true,
      originSource: recoveryDetail.sourceIdentity,
      facts: { kind: 'install', version: '1.0.0' },
    });
    expect(runtime.install).toHaveBeenCalledTimes(1);
    expect(runtime.install.mock.calls[0]?.[1]).toMatchObject({ sourceChanged: true });

    const recoveredDetail = await h.service.detail(pluginId);
    expect(recoveredDetail).toMatchObject({
      releaseId,
      installState: 'installed',
      installedSourceId: candidateSourceId,
    });
    expect(recoveredDetail).not.toHaveProperty('updateRequiresConsent');
  });

  it('rejects the install when the source vanishes before the commit point', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    const pluginId = customMarketPluginId('team-lib', 'alpha');
    const detail = await h.service.detail(pluginId);

    const realGet = MarketSourceStore.prototype.get;
    let gets = 0;
    const spy = vi.spyOn(MarketSourceStore.prototype, 'get').mockImplementation(function (
      this: MarketSourceStore,
      name: string,
    ) {
      gets += 1;
      if (gets > 1) return null;
      return realGet.call(this, name);
    });
    try {
      await expect(
        h.service.install(pluginId, {
          expectedReleaseId: customMarketReleaseId("team-lib", "alpha", "1.0.0"),
          expectedManifest: detail.manifest,
        }, TEST_INSTALL_CONTEXT),
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(runtime.install).not.toHaveBeenCalled();
      expect(gets).toBeGreaterThan(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps a stale custom record out of automatic updates but allows explicit replacement', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [
      { rel: 'plugins/alpha', id: 'alpha', version: '2.0.0' },
    ]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    const replacedManifest = {
      ...ghostManifest('alpha', '1.0.0'),
      description: 'locally installed replacement',
      slots: ['notify', 'network'],
    };
    const installedDir = path.join(root, 'installed-replacement');
    fs.mkdirSync(installedDir, { recursive: true });
    fs.writeFileSync(path.join(installedDir, 'ghost.json'), JSON.stringify(replacedManifest));
    runtime.ghosts = [{ manifest: replacedManifest, dir: installedDir, enabled: true }];
    runtime.install.mockResolvedValue({
      manifest: ghostManifest('alpha', '2.0.0'),
      dir: '/ghosts/market-alpha',
      enabled: true,
    });
    h.ledger.upsertInstallation({
      pluginId: customMarketPluginId('team-lib', 'alpha'),
      ghostId: 'alpha',
      releaseId: customMarketReleaseId('team-lib', 'alpha', '1.0.0'),
      version: '1.0.0',
      sha256: 'custom-unverified',
      scope: 'public',
      organizationId: null,
      source: 'local-market',
      installed: true,
      updatedAt: '2026-07-30T02:00:00.000Z',
      sourceKey: marketSourceKey({ type: 'local', path: dir }),
      manifestDigest: ghostManifestDigest(ghostManifest('alpha', '1.0.0')),
    });

    const snapshot = await h.service.snapshot();
    expect(snapshot.items[0]?.installState).toBe('conflict');

    const detail = await h.service.detail(customMarketPluginId('team-lib', 'alpha'));
    await expect(
      h.service.install(customMarketPluginId('team-lib', 'alpha'), {
        expectedReleaseId: customMarketReleaseId("team-lib", "alpha", "2.0.0"),
        expectedManifest: detail.manifest,
        expectedInstalledApproval: APPROVED_INSTALL_TOKEN,
        allowSourceReplacement: true,
      }, TEST_INSTALL_CONTEXT),
    ).resolves.toMatchObject({ ghost: { manifest: { version: '2.0.0' } } });
    expect(runtime.install.mock.calls[0]?.[1]).toMatchObject({
      manifestCap: ghostManifest('alpha', '2.0.0'),
    });
    expect(h.ledger.installationForGhost('alpha')).toMatchObject({
      sourceKey: marketSourceKey({ type: 'local', path: dir }),
      version: '2.0.0',
      installed: true,
    });
  });

  it('masks failure details with a generation error when the account switches mid-operation', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    const realGet = MarketSourceStore.prototype.get;
    const spy = vi.spyOn(MarketSourceStore.prototype, 'get').mockImplementation(function (
      this: MarketSourceStore,
      name: string,
    ) {
      const config = realGet.call(this, name);
      fs.rmSync(dir, { recursive: true, force: true });
      runtime.session = { ...runtime.session, generation: runtime.session.generation + 1 };
      return config;
    });
    try {
      await expect(h.service.refreshSource('team-lib')).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps official default installs available while a custom source is unreadable', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/x', id: 'other-plugin' }]);
    const h = harness([serverSummary({ defaultInstall: true })], [{ name: 'team-lib', dir }]);
    h.api.download.mockResolvedValue({
      url: 'https://downloads.test.invalid/plugin.cindy',
      expiresAt: '2099-01-01T00:00:00.000Z',
      sha256: 'a'.repeat(64),
      sizeBytes: 42,
    });
    runtime.install.mockResolvedValue({
      manifest: ghostManifest('server-plugin'),
      dir: '/ghosts/server-plugin',
      enabled: true,
    });
    fs.rmSync(dir, { recursive: true, force: true });

    await h.service.snapshot();
    expect(h.api.download).toHaveBeenCalled();
    expect(runtime.install).toHaveBeenCalled();
  });

  it('keeps official default installs available while one custom entry is unreadable', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [
      { rel: 'plugins/srv', id: 'unrelated-plugin' },
    ]);
    const h = harness([serverSummary({ defaultInstall: true })], [{ name: 'team-lib', dir }]);
    h.api.download.mockResolvedValue({
      url: 'https://downloads.test.invalid/plugin.cindy',
      expiresAt: '2099-01-01T00:00:00.000Z',
      sha256: 'a'.repeat(64),
      sizeBytes: 42,
    });
    runtime.install.mockResolvedValue({
      manifest: ghostManifest('server-plugin'),
      dir: '/ghosts/server-plugin',
      enabled: true,
    });
    const target = path.join(await fs.promises.realpath(dir), 'plugins', 'srv', 'ghost.json');
    const realOpen = fs.promises.open;
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation((async (
      ...args: Parameters<typeof fs.promises.open>
    ) => {
      if (String(args[0]) === target) {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }
      return realOpen(...args);
    }) as typeof fs.promises.open);
    try {
      await h.service.snapshot();
      expect(h.api.download).toHaveBeenCalled();
      expect(runtime.install).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('still treats a missing plugin directory as invalid content (不阻塞默认安装)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/gone', id: 'stale-entry' }]);
    fs.rmSync(path.join(dir, 'plugins', 'gone'), { recursive: true, force: true });
    const h = harness([serverSummary({ defaultInstall: true })], [{ name: 'team-lib', dir }]);

    await h.service.snapshot();
    expect(h.api.download).toHaveBeenCalled();
  });

  it('keeps manual official installs available while a custom source is unreadable', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/x', id: 'other-plugin' }]);
    const h = harness([serverSummary()], [{ name: 'team-lib', dir }]);
    h.api.download.mockResolvedValue({
      url: 'https://downloads.test.invalid/plugin.cindy',
      expiresAt: '2099-01-01T00:00:00.000Z',
      sha256: 'a'.repeat(64),
      sizeBytes: 42,
    });
    runtime.install.mockResolvedValue({
      manifest: ghostManifest('server-plugin'),
      dir: '/ghosts/server-plugin',
      enabled: true,
    });
    fs.rmSync(dir, { recursive: true, force: true });

    const item = serverSummary();
    await expect(
      h.service.install(item.id, {
        expectedReleaseId: item.currentRelease.id,
        allowSourceReplacement: true,
      }, TEST_INSTALL_CONTEXT),
    ).resolves.toMatchObject({ ghost: { manifest: { id: 'server-plugin' } } });
    expect(h.api.download).toHaveBeenCalled();
  });

  const TASKS = { agent: { tasks: true } };
  function installedWithTasks(root: string, id: string) {
    const dir = path.join(root, 'installed', id);
    fs.mkdirSync(dir, { recursive: true });
    const manifest = ghostManifest(id, '1.0.0', TASKS);
    fs.writeFileSync(path.join(dir, 'ghost.json'), JSON.stringify(manifest));
    return { manifest, dir, enabled: true };
  }
  it('confirms and grants the full permissions when explicitly replacing one custom market with another', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dirA = writeLocalMarket(root, 'team-a', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const dirB = writeLocalMarket(root, 'team-b', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    for (const dir of [dirA, dirB]) {
      fs.writeFileSync(path.join(dir, 'plugins', 'alpha', 'ghost.json'), JSON.stringify(ghostManifest('alpha', '1.0.0', TASKS)));
    }
    const h = harness([], [{ name: 'team-a', dir: dirA }, { name: 'team-b', dir: dirB }]);
    runtime.install.mockImplementation(async () => {
      const ghost = installedWithTasks(root, 'alpha');
      runtime.ghosts = [ghost];
      return ghost;
    });
    const fromA = customMarketPluginId('team-a', 'alpha');
    const fromB = customMarketPluginId('team-b', 'alpha');
    await h.service.install(fromA, { expectedReleaseId: customMarketReleaseId('team-a', 'alpha', '1.0.0'),
      expectedManifest: (await h.service.detail(fromA)).manifest }, TEST_INSTALL_CONTEXT);
    const old = runtime.ghosts[0]!;
    const detailB = await h.service.detail(fromB);
    expect(detailB.installState).toBe('conflict');

    const prompt = vi.fn<PluginMarketInstallContext['consent']['prompt']>(async () => true);
    await h.service.install(fromB, { expectedReleaseId: detailB.releaseId, expectedManifest: detailB.manifest,
      expectedInstalledApproval: APPROVED_INSTALL_TOKEN, allowSourceReplacement: true }, { consent: { prompt, initiator: 'user' } });
    const request = prompt.mock.calls[0]![0];
    expect(request).toMatchObject({ origin: 'custom-market', originSourceChanged: true, facts: { kind: 'install' } });
    expect(request.facts.kind === 'install' && request.facts.permissions.map((item) => item.key)).toContain('agent:tasks');
    const options = runtime.install.mock.calls[1]![1] as { sourceChanged?: boolean; consent: GhostInstallConsentDecision };
    expect(options.sourceChanged).toBe(true);
    expect(confirmedTaskCapability(options.consent, old as unknown as InstalledGhost, ghostManifest('alpha', '1.0.0', TASKS) as never)).toBe(true);
  });

  it('confirms and grants the full permissions when explicitly replacing a custom market plugin with the official one', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/x', id: 'server-plugin' }]);
    const h = harness([serverSummary()], [{ name: 'team-lib', dir }]);
    const old = installedWithTasks(root, 'server-plugin');
    runtime.ghosts = [old];
    runtime.install.mockResolvedValue({ manifest: ghostManifest('server-plugin', '1.0.0', TASKS), dir: '/ghosts/official-server-plugin', enabled: true });
    h.ledger.upsertInstallation({
      pluginId: customMarketPluginId('team-lib', 'server-plugin'), ghostId: 'server-plugin',
      releaseId: customMarketReleaseId('team-lib', 'server-plugin', '1.0.0'), version: '1.0.0', sha256: 'custom-unverified',
      scope: 'public', organizationId: null, source: 'local-market', installed: true, updatedAt: '2026-08-06T00:00:00.000Z',
      sourceKey: marketSourceKey({ type: 'local', path: dir }),
      manifestDigest: ghostManifestDigest(ghostManifest('server-plugin', '1.0.0', TASKS) as never),
    });
    vi.mocked(downloadVerifiedPlugin).mockImplementationOnce(async (_url, _expected, targetPath) => {
      const zip = new JSZip();
      zip.file('ghost.json', JSON.stringify(ghostManifest('server-plugin', '1.0.0', TASKS)));
      zip.file('main.js', '// server package fixture');
      await fs.promises.writeFile(targetPath, await zip.generateAsync({ type: 'nodebuffer' }), { flag: 'wx', mode: 0o600 });
    });
    h.api.download.mockResolvedValue({ url: 'https://downloads.test.invalid/plugin.cindy', expiresAt: '2099-01-01T00:00:00.000Z',
      sha256: 'a'.repeat(64), sizeBytes: 42 });
    const prompt = vi.fn<PluginMarketInstallContext['consent']['prompt']>(async () => true);
    const item = serverSummary();
    await h.service.install(item.id, { expectedReleaseId: item.currentRelease.id, expectedInstalledApproval: APPROVED_INSTALL_TOKEN,
      allowSourceReplacement: true }, { consent: { prompt, initiator: 'user' } });
    const request = prompt.mock.calls[0]![0];
    expect(request).toMatchObject({ origin: 'market', originSourceChanged: true, facts: { kind: 'install' } });
    expect(request.facts.kind === 'install' && request.facts.permissions.map((entry) => entry.key)).toContain('agent:tasks');
    const options = runtime.install.mock.calls[0]![1] as { sourceChanged?: boolean; consent: GhostInstallConsentDecision };
    expect(options.sourceChanged).toBe(true);
    expect(confirmedTaskCapability(options.consent, old as unknown as InstalledGhost, ghostManifest('server-plugin', '1.0.0', TASKS) as never)).toBe(true);
  });

  it('allows explicit official replacement when the previous custom source is unreadable', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/x', id: 'server-plugin' }]);
    const h = harness([serverSummary()], [{ name: 'team-lib', dir }]);
    const current = installedGhost(root, 'server-plugin');
    runtime.ghosts = [current];
    runtime.install.mockResolvedValue({
      manifest: ghostManifest('server-plugin'),
      dir: '/ghosts/official-server-plugin',
      enabled: true,
    });
    h.ledger.upsertInstallation({
      pluginId: customMarketPluginId('team-lib', 'server-plugin'),
      ghostId: 'server-plugin',
      releaseId: customMarketReleaseId('team-lib', 'server-plugin', '1.0.0'),
      version: '1.0.0',
      sha256: 'custom-unverified',
      scope: 'public',
      organizationId: null,
      source: 'local-market',
      installed: true,
      updatedAt: '2026-08-06T00:00:00.000Z',
      sourceKey: marketSourceKey({ type: 'local', path: dir }),
      manifestDigest: ghostManifestDigest(ghostManifest('server-plugin')),
    });
    fs.rmSync(dir, { recursive: true, force: true });

    const item = serverSummary();
    h.api.download.mockResolvedValue({
      url: 'https://downloads.test.invalid/plugin.cindy',
      expiresAt: '2099-01-01T00:00:00.000Z',
      sha256: 'a'.repeat(64),
      sizeBytes: 42,
    });
    await expect(
      h.service.install(item.id, {
        expectedReleaseId: item.currentRelease.id,
        expectedInstalledApproval: APPROVED_INSTALL_TOKEN,
        allowSourceReplacement: true,
      }, TEST_INSTALL_CONTEXT),
    ).resolves.toMatchObject({ ghost: { manifest: { id: 'server-plugin' } } });
    expect(runtime.install.mock.calls[0]?.[1]).not.toHaveProperty('manifestCap');
    expect(runtime.install.mock.calls[0]?.[1]).toHaveProperty('sourceChanged', true);
    expect(h.ledger.installationForGhost('server-plugin')).toMatchObject({
      pluginId: item.id,
      source: 'market',
      installed: true,
    });
  });

  it('recovers a lost ledger write through an explicit install without automatic adoption', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    const installedDir = path.join(root, 'installed-alpha');
    fs.mkdirSync(installedDir, { recursive: true });
    fs.writeFileSync(path.join(installedDir, 'ghost.json'), JSON.stringify(ghostManifest('alpha')));
    runtime.ghosts = [{ manifest: ghostManifest('alpha'), dir: installedDir, enabled: true }];
    runtime.install.mockResolvedValue({
      manifest: ghostManifest('alpha'),
      dir: '/ghosts/recovered-alpha',
      enabled: true,
    });
    const snapshot = await h.service.snapshot();
    expect(snapshot.items[0]?.installState).toBe('conflict');

    const detail = await h.service.detail(customMarketPluginId('team-lib', 'alpha'));
    await expect(
      h.service.install(customMarketPluginId('team-lib', 'alpha'), {
        expectedReleaseId: customMarketReleaseId("team-lib", "alpha", "1.0.0"),
        expectedManifest: detail.manifest,
        expectedInstalledApproval: APPROVED_INSTALL_TOKEN,
        allowSourceReplacement: true,
      }, TEST_INSTALL_CONTEXT),
    ).resolves.toMatchObject({ ghost: { manifest: { id: 'alpha' } } });
    expect(runtime.install.mock.calls[0]?.[1]).toMatchObject({
      manifestCap: ghostManifest('alpha'),
      sourceChanged: true,
    });
    expect(h.ledger.installationForGhost('alpha')).toMatchObject({
      pluginId: customMarketPluginId('team-lib', 'alpha'),
      source: 'local-market',
      installed: true,
    });
  });

  it('adds a local source only through the native directory picker', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], []);

    pickerDialog.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
    await expect(h.service.addLocalSourceFromPicker(dir)).resolves.toEqual({ canceled: true });
    expect(h.sourceStore.list()).toEqual([]);

    pickerDialog.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [dir] });
    const added = await h.service.addLocalSourceFromPicker('/somewhere/else');
    expect(added).toMatchObject({ canceled: false, summary: { name: 'team-lib' } });
    expect(h.sourceStore.list().map((config) => config.name)).toEqual(['team-lib']);
  });

  it('rejects the picker result when the account switched while it was open', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], []);
    pickerDialog.showOpenDialog.mockImplementationOnce(async () => {
      runtime.session = { ...runtime.session, generation: runtime.session.generation + 1 };
      return { canceled: false, filePaths: [dir] };
    });
    await expect(h.service.addLocalSourceFromPicker()).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(h.sourceStore.list()).toEqual([]);
  });

  it('uninstalls a custom market plugin through the shared uninstall path', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    const pluginId = customMarketPluginId('team-lib', 'alpha');
    h.ledger.upsertInstallation({
      pluginId,
      ghostId: 'alpha',
      releaseId: customMarketReleaseId('team-lib', 'alpha', '1.0.0'),
      version: '1.0.0',
      sha256: 'custom-unverified',
      scope: 'public',
      organizationId: null,
      source: 'local-market',
      installed: true,
      updatedAt: '2026-07-30T02:00:00.000Z',
    });

    runtime.ghosts = [installedGhost(root, 'alpha')];
    await expect(h.service.uninstall(pluginId)).resolves.toEqual({ ok: true });
    expect(runtime.uninstall).toHaveBeenCalledWith('alpha', { skipMarketLedger: true });
    expect(h.ledger.installationForGhost('alpha')?.installed).toBe(false);
  });

  it('retries a same-version custom package after the extra permissions are removed', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [
      { rel: 'plugins/alpha', id: 'alpha', version: '2.0.0' },
    ]);
    fs.writeFileSync(
      path.join(dir, 'plugins', 'alpha', 'ghost.json'),
      JSON.stringify({ ...ghostManifest('alpha', '2.0.0'), fs: true }),
    );
    const h = harness([], [{ name: 'team-lib', dir }]);
    runtime.ghosts = [installedGhost(root, 'alpha', '1.0.0')];
    h.ledger.upsertInstallation({
      pluginId: customMarketPluginId('team-lib', 'alpha'),
      ghostId: 'alpha',
      releaseId: customMarketReleaseId('team-lib', 'alpha', '1.0.0'),
      version: '1.0.0',
      sha256: 'custom-unverified',
      scope: 'public',
      organizationId: null,
      source: 'local-market',
      installed: true,
      updatedAt: '2026-09-11T00:00:00.000Z',
      sourceKey: marketSourceKey({ type: 'local', path: dir }),
      manifestDigest: ghostManifestDigest(ghostManifest('alpha', '1.0.0')),
    });

    const paused = await h.service.snapshot();
    expect(paused.items[0]).toMatchObject({
      installState: 'update-available',
      updateRequiresConsent: true,
    });
    expect(runtime.install).not.toHaveBeenCalled();

    fs.writeFileSync(
      path.join(dir, 'plugins', 'alpha', 'ghost.json'),
      JSON.stringify(ghostManifest('alpha', '2.0.0')),
    );
    runtime.install.mockImplementationOnce(async () => {
      const upgraded = installedGhost(root, 'alpha', '2.0.0');
      runtime.ghosts = [upgraded];
      return upgraded;
    });

    await expect(h.service.snapshot()).resolves.toMatchObject({
      items: [{ ghostId: 'alpha', installState: 'installed', version: '2.0.0' }],
    });
    expect(runtime.install).toHaveBeenCalledOnce();
  });

  it('结构守卫:service.ts 不允许出现按路径的 readFile/readFileSync', async () => {
    const source = await fs.promises.readFile(
      path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'service.ts'),
      'utf8',
    );
    expect(source).not.toMatch(/fs\.promises\.readFile\(/);
    expect(source).not.toMatch(/readFileSync\(/);
    expect(source).toMatch(/readInstalledGhostManifest/);
  });
});

describe('Agent custom marketplace boundaries', () => {
  it.each([false, true])('discoveryOnly does not update a tracked custom plugin with server unavailable=%s', async (unavailable) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-agent-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha', version: '2.0.0' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    if (unavailable) h.api.read.mockRejectedValue(new Error('offline'));
    runtime.ghosts = [installedGhost(root, 'alpha', '1.0.0')];
    h.ledger.upsertInstallation({
      pluginId: customMarketPluginId('team-lib', 'alpha'), ghostId: 'alpha',
      releaseId: customMarketReleaseId('team-lib', 'alpha', '1.0.0'),
      version: '1.0.0', sha256: 'custom-unverified', scope: 'public', organizationId: null,
      source: 'local-market', installed: true, updatedAt: '2026-09-11T00:00:00.000Z',
      sourceKey: marketSourceKey({ type: 'local', path: dir }),
      manifestDigest: ghostManifestDigest(ghostManifest('alpha', '1.0.0')),
    });
    const before = h.ledger.read();
    const result = await h.service.snapshot({ discoveryOnly: true });
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ ghostId: 'alpha', installState: 'update-available' });
    expect(runtime.install).not.toHaveBeenCalled();
    expect(h.ledger.read()).toEqual(before);
  });

  it.each(['early', 'late'])('forwards live authority to the %s custom package commit', async (stage) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-agent-'));
    roots.push(root);
    const dir = writeLocalMarket(root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    const h = harness([], [{ name: 'team-lib', dir }]);
    const selected = await h.service.detail(customMarketPluginId('team-lib', 'alpha'));
    let current = true;
    const place = vi.fn();
    runtime.install.mockImplementation(async (_file, options) => {
      if (stage === 'late') options.beforeCommitInLock?.();
      current = false;
      if (stage === 'early') options.beforeCommitInLock?.();
      else options.assertCurrent?.();
      place();
      throw new Error('unreachable');
    });
    await expect(h.service.install(selected.pluginId, {
      expectedReleaseId: selected.releaseId, expectedManifest: selected.manifest,
    }, { ...TEST_INSTALL_CONTEXT, assertCurrent: () => { if (!current) throw new Error('authority expired'); } })).rejects.toThrow('authority expired');
    expect(place).not.toHaveBeenCalled();
    expect(h.ledger.installationForGhost('alpha')).toBeNull();
  });
});

describe('installed operation attribution through remote management (V2.10)', () => {
  const EXIT_KEYS = ['installState', 'installedOperationAttribution', 'installedOperationId'] as const;
  type Wire = Record<string, unknown>;
  const pick = (value: Wire, keys: readonly string[]) =>
    Object.fromEntries(keys.filter((key) => key in value).map((key) => [key, value[key]]));

  function remoteManagement(service: PluginMarketService, options: {
    gate?: (read: 'snapshot' | 'catalog' | 'detail') => Promise<void>;
    projects?: () => Promise<never[]>;
    instance?: (instanceKey: string) => undefined;
  } = {}) {
    const gated = async <V>(read: 'snapshot' | 'catalog' | 'detail', value: Promise<V>): Promise<V> => {
      const result = await value;
      await options.gate?.(read);
      return result;
    };
    const reads = { list: 0, instance: [] as string[] };
    const projected = () => runtime.ghosts.map((ghost) => ({
      ...ghost,
      approval: ghost.approval ?? { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
    })) as unknown as InstalledGhost[];
    const management = new RemotePluginManagement({
      list: () => { reads.list++; return projected(); },
      instance: (instanceKey) => {
        reads.instance.push(instanceKey);
        if (options.instance) return options.instance(instanceKey);
        const ghost = projected().find((candidate) => installedGhostStoragePart(candidate) === instanceKey);
        return ghost ? { storagePart: instanceKey, approval: ghostInstallApprovalToken(ghost.approval), version: ghost.manifest.version }
          : undefined;
      },
      capture: () => () => true,
      captureReceipt: () => () => true,
      ...(options.projects ? { projects: { list: options.projects, disabled: () => [], setDisabled: () => {} } } : {}),
      market: {
        snapshot: (legacyCatalog) => gated('snapshot', service.snapshot({ discoveryOnly: true, legacyCatalog })),
        query: (input) => gated('catalog', service.query(input)),
        recommendations: () => service.recommendations(),
        detail: (id) => gated('detail', service.detail(id)),
        install: (id, installOptions, prompt, assertCurrent, assertScope, remoteOperation) =>
          service.install(id, installOptions, {
            consent: { prompt, initiator: 'user' }, assertCurrent, assertScope,
            ...(remoteOperation ? { remoteOperation } : {}),
          }),
        installedOperations: (items, controller, live) => service.withInstalledOperationIds(items, controller, live),
      },
      setEnabled: async () => {},
      uninstall: async () => {},
    });
    const invoke = async (peer: string, action: string, input: Record<string, unknown>, target?: string) =>
      (await management.invoke(peer, {
        collectionId: 'plugins', actionId: `management:${action}`, input,
        client: { protocolVersion: 1, primitives: ['action'] },
        ...(target ? { resourceRef: { collectionId: 'plugins', kind: 'plugin', id: target } } : {}),
      } as never)).result as Wire;
    const detail = (peer: string, pluginId: string) => invoke(peer, 'market-detail', { pluginId });
    const seen = async (peer: string, pluginId: string) => pick(await detail(peer, pluginId), EXIT_KEYS);
    const installRemotely = async (peer: string, operationId: string, pluginId: string) => {
      const current = await detail(peer, pluginId);
      const installed = runtime.ghosts.find((ghost) => ghost.manifest.id === current.ghostId);
      await invoke(peer, 'begin', {
        operationId, kind: 'install', pluginId, expectedReleaseId: current.releaseId, expectedManifest: current.manifest,
        ...(installed ? { expectedInstalledApproval: APPROVED_INSTALL_TOKEN } : {}),
      }, installed ? installedGhostStoragePart(installed as unknown as InstalledGhost) : undefined);
      let receipt: Wire = {};
      for (let attempt = 0; attempt < 400; attempt++) {
        receipt = await invoke(peer, 'operation', { operationId });
        if (receipt.phase === 'succeeded' || receipt.phase === 'failed') break;
        if (receipt.phase === 'confirmation') {
          await invoke(peer, 'answer', { operationId, requestId: (receipt.consent as Wire).requestId, confirmed: true });
          continue;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(receipt).toMatchObject({ phase: 'succeeded' });
    };
    return { invoke, detail, seen, installRemotely, reads };
  }

  function customMarket(marketName = 'team-lib', ghostId = 'alpha', initial = '1.0.0') {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    let version = initial;
    const dir = writeLocalMarket(root, marketName, [{ rel: `plugins/${ghostId}`, id: ghostId, version }]);
    const h = harness([], [{ name: marketName, dir }]);
    runtime.install.mockImplementation(async () => {
      const ghost = installedGhost(root, ghostId, version);
      runtime.ghosts = [ghost];
      return ghost;
    });
    const pluginId = customMarketPluginId(marketName, ghostId);
    const publish = (next: string) => {
      version = next;
      writeLocalMarket(root, marketName, [{ rel: `plugins/${ghostId}`, id: ghostId, version: next }]);
    };
    const installLocally = async (service = h.service) => {
      const current = await service.detail(pluginId);
      const installed = runtime.ghosts.find((ghost) => ghost.manifest.id === ghostId);
      await service.install(pluginId, {
        expectedReleaseId: current.releaseId, expectedManifest: current.manifest,
        ...(installed ? { expectedInstalledApproval: APPROVED_INSTALL_TOKEN } : {}),
      }, TEST_INSTALL_CONTEXT);
    };
    return { root, h, pluginId, publish, installLocally, remote: remoteManagement(h.service) };
  }

  const SELF = (operationId: string, installState = 'installed') =>
    ({ installState, installedOperationAttribution: 'self', installedOperationId: operationId });
  const UNATTRIBUTED = (installState = 'installed') => ({ installState, installedOperationAttribution: 'unattributed' });

  it('marks the installation unattributed for the original controller after a local reinstall', async () => {
    const m = customMarket();
    await m.remote.installRemotely('phone-a', 'op-0000000000000001', m.pluginId);
    expect(await m.remote.seen('phone-a', m.pluginId)).toEqual(SELF('op-0000000000000001'));
    m.publish('2.0.0');
    await m.installLocally();
    expect(await m.remote.seen('phone-a', m.pluginId)).toEqual(UNATTRIBUTED());
    expect(await m.remote.seen('phone-b', m.pluginId)).toEqual(UNATTRIBUTED());
  });

  it('gives the evidence to the controller that swapped the installation and marks it unattributed for the first', async () => {
    const m = customMarket();
    await m.remote.installRemotely('phone-a', 'op-0000000000000001', m.pluginId);
    m.publish('2.0.0');
    await m.remote.installRemotely('phone-b', 'op-0000000000000002', m.pluginId);
    expect(await m.remote.seen('phone-b', m.pluginId)).toEqual(SELF('op-0000000000000002'));
    expect(await m.remote.seen('phone-a', m.pluginId)).toEqual(UNATTRIBUTED());
    expect(JSON.stringify(await m.remote.detail('phone-a', m.pluginId))).not.toMatch(/op-0000000000000002|phone-b/);
  });

  it.each([
    ['missing', () => undefined],
    ['malformed', () => 42],
    ['bound to another package', (binding: Record<string, unknown>) => ({ ...binding, rawManifestSha256: 'e'.repeat(64) })],
  ])('marks the installation unattributed when the binding is %s', async (_label, change) => {
    const m = customMarket();
    await m.remote.installRemotely('phone-a', 'op-0000000000000001', m.pluginId);
    const record = m.h.ledger.installationForGhost('alpha')!;
    const binding = change(record.remoteOperationBinding as unknown as Record<string, unknown>);
    const next = { ...record } as Record<string, unknown>;
    if (binding === undefined) delete next.remoteOperationBinding;
    else next.remoteOperationBinding = binding;
    m.h.ledger.upsertInstallation(next as unknown as PluginMarketInstallationRecord);
    expect(await m.remote.seen('phone-a', m.pluginId)).toEqual(UNATTRIBUTED());
  });

  it('marks the installation unattributed after the local key is replaced', async () => {
    const m = customMarket();
    await m.remote.installRemotely('phone-a', 'op-0000000000000001', m.pluginId);
    fs.rmSync(path.join(runtime.userDataRoot, 'owners', runtime.session.dataOwnerId ?? 'local', 'plugin-market', SOURCE_ID_KEY_DIR),
      { recursive: true, force: true });
    const restarted = new PluginMarketService(m.h.api as unknown as PluginMarketApi, m.h.ledger, m.h.sourceStore);
    expect(await remoteManagement(restarted).seen('phone-a', m.pluginId)).toEqual(UNATTRIBUTED());
  });

  it('marks a record written before operation evidence unattributed without rewriting the ledger', async () => {
    const m = customMarket();
    await m.installLocally();
    const ledgerBytes = () => fs.readdirSync(m.h.ledgerDir).filter((name) => name.endsWith('.json')).sort()
      .map((name) => `${name}:${fs.readFileSync(path.join(m.h.ledgerDir, name), 'utf8')}`).join('\n');
    const before = ledgerBytes();
    expect(m.h.ledger.installationForGhost('alpha')).not.toHaveProperty('remoteOperationBinding');
    expect(await m.remote.seen('phone-a', m.pluginId)).toEqual(UNATTRIBUTED());
    await m.remote.invoke('phone-a', 'snapshot', {});
    await m.remote.invoke('phone-a', 'snapshot', { read: 'catalog' });
    expect(ledgerBytes()).toBe(before);
  });

  it('keeps the evidence when the catalog only publishes the next release', async () => {
    const m = customMarket();
    await m.remote.installRemotely('phone-a', 'op-0000000000000001', m.pluginId);
    m.publish('2.0.0');
    const item = await m.remote.detail('phone-a', m.pluginId);
    expect(item).toMatchObject({
      releaseId: customMarketReleaseId('team-lib', 'alpha', '2.0.0'), version: '2.0.0',
      ...SELF('op-0000000000000001', 'update-available'),
    });
    expect(await m.remote.seen('phone-b', m.pluginId)).toEqual(UNATTRIBUTED('update-available'));
  });

  it.each([
    ['removed and reconnected', (ledger: PluginMarketLedger, record: PluginMarketInstallationRecord) => {
      ledger.markRemovedRecord(record, null);
      expect(ledger.restoreDisconnectedInstallation(ledger.installationForGhost(record.ghostId)!, 'user-1',
        record.rawManifestSha256)).toBe(true);
    }],
    ['committed again for the same release', (ledger: PluginMarketLedger, record: PluginMarketInstallationRecord) => {
      expect(ledger.replaceManifestIdentityAfterPackageCommit(record, record.manifestDigest!, record.rawManifestSha256!))
        .toBe(true);
    }],
  ])('does not bring back old evidence when a server installation is %s', async (_label, rewrite) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const h = harness([serverSummary()], []);
    h.api.download.mockResolvedValue({
      url: 'https://downloads.test.invalid/plugin.cindy', expiresAt: '2099-01-01T00:00:00.000Z',
      sha256: 'a'.repeat(64), sizeBytes: 42,
    });
    runtime.install.mockImplementation(async () => {
      const ghost = installedGhost(root, 'server-plugin');
      runtime.ghosts = [ghost];
      return ghost;
    });
    const remote = remoteManagement(h.service);
    await remote.installRemotely('phone-a', 'op-0000000000000003', PLUGIN_ID);
    expect(await remote.seen('phone-a', PLUGIN_ID)).toEqual(SELF('op-0000000000000003'));
    rewrite(h.ledger, h.ledger.installationForGhost('server-plugin')!);
    expect(await remote.seen('phone-a', PLUGIN_ID)).toEqual(UNATTRIBUTED());
  });

  it('never marks items that are not installed or conflict, and never marks the local view', async () => {
    const m = customMarket();
    expect(await m.remote.detail('phone-a', m.pluginId)).toMatchObject({ installState: 'not-installed' });
    expect(Object.keys(await m.remote.detail('phone-a', m.pluginId))).not.toContain('installedOperationAttribution');
    await m.remote.installRemotely('phone-a', 'op-0000000000000001', m.pluginId);
    for (const item of [
      await m.h.service.detail(m.pluginId),
      ...(await m.h.service.snapshot({ discoveryOnly: true })).items,
      ...(await m.h.service.query({})).items,
    ]) {
      expect(item).not.toHaveProperty('installedOperationAttribution');
      expect(item).not.toHaveProperty('installedOperationId');
    }
    const other = writeLocalMarket(m.root, 'other-lib', [{ rel: 'plugins/alpha', id: 'alpha' }]);
    m.h.sourceStore.add({ name: 'other-lib', addedAt: '2026-07-30T00:00:00.000Z', lastSyncedAt: null, lastRevision: null,
      source: { type: 'local', path: other } });
    const conflict = await m.remote.detail('phone-a', customMarketPluginId('other-lib', 'alpha'));
    expect(conflict).toMatchObject({ installState: 'conflict' });
    expect(Object.keys(conflict)).not.toContain('installedOperationAttribution');
  });

  it('never attributes an item to an installation that was replaced before it was projected', async () => {
    const m = customMarket();
    await m.remote.installRemotely('phone-a', 'op-0000000000000001', m.pluginId);
    const before = await m.h.service.detail(m.pluginId);
    m.publish('2.0.0');
    await m.installLocally();
    const onChanged = vi.fn();
    expect(pick((await m.h.service.withInstalledOperationIds([before], 'phone-a',
      { ghosts: () => runtime.ghosts as unknown as InstalledGhost[], onChanged }))[0] as unknown as Wire, EXIT_KEYS))
      .toEqual(UNATTRIBUTED());
    expect(onChanged).toHaveBeenCalled();
    expect(pick((await m.h.service.withInstalledOperationIds([await m.h.service.detail(m.pluginId)], 'phone-a'))[0] as
      unknown as Wire, EXIT_KEYS)).toEqual(UNATTRIBUTED());
  });

  describe('the Host exit never pairs one installation\'s evidence with another installation', () => {
    const deferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => { resolve = done; });
      return { promise, resolve };
    };
    const itemOf = (items: Wire[], pluginId: string) => items.find((item) => item.pluginId === pluginId)!;
    const ghostOf = (response: Wire, ghostId: string) =>
      (response.ghosts as Array<{ manifest: { id: string; version: string } }>).find((ghost) => ghost.manifest.id === ghostId)!;

    it.each([
      ['a newer version', '2.0.0'],
      ['the same version with the same approval revision', '1.0.0'],
    ])('re-reads the snapshot when the instance is replaced by %s while projects are read', async (_label, swapTo) => {
      const m = customMarket();
      await m.remote.installRemotely('phone-a', 'op-0000000000000001', m.pluginId);
      const marketRead = deferred();
      const projectsHeld = deferred();
      let projectReads = 0;
      const remote = remoteManagement(m.h.service, {
        gate: async (read) => { if (read === 'snapshot') marketRead.resolve(); },
        projects: async () => { projectReads++; if (projectReads === 1) await projectsHeld.promise; return []; },
      });
      const pending = remote.invoke('phone-a', 'snapshot', { read: 'installed' });
      await marketRead.promise;
      m.publish(swapTo);
      await m.installLocally();
      projectsHeld.resolve();
      const response = await pending;
      const item = itemOf((response.market as { items: Wire[] }).items, m.pluginId);
      expect(ghostOf(response, 'alpha').manifest.version).toBe(swapTo);
      expect(pick(item, EXIT_KEYS)).toEqual(UNATTRIBUTED());
      expect(projectReads).toBe(2);
    });

    it.each(['detail', 'catalog'] as const)('re-reads %s when the instance is replaced before attribution', async (exit) => {
      const m = customMarket();
      await m.remote.installRemotely('phone-a', 'op-0000000000000001', m.pluginId);
      let swapped = false;
      const remote = remoteManagement(m.h.service, {
        gate: async (read) => {
          if (read !== exit || swapped) return;
          swapped = true;
          await m.installLocally();
        },
      });
      const item = exit === 'detail'
        ? await remote.detail('phone-a', m.pluginId)
        : itemOf((await remote.invoke('phone-a', 'snapshot', { read: 'catalog' })).items as Wire[], m.pluginId);
      expect(pick(item, EXIT_KEYS)).toEqual(UNATTRIBUTED());
    });

    it('does not attribute when the instance in the response was replaced before the ledger was written', async () => {
      const m = customMarket();
      await m.remote.installRemotely('phone-a', 'op-0000000000000001', m.pluginId);
      const remote = remoteManagement(m.h.service, {
        gate: async (read) => {
          if (read !== 'detail') return;
          runtime.ghosts = runtime.ghosts.map((ghost) => ({
            ...ghost, approval: { state: 'approved', revision: '00000000-0000-4000-8000-0000000000b2' } }));
        },
      });
      expect(pick(await remote.detail('phone-a', m.pluginId), EXIT_KEYS)).toEqual(UNATTRIBUTED('update-available'));
    });

    it('does not pair the evidence with a snapshot instance replaced before the ledger was written', async () => {
      const m = customMarket();
      await m.remote.installRemotely('phone-a', 'op-0000000000000001', m.pluginId);
      const remote = remoteManagement(m.h.service, {
        gate: async (read) => {
          if (read !== 'snapshot') return;
          runtime.ghosts = runtime.ghosts.map((ghost) => ({
            ...ghost, approval: { state: 'approved', revision: '00000000-0000-4000-8000-0000000000b3' } }));
        },
      });
      const response = await remote.invoke('phone-a', 'snapshot', { read: 'installed' });
      const item = itemOf((response.market as { items: Wire[] }).items, m.pluginId);
      expect(pick(item, EXIT_KEYS)).toEqual(UNATTRIBUTED('update-available'));
      expect((response.ghosts as Array<{ approval: { revision: string } }>)[0]!.approval.revision)
        .toBe('00000000-0000-4000-8000-0000000000b3');
    });

    it('never shows self for an operation whose receipt failed after the package was placed', async () => {
      const m = customMarket();
      runtime.failAfterCommit = true;
      const current = await m.remote.detail('phone-a', m.pluginId);
      await m.remote.invoke('phone-a', 'begin', {
        operationId: 'op-0000000000000001', kind: 'install', pluginId: m.pluginId,
        expectedReleaseId: current.releaseId, expectedManifest: current.manifest,
      });
      let receipt: Wire = {};
      for (let attempt = 0; attempt < 400; attempt++) {
        receipt = await m.remote.invoke('phone-a', 'operation', { operationId: 'op-0000000000000001' });
        if (receipt.phase === 'succeeded' || receipt.phase === 'failed') break;
        if (receipt.phase === 'confirmation') {
          await m.remote.invoke('phone-a', 'answer', {
            operationId: 'op-0000000000000001', requestId: (receipt.consent as Wire).requestId, confirmed: true });
          continue;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(receipt).toMatchObject({ phase: 'failed' });
      const restarted = remoteManagement(new PluginMarketService(m.h.api as unknown as PluginMarketApi, m.h.ledger, m.h.sourceStore));
      await expect(restarted.invoke('phone-a', 'operation', { operationId: 'op-0000000000000001' }))
        .rejects.toMatchObject({ code: 'NOT_FOUND' });
      const response = await restarted.invoke('phone-a', 'snapshot', { read: 'installed' });
      expect(pick(itemOf((response.market as { items: Wire[] }).items, m.pluginId), EXIT_KEYS)).toEqual(UNATTRIBUTED());
      expect((response.ghosts as Array<{ manifest: { id: string } }>).map((ghost) => ghost.manifest.id)).toContain('alpha');
      expect(m.h.ledger.installationForGhost('alpha')).not.toHaveProperty('remoteOperationBinding');
    });

    it('re-reads a snapshot whose market part was read before an install that just completed', async () => {
      const m = customMarket();
      let marketReads = 0;
      const remote = remoteManagement(m.h.service, {
        gate: async (read) => {
          if (read !== 'snapshot') return;
          marketReads++;
          if (marketReads === 1) await m.remote.installRemotely('phone-a', 'op-0000000000000001', m.pluginId);
        },
      });
      const response = await remote.invoke('phone-a', 'snapshot', { read: 'installed' });
      expect(pick(itemOf((response.market as { items: Wire[] }).items, m.pluginId), EXIT_KEYS)).toEqual(SELF('op-0000000000000001'));
      expect((response.ghosts as Array<{ manifest: { id: string } }>).map((ghost) => ghost.manifest.id)).toContain('alpha');
      expect(marketReads).toBe(2);
    });

    it('attributes an official-market item that has no namespace before install and null after', async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
      roots.push(root);
      const h = harness([serverSummary()], []);
      h.api.download.mockResolvedValue({
        url: 'https://downloads.test.invalid/plugin.cindy', expiresAt: '2099-01-01T00:00:00.000Z',
        sha256: 'a'.repeat(64), sizeBytes: 42,
      });
      runtime.install.mockImplementation(async () => {
        const ghost = { ...installedGhost(root, 'server-plugin'), namespace: null };
        runtime.ghosts = [ghost];
        return ghost;
      });
      const remote = remoteManagement(h.service);
      const before = await remote.detail('phone-a', PLUGIN_ID);
      expect(before.namespace).toBeUndefined();
      await remote.installRemotely('phone-a', '3f9c2a7e-5b1d-4c8e-9a6f-0d2b7e4c1a58', PLUGIN_ID);
      for (const item of [
        await remote.detail('phone-a', PLUGIN_ID),
        itemOf(((await remote.invoke('phone-a', 'snapshot', { read: 'installed' })).market as { items: Wire[] }).items, PLUGIN_ID),
      ]) {
        expect(JSON.stringify(pick(item, SAMPLE_KEYS))).toBe(
          '{"pluginId":"caaaaaaaaaaaaaaaaaaaaaaaa","ghostId":"server-plugin","namespace":null,"releaseId":"release-1","version":"1.0.0","installState":"installed","sourceType":"server","installedOperationId":"3f9c2a7e-5b1d-4c8e-9a6f-0d2b7e4c1a58","installedOperationAttribution":"self"}',
        );
      }
      expect(pick(await remote.detail('phone-b', PLUGIN_ID), EXIT_KEYS)).toEqual(UNATTRIBUTED());
    });

    it('reads the ledger at most once more per page, however many candidates it holds', async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
      roots.push(root);
      const ids = Array.from({ length: 12 }, (_, index) => `candidate-${index}`);
      const dir = writeLocalMarket(root, 'team-lib', ids.map((id) => ({ rel: `plugins/${id}`, id })));
      const h = harness([], [{ name: 'team-lib', dir }]);
      runtime.install.mockImplementation(async (_file: string, options: { ghostId: string }) => {
        const ghost = installedGhost(root, options.ghostId);
        runtime.ghosts = [...runtime.ghosts.filter((entry) => entry.manifest.id !== options.ghostId), ghost];
        return ghost;
      });
      const remote = remoteManagement(h.service);
      for (const [index, id] of ids.entries()) {
        await remote.installRemotely('phone-a', `op-00000000000001${String(index).padStart(2, '0')}`, customMarketPluginId('team-lib', id));
      }
      const read = vi.spyOn(PluginMarketLedger.prototype, 'read');
      const count = async (peer: string, action: string, input: Record<string, unknown>) => {
        read.mockClear();
        await remote.invoke(peer, action, input);
        return read.mock.calls.length;
      };
      try {
        for (const [action, input] of [
          ['snapshot', { read: 'catalog' }],
          ['snapshot', { read: 'installed' }],
          ['snapshot', {}],
          ['market-detail', { pluginId: customMarketPluginId('team-lib', ids[0]!) }],
        ] as const) {
          const none = await count('phone-b', action, input);
          const own = await count('phone-a', action, input);
          expect(own - none).toBeLessThanOrEqual(1);
        }
        const page = await remote.invoke('phone-a', 'snapshot', { read: 'catalog' });
        expect((page.items as Wire[]).filter((item) => item.installedOperationAttribution === 'self')).toHaveLength(12);
      } finally {
        read.mockRestore();
      }
    });

    it('does not re-read when the current instance cannot be read, and degrades quietly', async () => {
      const m = customMarket();
      await m.remote.installRemotely('phone-a', 'op-0000000000000001', m.pluginId);
      let detailReads = 0;
      const remote = remoteManagement(m.h.service, {
        gate: async (read) => { if (read === 'detail') detailReads++; },
        instance: () => undefined,
      });
      expect(pick(await remote.detail('phone-a', m.pluginId), EXIT_KEYS)).toEqual(UNATTRIBUTED());
      expect(detailReads).toBe(1);
    });

    it('reads no key file when nothing on the page can carry operation evidence', async () => {
      const h = harness([serverSummary()], []);
      const remote = remoteManagement(h.service);
      const keyDir = path.join(runtime.userDataRoot, 'owners', runtime.session.dataOwnerId ?? 'local', 'plugin-market', SOURCE_ID_KEY_DIR);
      expect(fs.existsSync(keyDir)).toBe(false);
      await remote.detail('phone-a', PLUGIN_ID);
      await remote.invoke('phone-a', 'snapshot', { read: 'catalog' });
      expect(fs.existsSync(keyDir)).toBe(false);
    });

    it('degrades instead of failing when the account changes during attribution', async () => {
      const m = customMarket();
      await m.remote.installRemotely('phone-a', 'op-0000000000000001', m.pluginId);
      const item = await m.h.service.detail(m.pluginId);
      const pending = m.h.service.withInstalledOperationIds([item], 'phone-a', { instance: () => undefined });
      runtime.session = { ...runtime.session, generation: runtime.session.generation + 1 };
      expect(pick((await pending)[0] as unknown as Wire, EXIT_KEYS)).toEqual(UNATTRIBUTED());
    });

    it('stays correct when an older client copies the record and keeps the binding', async () => {
      const m = customMarket();
      await m.remote.installRemotely('phone-a', 'op-0000000000000001', m.pluginId);
      const record = m.h.ledger.installationForGhost('alpha')!;
      m.h.ledger.upsertInstallation({ ...record, updatedAt: '2026-11-26T06:00:00.000Z' });
      expect(await m.remote.seen('phone-a', m.pluginId)).toEqual(SELF('op-0000000000000001'));
      runtime.ghosts = runtime.ghosts.map((ghost) => ({
        ...ghost, approval: { state: 'approved', revision: '00000000-0000-4000-8000-0000000000c4' } }));
      expect(await m.remote.seen('phone-a', m.pluginId)).toEqual(UNATTRIBUTED('update-available'));
    });

    it('reads no installation list for catalog pages, recommendations or details, and one instance per own candidate', async () => {
      const m = customMarket('team-lib', 'alpha');
      writeLocalMarket(m.root, 'team-lib', [{ rel: 'plugins/alpha', id: 'alpha' }, { rel: 'plugins/beta', id: 'beta' }]);
      (m.h.api as unknown as { recommendations: () => Promise<{ plugins: VisiblePluginSummary[] }> }).recommendations =
        vi.fn(async () => ({ plugins: [] }));
      const remote = remoteManagement(m.h.service);
      const reset = () => { remote.reads.list = 0; remote.reads.instance = []; };
      const zero = { list: 0, instance: [] };

      await remote.invoke('phone-a', 'snapshot', { read: 'catalog', query: { query: 'no-such-plugin' } });
      expect(remote.reads).toEqual(zero);
      const first = await remote.invoke('phone-a', 'snapshot', { read: 'catalog', query: { limit: 1 } });
      expect(first.nextCursor).toEqual(expect.any(String));
      await remote.invoke('phone-a', 'snapshot', { read: 'catalog', query: { limit: 1, cursor: first.nextCursor } });
      expect(remote.reads).toEqual(zero);
      expect(await remote.invoke('phone-a', 'snapshot', { read: 'recommendations' })).toEqual([]);
      await remote.detail('phone-a', m.pluginId);
      expect(remote.reads).toEqual(zero);

      await m.remote.installRemotely('phone-a', 'op-0000000000000001', m.pluginId);
      reset();
      const otherPage = await remote.invoke('phone-b', 'snapshot', { read: 'catalog' });
      expect(pick((otherPage.items as Wire[]).find((item) => item.pluginId === m.pluginId)!, EXIT_KEYS)).toEqual(UNATTRIBUTED());
      expect(remote.reads).toEqual(zero);
      const ownPage = await remote.invoke('phone-a', 'snapshot', { read: 'catalog' });
      expect(pick((ownPage.items as Wire[]).find((item) => item.pluginId === m.pluginId)!, EXIT_KEYS)).toEqual(SELF('op-0000000000000001'));
      expect(remote.reads.list).toBe(0);
      expect(remote.reads.instance).toHaveLength(1);
      reset();
      await remote.detail('phone-a', m.pluginId);
      expect(remote.reads.list).toBe(0);
      expect(remote.reads.instance).toHaveLength(1);

      for (const read of ['installed', undefined]) {
        reset();
        await remote.invoke('phone-a', 'snapshot', read ? { read } : {});
        expect(remote.reads).toEqual({ list: 1, instance: [] });
      }
    });

    it('keeps the evidence when nothing changed in between, and re-reads at most once while it keeps changing', async () => {
      const m = customMarket();
      await m.remote.installRemotely('phone-a', 'op-0000000000000001', m.pluginId);
      expect(pick(await m.remote.detail('phone-a', m.pluginId), EXIT_KEYS)).toEqual(SELF('op-0000000000000001'));
      let reads = 0;
      const remote = remoteManagement(m.h.service, {
        gate: async (read) => {
          if (read !== 'detail') return;
          reads++;
          await m.remote.installRemotely('phone-b', `op-000000000000010${reads}`, m.pluginId);
        },
      });
      expect(pick(await remote.detail('phone-a', m.pluginId), EXIT_KEYS)).toEqual(UNATTRIBUTED());
      expect(reads).toBe(2);
    });
  });

  it('gives the same attribution for an item in every remote read', async () => {
    const m = customMarket();
    await m.remote.installRemotely('phone-a', 'op-0000000000000001', m.pluginId);
    for (const [peer, expected] of [['phone-a', SELF('op-0000000000000001')], ['phone-b', UNATTRIBUTED()]] as const) {
      const reads = [
        ((await m.remote.invoke(peer, 'snapshot', {})).market as { items: Wire[] }).items,
        ((await m.remote.invoke(peer, 'snapshot', { read: 'installed' })).market as { items: Wire[] }).items,
        (await m.remote.invoke(peer, 'snapshot', { read: 'catalog' })).items as Wire[],
        [await m.remote.detail(peer, m.pluginId)],
      ];
      for (const items of reads) {
        expect(pick(items.find((item) => item.pluginId === m.pluginId)!, EXIT_KEYS)).toEqual(expected);
      }
    }
  });

  it('gives the same attribution for a server item in every remote read, recommendations included', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const h = harness([serverSummary()], []);
    (h.api as unknown as { recommendations: () => Promise<{ plugins: VisiblePluginSummary[] }> }).recommendations =
      vi.fn(async () => ({ plugins: [serverSummary()] }));
    h.api.download.mockResolvedValue({
      url: 'https://downloads.test.invalid/plugin.cindy', expiresAt: '2099-01-01T00:00:00.000Z',
      sha256: 'a'.repeat(64), sizeBytes: 42,
    });
    runtime.install.mockImplementation(async () => {
      const ghost = installedGhost(root, 'server-plugin');
      runtime.ghosts = [ghost];
      return ghost;
    });
    const remote = remoteManagement(h.service);
    await remote.installRemotely('phone-a', 'op-0000000000000003', PLUGIN_ID);
    for (const [peer, expected] of [['phone-a', SELF('op-0000000000000003')], ['phone-b', UNATTRIBUTED()]] as const) {
      const reads = [
        (await remote.invoke(peer, 'snapshot', { read: 'catalog' })).items as Wire[],
        (await remote.invoke(peer, 'snapshot', { read: 'recommendations' })) as unknown as Wire[],
        [await remote.detail(peer, PLUGIN_ID)],
      ];
      for (const items of reads) {
        expect(pick(items.find((item) => item.pluginId === PLUGIN_ID)!, EXIT_KEYS)).toEqual(expected);
      }
    }
  });

  it('keeps the attribution across a Host restart after the receipts are gone', async () => {
    const m = customMarket();
    await m.remote.installRemotely('phone-a', 'op-0000000000000001', m.pluginId);
    const restarted = remoteManagement(new PluginMarketService(m.h.api as unknown as PluginMarketApi, m.h.ledger, m.h.sourceStore));
    await expect(restarted.invoke('phone-a', 'operation', { operationId: 'op-0000000000000001' }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await restarted.seen('phone-a', m.pluginId)).toEqual(SELF('op-0000000000000001'));
    expect(await restarted.seen('phone-b', m.pluginId)).toEqual(UNATTRIBUTED());
  });

  const B_ID = `c${'b'.repeat(24)}`;
  const OP_B = 'op-00000000000000b1';
  const ghostIdOf = (ghost: Wire) => (ghost.manifest as Wire).id;
  const itemOf = (response: Wire, pluginId: string) =>
    ((response.market as Wire & { items: Wire[] }).items).find((item) => item.pluginId === pluginId);

  async function officialPair() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const a = serverSummary();
    const b = serverSummary({ id: B_ID, ghostId: 'plugin-b', name: 'Plugin B',
      currentRelease: { ...serverSummary().currentRelease, id: 'release-b' } });
    const items = [a, b];
    const h = harness(items, []);
    h.api.download.mockImplementation(async (pluginId: string) => ({
      url: `https://downloads.test.invalid/${pluginId}.cindy`, expiresAt: '2099-01-01T00:00:00.000Z',
      sha256: 'a'.repeat(64), sizeBytes: 42,
    }));
    runtime.install.mockImplementation(async (filePath: string) => {
      const zip = await JSZip.loadAsync(await fs.promises.readFile(filePath));
      const manifest = JSON.parse(await zip.file('ghost.json')!.async('text')) as GhostManifest;
      const ghost = installedGhost(root, manifest.id, manifest.version);
      runtime.ghosts = [...runtime.ghosts.filter((candidate) => candidate.manifest.id !== manifest.id), ghost];
      return ghost;
    });
    runtime.uninstall.mockImplementation(async () => {
      runtime.ghosts = runtime.ghosts.filter((ghost) => ghost.manifest.id !== 'server-plugin');
      runtime.mutations++;
    });
    await h.service.install(PLUGIN_ID, { expectedReleaseId: 'release-1' }, TEST_INSTALL_CONTEXT);
    return { root, h, items, remote: remoteManagement(h.service) };
  }

  function holdNext(api: Record<string, unknown>, name: 'resolve' | 'defaults' | 'catalog') {
    const original = api[name] as (...args: unknown[]) => Promise<unknown>;
    let release!: () => void;
    let arrive!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const arrived = new Promise<void>((resolve) => { arrive = resolve; });
    api[name] = vi.fn(async (...args: unknown[]) => {
      api[name] = original;
      arrive();
      await released;
      return original(...args);
    });
    return { arrived, release };
  }

  it('shows a first official install in the very next installed snapshot while an older catalog read is held', async () => {
    const { h, remote } = await officialPair();
    const held = holdNext(h.api as unknown as Record<string, unknown>, 'resolve');
    const before = remote.invoke('phone-a', 'snapshot', { read: 'installed' });
    await held.arrived;
    await remote.installRemotely('phone-a', OP_B, B_ID);
    const after = remote.invoke('phone-a', 'snapshot', { read: 'installed' });
    const other = remote.invoke('phone-b', 'snapshot', { read: 'installed' });
    held.release();
    await before;
    const [mine, theirs] = await Promise.all([after, other]);
    expect((mine.ghosts as Wire[]).map(ghostIdOf)).toContain('plugin-b');
    expect(pick(itemOf(mine, B_ID)!, EXIT_KEYS)).toEqual(SELF(OP_B));
    expect((theirs.ghosts as Wire[]).map(ghostIdOf)).toContain('plugin-b');
    expect(pick(itemOf(theirs, B_ID)!, EXIT_KEYS)).toEqual(UNATTRIBUTED());
  });

  it.each([
    ['an update', async (m: Awaited<ReturnType<typeof officialPair>>) => {
      m.items[0] = { ...m.items[0]!, currentRelease: { ...m.items[0]!.currentRelease, id: 'release-2', version: '2.0.0' } };
      await m.h.service.install(PLUGIN_ID, { expectedReleaseId: 'release-2', expectedInstalledApproval: APPROVED_INSTALL_TOKEN },
        TEST_INSTALL_CONTEXT);
    }, (item: Wire, ghosts: Wire[]) => {
      expect(item).toMatchObject({ installState: 'installed', releaseId: 'release-2' });
      expect(ghosts.find((ghost) => ghostIdOf(ghost) === 'server-plugin')?.manifest).toMatchObject({ version: '2.0.0' });
    }],
    ['an uninstall', async (m: Awaited<ReturnType<typeof officialPair>>) => {
      await m.h.service.uninstall(PLUGIN_ID);
    }, (item: Wire | undefined, ghosts: Wire[]) => {
      expect(item).toBeUndefined();
      expect(ghosts.map(ghostIdOf)).not.toContain('server-plugin');
    }],
    ['a runtime-only removal', async () => {
      runtime.ghosts = runtime.ghosts.filter((ghost) => ghost.manifest.id !== 'server-plugin');
      runtime.mutations++;
    }, (item: Wire | undefined, ghosts: Wire[]) => {
      expect(item?.installState).not.toBe('installed');
      expect(ghosts.map(ghostIdOf)).not.toContain('server-plugin');
    }],
  ] as const)('reads %s in the very next installed snapshot while an older catalog read is held', async (_name, commit, check) => {
    const m = await officialPair();
    const held = holdNext(m.h.api as unknown as Record<string, unknown>, 'resolve');
    const before = m.remote.invoke('phone-a', 'snapshot', { read: 'installed' });
    await held.arrived;
    await commit(m);
    const after = m.remote.invoke('phone-a', 'snapshot', { read: 'installed' });
    held.release();
    await before;
    const response = await after;
    check(itemOf(response, PLUGIN_ID) as Wire, response.ghosts as Wire[]);
  });

  it('shows a first official install in the very next catalog page while an older catalog page is held', async () => {
    const { h, remote } = await officialPair();
    const held = holdNext(h.api as unknown as Record<string, unknown>, 'catalog');
    const before = remote.invoke('phone-a', 'snapshot', { read: 'catalog' });
    await held.arrived;
    await remote.installRemotely('phone-a', OP_B, B_ID);
    const after = remote.invoke('phone-a', 'snapshot', { read: 'catalog' });
    held.release();
    await before;
    const page = await after;
    expect(pick((page.items as Wire[]).find((item) => item.pluginId === B_ID)!, EXIT_KEYS)).toEqual(SELF(OP_B));
  });

  it('still shares one in-flight catalog read between concurrent installed snapshots when nothing was committed', async () => {
    const { h, remote } = await officialPair();
    const resolve = vi.spyOn(h.api, 'resolve');
    const defaults = vi.spyOn(h.api, 'defaults');
    const held = holdNext(h.api as unknown as Record<string, unknown>, 'resolve');
    const reads = [remote.invoke('phone-a', 'snapshot', { read: 'installed' })];
    await held.arrived;
    reads.push(remote.invoke('phone-a', 'snapshot', { read: 'installed' }), remote.invoke('phone-b', 'snapshot', { read: 'installed' }));
    await new Promise((settle) => setTimeout(settle, 20));
    held.release();
    await Promise.all(reads);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(defaults).toHaveBeenCalledTimes(1);
  });

  it('keeps the read counts of concurrent page opens, sequential paging and recommendations when nothing was committed', async () => {
    const m = await officialPair();
    m.items.push(...Array.from({ length: 24 }, (_, index) => serverSummary({
      id: `c${String(index).padStart(2, '0')}${'d'.repeat(22)}`, ghostId: `paged-${index}`, name: `Paged ${index}`,
      currentRelease: { ...serverSummary().currentRelease, id: `release-p${index}` },
    })));
    (m.h.api as unknown as { recommendations: () => Promise<{ plugins: VisiblePluginSummary[] }> }).recommendations =
      vi.fn(async () => ({ plugins: m.items.slice(0, 3) }));
    const api = m.h.api as unknown as Record<string, { mock: { calls: unknown[] } }>;
    const names = ['read', 'listAll', 'catalog', 'defaults', 'resolve', 'detail', 'recommendations'];
    const before = Object.fromEntries(names.map((name) => [name, api[name]!.mock.calls.length]));
    const scansBefore = runtime.scans;
    const remote = remoteManagement(m.h.service);
    await Promise.all([
      remote.invoke('phone-a', 'snapshot', { read: 'installed' }),
      remote.invoke('phone-b', 'snapshot', { read: 'installed' }),
      remote.invoke('phone-a', 'snapshot', { read: 'catalog', query: { limit: 10 } }),
    ]);
    let cursor = ((await remote.invoke('phone-a', 'snapshot', { read: 'catalog', query: { limit: 10 } })).nextCursor) as string | null;
    while (cursor) {
      cursor = (await remote.invoke('phone-a', 'snapshot', { read: 'catalog', query: { limit: 10, cursor, counts: false } }))
        .nextCursor as string | null;
    }
    await remote.invoke('phone-a', 'snapshot', { read: 'recommendations' });
    await remote.invoke('phone-b', 'snapshot', { read: 'recommendations' });
    const counts = {
      ...Object.fromEntries(names.map((name) => [name, api[name]!.mock.calls.length - before[name]!])),
      scans: runtime.scans - scansBefore, list: remote.reads.list, instance: remote.reads.instance.length,
    };
    expect(counts).toEqual({ read: 6, listAll: 0, catalog: 4, defaults: 1, resolve: 1, detail: 0, recommendations: 2,
      scans: 3, list: 2, instance: 0 });
  });

  const MARKET_KEYS = ['unavailableReason', 'organizationAccessError', 'customSourceNames', 'unavailableCustomSourceNames'];
  const sample = (item: Wire) => JSON.stringify(pick(item, SAMPLE_KEYS));
  const marketSample = (response: Wire) => {
    const market = response.market as Wire & { items: Wire[] };
    return JSON.stringify({ ...pick(market, MARKET_KEYS), items: market.items.map((item) => pick(item, SAMPLE_KEYS)) });
  };
  it('produces the three-state contract samples for official and custom market items byte for byte', async () => {
    const operationId = '3f9c2a7e-5b1d-4c8e-9a6f-0d2b7e4c1a58';
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-fixture-'));
    roots.push(root);
    const server = harness([serverSummary()], []);
    server.api.download.mockResolvedValue({
      url: 'https://downloads.test.invalid/plugin.cindy', expiresAt: '2099-01-01T00:00:00.000Z',
      sha256: 'a'.repeat(64), sizeBytes: 42,
    });
    runtime.install.mockImplementation(async () => {
      const ghost = { ...installedGhost(root, 'server-plugin'), namespace: null };
      runtime.ghosts = [ghost];
      return ghost;
    });
    const official = remoteManagement(server.service);
    const officialStates = [sample(await official.detail('phone-a', PLUGIN_ID))];
    await official.installRemotely('phone-a', operationId, PLUGIN_ID);
    officialStates.push(sample(await official.detail('phone-a', PLUGIN_ID)), sample(await official.detail('phone-b', PLUGIN_ID)));
    expect(officialStates).toEqual([
      '{"pluginId":"caaaaaaaaaaaaaaaaaaaaaaaa","ghostId":"server-plugin","releaseId":"release-1","version":"1.0.0","installState":"not-installed","sourceType":"server"}',
      '{"pluginId":"caaaaaaaaaaaaaaaaaaaaaaaa","ghostId":"server-plugin","namespace":null,"releaseId":"release-1","version":"1.0.0","installState":"installed","sourceType":"server","installedOperationId":"3f9c2a7e-5b1d-4c8e-9a6f-0d2b7e4c1a58","installedOperationAttribution":"self"}',
      '{"pluginId":"caaaaaaaaaaaaaaaaaaaaaaaa","ghostId":"server-plugin","namespace":null,"releaseId":"release-1","version":"1.0.0","installState":"installed","sourceType":"server","installedOperationAttribution":"unattributed"}',
    ]);

    runtime.ghosts = [];
    const custom = customMarket('Acme Team Plugins', 'weather-chip', '1.0.0');
    const customStates = [sample(await custom.remote.detail('phone-a', custom.pluginId))];
    await custom.remote.installRemotely('phone-a', operationId, custom.pluginId);
    customStates.push(sample(await custom.remote.detail('phone-a', custom.pluginId)), sample(await custom.remote.detail('phone-b', custom.pluginId)));
    expect(customStates).toEqual([
      '{"pluginId":"custom:Acme%20Team%20Plugins/weather-chip","ghostId":"weather-chip","namespace":null,"releaseId":"custom:Acme%20Team%20Plugins:weather-chip:1.0.0","version":"1.0.0","installState":"not-installed","sourceType":"local-market"}',
      '{"pluginId":"custom:Acme%20Team%20Plugins/weather-chip","ghostId":"weather-chip","namespace":null,"releaseId":"custom:Acme%20Team%20Plugins:weather-chip:1.0.0","version":"1.0.0","installState":"installed","sourceType":"local-market","installedOperationId":"3f9c2a7e-5b1d-4c8e-9a6f-0d2b7e4c1a58","installedOperationAttribution":"self"}',
      '{"pluginId":"custom:Acme%20Team%20Plugins/weather-chip","ghostId":"weather-chip","namespace":null,"releaseId":"custom:Acme%20Team%20Plugins:weather-chip:1.0.0","version":"1.0.0","installState":"installed","sourceType":"local-market","installedOperationAttribution":"unattributed"}',
    ]);
  });

  it('produces the contract samples of a read:installed response whose market part is incomplete', async () => {
    const operationId = '3f9c2a7e-5b1d-4c8e-9a6f-0d2b7e4c1a58';
    const m = customMarket('Acme Team Plugins', 'weather-chip', '1.0.0');
    await m.remote.installRemotely('phone-a', operationId, m.pluginId);
    const installed = async () => marketSample(await m.remote.invoke('phone-a', 'snapshot', { read: 'installed' }));
    m.h.api.defaults.mockRejectedValueOnce(new Error('catalog unavailable'));
    const serverFailed = await installed();
    m.h.api.defaults.mockResolvedValueOnce({ schemaVersion: 2, plugins: [], nextCursor: null, currentOrganization: null,
      organizationAccessError: { code: 'PLUGIN_ORGANIZATION_ACCESS_DENIED', message: 'denied' } } as never);
    const organizationRefused = await installed();
    m.h.sourceStore.add({ name: 'Unreachable Plugins', addedAt: '2026-07-30T00:00:00.000Z', lastSyncedAt: null, lastRevision: null,
      source: { type: 'local', path: path.join(m.root, 'missing-market') } });
    const sourceUnavailable = await installed();
    expect([serverFailed, organizationRefused, sourceUnavailable]).toEqual([
      '{"unavailableReason":"catalog unavailable","customSourceNames":["Acme Team Plugins"],"unavailableCustomSourceNames":[],"items":[{"pluginId":"custom:Acme%20Team%20Plugins/weather-chip","ghostId":"weather-chip","namespace":null,"releaseId":"custom:Acme%20Team%20Plugins:weather-chip:1.0.0","version":"1.0.0","installState":"installed","sourceType":"local-market","installedOperationId":"3f9c2a7e-5b1d-4c8e-9a6f-0d2b7e4c1a58","installedOperationAttribution":"self"}]}',
      '{"unavailableReason":null,"organizationAccessError":"PLUGIN_ORGANIZATION_ACCESS_DENIED","customSourceNames":["Acme Team Plugins"],"unavailableCustomSourceNames":[],"items":[{"pluginId":"custom:Acme%20Team%20Plugins/weather-chip","ghostId":"weather-chip","namespace":null,"releaseId":"custom:Acme%20Team%20Plugins:weather-chip:1.0.0","version":"1.0.0","installState":"installed","sourceType":"local-market","installedOperationId":"3f9c2a7e-5b1d-4c8e-9a6f-0d2b7e4c1a58","installedOperationAttribution":"self"}]}',
      '{"unavailableReason":null,"organizationAccessError":null,"customSourceNames":["Acme Team Plugins","Unreachable Plugins"],"unavailableCustomSourceNames":["Unreachable Plugins"],"items":[{"pluginId":"custom:Acme%20Team%20Plugins/weather-chip","ghostId":"weather-chip","namespace":null,"releaseId":"custom:Acme%20Team%20Plugins:weather-chip:1.0.0","version":"1.0.0","installState":"installed","sourceType":"local-market","installedOperationId":"3f9c2a7e-5b1d-4c8e-9a6f-0d2b7e4c1a58","installedOperationAttribution":"self"}]}',
    ]);
  });

  const SAMPLE_KEYS = ['pluginId', 'ghostId', 'namespace', 'releaseId', 'version', 'installState', 'sourceType',
    'installedOperationId', 'installedOperationAttribution'];
  it('produces the contract samples byte for byte', async () => {
    const operationId = '3f9c2a7e-5b1d-4c8e-9a6f-0d2b7e4c1a58';
    const a = customMarket('Acme Team Plugins', 'weather-chip', '2.0.0');
    await a.remote.installRemotely('phone-a', operationId, a.pluginId);
    a.publish('2.1.0');
    expect(JSON.stringify(pick(await a.remote.detail('phone-a', a.pluginId), SAMPLE_KEYS))).toBe(
      '{"pluginId":"custom:Acme%20Team%20Plugins/weather-chip","ghostId":"weather-chip","namespace":null,"releaseId":"custom:Acme%20Team%20Plugins:weather-chip:2.1.0","version":"2.1.0","installState":"update-available","sourceType":"local-market","installedOperationId":"3f9c2a7e-5b1d-4c8e-9a6f-0d2b7e4c1a58","installedOperationAttribution":"self"}',
    );
    runtime.ghosts = [];
    const b = customMarket('Acme Team Plugins', 'weather-chip', '1.0.0');
    await b.remote.installRemotely('phone-a', operationId, b.pluginId);
    b.publish('2.0.0');
    await b.installLocally();
    b.publish('2.1.0');
    expect(JSON.stringify(pick(await b.remote.detail('phone-a', b.pluginId), SAMPLE_KEYS))).toBe(
      '{"pluginId":"custom:Acme%20Team%20Plugins/weather-chip","ghostId":"weather-chip","namespace":null,"releaseId":"custom:Acme%20Team%20Plugins:weather-chip:2.1.0","version":"2.1.0","installState":"update-available","sourceType":"local-market","installedOperationAttribution":"unattributed"}',
    );
    expect(JSON.stringify(pick(await b.h.service.detail(b.pluginId) as unknown as Wire, SAMPLE_KEYS))).toBe(
      '{"pluginId":"custom:Acme%20Team%20Plugins/weather-chip","ghostId":"weather-chip","namespace":null,"releaseId":"custom:Acme%20Team%20Plugins:weather-chip:2.1.0","version":"2.1.0","installState":"update-available","sourceType":"local-market"}',
    );
  });
});
