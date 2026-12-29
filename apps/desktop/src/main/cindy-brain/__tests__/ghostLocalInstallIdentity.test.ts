import { pluginHasToolUi, pluginToolVisible } from '@cindy/plugin-protocol';
import { approvedGhostHarnesses, ghostPermissionItems, hasGhostUiPermission, ghostCindyModelActionApproved } from '../../../shared/ghost.js';
import { createPluginHarnessRegistry } from '../pluginHarnesses.js';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import JSZip from 'jszip';
import type { InstalledGhost } from '../../../shared/ghost.js';
import type { GhostInstallConsentRequest } from '../../../shared/ghostInstallConsent.js';
import { findInstalledGhostForDeliveryTarget, findInstalledGhostByInstanceId, installedGhostStoragePart } from '../../../shared/pluginIdentity.js';
import { withGhostInstallLock } from '../ghostInstallLock.js';
import { createForgeInstallAutoConsentStore } from '../ghostInstallAutoConsent.js';
import { assertGhostInstallConsent, obtainGhostInstallConsent, type GhostInstallConsentDecision } from '../ghostInstallConsent.js';
import { createDesktopGhostPackageInstaller } from '../ghostPackageInstall.desktop.js';
import { ghostInstallApprovalToken, ghostRequiresCindyAccount } from '../../../shared/ghost.js';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';
import { GhostManager, type GhostManagerOptions } from '../GhostManager.js';
import { effectiveInstallOrigin } from '../ghostInstallReceipt.js';
import { classifyGhostLocalUpdateSource } from '../ghostLocalUpdateSource.js';
import { runGhostSnapshotWorkerRequest } from '../ghostSnapshotWorkerProcess.js';
import { RemotePluginManagement } from '../remotePluginManagement.js';
import { PluginTaskApprovalGate } from '../taskCapability.js';
import type { GhostInstallConsentPrompt } from '../ghostInstallConsent.js';
import type { PluginManagementReceipt } from '../../../shared/pluginManagement.js';
import { writeTestCindyPackage } from './cindyPackageFixture.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import { confirmForgeOidcInstall, forgeOidcInstallConfirmFacts } from '../forgeOidcInstallConfirmBridge.js';

const installAndDock = createDesktopGhostPackageInstaller({
  reject: rejection => { throw new Error(rejection.reason); },
  rememberAddition() {}, startIfResident() {}, bindUsage: async () => {}, warn() {},
});

const createCallbacks = createGhostProductionCallbacks<{
  install: (event: unknown, file: string, options: unknown) => Promise<{ ghost: InstalledGhost }>;
}>({
  functions: ['isSameGhostMutationOwner'],
  variables: ['packageInspection', 'installLocalFile'],
  callbacks: { install: ['ipcMain.handle', 'ghosts:install'] },
});

describe('local installation consent identity', () => {
  const outcomes = [
    'installed', 'cancelled', 'rejected', 'owner-changed', 'session-replaced', 'switch-pending', 'history-failed', 'refresh-failed',
  ] as const;
  it.each(outcomes)('confirms a local copy beside an approved organization and refreshes its install time (%s)', async (outcome) => {
    const manifest: InstalledGhost['manifest'] = {
      schemaVersion: 3, minCindyVersion: '0.0.0', id: 'helper', name: 'Helper',
      version: '1.0.0', kind: 'chip', entry: 'main.js',
      node: { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio', lifecycle: 'resident' },
    };
    const organization: InstalledGhost = {
      manifest, namespace: 'acme', dir: '/plugins/_ns/acme/helper', enabled: true,
      approval: { state: 'approved', revision: '11111111-1111-4111-8111-111111111111' },
    };
    const local: InstalledGhost = { ...organization, namespace: 'local', dir: '/plugins/_ns/local/helper' };
    const packageSha256 = 'a'.repeat(64);
    const prompt = vi.fn<(request: Omit<GhostInstallConsentRequest, 'requestId'>) => Promise<boolean>>(async () => outcome !== 'cancelled');
    const release = vi.fn();
    let owner = { mode: 'cloud', dataOwnerId: 'original', generation: 1 };
    let switching = false;
    const notify = vi.fn();
    const start = vi.fn();
    const mark = vi.fn(() => {
      if (outcome === 'history-failed') throw new Error('history unavailable');
    });
    const refresh = vi.fn(() => {
      if (outcome === 'refresh-failed') throw new Error('projection unavailable');
    });
    const installer = createGhostProductionCallbacks<{ installAndDock: typeof installAndDock }>({ variables: ['installAndDock'] })({
      createDesktopGhostPackageInstaller, notifyHostRosterChanged: notify, getActiveAppSession: () => owner,
      notePluginRosterInstallation() {}, recordGhostAdded() {}, spawnIfResident: start, bindPluginUsage: async () => {},
      throwInstallError: () => { throw new Error('install rejected'); }, log: { warn() {} },
    });
    const roster = [organization];
    const manager = {
      list: () => [...roster],
      inspect: vi.fn(async () => ({ manifest, packageSha256, trust: { level: 'unverified' } })),
      install: vi.fn(async () => {
        if (outcome === 'rejected') return { rejection: { code: 'io' } };
        if (outcome === 'owner-changed') owner = { ...owner, dataOwnerId: 'next' };
        if (outcome === 'session-replaced') owner = { ...owner, generation: 2 };
        switching = outcome === 'switch-pending';
        roster.push(local);
        return { ghost: local };
      }),
    };
    const callbacks = createCallbacks({
      manager, assertTrustedAppRendererEvent: vi.fn(), captureGhostMutationOwner: () => owner,
      getActiveAppSession: () => owner, isAppSessionBoundaryPending: () => switching,
      beginGhostMutation: () => release, rejectReservedGhostId: vi.fn(),
      rejectBrokerWithoutDeclaredRedirectPort: vi.fn(), rejectUnauthorizedTokenBroker: vi.fn(),
      throwIpcError: (code: string) => { throw new Error(code); },
      throwInstallError: () => { throw new Error('install rejected'); },
      obtainGhostInstallConsent, installAndDock: installer.installAndDock,
      createWindowGhostInstallConsentPrompt: () => prompt,
      findInstalledGhostForDeliveryTarget, installedGhostStoragePart,
      markGhostRecommendationInstalled: mark, broadcastGhostsChanged: refresh, log: { warn: vi.fn() },
    });
    const installing = callbacks.install({ sender: {} }, '/tmp/helper.cindy', { enable: true, expectedPackageSha256: packageSha256 });
    if (outcome === 'cancelled' || outcome === 'rejected') {
      if (outcome === 'cancelled') await expect(installing).rejects.toMatchObject({ code: 'MUTATION_CANCELLED' });
      else await expect(installing).rejects.toThrow('install rejected');
      expect(manager.install).toHaveBeenCalledTimes(outcome === 'cancelled' ? 0 : 1);
      expect(notify).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
      expect(mark).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
    } else {
      await expect(installing).resolves.toMatchObject({ ghost: local });
      expect(manager.install).toHaveBeenCalledOnce();
      expect(notify).toHaveBeenCalledExactlyOnceWith('install', [installedGhostStoragePart(local)], 'original');
      expect(start).toHaveBeenCalledExactlyOnceWith(local);
      if (outcome === 'owner-changed' || outcome === 'session-replaced' || outcome === 'switch-pending') {
        expect(mark).not.toHaveBeenCalled();
        expect(refresh).not.toHaveBeenCalled();
      } else {
        expect(mark).toHaveBeenCalledExactlyOnceWith(installedGhostStoragePart(local));
        expect(refresh).toHaveBeenCalledExactlyOnceWith([organization, local], false, { projectionOnly: true });
        expect(mark).toHaveBeenCalledBefore(refresh);
        expect(refresh).toHaveBeenCalledBefore(release);
      }
    }
    expect(release).toHaveBeenCalledTimes(outcome === 'cancelled' ? 0 : 1);
    expect(prompt).toHaveBeenCalledOnce();
    expect(prompt.mock.calls[0]?.[0]).toMatchObject({ facts: { kind: 'install' } });
    expect(prompt.mock.calls[0]?.[0]).toMatchObject({ target: { namespace: 'local', sourceChanged: false, otherCopies: 1 } });
  });
});

const forgeCallbacks = createGhostProductionCallbacks<{
  installOrUpdateLocalGhostPackageFromForge: (file: string, options: Record<string, unknown>) => Promise<{ action: string; ghost: InstalledGhost }>;
}>({ functions: ['installOrUpdateLocalGhostPackageFromForge'] });

it.each(['choose', 'update', 'copy', 'cancel', 'changed', 'bare'] as const)('Forge installation target: %s', async mode => {
  const manifest: InstalledGhost['manifest'] = { schemaVersion: 3, minCindyVersion: '0.0.0', id: 'helper', name: 'Helper', version: '1.0.0', kind: 'chip', entry: 'main.js' };
  const root: InstalledGhost = { manifest, namespace: null, instanceKey: '_root__helper', dir: '/plugins/_root/helper', enabled: true,
    approval: { state: 'approved', revision: '11111111-1111-4111-8111-111111111111' } };
  if (mode === 'bare') {
    root.dir = '/plugins/helper';
    root.instanceKey = 'helper';
  }
  const subscribe = vi.fn(() => () => {});
  const digest = 'a'.repeat(64);
  const install = vi.fn<(...args: unknown[]) => Promise<InstalledGhost>>(async (...args) => {
    const ghost = { ...root, namespace: 'acme' };
    (args[2] as { beforeStart?(ghost: InstalledGhost): void }).beforeStart?.(ghost);
    return ghost;
  });
  const update = vi.fn<(...args: unknown[]) => Promise<InstalledGhost>>(async (...args) => {
    (args[11] as ((ghost: InstalledGhost) => void) | undefined)?.(root);
    return root;
  });
  const syncConfirmation = vi.fn();
  const prompt = vi.fn<(request: Omit<GhostInstallConsentRequest, 'requestId'>) => Promise<boolean>>(async () => {
    if (mode === 'changed') root.approval = { state: 'approved', revision: '22222222-2222-4222-8222-222222222222' };
    return mode !== 'cancel';
  });
  const entry = forgeCallbacks({
    getGhostManager: () => ({ pendingLegacyForgeUpdateTarget: () => null, list: () => [root], inspect: async () => ({ manifest, canonicalManifest: manifest, packageSha256: digest, trust: { level: 'unverified' } }) }),
    rejectReservedGhostId() {}, rejectBrokerWithoutDeclaredRedirectPort() {}, rejectUnauthorizedTokenBroker() {},
    getAuthState: () => ({ isAuthenticated: true, user: { membershipKind: 'org', orgSlug: 'acme' } }),
    forgeInstallOriginForMembership: () => 'agent-forge', isValidPluginNamespace: () => true, isValidNewGhostId: () => true,
    readLocalGhostUpdateSource: () => ({ sourceChanged: mode !== 'bare', authorizationOverrides: {} }),
    subscribeForgeInstallAutoConsentGrant: subscribe,
    ghostInstallApprovalToken, obtainGhostInstallConsent, findInstalledGhostForDeliveryTarget,
    forgeOidcInstallConfirmFacts: () => null, confirmForgeOidcInstall, beginGhostMutation: () => () => {},
    withGhostInstallLock: async (_id: string, fn: () => unknown) => fn(), installAndDock: install,
    updateLocalGhostPackageLocked: update, markGhostRecommendationInstalled() {}, broadcastGhostsChanged() {},
    isSameGhostMutationOwner: () => true,
    syncForgeDebugIdentityConfirmation: syncConfirmation,
    throwIpcError: (code: string) => { throw new Error(code); }, log: { warn() {} },
  }).installOrUpdateLocalGhostPackageFromForge;
  const pending = entry('/tmp/helper.cindy', { ghostId: 'helper', packageSha256: digest, mutationOwner: {}, consentPrompt: prompt, canonicalSourceDir: mode === 'choose' || mode === 'copy' ? undefined : '/work/helper',
    ...(mode === 'copy' ? { installCopy: true, namespace: 'acme' } : mode === 'choose' ? {} : { targetInstanceId: root.instanceKey }) });
  if (['cancel', 'changed'].includes(mode)) {
    await expect(pending).rejects.toThrow();
    expect(install).not.toHaveBeenCalled(); expect(update).not.toHaveBeenCalled();
  } else if (mode === 'copy' || mode === 'choose') {
    expect((await pending).action).toBe('installed');
    expect(install.mock.calls[0]?.[2]).toMatchObject({ namespace: mode === 'copy' ? 'acme' : 'local', enable: true });
    expect(update).not.toHaveBeenCalled();
    expect(syncConfirmation).toHaveBeenCalledWith(expect.anything(), mode === 'copy' ? 'acme' : 'local', false);
  } else if (mode === 'bare') {
    expect((await pending).action).toBe('updated');
    expect(subscribe).toHaveBeenCalledExactlyOnceWith('helper', '/work/helper', expect.any(Function));
    expect(update.mock.calls[0]?.[5]).toBe('helper');
  } else {
    expect((await pending).action).toBe('updated');
    expect(subscribe).not.toHaveBeenCalled();
    expect(update.mock.calls[0]?.[5]).toBe('_root__helper');
    expect(prompt.mock.calls[0]?.[0]).toMatchObject({ target: { namespace: null, sourceChanged: true } });
    expect(install).not.toHaveBeenCalled();
    expect(syncConfirmation).toHaveBeenCalledWith(root, null, false);
  }
});

it.each([
  { namespace: undefined, key: '_ns__local__dev-tool', relId: '_ns/local/dev-tool' },
  { namespace: 'acme', key: '_ns__acme__dev-tool', relId: '_ns/acme/dev-tool' },
  { namespace: null, key: '_root__dev-tool', relId: '_ns/_root/dev-tool' },
  { namespace: null, key: 'dev-tool', relId: 'dev-tool' },
] as const)('persists Forge $key always-allow per storagePart+sourceDir, rechecks concurrent cards, and rejects other dirs or manual receipts', async ({ namespace, key, relId }) => {
  const baseManifest: InstalledGhost['manifest'] = {
    schemaVersion: 3, minCindyVersion: '0.0.0', id: 'dev-tool', name: 'Dev Tool', version: '1.0.0', kind: 'chip', entry: 'main.js',
  };
  const v2Manifest: InstalledGhost['manifest'] = {
    ...baseManifest, version: '1.1.0', network: { hosts: ['api.dev.test'] },
  };
  const digest1 = 'b'.repeat(64);
  const digest2 = 'c'.repeat(64);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-confirm-'));
  onTestFinished(() => fs.rm(dir, { recursive: true, force: true }));
  const store = createForgeInstallAutoConsentStore(() => path.join(dir, 'consent.json'));
  const subscribe = vi.fn(store.subscribeGrant);
  const recheck = vi.fn();
  const user = namespace === 'acme' ? { membershipKind: 'org', orgSlug: 'acme' } : { membershipKind: 'personal' };
  let installedGhost: InstalledGhost | null = null;
  let installedReceiptOrigin: 'agent-forge' | 'manual' = 'agent-forge';
  let currentManifest = baseManifest;
  let currentDigest = digest1;
  const promptCalls: Array<Omit<GhostInstallConsentRequest, 'requestId'>> = [];

  const entry = forgeCallbacks({
    getGhostManager: () => ({
      pendingLegacyForgeUpdateTarget: () => null,
      plannedForgeInstanceKey: (id: string, scope: string | null) => {
        expect([id, scope]).toEqual(['dev-tool', namespace === undefined ? 'local' : namespace]);
        return key;
      },
      list: () => (installedGhost ? [installedGhost] : []),
      inspect: async () => ({ manifest: currentManifest, canonicalManifest: currentManifest, packageSha256: currentDigest, trust: { level: 'unverified' } }),
      readApprovedInstallReceipt: () => (installedGhost ? { installOrigin: installedReceiptOrigin } : null),
    }),
    rejectReservedGhostId() {}, rejectBrokerWithoutDeclaredRedirectPort() {}, rejectUnauthorizedTokenBroker() {},
    getAuthState: () => ({ isAuthenticated: true, user }),
    forgeInstallOriginForMembership: () => 'agent-forge', isValidPluginNamespace: () => true, isValidNewGhostId: () => true,
    readLocalGhostUpdateSource: () => ({ sourceChanged: false, authorizationOverrides: {} }),
    ghostInstallApprovalToken, obtainGhostInstallConsent, findInstalledGhostForDeliveryTarget,
    forgeOidcInstallConfirmFacts: () => null, confirmForgeOidcInstall, beginGhostMutation: () => () => {},
    withGhostInstallLock,
    installAndDock: async () => {
      installedGhost = {
        manifest: currentManifest, namespace: namespace === undefined ? 'local' : namespace,
        instanceKey: key,
        dir: '/plugins/' + relId,
        enabled: true, approval: { state: 'approved', revision: '11111111-1111-4111-8111-111111111111' },
      };
      return installedGhost;
    },
    updateLocalGhostPackageLocked: async (
      _manager: unknown, _file: string, _inspection: unknown, digest: string,
      approval: string, receiver: string, consent: GhostInstallConsentDecision,
    ) => {
      expect(receiver).toBe(key);
      expect(approval).toBe(ghostInstallApprovalToken(installedGhost!.approval));
      assertGhostInstallConsent(consent, installedGhost, currentManifest, digest);
      installedGhost = {
        ...installedGhost!, manifest: currentManifest,
        approval: { state: 'approved', revision: '22222222-2222-4222-8222-222222222222' },
      };
      return installedGhost;
    },
    markGhostRecommendationInstalled() {}, broadcastGhostsChanged() {}, isSameGhostMutationOwner: () => true, syncForgeDebugIdentityConfirmation() {},
    hasForgeInstallAutoConsent: store.has,
    grantForgeInstallAutoConsent: store.grant,
    subscribeForgeInstallAutoConsentGrant: subscribe,
    throwIpcError: (code: string) => { throw new Error(code); }, log: { warn() {} },
  }).installOrUpdateLocalGhostPackageFromForge;

  let resolveCard1!: (outcome: { approved: true; alwaysAllowForge: true }) => void;
  const card1Prompt = Object.assign(async () => true, {
    requestOutcome: (req: Omit<GhostInstallConsentRequest, 'requestId'>) => {
      promptCalls.push(req);
      return new Promise<{ approved: true; alwaysAllowForge: true }>((resolve) => { resolveCard1 = resolve; });
    },
  });
  const card2Prompt = Object.assign(async () => true, {
    requestOutcome: (req: Omit<GhostInstallConsentRequest, 'requestId'>, recheckSignal?: AbortSignal) => {
      promptCalls.push(req);
      return new Promise<'recheck'>((resolve) => {
        recheckSignal?.addEventListener('abort', () => { recheck(); resolve('recheck'); }, { once: true });
      });
    },
  });

  const first = entry('/tmp/dev-tool-1.cindy', {
    namespace, ghostId: 'dev-tool', packageSha256: digest1, mutationOwner: {}, canonicalSourceDir: '/work/dev-tool', consentPrompt: card1Prompt,
  });
  const second = entry('/tmp/dev-tool-1.cindy', {
    namespace, ghostId: 'dev-tool', packageSha256: digest1, mutationOwner: {}, canonicalSourceDir: '/work/dev-tool', consentPrompt: card2Prompt,
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(promptCalls).toHaveLength(2);
  expect(promptCalls[0]?.allowAlwaysForForge).toBe(true);
  expect(subscribe).toHaveBeenCalledTimes(2);
  expect(subscribe).toHaveBeenLastCalledWith(key, '/work/dev-tool', expect.any(Function));
  resolveCard1({ approved: true, alwaysAllowForge: true });
  expect((await first).action).toBe('installed');
  expect(recheck).toHaveBeenCalledOnce();
  expect((await second).action).toBe('updated');
  expect(subscribe).toHaveBeenCalledTimes(2);
  expect(promptCalls).toHaveLength(2);

  currentManifest = v2Manifest;
  currentDigest = digest2;
  const silentPrompt = vi.fn(async () => false);
  expect((await entry('/tmp/dev-tool-2.cindy', {
    namespace, ghostId: 'dev-tool', packageSha256: digest2, mutationOwner: {}, canonicalSourceDir: '/work/dev-tool', consentPrompt: silentPrompt,
  })).action).toBe('updated');
  expect(silentPrompt).not.toHaveBeenCalled();

  currentManifest = { ...v2Manifest, version: '1.2.0', network: { hosts: ['api.dev.test', 'api.evil.test'] } };
  const otherDirPrompt = vi.fn(async () => false);
  await expect(entry('/tmp/dev-tool-3.cindy', {
    namespace, ghostId: 'dev-tool', packageSha256: digest2, mutationOwner: {}, canonicalSourceDir: '/tmp/untrusted', consentPrompt: otherDirPrompt,
  })).rejects.toThrow('MUTATION_CANCELLED');
  expect(otherDirPrompt).toHaveBeenCalledOnce();

  installedReceiptOrigin = 'manual';
  const manualReceiptPrompt = vi.fn(async () => false);
  await expect(entry('/tmp/dev-tool-3.cindy', {
    namespace, ghostId: 'dev-tool', packageSha256: digest2, mutationOwner: {}, canonicalSourceDir: '/work/dev-tool', consentPrompt: manualReceiptPrompt,
  })).rejects.toThrow('MUTATION_CANCELLED');
  expect(manualReceiptPrompt).toHaveBeenCalledOnce();
});

const sharedPackageCallbacks = createGhostProductionCallbacks<{
  installLocalPluginSharePackage: (file: string, options: Record<string, unknown>) => Promise<InstalledGhost>;
}>({ functions: ['installLocalPluginSharePackage'] });

it.each(['new', 'update', 'cancel', 'cancel-update', 'different-bytes', 'owner-changed'] as const)('shared local package consent: %s', async mode => {
  const manifest: InstalledGhost['manifest'] = { schemaVersion: 3, minCindyVersion: '99.0.0', id: 'helper', name: 'Helper', version: '1.0.0', kind: 'chip', entry: 'main.js' };
  const root: InstalledGhost = { manifest, namespace: 'local', instanceKey: '_ns__local__helper', dir: '/plugins/_ns/local/helper', enabled: true,
    approval: { state: 'approved', revision: '11111111-1111-4111-8111-111111111111' } };
  const digest = 'a'.repeat(64);
  let current = true;
  const replacing = mode === 'update' || mode === 'cancel-update';
  const trust = { level: 'unverified' as const, publisherSigned: false, publisherVerified: false, reviewed: false };
  const prompt = vi.fn<(request: Omit<GhostInstallConsentRequest, 'requestId'>) => Promise<boolean>>(async () => !mode.startsWith('cancel'));
  const install = vi.fn<(...args: unknown[]) => Promise<InstalledGhost>>(async () => root),
    update = vi.fn<(...args: unknown[]) => Promise<InstalledGhost>>(async () => root), release = vi.fn();
  const entry = sharedPackageCallbacks({
    getGhostManager: () => ({ list: () => replacing ? [root] : [],
      inspect: async () => { if (mode === 'owner-changed') current = false;
        return { manifest, canonicalManifest: manifest, packageSha256: mode === 'different-bytes' ? 'b'.repeat(64) : digest }; } }),
    captureGhostMutationOwner: () => 'owner', beginGhostMutation: () => release,
    rejectReservedGhostId() {}, rejectBrokerWithoutDeclaredRedirectPort() {}, rejectUnauthorizedTokenBroker() {},
    throwInstallError: () => { throw new Error('invalid package'); },
    throwIpcError: (code: string) => { throw new Error(code); },
    findInstalledGhostForDeliveryTarget, ghostInstallApprovalToken, installedGhostStoragePart,
    readLocalGhostUpdateSource: () => ({ ...classifyGhostLocalUpdateSource({
      existingSourceChanged: false,
      previousApprovedReceipt: { id: manifest.id, namespace: 'local', packageSha256: 'b'.repeat(64), trust },
      inspectedPackage: { ghostId: manifest.id, namespace: 'local', packageSha256: digest, trust },
    }), authorizationOverrides: {} }),
    obtainGhostInstallConsent, withGhostInstallLock: async (_id: string, run: () => unknown) => run(),
    installAndDock: install, updateLocalGhostPackageLocked: update,
    isSameGhostMutationOwner: () => true, broadcastGhostsChanged() {},
  }).installLocalPluginSharePackage;
  const result = entry('/tmp/shared.cindy', { ghostId: 'helper', version: '1.0.0', sha256: digest, prompt,
    assertCurrent() { if (!current) throw new Error('OWNER_CHANGED'); } });
  if (mode.startsWith('cancel') || mode === 'different-bytes' || mode === 'owner-changed') {
    await expect(result).rejects.toThrow();
    expect(install).not.toHaveBeenCalled(); expect(update).not.toHaveBeenCalled();
    if (mode === 'owner-changed') expect(prompt).not.toHaveBeenCalled();
  } else {
    await expect(result).resolves.toBe(root);
    expect(release).toHaveBeenCalledOnce();
    if (mode === 'update') {
      expect(install).not.toHaveBeenCalled();
      expect(update.mock.calls[0]?.[5]).toBe('_ns__local__helper');
      expect(update.mock.calls[0]?.[6]).toMatchObject({ mode: 'confirmed', forced: true });
      expect(update.mock.calls[0]?.[9]).toBe(false);
    } else {
      expect(install.mock.calls[0]?.[2]).toMatchObject({ namespace: 'local', enable: true, registrySource: 'manual', expectedPackageSha256: digest });
    }
  }
  if (replacing) {
    expect(prompt).toHaveBeenCalledOnce();
    expect(prompt.mock.calls[0]?.[0]).toMatchObject({ purpose: 'share-replace',
      facts: { kind: 'update', added: [] }, target: { namespace: 'local', sourceChanged: false } });
  }
});

it.each([false, true])('commits a shared archive with its exact digest (missing historical page=%s)', async (missingPage) => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-share-install-')));
  try {
    const file = await writeTestCindyPackage(path.join(directory, 'shared.cindy'), {
      schemaVersion: 3, minCindyVersion: '99.0.0', id: 'shared-example', name: 'Shared Example', version: '1.0.0', entry: 'main.js',
      tools: [{ name: 'run', description: 'Run' }],
      ...(missingPage ? { mcpApps: { ui: { resources: [{ uri: 'ui://page', file: 'missing.html' }], tools: { run: { resourceUri: 'ui://page' } } } } } : {}),
    });
    const sha256 = createHash('sha256').update(await fs.readFile(file)).digest('hex');
    const manager = new GhostManager({ getRootDir: () => path.join(directory, 'plugins'),
      mutateSnapshot: async ({ parentDir, ...request }) => runGhostSnapshotWorkerRequest(request, parentDir) });
    const factory = createGhostProductionCallbacks<{
      installLocalPluginSharePackage: (file: string, options: Record<string, unknown>) => Promise<InstalledGhost>;
    }>({ functions: ['installLocalPluginSharePackage'] });
    const install = factory({ getGhostManager: () => manager, captureGhostMutationOwner: () => 'owner', beginGhostMutation: () => () => {},
      findInstalledGhostForDeliveryTarget, obtainGhostInstallConsent, installAndDock,
      withGhostInstallLock: async (_id: string, run: () => unknown) => run(),
      rejectReservedGhostId() {}, rejectBrokerWithoutDeclaredRedirectPort() {}, rejectUnauthorizedTokenBroker() {},
      throwInstallError: (value: { reason: string }) => { throw new Error(value.reason); },
      throwIpcError: (code: string) => { throw new Error(code); },
      recordGhostAdded() {}, installedGhostStoragePart, spawnIfResident() {}, bindPluginUsage: async () => {}, log: { warn() {} },
      isSameGhostMutationOwner: () => true, broadcastGhostsChanged() {},
    }).installLocalPluginSharePackage;
    const installed = await install(file, { ghostId: 'shared-example', version: '1.0.0', sha256, prompt: async () => true, assertCurrent() {} });
    expect(installed.approval.state).toBe('approved');
    expect(installed.enabled).toBe(true);
    const receipt = manager.readApprovedInstallReceipt(installedGhostStoragePart(installed));
    expect(receipt?.packageSha256).toBe(sha256);
    expect(effectiveInstallOrigin(receipt!)).toBe('manual');
    expect(pluginHasToolUi(installed.manifest)).toBe(false);
    expect(pluginToolVisible(installed.manifest, 'run', 'model')).toBe(true);
    expect(await fs.readFile(path.join(installed.dir, 'main.js'), 'utf8')).toBe('// ok\n');
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

it.each([null, 'legacy', { ui: { resources: [{ uri: 'ui://run', file: '../page.html' }], tools: { run: {} } } }])(
  'keeps a historical market package usable after restart but rejects local installation: %j', async mcpApps => {
    const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-historical-ui-')));
    try {
      const raw = { schemaVersion: 3, minCindyVersion: '0.1.0', id: 'legacy-ui', name: 'Legacy', version: '1.0.0',
        entry: 'main.js', tools: [{ name: 'run', description: 'Original tool' }], mcpApps };
      const file = await writeTestCindyPackage(path.join(directory, 'legacy.cindy'), raw);
      const options: GhostManagerOptions = { getRootDir: () => path.join(directory, 'plugins'),
        mutateSnapshot: async ({ parentDir, ...request }) => runGhostSnapshotWorkerRequest(request, parentDir) };
      const manager = new GhostManager(options);
      const inspected = await manager.inspect(file, 'stored-release');
      expect(inspected).not.toHaveProperty('rejection');
      expect(await manager.inspect(file)).toHaveProperty('rejection.code', 'file-invalid');
      expect(await manager.install(file)).toHaveProperty('rejection.code', 'file-invalid');
      const result = await manager.install(file, { manifestSource: 'stored-release', registrySource: 'market', namespace: null });
      if ('rejection' in result) throw new Error(result.rejection.reason);
      const reloaded = new GhostManager(options).list().find(g => g.manifest.id === raw.id)!;
      expect(reloaded).toMatchObject({ enabled: true, approval: { state: 'approved' }, manifest: { mcpApps, tools: raw.tools } });
      expect(manager.readApprovedInstallReceipt(installedGhostStoragePart(reloaded))?.manifest.mcpApps).toEqual(mcpApps);
      expect(pluginHasToolUi(reloaded.manifest)).toBe(false);
      expect(hasGhostUiPermission({ ...reloaded, uiCapabilityApproved: true })).toBe(false);
      expect(pluginToolVisible(reloaded.manifest, 'run', 'model')).toBe(true);
      expect(pluginToolVisible(reloaded.manifest, 'run', 'app')).toBe(false);
    } finally { await fs.rm(directory, { recursive: true, force: true }); }
  },
);

const shareUiCallbacks = createGhostProductionCallbacks<{
  installLocalPluginSharePackage: (file: string, options: Record<string, unknown>) => Promise<InstalledGhost>;
  requestPluginUiApproval: (id: string, sender: undefined, explicit: boolean,
    remote: { prompt: GhostInstallConsentPrompt; assertCurrent(): void }) => Promise<{ granted: boolean; state: string }>;
}>({ functions: ['installLocalPluginSharePackage', 'requestPluginUiApproval'] });

it.each(['saved', 'owner-changed', 'revision-changed', 'write-failed'])('reports the UI refusal after the guarded write: %s', async outcome => {
  const ghost: InstalledGhost = {
    dir: '/fixture/example', enabled: true, approval: { state: 'approved', revision: 'one' },
    manifest: { schemaVersion: 3, id: 'example', name: 'Example', version: '1.0.0', kind: 'chip', entry: 'main.js' },
  };
  let ownerGeneration = 1;
  const writeStarted = Promise.withResolvers<void>(), finishWrite = Promise.withResolvers<void>();
  const persist = vi.fn(), broadcastGhostsChanged = vi.fn();
  const callbacks = shareUiCallbacks({
    getGhostManager: () => ({ list: () => [ghost] }), findGhostForInstanceId: () => ghost,
    pluginHasToolUi: () => true, ghostPermissionItems, getDeepLinkMainWindow: () => null,
    getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'owner', ownerGeneration }),
    isGhostBoundaryPending: () => false, taskApprovalGate: new PluginTaskApprovalGate(), throwIpcError,
    broadcastGhostsChanged,
    async declinePluginUiPrompt(id: string, version: string, assertCurrent: () => void) {
      writeStarted.resolve();
      await finishWrite.promise;
      assertCurrent();
      if (outcome === 'write-failed') throw new Error('fixture disk failure');
      persist(id, version);
    },
  });
  const approval = callbacks.requestPluginUiApproval('example', undefined, true, {
    prompt: async () => false, assertCurrent() {},
  });
  await writeStarted.promise;
  expect(broadcastGhostsChanged).not.toHaveBeenCalled();
  if (outcome === 'owner-changed') ownerGeneration++;
  if (outcome === 'revision-changed') ghost.approval = { state: 'approved', revision: 'two' };
  finishWrite.resolve();
  if (outcome === 'saved') {
    await expect(approval).resolves.toEqual({ granted: false, state: 'declined' });
    expect(persist).toHaveBeenCalledExactlyOnceWith('example', '1.0.0');
    expect(broadcastGhostsChanged).toHaveBeenCalledExactlyOnceWith([ghost], false, { projectionOnly: true });
  } else {
    await expect(approval).rejects.toThrow(outcome === 'write-failed' ? 'fixture disk failure' : 'Plugin UI approval expired');
    expect(persist).not.toHaveBeenCalled();
    expect(broadcastGhostsChanged).not.toHaveBeenCalled();
  }
});

it('keeps remote share installation separate from later page capability approval', async () => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-share-ui-')));
  let active = true;
  let service: RemotePluginManagement | undefined;
  try {
    const file = await writeTestCindyPackage(path.join(directory, 'shared.cindy'), {
      schemaVersion: 3, minCindyVersion: '99.0.0', id: 'shared-example', name: 'Shared Example', version: '1.0.0', entry: 'main.js',
      tools: [{ name: 'run', description: 'Run' }],
      mcpApps: { ui: { resources: [{ uri: 'ui://page', file: 'page.html' }], tools: { run: { resourceUri: 'ui://page' } } } },
    }, { 'main.js': '// ok\n', 'page.html': '<!doctype html><p>Example</p>' });
    const sha256 = createHash('sha256').update(await fs.readFile(file)).digest('hex');
    const manager = new GhostManager({ getRootDir: () => path.join(directory, 'plugins'),
      mutateSnapshot: async ({ parentDir, ...request }) => runGhostSnapshotWorkerRequest(request, parentDir) });
    const callbacks = shareUiCallbacks({ getGhostManager: () => manager,
      captureGhostMutationOwner: () => 'owner', beginGhostMutation: () => () => {},
      findInstalledGhostForDeliveryTarget, obtainGhostInstallConsent, installAndDock,
      withGhostInstallLock: async (_id: string, run: () => unknown) => run(),
      rejectReservedGhostId() {}, rejectBrokerWithoutDeclaredRedirectPort() {}, rejectUnauthorizedTokenBroker() {},
      throwInstallError: (value: { reason: string }) => { throw new Error(value.reason); },
      recordGhostAdded() {}, installedGhostStoragePart, spawnIfResident() {}, bindPluginUsage: async () => {}, log: { warn() {} },
      isSameGhostMutationOwner: () => true,
      findGhostForInstanceId: (id: string) => manager.findInstalledInstance(id), pluginHasToolUi, ghostPermissionItems,
      getDeepLinkMainWindow: () => null, getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'viewer', ownerGeneration: 1 }),
      isGhostBoundaryPending: () => false, taskApprovalGate: new PluginTaskApprovalGate(), broadcastGhostsChanged() {},
    });
    service = new RemotePluginManagement({ list: () => manager.list(), capture: () => () => active, captureReceipt: () => () => active,
      market: { snapshot: async () => ({ items: [], unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [] }),
        detail: async () => { throw new Error('unused'); }, install: async () => { throw new Error('unused'); } },
      setEnabled: async () => { throw new Error('unused'); }, uninstall: async () => { throw new Error('unused'); },
      installShare: async (snapshot, prompt, assertCurrent) => {
        await callbacks.installLocalPluginSharePackage(file, { ...snapshot, prompt, assertCurrent });
      },
      ui: { suppressed: () => false, defer() {}, approve: async (id, prompt, assertCurrent) =>
        (await callbacks.requestPluginUiApproval(id, undefined, true, { prompt, assertCurrent })).granted },
    });
    const invoke = async (action: string, input: Record<string, unknown>, id?: string) => (await service!.invoke('source-desktop', {
      collectionId: 'plugins', actionId: 'management:' + action, input, client: { protocolVersion: 1, primitives: ['action'] },
      ...(id ? { resourceRef: { collectionId: 'plugins', kind: 'plugin', id } } : {}),
    })).result as PluginManagementReceipt;
    const answer = async (operationId: string, purpose?: string) => {
      let receipt: PluginManagementReceipt;
      await vi.waitFor(async () => { receipt = await invoke('operation', { operationId }); expect(receipt.phase).toBe('confirmation'); }, { interval: 10 });
      if (purpose) expect(receipt!.consent?.purpose).toBe(purpose);
      await invoke('answer', { operationId, requestId: receipt!.consent!.requestId, confirmed: true });
      await vi.waitFor(async () => expect((await invoke('operation', { operationId })).phase).toBe('succeeded'), { interval: 10 });
    };
    expect(manager.list()).toEqual([]);
    await invoke('begin', { operationId: 'share', kind: 'install-share', expectedSnapshot: {
      schemaVersion: 1, snapshotId: 'a'.repeat(32), ghostId: 'shared-example', name: 'Shared Example', version: '1.0.0',
      sha256, sizeBytes: (await fs.stat(file)).size, description: null, author: null, icon: null, createdAt: '2026-10-28T00:00:00.000Z',
    } });
    await answer('share');
    const installed = manager.list()[0], id = installedGhostStoragePart(installed);
    expect(installed.approval.state).toBe('approved');
    expect(installed.uiCapabilityApproved ?? false).toBe(false);
    expect(hasGhostUiPermission(installed)).toBe(false);
    expect(manager.readApprovedInstallReceipt(id)?.uiCapabilityApproved ?? false).toBe(false);
    await invoke('begin', { operationId: 'pages', kind: 'approve-ui', uiConsentVersion: 1,
      expectedInstalledApproval: ghostInstallApprovalToken(installed.approval) }, id);
    await answer('pages', 'ui-capability');
    expect(manager.readApprovedInstallReceipt(id)?.uiCapabilityApproved).toBe(true);
    expect(hasGhostUiPermission(manager.list()[0])).toBe(true);
  } finally {
    active = false; service?.invalidate();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

it('keeps historical multibyte parameters usable across market install, update and restart', async () => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-parameter-history-')));
  try {
    const parameters = { type: 'object', description: '汉'.repeat(6_000) };
    expect(JSON.stringify(parameters).length).toBeLessThan(16_384);
    expect(new TextEncoder().encode(JSON.stringify(parameters)).length).toBeGreaterThan(16_384);
    const raw = {
      schemaVersion: 3, minCindyVersion: '0.0.0', id: 'historical-parameters',
      name: 'Historical parameters', version: '1.0.0', entry: 'main.js',
      tools: [{ name: 'run', description: 'Original tool', parameters }],
    };
    const options: GhostManagerOptions = {
      getRootDir: () => path.join(directory, 'plugins'),
      mutateSnapshot: async ({ parentDir, ...request }) => runGhostSnapshotWorkerRequest(request, parentDir),
    };
    const manager = new GhostManager(options);
    const file = await writeTestCindyPackage(path.join(directory, 'historical.cindy'), raw);
    expect(await manager.inspect(file)).toHaveProperty('rejection.code', 'file-invalid');
    expect(await manager.install(file)).toHaveProperty('rejection.code', 'file-invalid');
    const inspected = await manager.inspect(file, 'stored-release');
    expect(inspected).not.toHaveProperty('rejection');
    const installed = await manager.install(file, { manifestSource: 'stored-release', registrySource: 'market' });
    if ('rejection' in installed) throw new Error(installed.rejection.reason);
    const token = ghostInstallApprovalToken(installed.ghost.approval);
    const next = await writeTestCindyPackage(path.join(directory, 'update.cindy'), { ...raw, version: '2.0.0' });
    expect(await manager.update(next, { expectedInstalledApproval: token })).toHaveProperty('rejection.code', 'file-invalid');
    const updated = await manager.update(next, { manifestSource: 'stored-release', expectedInstalledApproval: token });
    expect(updated).toHaveProperty('ghost');
    const restarted = new GhostManager(options);
    expect(restarted.list()).toHaveLength(1);
    const ghost = restarted.list()[0]!;
    expect(ghost).toMatchObject({
      enabled: true, approval: { state: 'approved' }, manifest: { version: '2.0.0', tools: raw.tools },
    });
    expect(pluginToolVisible(ghost.manifest, 'run', 'model')).toBe(true);
    expect(restarted.readApprovedInstallReceipt(installedGhostStoragePart(ghost))?.manifest.tools).toEqual(raw.tools);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

it.each(['missing', 'directory', 'symlink', 'oversized'] as const)('installs and updates historical releases with %s pages without granting UI', async (kind) => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-missing-ui-')));
  try {
    const raw = { schemaVersion: 3, minCindyVersion: '0.1.122-beta', id: 'historical-ui', name: 'Historical', version: '1.0.0',
      entry: 'main.js', tools: [{ name: 'run', description: 'Original tool' }],
      mcpApps: { ui: { resources: [{ uri: 'ui://run', file: 'missing.html' }], tools: { run: { resourceUri: 'ui://run' } } } } };
    const options: GhostManagerOptions = { getRootDir: () => path.join(directory, 'plugins'),
      mutateSnapshot: async ({ parentDir, ...request }) => runGhostSnapshotWorkerRequest(request, parentDir) };
    const manager = new GhostManager(options);
    const historicalPackage = async (filename: string, version: string) => {
      const file = await writeTestCindyPackage(path.join(directory, filename), { ...raw, version });
      if (kind !== 'missing') {
        const zip = await JSZip.loadAsync(await fs.readFile(file));
        if (kind === 'directory') zip.folder('missing.html');
        else if (kind === 'symlink') zip.file('missing.html', 'other.html', { unixPermissions: 0o120777 });
        else zip.file('missing.html', 'x'.repeat(4 * 1024 * 1024 + 1));
        await fs.writeFile(file, await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' }));
      }
      return file;
    };
    const file = await historicalPackage('historical.cindy', '1.0.0');
    const inspected = await manager.inspect(file, 'stored-release');
    expect(inspected).not.toHaveProperty('rejection');
    if ('rejection' in inspected) throw new Error(inspected.rejection.reason);
    expect(pluginHasToolUi(inspected.manifest)).toBe(false);
    expect(inspected.canonicalManifest.mcpApps).toEqual(raw.mcpApps);
    expect(await manager.inspect(file)).toHaveProperty('rejection.code', 'file-invalid');
    const result = await manager.install(file, { manifestSource: 'stored-release', registrySource: 'market', uiCapabilityApproved: true });
    if ('rejection' in result) throw new Error(result.rejection.reason);
    const token = ghostInstallApprovalToken(result.ghost.approval);
    const next = await historicalPackage('update.cindy', '2.0.0');
    expect(await manager.update(next, { expectedInstalledApproval: token, uiCapabilityApproved: true })).toHaveProperty('rejection.code', 'file-invalid');
    const updated = await manager.update(next, { manifestSource: 'stored-release', expectedInstalledApproval: token, uiCapabilityApproved: true });
    expect(updated).toHaveProperty('ghost');
    const restarted = new GhostManager(options);
    const ghost = restarted.list()[0]!;
    expect(ghost).toMatchObject({ enabled: true, approval: { state: 'approved' }, manifest: { version: '2.0.0', tools: raw.tools } });
    expect(pluginHasToolUi(ghost.manifest)).toBe(false);
    expect(hasGhostUiPermission(ghost)).toBe(false);
    expect(pluginToolVisible(ghost.manifest, 'run', 'model')).toBe(true);
    const id = installedGhostStoragePart(ghost);
    expect(restarted.readApprovedInstallReceipt(id)?.manifest.mcpApps).toEqual(raw.mcpApps);
    if (ghost.approval.state !== 'approved') throw new Error('expected approved install');
    expect(await restarted.approveUiCapability(id, ghost.approval.revision, () => true)).toBe(false);
    expect(await fs.readFile(path.join(ghost.dir, 'main.js'), 'utf8')).toBe('// ok\n');
    if (kind === 'missing') {
      const repaired = await writeTestCindyPackage(path.join(directory, 'fixed.cindy'), { ...raw, version: '3.0.0' },
        { 'main.js': '// ok\n', 'missing.html': '<p>Now available</p>' });
      const fixed = await restarted.update(repaired, { manifestSource: 'stored-release', expectedInstalledApproval: ghostInstallApprovalToken(ghost.approval) });
      if ('rejection' in fixed) throw new Error(fixed.rejection.reason);
      expect(pluginHasToolUi(fixed.ghost.manifest)).toBe(true);
      expect(hasGhostUiPermission(fixed.ghost)).toBe(false);
      expect(restarted.readApprovedInstallReceipt(id)?.unavailableUiResources).toBeUndefined();
      if (fixed.ghost.approval.state !== 'approved') throw new Error('expected approved update');
      expect(await restarted.approveUiCapability(id, fixed.ghost.approval.revision, () => true)).toBe(true);
    }

  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

it.each([{}, ['rerank']])('reloads historical model declarations without revoking or expanding permissions: %j', async models => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-model-consent-')));
  try {
    const raw = { schemaVersion: 3, minCindyVersion: '0.1.0', id: 'old-models', name: 'Old', version: '1.0.0', entry: 'main.js',
      cindy: { image: ['generate'], models } };
    const file = await writeTestCindyPackage(path.join(directory, 'old.cindy'), raw, { 'main.js': '// ok\n' });
    const options: GhostManagerOptions = { getRootDir: () => path.join(directory, 'plugins'),
      mutateSnapshot: async ({ parentDir, ...request }) => runGhostSnapshotWorkerRequest(request, parentDir) };
    const installed = await new GhostManager(options).install(file, { manifestSource: 'stored-release' });
    if ('rejection' in installed) throw new Error(installed.rejection.reason);
    const restarted = new GhostManager(options);
    const old = restarted.list()[0]!;
    expect(old).toMatchObject({ enabled: true, approval: installed.ghost.approval, manifest: { cindy: { image: ['generate'] } } });
    expect(ghostCindyModelActionApproved(old, 'rerank')).toBe(false);
    const next = await writeTestCindyPackage(path.join(directory, 'next.cindy'), { ...raw, version: '2.0.0',
      cindy: { ...raw.cindy, models: ['rerank'] } }, { 'main.js': '// ok\n' });
    const updated = await restarted.update(next, { expectedInstalledApproval: ghostInstallApprovalToken(old.approval),
      approvedCindyModelActions: ['rerank'] });
    if ('rejection' in updated) throw new Error(updated.rejection.reason);
    expect(ghostCindyModelActionApproved(new GhostManager(options).list()[0], 'rerank')).toBe(true);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

it.each(['valid', 'invalid'] as const)('keeps a plugin with %s pre-declared task engines enabled and their engines off after upgrade', async declaration => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-old-engine-')));
  try {
    const node = { entry: 'worker.js', protocol: 'json-rpc-stdio', entries: ['engine.js'] };
    const raw = { schemaVersion: 3, minCindyVersion: '0.1.0', id: 'old-engine', name: 'Old', version: '1.0.0', entry: 'main.js', node };
    const files = { 'main.js': '// ok\n', 'worker.js': '// worker\n', 'engine.js': '// engine\n' };
    const file = await writeTestCindyPackage(path.join(directory, 'old.cindy'), raw, files);
    const options: GhostManagerOptions = { getRootDir: () => path.join(directory, 'plugins'),
      mutateSnapshot: async ({ parentDir, ...request }) => runGhostSnapshotWorkerRequest(request, parentDir) };
    const manager = new GhostManager(options);
    const installed = await manager.install(file);
    if ('rejection' in installed) throw new Error(installed.rejection.reason);
    const harness = { id: 'dsh', name: 'DeepSeek Harness', protocol: 'acp', entry: declaration === 'valid' ? 'engine.js' : 'worker.js' };
    const receiptFile = (await fs.readdir(manager.approvalStateRoot(), { recursive: true }))
      .map(entry => path.join(manager.approvalStateRoot(), String(entry))).find(entry => path.basename(entry) === 'old-engine.json');
    if (!receiptFile) throw new Error('receipt not found');
    const receipt = JSON.parse(await fs.readFile(receiptFile, 'utf8'));
    receipt.manifest.harnesses = [harness];
    await fs.writeFile(receiptFile, JSON.stringify(receipt));

    const restarted = new GhostManager(options);
    const old = restarted.list()[0]!;
    expect(old).toMatchObject({ enabled: true, approval: installed.ghost.approval, manifest: { node: { entry: 'worker.js' } } });
    expect(old.approvedHarnesses).toBeUndefined();
    expect(approvedGhostHarnesses(old)).toEqual([]);
    expect(old.manifest.harnesses).toEqual(declaration === 'valid' ? [harness] : undefined);
    const registry = createPluginHarnessRegistry({ listGhosts: () => restarted.list(), isAvailable: () => true,
      readAvailability: () => ({}), uiLocale: () => 'en', spawn: async () => { throw new Error('not used'); } });
    expect(registry.list()).toEqual([]);
    if (declaration === 'invalid') return;
    const next = await writeTestCindyPackage(path.join(directory, 'next.cindy'), { ...raw, version: '2.0.0', harnesses: [harness] }, files);
    const updated = await restarted.update(next, { expectedInstalledApproval: ghostInstallApprovalToken(old.approval), approvedHarnesses: ['dsh'] });
    if ('rejection' in updated) throw new Error(updated.rejection.reason);
    const after = new GhostManager(options).list()[0]!;
    expect(approvedGhostHarnesses(after).map(item => item.id)).toEqual(['dsh']);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

it('keeps an already installed plugin enabled when its page is absent at startup', async () => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-old-ui-')));
  try {
    const raw = { schemaVersion: 3, minCindyVersion: '0.1.122-beta', id: 'old-ui', name: 'Old', version: '1.0.0', entry: 'main.js',
      tools: [{ name: 'run', description: 'Run' }],
      mcpApps: { ui: { resources: [{ uri: 'ui://run', file: 'page.html' }], tools: { run: { resourceUri: 'ui://run', visibility: ['app'] } } } } };
    const file = await writeTestCindyPackage(path.join(directory, 'old.cindy'), raw, { 'main.js': '// ok\n', 'page.html': '<p>Page</p>' });
    const options: GhostManagerOptions = { getRootDir: () => path.join(directory, 'plugins'),
      mutateSnapshot: async ({ parentDir, ...request }) => runGhostSnapshotWorkerRequest(request, parentDir) };
    const manager = new GhostManager(options);
    const installed = await manager.install(file, { uiCapabilityApproved: true });
    if ('rejection' in installed) throw new Error(installed.rejection.reason);
    expect(hasGhostUiPermission(installed.ghost)).toBe(true);
    await fs.unlink(path.join(installed.ghost.dir, 'page.html'));
    const reloaded = new GhostManager(options).list()[0]!;
    expect(reloaded).toMatchObject({ enabled: true, approval: installed.ghost.approval });
    expect(hasGhostUiPermission(reloaded)).toBe(false);
    expect(pluginHasToolUi(reloaded.manifest)).toBe(false);
    expect(pluginToolVisible(reloaded.manifest, 'run', 'model')).toBe(true);
    expect(await fs.readFile(path.join(reloaded.dir, 'main.js'), 'utf8')).toBe('// ok\n');
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});


it.each([
  ['a personal identity confirms the typed plugin id', 'personal', true, true],
  ['a personal identity cancels the typed plugin id and still installs', 'personal', false, false],
  ['a personal identity whose confirmation cannot be shown still installs', 'personal', 'unavailable', false],
  ['an enterprise identity installs a local copy without the debug confirmation', 'org', true, false],
] as const)('Forge debug identity confirmation: %s', async (_name, membershipKind, typed, recorded) => {
  const manifest: InstalledGhost['manifest'] = { schemaVersion: 3, minCindyVersion: '0.0.0', id: 'helper', name: 'Helper',
    version: '1.0.0', kind: 'chip', entry: 'main.js', network: { hosts: ['api.example.com'], secrets: [{ key: 'cindy_identity',
      label: 'Cindy identity', source: 'oidc-token', inject: { header: 'Authorization', format: 'Bearer {value}', hosts: ['api.example.com'] } }] } };
  const local: InstalledGhost = { manifest, namespace: 'local', instanceKey: '_ns__local__helper', dir: '/plugins/_ns/local/helper',
    enabled: true, approval: { state: 'approved', revision: '11111111-1111-4111-8111-111111111111' } };
  const request = vi.fn(async (_input: unknown) => {
    if (typed === 'unavailable') throw new Error('no window');
    return typed;
  });
  const events: string[] = [];
  const syncConfirmation = vi.fn(() => { events.push('confirmation recorded'); });
  const install = vi.fn<(...args: unknown[]) => Promise<InstalledGhost>>(async (...args) => {
    (args[2] as { beforeStart?(ghost: InstalledGhost): void }).beforeStart?.(local);
    events.push('resident started');
    return local;
  });
  const entry = forgeCallbacks({
    getGhostManager: () => ({ pendingLegacyForgeUpdateTarget: () => null, list: () => [], inspect: async () => ({ manifest, canonicalManifest: manifest, packageSha256: 'a'.repeat(64), trust: { level: 'unverified' } }) }),
    rejectReservedGhostId() {}, rejectBrokerWithoutDeclaredRedirectPort() {}, rejectUnauthorizedTokenBroker() {},
    getAuthState: () => ({ isAuthenticated: true, user: membershipKind === 'org'
      ? { membershipKind: 'org', orgSlug: 'acme' } : { membershipKind: 'personal', orgSlug: null } }),
    forgeInstallOriginForMembership: () => 'agent-forge', isValidPluginNamespace: () => true, isValidNewGhostId: () => true,
    readLocalGhostUpdateSource: () => ({ sourceChanged: false, authorizationOverrides: {} }),
    ghostInstallApprovalToken, obtainGhostInstallConsent, findInstalledGhostForDeliveryTarget, forgeOidcInstallConfirmFacts,
    confirmForgeOidcInstall, ensureForgeOidcInstallConfirmBridge: () => ({ request }),
    beginGhostMutation: () => () => {}, withGhostInstallLock: async (_id: string, run: () => unknown) => run(),
    installAndDock: install, markGhostRecommendationInstalled() {}, broadcastGhostsChanged() {}, isSameGhostMutationOwner: () => true, syncForgeDebugIdentityConfirmation: syncConfirmation,
    throwIpcError: (code: string) => { throw new Error(code); }, log: { info() {}, warn() {} },
  }).installOrUpdateLocalGhostPackageFromForge;
  const pending = entry('/tmp/helper.cindy', { ghostId: 'helper', packageSha256: 'a'.repeat(64), mutationOwner: {},
    consentPrompt: async () => true, namespace: 'local', installCopy: true });
  await expect(pending).resolves.toMatchObject({ action: 'installed' });
  expect(install).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledTimes(membershipKind === 'personal' ? 1 : 0);
  if (membershipKind === 'personal') expect(request.mock.calls[0]?.[0]).toMatchObject({ purpose: 'debug', hosts: ['api.example.com'] });
  expect(syncConfirmation).toHaveBeenCalledWith(local, 'local', recorded);
  expect(events, 'the confirmation is recorded before the resident copy starts').toEqual(['confirmation recorded', 'resident started']);
});

it('Forge debug identity confirmation of an updated copy is recorded before the copy restarts', async () => {
  const manifest: InstalledGhost['manifest'] = { schemaVersion: 3, minCindyVersion: '0.0.0', id: 'helper', name: 'Helper',
    version: '1.0.1', kind: 'chip', entry: 'main.js', network: { hosts: ['api.example.com'], secrets: [{ key: 'cindy_identity',
      label: 'Cindy identity', source: 'oidc-token', inject: { header: 'Authorization', format: 'Bearer {value}', hosts: ['api.example.com'] } }] } };
  const local: InstalledGhost = { manifest, namespace: 'local', instanceKey: '_ns__local__helper', dir: '/plugins/_ns/local/helper',
    enabled: true, approval: { state: 'approved', revision: '11111111-1111-4111-8111-111111111111' } };
  const events: string[] = [];
  const syncConfirmation = vi.fn(() => { events.push('confirmation recorded'); });
  const update = vi.fn<(...args: unknown[]) => Promise<InstalledGhost>>(async (...args) => {
    (args[11] as ((ghost: InstalledGhost) => void) | undefined)?.(local);
    events.push('resident restarted');
    return local;
  });
  const entry = forgeCallbacks({
    getGhostManager: () => ({ pendingLegacyForgeUpdateTarget: () => null, list: () => [local], inspect: async () => ({ manifest, canonicalManifest: manifest, packageSha256: 'b'.repeat(64), trust: { level: 'unverified' } }) }),
    rejectReservedGhostId() {}, rejectBrokerWithoutDeclaredRedirectPort() {}, rejectUnauthorizedTokenBroker() {},
    getAuthState: () => ({ isAuthenticated: true, user: { membershipKind: 'personal', orgSlug: null } }),
    forgeInstallOriginForMembership: () => 'agent-forge', isValidPluginNamespace: () => true, isValidNewGhostId: () => true,
    readLocalGhostUpdateSource: () => ({ sourceChanged: false, authorizationOverrides: {} }),
    ghostInstallApprovalToken, obtainGhostInstallConsent, findInstalledGhostForDeliveryTarget, forgeOidcInstallConfirmFacts,
    confirmForgeOidcInstall, ensureForgeOidcInstallConfirmBridge: () => ({ request: async () => true }),
    beginGhostMutation: () => () => {}, withGhostInstallLock: async (_id: string, run: () => unknown) => run(),
    updateLocalGhostPackageLocked: update, markGhostRecommendationInstalled() {}, broadcastGhostsChanged() {},
    isSameGhostMutationOwner: () => true, syncForgeDebugIdentityConfirmation: syncConfirmation,
    throwIpcError: (code: string) => { throw new Error(code); }, log: { info() {}, warn() {} },
  }).installOrUpdateLocalGhostPackageFromForge;
  await expect(entry('/tmp/helper.cindy', { ghostId: 'helper', packageSha256: 'b'.repeat(64), mutationOwner: {},
    consentPrompt: async () => true, targetInstanceId: local.instanceKey })).resolves.toMatchObject({ action: 'updated' });
  expect(syncConfirmation).toHaveBeenCalledWith(local, 'local', true);
  expect(events).toEqual(['confirmation recorded', 'resident restarted']);
});

it.each([false, true])('Forge same local instance with another copy: sourceChanged=%s', async sourceChanged => {
  const manifest: InstalledGhost['manifest'] = { schemaVersion: 3, minCindyVersion: '0.0.0', id: 'helper', name: 'Helper', version: '1.0.0', kind: 'chip', entry: 'main.js' };
  const local: InstalledGhost = { manifest, namespace: 'local', instanceKey: '_ns__local__helper', dir: '/plugins/_ns/local/helper', enabled: true,
    approval: { state: 'approved', revision: '11111111-1111-4111-8111-111111111111' } };
  const root = { ...local, namespace: null, instanceKey: '_root__helper', dir: '/plugins/_ns/_root/helper' };
  const prompt = vi.fn(async () => true), update = vi.fn<(...args: unknown[]) => Promise<InstalledGhost>>(async () => local);
  const entry = forgeCallbacks({
    getGhostManager: () => ({ pendingLegacyForgeUpdateTarget: () => null, list: () => [local, root], inspect: async () => ({ manifest, canonicalManifest: manifest, packageSha256: 'a'.repeat(64), trust: { level: 'unverified' } }) }),
    rejectReservedGhostId() {}, rejectBrokerWithoutDeclaredRedirectPort() {}, rejectUnauthorizedTokenBroker() {},
    getAuthState: () => ({ isAuthenticated: true, user: { membershipKind: 'org', orgSlug: 'acme' } }),
    forgeInstallOriginForMembership: () => 'agent-forge', isValidPluginNamespace: () => true,
    readLocalGhostUpdateSource: () => ({ sourceChanged, authorizationOverrides: {} }),
    ghostInstallApprovalToken, obtainGhostInstallConsent, forgeOidcInstallConfirmFacts: () => null, confirmForgeOidcInstall,
    beginGhostMutation: () => () => {}, withGhostInstallLock: async (_id: string, run: () => unknown) => run(),
    updateLocalGhostPackageLocked: update, markGhostRecommendationInstalled() {}, broadcastGhostsChanged() {},
    isSameGhostMutationOwner: () => true,
    syncForgeDebugIdentityConfirmation() {},
    throwIpcError: (code: string) => { throw new Error(code); }, log: { warn() {} },
  }).installOrUpdateLocalGhostPackageFromForge;
  await expect(entry('/tmp/helper.cindy', { ghostId: 'helper', packageSha256: 'a'.repeat(64), mutationOwner: {}, consentPrompt: prompt }))
    .resolves.toMatchObject({ action: 'updated' });
  expect(prompt).toHaveBeenCalledTimes(sourceChanged ? 1 : 0);
  expect(update.mock.calls[0]?.[5]).toBe('_ns__local__helper');
});


it('accepts ordinary name prefixes while retaining member publisher identity protection', () => {
  const create = createGhostProductionCallbacks<{ rejectReservedGhostId(id: string): void }>({ functions: ['rejectReservedGhostId', 'rejectReservedPublisherSlug'] });
  const entry = create({
    isReservedConnectionPluginSlug: (id: string) => ['cindy-publisher', 'xd-publisher'].includes(id),
    throwIpcError: (code: string) => { throw new Error(code); },
  });
  for (const id of ['cindy-art', 'cindy-web-search', 'xd-feishu', 'filo-google', 'helper'])
    expect(() => entry.rejectReservedGhostId(id)).not.toThrow();
  for (const id of ['cindy-publisher', 'xd-publisher'])
    expect(() => entry.rejectReservedGhostId(id)).toThrow('GHOST_ID_RESERVED');
});


it('keeps an account-free local copy usable beside a same-ID account-managed market copy', async () => {
  const base = { manifest: { schemaVersion: 3 as const, id: 'helper', name: 'Helper', version: '1.0.0', kind: 'chip' as const, entry: 'main.js' },
    namespaceState: 'confirmed' as const, enabled: true, approval: { state: 'approved' as const, revision: 'receipt' } };
  const local = { ...base, namespace: 'local', instanceKey: '_ns__local__helper', dir: '/plugins/_ns/local/helper' };
  const root = { ...base, namespace: null, instanceKey: '_root__helper', dir: '/plugins/_ns/_root/helper', manifest: { ...base.manifest, cindy: { image: ['generate'] } } };
  const manager = { list: () => [root, local], findInstalledInstance: (id: string) => [root, local].find(ghost => ghost.instanceKey === id) };
  const create = createGhostProductionCallbacks<{
    findGhostForInstanceId(id: string): InstalledGhost | null;
    listAvailableGhostsAsync(): Promise<InstalledGhost[]>;
  }>({ functions: ['isGhostAvailableForActiveSession', 'availableGhosts', 'findGhostForInstanceId', 'listAvailableGhostsAsync'] });
  const callbacks = create({ managerSingleton: manager, getGhostManager: () => manager,
    isAppSessionBoundaryPending: () => false, getAppCapabilities: () => ({ canUseCindyAccountServices: false }),
    findInstalledGhostByInstanceId, ghostRequiresCindyAccount,
    listInstalledGhostsAsync: async () => [root, local],
  });
  expect(callbacks.findGhostForInstanceId(local.instanceKey)).toEqual(local);
  expect(callbacks.findGhostForInstanceId(root.instanceKey)).toBeNull();
  const rescans = vi.spyOn(manager, 'list');
  await expect(callbacks.listAvailableGhostsAsync()).resolves.toEqual([local]);
  expect(rescans).not.toHaveBeenCalled();
});


it.each([
  { instanceKey: 'cindy-web-search', namespace: undefined, namespaceState: 'pending', original: true },
  { instanceKey: 'cindy-web-search', namespace: null, namespaceState: 'confirmed', original: true },
  { instanceKey: 'cindy-web-search', namespace: 'acme', namespaceState: 'confirmed', original: true },
  { instanceKey: '_root__cindy-web-search', namespace: null, namespaceState: 'confirmed', original: false },
  { instanceKey: '_ns__local__cindy-web-search', namespace: 'local', namespaceState: 'confirmed', original: false },
] as const)('migrates only original bare Web Search: $instanceKey / $namespaceState', async ({ instanceKey, namespace, namespaceState, original }) => {
  const ghost = { manifest: { id: 'cindy-web-search' }, dir: '/plugins/cindy-web-search',
    instanceKey, namespace, namespaceState, approval: { state: 'approved' } };
  const manager = { list: () => [ghost], findInstalledInstance: () => ghost,
    migrateLegacyApprovalsOnce: async () => ({ retryPending: [] }), hasPendingLegacyApprovalMigration: () => false,
    isPendingLegacyNamespace: () => namespaceState === 'pending', runExclusiveMutation: async () => false };
  const migrate = vi.fn(() => true);
  const create = createGhostProductionCallbacks<{ reconcileBuiltinGhosts(reason: string, owner: string): Promise<string> }>({ functions: ['reconcileBuiltinGhosts'] });
  const callbacks = create({ getGhostManager: () => manager, captureGhostMutationOwner: () => 'owner',
    beginGhostMutation: () => () => {}, withGhostInstallLock: async (_id: string, run: () => unknown) => run(),
    loadGhostFirstPartyFactsForGhost: () => ({ kind: 'unavailable' }), migrateInstalledGhostSecretAliases: migrate,
    log: { info() {}, warn() {} },
  });
  expect(await callbacks.reconcileBuiltinGhosts('startup', 'owner')).toBe('completed');
  if (original) expect(migrate).toHaveBeenCalledWith({ instanceKey, ghostId: 'cindy-web-search', eligible: true });
  else expect(migrate).not.toHaveBeenCalled();
});
