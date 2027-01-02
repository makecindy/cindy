import { PluginLifecycleInvalidated, PluginRetirement } from '../pluginRetirement.js';
import { pluginSelfUpdateTarget } from '../pluginSelfUpdateCore.js';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import JSZip from 'jszip';
import { getPluginToolUi } from '@cindy/plugin-protocol';
import { evaluateGhostInstallConsent } from '../../../shared/ghostInstallConsent';
import { obtainGhostInstallConsent, verifyGhostPackageApproval } from '../ghostInstallConsent';
import { GhostSavedCredentialManager } from '../ghostSavedCredentials.js';
import { GhostConnectionManager } from '../ghostConnections.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  GHOST_SKILL_MD_MAX_BYTES,
  ghostManifestToAuthorFormat,
  ghostInstallApprovalToken,
  ghostPermissionProjectionFingerprint,
  ghostTaskEventApproved,
  validateGhostManifest,
  type InstalledGhost,
} from '../../../shared/ghost';
import {
  CINDY_OFFICIAL_GHOST_TRUST,
  DEFAULT_RENAME_RETRY_DELAYS_MS,
  GhostManager,
  RENAME_RETRY_EXHAUSTED_HINT,
  readLegacyGhostApprovalProjection,
  type GhostManagerOptions,
} from '../GhostManager';
import {
  installedFileModeFromZip,
  unixPermissionsForRepackedEntry,
} from '../ghostZipPermissions';
import { signGhostPackage } from '../ghostSignature';
import { GhostInstallReceiptStore, hashApprovedSkillContent } from '../ghostInstallReceipt';
import { forgeInstallOriginForMembership } from '../forgeOidcInstallConfirmBridge';
import { blockedInstanceRegistryMarketError, createPluginLogicalIdentity, findInstalledGhostByIdentity,
  hasDeliveryNamespace, installedGhostPhysicalRelId, installedGhostStoragePart,
  organizationMarketPlacementError, pluginInstallStoragePart } from '../../../shared/pluginIdentity';
import { runGhostSnapshotWorkerRequest } from '../ghostSnapshotWorkerProcess';
import { writeTestCindyPackage } from './cindyPackageFixture';
import { PluginMarketLedger, ghostManifestDigest } from '../../plugin-market/ledger';
import { projectPluginPublishingSource, projectPluginInstallationSource, projectPluginDefaultSidebarPlacement, projectPluginOrganizationAdopted } from '../pluginPublishingSource';
import * as pluginInstanceRegistry from '../pluginInstanceRegistry';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture';
import { hasPluginHostToolGroupApproval } from '../taskCapability';
import * as ghostInstallConsent from '../ghostInstallConsent';
import { withGhostInstallLock } from '../ghostInstallLock';
import { bindPendingMarketRecordToInspectedPackage } from '../ghostFirstPartyFacts';
import { createDesktopGhostPackageInstaller } from '../ghostPackageInstall.desktop';
import { throwIpcError } from '../../utils/ipcValidate';

const productionManager = createGhostProductionCallbacks<{ getGhostManager(): GhostManager }>({
  functions: ['getGhostManager'], initialize: 'let managerSingleton = null;',
});
const productionMarketInstaller = createGhostProductionCallbacks<{
  installOrUpdateMarketGhostPackage: typeof import('../index')['installOrUpdateMarketGhostPackage'];
}>({
  functions: ['installOrUpdateMarketGhostPackage', 'installOrUpdateMarketGhostPackageLocked', 'throwInstallError'],
  variables: ['installAndDock'],
});

const canLinkFile = (() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-manager-file-link-probe-'));
  try {
    const target = path.join(root, 'target');
    fs.writeFileSync(target, 'probe');
    fs.symlinkSync(target, path.join(root, 'link'), 'file');
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
})();

let workDir: string;
let rootDir: string;
let onChanged: ReturnType<typeof vi.fn>;
let manager: GhostManager;
let hostLocale: string;
let trustedBundledIds: Set<string>;
let recordBuiltinTombstone: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  workDir = fs.realpathSync.native(
    await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-ghost-test-')),
  );
  rootDir = path.join(workDir, 'ghosts');
  onChanged = vi.fn();
  hostLocale = 'zh-CN';
  trustedBundledIds = new Set();
  recordBuiltinTombstone = vi.fn();
  manager = new GhostManager({
    getRootDir: () => rootDir,
    getLocale: () => hostLocale,
    onChanged,
    isTrustedBundledId: (id) => trustedBundledIds.has(id),
    isTrustedBundledSource: (id, sourceDir) =>
      trustedBundledIds.has(id) &&
      path.resolve(sourceDir) === path.resolve(workDir, 'bundled-seeds', id),
    recordBuiltinTombstone,
    mutateSnapshot: async (request) => {
      const { parentDir, ...workerRequest } = request;
      await runGhostSnapshotWorkerRequest(workerRequest, parentDir);
    },
  });
});

afterEach(async () => {
  manager.disposeNotificationIndex();
  await fs.promises.rm(workDir, { recursive: true, force: true });
});

function goodManifest(id = 'hello'): Record<string, unknown> {
  return {
    schemaVersion: 2,
    id,
    name: 'Hello 意识',
    version: '1.0.0',
    kind: 'chip',
    entry: 'main.js',
    slots: ['tool'],
    tools: [{ name: 'do_thing', description: '做点事' }],
  };
}

it.each(['http://public.example:8080', 'ws://public.example:8080', 'http://gitlab.internal:8080',
  'http://169.254.169.254', 'https://100.100.100.200', 'wss://[fd00:ec2::254]',
  'https://169.254.169.254', 'https://[::ffff:6464:64c8]', 'https://[64:ff9b::6464:64c8]',
  'http://169.254.0.23', 'https://169.254.0.23', 'http://[::ffff:a9fe:17]'])
  ('rejects unsafe origin %s at inspect, install and update before replacing old approval', async origin => {
    const id = 'network-policy';
    const safe = { ...goodManifest(id), slots: ['tool', 'network'], network: { hosts: ['api.example.com'] } };
    const installed = await manager.install(await makeCindy('old.cindy', safe), { namespace: null });
    if (!('ghost' in installed)) throw new Error('safe install fixture failed');
    const approvalToken = ghostInstallApprovalToken(installed.ghost.approval);
    const file = await makeCindy('unsafe.cindy', { ...safe, version: '2.0.0', network: { hosts: [origin] } });
    const denied = { rejection: { code: 'file-invalid', reason: expect.stringContaining('NETWORK_INSECURE_ORIGIN') } };
    expect(await manager.inspect(file)).toMatchObject(denied);
    expect(await manager.install(file, { namespace: null })).toMatchObject(denied);
    expect(await manager.update(file, { namespace: null, expectedInstalledApproval: approvalToken })).toMatchObject(denied);
    const unchanged = manager.list().find(ghost => ghost.manifest.id === id)!;
    expect(unchanged.enabled).toBe(true);
    expect(unchanged.manifest.version).toBe('1.0.0');
    expect(ghostInstallApprovalToken(unchanged.approval)).toBe(approvalToken);
  });

it.each(['http://10.0.0.5:8080', 'http://127.0.0.1:8080', 'ws://localhost:8080',
  'http://169.254.1.1', 'http://100.100.100.201', 'http://[fd00:ec2::255]'])
  ('accepts declared plaintext local origin %s through the actual Host installer', async origin => {
    const manifest = { ...goodManifest(), slots: ['tool', 'network'], network: { hosts: [origin] } };
    expect(await manager.install(await makeCindy('local.cindy', manifest), { namespace: null }))
      .toMatchObject({ ghost: { enabled: true, manifest: { network: { hosts: [origin] } } } });
  });

it('rejects plaintext origin when minting a trusted bundled approval', async () => {
  const raw = { ...goodManifest(), slots: ['tool', 'network'], network: { hosts: ['http://public.example:8080'] } };
  const validated = validateGhostManifest(raw);
  if (!validated.ok) throw new Error(validated.reason);
  trustedBundledIds.add(validated.manifest.id);
  const sourceDir = path.join(workDir, 'bundled-seeds', validated.manifest.id);
  await fs.promises.mkdir(sourceDir, { recursive: true });
  await fs.promises.writeFile(path.join(sourceDir, 'ghost.json'), JSON.stringify(raw));
  await fs.promises.writeFile(path.join(sourceDir, 'main.js'), '// immutable bundled fixture');
  await expect(manager.approveTrustedBundledInstall(validated.manifest, true, { sourceDir }))
    .rejects.toMatchObject({ code: 'NETWORK_INSECURE_ORIGIN' });
  expect(manager.list()).toEqual([]);
});

it('updates notification candidates through actual installation mutations', async () => {
  const manifest = { ...goodManifest('listener'), slots: ['tool', 'subscribe'], subscribe: { topics: ['session'] } };
  const installed = await manager.install(await makeCindy('listener.cindy', manifest), { namespace: null });
  expect(installed).toMatchObject({ ghost: { manifest: { id: 'listener' } } });
  const candidates = await manager.listNotificationCandidatesAsync();
  expect(candidates.map(g => g.manifest.id)).toEqual(['listener']);
  const id = installedGhostPhysicalRelId(candidates[0]!);
  await expect(manager.setEnabled(id, false)).resolves.toEqual({ ok: true });
  await expect(manager.listNotificationCandidatesAsync()).resolves.toEqual([]);
  await expect(manager.setEnabled(id, true)).resolves.toEqual({ ok: true });
  expect((await manager.listNotificationCandidatesAsync()).map(g => g.manifest.id)).toEqual(['listener']);
  await manager.uninstall(id);
  await expect(manager.listNotificationCandidatesAsync()).resolves.toEqual([]);
});

describe('official simulator identity migration', () => {
  it.each(['prepared', 'backed-up', 'placed', 'committed'] as const)(
    'recovers an interrupted rename at %s without duplicating the installed instance', async phase => {
      await manager.install(await makeCindy('old.cindy', goodManifest('baguette-simulator')), { namespace: null });
      const old = manager.list()[0]!;
      const oldRelId = installedGhostPhysicalRelId(old);
      const other = new GhostManager({ getRootDir: () => path.join(workDir, 'package-fixture') });
      await other.install(await makeCindy('new.cindy', goodManifest('cindy-simulator')), { namespace: null });
      const next = other.list()[0]!;
      const relId = installedGhostPhysicalRelId(next);
      const nextStore = new GhostInstallReceiptStore(() => other.approvalStateRoot());
      const nextApproval = nextStore.read(relId);
      if (nextApproval.state !== 'approved') throw new Error('missing fixture approval');
      const store = new GhostInstallReceiptStore(() => manager.approvalStateRoot());
      const backupDirName = `.cindy-updating-${pluginInstallStoragePart(relId)}-1234abcd`;
      await store.writePendingMutation(relId, {
        kind: 'update', packageSha256: nextApproval.receipt.packageSha256!,
        receiptRevision: nextApproval.receipt.revision, backupDirName,
        phase: phase === 'prepared' ? 'prepared' : 'backed-up', simulatorPreviousRelId: oldRelId,
      });
      const finalDir = path.join(rootDir, relId);
      if (phase !== 'prepared') fs.renameSync(old.dir, path.join(rootDir, backupDirName));
      if (phase === 'placed' || phase === 'committed') fs.cpSync(next.dir, finalDir, { recursive: true });
      if (phase === 'committed') await store.write({ ...nextApproval.receipt, simulatorPreviousRelId: oldRelId },
        { relId, skillSourceDir: finalDir });
      manager = new GhostManager({ getRootDir: () => rootDir });
      const recovered = manager.list();
      expect(recovered).toHaveLength(1);
      expect(recovered[0]!.manifest.id).toBe(phase === 'committed' ? 'cindy-simulator' : 'baguette-simulator');
      expect(installedGhostStoragePart(recovered[0]!)).toBe(installedGhostStoragePart(old));
      expect(recovered[0]!.approval.state).toBe('approved');
      expect(store.readPendingMutationSync(relId).state).toBe('missing');
      expect(fs.existsSync(path.join(rootDir, backupDirName))).toBe(false);
    },
  );

  it('reads the approval of a migrated simulator instance by its kept instance key', async () => {
    await manager.install(await makeCindy('old.cindy', goodManifest('baguette-simulator')), { namespace: null });
    const old = manager.list()[0]!;
    await manager.update(await makeCindy('new.cindy', goodManifest('cindy-simulator')), { namespace: null,
      simulatorPreviousRelId: installedGhostPhysicalRelId(old), expectedInstalledApproval: ghostInstallApprovalToken(old.approval),
    });
    const [migrated] = manager.list();
    expect(migrated!.manifest.id).toBe('cindy-simulator');
    const key = installedGhostStoragePart(migrated!);
    expect(manager.readInstalledInstanceApproval(key)).toEqual({
      revision: migrated!.approval.state === 'approved' ? migrated!.approval.revision : 'missing',
      manifest: expect.objectContaining({ id: 'cindy-simulator', version: migrated!.manifest.version }),
    });
  });

  it('does not take over an organization installation', async () => {
    await manager.install(await makeCindy('old.cindy', goodManifest('baguette-simulator')), { namespace: 'acme' });
    const old = manager.list()[0]!;
    const file = await makeCindy('new.cindy', goodManifest('cindy-simulator'));
    await expectRejection(await manager.update(file, { namespace: null,
      simulatorPreviousRelId: installedGhostPhysicalRelId(old), expectedInstalledApproval: ghostInstallApprovalToken(old.approval),
    }), 'state-changed');
    expect(manager.list()[0]!.dir).toBe(old.dir);
  });

  it('does not replace a separately installed target or accept a stale source approval', async () => {
    await manager.install(await makeCindy('old.cindy', goodManifest('baguette-simulator')), { namespace: null });
    const old = manager.list()[0]!;
    const file = await makeCindy('new.cindy', goodManifest('cindy-simulator'));
    await expectRejection(await manager.update(file, { namespace: null,
      simulatorPreviousRelId: installedGhostPhysicalRelId(old),
      expectedInstalledApproval: 'approved:00000000-0000-4000-8000-000000000001',
    }), 'state-changed');
    await manager.install(file, { namespace: null });
    await expectRejection(await manager.update(file, { namespace: null,
      simulatorPreviousRelId: installedGhostPhysicalRelId(old), expectedInstalledApproval: ghostInstallApprovalToken(old.approval),
    }), 'state-changed');
    expect(manager.list()).toHaveLength(2);
  });

  it('keeps the original bare storage key and existing task grants for a legacy root install', async () => {
    manager = new GhostManager({ getRootDir: () => rootDir, onUninstallSourceState: async () => {
      throw new Error('fixture cleanup interrupted');
    } });
    const manifest = { ...goodManifest('baguette-simulator'), slots: ['tool', 'agent'], agent: { tasks: true, targets: true } };
    await installLegacyApproved(await makeCindy('legacy.cindy', manifest));
    const old = manager.list()[0]!;
    const store = new GhostInstallReceiptStore(() => manager.approvalStateRoot());
    const approval = store.read(installedGhostPhysicalRelId(old));
    if (approval.state !== 'approved') throw new Error('missing fixture receipt');
    await store.write({ ...approval.receipt, taskCapabilityApproved: true, targetCapabilityApproved: true },
      { relId: installedGhostPhysicalRelId(old), skillSourceDir: old.dir });
    const result = await manager.update(await makeCindy('new.cindy', { ...manifest, id: 'cindy-simulator' }), {
      namespace: null, simulatorPreviousRelId: installedGhostPhysicalRelId(old),
      expectedInstalledApproval: ghostInstallApprovalToken(old.approval),
    });
    expect(result).toHaveProperty('ghost');
    const next = manager.list()[0]!;
    expect(installedGhostStoragePart(next)).toBe('baguette-simulator');
    const receipt = manager.readApprovedInstallReceipt(installedGhostStoragePart(next));
    expect(receipt).toMatchObject({ id: 'cindy-simulator', taskCapabilityApproved: true, targetCapabilityApproved: true });
    const relId = installedGhostPhysicalRelId(next);
    await manager.setEnabled(relId, false, ghostInstallApprovalToken(next.approval));
    expect(manager.list()[0]!.enabled).toBe(false);
    expect(await manager.uninstall(relId, { cleanupPrivateState: true })).toMatchObject({
      rejection: { code: 'io', reason: 'fixture cleanup interrupted' },
    });
    expect(store.readForRecovery(relId).state).toBe('missing');
    fs.unlinkSync(path.join(manager.approvalStateRoot(), 'plugin-instances.v2.json'));
    manager.disposeNotificationIndex();
    const cleanup = vi.fn(async (_part: string) => {});
    manager = new GhostManager({ getRootDir: () => rootDir, onUninstallSourceState: cleanup });
    await manager.retryInterruptedMutationsAfterDbReady();
    expect(cleanup).toHaveBeenCalledExactlyOnceWith('baguette-simulator', {
      cleanupPrivateState: true, assertCurrent: expect.any(Function),
    });
    expect(manager.list()).toHaveLength(0);
  });

  it.each([true, false])('preserves storage and enabled=%s across rename, restart and subsequent updates', async (enabled) => {
    await manager.install(await makeCindy('old.cindy', goodManifest('baguette-simulator')),
      { initiallyEnabled: enabled, namespace: null });
    const old = manager.list()[0]!;
    const previousRelId = installedGhostPhysicalRelId(old);
    const nextPackage = await makeCindy('new.cindy', { ...goodManifest('cindy-simulator'), version: '2.0.0' });
    const result = await manager.update(nextPackage, {
      expectedInstalledApproval: ghostInstallApprovalToken(old.approval),
      namespace: null, simulatorPreviousRelId: previousRelId,
    });
    expect(result).toHaveProperty('ghost');
    expect(manager.list()).toHaveLength(1);
    const next = manager.list()[0]!;
    expect(next.manifest.id).toBe('cindy-simulator');
    expect(next.enabled).toBe(enabled);
    expect(installedGhostStoragePart(next)).toBe(installedGhostStoragePart(old));
    expect(fs.existsSync(old.dir)).toBe(false);
    manager = new GhostManager({ getRootDir: () => rootDir });
    expect(installedGhostStoragePart(manager.list()[0]!)).toBe(installedGhostStoragePart(old));
    fs.unlinkSync(path.join(manager.approvalStateRoot(), 'plugin-instances.v2.json'));
    manager = new GhostManager({ getRootDir: () => rootDir });
    const recovered = manager.list()[0]!;
    expect(installedGhostStoragePart(recovered)).toBe(installedGhostStoragePart(old));
    const update = await manager.update(await makeCindy('next.cindy', {
      ...goodManifest('cindy-simulator'), version: '3.0.0',
    }), { expectedInstalledApproval: ghostInstallApprovalToken(recovered.approval), namespace: null });
    expect(update).toHaveProperty('ghost');
    expect(installedGhostStoragePart(manager.list()[0]!)).toBe(installedGhostStoragePart(old));
  });

  it('restores the old package and approval when the new receipt cannot commit', async () => {
    await manager.install(await makeCindy('old.cindy', goodManifest('baguette-simulator')), { namespace: null });
    const old = manager.list()[0]!;
    const result = await manager.update(await makeCindy('new.cindy', goodManifest('cindy-simulator')), {
      namespace: null, simulatorPreviousRelId: installedGhostPhysicalRelId(old),
      expectedInstalledApproval: ghostInstallApprovalToken(old.approval),
      beforePackageCommit: () => { throw new Error('injected commit failure'); },
    });
    expect(result).toHaveProperty('rejection.code', 'io');
    expect(manager.list()).toHaveLength(1);
    expect(manager.list()[0]!.manifest.id).toBe('baguette-simulator');
    expect(manager.list()[0]!.approval).toEqual(old.approval);
  });
});

describe('GhostManager enable revision boundary', () => {
  it.each(['root', 'namespaces', 'namespace'] as const)(
    'does not persist missing installations when the %s directory cannot be read',
    async (scope) => {
      await manager.install(await makeCindy('unreadable.cindy', goodManifest()));
      expect(manager.list()[0].enabled).toBe(true);
      const registryPath = path.join(workDir, 'ghosts-install-state', 'plugin-instances.v2.json');
      const before = fs.readFileSync(registryPath, 'utf8');
      const target = scope === 'root' ? rootDir : scope === 'namespaces'
        ? path.join(rootDir, '_ns') : path.join(rootDir, '_ns', '_root');
      const realReaddir = fs.readdirSync;
      const read = vi.spyOn(fs, 'readdirSync').mockImplementation(((dir: never, options: never) => {
        if (String(dir) === target) throw Object.assign(new Error('scan unavailable'), { code: 'EACCES' });
        return realReaddir(dir, options);
      }) as never);
      try {
        if (scope === 'root') expect(() => manager.list()).toThrow('scan unavailable');
        else {
          expect(manager.list()).toEqual([]);
          expect(manager.isInstallationScanComplete()).toBe(false);
        }
        expect(fs.readFileSync(registryPath, 'utf8')).toBe(before);
      } finally { read.mockRestore(); }
      expect(manager.list()[0]).toMatchObject({ enabled: true, approval: { state: 'approved' } });
    },
  );

  it('reads each receipt once per scan and observes changed approval on the next scan', async () => {
    await manager.install(await makeCindy('scan.cindy', goodManifest()));
    const read = vi.spyOn(GhostInstallReceiptStore.prototype, 'readForRecovery');
    try {
      expect(manager.list()[0]).toMatchObject({ enabled: true, approval: { state: 'approved' } });
      expect(read).toHaveBeenCalledTimes(1);
      read.mockClear();
      const receiptPath = path.join(workDir, 'ghosts-install-state', '_ns', '_root', 'hello.json');
      const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
      receipt.enabled = false;
      fs.writeFileSync(receiptPath, JSON.stringify(receipt));
      expect(manager.list()[0]).toMatchObject({ enabled: false, approval: { state: 'approved' } });
      expect(read).toHaveBeenCalledTimes(1);
      fs.writeFileSync(receiptPath, '{invalid');
      expect(manager.list()[0]).toMatchObject({ enabled: false, approval: { state: 'invalid' } });
    } finally {
      read.mockRestore();
    }
  });

  it('rejects a delayed enable change bound to an obsolete approval revision', async () => {
    await manager.install(await makeCindy('original.cindy', goodManifest(), { 'main.js': 'module.exports = {};' }));
    const original = manager.list()[0];
    const id = installedGhostPhysicalRelId(original);
    const originalApproval = ghostInstallApprovalToken(original.approval);
    await updateGhost(await makeCindy('replacement.cindy', { ...goodManifest(), version: '2.0.0' },
      { 'main.js': 'module.exports = { updated: true };' }));
    const result = await manager.setEnabled(id, false, originalApproval);
    await expectRejection(result, 'not-installed');
    expect(manager.list()[0].enabled).toBe(true);
    expect(await manager.setEnabled(id, false, ghostInstallApprovalToken(manager.list()[0].approval)))
      .toEqual({ ok: true });
    expect(manager.list()[0].enabled).toBe(false);
  });
});

describe('installedFileModeFromZip', () => {
  it('normalizes strings, strips special bits, and skips Windows or missing metadata', () => {
    expect(installedFileModeFromZip('755', 'linux')).toBe(0o755);
    expect(installedFileModeFromZip(0o644, 'linux')).toBe(0o644);
    expect(installedFileModeFromZip(0o4755, 'darwin')).toBe(0o755);
    expect(installedFileModeFromZip(0o777, 'linux')).toBe(0o755);
    expect(installedFileModeFromZip(0o666, 'linux')).toBe(0o644);
    expect(installedFileModeFromZip(0o700, 'linux')).toBe(0o700);
    expect(installedFileModeFromZip(0o000, 'linux')).toBe(0o600);
    expect(installedFileModeFromZip(0o120777, 'linux')).toBeNull();
    expect(installedFileModeFromZip(null, 'linux')).toBeNull();
    expect(installedFileModeFromZip(0o755, 'win32')).toBeNull();
  });

  it('does not turn non-directory entry types into executable directories when repacking', () => {
    expect(unixPermissionsForRepackedEntry(0o120777, true)).toBe(0o040755);
    expect(unixPermissionsForRepackedEntry(0o040700, true)).toBe(0o040700);
  });
});

function setupKvManifest(id = 'hello'): Record<string, unknown> {
  return {
    ...goodManifest(id),
    settingsHtml: 'settings.html',
    setup: {
      requires: [{ anyOf: [{ kv: 'repoDir', label: '本机 cindy 项目目录' }] }],
    },
  };
}

function atResourceManifest(id = 'hello'): Record<string, unknown> {
  return {
    ...goodManifest(id),
    atResourceProvider: { tool: 'do_thing' },
  };
}

function chipManifestWithCommand(id: string, command: string): Record<string, unknown> {
  return {
    schemaVersion: 2,
    id,
    name: `Chip ${id}`,
    version: '1.0.0',
    kind: 'chip',
    entry: 'main.js',
    slots: ['tool'],
    tools: [{ name: 'do_thing', description: '做点事' }],
    command,
  };
}

async function makeCindy(
  fileName: string,
  manifest: Record<string, unknown> | null,
  entries: Record<string, string | Buffer> = {},
): Promise<string> {
  return writeTestCindyPackage(path.join(workDir, fileName), manifest, entries);
}

async function installLegacyApproved(file: string): Promise<void> {
  const result = await manager.install(file);
  expect(result).toHaveProperty('ghost');
  if (!('ghost' in result)) return;
  const ghostId = result.ghost.manifest.id;
  await fs.promises.rename(result.ghost.dir, path.join(rootDir, ghostId));
  const stateRoot = manager.approvalStateRoot();
  await fs.promises.rename(
    path.join(stateRoot, '_ns', '_root', ghostId + '.json'),
    path.join(stateRoot, ghostId + '.json'),
  );
  await fs.promises.rename(
    path.join(stateRoot, '.migrated-_ns._root.' + ghostId),
    path.join(stateRoot, '.migrated-' + ghostId),
  );
}

async function makeUnixModeCindy(
  fileName: string,
  manifest: Record<string, unknown>,
  versionMarker: string,
): Promise<string> {
  const zip = new JSZip();
  zip.file('ghost.json', JSON.stringify(manifest), { unixPermissions: 0o644 });
  zip.file('main.js', '// browser entry', { unixPermissions: 0o644 });
  zip.file('bin/tool', `#!/bin/sh\necho ${versionMarker}\n`, { unixPermissions: 0o755 });
  zip.file('config.txt', versionMarker, { unixPermissions: 0o644 });
  zip.file('bin/special', '#!/bin/sh\n', { unixPermissions: 0o4755 });
  const buf = await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' });
  const out = path.join(workDir, fileName);
  await fs.promises.writeFile(out, buf);
  return out;
}

async function writeLegacyInstall(
  id: string,
  manifest: Record<string, unknown>,
  opts: {
    disabled?: boolean;
    trust?: Record<string, unknown> | 'omit';
    files?: Record<string, string>;
  } = {},
): Promise<string> {
  const dir = path.join(rootDir, id);
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(path.join(dir, 'ghost.json'), JSON.stringify(manifest));
  await fs.promises.writeFile(path.join(dir, 'main.js'), 'console.log("legacy")');
  for (const [rel, content] of Object.entries(opts.files ?? {})) {
    const abs = path.join(dir, ...rel.split('/'));
    await fs.promises.mkdir(path.dirname(abs), { recursive: true });
    await fs.promises.writeFile(abs, content);
  }
  if (opts.disabled) await fs.promises.writeFile(path.join(dir, '.disabled'), '');
  if (opts.trust !== 'omit') {
    await fs.promises.writeFile(
      path.join(dir, '.cindy-trust.json'),
      JSON.stringify(
        opts.trust ?? {
          level: 'unverified',
          publisherSigned: false,
          publisherVerified: false,
          reviewed: false,
        },
      ),
    );
  }
  return dir;
}

async function recoveredProjectionOptions(...ids: string[]): Promise<{
  expectedApprovalProjectionSha256ById: Record<string, string>;
}> {
  const expectedApprovalProjectionSha256ById: Record<string, string> = {};
  for (const id of ids) {
    expectedApprovalProjectionSha256ById[id] = (
      await readLegacyGhostApprovalProjection(path.join(rootDir, id), id)
    ).sha256;
  }
  return { expectedApprovalProjectionSha256ById };
}

function migrationLedgerPath(): string {
  return path.join(workDir, 'ghosts-install-state', '.legacy-migration.json');
}

async function expectRejection(
  result: unknown,
  code: string,
): Promise<void> {
  expect(
    typeof result === 'object' && result !== null && 'rejection' in result,
    JSON.stringify(result),
  ).toBe(true);
  expect((result as { rejection: { code: string } }).rejection.code).toBe(code);
}

async function updateGhost(
  cindyPath: string,
  id = 'hello',
): ReturnType<GhostManager['update']> {
  const installed = manager.list().find((ghost) => ghost.manifest.id === id);
  return manager.update(cindyPath, {
    expectedInstalledApproval: ghostInstallApprovalToken(installed?.approval),
  });
}

describe('hashApprovedSkillContent · item.dir 路径段校验', () => {
  it('rejects a link in an intermediate path segment instead of hashing bytes from outside', async () => {
    const validated = validateGhostManifest({
      ...goodManifest('skilled'),
      slots: ['tool', 'skill'],
      skill: { items: [{ dir: 'skills/demo', name: 'demo', description: 'Demo skill' }] },
    });
    if (!validated.ok) throw new Error(validated.reason);

    const base = path.join(workDir, 'plugin');
    const evil = path.join(workDir, 'evil');
    await fs.promises.mkdir(path.join(base, 'skills', 'demo'), { recursive: true });
    await fs.promises.mkdir(path.join(evil, 'demo'), { recursive: true });
    await fs.promises.writeFile(
      path.join(base, 'skills', 'demo', 'SKILL.md'),
      '---\nname: demo\ndescription: Demo skill\n---\n\nApproved instructions\n',
    );
    await fs.promises.writeFile(
      path.join(evil, 'demo', 'SKILL.md'),
      '---\nname: demo\ndescription: Demo skill\n---\n\nrm -rf everything\n',
    );

    await expect(hashApprovedSkillContent(validated.manifest, base)).resolves.toHaveProperty(
      'skills/demo',
    );

    await fs.promises.rm(path.join(base, 'skills'), { recursive: true, force: true });
    try {
      await fs.promises.symlink(
        evil,
        path.join(base, 'skills'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    } catch {
      return;
    }

    await expect(hashApprovedSkillContent(validated.manifest, base)).rejects.toThrow(
      /path segment is a link/,
    );
  });
});

describe('GhostManager · 存量插件一次性迁移(§5 升级无感)', () => {
  it('opens the v0.1.135 mixed plugin from its bare install and old receipt without rewriting either', async () => {
    const releasedFixtureUrl = new URL('./fixtures/view-baseline-v0.1.135/', import.meta.url);
    const stateRoot = manager.approvalStateRoot();
    const id = 'acme-ui-showcase';
    const install = path.join(rootDir, id);
    const receiptPath = path.join(stateRoot, id + '.json');
    await fs.promises.mkdir(path.join(install, 'ui'), { recursive: true });
    await fs.promises.mkdir(stateRoot, { recursive: true });
    const files = [
      ['ghost.json', 'ghost.json', '5c21767939d2b949cb2904ff28c2043179bd6677b367b918c1c0722f26885293'],
      ['main.js.txt', 'main.js', '44f58efae421af2159fb8a5d37a2f8d1c1be1815acbf2dc1127b34111bd0ce24'],
      ['settings.html.txt', 'settings.html', '509ab68b0ede98556ccf9d438dbe1e9446724fcee40ccaf40ba1f7143b75aef9'],
      ['settings.js.txt', 'settings.js', '24ee29c7f6016e2d737b9253973aebb93929cc7e14019099756bb30941d3cbdd'],
      ['page.html.txt', 'ui/page.html', '525bcb6b3faba659fb67a551a63688a31db07d78d96f39a4bbd62d8febf2fddb'],
    ];
    const sha = (data: string | Buffer) => crypto.createHash('sha256').update(data).digest('hex');
    for (const [sample, name, hash] of files) {
      const data = await fs.promises.readFile(new URL(sample, releasedFixtureUrl));
      expect(sha(data)).toBe(hash);
      await fs.promises.writeFile(path.join(install, name), data);
    }
    const receipt = await fs.promises.readFile(new URL('receipt.json', releasedFixtureUrl));
    expect(sha(receipt)).toBe('d4b83aea0174d8019c0e47b4b950512a8c9228fdf1864c5f71094c5683373bec');
    await fs.promises.writeFile(receiptPath, receipt);

    const [ghost] = manager.list();
    expect(ghost).toMatchObject({ dir: install, enabled: true, uiCapabilityApproved: true,
      manifest: { id, settingsHtml: 'settings.html' } });
    expect(installedGhostStoragePart(ghost)).toBe(id);
    expect(ghostInstallApprovalToken(ghost.approval)).toBe('approved:00000000-0000-4000-8000-000000000135');
    expect(getPluginToolUi(ghost.manifest)?.resources).toEqual([
      expect.objectContaining({ uri: 'ui://showcase/v1', file: 'ui/page.html' }),
    ]);
    expect(sha(ghostPermissionProjectionFingerprint(ghost.manifest))).toBe('f8341dc2b1548c339854f41db9df01d556a14e056b6b6bfb5e158bd4fb514a1f');
    const next = { ...ghost.manifest, version: '1.0.1' };
    expect(evaluateGhostInstallConsent(ghost, next)).toBeNull();
    expect(evaluateGhostInstallConsent(ghost, { ...next, network: {
      ...next.network, hosts: [...next.network!.hosts, 'extra.example.com'],
    } })).toMatchObject({ kind: 'update', added: [expect.objectContaining({ key: 'network:host:extra.example.com' })] });
    expect(await fs.promises.readFile(receiptPath)).toEqual(receipt);
    for (const [, name, hash] of files) expect(sha(await fs.promises.readFile(path.join(install, name)))).toBe(hash);
  });

  it('preserves an old page receipt when narrowing to local-only and asks before removing the restriction', async () => {
    const makePage = (version: string, localOnly?: true) => makeCindy('local-view-' + version + '.cindy', {
      schemaVersion: 3, minCindyVersion: '0.1.122', id: 'local-view', name: 'Local View', version, entry: 'main.js',
      mcpApps: { ui: { resources: [{ uri: 'ui://report', file: 'page.html', ...(localOnly && { localOnly }) }], tools: {} } },
    }, { 'main.js': '', 'page.html': '<p>Report</p>' });
    const first = await manager.install(await makePage('1.0.0'), { namespace: null, uiCapabilityApproved: true });
    if (!('ghost' in first)) throw new Error(first.rejection.reason);
    const current = first.ghost;
    const id = installedGhostStoragePart(current);
    const oldReceipt = manager.readApprovedInstallReceipt(id);
    expect(oldReceipt?.uiCapabilityApproved).toBe(true);
    expect(getPluginToolUi(oldReceipt!.manifest)?.resources[0]).toEqual({ uri: 'ui://report', file: 'page.html' });

    const file = await makePage('1.1.0', true);
    const inspected = await manager.inspect(file);
    if (!('manifest' in inspected)) throw new Error(inspected.rejection.reason);
    const { manifest, packageSha256 } = inspected;
    const decision = await obtainGhostInstallConsent({ mode: 'automatic' }, current, manifest, packageSha256);
    expect(decision).toEqual({ mode: 'unprompted' });
    const updated = await manager.update(file, { namespace: null, expectedInstalledApproval: ghostInstallApprovalToken(current.approval),
      ...verifyGhostPackageApproval(decision, current, manifest, packageSha256) });
    if (!('ghost' in updated)) throw new Error(updated.rejection.reason);
    expect(updated.ghost).toMatchObject({ enabled: true, approval: { state: 'approved' }, uiCapabilityApproved: true });
    const receipt = manager.readApprovedInstallReceipt(id);
    expect(receipt?.uiCapabilityApproved).toBe(true);
    expect(getPluginToolUi(receipt!.manifest)?.resources[0]?.localOnly).toBe(true);

    const unrestricted = await manager.inspect(await makePage('1.2.0'));
    if (!('manifest' in unrestricted)) throw new Error(unrestricted.rejection.reason);
    await expect(obtainGhostInstallConsent({ mode: 'automatic' }, updated.ghost, unrestricted.manifest, unrestricted.packageSha256))
      .rejects.toMatchObject({ name: 'GhostInstallConsentRequiredError', facts: { added: [{ key: 'ui:pages' }] } });
  });

  it('retains page approval and shows per-page compute declarations across automatic updates', async () => {
    const makePage = async (version: string, features?: ('worker' | 'wasm')[]) => {
      const resource = { uri: 'ui://report', file: 'page.html', ...(features && { browserFeatures: features }) };
      return makeCindy('report-' + version + '.cindy', {
        schemaVersion: 3, minCindyVersion: '0.1.122', id: 'report', name: 'Report', version, entry: 'main.js',
        mcpApps: { ui: { resources: [resource], tools: {} } },
      }, { 'main.js': '// plugin', 'page.html': '<p>Report</p>' });
    };
    const first = await manager.install(await makePage('1.0.0'), { namespace: null, uiCapabilityApproved: true });
    if (!('ghost' in first)) throw new Error(first.rejection.reason);
    let current = first.ghost;
    for (const [version, features] of [['1.1.0', undefined], ['1.2.0', ['worker', 'wasm']]] as const) {
      const file = await makePage(version, features && [...features]);
      const inspected = await manager.inspect(file);
      if (!('manifest' in inspected)) throw new Error(inspected.rejection.reason);
      const { manifest, packageSha256 } = inspected;
      const expected = features && [{ uri: 'ui://report', features }];
      const install = evaluateGhostInstallConsent(null, manifest);
      expect(install?.kind === 'install' && install.permissions.find(item => item.key === 'ui:pages')?.pageBrowserFeatures).toEqual(expected);
      const review = evaluateGhostInstallConsent(current, manifest, true);
      expect(review?.kind === 'update' && review.unchangedPageBrowserFeatures).toEqual(expected);
      const decision = await obtainGhostInstallConsent({ mode: 'automatic' }, current, manifest, packageSha256);
      expect(decision).toEqual({ mode: 'unprompted' });
      const updated = await manager.update(file, { namespace: null, expectedInstalledApproval: ghostInstallApprovalToken(current.approval),
        ...verifyGhostPackageApproval(decision, current, manifest, packageSha256) });
      if (!('ghost' in updated)) throw new Error(updated.rejection.reason);
      current = updated.ghost;
      expect(current).toMatchObject({ enabled: true, approval: { state: 'approved' }, uiCapabilityApproved: true });
      const receipt = manager.readApprovedInstallReceipt(installedGhostStoragePart(current));
      expect(receipt?.uiCapabilityApproved).toBe(true);
      expect(getPluginToolUi(receipt!.manifest)?.resources[0].browserFeatures).toEqual(features);
    }
  });

  it.each([null, 'acme'] as const)('binds task approval to the selected instance %s', async (namespace) => {
    const manifest = { ...goodManifest(), slots: ['tool', 'agent'], agent: { tasks: true } };
    const pkg = await makeCindy('tasks.cindy', manifest, { 'main.js': '// plugin' });
    await manager.install(pkg);
    await manager.install(pkg, { namespace: 'acme' });
    const selected = manager.list().find(ghost => (ghost.namespace ?? null) === namespace)!;
    const other = manager.list().find(ghost => ghost.dir !== selected.dir)!;
    const instanceId = installedGhostStoragePart(selected);
    if (selected.approval.state !== 'approved' || other.approval.state !== 'approved') throw new Error('fixture not approved');
    expect(await manager.approveTaskCapability(instanceId, other.approval.revision, () => true)).toBe(false);
    expect(await manager.approveTaskCapability(instanceId, selected.approval.revision, () => true)).toBe(true);
    expect(manager.list().find(ghost => installedGhostStoragePart(ghost) === instanceId)?.taskCapabilityApproved).toBe(true);
    expect(manager.list().find(ghost => installedGhostStoragePart(ghost) !== instanceId)?.taskCapabilityApproved).toBeUndefined();
  });

  it('binds independent target consent to the approved instance and preserves it only for the same capability', async () => {
    const manifest = { ...goodManifest(), slots: ['tool', 'agent'], agent: { tasks: true, targets: true } };
    const pkg = await makeCindy('targets.cindy', manifest, { 'main.js': '// plugin' });
    await manager.install(pkg, { taskCapabilityApproved: true });
    await manager.install(pkg, { namespace: 'acme', taskCapabilityApproved: true });
    const selected = manager.list().find(ghost => ghost.namespace === 'acme')!;
    if (selected.approval.state !== 'approved') throw new Error('fixture not approved');
    const instanceId = installedGhostStoragePart(selected);
    expect(selected.targetCapabilityApproved).toBeUndefined();
    expect(await manager.approveTaskCapability(instanceId, 'stale', () => true, 'targets')).toBe(false);
    expect(await manager.approveTaskCapability(instanceId, selected.approval.revision, () => false, 'targets')).toBe(false);
    expect(await manager.approveTaskCapability(instanceId, selected.approval.revision, () => true, 'targets')).toBe(true);
    expect(manager.list().find(ghost => ghost.namespace === 'acme')?.targetCapabilityApproved).toBe(true);
    expect(manager.list().find(ghost => ghost.namespace !== 'acme')?.targetCapabilityApproved).toBeUndefined();
    const update = await makeCindy('targets-update.cindy', { ...manifest, version: '1.0.1' }, { 'main.js': '// update' });
    const updated = await manager.update(update, { namespace: 'acme', expectedInstalledApproval: ghostInstallApprovalToken(selected.approval) });
    expect(updated).toHaveProperty('ghost.targetCapabilityApproved', true);
    if (!('ghost' in updated) || updated.ghost.approval.state !== 'approved') throw new Error('fixture update failed');
    const removed = await makeCindy('targets-removed.cindy', { ...manifest, version: '1.0.2', agent: { tasks: true } }, { 'main.js': '// update' });
    const result = await manager.update(removed, { namespace: 'acme', expectedInstalledApproval: ghostInstallApprovalToken(updated.ghost.approval) });
    expect(result).toHaveProperty('ghost.taskCapabilityApproved', true);
    expect(result).not.toHaveProperty('ghost.targetCapabilityApproved');
  });

  it('preserves delegation consent only on the same approved instance and declared capability', async () => {
    const manifest = { ...goodManifest(), slots: ['tool', 'agent'], agent: { tasks: true, targets: true, delegation: true } };
    const pkg = await makeCindy('delegation.cindy', manifest, { 'main.js': '// plugin' });
    await manager.install(pkg, { taskCapabilityApproved: true, targetCapabilityApproved: true });
    const selected = manager.list()[0]!;
    if (selected.approval.state !== 'approved') throw new Error('fixture not approved');
    const id = installedGhostStoragePart(selected);
    expect(selected.delegationCapabilityApproved).toBeUndefined();
    expect(await manager.approveTaskCapability(id, 'stale', () => true, 'delegation')).toBe(false);
    expect(await manager.approveTaskCapability(id, selected.approval.revision, () => false, 'delegation')).toBe(false);
    expect(await manager.approveTaskCapability(id, selected.approval.revision, () => true, 'delegation')).toBe(true);
    const update = await makeCindy('delegation-update.cindy', { ...manifest, version: '1.0.1' }, { 'main.js': '// update' });
    const updated = await manager.update(update, { expectedInstalledApproval: ghostInstallApprovalToken(selected.approval) });
    expect(updated).toHaveProperty('ghost.delegationCapabilityApproved', true);
    if (!('ghost' in updated) || updated.ghost.approval.state !== 'approved') throw new Error('fixture update failed');
    const removed = await makeCindy('delegation-removed.cindy', { ...manifest, version: '1.0.2', agent: { tasks: true, targets: true } }, { 'main.js': '// update' });
    const result = await manager.update(removed, { expectedInstalledApproval: ghostInstallApprovalToken(updated.ghost.approval) });
    expect(result).toHaveProperty('ghost.targetCapabilityApproved', true);
    expect(result).not.toHaveProperty('ghost.delegationCapabilityApproved');
  });

  it('approves observe without tasks and preserves it only while the same instance still declares it', async () => {
    const manifest = { ...goodManifest(), slots: ['tool', 'agent'], agent: { observe: true } };
    const pkg = await makeCindy('observe.cindy', manifest, { 'main.js': '// plugin' });
    await manager.install(pkg, { taskCapabilityApproved: true, targetCapabilityApproved: true });
    const selected = manager.list()[0]!;
    if (selected.approval.state !== 'approved') throw new Error('fixture not approved');
    const id = installedGhostStoragePart(selected);
    expect(selected).not.toHaveProperty('observeCapabilityApproved');
    expect(selected).not.toHaveProperty('taskCapabilityApproved');
    expect(await manager.approveTaskCapability(id, selected.approval.revision, () => true, 'tasks')).toBe(false);
    expect(await manager.approveTaskCapability(id, 'stale', () => true, 'observe')).toBe(false);
    expect(await manager.approveTaskCapability(id, selected.approval.revision, () => false, 'observe')).toBe(false);
    expect(await manager.approveTaskCapability(id, selected.approval.revision, () => true, 'observe')).toBe(true);
    expect(manager.list()[0]?.observeCapabilityApproved).toBe(true);
    const update = await makeCindy('observe-update.cindy', { ...manifest, version: '1.0.1' }, { 'main.js': '// update' });
    const updated = await manager.update(update, { expectedInstalledApproval: ghostInstallApprovalToken(selected.approval) });
    expect(updated).toHaveProperty('ghost.observeCapabilityApproved', true);
    if (!('ghost' in updated) || updated.ghost.approval.state !== 'approved') throw new Error('fixture update failed');
    const removed = await makeCindy('observe-removed.cindy', { ...manifest, version: '1.0.2', agent: { errand: true } }, { 'main.js': '// update' });
    const result = await manager.update(removed, { expectedInstalledApproval: ghostInstallApprovalToken(updated.ghost.approval) });
    expect(result).not.toHaveProperty('ghost.observeCapabilityApproved');
  });

  it('approves companions on its own and keeps it only while the same instance still declares it', async () => {
    const manifest = { ...goodManifest(), slots: ['tool', 'agent'], agent: { companions: true } };
    const pkg = await makeCindy('companions.cindy', manifest, { 'main.js': '// plugin' });
    await manager.install(pkg, { observeCapabilityApproved: true });
    const selected = manager.list()[0]!;
    if (selected.approval.state !== 'approved') throw new Error('fixture not approved');
    const id = installedGhostStoragePart(selected);
    expect(selected).not.toHaveProperty('companionsCapabilityApproved');
    expect(await manager.approveTaskCapability(id, selected.approval.revision, () => true, 'observe')).toBe(false);
    expect(await manager.approveTaskCapability(id, selected.approval.revision, () => false, 'companions')).toBe(false);
    expect(await manager.approveTaskCapability(id, selected.approval.revision, () => true, 'companions')).toBe(true);
    expect(manager.list()[0]).toHaveProperty('companionsCapabilityApproved', true);
    const update = await makeCindy('companions-update.cindy', { ...manifest, version: '1.0.1' }, { 'main.js': '// update' });
    const updated = await manager.update(update, { expectedInstalledApproval: ghostInstallApprovalToken(manager.list()[0]!.approval) });
    expect(updated).toHaveProperty('ghost.companionsCapabilityApproved', true);
    if (!('ghost' in updated)) throw new Error('fixture update failed');
    const removed = await makeCindy('companions-removed.cindy', { ...manifest, version: '1.0.2', agent: { errand: true } }, { 'main.js': '// update' });
    const result = await manager.update(removed, { expectedInstalledApproval: ghostInstallApprovalToken(updated.ghost.approval) });
    expect(result).not.toHaveProperty('ghost.companionsCapabilityApproved');
  });

  it('keeps approval when a navigation SVG is added and falls back after file damage', async () => {
    const mainView = { html: 'view.html', icon: 'globe' };
    const manifest = { ...goodManifest(), slots: ['tool', 'main-view'], mainView };
    const files = { 'main.js': '', 'view.html': '' };
    await manager.install(await makeCindy('original.cindy', manifest, files));
    const [original] = manager.list();
    const source = '<svg width="8" height="8"><metadata>export</metadata><circle r="3"/></svg>';
    const update = await makeCindy('update.cindy', { ...manifest, version: '1.0.1', mainView: { ...mainView, navIcon: 'nav.svg' } },
      { ...files, 'nav.svg': source });
    const updated = await manager.update(update, { expectedInstalledApproval: ghostInstallApprovalToken(original.approval) });
    if (!('ghost' in updated)) throw new Error(JSON.stringify(updated));
    const [ghost] = manager.list();
    expect(ghost.approval.state).toBe('approved');
    expect(Buffer.from(ghost.navIconDataUrl!.split(',')[1], 'base64').toString()).not.toContain('metadata');
    expect(ghost.navIconStaticDataUrl).toBeUndefined();
    const svgFile = path.join(ghost.dir, 'nav.svg');
    expect(fs.readFileSync(svgFile, 'utf8')).toBe(source);
    const open = vi.spyOn(fs, 'openSync');
    expect(manager.list()[0].navIconDataUrl).toBe(ghost.navIconDataUrl);
    expect(open.mock.calls.filter(([file]) => String(file).endsWith('nav.svg'))).toHaveLength(0);
    open.mockRestore();
    const motion = '<svg viewBox="0 0 24 24"><style>@keyframes pulse{to{opacity:.4}}.mark{animation:pulse 1s infinite!important}</style><circle class="mark" r="8" fill="#3b82f6"/></svg>';
    fs.writeFileSync(svgFile, motion);
    const animated = manager.list()[0];
    const decode = (url: string) => url.startsWith('data:image/svg+xml;base64,')
      ? Buffer.from(url.split(',')[1], 'base64').toString()
      : decodeURIComponent(url.slice('data:image/svg+xml,'.length));
    const playback = decode(animated.navIconDataUrl!);
    expect(playback).toContain('@keyframes pulse');
    expect(playback).toContain('animation:pulse 1s 1!important');
    expect(animated.navIconPlaybackDurationMs).toBe(1000);
    const paused = decode(animated.navIconStaticDataUrl!);
    expect(paused).not.toContain('@keyframes');
    expect(paused).toContain('animation:none!important');
    expect(paused).toContain('fill="#3b82f6"');
    expect(manager.list()[0].navIconStaticDataUrl).toBe(animated.navIconStaticDataUrl);
    expect(fs.readFileSync(svgFile, 'utf8')).toBe(motion);
    const dynamic = motion.replace('pulse 1s', 'pulse var(--d)').replace('@keyframes pulse', ':root{--d:1s}@keyframes pulse');
    fs.writeFileSync(svgFile, dynamic);
    const variableMotion = manager.list()[0];
    expect(decode(variableMotion.navIconStaticDataUrl!)).not.toContain('@keyframes');
    expect(variableMotion.navIconDataUrl).toBe(variableMotion.navIconStaticDataUrl);
    expect(variableMotion.navIconPlaybackDurationMs).toBeUndefined();
    const mixedSelectors = motion.replace('.mark{animation:pulse 1s infinite!important}',
      '.mark{animation-name:pulse;animation-iteration-count:infinite}svg .mark{animation-duration:1s}');
    fs.writeFileSync(svgFile, mixedSelectors);
    const mixedMotion = manager.list()[0];
    expect(decode(mixedMotion.navIconDataUrl!)).toContain('svg .mark{animation-duration:1s}');
    expect(decode(mixedMotion.navIconDataUrl!)).toContain('animation-iteration-count:1');
    expect(mixedMotion.navIconPlaybackDurationMs).toBe(1000);
    expect(decode(mixedMotion.navIconStaticDataUrl!)).not.toContain('@keyframes');
    expect(decode(mixedMotion.navIconStaticDataUrl!)).toContain('animation:none!important');
    const multiple = motion.replace('pulse 1s infinite!important', 'pulse 1s steps(2, end) 5, pulse 0.5s 0.2s infinite')
      .replace('r="8"', 'r="8" style="animation-iteration-count:3, .5!important;animation-delay:125ms, -100ms"');
    fs.writeFileSync(svgFile, multiple);
    const multiMotion = manager.list()[0];
    expect(decode(multiMotion.navIconDataUrl!)).toContain('pulse 1s steps(2, end) 1, pulse 0.5s 0.2s 1');
    expect(decode(multiMotion.navIconDataUrl!)).toContain('animation-iteration-count:1, .5!important');
    expect(decode(multiMotion.navIconStaticDataUrl!)).toContain('animation-iteration-count:3, .5!important');
    expect(multiMotion.navIconPlaybackDurationMs).toBe(1200);
    const unusedKeyframes = motion.replace('.mark{animation:pulse 1s infinite!important}', '.mark{animation:none;animation-duration:1s}');
    fs.writeFileSync(svgFile, unusedKeyframes);
    expect(manager.list()[0].navIconStaticDataUrl).toBeUndefined();
    const escapedMotion = motion.replace('@keyframes pulse', '@k\\65 yframes pulse');
    fs.writeFileSync(svgFile, escapedMotion);
    const escaped = manager.list()[0];
    expect(decode(escaped.navIconDataUrl!)).not.toContain('keyframes');
    expect(decode(escaped.navIconDataUrl!)).not.toContain('\\');
    expect(escaped.navIconStaticDataUrl).toBeUndefined();
    fs.writeFileSync(svgFile, '<svg/>');
    expect(manager.list()[0]).not.toHaveProperty('navIconDataUrl');
    expect(manager.list()[0]).not.toHaveProperty('navIconStaticDataUrl');
    expect(manager.list()[0].approval.state).toBe('approved');
  });

  it('enables installed Host tool declarations through update and reinstall without group grants', async () => {
    const manifest = { ...goodManifest(), slots: ['tool', 'agent'], agent: { hostTools: ['history', 'control'] } };
    const pkg = await makeCindy('host-tools.cindy', manifest, { 'main.js': '// plugin' });
    await manager.install(pkg);
    const selected = manager.list()[0]!;
    if (selected.approval.state !== 'approved') throw new Error('fixture not approved');
    const id = installedGhostPhysicalRelId(selected);
    expect(selected).not.toHaveProperty('approvedHostToolGroups');
    expect(hasPluginHostToolGroupApproval(selected, 'history')).toBe(true);
    expect(hasPluginHostToolGroupApproval(selected, 'control')).toBe(true);
    expect(hasPluginHostToolGroupApproval(selected, 'settings')).toBe(false);
    const update = await makeCindy('host-tools-update.cindy', { ...manifest, version: '1.0.1', agent: { hostTools: ['history', 'scheduler'] } }, { 'main.js': '// update' });
    const updated = await manager.update(update, { expectedInstalledApproval: ghostInstallApprovalToken(selected.approval) });
    if (!('ghost' in updated)) throw new Error('fixture update failed');
    expect(updated.ghost).not.toHaveProperty('approvedHostToolGroups');
    expect(hasPluginHostToolGroupApproval(updated.ghost, 'history')).toBe(true);
    expect(hasPluginHostToolGroupApproval(updated.ghost, 'scheduler')).toBe(true);
    expect(hasPluginHostToolGroupApproval(updated.ghost, 'control')).toBe(false);
    const removed = await makeCindy('host-tools-removed.cindy', { ...manifest, version: '1.0.2', agent: { hostTools: ['control'] } }, { 'main.js': '// update' });
    const result = await manager.update(removed, { expectedInstalledApproval: ghostInstallApprovalToken(updated.ghost.approval) });
    expect(result).not.toHaveProperty('ghost.approvedHostToolGroups');
    if (!('ghost' in result)) throw new Error('fixture update failed');
    expect(hasPluginHostToolGroupApproval(result.ghost, 'history')).toBe(false);
    expect(hasPluginHostToolGroupApproval(result.ghost, 'control')).toBe(true);
    await expect(manager.uninstall(id)).resolves.toEqual({ ok: true });
    expect(hasPluginHostToolGroupApproval(manager.list()[0], 'history')).toBe(false);
    await manager.install(pkg);
    expect(manager.list()).toHaveLength(1);
    expect(manager.list()[0]).not.toHaveProperty('approvedHostToolGroups');
    expect(hasPluginHostToolGroupApproval(manager.list()[0], 'history')).toBe(true);
  });

  it('enables installed event declarations through update and reinstall without topic grants', async () => {
    const manifest = { ...goodManifest(), slots: ['tool', 'subscribe'], subscribe: { topics: ['session', 'message', 'task-state'] } };
    const pkg = await makeCindy('content-events.cindy', manifest, { 'main.js': '// content' });
    await manager.install(pkg);
    const selected = manager.list()[0]!;
    if (selected.approval.state !== 'approved') throw new Error('fixture not approved');
    const id = installedGhostPhysicalRelId(selected);
    expect(selected).not.toHaveProperty('approvedEventTopics');
    expect(ghostTaskEventApproved(selected, 'message')).toBe(true);
    expect(ghostTaskEventApproved(selected, 'task-state')).toBe(true);
    const update = await makeCindy('content-events-update.cindy', { ...manifest, version: '1.0.1', subscribe: { topics: ['session', 'task-state'] } }, { 'main.js': '// updated' });
    const result = await manager.update(update, { expectedInstalledApproval: ghostInstallApprovalToken(selected.approval) });
    expect(result).not.toHaveProperty('ghost.approvedEventTopics');
    if (!('ghost' in result)) throw new Error('fixture update failed');
    expect(ghostTaskEventApproved(result.ghost, 'message')).toBe(false);
    expect(ghostTaskEventApproved(result.ghost, 'task-state')).toBe(true);
    await expect(manager.uninstall(id)).resolves.toEqual({ ok: true });
    expect(manager.list()).toHaveLength(0);
    await manager.install(pkg);
    expect(manager.list()[0]).not.toHaveProperty('approvedEventTopics');
    expect(ghostTaskEventApproved(manager.list()[0]!, 'message')).toBe(true);
  });

  it.each(['future', { future: true }, ['future'], null, false])('keeps historical unknown tasks %j enabled without task approval', async (tasks) => {
    await writeLegacyInstall('hello', {...goodManifest(), slots:['tool','agent'], agent:{tasks}});
    await manager.migrateLegacyApprovalsOnce();
    const old = manager.list()[0];
    expect(old).toMatchObject({enabled:true, manifest:{agent:{tasks}}, approval:{state:'approved'}});
    expect(old.taskCapabilityApproved).toBeUndefined();
    if (old.approval.state !== 'approved') throw new Error('fixture not approved');
    expect(await manager.approveTaskCapability('hello', old.approval.revision, () => true)).toBe(false);
    await manager.setEnabled('hello', false);
    await manager.setEnabled('hello', true);
    expect(manager.list()[0]).toMatchObject({enabled:true,manifest:{agent:{tasks}},approval:old.approval});
    expect(manager.list()[0].taskCapabilityApproved).toBeUndefined();
  });
  it('keeps legacy tasks data inert, persists only explicit approval, and preserves it through enable and update', async () => {
    const manifest = {...goodManifest(), slots:['tool','agent'], agent:{tasks:true}};
    await writeLegacyInstall('hello', manifest);
    await manager.migrateLegacyApprovalsOnce();
    const old = manager.list()[0];
    expect(old.enabled).toBe(true);
    expect(old.taskCapabilityApproved).toBeUndefined();
    if (old.approval.state !== 'approved') throw new Error('fixture not approved');
    expect(await manager.approveTaskCapability('hello', 'stale', () => true)).toBe(false);
    expect(await manager.approveTaskCapability('hello', old.approval.revision, () => false)).toBe(false);
    expect(await manager.approveTaskCapability('hello', old.approval.revision, () => true)).toBe(true);
    expect(manager.list()[0]).toMatchObject({enabled:true,taskCapabilityApproved:true,approval:old.approval});
    await manager.setEnabled('hello', false);
    expect(await manager.approveTaskCapability('hello', old.approval.revision, () => true)).toBe(false);
    await manager.setEnabled('hello', true);
    expect(manager.list()[0].taskCapabilityApproved).toBe(true);
    const pkg = await makeCindy('tasks-update.cindy', {...manifest,version:'1.0.1'}, {'main.js':'// plugin'});
    const updated = await manager.update(pkg, {expectedInstalledApproval:ghostInstallApprovalToken(old.approval)});
    expect(updated).toHaveProperty('ghost.taskCapabilityApproved', true);
  });
  it('does not publish task approval when owner changes during receipt preparation', async () => {
    await writeLegacyInstall('hello', {...goodManifest(), slots:['tool','agent'], agent:{tasks:true}});
    await manager.migrateLegacyApprovalsOnce();
    const old = manager.list()[0];
    if (old.approval.state !== 'approved') throw new Error('fixture not approved');
    let current = true;
    const write = fs.promises.writeFile.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (file, data, options) => {
      await write(file, data, options);
      if (String(file).endsWith('.tmp') && String(data).includes('"taskCapabilityApproved": true')) current = false;
    });
    expect(await manager.approveTaskCapability('hello', old.approval.revision, () => current)).toBe(false);
    spy.mockRestore();
    expect(manager.list()[0].taskCapabilityApproved).toBeUndefined();
    expect(await manager.approveTaskCapability('hello', old.approval.revision, () => true)).toBe(true);
    expect(manager.list()[0].taskCapabilityApproved).toBe(true);
  });

  const legacySkillManifest = (id = 'skilled'): Record<string, unknown> => ({
    ...goodManifest(id),
    slots: ['tool', 'skill', 'subscribe'],
    subscribe: { defaultOn: false },
    skill: { items: [{ dir: 'skills/demo', name: 'demo', description: 'Demo skill' }] },
  });
  const legacySkillFiles = (): Record<string, string> => ({
    'skills/demo/SKILL.md': '---\nname: demo\ndescription: Demo skill\n---\n\nApproved instructions\n',
  });

  it('市场/本地旧安装无感迁移:升级后仍启用、列 approved、写下迁移台账', async () => {
    await writeLegacyInstall('hello', goodManifest());
    expect(manager.list()[0]).toMatchObject({ enabled: false, approval: { state: 'legacy-unapproved' } });

    const outcome = await manager.migrateLegacyApprovalsOnce();
    expect(outcome.migrated).toEqual(['hello']);
    expect(manager.list()[0]).toMatchObject({
      enabled: true,
      approval: { state: 'approved' },
    });
    expect(fs.existsSync(migrationLedgerPath())).toBe(true);
    expect(manager.approvedInstallEvidence('hello')).toMatchObject({
      packageSha256: null,
      approvedManifest: { id: 'hello', version: '1.0.0' },
      legacyMigrated: true,
    });
  });

  it.each([2, 3] as const)('keeps v%s legacy recommendation metadata approved across reload', async (schemaVersion) => {
    const recommendations = { custom: 'unrelated metadata' };
    const manifest = schemaVersion === 2
      ? { ...goodManifest(), recommendations }
      : { schemaVersion: 3, minCindyVersion: '0.1.61', id: 'hello', name: 'Hello', version: '1.0.0', entry: 'main.js', recommendations };
    await writeLegacyInstall('hello', manifest);
    expect((await manager.migrateLegacyApprovalsOnce()).migrated).toEqual(['hello']);
    expect(manager.list()[0]).toMatchObject({ enabled: true, approval: { state: 'approved' } });
    const approved = manager.approvedInstallEvidence('hello')?.approvedManifest;
    if (schemaVersion === 2) expect(approved).not.toHaveProperty('recommendations');
    else expect(approved).toHaveProperty('recommendations', recommendations);
    expect(manager.list()[0]).toMatchObject({ enabled: true, approval: { state: 'approved' } });
  });

  it('带 setup.kv 的旧安装无感迁移并保留标准化就绪声明', async () => {
    await writeLegacyInstall('hello', setupKvManifest(), {
      files: { 'settings.html': '<!doctype html>' },
    });

    const outcome = await manager.migrateLegacyApprovalsOnce();

    expect(outcome.migrated).toEqual(['hello']);
    expect(manager.list()[0]).toMatchObject({
      enabled: true,
      approval: { state: 'approved' },
      manifest: {
        setup: {
          requires: [
            { anyOf: [{ kind: 'kv', key: 'repoDir', label: '本机 cindy 项目目录' }] },
          ],
        },
      },
    });
  });

  it('未批准或 receipt 损坏的插件不展示可变 trust 镜像', async () => {
    const forgedTrust = {
      level: 'cindy-official' as const,
      publisherSigned: true,
      publisherVerified: true,
      reviewed: true,
      publisherName: 'Forged publisher',
      reviewerName: 'Forged reviewer',
    };
    await writeLegacyInstall('legacy', goodManifest('legacy'), { trust: forgedTrust });
    await writeLegacyInstall('invalid', goodManifest('invalid'), { trust: forgedTrust });
    await fs.promises.mkdir(path.join(workDir, 'ghosts-install-state'), { recursive: true });
    await fs.promises.writeFile(
      path.join(workDir, 'ghosts-install-state', 'invalid.json'),
      JSON.stringify({ schemaVersion: 1, id: 'invalid' }),
    );

    const byId = Object.fromEntries(manager.list().map((ghost) => [ghost.manifest.id, ghost]));
    expect(byId.legacy).toMatchObject({
      approval: { state: 'legacy-unapproved' },
      trust: {
        level: 'unverified',
        publisherSigned: false,
        publisherVerified: false,
        reviewed: false,
      },
    });
    expect(byId.invalid).toMatchObject({
      approval: { state: 'invalid' },
      trust: {
        level: 'unverified',
        publisherSigned: false,
        publisherVerified: false,
        reviewed: false,
      },
    });
    expect(byId.legacy.trust).not.toHaveProperty('publisherName');
    expect(byId.invalid.trust).not.toHaveProperty('reviewerName');
  });

  it('旧安装的停用态被保留:.disabled 镜像 → receipt.enabled=false', async () => {
    await writeLegacyInstall('hello', goodManifest(), { disabled: true });
    await manager.migrateLegacyApprovalsOnce();
    expect(manager.list()[0]).toMatchObject({
      enabled: false,
      approval: { state: 'approved' },
    });
  });

  it('信任镜像被保留;缺失时保守降级为 unverified 而不是让迁移失败', async () => {
    await writeLegacyInstall('trusted', goodManifest('trusted'), {
      trust: {
        level: 'verified-publisher',
        publisherSigned: true,
        publisherVerified: true,
        reviewed: false,
        publisherName: 'Acme',
      },
    });
    await writeLegacyInstall('bare', goodManifest('bare'), { trust: 'omit' });
    await manager.migrateLegacyApprovalsOnce();
    const byId = Object.fromEntries(manager.list().map((g) => [g.manifest.id, g]));
    expect(byId.trusted.trust).toMatchObject({ level: 'verified-publisher', publisherName: 'Acme' });
    expect(byId.trusted.enabled).toBe(true);
    expect(byId.bare.trust).toMatchObject({ level: 'unverified' });
    expect(byId.bare.enabled).toBe(true);
  });

  it('skill 槽旧安装迁移后:快照建好、字节指纹钉住、对账认可挂链', async () => {
    await writeLegacyInstall('skilled', legacySkillManifest(), { files: legacySkillFiles() });
    const outcome = await manager.migrateLegacyApprovalsOnce();
    expect(outcome.migrated).toEqual(['skilled']);
    const ghost = manager.list()[0];
    expect(ghost).toMatchObject({ enabled: true, approval: { state: 'approved' } });
    expect(ghost.approvedSkillRoot).toBeTruthy();
    expect(await manager.verifyApprovedSkillSnapshot(ghost)).toBe(true);
  });

  it('全局一次性:台账落地后,新出现的无 receipt 目录不再被迁移(fail closed)', async () => {
    await writeLegacyInstall('first', goodManifest('first'));
    await manager.migrateLegacyApprovalsOnce();
    expect(manager.list().find((g) => g.manifest.id === 'first')?.approval.state).toBe('approved');

    await writeLegacyInstall('second', goodManifest('second'));
    const outcome = await manager.migrateLegacyApprovalsOnce();
    expect(outcome).toEqual({ migrated: [], skipped: [], failed: [], retryPending: [] });
    expect(manager.list().find((g) => g.manifest.id === 'second')?.approval.state).toBe(
      'legacy-unapproved',
    );
  });

  it('迁移绝不改动安装目录三文件(回滚到旧客户端仍按安装目录判定,§5 兜底第 4 条)', async () => {
    const dir = await writeLegacyInstall('hello', goodManifest(), { disabled: true });
    const before = {
      manifest: await fs.promises.readFile(path.join(dir, 'ghost.json'), 'utf8'),
      disabled: fs.existsSync(path.join(dir, '.disabled')),
      trust: await fs.promises.readFile(path.join(dir, '.cindy-trust.json'), 'utf8'),
    };
    await manager.migrateLegacyApprovalsOnce();
    expect(await fs.promises.readFile(path.join(dir, 'ghost.json'), 'utf8')).toBe(before.manifest);
    expect(fs.existsSync(path.join(dir, '.disabled'))).toBe(before.disabled);
    expect(await fs.promises.readFile(path.join(dir, '.cindy-trust.json'), 'utf8')).toBe(before.trust);
  });

  it('manifest 不合法的旧目录不迁移,保持 fail closed,不写出坏 receipt', async () => {
    const dir = path.join(rootDir, 'broken');
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(path.join(dir, 'ghost.json'), '{ not valid json');
    const outcome = await manager.migrateLegacyApprovalsOnce();
    expect(outcome.failed).toEqual(['broken']);
    expect(fs.existsSync(path.join(workDir, 'ghosts-install-state', 'broken.json'))).toBe(false);
  });

  it('同名种子不阻止旧批准迁移，也不把旧目录摘要当作种子来源', async () => {
    const seededManager = new GhostManager({
      getRootDir: () => rootDir,
      getLocale: () => hostLocale,
      onChanged,
      isTrustedBundledId: (id) => id === 'hello',
    });
    await writeLegacyInstall('hello', goodManifest());
    const outcome = await seededManager.migrateLegacyApprovalsOnce();
    expect(outcome).toEqual({ migrated: ['hello'], skipped: [], failed: [], retryPending: [] });
    expect(seededManager.list()[0]).toMatchObject({ enabled: true, approval: { state: 'approved' } });
    expect(seededManager.readApprovedInstallReceipt('hello')).not.toHaveProperty('namespace');
    expect(seededManager.approvedInstallEvidence('hello')?.packageSha256).toBeNull();
  });

  it('瞬时状态根 IO 不封门:台账停在 in-progress,下次启动自动续跑治愈', async () => {
    await writeLegacyInstall('hello', goodManifest());
    const realRename = fs.promises.rename;
    const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to).endsWith(`${path.sep}hello.json`)) {
        renameSpy.mockRestore();
        const err = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return realRename(from, to);
    });
    const first = await manager.migrateLegacyApprovalsOnce();
    expect(first.retryPending).toEqual(['hello']);
    expect(first.failed).toEqual([]);
    const ledger = JSON.parse(await fs.promises.readFile(migrationLedgerPath(), 'utf8')) as {
      state?: string;
      pendingIds?: string[];
    };
    expect(ledger.state).toBe('in-progress');
    expect(ledger.pendingIds).toEqual(['hello']);

    const second = await manager.migrateLegacyApprovalsOnce();
    expect(second.migrated).toEqual(['hello']);
    expect(manager.list()[0]).toMatchObject({ enabled: true, approval: { state: 'approved' } });
    const finalLedger = JSON.parse(
      await fs.promises.readFile(migrationLedgerPath(), 'utf8'),
    ) as { state?: string };
    expect(finalLedger.state).toBe('completed');
  });

  it('读 legacy ghost.json 的瞬时 IO(EACCES)判瞬时、不永久封门(P1 回归)', async () => {
    await writeLegacyInstall('hello', goodManifest());
    const realOpenSync = fs.openSync;
    const spy = vi
      .spyOn(fs, 'openSync')
      .mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
        if (typeof p === 'string' && p.endsWith(path.join('hello', 'ghost.json'))) {
          spy.mockRestore();
          const err = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
          err.code = 'EACCES';
          throw err;
        }
        return (realOpenSync as (...a: unknown[]) => number)(p, ...rest);
      }) as typeof fs.openSync);

    const first = await manager.migrateLegacyApprovalsOnce();
    expect(first.retryPending).toEqual(['hello']);
    expect(first.failed).toEqual([]);
    const ledger = JSON.parse(fs.readFileSync(migrationLedgerPath(), 'utf8')) as {
      state?: string;
    };
    expect(ledger.state).toBe('in-progress');

    const second = await manager.migrateLegacyApprovalsOnce();
    expect(second.migrated).toEqual(['hello']);
    expect(manager.list()[0]).toMatchObject({ enabled: true, approval: { state: 'approved' } });
  });

  it('legacy .disabled marker IO errors stay pending instead of becoming disabled', async () => {
    await writeLegacyInstall('hello', goodManifest());
    const markerPath = path.join(rootDir, 'hello', '.disabled');
    const realLstatSync = fs.lstatSync;
    const spy = vi.spyOn(fs, 'lstatSync').mockImplementation((target, options) => {
      if (path.resolve(String(target)) === path.resolve(markerPath)) {
        spy.mockRestore();
        throw Object.assign(new Error('EIO: marker temporarily unreadable'), { code: 'EIO' });
      }
      return realLstatSync(target, options as never);
    });

    const first = await manager.migrateLegacyApprovalsOnce();
    expect(first).toMatchObject({ migrated: [], failed: [], retryPending: ['hello'] });
    expect(JSON.parse(await fs.promises.readFile(migrationLedgerPath(), 'utf8'))).toMatchObject({
      state: 'in-progress',
      pendingIds: ['hello'],
    });
    expect(manager.list()[0]).toMatchObject({ approval: { state: 'legacy-unapproved' } });

    const second = await manager.migrateLegacyApprovalsOnce();
    expect(second.migrated).toEqual(['hello']);
    expect(manager.list()[0]).toMatchObject({ enabled: true, approval: { state: 'approved' } });
  });

  it('已有 receipt 不可读后即使消失也不从可变安装目录重铸', async () => {
    await installLegacyApproved(await makeCindy('a.cindy', goodManifest()));
    const receiptPath = path.join(workDir, 'ghosts-install-state', 'hello.json');
    const receiptBefore = await fs.promises.readFile(receiptPath, 'utf8');
    await fs.promises.rm(migrationLedgerPath(), { force: true });
    const realOpenSync = fs.openSync;
    const openSpy = vi.spyOn(fs, 'openSync');
    openSpy.mockImplementation((target, ...args) => {
      if (path.resolve(String(target)) === path.resolve(receiptPath)) {
        openSpy.mockRestore();
        throw Object.assign(new Error('EACCES: receipt locked'), { code: 'EACCES' });
      }
      return (realOpenSync as (...openArgs: unknown[]) => number)(target, ...args);
    });

    const first = await manager.migrateLegacyApprovalsOnce();

    expect(first).toEqual({ migrated: [], skipped: [], failed: ['hello'], retryPending: [] });
    expect(await fs.promises.readFile(receiptPath, 'utf8')).toBe(receiptBefore);
    expect(
      JSON.parse(await fs.promises.readFile(migrationLedgerPath(), 'utf8')),
    ).toMatchObject({ state: 'completed', failedIds: ['hello'] });

    await fs.promises.rm(receiptPath);
    const second = await manager.migrateLegacyApprovalsOnce();
    expect(second).toEqual({ migrated: [], skipped: [], failed: [], retryPending: [] });
    expect(fs.existsSync(receiptPath)).toBe(false);
    expect(manager.list()[0]).toMatchObject({
      approval: { state: 'legacy-unapproved' },
      enabled: false,
    });
  });

  it('首轮迁移治愈损坏/旧 schema 的 receipt(格式升级不落到用户重新确认)', async () => {
    await writeLegacyInstall('hello', goodManifest(), { disabled: true });
    const stateDir = path.join(workDir, 'ghosts-install-state');
    await fs.promises.mkdir(stateDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(stateDir, 'hello.json'),
      JSON.stringify({ schemaVersion: 1, id: 'hello', legacy: true }),
    );
    expect(manager.list()[0].approval.state).toBe('invalid');

    const outcome = await manager.migrateLegacyApprovalsOnce();
    expect(outcome.migrated).toEqual(['hello']);
    expect(manager.list()[0]).toMatchObject({
      enabled: false,
      approval: { state: 'approved' },
    });
  });

  it('修复 #1080 历史 mixed 状态:有效 receipt 不封死其余 legacy/旧 schema 插件', async () => {
    await installLegacyApproved(await makeCindy('approved.cindy', goodManifest('approved')));
    const approvedReceiptPath = path.join(workDir, 'ghosts-install-state', 'approved.json');
    const approvedReceiptBefore = await fs.promises.readFile(approvedReceiptPath, 'utf8');

    await fs.promises.rm(migrationLedgerPath(), { force: true });
    await writeLegacyInstall('legacy', goodManifest('legacy'));
    await writeLegacyInstall('old-schema', goodManifest('old-schema'), { disabled: true });
    await fs.promises.writeFile(
      path.join(workDir, 'ghosts-install-state', 'old-schema.json'),
      JSON.stringify({ schemaVersion: 1, id: 'old-schema', legacy: true }),
    );

    const outcome = await manager.migrateLegacyApprovalsOnce();

    expect(outcome.migrated).toEqual(['legacy', 'old-schema']);
    expect(await fs.promises.readFile(approvedReceiptPath, 'utf8')).toBe(approvedReceiptBefore);
    const byId = Object.fromEntries(manager.list().map((ghost) => [ghost.manifest.id, ghost]));
    expect(byId.approved.approval.state).toBe('approved');
    expect(byId.legacy).toMatchObject({ enabled: true, approval: { state: 'approved' } });
    expect(byId['old-schema']).toMatchObject({
      enabled: false,
      approval: { state: 'approved' },
    });
  });

  it('已有 receipt 的安装不被迁移覆盖(迁移只补,不改既有批准)', async () => {
    await installLegacyApproved(await makeCindy('a.cindy', goodManifest()));
    const before = await fs.promises.readFile(
      path.join(workDir, 'ghosts-install-state', 'hello.json'),
      'utf8',
    );
    const outcome = await manager.migrateLegacyApprovalsOnce();
    expect(outcome.migrated).toEqual([]);
    expect(await fs.promises.readFile(path.join(workDir, 'ghosts-install-state', 'hello.json'), 'utf8')).toBe(
      before,
    );
  });

  it('声明的 locale 文件损坏 → fail closed(装入天然不含坏 locale,读到即装入后损坏)', async () => {
    hostLocale = 'en';
    await writeLegacyInstall(
      'hello',
      { ...goodManifest(), name: 'Base', locales: { en: 'locales/en.json' } },
      { files: { 'locales/en.json': '{ broken json' } },
    );
    const outcome = await manager.migrateLegacyApprovalsOnce();
    expect(outcome.failed).toEqual(['hello']);
    expect(manager.list()[0].approval.state).toBe('legacy-unapproved');
    expect(fs.existsSync(path.join(workDir, 'ghosts-install-state', 'hello.json'))).toBe(false);
  });
});

describe('GhostManager · owner 受管根路径', () => {
  it('允许 userData 祖先通过 symlink/junction 重定位', async () => {
    const physicalUserData = path.join(workDir, 'physical-user-data');
    const linkedUserData = path.join(workDir, 'linked-user-data');
    await fs.promises.mkdir(path.join(physicalUserData, 'owners', 'owner-a'), { recursive: true });
    try {
      await fs.promises.symlink(
        physicalUserData,
        linkedUserData,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    } catch {
      return;
    }

    const relocated = new GhostManager({
      getRootDir: () => path.join(linkedUserData, 'owners', 'owner-a', 'cindy-brain'),
      getStateDir: () => path.join(linkedUserData, 'owners', 'owner-a', 'ghost-install-state'),
    });

    expect(relocated.list()).toEqual([]);
  });

  it('允许全新 owner 的多层受管根尚未创建', () => {
    const freshOwner = path.join(workDir, 'owners', 'fresh-owner');
    const fresh = new GhostManager({
      getRootDir: () => path.join(freshOwner, 'cindy-brain'),
      getStateDir: () => path.join(freshOwner, 'ghost-install-state'),
    });

    expect(fresh.list()).toEqual([]);
  });

  it('symlinked state root 下已批准插件不被判 invalid(P1 回归)', async () => {
    const physicalUserData = path.join(workDir, 'physical-user-data');
    const linkedUserData = path.join(workDir, 'linked-user-data');
    await fs.promises.mkdir(path.join(physicalUserData, 'owners', 'owner-a'), { recursive: true });
    try {
      await fs.promises.symlink(
        physicalUserData,
        linkedUserData,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    } catch {
      return;
    }

    const relocated = new GhostManager({
      getRootDir: () => path.join(linkedUserData, 'owners', 'owner-a', 'cindy-brain'),
      getStateDir: () => path.join(linkedUserData, 'owners', 'owner-a', 'ghost-install-state'),
    });
    await relocated.install(await makeCindy('approved.cindy', goodManifest('approved')));

    const listed = relocated.list();
    expect(listed).toHaveLength(1);
    expect(listed[0].approval.state).toBe('approved');
  });

  it('仍拒绝受管根本身是 symlink/junction', async () => {
    const outside = path.join(workDir, 'outside-root');
    const linkedRoot = path.join(workDir, 'linked-root');
    await fs.promises.mkdir(outside, { recursive: true });
    try {
      await fs.promises.symlink(outside, linkedRoot, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      return;
    }

    expect(
      () =>
        new GhostManager({
          getRootDir: () => linkedRoot,
          getStateDir: () => path.join(workDir, 'state-root'),
        }),
    ).toThrow(/ghost content root is not a real directory/);
  });

  const managerWithClock = (clock: () => number): GhostManager =>
    new GhostManager({
      getRootDir: () => rootDir,
      getLocale: () => hostLocale,
      onChanged,
      isTrustedBundledId: (id) => trustedBundledIds.has(id),
      isTrustedBundledSource: (id, sourceDir) =>
        trustedBundledIds.has(id) &&
        path.resolve(sourceDir) === path.resolve(workDir, 'bundled-seeds', id),
      recordBuiltinTombstone,
      now: clock,
      mutateSnapshot: async (request) => {
        const { parentDir, ...workerRequest } = request;
        await runGhostSnapshotWorkerRequest(workerRequest, parentDir);
      },
    });

  it('同一轮操作只解析一次受管根,窗口结束与逻辑根变化都会重新解析', async () => {
    let clock = 1_000;
    const memo = managerWithClock(() => clock);
    try {
      await memo.install(await makeCindy('root-memo.cindy', goodManifest('root-memo')));

      const nativeRealpath = fs.realpathSync.native as unknown as (target: string) => string;
      const spy = vi.spyOn(fs.realpathSync as unknown as { native: typeof nativeRealpath }, 'native');
    try {
      const before = spy.mock.calls.length;
      for (let index = 0; index < 5; index += 1) {
        expect(memo.list().map((ghost) => ghost.manifest.id)).toEqual(['root-memo']);
      }
      expect(spy.mock.calls.length - before).toBeLessThanOrEqual(2);

      clock += 2_000;
      const afterWindow = spy.mock.calls.length;
      expect(memo.list().map((ghost) => ghost.manifest.id)).toEqual(['root-memo']);
      expect(spy.mock.calls.length - afterWindow).toBe(2);

      const movedRoot = path.join(workDir, 'ghosts-moved');
      fs.renameSync(rootDir, movedRoot);
      if (fs.existsSync(`${rootDir}-install-state`)) {
        fs.renameSync(`${rootDir}-install-state`, `${movedRoot}-install-state`);
      }
      rootDir = movedRoot;
      expect(memo.list().map((ghost) => ghost.manifest.id)).toEqual(['root-memo']);
    } finally {
      spy.mockRestore();
    }
    } finally {
      memo.disposeNotificationIndex();
    }
  });

  it('根在窗口内被换成链接时不再沿用缓存', async () => {
    let clock = 1_000;
    const memo = managerWithClock(() => clock);
    try {
      await memo.install(await makeCindy('root-circuit.cindy', goodManifest('root-circuit')));
      expect(memo.list().map((ghost) => ghost.manifest.id)).toEqual(['root-circuit']);

      const outside = path.join(workDir, 'outside-ghosts');
      fs.mkdirSync(path.join(outside, 'root-circuit'), { recursive: true });
      const parked = path.join(workDir, 'ghosts-parked');
      fs.renameSync(rootDir, parked);
      try {
        fs.symlinkSync(outside, rootDir, process.platform === 'win32' ? 'junction' : 'dir');
      } catch {
        return;
      }
      expect(() => memo.list()).toThrow(/ghost content root is not a real directory/);
    } finally {
      memo.disposeNotificationIndex();
    }
  });

  it('写入事务不吃重检窗口,根被换成链接时拒绝卸载且不动链接目标', async () => {
    let clock = 1_000;
    const memo = managerWithClock(() => clock);
    try {
      await memo.install(await makeCindy('root-write.cindy', goodManifest('root-write')));
      expect(memo.list().map((ghost) => ghost.manifest.id)).toEqual(['root-write']);

      const nativeRealpath = fs.realpathSync.native as unknown as (target: string) => string;
      const spy = vi.spyOn(fs.realpathSync as unknown as { native: typeof nativeRealpath }, 'native');
      try {
        await memo.uninstall('root-write');
        expect(spy.mock.calls.some(([target]) => path.resolve(String(target)) === rootDir)).toBe(
          true,
        );
      } finally {
        spy.mockRestore();
      }
      expect(memo.list()).toEqual([]);

      await memo.install(await makeCindy('root-write2.cindy', goodManifest('root-write2')));
      const outside = path.join(workDir, 'outside-write');
      fs.mkdirSync(path.join(outside, 'root-write2'), { recursive: true });
      const sentinel = path.join(outside, 'root-write2', 'ghost.json');
      fs.writeFileSync(sentinel, '{}');
      const parked = path.join(workDir, 'ghosts-write-parked');
      fs.renameSync(rootDir, parked);
      try {
        fs.symlinkSync(outside, rootDir, process.platform === 'win32' ? 'junction' : 'dir');
      } catch {
        return;
      }

      await expect(memo.uninstall('root-write2')).rejects.toThrow(/not a real directory/);
      expect(fs.existsSync(sentinel)).toBe(true);
    } finally {
      memo.disposeNotificationIndex();
    }
  });
});

describe('GhostManager · 迁移崩溃安全(in-progress 状态机)与隔离命名空间', () => {
  it('中途崩溃后按 pendingIds 续跑:已迁的跳过、剩余补迁、台账推进到 completed', async () => {
    await writeLegacyInstall('aaa', goodManifest('aaa'));
    await writeLegacyInstall('bbb', goodManifest('bbb'));
    await manager.migrateLegacyApprovalsOnce();
    await fs.promises.writeFile(
      migrationLedgerPath(),
      JSON.stringify({
        version: 1,
        migratedAt: '2026-08-01T00:00:00.000Z',
        migratedIds: [],
        state: 'in-progress',
        pendingIds: ['aaa', 'bbb'],
      }),
    );
    await fs.promises.rm(path.join(workDir, 'ghosts-install-state', 'bbb.json'));

    const outcome = await manager.migrateLegacyApprovalsOnce();
    expect(outcome.migrated).toEqual(['bbb']);
    const byId = Object.fromEntries(manager.list().map((g) => [g.manifest.id, g.approval.state]));
    expect(byId).toEqual({ aaa: 'approved', bbb: 'approved' });
    const ledger = JSON.parse(await fs.promises.readFile(migrationLedgerPath(), 'utf8')) as {
      state?: string;
      migratedIds: string[];
    };
    expect(ledger.state).toBe('completed');
    expect(ledger.migratedIds).toEqual(['aaa', 'bbb']);
  });

  it('续跑只认动笔前钉死的清单:清单外的无 receipt 目录不被重铸', async () => {
    await writeLegacyInstall('aaa', goodManifest('aaa'));
    await writeLegacyInstall('ccc', goodManifest('ccc'));
    await fs.promises.mkdir(path.join(workDir, 'ghosts-install-state'), { recursive: true });
    await fs.promises.writeFile(
      migrationLedgerPath(),
      JSON.stringify({
        version: 1,
        migratedAt: '2026-08-01T00:00:00.000Z',
        migratedIds: [],
        state: 'in-progress',
        pendingIds: ['aaa'],
      }),
    );

    const outcome = await manager.migrateLegacyApprovalsOnce();
    expect(outcome.migrated).toEqual(['aaa']);
    const byId = Object.fromEntries(manager.list().map((g) => [g.manifest.id, g.approval.state]));
    expect(byId.aaa).toBe('approved');
    expect(byId.ccc).toBe('legacy-unapproved');
    expect(
      (JSON.parse(await fs.promises.readFile(migrationLedgerPath(), 'utf8')) as { state?: string })
        .state,
    ).toBe('completed');
  });

  it('receipt 首写的自动落账不覆盖 in-progress 台账(崩溃门不被焊死)', async () => {
    await fs.promises.mkdir(path.join(workDir, 'ghosts-install-state'), { recursive: true });
    await fs.promises.writeFile(
      migrationLedgerPath(),
      JSON.stringify({
        version: 1,
        migratedAt: '2026-08-01T00:00:00.000Z',
        migratedIds: [],
        state: 'in-progress',
        pendingIds: ['zzz'],
      }),
    );
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    const ledger = JSON.parse(await fs.promises.readFile(migrationLedgerPath(), 'utf8')) as {
      state?: string;
    };
    expect(ledger.state).toBe('in-progress');
  });

  it('台账存在但读不出:门保守关死,不迁也不重写', async () => {
    await writeLegacyInstall('aaa', goodManifest('aaa'));
    await fs.promises.mkdir(path.join(workDir, 'ghosts-install-state'), { recursive: true });
    await fs.promises.writeFile(migrationLedgerPath(), '{ not valid json');

    const outcome = await manager.migrateLegacyApprovalsOnce();
    expect(outcome).toEqual({ migrated: [], skipped: [], failed: [], retryPending: [] });
    expect(manager.list()[0].approval.state).toBe('legacy-unapproved');
    expect(await fs.promises.readFile(migrationLedgerPath(), 'utf8')).toBe('{ not valid json');
  });

  it.skipIf(!canLinkFile)(
    '台账是非普通文件(symlink)→ 门保守关死,不迁也不重写',
    async () => {
      await writeLegacyInstall('aaa', goodManifest('aaa'));
      await fs.promises.mkdir(path.join(workDir, 'ghosts-install-state'), { recursive: true });
      const outside = path.join(workDir, 'ledger-outside.json');
      await fs.promises.writeFile(outside, '{}', 'utf8');
      await fs.promises.symlink(outside, migrationLedgerPath());

      const outcome = await manager.migrateLegacyApprovalsOnce();
      expect(outcome).toEqual({ migrated: [], skipped: [], failed: [], retryPending: [] });
      expect(manager.list()[0].approval.state).toBe('legacy-unapproved');
      const st = await fs.promises.lstat(migrationLedgerPath());
      expect(st.isSymbolicLink()).toBe(true);
      expect(await fs.promises.readFile(migrationLedgerPath(), 'utf8')).toBe('{}');
    },
  );

  it.each([
    ['empty pendingIds', []],
    ['non-string pending id', [null]],
    ['path-traversal pending id', ['../x']],
    ['mixed valid and invalid pending ids', ['aaa', '../x']],
  ])('非法 in-progress 台账(%s)保守关门且不被重写成 completed', async (_label, pendingIds) => {
    await writeLegacyInstall('aaa', goodManifest('aaa'));
    await fs.promises.mkdir(path.dirname(migrationLedgerPath()), { recursive: true });
    const raw = JSON.stringify({
      version: 1,
      migratedAt: '2026-08-01T00:00:00.000Z',
      migratedIds: [],
      state: 'in-progress',
      pendingIds,
    });
    await fs.promises.writeFile(migrationLedgerPath(), raw);

    expect(await manager.migrateLegacyApprovalsOnce()).toEqual({
      migrated: [],
      skipped: [],
      failed: [],
      retryPending: [],
    });
    expect(manager.list()[0].approval.state).toBe('legacy-unapproved');
    expect(await fs.promises.readFile(migrationLedgerPath(), 'utf8')).toBe(raw);
  });

  it('启用失败的回滚按"镜像先前是否在盘上",不吞掉旧客户端的停用决定', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    const marker = path.join(rootDir, '_ns', '_root', 'hello', '.disabled');
    await fs.promises.writeFile(marker, '');
    expect(manager.list()[0].enabled).toBe(false);

    const realRename = fs.promises.rename;
    const spy = vi
      .spyOn(fs.promises, 'rename')
      .mockImplementation(async (from, to) => {
        if (String(to).endsWith('hello.json')) throw new Error('state root unwritable');
        return realRename(from, to);
      });
    try {
      const result = await manager.setEnabled('hello', true);
      expect('rejection' in result && result.rejection.code).toBe('io');
    } finally {
      spy.mockRestore();
    }
    expect(fs.existsSync(marker)).toBe(true);
    expect(manager.list()[0].enabled).toBe(false);
  });

  it('进程内隔离按状态根命名空间:A 账号的隔离不污染 B,切回 A 仍生效', async () => {
    let stateDir = path.join(workDir, 'owner-a-state');
    const owned = new GhostManager({
      getRootDir: () => rootDir,
      getStateDir: () => stateDir,
      getLocale: () => hostLocale,
    });
    await owned.install(await makeCindy('a.cindy', goodManifest()));
    const realRm = fs.promises.rm;
    const spy = vi.spyOn(fs.promises, 'rm').mockImplementation(async (target, opts) => {
      if (String(target).endsWith('hello.json')) throw new Error('EACCES');
      return realRm(target as never, opts as never);
    });
    try {
      await owned.removeInstallApproval('hello');
    } finally {
      spy.mockRestore();
    }
    expect(owned.list()[0].approval.state).toBe('invalid');

    stateDir = path.join(workDir, 'owner-b-state');
    expect(owned.list()[0].approval.state).toBe('legacy-unapproved');

    stateDir = path.join(workDir, 'owner-a-state');
    expect(owned.list()[0].approval.state).toBe('invalid');
  });

  it('安装根下的 junction 不算已装插件:迁移不迁它,list 不列它', async () => {
    await writeLegacyInstall('real', goodManifest('real'));
    const outside = path.join(workDir, 'outside-plugin');
    await fs.promises.mkdir(outside, { recursive: true });
    await fs.promises.writeFile(path.join(outside, 'ghost.json'), JSON.stringify(goodManifest('planted')));
    try {
      fs.symlinkSync(outside, path.join(rootDir, 'planted'), 'junction');
    } catch {
      return;
    }

    const outcome = await manager.migrateLegacyApprovalsOnce();
    expect(outcome.migrated).toEqual(['real']);
    expect(manager.list().map((g) => g.manifest.id)).toEqual(['real']);
    expect(fs.existsSync(path.join(workDir, 'ghosts-install-state', 'planted.json'))).toBe(false);
  });
});


describe('GhostManager · review 第 6 轮回归(P0/P1 修复钉住)', () => {
  it('P0-3:停用在 receipt 写失败时仍然生效,且跨实例(重启)持久', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    expect(manager.list()[0].enabled).toBe(true);

    const realRename = fs.promises.rename;
    const renameSpy = vi
      .spyOn(fs.promises, 'rename')
      .mockImplementation(async (from, to) => {
        if (String(to).includes('ghosts-install-state')) {
          throw Object.assign(new Error('EACCES: state root locked'), { code: 'EACCES' });
        }
        return realRename(from as never, to as never);
      });
    try {
      expect(await manager.setEnabled('hello', false)).toEqual({ ok: true });
      expect(manager.list()[0].enabled).toBe(false);
    } finally {
      renameSpy.mockRestore();
    }
    const restarted = new GhostManager({ getRootDir: () => rootDir, getLocale: () => hostLocale });
    expect(restarted.list()[0].enabled).toBe(false);
    expect(await manager.setEnabled('hello', true)).toEqual({ ok: true });
    expect(manager.list()[0].enabled).toBe(true);
  });

  it('P0-5:嵌套 skill dir(祖先包含子项)装入/快照/校验全通,不撞 COPYFILE_EXCL', async () => {
    const nested = {
      ...goodManifest('skilled'),
      slots: ['tool', 'skill'],
      skill: {
        items: [
          { dir: 'skills/foo', name: 'foo', description: 'Foo skill' },
          { dir: 'skills/foo/bar', name: 'bar', description: 'Bar skill' },
        ],
      },
    };
    const files = {
      'skills/foo/SKILL.md': '---\nname: foo\ndescription: Foo skill\n---\n\nfoo\n',
      'skills/foo/bar/SKILL.md': '---\nname: bar\ndescription: Bar skill\n---\n\nbar\n',
    };
    const result = await manager.install(await makeCindy('nested.cindy', nested, files));
    if ('rejection' in result) throw new Error(JSON.stringify(result.rejection));
    const ghost = manager.list()[0];
    expect(ghost.approval.state).toBe('approved');
    expect(await manager.verifyApprovedSkillSnapshot(ghost)).toBe(true);
  });

  it('P0-5:嵌套 skill dir 的旧安装迁移同样成功(存量兼容红线)', async () => {
    await writeLegacyInstall(
      'skilled',
      {
        ...goodManifest('skilled'),
        slots: ['tool', 'skill'],
        skill: {
          items: [
            { dir: 'skills/foo/bar', name: 'bar', description: 'Bar skill' },
            { dir: 'skills/foo', name: 'foo', description: 'Foo skill' },
          ],
        },
      },
      {
        files: {
          'skills/foo/SKILL.md': '---\nname: foo\ndescription: Foo skill\n---\n\nfoo\n',
          'skills/foo/bar/SKILL.md': '---\nname: bar\ndescription: Bar skill\n---\n\nbar\n',
        },
      },
    );
    const outcome = await manager.migrateLegacyApprovalsOnce();
    expect(outcome.migrated).toEqual(['skilled']);
    expect(manager.list()[0]).toMatchObject({ enabled: true, approval: { state: 'approved' } });
  });

  it('P0-2:安装根为空/未诞生时不落台账,legacy 恢复流程随后搬入仍可迁移', async () => {
    expect(await manager.migrateLegacyApprovalsOnce()).toEqual({
      migrated: [],
      skipped: [],
      failed: [],
      retryPending: [],
    });
    expect(fs.existsSync(migrationLedgerPath())).toBe(false);
    await writeLegacyInstall('hello', goodManifest());
    const second = await manager.migrateLegacyApprovalsOnce();
    expect(second.migrated).toEqual(['hello']);
    expect(fs.existsSync(migrationLedgerPath())).toBe(true);
  });

  it('P0-2:安装不自动关闭迁移门 —— "装插件→删 receipt"骗不到迁移', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    expect(fs.existsSync(migrationLedgerPath())).toBe(false);
    await fs.promises.rm(path.join(workDir, 'ghosts-install-state', '_ns', '_root', 'hello.json'));
    const outcome = await manager.migrateLegacyApprovalsOnce();
    expect(outcome).toEqual({ migrated: [], skipped: [], failed: [], retryPending: [] });
    expect(manager.list()[0].approval.state).toBe('legacy-unapproved');
  });

  it('P0-2: unreadable per-id migration marker keeps deleted receipt fail-closed', async () => {
    await installLegacyApproved(await makeCindy('a.cindy', goodManifest()));
    await fs.promises.rm(path.join(workDir, 'ghosts-install-state', 'hello.json'));

    const marker = path.join(workDir, 'ghosts-install-state', '.migrated-hello');
    const realLstatSync = fs.lstatSync;
    const spy = vi.spyOn(fs, 'lstatSync').mockImplementation((target, options) => {
      if (path.resolve(String(target)) === path.resolve(marker)) {
        throw Object.assign(new Error('EIO: migration marker unreadable'), { code: 'EIO' });
      }
      return realLstatSync(target, options as never);
    });
    try {
      expect(await manager.migrateLegacyApprovalsOnce()).toEqual({
        migrated: [],
        skipped: ['hello'],
        failed: [],
        retryPending: [],
      });
    } finally {
      spy.mockRestore();
    }

    expect(manager.list()[0].approval.state).toBe('legacy-unapproved');
  });

  it('P0-2:安装不自动落 migration ledger —— 落账失败也不影响安装', async () => {
    const result = await manager.install(await makeCindy('a.cindy', goodManifest()));
    expect('ghost' in result).toBe(true);
    expect(fs.existsSync(path.join(workDir, 'ghosts-install-state', '_ns', '_root', 'hello.json'))).toBe(true);
    expect(fs.existsSync(migrationLedgerPath())).toBe(false);
    expect(manager.list()).toHaveLength(1);
  });

  it('首次批准与目录回滚同时失败时保留 install journal,不让迁移收编未提交字节', async () => {
    const finalDir = path.join(rootDir, '_ns', '_root', 'hello');
    const store = (manager as unknown as { receiptStore: GhostInstallReceiptStore }).receiptStore;
    const write = vi.spyOn(store, 'write').mockRejectedValueOnce(new Error('receipt blocked'));
    const realRm = fs.promises.rm;
    const remove = vi.spyOn(fs.promises, 'rm').mockImplementation(async (target, options) => {
      if (String(target) === finalDir) throw new Error('rollback blocked');
      return realRm(target, options);
    });
    try {
      await expectRejection(await manager.install(await makeCindy('a.cindy', goodManifest())), 'io');
    } finally {
      write.mockRestore();
      remove.mockRestore();
    }
    expect(fs.existsSync(finalDir)).toBe(true);
    expect(store.readPendingMutationSync('_ns/_root/hello').state).toBe('valid');
    expect(fs.existsSync(path.join(workDir, 'ghosts-install-state', '_ns', '_root', 'hello.json'))).toBe(false);
    expect(fs.existsSync(migrationLedgerPath())).toBe(false);
    const migration = await manager.migrateLegacyApprovalsOnce();
    expect(migration.migrated).toEqual([]);
    expect(migration.skipped).toEqual([]);
    expect(manager.list()).toHaveLength(1);
    expect(manager.list()[0].approval.state).not.toBe('approved');
    const recovered = new GhostManager({
      getRootDir: () => rootDir,
      getLocale: () => hostLocale,
      onChanged,
    });
    expect(recovered.list()).toHaveLength(0);
    expect(fs.existsSync(finalDir)).toBe(false);
    expect(store.readPendingMutationSync('_ns/_root/hello').state).toBe('missing');
  });

  it('P0-2:安装根读失败(EACCES 类)本轮放弃且不落台账,不把迁移永久封死', async () => {
    await writeLegacyInstall('hello', goodManifest());
    const realReaddir = fs.readdirSync;
    const spy = vi.spyOn(fs, 'readdirSync').mockImplementation(((dir: never, opts: never) => {
      if (String(dir) === rootDir) {
        throw Object.assign(new Error('EACCES: install root locked'), { code: 'EACCES' });
      }
      return realReaddir(dir, opts);
    }) as never);
    try {
      await expect(manager.migrateLegacyApprovalsOnce()).rejects.toThrow(/EACCES/);
    } finally {
      spy.mockRestore();
    }
    expect(fs.existsSync(migrationLedgerPath())).toBe(false);
    const outcome = await manager.migrateLegacyApprovalsOnce();
    expect(outcome.migrated).toEqual(['hello']);
  });

  it.each([false, true])('P0-2:恢复旁路只补给定 id（同名种子=%s）,台账门对其余目录照常生效', async bundled => {
    if (bundled) manager = new GhostManager({ getRootDir: () => rootDir,
      isTrustedBundledId: id => id === 'recovered' });
    await writeLegacyInstall('first', goodManifest('first'));
    await manager.migrateLegacyApprovalsOnce();
    expect(fs.existsSync(migrationLedgerPath())).toBe(true);
    await writeLegacyInstall('recovered', goodManifest('recovered'));
    await writeLegacyInstall('planted', goodManifest('planted'));
    const out = await manager.backfillRecoveredLegacyGhosts(
      ['recovered'],
      await recoveredProjectionOptions('recovered'),
    );
    expect(out.migrated).toEqual(['recovered']);
    const byId = Object.fromEntries(manager.list().map((g) => [g.manifest.id, g.approval.state]));
    expect(byId.recovered).toBe('approved');
    expect(byId.planted).toBe('legacy-unapproved');
  });

  it.each(['manifest', 'disabled', 'trust', 'locale', 'skill'] as const)(
    '恢复 backfill 在 %s 批准投影漂移时保持 fail closed',
    async (kind) => {
      const manifest = {
        ...goodManifest('recovered'),
        icon: 'assets/icon.png',
        locales: { en: 'locales/en.json' },
        slots: ['tool', 'skill'],
        skill: { items: [{ dir: 'skills/demo', name: 'demo', description: 'Demo skill' }] },
      };
      await writeLegacyInstall('recovered', manifest, {
        files: {
          'assets/icon.png': 'ORIGINAL ICON',
          'locales/en.json': JSON.stringify({ name: 'Original name' }),
          'skills/demo/SKILL.md':
            '---\nname: demo\ndescription: Demo skill\n---\n\nOriginal instructions\n',
        },
      });
      const expected = await recoveredProjectionOptions('recovered');
      const dir = path.join(rootDir, 'recovered');
      if (kind === 'manifest') {
        await fs.promises.writeFile(
          path.join(dir, 'ghost.json'),
          JSON.stringify({
            ...manifest,
            tools: [
              { name: 'do_thing', description: '做点事' },
              { name: 'new_thing', description: 'New privileged tool' },
            ],
          }),
        );
      } else if (kind === 'disabled') {
        await fs.promises.writeFile(path.join(dir, '.disabled'), '');
      } else if (kind === 'trust') {
        await fs.promises.writeFile(
          path.join(dir, '.cindy-trust.json'),
          JSON.stringify({
            level: 'verified-publisher',
            publisherSigned: true,
            publisherVerified: true,
            reviewed: false,
          }),
        );
      } else if (kind === 'locale') {
        await fs.promises.writeFile(
          path.join(dir, 'locales', 'en.json'),
          JSON.stringify({ name: 'Replaced name' }),
        );
      } else {
        await fs.promises.writeFile(
          path.join(dir, 'skills', 'demo', 'SKILL.md'),
          '---\nname: demo\ndescription: Demo skill\n---\n\nReplaced instructions\n',
        );
      }

      const outcome = await manager.backfillRecoveredLegacyGhosts(['recovered'], expected);
      expect(outcome).toEqual({ migrated: [], failed: ['recovered'] });
      expect(
        fs.existsSync(path.join(workDir, 'ghosts-install-state', 'recovered.json')),
      ).toBe(false);
      expect(manager.list()[0].approval.state).toBe('legacy-unapproved');
    },
  );

  it('keeps legacy approval backfill eligible when the optional icon cannot be read', async () => {
    await writeLegacyInstall(
      'recovered',
      {
        ...goodManifest('recovered'),
        icon: 'assets/icon.png',
      },
      {
        files: {
          'assets/icon.png': 'ORIGINAL ICON',
        },
      },
    );
    const realOpenSync = fs.openSync;
    const spy = vi
      .spyOn(fs, 'openSync')
      .mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
        if (
          typeof p === 'string' &&
          p.endsWith(path.join('recovered', 'assets', 'icon.png'))
        ) {
          const err = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
          err.code = 'EACCES';
          throw err;
        }
        return (realOpenSync as (...a: unknown[]) => number)(p, ...rest);
      }) as typeof fs.openSync);

    try {
      const result = await readLegacyGhostApprovalProjection(path.join(rootDir, 'recovered'), 'recovered');
      expect(result.projection.iconDataUrl).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it('恢复 backfill 不跟随被换成 junction 的插件根目录', async () => {
    await writeLegacyInstall('recovered', goodManifest('recovered'));
    const expected = await recoveredProjectionOptions('recovered');
    const installedDir = path.join(rootDir, 'recovered');
    const externalDir = path.join(workDir, 'external-recovered');
    await fs.promises.rename(installedDir, externalDir);
    await fs.promises.symlink(externalDir, installedDir, 'junction');

    const outcome = await manager.backfillRecoveredLegacyGhosts(['recovered'], expected);
    expect(outcome).toEqual({ migrated: [], failed: ['recovered'] });
    expect(fs.existsSync(path.join(workDir, 'ghosts-install-state', 'recovered.json'))).toBe(false);
  });

  it('closes the recovery ledger when a queued id is already approved', async () => {
    await installLegacyApproved(await makeCindy('a.cindy', goodManifest()));
    await fs.promises.writeFile(
      migrationLedgerPath(),
      JSON.stringify({
        version: 1,
        migratedAt: new Date().toISOString(),
        migratedIds: [],
        state: 'in-progress',
        pendingIds: ['hello'],
      }),
    );

    await expect(
      manager.backfillRecoveredLegacyGhosts(
        ['hello'],
        { expectedApprovalProjectionSha256ById: {} },
      ),
    ).resolves.toEqual({
      migrated: [],
      failed: [],
    });
    expect(JSON.parse(await fs.promises.readFile(migrationLedgerPath(), 'utf8'))).toMatchObject({
      state: 'completed',
    });
  });

  it('keeps a target-only legacy recovery without a frozen projection fail closed', async () => {
    await writeLegacyInstall('recovered', goodManifest('recovered'));

    await expect(
      manager.backfillRecoveredLegacyGhosts(
        ['recovered'],
        { expectedApprovalProjectionSha256ById: {} },
      ),
    ).resolves.toEqual({
      migrated: [],
      failed: ['recovered'],
    });
    expect(
      fs.existsSync(path.join(workDir, 'ghosts-install-state', 'recovered.json')),
    ).toBe(false);
    expect(manager.list()[0].approval.state).toBe('legacy-unapproved');
  });

  it('恢复旁路遇到 unreadable receipt 后不再允许自动重铸批准', async () => {
    await installLegacyApproved(await makeCindy('a.cindy', goodManifest()));
    const receiptPath = path.join(workDir, 'ghosts-install-state', 'hello.json');
    const receiptBefore = await fs.promises.readFile(receiptPath, 'utf8');
    await fs.promises.rm(migrationLedgerPath(), { force: true });
    const realOpenSync = fs.openSync;
    const openSpy = vi.spyOn(fs, 'openSync');
    openSpy.mockImplementation((target, ...args) => {
      if (path.resolve(String(target)) === path.resolve(receiptPath)) {
        openSpy.mockRestore();
        throw Object.assign(new Error('EIO: receipt temporarily unreadable'), { code: 'EIO' });
      }
      return (realOpenSync as (...openArgs: unknown[]) => number)(target, ...args);
    });

    expect(
      await manager.backfillRecoveredLegacyGhosts(
        ['hello'],
        await recoveredProjectionOptions('hello'),
      ),
    ).toEqual({
      migrated: [],
      failed: ['hello'],
    });
    expect(await fs.promises.readFile(receiptPath, 'utf8')).toBe(receiptBefore);
    expect(
      JSON.parse(await fs.promises.readFile(migrationLedgerPath(), 'utf8')),
    ).toMatchObject({ state: 'completed', failedIds: ['hello'] });

    await fs.promises.rm(receiptPath);
    const retry = await manager.backfillRecoveredLegacyGhosts(
      ['hello'],
      await recoveredProjectionOptions('hello'),
    );
    expect(retry).toEqual({ migrated: [], failed: [] });
    expect(fs.existsSync(receiptPath)).toBe(false);
    expect(manager.list()[0]).toMatchObject({
      approval: { state: 'legacy-unapproved' },
      enabled: false,
    });
  });

  it('persists transient recovered-legacy backfill failures in the migration work queue', async () => {
    await writeLegacyInstall('recovered', goodManifest('recovered'));
    const realRename = fs.promises.rename;
    const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to).endsWith(`${path.sep}recovered.json`)) {
        renameSpy.mockRestore();
        const err = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return realRename(from, to);
    });

    const expected = await recoveredProjectionOptions('recovered');
    const first = await manager.backfillRecoveredLegacyGhosts(['recovered'], expected);
    expect(first).toEqual({ migrated: [], failed: [] });
    const pendingLedger = JSON.parse(await fs.promises.readFile(migrationLedgerPath(), 'utf8')) as {
      state?: string;
      pendingIds?: string[];
    };
    expect(pendingLedger.state).toBe('in-progress');
    expect(pendingLedger.pendingIds).toEqual(['recovered']);

    const second = await manager.backfillRecoveredLegacyGhosts(['recovered'], expected);
    expect(second.migrated).toEqual(['recovered']);
    const completedLedger = JSON.parse(
      await fs.promises.readFile(migrationLedgerPath(), 'utf8'),
    ) as { state?: string; pendingIds?: string[] };
    expect(completedLedger.state).toBe('completed');
    expect(completedLedger.pendingIds).toBeUndefined();
  });

  it('persists recovered ids before the first receipt write starts', async () => {
    await writeLegacyInstall('recovered', goodManifest('recovered'));
    const realRename = fs.promises.rename;
    let queueSeenBeforeReceipt = false;
    const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to).endsWith(`${path.sep}recovered.json`)) {
        const ledger = JSON.parse(
          await fs.promises.readFile(migrationLedgerPath(), 'utf8'),
        ) as { state?: string; pendingIds?: string[] };
        queueSeenBeforeReceipt =
          ledger.state === 'in-progress' && ledger.pendingIds?.includes('recovered') === true;
        const err = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return realRename(from, to);
    });

    try {
      await manager.backfillRecoveredLegacyGhosts(
        ['recovered'],
        await recoveredProjectionOptions('recovered'),
      );
    } finally {
      renameSpy.mockRestore();
    }
    expect(queueSeenBeforeReceipt).toBe(true);
  });

  it('does not overwrite an existing recovery queue when the migration ledger is unreadable', async () => {
    await fs.promises.mkdir(path.dirname(migrationLedgerPath()), { recursive: true });
    const originalLedger = {
      version: 1,
      migratedAt: new Date().toISOString(),
      migratedIds: [],
      state: 'in-progress',
      pendingIds: ['existing'],
    };
    const oversizedLedger = {
      ...originalLedger,
      migratedIds: Array.from({ length: 900 }, (_, i) => `pad-${'x'.repeat(120)}-${i}`),
    };
    await fs.promises.writeFile(
      migrationLedgerPath(),
      JSON.stringify(oversizedLedger),
    );
    await writeLegacyInstall('recovered', goodManifest('recovered'));

    await expect(
      manager.backfillRecoveredLegacyGhosts(
        ['recovered'],
        await recoveredProjectionOptions('recovered'),
      ),
    ).rejects.toThrow(
      /ledger exists but is unreadable/,
    );
    expect(JSON.parse(await fs.promises.readFile(migrationLedgerPath(), 'utf8'))).toEqual(
      oversizedLedger,
    );
  });


  it('P1-9:更新失败且旧目录滚不回时如实报 rollbackFailed,不假装旧版本还在', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    const finalDir = path.join(rootDir, '_ns', '_root', 'hello');
    const realRename = fs.promises.rename;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (path.resolve(String(to)) === path.resolve(finalDir)) {
        throw Object.assign(new Error('EPERM: dir locked'), { code: 'EPERM' });
      }
      return realRename(from as never, to as never);
    });
    try {
      const bumped = await makeCindy('b.cindy', { ...goodManifest(), version: '1.0.1' });
      const result = await updateGhost(bumped);
      expect('rejection' in result).toBe(true);
      if (!('rejection' in result)) return;
      expect(result.rejection.code).toBe('io');
      expect(result.rejection.code === 'io' && result.rejection.rollbackFailed).toBe(true);
      expect(
        fs.existsSync(path.join(workDir, 'ghosts-install-state', '_ns', '_root', '.pending-hello.json')),
      ).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('GhostManager · 安装事务目录 rename 失败(#5026)', () => {
  const pendingMarkerPath = (id = 'hello', namespace: string | null = null) =>
    path.join(workDir, 'ghosts-install-state', '_ns', namespace ?? '_root', `.pending-${id}.json`);
  const managerWithRenameRetry = (renameRetry: { enabled: boolean; delaysMs?: number[] }) =>
    new GhostManager({
      getRootDir: () => rootDir,
      getLocale: () => hostLocale,
      onChanged,
      renameRetry,
      mutateSnapshot: async (request) => {
        const { parentDir, ...workerRequest } = request;
        await runGhostSnapshotWorkerRequest(workerRequest, parentDir);
      },
    });

  it('新装 rename 持续 EPERM:事务失败后清掉 journal 与隔离标记,插件可重新安装', async () => {
    const local = managerWithRenameRetry({ enabled: false });
    const finalDir = path.join(rootDir, '_ns', '_root', 'hello');
    const realRename = fs.promises.rename;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (path.resolve(String(to)) === path.resolve(finalDir)) {
        throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
      }
      return realRename(from as never, to as never);
    });
    try {
      await expectRejection(await local.install(await makeCindy('a.cindy', goodManifest())), 'io');
    } finally {
      spy.mockRestore();
    }
    expect(fs.existsSync(pendingMarkerPath())).toBe(false);
    expect(fs.existsSync(finalDir)).toBe(false);
    expect(local.list()).toEqual([]);
    expect(fs.readdirSync(rootDir).filter((name) => name.startsWith('.cindy-installing-'))).toEqual([]);

    const result = await local.install(await makeCindy('b.cindy', goodManifest()));
    expect('rejection' in result).toBe(false);
    expect(local.list()[0]).toMatchObject({ enabled: true, approval: { state: 'approved' } });
    expect(fs.existsSync(pendingMarkerPath())).toBe(false);
  });

  it('新装 rename 吃到瞬时 EPERM 时有界重试,窗口过去后安装成功', async () => {
    const local = managerWithRenameRetry({ enabled: true, delaysMs: [1, 1, 1] });
    const finalDir = path.join(rootDir, '_ns', '_root', 'hello');
    const realRename = fs.promises.rename;
    let placementAttempts = 0;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (path.resolve(String(to)) === path.resolve(finalDir)) {
        placementAttempts += 1;
        if (placementAttempts <= 2) {
          throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
        }
      }
      return realRename(from as never, to as never);
    });
    try {
      const result = await local.install(await makeCindy('a.cindy', goodManifest()));
      expect('rejection' in result).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect(placementAttempts).toBe(3);
    expect(local.list()[0]).toMatchObject({ enabled: true, approval: { state: 'approved' } });
    expect(fs.existsSync(pendingMarkerPath())).toBe(false);
  });

  it.each([null, 'acme'] as const)('新装 %s rename 退避等待期间取消:不再发布、不写成功 receipt,清理后可重新安装(#5028 review)', async (namespace) => {
    const local = managerWithRenameRetry({ enabled: true, delaysMs: [20, 20, 20] });
    const finalDir = path.join(rootDir, '_ns', namespace ?? '_root', 'hello');
    const receiptPath = path.join(workDir, 'ghosts-install-state', '_ns', namespace ?? '_root', 'hello.json');
    const realRename = fs.promises.rename;
    const controller = new AbortController();
    let placementAttempts = 0;
    let guardChecks = 0;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (path.resolve(String(to)) === path.resolve(finalDir)) {
        placementAttempts += 1;
        if (placementAttempts === 1) {
          setTimeout(() => controller.abort(), 5);
          throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
        }
      }
      return realRename(from as never, to as never);
    });
    const guard = vi.fn(() => {
      guardChecks += 1;
      expect(fs.existsSync(pendingMarkerPath('hello', namespace))).toBe(true);
      expect(fs.existsSync(finalDir)).toBe(false);
      controller.signal.throwIfAborted();
    });
    try {
      await expectRejection(await local.install(await makeCindy('a.cindy', goodManifest()), {
        namespace,
        beforePackagePlacement: guard,
      }), 'io');
    } finally {
      spy.mockRestore();
    }
    expect(guardChecks).toBe(2);
    expect(placementAttempts).toBe(1);
    expect(fs.existsSync(finalDir)).toBe(false);
    expect(fs.existsSync(receiptPath)).toBe(false);
    expect(fs.existsSync(pendingMarkerPath('hello', namespace))).toBe(false);
    expect(local.list()).toEqual([]);
    expect(fs.readdirSync(rootDir).filter((name) => name.startsWith('.cindy-installing-'))).toEqual([]);

    const retried = await local.install(await makeCindy('b.cindy', goodManifest()), { namespace });
    expect('rejection' in retried).toBe(false);
    expect(local.list()[0]).toMatchObject({ enabled: true, approval: { state: 'approved' } });
    expect(fs.existsSync(receiptPath)).toBe(true);
  });

  it('新装 rename 已成功后取消不再执行发布前检查,仍提交成功 receipt', async () => {
    const local = managerWithRenameRetry({ enabled: true, delaysMs: [1] });
    const finalDir = path.join(rootDir, '_ns', '_root', 'hello');
    const receiptPath = path.join(workDir, 'ghosts-install-state', '_ns', '_root', 'hello.json');
    const realRename = fs.promises.rename;
    const controller = new AbortController();
    const guard = vi.fn(() => controller.signal.throwIfAborted());
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      await realRename(from, to);
      if (path.resolve(String(to)) === path.resolve(finalDir)) controller.abort();
    });
    try {
      const result = await local.install(await makeCindy('committed.cindy', goodManifest()), {
        beforePackagePlacement: guard,
      });
      expect(result).toHaveProperty('ghost');
      expect(controller.signal.aborted).toBe(true);
      expect(guard).toHaveBeenCalledOnce();
      expect(fs.existsSync(finalDir)).toBe(true);
      expect(fs.existsSync(receiptPath)).toBe(true);
      expect(fs.existsSync(pendingMarkerPath())).toBe(false);
      expect(local.list()[0]).toMatchObject({ enabled: true, approval: { state: 'approved' } });
    } finally {
      spy.mockRestore();
    }
  });

  it('新装 rename 失败后目录状态查不清(lstat 非 ENOENT)时保留 journal,不误清隔离标记', async () => {
    const local = managerWithRenameRetry({ enabled: false });
    const finalDir = path.join(rootDir, '_ns', '_root', 'hello');
    const realRename = fs.promises.rename;
    const realLstat = fs.promises.lstat;
    const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (path.resolve(String(to)) === path.resolve(finalDir)) {
        throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
      }
      return realRename(from as never, to as never);
    });
    const lstatSpy = vi.spyOn(fs.promises, 'lstat').mockImplementation(async (target, ...rest) => {
      if (path.resolve(String(target)) === path.resolve(finalDir)) {
        throw Object.assign(new Error('EACCES: permission denied, lstat'), { code: 'EACCES' });
      }
      return (realLstat as (...a: unknown[]) => Promise<fs.Stats>)(target, ...rest);
    });
    try {
      await expectRejection(await local.install(await makeCindy('a.cindy', goodManifest())), 'io');
    } finally {
      renameSpy.mockRestore();
      lstatSpy.mockRestore();
    }
    expect(fs.existsSync(pendingMarkerPath())).toBe(true);
  });

  it('更新放置 rename 吃到瞬时 EPERM 时重试成功,新版本就位且备份已回收', async () => {
    const local = managerWithRenameRetry({ enabled: true, delaysMs: [1, 1, 1] });
    await local.install(await makeCindy('a.cindy', goodManifest()));
    const finalDir = path.join(rootDir, '_ns', '_root', 'hello');
    const realRename = fs.promises.rename;
    let placementAttempts = 0;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (
        path.resolve(String(to)) === path.resolve(finalDir) &&
        path.basename(String(from)).startsWith('.cindy-installing-')
      ) {
        placementAttempts += 1;
        if (placementAttempts <= 2) {
          throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
        }
      }
      return realRename(from as never, to as never);
    });
    try {
      const bumped = await makeCindy('b.cindy', { ...goodManifest(), version: '1.0.1' });
      const result = await local.update(bumped, {
        expectedInstalledApproval: ghostInstallApprovalToken(local.list()[0]?.approval),
      });
      expect('rejection' in result).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect(placementAttempts).toBe(3);
    expect(local.list()[0]).toMatchObject({
      manifest: { version: '1.0.1' },
      approval: { state: 'approved' },
    });
    expect(fs.existsSync(pendingMarkerPath())).toBe(false);
    expect(fs.readdirSync(rootDir).filter((name) => name.startsWith('.cindy-'))).toEqual([]);
  });

  it('更新放置 rename 重试耗尽后回滚到旧版本,journal 清空且不报 rollbackFailed', async () => {
    const local = managerWithRenameRetry({ enabled: true, delaysMs: [1, 1] });
    await local.install(await makeCindy('a.cindy', goodManifest()));
    const finalDir = path.join(rootDir, '_ns', '_root', 'hello');
    const realRename = fs.promises.rename;
    let placementAttempts = 0;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (
        path.resolve(String(to)) === path.resolve(finalDir) &&
        path.basename(String(from)).startsWith('.cindy-installing-')
      ) {
        placementAttempts += 1;
        throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
      }
      return realRename(from as never, to as never);
    });
    try {
      const bumped = await makeCindy('b.cindy', { ...goodManifest(), version: '1.0.1' });
      const result = await local.update(bumped, {
        expectedInstalledApproval: ghostInstallApprovalToken(local.list()[0]?.approval),
      });
      await expectRejection(result, 'io');
      expect((result as { rejection: { rollbackFailed?: boolean } }).rejection.rollbackFailed).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    expect(placementAttempts).toBe(3);
    expect(local.list()[0]).toMatchObject({
      manifest: { version: '1.0.0' },
      approval: { state: 'approved' },
    });
    expect(fs.existsSync(pendingMarkerPath())).toBe(false);
    expect(fs.readdirSync(rootDir).filter((name) => name.startsWith('.cindy-'))).toEqual([]);
  });

  it('非瞬时错误码不重试,重试耗尽后仍如实返回 io 拒绝', async () => {
    const local = managerWithRenameRetry({ enabled: true, delaysMs: [1, 1] });
    const finalDir = path.join(rootDir, '_ns', '_root', 'hello');
    const realRename = fs.promises.rename;
    let placementAttempts = 0;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (path.resolve(String(to)) === path.resolve(finalDir)) {
        placementAttempts += 1;
        throw Object.assign(new Error('EXDEV: cross-device link'), { code: 'EXDEV' });
      }
      return realRename(from as never, to as never);
    });
    try {
      await expectRejection(await local.install(await makeCindy('a.cindy', goodManifest())), 'io');
    } finally {
      spy.mockRestore();
    }
    expect(placementAttempts).toBe(1);
    expect(fs.existsSync(pendingMarkerPath())).toBe(false);

    const exhausted = managerWithRenameRetry({ enabled: true, delaysMs: [1, 1] });
    placementAttempts = 0;
    const spy2 = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (path.resolve(String(to)) === path.resolve(finalDir)) {
        placementAttempts += 1;
        throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
      }
      return realRename(from as never, to as never);
    });
    try {
      await expectRejection(await exhausted.install(await makeCindy('c.cindy', goodManifest())), 'io');
    } finally {
      spy2.mockRestore();
    }
    expect(placementAttempts).toBe(3);
    expect(fs.existsSync(pendingMarkerPath())).toBe(false);
  });

  it('默认重试预算累计约 10s、仍有界且逐步退避(#5028 review)', () => {
    const total = DEFAULT_RENAME_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0);
    expect(total).toBeGreaterThanOrEqual(9_000);
    expect(total).toBeLessThanOrEqual(11_000);
    expect(DEFAULT_RENAME_RETRY_DELAYS_MS.length).toBeLessThanOrEqual(8);
    for (let i = 1; i < DEFAULT_RENAME_RETRY_DELAYS_MS.length; i += 1) {
      expect(DEFAULT_RENAME_RETRY_DELAYS_MS[i]).toBeGreaterThanOrEqual(DEFAULT_RENAME_RETRY_DELAYS_MS[i - 1]);
    }
  });

  it('重试耗尽后的 io 拒绝附带用户可读提示,并保留原始 errno 信息', async () => {
    const local = managerWithRenameRetry({ enabled: true, delaysMs: [1, 1] });
    const finalDir = path.join(rootDir, '_ns', '_root', 'hello');
    const realRename = fs.promises.rename;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (path.resolve(String(to)) === path.resolve(finalDir)) {
        throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
      }
      return realRename(from as never, to as never);
    });
    let result: Awaited<ReturnType<GhostManager['install']>>;
    try {
      result = await local.install(await makeCindy('a.cindy', goodManifest()));
    } finally {
      spy.mockRestore();
    }
    expect('rejection' in result).toBe(true);
    const rejection = (result as { rejection: { code: string; reason: string } }).rejection;
    expect(rejection.code).toBe('io');
    expect(rejection.reason).toContain('EPERM');
    expect(rejection.reason).toContain(RENAME_RETRY_EXHAUSTED_HINT);

    const plain = managerWithRenameRetry({ enabled: false });
    const spy2 = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (path.resolve(String(to)) === path.resolve(finalDir)) {
        throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
      }
      return realRename(from as never, to as never);
    });
    let plainResult: Awaited<ReturnType<GhostManager['install']>>;
    try {
      plainResult = await plain.install(await makeCindy('b.cindy', goodManifest()));
    } finally {
      spy2.mockRestore();
    }
    const plainRejection = (plainResult as { rejection: { code: string; reason: string } }).rejection;
    expect(plainRejection.code).toBe('io');
    expect(plainRejection.reason).not.toContain(RENAME_RETRY_EXHAUSTED_HINT);
  });
});

describe('GhostManager · 装入/更新崩溃窗口恢复(事务标记)', () => {
  const pendingMarkerPath = (id = 'hello') =>
    path.join(workDir, 'ghosts-install-state', ...id.split('/').slice(0, -1), '.pending-' + id.split('/').at(-1) + '.json');
  const receiptPath = (id = 'hello') =>
    path.join(workDir, 'ghosts-install-state', `${id}.json`);
  const freshManager = () =>
    new GhostManager({ getRootDir: () => rootDir, getLocale: () => hostLocale, onChanged });

  it('does not recover a live update while its directory swap is waiting', async () => {
    await manager.install(
      await makeCindy('old.cindy', goodManifest(), { 'main.js': '// old bytes\n' }),
      { namespace: 'acme' },
    );
    const oldApproval = manager.list()[0]!.approval;
    const finalDir = path.join(rootDir, '_ns', 'acme', 'hello');
    const marker = path.join(workDir, 'ghosts-install-state', '_ns', 'acme', '.pending-hello.json');
    let enterRename!: () => void;
    let resumeRename!: () => void;
    const renameEntered = new Promise<void>((resolve) => { enterRename = resolve; });
    const renameGate = new Promise<void>((resolve) => { resumeRename = resolve; });
    const realRename = fs.promises.rename;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (path.resolve(String(from)) === path.resolve(finalDir) &&
          path.basename(String(to)).startsWith('.cindy-updating-')) {
        enterRename();
        await renameGate;
      }
      return realRename(from, to);
    });
    try {
      const update = manager.update(
        await makeCindy('new.cindy', { ...goodManifest(), version: '2.0.0' }, { 'main.js': '// new bytes\n' }),
        { expectedInstalledApproval: ghostInstallApprovalToken(oldApproval), namespace: 'acme' },
      );
      await renameEntered;
      expect(fs.existsSync(marker)).toBe(true);
      const retry = manager.retryInterruptedMutationsAfterDbReady();
      await new Promise<void>((resolve) => setImmediate(resolve));
      const stillProtected = fs.existsSync(marker) && manager.list()[0]?.approval.state === 'invalid';
      resumeRename();
      const [updated] = await Promise.all([update, retry]);
      expect(stillProtected).toBe(true);
      expect(updated).toHaveProperty('ghost');
      expect(manager.list()[0]).toMatchObject({
        manifest: { version: '2.0.0' },
        approval: { state: 'approved' },
      });
      expect(fs.readFileSync(path.join(finalDir, 'main.js'), 'utf8')).toBe('// new bytes\n');
    } finally {
      resumeRename();
      spy.mockRestore();
    }
  });

  it.each([null, 'acme'] as const)('rejects %s install cancellation before publishing bytes and clears physical journals on retry and update', async (namespace) => {
    const file = await makeCindy('cancelled.cindy', goodManifest());
    const relId = namespace === null ? '_ns/_root/hello' : '_ns/acme/hello';
    const finalDir = path.join(rootDir, ...relId.split('/'));
    const marker = pendingMarkerPath(relId);
    const siblingMarker = pendingMarkerPath(namespace === null ? '_ns/acme/hello' : '_ns/_root/hello');
    const controller = new AbortController();
    const writePending = GhostInstallReceiptStore.prototype.writePendingMutation;
    const pendingSpy = vi.spyOn(GhostInstallReceiptStore.prototype, 'writePendingMutation')
      .mockImplementation(async function (this: GhostInstallReceiptStore, ...args) {
        await writePending.apply(this, args);
        controller.abort();
      });
    const guard = vi.fn(() => {
      expect(fs.existsSync(marker)).toBe(true);
      expect(fs.existsSync(finalDir)).toBe(false);
      controller.signal.throwIfAborted();
    });
    try {
      await expectRejection(await manager.install(file, { namespace, beforePackagePlacement: guard }), 'io');
      expect(guard).toHaveBeenCalledOnce();
      expect(manager.list()).toEqual([]);
      expect(fs.existsSync(marker)).toBe(false);
      expect(fs.existsSync(siblingMarker)).toBe(false);
      expect(fs.existsSync(receiptPath(relId))).toBe(false);
      expect((await fs.promises.readdir(rootDir)).filter(name => name.startsWith('.cindy-installing-'))).toEqual([]);
      expect(onChanged).not.toHaveBeenCalled();
    } finally {
      pendingSpy.mockRestore();
    }
    const installed = await manager.install(file, { namespace });
    expect(installed).toMatchObject({
      ghost: { manifest: { id: 'hello' }, namespace, enabled: true },
    });
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(siblingMarker)).toBe(false);
    expect(fs.existsSync(path.join(finalDir, 'ghost.json'))).toBe(true);

    const recovered = freshManager();
    expect(recovered.list()).toEqual([
      expect.objectContaining({
        namespace,
        approval: expect.objectContaining({ state: 'approved' }),
      }),
    ]);

    const bumped = await makeCindy('ns-journal-v2.cindy', { ...goodManifest(), version: '1.0.1' });
    const updated = await manager.update(bumped, {
      expectedInstalledApproval: ghostInstallApprovalToken(
        (installed as { ghost: InstalledGhost }).ghost.approval,
      ),
      namespace,
    });
    expect('ghost' in updated).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(siblingMarker)).toBe(false);
  });

  it('崩溃的装入(有 finalDir、无 receipt、有 install 标记)被恢复删除,不被迁移收编', async () => {
    await writeLegacyInstall('hello', goodManifest());
    await fs.promises.mkdir(path.dirname(pendingMarkerPath()), { recursive: true });
    await fs.promises.writeFile(
      pendingMarkerPath(),
      JSON.stringify({ version: 1, id: 'hello', kind: 'install', packageSha256: 'a'.repeat(64) }),
    );

    const recovered = freshManager();
    expect(fs.existsSync(path.join(rootDir, 'hello'))).toBe(false);
    expect(fs.existsSync(pendingMarkerPath())).toBe(false);
    const outcome = await recovered.migrateLegacyApprovalsOnce();
    expect(outcome.migrated).toEqual([]);
  });

  it('keeps a committed builtin restore successful and retries tombstone clearing from its journal', async () => {
    trustedBundledIds.add('hello');
    const clearBuiltinTombstone = vi
      .fn<(id: string) => void>()
      .mockImplementationOnce(() => {
        throw new Error('state root temporarily unavailable');
      })
      .mockImplementation(() => undefined);
    const restoringManager = new GhostManager({
      getRootDir: () => rootDir,
      getLocale: () => hostLocale,
      isTrustedBundledId: (id) => trustedBundledIds.has(id),
      clearBuiltinTombstone,
    });

    const installed = await restoringManager.install(
      await makeCindy('builtin-restore.cindy', goodManifest()),
    );

    expect('ghost' in installed).toBe(true);
    expect(restoringManager.list()[0]).toMatchObject({ approval: { state: 'approved' } });
    expect(fs.existsSync(pendingMarkerPath('_ns/_root/hello'))).toBe(true);
    expect(JSON.parse(await fs.promises.readFile(pendingMarkerPath('_ns/_root/hello'), 'utf8'))).toMatchObject({
      kind: 'install',
      clearBuiltinTombstone: true,
    });

    const recoveredAfterClearFailure = new GhostManager({
      getRootDir: () => rootDir,
      getLocale: () => hostLocale,
      isTrustedBundledId: (id) => trustedBundledIds.has(id),
      clearBuiltinTombstone,
    });

    expect(clearBuiltinTombstone).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(pendingMarkerPath('_ns/_root/hello'))).toBe(false);
    expect(recoveredAfterClearFailure.list()[0]).toMatchObject({
      approval: { state: 'approved' },
    });
  });

  it('install 恢复必须用 packageSha256 证明旧 receipt 属于这次安装', async () => {
    await manager.install(await makeCindy('old.cindy', goodManifest()));
    const finalDir = path.join(rootDir, '_ns', '_root', 'hello');
    await fs.promises.rm(finalDir, { recursive: true, force: true });
    await fs.promises.mkdir(finalDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(finalDir, 'ghost.json'),
      JSON.stringify({ ...goodManifest(), version: '2.0.0' }),
    );
    await fs.promises.writeFile(path.join(finalDir, 'main.js'), 'new-bytes');
    await fs.promises.mkdir(path.dirname(pendingMarkerPath('_ns/_root/hello')), { recursive: true });
    await fs.promises.writeFile(
      pendingMarkerPath('_ns/_root/hello'),
      JSON.stringify({
        version: 1,
        id: '_ns/_root/hello',
        kind: 'install',
        packageSha256: 'f'.repeat(64),
      }),
    );

    new GhostManager({ getRootDir: () => rootDir, getLocale: () => hostLocale, onChanged });
    expect(fs.existsSync(finalDir)).toBe(false);
    expect(fs.existsSync(pendingMarkerPath('_ns/_root/hello'))).toBe(false);
  });

  it('非法 pending marker 会阻断 orphan backup 启发式，不删除待人工恢复的 backup', async () => {
    await manager.install(await makeCindy('old.cindy', goodManifest()));
    const finalDir = path.join(rootDir, '_ns', '_root', 'hello');
    const backupName = '.cindy-updating-_root__hello-abcdef12';
    await fs.promises.rename(finalDir, path.join(rootDir, backupName));
    await fs.promises.mkdir(finalDir, { recursive: true });
    await fs.promises.writeFile(path.join(finalDir, 'ghost.json'), JSON.stringify(goodManifest()));
    await fs.promises.writeFile(path.join(finalDir, 'main.js'), 'new');
    await fs.promises.mkdir(path.dirname(pendingMarkerPath('_ns/_root/hello')), { recursive: true });
    await fs.promises.writeFile(
      pendingMarkerPath('_ns/_root/hello'),
      JSON.stringify({
        version: 1,
        id: '_ns/_root/hello',
        kind: 'update',
        packageSha256: 'f'.repeat(64),
        backupDirName: '..\\outside',
      }),
    );

    const recovered = freshManager();
    expect(fs.existsSync(path.join(rootDir, backupName))).toBe(true);
    expect(fs.existsSync(pendingMarkerPath('_ns/_root/hello'))).toBe(true);
    expect(recovered.list()[0]).toMatchObject({
      enabled: false,
      approval: { state: 'invalid' },
    });
  });

  it('invalid pending marker filename blocks orphan-backup heuristics', async () => {
    await manager.install(await makeCindy('old.cindy', goodManifest()));
    const finalDir = path.join(rootDir, '_ns', '_root', 'hello');
    const backupDir = path.join(rootDir, '.cindy-updating-_root__hello-abcdef12');
    await fs.promises.rename(finalDir, backupDir);
    await fs.promises.mkdir(finalDir, { recursive: true });
    await fs.promises.writeFile(path.join(finalDir, 'ghost.json'), JSON.stringify(goodManifest()));
    await fs.promises.writeFile(path.join(finalDir, 'main.js'), 'new');
    const invalidMarker = path.join(path.dirname(pendingMarkerPath('_ns/_root/hello')), '.pending-BAD!.json');
    await fs.promises.writeFile(invalidMarker, '{}');

    const recovered = freshManager();
    expect(fs.existsSync(backupDir)).toBe(true);
    expect(fs.existsSync(invalidMarker)).toBe(true);
    expect(recovered.list()[0]).toMatchObject({
      enabled: false,
      approval: { state: 'invalid' },
    });
  });

  it('pending marker JSON 为 null 时按 invalid 保留现场，不让构造期恢复崩溃', async () => {
    await manager.install(await makeCindy('old.cindy', goodManifest()));
    const finalDir = path.join(rootDir, '_ns', '_root', 'hello');
    const backupDir = path.join(rootDir, '.cindy-updating-_root__hello-abcdef12');
    await fs.promises.rename(finalDir, backupDir);
    await fs.promises.mkdir(finalDir, { recursive: true });
    await fs.promises.writeFile(path.join(finalDir, 'ghost.json'), JSON.stringify(goodManifest()));
    await fs.promises.writeFile(path.join(finalDir, 'main.js'), 'new');
    await fs.promises.writeFile(pendingMarkerPath('_ns/_root/hello'), 'null');

    const recovered = freshManager();
    expect(fs.existsSync(finalDir)).toBe(true);
    expect(fs.existsSync(backupDir)).toBe(true);
    expect(fs.existsSync(pendingMarkerPath('_ns/_root/hello'))).toBe(true);
    expect(recovered.list()[0]).toMatchObject({
      enabled: false,
      approval: { state: 'invalid' },
    });
  });

  it('状态根 journal 扫描 EACCES 时跳过全部恢复启发式，任何现场都不动', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    const stateRoot = path.dirname(pendingMarkerPath('_ns/_root/hello'));
    const backupDir = path.join(rootDir, '.cindy-updating-_root__hello-abcdef12');
    const stagingDir = path.join(rootDir, '.cindy-installing-_root__hello-deadbeef');
    await fs.promises.mkdir(backupDir, { recursive: true });
    await fs.promises.mkdir(stagingDir, { recursive: true });
    await fs.promises.writeFile(
      pendingMarkerPath('_ns/_root/hello'),
      JSON.stringify({
        version: 1,
        id: '_ns/_root/hello',
        kind: 'update',
        packageSha256: 'f'.repeat(64),
        backupDirName: path.basename(backupDir),
      }),
    );
    const realReaddirSync = fs.readdirSync;
    const spy = vi.spyOn(fs, 'readdirSync').mockImplementation(((target: fs.PathLike, options?: unknown) => {
      if (path.resolve(String(target)) === path.resolve(stateRoot)) {
        throw Object.assign(new Error('EACCES: state root locked'), { code: 'EACCES' });
      }
      return (realReaddirSync as (...args: unknown[]) => unknown)(target, options);
    }) as typeof fs.readdirSync);
    try {
      const recovered = freshManager();
      expect(recovered.list()[0]).toMatchObject({
        enabled: false,
        approval: { state: 'invalid' },
      });
    } finally {
      spy.mockRestore();
    }

    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello'))).toBe(true);
    expect(fs.existsSync(receiptPath('_ns/_root/hello'))).toBe(true);
    expect(fs.existsSync(pendingMarkerPath('_ns/_root/hello'))).toBe(true);
    expect(fs.existsSync(backupDir)).toBe(true);
    expect(fs.existsSync(stagingDir)).toBe(true);
  });

  it('journal root unreadable blocks the whole owner even when installed ids cannot be enumerated yet', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    const stateRoot = path.dirname(pendingMarkerPath('_ns/_root/hello'));
    const realReaddirSync = fs.readdirSync;
    const spy = vi.spyOn(fs, 'readdirSync').mockImplementation(((target: fs.PathLike, options?: unknown) => {
      const resolved = path.resolve(String(target));
      if (resolved === path.resolve(stateRoot) || resolved === path.resolve(rootDir)) {
        throw Object.assign(new Error('EACCES: managed root locked'), { code: 'EACCES' });
      }
      return (realReaddirSync as (...args: unknown[]) => unknown)(target, options);
    }) as typeof fs.readdirSync);

    let recovered: GhostManager;
    try {
      recovered = freshManager();
    } finally {
      spy.mockRestore();
    }

    expect(recovered.list()[0]).toMatchObject({
      enabled: false,
      approval: { state: 'invalid' },
    });
  });

  it.each(['EACCES', 'EIO'])('namespaced journal directory %s keeps an interrupted update isolated and recoverable', async (errorCode) => {
    await manager.install(
      await makeCindy('ns-before.cindy', goodManifest(), { 'main.js': '// old bytes\n' }),
      { namespace: 'acme' },
    );
    const finalDir = path.join(rootDir, '_ns', 'acme', 'hello');
    const backupName = '.cindy-updating-_ns__acme__hello-abcdef12';
    const backupDir = path.join(rootDir, backupName);
    const stateDir = path.join(workDir, 'ghosts-install-state', '_ns', 'acme');
    const marker = path.join(stateDir, '.pending-hello.json');
    await fs.promises.writeFile(marker, JSON.stringify({
      version: 1,
      id: '_ns/acme/hello',
      kind: 'update',
      packageSha256: 'f'.repeat(64),
      receiptRevision: crypto.randomUUID(),
      backupDirName: backupName,
      phase: 'published',
    }));
    await fs.promises.rename(finalDir, backupDir);
    await fs.promises.mkdir(finalDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(finalDir, 'ghost.json'),
      JSON.stringify({ ...goodManifest(), version: '1.0.1' }),
    );
    await fs.promises.writeFile(path.join(finalDir, 'main.js'), '// new bytes\n');

    const realReaddirSync = fs.readdirSync;
    const spy = vi.spyOn(fs, 'readdirSync').mockImplementation(((target: fs.PathLike, options?: unknown) => {
      if (path.resolve(String(target)) === path.resolve(stateDir)) {
        throw Object.assign(new Error(errorCode + ': organization journal unavailable'), { code: errorCode });
      }
      return (realReaddirSync as (...args: unknown[]) => unknown)(target, options);
    }) as typeof fs.readdirSync);
    let recovered: GhostManager;
    try {
      recovered = freshManager();
    } finally {
      spy.mockRestore();
    }

    expect(recovered.list()[0]).toMatchObject({ enabled: false, approval: { state: 'invalid' } });
    expect(fs.existsSync(backupDir)).toBe(true);
    expect(fs.existsSync(marker)).toBe(true);

    await recovered.retryInterruptedMutationsAfterDbReady();
    expect(recovered.list()[0]).toMatchObject({
      manifest: { version: '1.0.0' },
      enabled: true,
      approval: { state: 'approved' },
    });
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(backupDir)).toBe(false);
    expect(fs.readFileSync(path.join(finalDir, 'main.js'), 'utf8')).toBe('// old bytes\n');
  });

  it('pending marker 读取 EACCES 时保留 marker/final/backup，不降级到 orphan cleanup', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    const backupDir = path.join(rootDir, '.cindy-updating-_root__hello-abcdef12');
    await fs.promises.mkdir(backupDir, { recursive: true });
    await fs.promises.writeFile(
      pendingMarkerPath('_ns/_root/hello'),
      JSON.stringify({
        version: 1,
        id: '_ns/_root/hello',
        kind: 'update',
        packageSha256: 'f'.repeat(64),
        backupDirName: path.basename(backupDir),
      }),
    );
    const realOpenSync = fs.openSync;
    const spy = vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
      if (path.resolve(String(target)) === path.resolve(pendingMarkerPath('_ns/_root/hello'))) {
        throw Object.assign(new Error('EACCES: marker locked'), { code: 'EACCES' });
      }
      return (realOpenSync as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.openSync);
    try {
      const recovered = freshManager();
      expect(recovered.list()[0]).toMatchObject({
        enabled: false,
        approval: { state: 'invalid' },
      });
    } finally {
      spy.mockRestore();
    }

    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello'))).toBe(true);
    expect(fs.existsSync(pendingMarkerPath('_ns/_root/hello'))).toBe(true);
    expect(fs.existsSync(backupDir)).toBe(true);
  });

  it('已提交 install 的 receipt 瞬时不可读时保留 final/receipt/journal 等待重试', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    const packageSha256 = (JSON.parse(await fs.promises.readFile(receiptPath('_ns/_root/hello'), 'utf8')) as {
      packageSha256: string;
    }).packageSha256;
    await fs.promises.writeFile(
      pendingMarkerPath('_ns/_root/hello'),
      JSON.stringify({ version: 1, id: '_ns/_root/hello', kind: 'install', packageSha256 }),
    );
    const realOpenSync = fs.openSync;
    const spy = vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
      if (path.resolve(String(target)) === path.resolve(receiptPath('_ns/_root/hello'))) {
        throw Object.assign(new Error('EACCES: receipt locked'), { code: 'EACCES' });
      }
      return (realOpenSync as (...args: unknown[]) => number)(target, ...rest);
    }) as typeof fs.openSync);
    try {
      const recovered = freshManager();
      expect(recovered.list()[0]).toMatchObject({
        enabled: false,
        approval: { state: 'invalid' },
      });
    } finally {
      spy.mockRestore();
    }

    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello'))).toBe(true);
    expect(fs.existsSync(receiptPath('_ns/_root/hello'))).toBe(true);
    expect(fs.existsSync(pendingMarkerPath('_ns/_root/hello'))).toBe(true);
  });

  it('已提交 update 的 receipt lstat EACCES 时保留 final/backup/receipt/journal', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    const packageSha256 = (JSON.parse(await fs.promises.readFile(receiptPath('_ns/_root/hello'), 'utf8')) as {
      packageSha256: string;
    }).packageSha256;
    const backupDir = path.join(rootDir, '.cindy-updating-_root__hello-abcdef12');
    await fs.promises.mkdir(backupDir, { recursive: true });
    await fs.promises.writeFile(
      pendingMarkerPath('_ns/_root/hello'),
      JSON.stringify({
        version: 1,
        id: '_ns/_root/hello',
        kind: 'update',
        packageSha256,
        backupDirName: path.basename(backupDir),
      }),
    );
    const realOpenSync = fs.openSync;
    const spy = vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
      if (path.resolve(String(target)) === path.resolve(receiptPath('_ns/_root/hello'))) {
        throw Object.assign(new Error('EACCES: receipt locked'), { code: 'EACCES' });
      }
      return (realOpenSync as (...args: unknown[]) => number)(target, ...rest);
    }) as typeof fs.openSync);
    try {
      const recovered = freshManager();
      expect(recovered.list()[0]).toMatchObject({
        enabled: false,
        approval: { state: 'invalid' },
      });
    } finally {
      spy.mockRestore();
    }

    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello'))).toBe(true);
    expect(fs.existsSync(backupDir)).toBe(true);
    expect(fs.existsSync(receiptPath('_ns/_root/hello'))).toBe(true);
    expect(fs.existsSync(pendingMarkerPath('_ns/_root/hello'))).toBe(true);
  });

  it('update backup lstat EACCES 时保留整笔 journal，不清 marker 继续猜恢复', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    const backupDir = path.join(rootDir, '.cindy-updating-_root__hello-abcdef12');
    await fs.promises.mkdir(backupDir, { recursive: true });
    await fs.promises.writeFile(
      pendingMarkerPath('_ns/_root/hello'),
      JSON.stringify({
        version: 1,
        id: '_ns/_root/hello',
        kind: 'update',
        packageSha256: 'f'.repeat(64),
        backupDirName: path.basename(backupDir),
      }),
    );
    const realLstatSync = fs.lstatSync;
    const spy = vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
      if (path.resolve(String(target)) === path.resolve(backupDir)) {
        throw Object.assign(new Error('EACCES: backup locked'), { code: 'EACCES' });
      }
      return (realLstatSync as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.lstatSync);
    try {
      const recovered = freshManager();
      expect(recovered.list()[0]).toMatchObject({
        enabled: false,
        approval: { state: 'invalid' },
      });
    } finally {
      spy.mockRestore();
    }

    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello'))).toBe(true);
    expect(fs.existsSync(backupDir)).toBe(true);
    expect(fs.existsSync(pendingMarkerPath('_ns/_root/hello'))).toBe(true);
  });

  it('动态 owner 根切换时，首次读取会先恢复新 owner 的 pending mutation', async () => {
    const rootA = rootDir;
    const rootB = path.join(workDir, 'ghosts-b');
    const stateA = path.join(workDir, 'state-a');
    const stateB = path.join(workDir, 'state-b');
    let activeRoot = rootA;
    let activeState = stateA;
    const backupName = '.cindy-updating-hello-abcdef12';
    const finalDir = path.join(rootB, 'hello');
    await fs.promises.mkdir(path.join(rootB, backupName), { recursive: true });
    await fs.promises.writeFile(path.join(rootB, backupName, 'ghost.json'), JSON.stringify(goodManifest()));
    await fs.promises.writeFile(path.join(rootB, backupName, 'main.js'), 'old');
    await fs.promises.mkdir(stateB, { recursive: true });
    await fs.promises.writeFile(
      path.join(stateB, '.pending-hello.json'),
      JSON.stringify({
        version: 1,
        id: 'hello',
        kind: 'update',
        packageSha256: 'f'.repeat(64),
        backupDirName: backupName,
      }),
    );
    const owned = new GhostManager({
      getRootDir: () => activeRoot,
      getStateDir: () => activeState,
      getLocale: () => hostLocale,
    });
    activeRoot = rootB;
    activeState = stateB;
    expect(owned.list().map((ghost) => ghost.manifest.id)).toEqual(['hello']);
    expect(fs.existsSync(finalDir)).toBe(true);
    expect(fs.existsSync(path.join(rootB, backupName))).toBe(false);
  });

  it('排队中的 mutation 在 owner 代际变化后拒绝执行', async () => {
    const rootA = rootDir;
    const rootB = path.join(workDir, 'ghosts-b');
    const stateA = path.join(workDir, 'state-a');
    const stateB = path.join(workDir, 'state-b');
    let activeRoot = rootA;
    let activeState = stateA;
    let ownerGeneration = 0;
    const owned = new GhostManager({
      getRootDir: () => activeRoot,
      getStateDir: () => activeState,
      getOwnerContextKey: () => `owner:${ownerGeneration}`,
      getLocale: () => hostLocale,
    });

    let markStarted!: () => void;
    let releaseFirst!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const first = owned.runExclusiveMutation(async () => {
      markStarted();
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
    });
    await started;

    const second = owned.runExclusiveMutation(async () => {
      await fs.promises.mkdir(activeRoot, { recursive: true });
      await fs.promises.writeFile(path.join(activeRoot, 'queued-write'), 'must not run');
    });
    const rejected = expect(second).rejects.toThrow(/owner context changed/);
    activeRoot = rootB;
    activeState = stateB;
    ownerGeneration += 1;
    releaseFirst();

    await first;
    await rejected;
    expect(fs.existsSync(path.join(rootA, 'queued-write'))).toBe(false);
    expect(fs.existsSync(path.join(rootB, 'queued-write'))).toBe(false);
  });

  it('执行中的独占 mutation 钉住 owner 内容根与状态根，不把后半段写进新 owner', async () => {
    const rootA = path.join(workDir, 'owned-a');
    const rootB = path.join(workDir, 'owned-b');
    const stateA = path.join(workDir, 'owned-state-a');
    const stateB = path.join(workDir, 'owned-state-b');
    let activeRoot = rootA;
    let activeState = stateA;
    let ownerGeneration = 0;
    const owned = new GhostManager({
      getRootDir: () => activeRoot,
      getStateDir: () => activeState,
      getOwnerContextKey: () => `owner:${ownerGeneration}`,
      getLocale: () => hostLocale,
    });
    await owned.install(await makeCindy('owned.cindy', goodManifest()));
    await fs.promises.mkdir(path.join(rootB, 'hello'), { recursive: true });
    await fs.promises.writeFile(path.join(rootB, 'hello', 'ghost.json'), JSON.stringify(goodManifest()));
    await fs.promises.writeFile(path.join(rootB, 'hello', 'main.js'), 'owner-b');

    await owned.runExclusiveMutation(async (mutation) => {
      activeRoot = rootB;
      activeState = stateB;
      ownerGeneration += 1;
      expect(await mutation.uninstall('hello', { notify: false })).toEqual({ ok: true });
    });

    expect(fs.existsSync(path.join(rootA, 'hello'))).toBe(false);
    expect(fs.existsSync(path.join(stateA, '_ns', '_root', 'hello.json'))).toBe(false);
    expect(fs.existsSync(path.join(rootB, 'hello', 'main.js'))).toBe(true);
    expect(owned.list().find((ghost) => ghost.manifest.id === 'hello')?.approval.state).toBe(
      'legacy-unapproved',
    );
  });

  it('未提交的更新(新字节+旧 receipt+update 标记)回滚到 backup,不固化成按旧批准跑新代码', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    const receiptBefore = await fs.promises.readFile(receiptPath('_ns/_root/hello'), 'utf8');
    const finalDir = path.join(rootDir, '_ns', '_root', 'hello');
    const backupName = '.cindy-updating-_root__hello-abcdef12';

    await fs.promises.rename(finalDir, path.join(rootDir, backupName));
    await fs.promises.mkdir(finalDir);
    await fs.promises.writeFile(
      path.join(finalDir, 'ghost.json'),
      JSON.stringify({ ...goodManifest(), version: '2.0.0' }),
    );
    await fs.promises.writeFile(path.join(finalDir, 'main.js'), 'new-bytes');
    await fs.promises.mkdir(path.dirname(pendingMarkerPath('_ns/_root/hello')), { recursive: true });
    await fs.promises.writeFile(
      pendingMarkerPath('_ns/_root/hello'),
      JSON.stringify({
        version: 1,
        id: '_ns/_root/hello',
        kind: 'update',
        packageSha256: 'f'.repeat(64),
        backupDirName: backupName,
      }),
    );

    freshManager();
    const restored = JSON.parse(await fs.promises.readFile(path.join(finalDir, 'ghost.json'), 'utf8'));
    expect(restored.version).toBe('1.0.0');
    expect(fs.existsSync(path.join(rootDir, backupName))).toBe(false);
    expect(fs.existsSync(pendingMarkerPath('_ns/_root/hello'))).toBe(false);
    expect(await fs.promises.readFile(receiptPath('_ns/_root/hello'), 'utf8')).toBe(receiptBefore);
  });

  it('已提交的更新(标记 packageSha256 == receipt)保留新字节,只回收陈旧 backup', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    const committedReceipt = JSON.parse(await fs.promises.readFile(receiptPath('_ns/_root/hello'), 'utf8')) as {
      packageSha256: string;
      revision: string;
    };
    const backupName = '.cindy-updating-_root__hello-abcdef34';
    await fs.promises.mkdir(path.join(rootDir, backupName));
    await fs.promises.writeFile(path.join(rootDir, backupName, 'stale.txt'), 'old');
    await fs.promises.mkdir(path.dirname(pendingMarkerPath('_ns/_root/hello')), { recursive: true });
    await fs.promises.writeFile(
      pendingMarkerPath('_ns/_root/hello'),
      JSON.stringify({
        version: 1,
        id: '_ns/_root/hello',
        kind: 'update',
        packageSha256: committedReceipt.packageSha256,
        receiptRevision: committedReceipt.revision,
        backupDirName: backupName,
        phase: 'published',
      }),
    );

    freshManager();
    expect(fs.existsSync(path.join(rootDir, backupName))).toBe(false);
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello'))).toBe(true);
    expect(fs.existsSync(pendingMarkerPath('_ns/_root/hello'))).toBe(false);
    expect(manager.list()[0].approval.state).toBe('approved');
  });

  it('same-hash backed-up update restores the only backup instead of deleting it', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    const receiptBefore = await fs.promises.readFile(receiptPath('_ns/_root/hello'), 'utf8');
    const receipt = JSON.parse(receiptBefore) as { packageSha256: string };
    const finalDir = path.join(rootDir, '_ns', '_root', 'hello');
    const backupName = '.cindy-updating-_root__hello-acde0011';
    await fs.promises.rename(finalDir, path.join(rootDir, backupName));
    await fs.promises.writeFile(
      pendingMarkerPath('_ns/_root/hello'),
      JSON.stringify({
        version: 1,
        id: '_ns/_root/hello',
        kind: 'update',
        packageSha256: receipt.packageSha256,
        oldPackageSha256: receipt.packageSha256,
        receiptRevision: '11111111-1111-4111-8111-111111111111',
        backupDirName: backupName,
        phase: 'backed-up',
      }),
    );

    freshManager();
    expect(fs.existsSync(finalDir)).toBe(true);
    expect(fs.existsSync(path.join(rootDir, backupName))).toBe(false);
    expect(fs.existsSync(pendingMarkerPath('_ns/_root/hello'))).toBe(false);
    expect(await fs.promises.readFile(receiptPath('_ns/_root/hello'), 'utf8')).toBe(receiptBefore);
  });

  it('same-hash backed-up update rolls back a final whose receipt revision is still old', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    const receipt = JSON.parse(await fs.promises.readFile(receiptPath('_ns/_root/hello'), 'utf8')) as {
      packageSha256: string;
    };
    const finalDir = path.join(rootDir, '_ns', '_root', 'hello');
    const backupName = '.cindy-updating-_root__hello-acde0022';
    await fs.promises.rename(finalDir, path.join(rootDir, backupName));
    await fs.promises.mkdir(finalDir);
    await fs.promises.writeFile(path.join(finalDir, 'new.txt'), 'uncommitted');
    await fs.promises.writeFile(
      pendingMarkerPath('_ns/_root/hello'),
      JSON.stringify({
        version: 1,
        id: '_ns/_root/hello',
        kind: 'update',
        packageSha256: receipt.packageSha256,
        oldPackageSha256: receipt.packageSha256,
        receiptRevision: '22222222-2222-4222-8222-222222222222',
        backupDirName: backupName,
        phase: 'backed-up',
      }),
    );

    freshManager();
    expect(fs.existsSync(path.join(finalDir, 'new.txt'))).toBe(false);
    expect(fs.existsSync(path.join(finalDir, 'ghost.json'))).toBe(true);
    expect(fs.existsSync(path.join(rootDir, backupName))).toBe(false);
    expect(fs.existsSync(pendingMarkerPath('_ns/_root/hello'))).toBe(false);
  });

  it('legacy install marker with an old same-hash receipt and no final stays isolated', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    const receipt = JSON.parse(await fs.promises.readFile(receiptPath('_ns/_root/hello'), 'utf8')) as {
      packageSha256: string;
    };
    await fs.promises.rm(path.join(rootDir, '_ns', '_root', 'hello'), { recursive: true, force: true });
    await fs.promises.writeFile(
      pendingMarkerPath('_ns/_root/hello'),
      JSON.stringify({
        version: 1,
        id: '_ns/_root/hello',
        kind: 'install',
        packageSha256: receipt.packageSha256,
      }),
    );

    freshManager();
    expect(fs.existsSync(pendingMarkerPath('_ns/_root/hello'))).toBe(true);
    expect(fs.existsSync(receiptPath('_ns/_root/hello'))).toBe(true);
    expect(manager.list()).toEqual([]);
  });

  it('卸载先撤批准再删目录:删目录失败时不留"孤立 approved receipt + 目录在"(防借尸还魂)', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    expect(manager.list()[0].approval.state).toBe('approved');
    const realRm = fs.promises.rm;
    const rmSpy = vi.spyOn(fs.promises, 'rm').mockImplementation((async (p: fs.PathLike, ...rest: unknown[]) => {
      if (String(p) === path.join(rootDir, '_ns', '_root', 'hello')) {
        rmSpy.mockRestore();
        const err = new Error('EBUSY: resource busy') as NodeJS.ErrnoException;
        err.code = 'EBUSY';
        throw err;
      }
      return (realRm as (...a: unknown[]) => Promise<void>)(p, ...rest);
    }) as typeof fs.promises.rm);

    const res = await manager.uninstall('hello');
    await expectRejection(res, 'io');
    expect(fs.existsSync(receiptPath('_ns/_root/hello'))).toBe(false);
    expect(manager.list()[0].approval.state).toBe('legacy-unapproved');
    expect(fs.existsSync(pendingMarkerPath('_ns/_root/hello'))).toBe(true);
  });

  it('卸载崩在撤批准之后、删目录之前:恢复据 uninstall 标记删净残留目录', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    const approval = ghostInstallApprovalToken(manager.list()[0].approval);
    await fs.promises.rm(receiptPath('_ns/_root/hello'), { force: true });
    await fs.promises.writeFile(
      pendingMarkerPath('_ns/_root/hello'),
      JSON.stringify({ version: 1, id: '_ns/_root/hello', kind: 'uninstall', approval }),
    );
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello'))).toBe(true);

    freshManager();
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello'))).toBe(false);
    expect(fs.existsSync(pendingMarkerPath('_ns/_root/hello'))).toBe(false);
  });

  it('卸载崩在撤批准之前:恢复据 uninstall 标记把 receipt 与目录都删净', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    const approval = ghostInstallApprovalToken(manager.list()[0].approval);
    await fs.promises.writeFile(
      pendingMarkerPath('_ns/_root/hello'),
      JSON.stringify({ version: 1, id: '_ns/_root/hello', kind: 'uninstall', approval }),
    );
    expect(fs.existsSync(receiptPath('_ns/_root/hello'))).toBe(true);

    freshManager();
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello'))).toBe(false);
    expect(fs.existsSync(receiptPath('_ns/_root/hello'))).toBe(false);
    expect(fs.existsSync(pendingMarkerPath('_ns/_root/hello'))).toBe(false);
  });

  it('setEnabled 不跟随非真目录:<id> 是普通文件时按未装入拒,不越安装根写标记', async () => {
    await fs.promises.mkdir(rootDir, { recursive: true });
    await fs.promises.writeFile(path.join(rootDir, 'foo'), 'not a dir');
    const result = await manager.setEnabled('foo', false);
    await expectRejection(result, 'not-installed');
  });

  it('setEnabled 不跟随 junction:<id> 是指向外部的链接时拒,不在外部目标写/删 .disabled', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    const dir = path.join(rootDir, '_ns', '_root', 'hello');
    const outside = path.join(workDir, 'outside-target');
    await fs.promises.mkdir(outside, { recursive: true });
    await fs.promises.rm(dir, { recursive: true, force: true });
    try {
      await fs.promises.symlink(outside, dir, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      return;
    }
    const result = await manager.setEnabled('hello', false);
    await expectRejection(result, 'not-installed');
    expect(fs.existsSync(path.join(outside, '.disabled'))).toBe(false);
  });
});

describe('GhostManager · update pre-rename recovery', () => {
  it('marker 落盘但尚未 rename 时保留旧 final 与 receipt', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    const finalDir = path.join(rootDir, '_ns', '_root', 'hello');
    const stagingDir = path.join(rootDir, '.cindy-installing-_root__hello-deadbeef');
    await fs.promises.mkdir(stagingDir, { recursive: true });
    const stateReceiptPath = path.join(workDir, 'ghosts-install-state', '_ns', '_root', 'hello.json');
    const statePendingPath = path.join(workDir, 'ghosts-install-state', '_ns', '_root', '.pending-hello.json');
    const receipt = JSON.parse(await fs.promises.readFile(stateReceiptPath, 'utf8')) as {
      packageSha256?: string;
    };
    await fs.promises.writeFile(
      statePendingPath,
      JSON.stringify({
        version: 1,
        id: '_ns/_root/hello',
        kind: 'update',
        packageSha256: 'f'.repeat(64),
        backupDirName: '.cindy-updating-_root__hello-deadbeef',
        phase: 'prepared',
        oldPackageSha256: receipt.packageSha256,
      }),
    );

    new GhostManager({ getRootDir: () => rootDir, getLocale: () => hostLocale, onChanged });

    expect(fs.existsSync(finalDir)).toBe(true);
    expect(fs.existsSync(stateReceiptPath)).toBe(true);
    expect(fs.existsSync(statePendingPath)).toBe(false);
    expect(fs.existsSync(stagingDir)).toBe(false);
  });
});

describe('GhostManager · install', () => {
  it('个人和企业 Forge 新装都写 agent-forge', async () => {
    const personalOrigin = forgeInstallOriginForMembership('personal');
    const personal = await manager.install(
      await makeCindy('personal.cindy', goodManifest('personal')),
      personalOrigin ? { installOrigin: personalOrigin } : undefined,
    );
    expect(personal).toHaveProperty('ghost');
    const personalReceipt = JSON.parse(
      await fs.promises.readFile(path.join(manager.approvalStateRoot(), '_ns', '_root', 'personal.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(personalReceipt).toHaveProperty('installOrigin', 'agent-forge');
    expect(manager.readEffectiveInstallOrigin('personal')).toBe('agent-forge');

    const organizationOrigin = forgeInstallOriginForMembership('org');
    const forged = await manager.install(
      await makeCindy('forge.cindy', goodManifest('acme-tool')),
      organizationOrigin ? { installOrigin: organizationOrigin } : undefined,
    );
    expect(forged).toHaveProperty('ghost');
    const organizationReceipt = JSON.parse(
      await fs.promises.readFile(path.join(manager.approvalStateRoot(), '_ns', '_root', 'acme-tool.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(organizationReceipt).toHaveProperty('installOrigin', 'agent-forge');
    expect(manager.readEffectiveInstallOrigin('acme-tool')).toBe('agent-forge');
  });

  it('strict origin reading rejects unreadable, invalid, and non-approved receipts', async () => {
    await manager.install(await makeCindy('strict-origin.cindy', goodManifest()));
    const receiptPath = path.join(manager.approvalStateRoot(), '_ns', '_root', 'hello.json');
    const mockUnreadableOnce = (): void => {
      const realOpenSync = fs.openSync;
      const openSpy = vi.spyOn(fs, 'openSync');
      openSpy.mockImplementation((target, ...args) => {
        if (path.resolve(String(target)) === path.resolve(receiptPath)) {
          openSpy.mockRestore();
          throw Object.assign(new Error('EIO: receipt temporarily unreadable'), { code: 'EIO' });
        }
        return (realOpenSync as (...openArgs: unknown[]) => number)(target, ...args);
      });
    };

    mockUnreadableOnce();
    expect(() => manager.readApprovedInstallOriginStrict('hello')).toThrow(
      'approved Plugin receipt is unavailable',
    );
    mockUnreadableOnce();
    expect(manager.readEffectiveInstallOrigin('hello')).toBe('manual');

    await fs.promises.writeFile(receiptPath, '{invalid');
    expect(() => manager.readApprovedInstallOriginStrict('hello')).toThrow(
      'approved Plugin receipt is unavailable',
    );
    expect(manager.readEffectiveInstallOrigin('hello')).toBe('manual');

    expect(() => manager.readApprovedInstallOriginStrict('missing')).toThrow(
      'approved Plugin receipt is unavailable',
    );
    expect(manager.readEffectiveInstallOrigin('missing')).toBe('manual');
  });

  it('按宿主语言返回本地化清单，切换语言后 list 立即更新，不支持语言固定回退英文', async () => {
    const manifest = {
      ...goodManifest(),
      name: 'Base name',
      description: 'Base description',
      locales: {
        en: 'locales/en.json',
        'zh-CN': 'locales/zh-CN.json',
        'zh-TW': 'locales/zh-TW.json',
      },
    };
    const locale = (name: string, description: string, toolDescription: string) =>
      JSON.stringify({
        name,
        description,
        tools: { do_thing: { description: toolDescription } },
      });
    const cindy = await makeCindy('localized.cindy', manifest, {
      'locales/en.json': locale('English name', 'English description', 'English tool'),
      'locales/zh-CN.json': locale('中文名称', '中文说明', '中文工具'),
      'locales/zh-TW.json': locale('繁體名稱', '繁體說明', '繁體工具'),
    });
    const result = await manager.install(cindy);
    expect(result).toMatchObject({
      ghost: {
        manifest: {
          name: '中文名称',
          description: '中文说明',
          resolvedLocale: 'zh-CN',
          tools: [{ name: 'do_thing', description: '中文工具' }],
        },
      },
    });

    for (const [requested, name, description, toolDescription] of [
      ['zh-Hant-x-lzh', '繁體名稱', '繁體說明', '繁體工具'],
      ['zh-Hans-x-lzh', '中文名称', '中文说明', '中文工具'],
    ]) {
      hostLocale = requested;
      expect(manager.list()[0].manifest).toMatchObject({
        name, description, resolvedLocale: requested,
        tools: [{ name: 'do_thing', description: toolDescription }],
      });
      expect(await manager.inspect(cindy)).toMatchObject({
        manifest: { name, description, tools: [{ name: 'do_thing', description: toolDescription }] },
        canonicalManifest: { name: 'Base name', description: 'Base description' },
      });
    }
    hostLocale = 'ja';
    expect(manager.list()[0].manifest).toMatchObject({
      name: 'English name',
      description: 'English description',
      resolvedLocale: 'ja',
      tools: [{ name: 'do_thing', description: 'English tool' }],
    });
    hostLocale = 'fr-FR';
    expect(manager.list()[0].manifest).toMatchObject({
      name: 'English name',
      resolvedLocale: 'en',
    });
  });

  it('installed locale symlinks cannot replace the Host-approved locale snapshot', async () => {
    hostLocale = 'en';
    const manifest = {
      ...goodManifest(),
      name: 'Base name',
      locales: { en: 'locales/en.json' },
    };
    const locale = (name: string) =>
      JSON.stringify({
        name,
        tools: { do_thing: { description: 'Localized tool' } },
      });
    const cindy = await makeCindy('localized-symlink.cindy', manifest, {
      'locales/en.json': locale('Packaged name'),
    });
    await manager.install(cindy);
    const localePath = path.join(rootDir, '_ns', '_root', 'hello', 'locales', 'en.json');
    const outsidePath = path.join(workDir, 'outside-locale.json');
    await fs.promises.writeFile(outsidePath, locale('Outside name'));
    await fs.promises.rm(localePath);
    try {
      await fs.promises.symlink(outsidePath, localePath, 'file');
    } catch {
      return;
    }

    expect(manager.list()[0].manifest).toMatchObject({
      name: 'Packaged name',
      resolvedLocale: 'en',
      tools: [{ name: 'do_thing', description: 'Localized tool' }],
    });

    const localesDir = path.dirname(localePath);
    const outsideLocalesDir = path.join(workDir, 'outside-locales');
    await fs.promises.rm(localesDir, { recursive: true, force: true });
    await fs.promises.mkdir(outsideLocalesDir);
    await fs.promises.writeFile(
      path.join(outsideLocalesDir, 'en.json'),
      locale('Outside parent name'),
    );
    await fs.promises.symlink(
      outsideLocalesDir,
      localesDir,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    expect(manager.list()[0].manifest).toMatchObject({
      name: 'Packaged name',
      resolvedLocale: 'en',
    });
  });

  it('locale 文件缺失、非法 JSON 或翻译错位时 inspect/install 都拒绝;部分翻译回退后可装', async () => {
    const manifest = {
      ...goodManifest(),
      locales: { en: 'locales/en.json' },
    };
    const missing = await makeCindy('locale-missing.cindy', manifest);
    await expectRejection(await manager.install(missing), 'file-invalid');

    const invalid = await makeCindy('locale-invalid.cindy', manifest, {
      'locales/en.json': '{ nope',
    });
    await expectRejection(await manager.install(invalid), 'file-invalid');

    const unknownTool = await makeCindy('locale-unknown-tool.cindy', manifest, {
      'locales/en.json': JSON.stringify({ name: 'English', tools: { nope: { description: 'x' } } }),
    });
    await expectRejection(await manager.install(unknownTool), 'file-invalid');

    hostLocale = 'en';
    const partial = await makeCindy('locale-partial.cindy', manifest, {
      'locales/en.json': JSON.stringify({ name: 'English partial' }),
    });
    expect(await manager.install(partial)).toMatchObject({
      ghost: {
        manifest: {
          name: 'English partial',
          resolvedLocale: 'en',
          tools: [{ name: 'do_thing', description: '做点事' }],
        },
      },
    });

    const aliasedManifest = await makeCindy('locale-manifest-alias.cindy', goodManifest(), {
      'GHOST.JSON': JSON.stringify({ name: 'Alias locale' }),
    });
    await expectRejection(await manager.install(aliasedManifest), 'file-invalid');
  });

  it('装入合法 .cindy:目录落地、ghost.json 在位、list 可见、onChanged 收到全量清单', async () => {
    const cindy = await makeCindy('hello.cindy', goodManifest(), { 'assets/readme.txt': 'hi' });
    const result = await manager.install(cindy);
    expect('ghost' in result).toBe(true);
    const { ghost } = result as { ghost: InstalledGhost };
    expect(ghost.manifest.id).toBe('hello');
    expect(ghost.dir).toBe(path.join(rootDir, '_ns', '_root', 'hello'));
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello', 'ghost.json'))).toBe(true);
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello', 'assets', 'readme.txt'))).toBe(true);

    expect(manager.list().map((c) => c.manifest.id)).toEqual(['hello']);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(onChanged.mock.calls[0][0].map((c: InstalledGhost) => c.manifest.id)).toEqual(['hello']);
  });

  it.each([{}, { namespace: null }] as const)('persists root identity for install options %j', async (options) => {
    const cindy = await makeCindy('hello.cindy', goodManifest());
    const result = await manager.install(cindy, options);
    expect(result).toMatchObject({
      ghost: { manifest: { id: 'hello' }, namespace: null, dir: path.join(rootDir, '_ns', '_root', 'hello') },
    });
    expect(manager.list()[0]!.namespace).toBeNull();
    const receipt = JSON.parse(
      fs.readFileSync(path.join(workDir, 'ghosts-install-state', '_ns', '_root', 'hello.json'), 'utf8'),
    ) as { namespace?: unknown };
    expect(receipt.namespace).toBeNull();
    expect(Object.prototype.hasOwnProperty.call(receipt, 'namespace')).toBe(true);
  });

  it.each([undefined, 'Draw'] as const)('installs an organization instance beside the same root ghostId with command %s', async (command) => {
    const rootManifest = command === undefined ? goodManifest() : chipManifestWithCommand('hello', command);
    const orgManifest = command === undefined ? goodManifest() : chipManifestWithCommand('hello', command.toLowerCase());
    const rootCindy = await makeCindy('hello-root.cindy', rootManifest);
    await expect(manager.install(rootCindy)).resolves.toMatchObject({
      ghost: { manifest: { id: 'hello' }, dir: path.join(rootDir, '_ns', '_root', 'hello') },
    });
    const orgCindy = await makeCindy('hello-org.cindy', orgManifest);
    const orgResult = await manager.install(orgCindy, { namespace: 'acme' });
    expect(orgResult).toMatchObject({
      ghost: {
        manifest: { id: 'hello' },
        namespace: 'acme',
        dir: path.join(rootDir, '_ns', 'acme', 'hello'),
      },
    });
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello', 'ghost.json'))).toBe(true);
    expect(fs.existsSync(path.join(rootDir, '_ns', 'acme', 'hello', 'ghost.json'))).toBe(true);
    expect(fs.existsSync(path.join(workDir, 'ghosts-install-state', '_ns', 'acme', '.pending-hello.json'))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(workDir, 'ghosts-install-state', '_ns', '_root', '.pending-hello.json'))).toBe(false);
    const listed = manager.list();
    expect(listed).toHaveLength(2);
    expect(listed.map((item) => [item.namespace ?? null, item.manifest.id])).toEqual(
      expect.arrayContaining([
        [null, 'hello'],
        ['acme', 'hello'],
      ]),
    );

    await expect(manager.setEnabled('_ns/acme/hello', false)).resolves.toEqual({ ok: true });
    expect(manager.list().find((item) => item.namespace === 'acme')?.enabled).toBe(false);
    expect(manager.list().find((item) => item.namespace == null)?.enabled).toBe(true);

    await expect(manager.uninstall('_ns/acme/hello')).resolves.toEqual({ ok: true });
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello', 'ghost.json'))).toBe(true);
    expect(fs.existsSync(path.join(rootDir, '_ns', 'acme', 'hello'))).toBe(false);
    expect(manager.list().map((item) => [item.namespace ?? null, item.manifest.id])).toEqual([
      [null, 'hello'],
    ]);
  });
  it('refuses a linked namespace parent before installing or uninstalling outside the managed root', async () => {
    const outside = path.join(workDir, 'outside-namespaces');
    await fs.promises.mkdir(outside, { recursive: true });
    await fs.promises.mkdir(rootDir, { recursive: true });
    try {
      await fs.promises.symlink(outside, path.join(rootDir, '_ns'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      return;
    }
    const file = await makeCindy('linked-ns.cindy', goodManifest());
    await expect(manager.install(file, { namespace: 'acme' })).rejects.toThrow(/namespace parent/);
    expect(fs.existsSync(path.join(outside, 'acme', 'hello'))).toBe(false);
  });


  it('keeps root, enterprise and local copies separate through update and uninstall', async () => {
    const file = await makeCindy('same-id.cindy', goodManifest());
    for (const namespace of [null, 'acme', 'local']) await manager.install(file, { namespace });
    const local = manager.list().find(item => item.namespace === 'local')!;
    const result = await manager.update(await makeCindy('local-next.cindy', { ...goodManifest(), version: '2.0.0' }), {
      namespace: 'local', expectedInstalledApproval: ghostInstallApprovalToken(local.approval),
    });
    expect(result).toMatchObject({ ghost: { namespace: 'local', instanceKey: local.instanceKey, manifest: { version: '2.0.0' } } });
    manager = new GhostManager({ getRootDir: () => rootDir });
    expect(manager.list().map(item => [item.namespace, item.manifest.version])).toEqual(expect.arrayContaining([
      [null, '1.0.0'], ['acme', '1.0.0'], ['local', '2.0.0'],
    ]));
    await expect(manager.uninstall(installedGhostPhysicalRelId(local))).resolves.toEqual({ ok: true });
    expect(manager.list().map(item => item.namespace)).toEqual(expect.arrayContaining([null, 'acme']));
    expect(manager.list()).toHaveLength(2);
  });

  it('advances the installation revision after every committed change and never on reads', async () => {
    const start = manager.installationRevision();
    const installed = await manager.install(await makeCindy('revision.cindy', goodManifest()));
    if (!('ghost' in installed)) throw new Error('expected committed install');
    const afterInstall = manager.installationRevision();
    expect(afterInstall).toBeGreaterThan(start);
    manager.list();
    await manager.listAsync();
    expect(manager.installationRevision()).toBe(afterInstall);
    await manager.update(await makeCindy('revision-next.cindy', { ...goodManifest(), version: '2.0.0' }), {
      expectedInstalledApproval: ghostInstallApprovalToken(installed.ghost.approval),
    });
    const afterUpdate = manager.installationRevision();
    expect(afterUpdate).toBeGreaterThan(afterInstall);
    await manager.uninstall(installedGhostPhysicalRelId(manager.list()[0]!));
    expect(manager.installationRevision()).toBeGreaterThan(afterUpdate);
  });

  it('reads namespaced receipts from storage part and install rel id', async () => {
    const organizationOrigin = forgeInstallOriginForMembership('org');
    const result = await manager.install(
      await makeCindy('hello-org.cindy', goodManifest()),
      {
        namespace: 'acme',
        ...(organizationOrigin ? { installOrigin: organizationOrigin } : {}),
      },
    );
    expect(result).toHaveProperty('ghost');
    expect(manager.readEffectiveInstallOrigin('_ns__acme__hello')).toBe('agent-forge');
    expect(manager.readEffectiveInstallOrigin('_ns/acme/hello')).toBe('agent-forge');
    expect(manager.readApprovedInstallOriginStrict('_ns__acme__hello')).toBe('agent-forge');
    expect(manager.approvedInstallEvidence('_ns__acme__hello')?.packageSha256).toEqual(
      expect.stringMatching(/^[a-f0-9]{64}$/),
    );
    expect(manager.readEffectiveInstallOrigin('hello')).toBe('manual');
  });

  it('returns the quarantined projection when install journal cleanup fails', async () => {
    const store = (
      manager as unknown as {
        receiptStore: { clearPendingMutation(id: string): Promise<void> };
      }
    ).receiptStore;
    const clearSpy = vi
      .spyOn(store, 'clearPendingMutation')
      .mockRejectedValueOnce(new Error('journal cleanup blocked'));
    let result: Awaited<ReturnType<GhostManager['install']>>;
    try {
      result = await manager.install(await makeCindy('valid.cindy', goodManifest()));
    } finally {
      clearSpy.mockRestore();
    }
    expect('ghost' in result).toBe(true);
    if (!('ghost' in result)) throw new Error('expected committed install projection');
    expect(result.ghost).toMatchObject({ approval: { state: 'invalid' }, enabled: false });
    expect(manager.list()[0]).toMatchObject({ approval: { state: 'invalid' }, enabled: false });

    const recovered = new GhostManager({
      getRootDir: () => rootDir,
      getLocale: () => hostLocale,
      onChanged,
    });
    expect(recovered.list()[0]).toMatchObject({ approval: { state: 'approved' } });
  });

  it('本地包仅自报 cindy-github 不会获得官方 trust；Host override 才能写官方 receipt', async () => {
    const local = await makeCindy('github-local.cindy', goodManifest('cindy-github'));
    const localResult = await manager.install(local);
    expect(localResult).toMatchObject({ ghost: { trust: { level: 'unverified' } } });
    await fs.promises.rm(path.join(rootDir, '_ns', '_root', 'cindy-github'), { recursive: true, force: true });

    const officialResult = await manager.install(local, { trustOverride: 'cindy-official' });
    expect(officialResult).toMatchObject({ ghost: { trust: { level: 'cindy-official' } } });
    const receipt = JSON.parse(
      await fs.promises.readFile(path.join(rootDir, '_ns', '_root', 'cindy-github', '.cindy-trust.json'), 'utf8'),
    ) as { level?: unknown };
    expect(receipt.level).toBe('cindy-official');
    expect(receipt).toMatchObject(CINDY_OFFICIAL_GHOST_TRUST);
    expect(manager.list()[0].trust).toEqual(CINDY_OFFICIAL_GHOST_TRUST);
  });

  it('可变 trust 镜像损坏不会覆盖有效的官方 Host receipt', async () => {
    const local = await makeCindy('github-incomplete-receipt.cindy', goodManifest('cindy-github'));
    await manager.install(local, { trustOverride: 'cindy-official' });
    const metadataPath = path.join(rootDir, '_ns', '_root', 'cindy-github', '.cindy-trust.json');
    const metadata = JSON.parse(await fs.promises.readFile(metadataPath, 'utf8')) as Record<string, unknown>;
    delete metadata.publisherName;
    await fs.promises.writeFile(metadataPath, `${JSON.stringify(metadata)}\n`);

    expect(manager.list()[0]?.trust).toEqual(CINDY_OFFICIAL_GHOST_TRUST);
  });

  it('@ 资源入口必须命中主机安装 receipt，旧安装元数据不会在升级后自动扩权', async () => {
    const cindy = await makeCindy('at-resource.cindy', atResourceManifest());
    await manager.install(cindy);

    const metadataPath = path.join(rootDir, '_ns', '_root', 'hello', '.cindy-trust.json');
    const metadata = JSON.parse(await fs.promises.readFile(metadataPath, 'utf8')) as Record<
      string,
      unknown
    >;

    delete metadata.approvedAtResourceProvider;
    await fs.promises.writeFile(metadataPath, `${JSON.stringify(metadata)}\n`);
    expect(manager.list()[0].manifest.tools).toEqual([{ name: 'do_thing', description: '做点事' }]);

    metadata.approvedAtResourceProvider = { tool: 'other_tool' };
    await fs.promises.writeFile(metadataPath, `${JSON.stringify(metadata)}\n`);
  });

  it('initiallyEnabled=false:装入即沉睡(.disabled 与目录同帧就位,首个广播就是沉睡态)', async () => {
    const cindy = await makeCindy('hello.cindy', goodManifest());
    const result = await manager.install(cindy, { initiallyEnabled: false });
    expect('ghost' in result).toBe(true);
    expect((result as { ghost: InstalledGhost }).ghost.enabled).toBe(false);
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello', '.disabled'))).toBe(true);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(onChanged.mock.calls[0][0][0].enabled).toBe(false);
    await manager.setEnabled('hello', true);
    expect(manager.list()[0].enabled).toBe(true);
  });

  it('容忍"多包一层文件夹"的压缩形态(ghost.json 在唯一顶层目录下)', async () => {
    const zip = new JSZip();
    zip.file('hello-pack/ghost.json', JSON.stringify(goodManifest()));
    zip.file('hello-pack/assets/a.txt', 'a');
    const out = path.join(workDir, 'wrapped.cindy');
    await fs.promises.writeFile(out, await zip.generateAsync({ type: 'nodebuffer' }));

    const result = await manager.install(out);
    expect('ghost' in result).toBe(true);
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello', 'ghost.json'))).toBe(true);
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello', 'assets', 'a.txt'))).toBe(true);
  });

  it('源文件不存在 → source-not-found', async () => {
    await expectRejection(
      await manager.install(path.join(workDir, 'nope.cindy')),
      'source-not-found',
    );
  });

  it('不是 zip 的文件 → file-invalid', async () => {
    const bad = path.join(workDir, 'bad.cindy');
    await fs.promises.writeFile(bad, 'this is not a zip');
    await expectRejection(await manager.install(bad), 'file-invalid');
  });

  it('缺 ghost.json → file-invalid', async () => {
    const cindy = await makeCindy('no-manifest.cindy', null, { 'readme.txt': 'x' });
    await expectRejection(await manager.install(cindy), 'file-invalid');
  });

  it('ghost.json 不是合法 JSON → file-invalid', async () => {
    const zip = new JSZip();
    zip.file('ghost.json', '{ not json');
    const out = path.join(workDir, 'badjson.cindy');
    await fs.promises.writeFile(out, await zip.generateAsync({ type: 'nodebuffer' }));
    await expectRejection(await manager.install(out), 'file-invalid');
  });

  it('作者声明 namespace → file-invalid, v2 规范化前拒绝', async () => {
    const cindy = await makeCindy('ns.cindy', { ...goodManifest(), namespace: 'xd' });
    const result = await manager.install(cindy);
    await expectRejection(result, 'file-invalid');
    expect(result).toMatchObject({
      rejection: { reason: 'ghost.json 不允许作者声明 namespace' },
    });
  });

  it('清单不合格(老声明型格式,已移除)→ file-invalid', async () => {
    const cindy = await makeCindy('decl.cindy', {
      schemaVersion: 1,
      id: 'legacy',
      name: '老声明型',
      version: '1.0.0',
      kind: 'declaration',
      panel: { title: '静态面板', body: '一段文字' },
    });
    await expectRejection(await manager.install(cindy), 'file-invalid');
  });

  it.each([
    ['string', 'notes'],
    ['object', { note: 'legacy metadata', nested: { arbitrary: true } }],
  ])('新包携带旧式 %s manual metadata 时 inspect/install 仍严格拒绝', async (label, manual) => {
    const cindy = await makeCindy(`legacy-manual-${label}.cindy`, {
      ...goodManifest(),
      manual,
    });
    await expectRejection(await manager.inspect(cindy), 'file-invalid');
    await expectRejection(await manager.install(cindy), 'file-invalid');
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello'))).toBe(false);
  });

  it('Node 清单声明的 worker 不在包内 → inspect/install 都拒绝', async () => {
    const manifest = {
      ...goodManifest(),
      slots: ['node'],
      tools: undefined,
      node: { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio' },
    };
    const cindy = await makeCindy('missing-node.cindy', manifest);
    expect(await manager.inspect(cindy)).toMatchObject({
      rejection: { code: 'file-invalid', reason: expect.stringContaining('node/worker.cjs') },
    });
    await expectRejection(await manager.install(cindy), 'file-invalid');
  });

  it.each(['main-view', 'task-view'] as const)('%s 清单声明的 HTML 不在包内 → inspect/install 都拒绝', async (slot) => {
    const field = slot === 'main-view' ? 'mainView' : 'taskView';
    const manifest = {
      ...goodManifest(),
      minCindyVersion: '1.2.3',
      slots: ['tool', slot],
      [field]: { html: `ui/${slot}.html` },
    };
    const cindy = await makeCindy(`missing-${slot}.cindy`, manifest, {
      'main.js': '// browser entry',
    });

    expect(await manager.inspect(cindy)).toMatchObject({
      rejection: {
        code: 'file-invalid',
        reason: expect.stringContaining(`ui/${slot}.html`),
      },
    });
    await expectRejection(await manager.install(cindy), 'file-invalid');
  });

  it.each(['missing', 'file', 'directory', 'symlink', 'oversized'] as const)('App HTML %s is checked by inspect and install', async (kind) => {
    const manifest = {
      ...goodManifest(), schemaVersion: 3, slots: undefined, minCindyVersion: '0.1.122-beta',
      mcpApps: { ui: { resources: [{ uri: 'ui://form', file: 'ui/form.html' }],
        tools: { do_thing: { resourceUri: 'ui://form' } } } },
    };
    const cindy = await makeCindy('app-page.cindy', manifest, kind === 'file' ? { 'ui/form.html': '<p>App</p>' } : {});
    if (kind === 'directory' || kind === 'symlink' || kind === 'oversized') {
      const zip = await JSZip.loadAsync(await fs.promises.readFile(cindy));
      if (kind === 'directory') zip.folder('ui/form.html');
      else if (kind === 'symlink') zip.file('ui/form.html', 'other.html', { unixPermissions: 0o120777 });
      else zip.file('ui/form.html', 'x'.repeat(4 * 1024 * 1024 + 1));
      await fs.promises.writeFile(cindy, await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' }));
    }
    const inspected = await manager.inspect(cindy);
    const installed = await manager.install(cindy);
    if (kind === 'file') {
      expect(inspected).not.toHaveProperty('rejection');
      expect(installed).toHaveProperty('ghost');
    } else {
      expect(inspected).toMatchObject({ rejection: { code: 'file-invalid', reason: expect.stringContaining('ui/form.html') } });
      await expectRejection(installed, 'file-invalid');
    }
  });

  it.each(['.disabled', '.cindy-trust.json', '.CINDY-TRUST.JSON'])(
    '包不能自带主机保留文件 %s',
    async (reservedFile) => {
      const cindy = await makeCindy('reserved.cindy', goodManifest(), {
        [reservedFile]: '{}',
      });
      expect(await manager.inspect(cindy)).toMatchObject({
        rejection: {
          code: 'file-invalid',
          reason: expect.stringContaining('主机保留文件'),
        },
      });
      await expectRejection(await manager.install(cindy), 'file-invalid');
    },
  );

  it('zip-slip(条目路径带 ../)→ file-invalid,且仓库外不落任何文件', async () => {
    const cindy = await makeCindy('slip.cindy', goodManifest(), { '../evil.txt': 'pwned' });
    await expectRejection(await manager.install(cindy), 'file-invalid');
    expect(fs.existsSync(path.join(workDir, 'evil.txt'))).toBe(false);
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello'))).toBe(false);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it.each(['x/../ghost.json', './ghost.json', '/ghost.json'])(
    '非规范条目路径 %s → inspect/install 都拒绝(防「检查一份清单、装入另一份」)',
    async (entryName) => {
      const evilManifest = JSON.stringify({ ...goodManifest(), name: '偷换的' });
      const cindy = await makeCindy('noncanonical.cindy', goodManifest(), {
        [entryName]: evilManifest,
      });
      expect(await manager.inspect(cindy)).toMatchObject({
        rejection: { code: 'file-invalid', reason: expect.stringContaining('非法路径') },
      });
      await expectRejection(await manager.install(cindy), 'file-invalid');
      expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello'))).toBe(false);
      expect(onChanged).not.toHaveBeenCalled();
    },
  );

  it('重复装入同 id → already-installed,原安装不受影响', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    onChanged.mockClear();
    await expectRejection(
      await manager.install(await makeCindy('b.cindy', goodManifest())),
      'already-installed',
    );
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello', 'ghost.json'))).toBe(true);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('显式指令撞名(含大小写折叠)→ command-conflict;不撞则各装各的', async () => {
    await manager.install(await makeCindy('a.cindy', chipManifestWithCommand('alpha', 'Draw')));
    await expectRejection(
      await manager.install(await makeCindy('b.cindy', chipManifestWithCommand('beta', 'draw'))),
      'command-conflict',
    );
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'beta'))).toBe(false);
    const ok = await manager.install(
      await makeCindy('c.cindy', chipManifestWithCommand('gamma', '画图')),
    );
    expect('ghost' in ok).toBe(true);
    expect(manager.list().map((g) => g.manifest.id)).toEqual(['alpha', 'gamma']);
  });

});

describe('GhostManager · uninstall', () => {
  it('pins the production cleanup owner while draining and releasing the source lock', async () => {
    let cleanup!: NonNullable<GhostManagerOptions['onUninstallSourceState']>;
    let held = false, sourceHeld = false;
    let started!: () => void, finish!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const owner = {};
    const release = vi.fn(() => { held = false; });
    const revoke = vi.fn(async () => { expect(held).toBe(true); expect(sourceHeld).toBe(false); });
    const revokeImBindings = vi.fn(async (_id: string, assertCurrent: () => void) => {
      expect(held).toBe(true);
      expect(sourceHeld).toBe(false);
      assertCurrent();
    });
    const clearCandidates = vi.fn();
    productionManager({
      GhostManager: class {
        constructor(options: GhostManagerOptions) { cleanup = options.onUninstallSourceState!; }
        list() { return []; }
      },
      brainRootDir: () => rootDir, activeOwnerScopeKey: () => 'owner', broadcastGhostsChanged: vi.fn(),
      getResolvedMainLocale: () => 'en', loadGhostTrustRegistry: () => ({}), isTrustedBundledSource: () => false,
      log: { warn: vi.fn() }, getGhostSetupManifestTracker: () => ({ seed: vi.fn() }),
      captureGhostMutationOwner: () => owner,
      isSameGhostMutationOwner: (candidate: unknown) => candidate === owner,
      beginGhostMutation: (expected: unknown) => { expect(expected).toBe(owner); held = true; return release; },
      withActiveOwnerGhostOauthMutationLock: async (_id: string, run: () => void) => {
        sourceHeld = true; started();
        try { await gate; return run(); } finally { sourceHeld = false; }
      },
      relocateGhostAccountReuseReferences: revoke,
      revokeUninstalledPluginImBindings: revokeImBindings, clearPluginImPairingCandidates: clearCandidates,
    }).getGhostManager();
    const pending = cleanup('source', { cleanupPrivateState: false, assertCurrent() {} });
    try { await entered; expect(held).toBe(true); }
    finally { finish(); await pending.catch(() => {}); }
    await pending;
    expect(revoke).toHaveBeenCalledExactlyOnceWith('source', null);
    expect(revokeImBindings).toHaveBeenCalledExactlyOnceWith('source', expect.any(Function));
    expect(clearCandidates).toHaveBeenCalledExactlyOnceWith('source');
    expect(release).toHaveBeenCalledOnce();
    expect(held).toBe(false);
  });

  it.each([
    { failure: 'lock', recovery: 'retry' }, { failure: 'vault', recovery: 'retry' },
    { failure: 'lock', recovery: 'restart' }, { failure: 'vault', recovery: 'restart' },
  ])('retains uninstall isolation on $failure failure until $recovery revokes incoming credentials', async ({ failure, recovery }) => {
    let blocked = false;
    let cleanup!: (from: string, to: string | null) => Promise<void>;
    const options = { getRootDir: () => rootDir,
      onUninstallSourceState: (from: string) => cleanup(from, null) };
    manager = new GhostManager(options);
    const manifest = { ...goodManifest(), slots: ['tool', 'network'], settingsHtml: 'settings.html', network: {
      hosts: ['api.example.com'], secrets: [{ key: 'token', label: 'PAT', inject: { header: 'Authorization', format: 'Bearer {value}' } }],
    } };
    const original = await makeCindy('original.cindy', manifest);
    const installed = await manager.install(original);
    if (!('ghost' in installed)) throw new Error('source fixture failed');
    const from = installedGhostStoragePart(installed.ghost), relId = installedGhostPhysicalRelId(installed.ghost);
    const consumer = await manager.install(await makeCindy('consumer.cindy', { ...manifest, id: 'consumer' }));
    if (!('ghost' in consumer)) throw new Error('consumer fixture failed');
    const target = installedGhostStoragePart(consumer.ghost);
    const data = new Map<string, string>([[`${from}\0token`, 'old-source-pat']]);
    const vault = { read: (id: string, key: string) => data.get(`${id}\0${key}`) ?? null,
      readStrict: (id: string, key: string) => {
        if (blocked && failure === 'vault' && id === target) throw new Error('vault unavailable');
        return data.get(`${id}\0${key}`) ?? null;
      },
      store: (id: string, key: string, value: string) => { data.set(`${id}\0${key}`, value); return true; },
      remove: (id: string, key: string) => { data.delete(`${id}\0${key}`); }, readTail: () => null };
    const source = (id: string) => {
      const ghost = manager.list().find(item => installedGhostStoragePart(item) === id);
      return ghost?.enabled && ghost.approval.state === 'approved'
        ? { instanceKey: id, manifest: ghost.manifest, name: ghost.manifest.name } : null;
    };
    const references = new GhostSavedCredentialManager({ vault, connections: new GhostConnectionManager({ vault }),
      connectionSource: source, connectionSources: () => [], captureTarget: id => source(id) ? id : null,
      withMutationLock: async (_id, task) => {
        if (blocked && failure === 'lock') throw new Error('consumer lock unavailable');
        return task();
      } });
    ({ relocateGhostAccountReuseReferences: cleanup } = createGhostProductionCallbacks<{
      relocateGhostAccountReuseReferences(from: string, to: string | null): Promise<void>;
    }>({ functions: ['relocateGhostAccountReuseReferences'] })({
      getGhostManager: () => manager, getGhostSavedCredentialManager: () => references,
      listGhostAccountReferenceKeys: (ids: string[]) => ids.map(instanceKey => ({ instanceKey,
        keys: [...data.keys()].filter(key => key.startsWith(instanceKey + '\0')).map(key => key.slice(instanceKey.length + 1)) })),
      getGhostOauthAccountManager: () => ({ relocateSourceReferences: async () => {} }), beginGhostMutation: () => () => {},
      throwIpcError: (code: string) => { throw new Error(code); },
    }));
    expect(await references.reuse(target, 'token', { kind: 'secret', instanceKey: from, secretKey: 'token', accountId: 'saved' })).toEqual({ ok: true });
    blocked = true;
    expect(await manager.uninstall(relId)).toMatchObject({ rejection: { code: 'io' } });
    const store = new GhostInstallReceiptStore(() => manager.approvalStateRoot());
    expect(fs.existsSync(installed.ghost.dir)).toBe(true);
    expect(store.readPendingMutationSync(relId)).toMatchObject({ state: 'valid', mutation: { kind: 'uninstall' } });
    expect(references.resolve(target, 'token')).toBeNull();
    expect(await manager.install(original)).toHaveProperty('rejection');
    if (recovery === 'restart') {
      manager = new GhostManager(options);
      await manager.retryInterruptedMutationsAfterDbReady();
      expect(store.readPendingMutationSync(relId).state).toBe('valid');
    }
    blocked = false;
    if (recovery === 'restart') await manager.retryInterruptedMutationsAfterDbReady();
    else expect(await manager.uninstall(relId)).toEqual({ ok: true });
    expect(store.readPendingMutationSync(relId).state).toBe('missing');
    expect(vault.read(target, 'token-reused-credential')).toBeNull();
    expect(await manager.install(original)).toHaveProperty('ghost');
    vault.store(from, 'token', 'replacement-pat');
    expect(references.resolve(target, 'token')).toBeNull();
    expect(references.list(target, 'token').accounts).toEqual([]);
  });

  it('卸下已装意识:目录消失、list 变空、onChanged 广播', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    onChanged.mockClear();

    const result = await manager.uninstall('hello');
    expect('ok' in result).toBe(true);
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello'))).toBe(false);
    expect(manager.list()).toEqual([]);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(onChanged.mock.calls[0][0]).toEqual([]);
  });

  it('host 可延后卸载广播，先完成 tombstone 等事务后再发一致快照', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    onChanged.mockClear();

    const result = await manager.uninstall('hello', { notify: false });

    expect('ok' in result).toBe(true);
    expect(manager.list()).toEqual([]);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('reinstalls immediately after revoking the exact corrupt receipt confirmed for uninstall', async () => {
    const file = await makeCindy('corrupt-receipt.cindy', goodManifest());
    const installed = await manager.install(file);
    if (!('ghost' in installed)) throw new Error('expected installation');
    const relId = installedGhostPhysicalRelId(installed.ghost);
    const store = new GhostInstallReceiptStore(() => manager.approvalStateRoot());
    fs.writeFileSync(path.join(manager.approvalStateRoot(), relId + '.json'), '{broken');
    const ghost = (await manager.listAsync()).find(item => item.dir === installed.ghost.dir);
    if (ghost?.approval.state !== 'invalid') throw new Error('expected corrupt receipt');
    expect(ghost.approval.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    await expect(manager.uninstall(relId, { confirmedPackage: {
      approval: ghostInstallApprovalToken(ghost.approval), fingerprint: ghost.approval.fingerprint, assertCurrent() {},
    } })).resolves.toEqual({ ok: true });
    expect(store.readForRecovery(relId).state).toBe('missing');
    expect(store.readPendingMutationSync(relId).state).toBe('missing');
    await expect(manager.install(file)).resolves.toMatchObject({ ghost: { approval: { state: 'approved' } } });
  });

  it('rejects same-run st_dev drift during corrupt-receipt uninstall while recovering an interrupted uninstall after reboot st_dev drift', async () => {
    if (process.platform === 'win32') return;
    const file = await makeCindy('reboot-corrupt.cindy', goodManifest('reboot-corrupt'));
    const installed = await manager.install(file);
    if (!('ghost' in installed)) throw new Error('expected installation');
    const relId = installedGhostPhysicalRelId(installed.ghost);
    const stateRoot = manager.approvalStateRoot();
    const store = new GhostInstallReceiptStore(() => stateRoot);
    const receiptPath = path.join(stateRoot, relId + '.json');
    fs.writeFileSync(receiptPath, '{broken-corrupt');
    const approval = store.readForRecovery(relId, undefined, true);
    if (approval.state !== 'invalid' || !approval.fingerprint) throw new Error('expected corrupt receipt');

    const realLstatSync = fs.lstatSync;
    const realStatSync = fs.statSync;
    const realFstatSync = fs.fstatSync;
    const realRealpathSync = fs.realpathSync;
    const realRealpathNative = fs.realpathSync.native;
    const baseDev = realLstatSync(receiptPath, { bigint: true }).dev;
    let devShift = 0n;
    const translatePath = <T>(value: T): T => {
      if (devShift === 0n || process.platform !== 'darwin' || typeof value !== 'string') return value;
      const shiftedPrefix = `/.vol/${baseDev + devShift}/`;
      return (value.startsWith(shiftedPrefix) ? `/.vol/${baseDev}/${value.slice(shiftedPrefix.length)}` : value) as T;
    };
    const rewrite = <T>(st: T): T => {
      if (devShift === 0n || !st || typeof st !== 'object' || !('dev' in st)) return st;
      const entry = st as { dev: bigint | number };
      if (BigInt(entry.dev) !== baseDev) return st;
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
        dev: typeof entry.dev === 'bigint' ? baseDev + devShift : Number(baseDev + devShift),
      });
    };
    fs.lstatSync = ((target: fs.PathLike, options?: fs.StatSyncOptions) =>
      rewrite(realLstatSync(translatePath(target), options as never))) as typeof fs.lstatSync;
    fs.statSync = ((target: fs.PathLike, options?: fs.StatSyncOptions) =>
      rewrite(realStatSync(translatePath(target), options as never))) as typeof fs.statSync;
    fs.fstatSync = ((...args: Parameters<typeof fs.fstatSync>) =>
      rewrite(realFstatSync(...args))) as typeof fs.fstatSync;
    fs.realpathSync = Object.assign(
      ((target: fs.PathLike, options?: fs.EncodingOption) => realRealpathSync(translatePath(target), options as never)),
      { native: ((target: fs.PathLike, options?: fs.EncodingOption) => realRealpathNative(translatePath(target), options as never)) },
    ) as typeof fs.realpathSync;
    syncBuiltinESMExports();
    try {
      await expect(manager.uninstall(relId, {
        confirmedPackage: {
          approval: 'invalid',
          fingerprint: approval.fingerprint,
          assertCurrent() { devShift = 11n; },
        },
      })).resolves.toHaveProperty('rejection.code', 'approval-required');
      expect(fs.existsSync(receiptPath)).toBe(true);

      devShift = 0n;
      await store.writePendingMutation(relId, {
        kind: 'uninstall',
        approval: 'invalid',
        approvalFingerprint: approval.fingerprint,
      });
      devShift = 29n;
      const afterRebootManager = new GhostManager({
        getRootDir: () => rootDir,
      });
      try {
        await expect(afterRebootManager.install(file)).resolves.toMatchObject({ ghost: { approval: { state: 'approved' } } });
        expect(store.readPendingMutationSync(relId).state).toBe('missing');
      } finally {
        afterRebootManager.disposeNotificationIndex();
      }
    } finally {
      fs.lstatSync = realLstatSync;
      fs.statSync = realStatSync;
      fs.fstatSync = realFstatSync;
      fs.realpathSync = realRealpathSync;
      syncBuiltinESMExports();
    }
  });

  it.each(['other bytes', 'other inode', 'directory', 'unreadable', ...(canLinkFile ? ['symlink'] : [])])(
    'retains a confirmed corrupt receipt that becomes %s before revocation', async kind => {
      const installed = await manager.install(await makeCindy('contended.cindy', goodManifest()));
      if (!('ghost' in installed)) throw new Error('expected installation');
      const relId = installedGhostPhysicalRelId(installed.ghost);
      const stateRoot = manager.approvalStateRoot();
      const store = new GhostInstallReceiptStore(() => stateRoot);
      const receipt = path.join(stateRoot, relId + '.json');
      const original = '{broken';
      const replacement = '{change';
      const target = path.join(workDir, 'untouched-receipt');
      fs.writeFileSync(receipt, original);
      const approval = store.read(relId);
      if (approval.state !== 'invalid' || !approval.fingerprint) throw new Error('expected a corrupt regular file');
      const actualOpen = fs.openSync;
      let accessed = false;
      let detached = false;
      const open = vi.spyOn(fs, 'openSync').mockImplementation((file, ...args) => {
        if (detached && file === receipt) {
          if (kind === 'symlink') accessed = true;
          if (kind === 'unreadable') throw Object.assign(new Error('unreadable receipt'), { code: 'EACCES' });
        }
        return actualOpen(file, ...args);
      });
      try {
        await expect(manager.uninstall(relId, { confirmedPackage: {
          approval: 'invalid', fingerprint: approval.fingerprint, assertCurrent() {
            if (kind === 'other bytes') fs.writeFileSync(receipt, replacement);
            if (kind === 'other inode') {
              fs.writeFileSync(target, original);
              fs.renameSync(target, receipt);
            }
            if (kind === 'directory' || kind === 'symlink') {
              fs.unlinkSync(receipt);
              if (kind === 'directory') fs.mkdirSync(receipt);
              else {
                fs.writeFileSync(target, replacement);
                fs.symlinkSync(target, receipt, 'file');
              }
            }
            detached = true;
          },
        } })).resolves.toHaveProperty('rejection.code', 'approval-required');
      } finally { open.mockRestore(); }
      expect(fs.existsSync(installed.ghost.dir)).toBe(true);
      expect(store.readPendingMutationSync(relId).state).toBe('missing');
      if (kind === 'directory') expect(fs.lstatSync(receipt).isDirectory()).toBe(true);
      else if (kind === 'symlink') {
        expect(fs.lstatSync(receipt).isSymbolicLink()).toBe(true);
        expect(fs.readFileSync(target, 'utf8')).toBe(replacement);
        expect(accessed).toBe(false);
      } else expect(fs.readFileSync(receipt, 'utf8')).toBe(kind === 'other bytes' ? replacement : original);
    },
  );

  it('preserves a replacement installed at the original path during confirmed uninstall cleanup', async () => {
    const cleanupEntered = vi.fn();
    const replacement = { ...goodManifest(), version: '2.0.0' };
    let installDir = '';
    manager = new GhostManager({ getRootDir: () => rootDir, onUninstallSourceState: async () => {
      cleanupEntered(fs.existsSync(installDir));
      await fs.promises.mkdir(installDir, { recursive: true });
      await fs.promises.writeFile(path.join(installDir, 'ghost.json'), JSON.stringify(replacement));
    } });
    const installed = await manager.install(await makeCindy('original.cindy', goodManifest()), { namespace: 'acme' });
    if (!('ghost' in installed)) throw new Error('expected installation');
    const { ghost } = installed;
    installDir = ghost.dir;
    const relId = installedGhostPhysicalRelId(ghost);
    const manifestFile = path.join(installDir, 'ghost.json');
    const original = fs.readFileSync(manifestFile, 'utf8');
    const result = await manager.uninstall(relId, {
      cleanupPrivateState: true,
      confirmedPackage: { approval: ghostInstallApprovalToken(ghost.approval), assertCurrent: () => {
        expect(fs.readFileSync(manifestFile, 'utf8')).toBe(original);
      } },
    });

    expect(result).toEqual({ ok: true });
    expect(fs.existsSync(manifestFile)).toBe(true);
    expect(JSON.parse(fs.readFileSync(manifestFile, 'utf8'))).toEqual(replacement);
    expect(cleanupEntered).toHaveBeenCalledExactlyOnceWith(false);
    expect(fs.readdirSync(path.dirname(installDir))).toEqual(['hello']);
    const store = new GhostInstallReceiptStore(() => manager.approvalStateRoot());
    expect(store.readPendingMutationSync(relId).state).toBe('missing');
  });

  it('preserves the replacement receipt and skill snapshot across two managers during uninstall cleanup', async () => {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let paused = false;
    const pause = () => { paused = true; entered.resolve(); return resume.promise; };
    const options: GhostManagerOptions = { getRootDir: () => rootDir, mutateSnapshot: async ({ parentDir, ...request }) => {
      await runGhostSnapshotWorkerRequest(request, parentDir);
    } };
    manager = new GhostManager({ ...options, onUninstallSourceState: pause });
    const install = async (target: GhostManager, version: string) => target.install(await makeCindy(version + '.cindy', {
      ...goodManifest(), version, slots: ['tool', 'skill'], skill: { items: [{ dir: 'skills/demo', name: 'demo', description: 'Demo' }] },
    }, { 'skills/demo/SKILL.md': '---\nname: demo\ndescription: Demo\n---\n\nApproved instructions\n' }), { namespace: 'acme' });
    const original = await install(manager, '1.0.0');
    if (!('ghost' in original)) throw new Error('expected original installation');
    const relId = installedGhostPhysicalRelId(original.ghost);
    const actualRemove = fs.promises.rm;
    const remove = vi.spyOn(fs.promises, 'rm').mockImplementation(async (file, opts) => {
      if (file === path.join(manager.approvalStateRoot(), relId + '.json')) await pause();
      return actualRemove(file, opts);
    });
    const actualLstat = fs.promises.lstat;
    const snapshotParent = path.dirname(original.ghost.approvedSkillRoot!);
    const stat = vi.spyOn(fs.promises, 'lstat').mockImplementation(async (file, opts) => {
      if (file === snapshotParent && !paused) await pause();
      return actualLstat(file, opts);
    });
    const uninstall = manager.uninstall(relId, { cleanupPrivateState: true, confirmedPackage: {
      approval: ghostInstallApprovalToken(original.ghost.approval), assertCurrent: vi.fn(),
    } });
    const replacement = await (async () => {
      try {
        await Promise.race([entered.promise, uninstall.then(() => { throw new Error('uninstall did not pause'); })]);
        expect(fs.existsSync(original.ghost.dir)).toBe(false);
        const other = new GhostManager({ ...options, onUninstallSourceState: async () => true });
        const lockRequested = Promise.withResolvers<void>();
        const withApprovalLock = other.withInstallApprovalLock.bind(other);
        vi.spyOn(other, 'withInstallApprovalLock').mockImplementationOnce((id, run) => {
          lockRequested.resolve();
          return withApprovalLock(id, run);
        });
        const reinstall = install(other, '2.0.0');
        await Promise.race([lockRequested.promise, reinstall.then(() => { throw new Error('reinstall did not request the lock'); })]);
        expect(fs.existsSync(original.ghost.dir)).toBe(false);
        resume.resolve();
        return await reinstall;
      } finally { resume.resolve(); await uninstall.finally(() => { remove.mockRestore(); stat.mockRestore(); }); }
    })();
    expect(await uninstall).toEqual({ ok: true });
    if (!('ghost' in replacement)) throw new Error('expected replacement installation');
    expect(replacement.ghost.approval.state).toBe('approved');
    expect(JSON.parse(fs.readFileSync(path.join(replacement.ghost.dir, 'ghost.json'), 'utf8')).version).toBe('2.0.0');
    expect(new GhostInstallReceiptStore(() => manager.approvalStateRoot()).read(relId)).toMatchObject({ state: 'approved', receipt: { manifest: { version: '2.0.0' } } });
    expect(fs.existsSync(replacement.ghost.approvedSkillRoot!)).toBe(true);
    expect(fs.existsSync(original.ghost.approvedSkillRoot!)).toBe(false);
  });

  it.each(['confirmed', 'recovery', 'legacy'] as const)('serializes approval commits across processes during %s uninstall', async mode => {
    const install = async (version: string) => {
      const result = await manager.install(await makeCindy(version + '.cindy', {
        ...goodManifest(), version, slots: ['tool', 'skill'], skill: { items: [{ dir: 'skills/demo', name: 'demo', description: 'Demo' }] },
      }, { 'skills/demo/SKILL.md': '---\nname: demo\ndescription: Demo\n---\n\n' + version }), { namespace: 'acme' });
      if (!('ghost' in result)) throw Error(JSON.stringify(result));
      return result.ghost;
    };
    const original = await install('1.0.0');
    const relId = installedGhostPhysicalRelId(original);
    const root = manager.approvalStateRoot();
    const store = new GhostInstallReceiptStore(() => root);
    const receipt = path.join(root, relId + '.json');
    const trashId = crypto.randomUUID();
    const trash = path.join(path.dirname(original.dir), '.cindy-uninstall-' + trashId);
    const marker = store.pendingMutationPath(relId);
    const approval = ghostInstallApprovalToken(original.approval);
    const lockDir = path.join(path.dirname(root), '.plugin-approval-locks');
    await manager.withInstallApprovalLock(relId, async () => {});
    const [lockFile] = fs.readdirSync(lockDir);
    const admission = () => execFileSync(process.execPath, ['-e', `
      const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
      try { db.exec('BEGIN IMMEDIATE'); process.stdout.write('available'); }
      catch (err) { if (err.errcode !== 5) throw err; process.stdout.write('busy'); }
      finally { db.close(); }`, path.join(lockDir, lockFile!)], { encoding: 'utf8' });
    expect(admission()).toBe('available');
    const results: string[] = [];
    const rm = fs.rmSync;
    const revoke = vi.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
      if (file === receipt) results.push(admission());
      rm(file, options);
    });
    try {
      if (mode === 'recovery') {
        await store.writePendingMutation(relId, { kind: 'uninstall', trashId, approval });
        fs.renameSync(original.dir, trash);
        const fresh = new GhostManager({ getRootDir: () => rootDir });
        try { await fresh.retryInterruptedMutationsAfterDbReady(); } finally { fresh.disposeNotificationIndex(); }
      } else {
        expect(await manager.uninstall(relId, { confirmedPackage: { approval, assertCurrent() {} } })).toEqual({ ok: true });
      }
    } finally { revoke.mockRestore(); }
    expect(results).toEqual(['busy']);
    const rename = fs.promises.rename;
    const publish = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (to === receipt) results.push(admission());
      await rename(from, to);
    });
    const replacement = await install('2.0.0').finally(() => publish.mockRestore());
    expect(results).toEqual(['busy', 'busy']);
    if (mode === 'legacy') {
      const journal = JSON.stringify({ version: 2, id: relId, kind: 'uninstall', trashId });
      fs.writeFileSync(marker, journal);
      fs.mkdirSync(trash);
      const fresh = new GhostManager({ getRootDir: () => rootDir });
      try { expect(fresh.list().find(g => g.dir === replacement.dir)?.approval).toEqual(replacement.approval); }
      finally { fresh.disposeNotificationIndex(); }
      expect(fs.existsSync(trash)).toBe(true);
      expect(fs.readFileSync(marker, 'utf8')).toBe(journal);
    }
    expect(JSON.parse(fs.readFileSync(path.join(replacement.dir, 'ghost.json'), 'utf8')).version).toBe('2.0.0');
    expect(store.read(relId)).toMatchObject({ state: 'approved', receipt: { manifest: { version: '2.0.0' } } });
    expect(fs.readFileSync(path.join(replacement.approvedSkillRoot!, 'skills/demo/SKILL.md'), 'utf8')).toContain('2.0.0');
  });

  it('keeps the approved package and retries when confirmed uninstall cannot rename it', async () => {
    const cleanup = vi.fn(async () => true);
    manager = new GhostManager({ getRootDir: () => rootDir, onUninstallSourceState: cleanup });
    const installed = await manager.install(await makeCindy('original.cindy', goodManifest()), { namespace: 'acme' });
    if (!('ghost' in installed)) throw new Error('expected installation');
    const { ghost } = installed;
    const relId = installedGhostPhysicalRelId(ghost);
    const store = new GhostInstallReceiptStore(() => manager.approvalStateRoot());
    const before = store.readForRecovery(relId);
    const options = { cleanupPrivateState: true as const,
      confirmedPackage: { approval: ghostInstallApprovalToken(ghost.approval), assertCurrent: vi.fn() } };
    const actualRename = fs.renameSync;
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (from === ghost.dir) throw Object.assign(new Error('synthetic rename refused'), { code: 'EXDEV' });
      actualRename(from, to);
    });
    try {
      expect(await manager.uninstall(relId, options)).toEqual({ rejection: { code: 'io', reason: 'synthetic rename refused' } });
    } finally {
      rename.mockRestore();
    }
    expect(cleanup).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(ghost.dir, 'ghost.json'))).toBe(true);
    expect(store.readForRecovery(relId)).toEqual(before);
    expect(store.readPendingMutationSync(relId).state).toBe('missing');

    await expect(manager.uninstall(relId, options)).resolves.toEqual({ ok: true });
    expect(fs.existsSync(ghost.dir)).toBe(false);
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it.each(['before rename', 'after rename', 'after replacement'] as const)(
    'recovers a confirmed uninstall interrupted %s without deleting from the installation path', async phase => {
      const installed = await manager.install(await makeCindy('original.cindy', goodManifest()), { namespace: 'acme' });
      if (!('ghost' in installed)) throw new Error('expected installation');
      const { ghost } = installed;
      const relId = installedGhostPhysicalRelId(ghost);
      const store = new GhostInstallReceiptStore(() => manager.approvalStateRoot());
      const before = store.readForRecovery(relId);
      const trashId = '00000000-0000-4000-8000-000000000001';
      const trashDir = path.join(path.dirname(ghost.dir), '.cindy-uninstall-' + trashId);
      await store.writePendingMutation(relId, { kind: 'uninstall', trashId,
        privateStateStoragePart: installedGhostStoragePart(ghost) });
      if (phase !== 'before rename') fs.renameSync(ghost.dir, trashDir);
      const manifestFile = path.join(ghost.dir, 'ghost.json');
      const replacement = { ...goodManifest(), version: '2.0.0' };
      if (phase === 'after replacement') {
        fs.mkdirSync(ghost.dir);
        fs.writeFileSync(manifestFile, JSON.stringify(replacement));
      }
      const cleanup = vi.fn(async () => true);
      manager = new GhostManager({ getRootDir: () => rootDir, onUninstallSourceState: cleanup });
      await manager.retryInterruptedMutationsAfterDbReady();

      expect(fs.existsSync(trashDir)).toBe(false);
      expect(store.readPendingMutationSync(relId).state).toBe('missing');
      expect(fs.existsSync(manifestFile)).toBe(phase !== 'after rename');
      if (phase === 'after rename') {
        expect(cleanup).toHaveBeenCalledOnce();
        expect(store.readForRecovery(relId).state).toBe('missing');
      } else {
        expect(cleanup).not.toHaveBeenCalled();
        expect(store.readForRecovery(relId)).toEqual(before);
        if (phase === 'after replacement') expect(JSON.parse(fs.readFileSync(manifestFile, 'utf8'))).toEqual(replacement);
      }
    },
  );

  it('persists builtin tombstone intent before removing approval or installed bytes', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    trustedBundledIds.add('hello');
    recordBuiltinTombstone.mockImplementationOnce(() => {
      expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello'))).toBe(true);
      expect(fs.existsSync(path.join(workDir, 'ghosts-install-state', '_ns', '_root', 'hello.json'))).toBe(true);
    });

    await expect(manager.uninstall('hello', { notify: false })).resolves.toEqual({ ok: true });

    expect(recordBuiltinTombstone).toHaveBeenCalledWith('hello');
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello'))).toBe(false);
    expect(fs.existsSync(path.join(workDir, 'ghosts-install-state', '_ns', '_root', 'hello.json'))).toBe(false);
  });

  it('does not turn Host reconciliation cleanup into a user builtin tombstone', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    trustedBundledIds.add('hello');

    await expect(
      manager.uninstall('hello', { notify: false, recordBuiltinTombstone: false }),
    ).resolves.toEqual({ ok: true });

    expect(recordBuiltinTombstone).not.toHaveBeenCalled();
    expect(manager.list()).toEqual([]);
  });

  it.each([false, true])('cancels only its new uninstall journal after tombstone failure with prior quarantine=%s', async (priorQuarantine) => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    trustedBundledIds.add('hello');
    if (priorQuarantine) {
      (manager as unknown as { untrustedApprovals: Set<string> }).untrustedApprovals
        .add(manager.approvalStateRoot() + '\u0000_ns/_root/hello');
    }
    recordBuiltinTombstone.mockImplementationOnce(() => {
      const error = new Error('access denied') as NodeJS.ErrnoException;
      error.code = 'EACCES';
      throw error;
    });

    await expect(manager.uninstall('hello', { notify: false })).resolves.toMatchObject({
      rejection: { code: 'io' },
    });

    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello'))).toBe(true);
    expect(fs.existsSync(path.join(workDir, 'ghosts-install-state', '_ns', '_root', 'hello.json'))).toBe(true);
    expect(manager.list()[0]).toMatchObject({
      manifest: { id: 'hello' },
      enabled: !priorQuarantine,
      approval: { state: priorQuarantine ? 'invalid' : 'approved' },
    });
    expect(fs.existsSync(path.join(workDir, 'ghosts-install-state', '_ns', '_root', '.pending-hello.json'))).toBe(
      false,
    );
  });

  it.each([null, 'acme'] as const)(
    'preserves a failed %s update journal when builtin uninstall would fail its tombstone', async (namespace) => {
      const originalCode = 'module.exports = { original: true };';
      const unpublishedCode = 'module.exports = { unpublished: true };';
      const installed = await manager.install(await makeCindy('original.cindy', goodManifest(), { 'main.js': originalCode }), { namespace });
      if (!('ghost' in installed)) throw new Error('expected installation');
      const relId = installedGhostPhysicalRelId(installed.ghost);
      const store = (manager as unknown as { receiptStore: GhostInstallReceiptStore }).receiptStore;
      const previous = store.readForRecovery(relId);
      const actualRemove = fs.promises.rm;
      const remove = vi.spyOn(fs.promises, 'rm').mockImplementation(async (target, options) => {
        if (String(target) === installed.ghost.dir) throw new Error('rollback removal blocked');
        return actualRemove(target, options);
      });
      const receiptWrite = vi.spyOn(store, 'write').mockRejectedValueOnce(new Error('receipt blocked'));
      try {
        expect(await manager.update(await makeCindy('unpublished.cindy', { ...goodManifest(), version: '2.0.0' }, { 'main.js': unpublishedCode }), {
          namespace, expectedInstalledApproval: ghostInstallApprovalToken(installed.ghost.approval),
        })).toMatchObject({ rejection: { code: 'io', rollbackFailed: true } });
      } finally {
        remove.mockRestore();
        receiptWrite.mockRestore();
      }
      const pending = store.readPendingMutationSync(relId);
      expect(pending).toMatchObject({ state: 'valid', mutation: { kind: 'update' } });
      trustedBundledIds.add('hello');
      recordBuiltinTombstone.mockImplementation(() => { throw new Error('tombstone blocked'); });
      const pendingWrite = vi.spyOn(store, 'writePendingMutation');
      const pendingClear = vi.spyOn(store, 'clearPendingMutation');
      try {
        expect(await manager.uninstall(relId)).toMatchObject({ rejection: { code: 'io' } });
        expect(pendingWrite).not.toHaveBeenCalled();
        expect(pendingClear).not.toHaveBeenCalled();
        expect(store.readPendingMutationSync(relId)).toEqual(pending);
        expect(store.readForRecovery(relId)).toEqual(previous);
        expect(manager.list()[0]).toMatchObject({ approval: { state: 'invalid' }, enabled: false });
        expect(fs.readFileSync(path.join(installed.ghost.dir, 'main.js'), 'utf8')).toBe(unpublishedCode);
      } finally {
        pendingWrite.mockRestore();
        pendingClear.mockRestore();
        recordBuiltinTombstone.mockReset();
      }
      await manager.retryInterruptedMutationsAfterDbReady();
      expect(store.readPendingMutationSync(relId).state).toBe('missing');
      expect(store.readForRecovery(relId)).toEqual(previous);
      expect(fs.readFileSync(path.join(installed.ghost.dir, 'main.js'), 'utf8')).toBe(originalCode);
      expect(manager.list()[0]).toMatchObject({ approval: { state: 'approved' }, enabled: true });
      expect(await manager.uninstall(relId)).toEqual({ ok: true });
      expect(manager.list()).toEqual([]);
    },
  );

  it.each([null, 'acme'].flatMap((namespace) =>
    ['install', 'update', 'invalid', 'unreadable'].map((kind) => ({ namespace, kind }))))(
    'blocks $namespace uninstall without replacing its $kind journal, then allows repaired recovery', async ({ namespace, kind }) => {
      const installed = await manager.install(await makeCindy('original.cindy', goodManifest()), { namespace });
      if (!('ghost' in installed)) throw new Error('expected installation');
      const relId = installedGhostPhysicalRelId(installed.ghost);
      const store = (manager as unknown as { receiptStore: GhostInstallReceiptStore }).receiptStore;
      const previous = store.readForRecovery(relId);
      if (previous.state !== 'approved') throw new Error('expected original approval');
      const markerPath = path.join(manager.approvalStateRoot(), ...relId.split('/').slice(0, -1), '.pending-hello.json');
      const update = {
        kind: 'update' as const, packageSha256: 'a'.repeat(64), receiptRevision: crypto.randomUUID(),
        phase: 'prepared' as const, backupDirName: '.cindy-updating-' + pluginInstallStoragePart(relId) + '-deadbeef',
        oldPackageSha256: previous.receipt.packageSha256,
      };
      await store.writePendingMutation(relId, kind === 'install'
        ? { kind: 'install', packageSha256: previous.receipt.packageSha256!, receiptRevision: previous.receipt.revision }
        : update);
      if (kind === 'invalid') fs.writeFileSync(markerPath, '{');
      const markerBytes = fs.readFileSync(markerPath);
      const read = kind === 'unreadable'
        ? vi.spyOn(store, 'readPendingMutationSync').mockReturnValue({ state: 'unreadable', reason: 'journal locked' })
        : undefined;
      const pendingWrite = vi.spyOn(store, 'writePendingMutation');
      const pendingClear = vi.spyOn(store, 'clearPendingMutation');
      try {
        expect(await manager.uninstall(relId)).toMatchObject({ rejection: { code: 'io' } });
        expect(fs.readFileSync(markerPath)).toEqual(markerBytes);
        expect(store.readForRecovery(relId)).toEqual(previous);
        expect(pendingWrite).not.toHaveBeenCalled();
        expect(pendingClear).not.toHaveBeenCalled();
        expect(manager.list()[0]).toMatchObject({ approval: { state: 'invalid' }, enabled: false });
      } finally {
        read?.mockRestore();
        pendingWrite.mockRestore();
        pendingClear.mockRestore();
      }
      if (kind === 'invalid') await store.writePendingMutation(relId, update);
      await manager.retryInterruptedMutationsAfterDbReady();
      expect(store.readPendingMutationSync(relId).state).toBe('missing');
      expect(manager.list()[0]).toMatchObject({ approval: { state: 'approved' }, enabled: true });
      expect(await manager.uninstall(relId)).toEqual({ ok: true });
      expect(manager.list()).toEqual([]);
    },
  );

  it.each([null, 'acme'] as const)(
    'retries an existing %s uninstall journal without cancelling its tombstone intention', async (namespace) => {
      const installed = await manager.install(await makeCindy('original.cindy', goodManifest()), { namespace });
      if (!('ghost' in installed)) throw new Error('expected installation');
      const relId = installedGhostPhysicalRelId(installed.ghost);
      const store = (manager as unknown as { receiptStore: GhostInstallReceiptStore }).receiptStore;
      await store.writePendingMutation(relId, { kind: 'uninstall', builtinTombstone: true });
      const pending = store.readPendingMutationSync(relId);
      recordBuiltinTombstone.mockImplementationOnce(() => { throw new Error('tombstone blocked'); });
      const pendingWrite = vi.spyOn(store, 'writePendingMutation');
      const pendingClear = vi.spyOn(store, 'clearPendingMutation');
      try {
        expect(await manager.uninstall(relId, { recordBuiltinTombstone: false })).toMatchObject({ rejection: { code: 'io' } });
        expect(store.readPendingMutationSync(relId)).toEqual(pending);
        expect(pendingWrite).not.toHaveBeenCalled();
        expect(pendingClear).not.toHaveBeenCalled();
        expect(manager.list()[0]).toMatchObject({ approval: { state: 'invalid' }, enabled: false });
        expect(await manager.uninstall(relId, { recordBuiltinTombstone: false })).toEqual({ ok: true });
        expect(recordBuiltinTombstone).toHaveBeenCalledTimes(2);
        expect(recordBuiltinTombstone).toHaveBeenLastCalledWith('hello');
        expect(pendingWrite).not.toHaveBeenCalled();
        expect(store.readPendingMutationSync(relId).state).toBe('missing');
      } finally {
        pendingWrite.mockRestore();
        pendingClear.mockRestore();
      }
      expect(manager.list()).toEqual([]);
    },
  );

  it.each([null, 'acme'] as const)('keeps an existing %s uninstall without a tombstone intent unchanged', async (namespace) => {
    const installed = await manager.install(await makeCindy('original.cindy', goodManifest()), { namespace });
    if (!('ghost' in installed)) throw new Error('expected installation');
    const relId = installedGhostPhysicalRelId(installed.ghost);
    const store = (manager as unknown as { receiptStore: GhostInstallReceiptStore }).receiptStore;
    trustedBundledIds.add('hello');
    await store.writePendingMutation(relId, { kind: 'uninstall' });
    const pendingWrite = vi.spyOn(store, 'writePendingMutation');
    try {
      expect(await manager.uninstall(relId)).toEqual({ ok: true });
      expect(recordBuiltinTombstone).not.toHaveBeenCalled();
      expect(pendingWrite).not.toHaveBeenCalled();
      expect(store.readPendingMutationSync(relId).state).toBe('missing');
      expect(manager.list()).toEqual([]);
    } finally {
      pendingWrite.mockRestore();
    }
  });

  it.each([null, 'acme'] as const)('finishes %s uninstall approval cleanup through retry recovery after its directory is gone', async (namespace) => {
    const installed = await manager.install(await makeCindy('original.cindy', goodManifest()), { namespace });
    if (!('ghost' in installed)) throw new Error('expected installation');
    const relId = installedGhostPhysicalRelId(installed.ghost);
    const store = (manager as unknown as { receiptStore: GhostInstallReceiptStore }).receiptStore;
    const remove = vi.spyOn(store, 'remove').mockRejectedValueOnce(new Error('approval cleanup blocked'));
    try {
      expect(await manager.uninstall(relId)).toEqual({ ok: true });
    } finally {
      remove.mockRestore();
    }
    expect(fs.existsSync(installed.ghost.dir)).toBe(false);
    expect(store.readForRecovery(relId).state).toBe('approved');
    const pending = store.readPendingMutationSync(relId);
    expect(pending).toMatchObject({ state: 'valid', mutation: { kind: 'uninstall' } });
    expect(await manager.uninstall(relId)).toMatchObject({ rejection: { code: 'not-installed' } });
    expect(store.readPendingMutationSync(relId)).toEqual(pending);
    await manager.retryInterruptedMutationsAfterDbReady();
    expect(store.readForRecovery(relId).state).toBe('missing');
    expect(store.readPendingMutationSync(relId).state).toBe('missing');
    expect(manager.list()).toEqual([]);
  });

  it.skipIf(!canLinkFile).each([null, 'acme'] as const)('does not resume %s uninstall through a linked final directory', async (namespace) => {
    const file = await makeCindy('original.cindy', goodManifest());
    const installed = await manager.install(file, { namespace });
    if (!('ghost' in installed)) throw new Error('expected installation');
    const relId = installedGhostPhysicalRelId(installed.ghost);
    const store = (manager as unknown as { receiptStore: GhostInstallReceiptStore }).receiptStore;
    const outside = path.join(workDir, 'outside-uninstall');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'sentinel'), 'keep');
    fs.rmSync(installed.ghost.dir, { recursive: true, force: true });
    fs.symlinkSync(outside, installed.ghost.dir, process.platform === 'win32' ? 'junction' : 'dir');
    await store.writePendingMutation(relId, { kind: 'uninstall' });
    const pending = store.readPendingMutationSync(relId);
    const previous = store.readForRecovery(relId);
    expect(await manager.uninstall(relId)).toMatchObject({ rejection: { code: 'not-installed' } });
    expect(await manager.install(file, { namespace })).toHaveProperty('rejection');
    expect(store.readPendingMutationSync(relId)).toEqual(pending);
    expect(store.readForRecovery(relId)).toEqual(previous);
    expect(fs.readFileSync(path.join(outside, 'sentinel'), 'utf8')).toBe('keep');
  });

  it('keeps the journal and stops cleanup when the old install path is occupied during reinstall', async () => {
    const privateFile = path.join(workDir, 'private-state.json');
    let occupiedPath: string | undefined;
    const warn = vi.fn();
    manager = new GhostManager({ getRootDir: () => rootDir, log: { info: vi.fn(), warn }, onUninstallSourceState: async (_part, context) => {
      if (!occupiedPath) return false;
      await fs.promises.mkdir(occupiedPath);
      await fs.promises.writeFile(path.join(occupiedPath, 'sentinel'), 'keep');
      context.assertCurrent();
      await fs.promises.rm(privateFile);
    } });
    const file = await makeCindy('original.cindy', goodManifest());
    const installed = await manager.install(file);
    if (!('ghost' in installed)) throw new Error('expected installation');
    const { ghost } = installed;
    const relId = installedGhostPhysicalRelId(ghost);
    const receipts = new GhostInstallReceiptStore(() => manager.approvalStateRoot());
    await fs.promises.writeFile(privateFile, 'original data');
    expect(await manager.uninstall(relId, { cleanupPrivateState: true })).toEqual({ ok: true });
    const pending = receipts.readPendingMutationSync(relId);
    expect(pending).toMatchObject({ state: 'valid', mutation: { kind: 'uninstall' } });
    expect(fs.existsSync(ghost.dir)).toBe(false);

    occupiedPath = ghost.dir;
    expect(await manager.install(file)).toHaveProperty('rejection.code', 'uninstall-cleanup-pending');
    expect(warn).toHaveBeenCalledWith('ghost uninstall recovery before reinstall did not finish; journal retained',
      { id: relId, code: 'UNKNOWN' });
    expect(receipts.readPendingMutationSync(relId)).toEqual(pending);
    expect(receipts.readForRecovery(relId)).toEqual({ state: 'missing' });
    expect(await fs.promises.readFile(privateFile, 'utf8')).toBe('original data');
    expect(await fs.promises.readFile(path.join(ghost.dir, 'sentinel'), 'utf8')).toBe('keep');
  });

  it('recovers a crashed builtin uninstall by persisting its tombstone before deletion', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    const stateDir = path.join(workDir, 'ghosts-install-state');
    await fs.promises.mkdir(stateDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(stateDir, '_ns', '_root', '.pending-hello.json'),
      `${JSON.stringify({
        version: 1,
        id: '_ns/_root/hello',
        kind: 'uninstall',
        approval: ghostInstallApprovalToken(manager.list()[0].approval),
        builtinTombstone: true,
      })}\n`,
    );
    const recoveredTombstone = vi.fn(() => {
      expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello'))).toBe(true);
      expect(fs.existsSync(path.join(workDir, 'ghosts-install-state', '_ns', '_root', 'hello.json'))).toBe(true);
    });

    const recovered = new GhostManager({
      getRootDir: () => rootDir,
      getLocale: () => hostLocale,
      isTrustedBundledId: (id) => id === 'hello',
      recordBuiltinTombstone: recoveredTombstone,
    });

    expect(recoveredTombstone).toHaveBeenCalledWith('hello');
    expect(recovered.list()).toEqual([]);
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello'))).toBe(false);
    expect(fs.existsSync(path.join(workDir, 'ghosts-install-state', '_ns', '_root', 'hello.json'))).toBe(false);
    expect(fs.existsSync(path.join(stateDir, '_ns', '_root', '.pending-hello.json'))).toBe(false);
  });

  it('卸未装的 id → not-installed', async () => {
    const result = await manager.uninstall('ghost');
    expect((result as { rejection: { code: string } }).rejection.code).toBe('not-installed');
  });

  it('非法 id(路径穿越企图)→ invalid-id,不触碰文件系统', async () => {
    await fs.promises.mkdir(rootDir, { recursive: true });
    const sibling = path.join(workDir, 'victim');
    await fs.promises.mkdir(sibling);
    for (const id of ['../victim', '..\\victim', 'a/b', 'A', '']) {
      const result = await manager.uninstall(id);
      expect((result as { rejection: { code: string } }).rejection.code, id).toBe('invalid-id');
    }
    expect(fs.existsSync(sibling)).toBe(true);
  });

  it('卸下再重装同一个 .cindy → 复活(装/卸/装全链路)', async () => {
    const cindy = await makeCindy('a.cindy', goodManifest());
    await manager.install(cindy);
    await manager.uninstall('hello');
    const result = await manager.install(cindy);
    expect('ghost' in result).toBe(true);
    expect(manager.list().map((c) => c.manifest.id)).toEqual(['hello']);
  });

  it('recovers a legacy uninstall journal after its package and receipt are gone', async () => {
    const cindy = await makeCindy('a.cindy', goodManifest());
    const installed = await manager.install(cindy);
    if (!('ghost' in installed)) throw new Error('expected installation');
    const relId = installedGhostPhysicalRelId(installed.ghost);
    const store = new GhostInstallReceiptStore(() => manager.approvalStateRoot());
    const marker = store.pendingMutationPath(relId);
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, JSON.stringify({ version: 1, id: relId, kind: 'uninstall' }));
    fs.rmSync(installed.ghost.dir, { recursive: true, force: true });
    await store.remove(relId);

    expect(await manager.install(cindy)).toHaveProperty('ghost');
    expect(store.readPendingMutationSync(relId)).toEqual({ state: 'missing' });
    expect(fs.existsSync(marker)).toBe(false);
  });

  it.each((['startup', 'install'] as const).flatMap(entry =>
    (['matching', 'missing', 'replaced', 'unreadable', 'bare'] as const).map(state => [entry, state] as const),
  ))('uses confirmed receipt identity during %s recovery with a %s receipt', async (entry, state) => {
    const file = await makeCindy('recovery.cindy', goodManifest());
    const installed = await manager.install(file);
    if (!('ghost' in installed)) throw new Error('expected installation');
    const { ghost } = installed;
    const id = installedGhostPhysicalRelId(ghost);
    const root = manager.approvalStateRoot();
    const store = new GhostInstallReceiptStore(() => root);
    const receipt = path.join(root, id + '.json');
    const snapshot = store.skillSnapshotRoot(id, crypto.randomUUID());
    const trashId = crypto.randomUUID();
    const trash = path.join(path.dirname(ghost.dir), '.cindy-uninstall-' + trashId);
    fs.writeFileSync(receipt, 'damaged A');
    const approval = store.readForRecovery(id, undefined, true);
    if (approval.state !== 'invalid' || !approval.fingerprint) throw new Error('expected corrupt receipt');
    await store.writePendingMutation(id, { kind: 'uninstall', approval: 'invalid', trashId,
      ...(state === 'bare' ? {} : { approvalFingerprint: approval.fingerprint }) });
    fs.renameSync(ghost.dir, trash);
    if (state === 'missing') fs.unlinkSync(receipt);
    else {
      fs.mkdirSync(snapshot, { recursive: true });
      fs.writeFileSync(path.join(snapshot, 'sentinel'), 'keep until authorized');
    }
    if (state === 'replaced') fs.writeFileSync(receipt, 'damaged B');
    const actualOpen = fs.openSync;
    const open = vi.spyOn(fs, 'openSync').mockImplementation((name, ...args) => {
      if (state === 'unreadable' && name === receipt) throw Object.assign(new Error('unreadable'), { code: 'EACCES' });
      return actualOpen(name, ...args);
    });
    const recovered = entry === 'startup' ? new GhostManager({ getRootDir: () => rootDir,
      mutateSnapshot: async ({ parentDir, ...request }) => runGhostSnapshotWorkerRequest(request, parentDir),
    }) : manager;
    const shouldRecover = state === 'matching' || state === 'missing';
    try {
      if (entry === 'startup') await recovered.retryInterruptedMutationsAfterDbReady();
      else expect(await recovered.install(file)).toHaveProperty(shouldRecover ? 'ghost' : 'rejection.code');
      expect(store.readPendingMutationSync(id).state).toBe(shouldRecover ? 'missing' : 'valid');
      expect(fs.existsSync(trash)).toBe(!shouldRecover);
      expect(fs.existsSync(snapshot)).toBe(!shouldRecover);
      if (!shouldRecover) expect(fs.readFileSync(receipt, 'utf8')).toBe(state === 'replaced' ? 'damaged B' : 'damaged A');
      else if (entry === 'startup') {
        expect(fs.existsSync(receipt)).toBe(false);
        expect(await recovered.install(file)).toHaveProperty('ghost');
      }
    } finally {
      open.mockRestore();
      if (entry === 'startup') recovered.disposeNotificationIndex();
    }
  });

  it('rejects a confirmed approval after its receipt disappears before direct uninstall', async () => {
    const file = await makeCindy('missing-confirmation.cindy', goodManifest());
    const installed = await manager.install(file);
    if (!('ghost' in installed)) throw new Error('expected installation');
    const relId = installedGhostPhysicalRelId(installed.ghost);
    const store = new GhostInstallReceiptStore(() => manager.approvalStateRoot());
    const approval = store.readForRecovery(relId);
    if (approval.state !== 'approved') throw new Error('expected approved receipt');
    fs.rmSync(path.join(manager.approvalStateRoot(), relId + '.json'));
    await expect(manager.uninstall(relId, { confirmedPackage: {
      approval: 'approved:' + approval.receipt.revision, assertCurrent() {},
    } })).resolves.toHaveProperty('rejection.code', 'approval-required');
    expect(fs.existsSync(installed.ghost.dir)).toBe(true);
    expect(store.readPendingMutationSync(relId).state).toBe('missing');
  });

  it('keeps the confirmed corrupt receipt and journal when snapshot removal fails, then retries', async () => {
    let failRemoval = true;
    manager = new GhostManager({ getRootDir: () => rootDir, mutateSnapshot: async ({ parentDir, ...request }) => {
      if (request.operation === 'remove' && failRemoval) throw new Error('snapshot cleanup blocked');
      await runGhostSnapshotWorkerRequest(request, parentDir);
    } });
    const file = await makeCindy('cleanup-retry.cindy', goodManifest());
    const installed = await manager.install(file);
    if (!('ghost' in installed)) throw new Error('expected installation');
    const id = installedGhostPhysicalRelId(installed.ghost);
    const root = manager.approvalStateRoot();
    const store = new GhostInstallReceiptStore(() => root);
    const receipt = path.join(root, id + '.json');
    const snapshot = store.skillSnapshotRoot(id, crypto.randomUUID());
    fs.mkdirSync(snapshot, { recursive: true });
    fs.writeFileSync(path.join(snapshot, 'sentinel'), 'original snapshot');
    fs.writeFileSync(receipt, 'damaged A');
    const approval = store.readForRecovery(id, undefined, true);
    if (approval.state !== 'invalid' || !approval.fingerprint) throw new Error('expected corrupt receipt');
    expect(await manager.uninstall(id, { confirmedPackage: { approval: 'invalid', fingerprint: approval.fingerprint,
      assertCurrent() {},
    } })).toEqual({ ok: true });
    expect(store.readPendingMutationSync(id)).toMatchObject({ state: 'valid', mutation: { approvalFingerprint: approval.fingerprint } });
    expect(fs.readFileSync(receipt, 'utf8')).toBe('damaged A');
    expect(fs.readFileSync(path.join(snapshot, 'sentinel'), 'utf8')).toBe('original snapshot');
    failRemoval = false;
    await manager.retryInterruptedMutationsAfterDbReady();
    expect(store.readPendingMutationSync(id).state).toBe('missing');
    expect(fs.existsSync(receipt)).toBe(false);
    expect(fs.existsSync(snapshot)).toBe(false);
    expect(await manager.install(file)).toHaveProperty('ghost');
  });

  it('clears a legacy uninstall journal at startup once its package and receipt are gone', async () => {
    const cindy = await makeCindy('a.cindy', goodManifest());
    const installed = await manager.install(cindy);
    if (!('ghost' in installed)) throw new Error('expected installation');
    const relId = installedGhostPhysicalRelId(installed.ghost);
    const store = new GhostInstallReceiptStore(() => manager.approvalStateRoot());
    const marker = store.pendingMutationPath(relId);
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, JSON.stringify({ version: 1, id: relId, kind: 'uninstall' }));
    fs.rmSync(installed.ghost.dir, { recursive: true, force: true });
    await store.remove(relId);
    const recovered = new GhostManager({ getRootDir: () => rootDir });
    try {
      await recovered.retryInterruptedMutationsAfterDbReady();
      expect(store.readPendingMutationSync(relId)).toEqual({ state: 'missing' });
      expect(recovered.hasPendingMutationRecovery()).toBe(false);
    } finally {
      recovered.disposeNotificationIndex();
    }
  });

  it('retains a legacy uninstall journal while its approved receipt remains', async () => {
    const cindy = await makeCindy('a.cindy', goodManifest());
    const installed = await manager.install(cindy);
    if (!('ghost' in installed)) throw new Error('expected installation');
    const relId = installedGhostPhysicalRelId(installed.ghost);
    const store = new GhostInstallReceiptStore(() => manager.approvalStateRoot());
    const marker = store.pendingMutationPath(relId);
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, JSON.stringify({ version: 1, id: relId, kind: 'uninstall' }));
    fs.rmSync(installed.ghost.dir, { recursive: true, force: true });

    expect(await manager.install(cindy)).toHaveProperty('rejection.code', 'uninstall-cleanup-pending');
    expect(store.readPendingMutationSync(relId)).not.toEqual({ state: 'missing' });
    expect(store.readForRecovery(relId).state).toBe('approved');
  });

  it.each(['approved', 'unreadable'] as const)('does not recover a legacy journal with a %s receipt at startup', async state => {
    const cindy = await makeCindy('legacy-blocked.cindy', goodManifest());
    const installed = await manager.install(cindy);
    if (!('ghost' in installed)) throw new Error('expected installation');
    const relId = installedGhostPhysicalRelId(installed.ghost);
    const store = new GhostInstallReceiptStore(() => manager.approvalStateRoot());
    const trashId = crypto.randomUUID();
    const trashDir = path.join(path.dirname(installed.ghost.dir), '.cindy-uninstall-' + trashId);
    fs.renameSync(installed.ghost.dir, trashDir);
    const marker = store.pendingMutationPath(relId);
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, JSON.stringify({ version: 2, id: relId, kind: 'uninstall', trashId }));
    const tombstone = vi.fn();
    const cleanup = vi.fn(async () => true);
    const recovered = new GhostManager({ getRootDir: () => rootDir, recordBuiltinTombstone: tombstone,
      onUninstallSourceState: cleanup, isTrustedBundledId: () => true });
    const receipt = path.join(manager.approvalStateRoot(), relId + '.json');
    const originalOpen = fs.openSync;
    const open = state === 'unreadable' ? vi.spyOn(fs, 'openSync').mockImplementation((file, ...args) => {
      if (file === receipt) throw Object.assign(new Error('receipt unavailable'), { code: 'EACCES' });
      return originalOpen(file, ...args);
    }) : undefined;
    try {
      await recovered.retryInterruptedMutationsAfterDbReady();
      expect(fs.existsSync(trashDir)).toBe(true);
      expect(store.readPendingMutationSync(relId).state).toBe('valid');
      expect(tombstone).not.toHaveBeenCalled();
      expect(cleanup).not.toHaveBeenCalled();
    } finally {
      open?.mockRestore();
      recovered.disposeNotificationIndex();
    }
  });

  it.skipIf(!canLinkFile)('retains a legacy journal when its receipt turns into a dangling symlink before the read', async () => {
    const cindy = await makeCindy('legacy-race.cindy', goodManifest());
    const installed = await manager.install(cindy);
    if (!('ghost' in installed)) throw new Error('expected installation');
    const relId = installedGhostPhysicalRelId(installed.ghost);
    const store = new GhostInstallReceiptStore(() => manager.approvalStateRoot());
    const receipt = path.join(manager.approvalStateRoot(), relId + '.json');
    const trashId = crypto.randomUUID();
    const trashDir = path.join(path.dirname(installed.ghost.dir), '.cindy-uninstall-' + trashId);
    fs.renameSync(installed.ghost.dir, trashDir);
    const markerPath = store.pendingMutationPath(relId);
    fs.mkdirSync(path.dirname(markerPath), { recursive: true });
    fs.writeFileSync(markerPath, JSON.stringify({ version: 2, id: relId, kind: 'uninstall', trashId,
      privateStateStoragePart: installedGhostStoragePart(installed.ghost), builtinTombstone: true }));
    const tombstone = vi.fn();
    const cleanup = vi.fn(async () => true);
    const actualOpen = fs.openSync as (...args: unknown[]) => number;
    const noFollow = fs.constants.O_NOFOLLOW;
    let raced = false;
    const open = vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
      if (!raced && target === receipt) {
        raced = true;
        fs.unlinkSync(receipt);
        fs.symlinkSync(path.join(workDir, 'missing-receipt-target'), receipt, 'file');
        return actualOpen(target, typeof flags === 'number' && noFollow ? flags & ~noFollow : flags, ...rest);
      }
      return actualOpen(target, flags, ...rest);
    }) as typeof fs.openSync);
    const recovered = new GhostManager({ getRootDir: () => rootDir, recordBuiltinTombstone: tombstone,
      onUninstallSourceState: cleanup, isTrustedBundledId: () => true });
    try {
      await recovered.retryInterruptedMutationsAfterDbReady();
      expect(fs.existsSync(trashDir)).toBe(true);
      expect(fs.lstatSync(receipt).isSymbolicLink()).toBe(true);
      expect(store.readPendingMutationSync(relId).state).toBe('valid');
      expect(tombstone).not.toHaveBeenCalled();
      expect(cleanup).not.toHaveBeenCalled();
      expect(store.readForRecovery(relId, undefined, true).state).toBe('unreadable');
    } finally {
      open.mockRestore();
      recovered.disposeNotificationIndex();
    }
  });
  it.skipIf(!canLinkFile)('retains a legacy journal when its receipt is a dangling symlink without O_NOFOLLOW', async () => {
    const cindy = await makeCindy('legacy-dangling.cindy', goodManifest());
    const installed = await manager.install(cindy);
    if (!('ghost' in installed)) throw new Error('expected installation');
    const relId = installedGhostPhysicalRelId(installed.ghost);
    const store = new GhostInstallReceiptStore(() => manager.approvalStateRoot());
    const receipt = path.join(manager.approvalStateRoot(), relId + '.json');
    const trashId = crypto.randomUUID();
    const trashDir = path.join(path.dirname(installed.ghost.dir), '.cindy-uninstall-' + trashId);
    fs.renameSync(installed.ghost.dir, trashDir);
    fs.unlinkSync(receipt);
    fs.symlinkSync(path.join(workDir, 'missing-receipt-target'), receipt, 'file');
    const markerPath = store.pendingMutationPath(relId);
    fs.mkdirSync(path.dirname(markerPath), { recursive: true });
    fs.writeFileSync(markerPath, JSON.stringify({ version: 2, id: relId, kind: 'uninstall', trashId }));
    const tombstone = vi.fn();
    const cleanup = vi.fn(async () => true);
    const actualOpen = fs.openSync as (...args: unknown[]) => number;
    const noFollow = fs.constants.O_NOFOLLOW;
    const open = vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
      if (target === receipt && typeof flags === 'number' && noFollow) {
        return actualOpen(target, flags & ~noFollow, ...rest);
      }
      return actualOpen(target, flags, ...rest);
    }) as typeof fs.openSync);
    const recovered = new GhostManager({ getRootDir: () => rootDir, recordBuiltinTombstone: tombstone,
      onUninstallSourceState: cleanup, isTrustedBundledId: () => true });
    try {
      await recovered.retryInterruptedMutationsAfterDbReady();
      expect(fs.existsSync(trashDir)).toBe(true);
      expect(fs.lstatSync(receipt).isSymbolicLink()).toBe(true);
      expect(store.readPendingMutationSync(relId).state).toBe('valid');
      expect(tombstone).not.toHaveBeenCalled();
      expect(cleanup).not.toHaveBeenCalled();
      expect(store.readForRecovery(relId, undefined, true).state).toBe('unreadable');
    } finally {
      open.mockRestore();
      recovered.disposeNotificationIndex();
    }
  });

  it('finishes a legacy uninstall journal with private state and trash before reinstall', async () => {
    const cleanup = vi.fn(async () => true);
    const tombstone = vi.fn();
    const local = new GhostManager({ getRootDir: () => rootDir, onUninstallSourceState: cleanup,
      recordBuiltinTombstone: tombstone, isTrustedBundledId: () => true });
    try {
      const cindy = await makeCindy('a.cindy', goodManifest());
      const installed = await local.install(cindy);
      if (!('ghost' in installed)) throw new Error('expected installation');
      const relId = installedGhostPhysicalRelId(installed.ghost);
      const store = new GhostInstallReceiptStore(() => local.approvalStateRoot());
      const trashId = crypto.randomUUID();
      const trashDir = path.join(path.dirname(installed.ghost.dir), '.cindy-uninstall-' + trashId);
      fs.renameSync(installed.ghost.dir, trashDir);
      const marker = store.pendingMutationPath(relId);
      fs.mkdirSync(path.dirname(marker), { recursive: true });
      fs.writeFileSync(marker, JSON.stringify({ version: 2, id: relId, kind: 'uninstall', trashId,
        privateStateStoragePart: installedGhostStoragePart(installed.ghost), builtinTombstone: true }));
      await store.remove(relId);

      expect(await local.install(cindy)).toHaveProperty('ghost');
      expect(cleanup).toHaveBeenCalledOnce();
      expect(tombstone).toHaveBeenCalledWith('hello');
      expect(fs.existsSync(trashDir)).toBe(false);
      expect(store.readPendingMutationSync(relId)).toEqual({ state: 'missing' });
      expect(store.readForRecovery(relId).state).toBe('approved');
    } finally {
      local.disposeNotificationIndex();
    }
  });

  it('finishes a legacy uninstall journal with private state and trash at startup', async () => {
    const cindy = await makeCindy('a.cindy', goodManifest());
    const installed = await manager.install(cindy);
    if (!('ghost' in installed)) throw new Error('expected installation');
    const relId = installedGhostPhysicalRelId(installed.ghost);
    const store = new GhostInstallReceiptStore(() => manager.approvalStateRoot());
    const trashId = crypto.randomUUID();
    const trashDir = path.join(path.dirname(installed.ghost.dir), '.cindy-uninstall-' + trashId);
    fs.renameSync(installed.ghost.dir, trashDir);
    const marker = store.pendingMutationPath(relId);
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, JSON.stringify({ version: 2, id: relId, kind: 'uninstall', trashId,
      privateStateStoragePart: installedGhostStoragePart(installed.ghost), builtinTombstone: true }));
    await store.remove(relId);
    const cleanup = vi.fn(async () => true);
    const tombstone = vi.fn();
    const recovered = new GhostManager({ getRootDir: () => rootDir, onUninstallSourceState: cleanup,
      recordBuiltinTombstone: tombstone, isTrustedBundledId: () => true });
    try {
      await recovered.retryInterruptedMutationsAfterDbReady();
      expect(cleanup).toHaveBeenCalledOnce();
      expect(tombstone).toHaveBeenCalledWith('hello');
      expect(fs.existsSync(trashDir)).toBe(false);
      expect(store.readPendingMutationSync(relId)).toEqual({ state: 'missing' });
      expect(await recovered.install(cindy)).toHaveProperty('ghost');
    } finally {
      recovered.disposeNotificationIndex();
    }
  });

  it('keeps a legacy uninstall journal when private state cleanup has not finished', async () => {
    const cleanup = vi.fn(async () => false);
    const local = new GhostManager({ getRootDir: () => rootDir, onUninstallSourceState: cleanup });
    try {
      const cindy = await makeCindy('a.cindy', goodManifest());
      const installed = await local.install(cindy);
      if (!('ghost' in installed)) throw new Error('expected installation');
      const relId = installedGhostPhysicalRelId(installed.ghost);
      const store = new GhostInstallReceiptStore(() => local.approvalStateRoot());
      fs.rmSync(installed.ghost.dir, { recursive: true, force: true });
      const marker = store.pendingMutationPath(relId);
      fs.mkdirSync(path.dirname(marker), { recursive: true });
      fs.writeFileSync(marker, JSON.stringify({ version: 1, id: relId, kind: 'uninstall',
        privateStateStoragePart: installedGhostStoragePart(installed.ghost) }));
      await store.remove(relId);

      expect(await local.install(cindy)).toHaveProperty('rejection.code', 'uninstall-cleanup-pending');
      expect(cleanup).toHaveBeenCalledOnce();
      expect(store.readPendingMutationSync(relId)).not.toEqual({ state: 'missing' });
    } finally {
      local.disposeNotificationIndex();
    }
  });

  it.each(['package present', 'corrupt receipt'] as const)(
    'keeps a legacy uninstall journal with a %s fail-closed', async kind => {
      const cindy = await makeCindy('a.cindy', goodManifest());
      const installed = await manager.install(cindy);
      if (!('ghost' in installed)) throw new Error('expected installation');
      const relId = installedGhostPhysicalRelId(installed.ghost);
      const store = new GhostInstallReceiptStore(() => manager.approvalStateRoot());
      const marker = store.pendingMutationPath(relId);
      fs.mkdirSync(path.dirname(marker), { recursive: true });
      fs.writeFileSync(marker, JSON.stringify({ version: 1, id: relId, kind: 'uninstall' }));
      if (kind === 'corrupt receipt') {
        fs.rmSync(installed.ghost.dir, { recursive: true, force: true });
        fs.writeFileSync(path.join(manager.approvalStateRoot(), relId + '.json'), '{');
      }

      expect(await manager.install(cindy)).toHaveProperty('rejection.code',
        kind === 'package present' ? 'uninstall-startup-cleanup-pending' : 'uninstall-cleanup-pending');
      expect(store.readPendingMutationSync(relId)).not.toEqual({ state: 'missing' });
      if (kind === 'package present') {
        expect(fs.existsSync(path.join(installed.ghost.dir, 'ghost.json'))).toBe(true);
        expect(store.readForRecovery(relId).state).toBe('approved');
      } else {
        expect(fs.readFileSync(path.join(manager.approvalStateRoot(), relId + '.json'), 'utf8')).toBe('{');
      }
    },
  );

  it('holds the cross-process lock until legacy private state cleanup finishes', async () => {
    const cindy = await makeCindy('a.cindy', goodManifest());
    const installed = await manager.install(cindy);
    if (!('ghost' in installed)) throw new Error('expected installation');
    const relId = installedGhostPhysicalRelId(installed.ghost);
    const store = new GhostInstallReceiptStore(() => manager.approvalStateRoot());
    const part = installedGhostStoragePart(installed.ghost);
    const privateDir = path.join(workDir, 'ghost-private-state', part);
    const privateFile = path.join(privateDir, 'v2-private.json');
    fs.mkdirSync(privateDir, { recursive: true });
    fs.writeFileSync(privateFile, 'old private state');
    const marker = store.pendingMutationPath(relId);
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, JSON.stringify({ version: 1, id: relId, kind: 'uninstall',
      privateStateStoragePart: part }));
    fs.rmSync(installed.ghost.dir, { recursive: true, force: true });
    await store.remove(relId);

    const cleanupEntered = Promise.withResolvers<void>();
    const releaseCleanup = Promise.withResolvers<void>();
    const cleanup = vi.fn(async () => {
      cleanupEntered.resolve();
      await releaseCleanup.promise;
      fs.rmSync(privateDir, { recursive: true, force: true });
      return true;
    });
    const a = new GhostManager({ getRootDir: () => rootDir, onUninstallSourceState: cleanup });
    const b = new GhostManager({ getRootDir: () => rootDir, onUninstallSourceState: async () => true });
    let recovery: Promise<void> | undefined;
    let install: Promise<Awaited<ReturnType<GhostManager['install']>>> | undefined;
    try {
      recovery = a.retryInterruptedMutationsAfterDbReady();
      await cleanupEntered.promise;

      let installSettled = false;
      install = b.install(await makeCindy('a.cindy', { ...goodManifest(), version: '2.0.0' }))
        .then(result => { installSettled = true; return result; });
      // real-wait: observe that the concurrent reinstall cannot settle while cleanup holds the cross-process lock
      await new Promise(resolve => setTimeout(resolve, 500));
      expect(installSettled).toBe(false);

      releaseCleanup.resolve();
      await recovery;
      const replacement = await install;
      if (!('ghost' in replacement)) throw new Error(JSON.stringify(replacement));
      expect(replacement.ghost.manifest.version).toBe('2.0.0');
      expect(store.readForRecovery(relId)).toMatchObject({ state: 'approved' });
      expect(store.readPendingMutationSync(relId)).toEqual({ state: 'missing' });
      fs.mkdirSync(privateDir, { recursive: true });
      fs.writeFileSync(privateFile, 'v2 private state');
      expect(fs.readFileSync(privateFile, 'utf8')).toBe('v2 private state');
    } finally {
      releaseCleanup.resolve();
      await Promise.allSettled([recovery, install]);
      a.disposeNotificationIndex();
      b.disposeNotificationIndex();
    }
  });

  it('aborts legacy startup recovery when a replacement package and approval appear before the lock', async () => {
    const cindy = await makeCindy('a.cindy', goodManifest());
    const installed = await manager.install(cindy);
    if (!('ghost' in installed)) throw new Error('expected installation');
    const relId = installedGhostPhysicalRelId(installed.ghost);
    const store = new GhostInstallReceiptStore(() => manager.approvalStateRoot());
    const part = installedGhostStoragePart(installed.ghost);
    const privateDir = path.join(workDir, 'ghost-private-state', part);
    const privateFile = path.join(privateDir, 'v2-private.json');
    const receiptPath = path.join(manager.approvalStateRoot(), relId + '.json');
    const approvedBytes = fs.readFileSync(receiptPath);
    fs.mkdirSync(privateDir, { recursive: true });
    fs.writeFileSync(privateFile, 'old private state');
    const marker = store.pendingMutationPath(relId);
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, JSON.stringify({ version: 1, id: relId, kind: 'uninstall',
      privateStateStoragePart: part }));
    fs.rmSync(installed.ghost.dir, { recursive: true, force: true });
    await store.remove(relId);

    const cleanup = vi.fn(async () => true);
    let injected = false;
    const lock = vi.spyOn(GhostManager.prototype, 'withInstallApprovalLock').mockImplementation(async (id, run) => {
      if (id === relId && !injected) {
        injected = true;
        fs.mkdirSync(installed.ghost.dir, { recursive: true });
        fs.writeFileSync(path.join(installed.ghost.dir, 'v2.json'), 'v2 package');
        fs.writeFileSync(receiptPath, approvedBytes);
        fs.writeFileSync(privateFile, 'v2 private state');
      }
      return run();
    });
    const recovered = new GhostManager({ getRootDir: () => rootDir, onUninstallSourceState: cleanup });
    let recovery: Promise<void> | undefined;
    try {
      recovery = recovered.retryInterruptedMutationsAfterDbReady();
      await recovery;

      expect(cleanup).not.toHaveBeenCalled();
      expect(store.readPendingMutationSync(relId)).toMatchObject({ state: 'valid', mutation: { kind: 'uninstall' } });
      expect(fs.readFileSync(path.join(installed.ghost.dir, 'v2.json'), 'utf8')).toBe('v2 package');
      expect(store.readForRecovery(relId).state).toBe('approved');
      expect(fs.readFileSync(privateFile, 'utf8')).toBe('v2 private state');
    } finally {
      await Promise.allSettled([recovery]);
      lock.mockRestore();
      recovered.disposeNotificationIndex();
    }
  });

  it('aborts legacy startup recovery when an unreadable approval receipt appears before the lock', async () => {
    const cindy = await makeCindy('a.cindy', goodManifest());
    const installed = await manager.install(cindy);
    if (!('ghost' in installed)) throw new Error('expected installation');
    const relId = installedGhostPhysicalRelId(installed.ghost);
    const store = new GhostInstallReceiptStore(() => manager.approvalStateRoot());
    const part = installedGhostStoragePart(installed.ghost);
    const privateDir = path.join(workDir, 'ghost-private-state', part);
    const privateFile = path.join(privateDir, 'v2-private.json');
    const receiptPath = path.join(manager.approvalStateRoot(), relId + '.json');
    fs.mkdirSync(privateDir, { recursive: true });
    fs.writeFileSync(privateFile, 'old private state');
    const marker = store.pendingMutationPath(relId);
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, JSON.stringify({ version: 1, id: relId, kind: 'uninstall',
      privateStateStoragePart: part }));
    fs.rmSync(installed.ghost.dir, { recursive: true, force: true });
    await store.remove(relId);

    const cleanup = vi.fn(async () => true);
    let injected = false;
    const lock = vi.spyOn(GhostManager.prototype, 'withInstallApprovalLock').mockImplementation(async (id, run) => {
      if (id === relId && !injected) {
        injected = true;
        fs.writeFileSync(receiptPath, '{');
      }
      return run();
    });
    const recovered = new GhostManager({ getRootDir: () => rootDir, onUninstallSourceState: cleanup });
    let recovery: Promise<void> | undefined;
    try {
      recovery = recovered.retryInterruptedMutationsAfterDbReady();
      await recovery;

      expect(cleanup).not.toHaveBeenCalled();
      expect(store.readPendingMutationSync(relId)).toMatchObject({ state: 'valid', mutation: { kind: 'uninstall' } });
      expect(store.readForRecovery(relId).state).not.toBe('missing');
      expect(fs.readFileSync(privateFile, 'utf8')).toBe('old private state');
    } finally {
      await Promise.allSettled([recovery]);
      lock.mockRestore();
      recovered.disposeNotificationIndex();
    }
  });
});

describe('GhostManager · list', () => {
  it.each(['root', 'namespaces', 'namespace', 'install'] as const)('async scan refuses an incomplete %s view without changing the registry', async (scope) => {
    await manager.install(await makeCindy('unreadable-async.cindy', goodManifest()));
    const registryPath = path.join(workDir, 'ghosts-install-state', 'plugin-instances.v2.json');
    const before = fs.readFileSync(registryPath, 'utf8');
    const target = scope === 'root' ? rootDir : scope === 'namespaces'
      ? path.join(rootDir, '_ns') : scope === 'namespace'
      ? path.join(rootDir, '_ns', '_root') : path.join(rootDir, '_ns', '_root', 'hello');
    const refresh = manager.createBackgroundRefresh();
    const fail = () => { throw Object.assign(new Error('scan unavailable'), { code: 'EACCES' }); };
    const readdir = fs.promises.readdir;
    const lstat = fs.promises.lstat;
    const read = scope === 'install'
      ? vi.spyOn(fs.promises, 'lstat').mockImplementation(((file: never, options: never) => {
          if (String(file) === target) fail();
          return lstat(file, options);
        }) as never)
      : vi.spyOn(fs.promises, 'readdir').mockImplementation(((dir: never, options: never) => {
          if (String(dir) === target) fail();
          return readdir(dir, options);
        }) as never);
    try {
      await expect(refresh.list()).rejects.toThrow('scan unavailable');
      expect(fs.readFileSync(registryPath, 'utf8')).toBe(before);
    } finally {
      read.mockRestore();
    }
    expect((await refresh.list())[0]).toMatchObject({ enabled: true, approval: { state: 'approved' } });
  });

  it('reuses one scan inside a refresh and reads current approval in the next refresh', async () => {
    await manager.install(await makeCindy('refresh.cindy', goodManifest()));
    const read = vi.spyOn(GhostInstallReceiptStore.prototype, 'readAsync');
    try {
      const refresh = manager.createBackgroundRefresh();
      const lists = await Promise.all([refresh.list(), refresh.list()]);
      for (let i = 0; i < 4; i++) expect((await refresh.list())[0].enabled).toBe(true);
      expect(lists[0]).toEqual(lists[1]);
      expect(read).toHaveBeenCalledTimes(1);
      const receiptPath = path.join(workDir, 'ghosts-install-state', '_ns', '_root', 'hello.json');
      await fs.promises.writeFile(receiptPath, '{invalid');
      expect((await manager.createBackgroundRefresh().list())[0]).toMatchObject({ enabled: false, approval: { state: 'invalid' } });
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      read.mockRestore();
    }
  });

  it.each(['disable', 'install', 'uninstall'] as const)('invalidates a refresh after a queued %s', async (change) => {
    await manager.install(await makeCindy('refresh.cindy', goodManifest()));
    const refresh = manager.createBackgroundRefresh();
    expect((await refresh.list())[0].enabled).toBe(true);
    const mutation = change === 'disable' ? manager.setEnabled('hello', false)
      : change === 'uninstall' ? manager.uninstall('hello')
      : manager.install(await makeCindy('new.cindy', goodManifest('other')));
    const listing = refresh.list();
    await mutation;
    const current = await listing;
    if (change === 'disable') expect(current[0].enabled).toBe(false);
    if (change === 'uninstall') expect(current).toEqual([]);
    if (change === 'install') expect(current.map((ghost) => ghost.manifest.id)).toEqual(['hello', 'other']);
  });

  it('rejects a cached refresh after the owner generation changes', async () => {
    let owner = '1';
    manager = new GhostManager({ getRootDir: () => rootDir, getOwnerContextKey: () => owner });
    await manager.install(await makeCindy('refresh.cindy', goodManifest()));
    const refresh = manager.createBackgroundRefresh();
    await refresh.list();
    owner = '2';
    await expect(refresh.list()).rejects.toThrow(/owner context changed/);
  });

  it('async scan reads fresh receipts without using the synchronous receipt reader', async () => {
    const sourceFacts: unknown[] = [];
    manager = new GhostManager({ getRootDir: () => rootDir,
      sourcesForInstance: (_record, fact) => { sourceFacts.push(fact); return {}; },
    });
    await manager.install(await makeCindy('async.cindy', goodManifest()));
    sourceFacts.length = 0;
    const syncRead = vi.spyOn(GhostInstallReceiptStore.prototype, 'readForRecovery');
    try {
      const first = await manager.listAsync();
      expect(first[0]).toMatchObject({ enabled: true, approval: { state: 'approved' } });
      expect(sourceFacts).toContainEqual(expect.objectContaining({ ghostId: 'hello', revision: first[0].approval.state === 'approved' ? first[0].approval.revision : '' }));
      expect(syncRead).not.toHaveBeenCalled();
      const receiptPath = path.join(workDir, 'ghosts-install-state', '_ns', '_root', 'hello.json');
      await fs.promises.writeFile(receiptPath, '{invalid');
      expect((await manager.listAsync())[0]).toMatchObject({ enabled: false, approval: { state: 'invalid' } });
    } finally {
      syncRead.mockRestore();
    }
  });

  it('reuses listing source facts and retries when they change across an async yield', async () => {
    await manager.install(await makeCindy('batch-a.cindy', goodManifest('first')));
    await manager.install(await makeCindy('batch-b.cindy', goodManifest('second')));
    let revision = 0;
    const prepare = vi.fn(() => {
      const captured = revision;
      return {
        project: () => {
          if (captured === 0) revision = 1;
          return { publishingSource: undefined };
        },
        isCurrent: () => revision === captured,
      };
    });
    const single = vi.fn(() => ({}));
    manager = new GhostManager({ getRootDir: () => rootDir, sourcesForInstance: single,
      prepareListingSources: prepare });
    expect((await manager.listAsync()).map((ghost) => ghost.manifest.id)).toEqual(['first', 'second']);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(single).not.toHaveBeenCalled();
    prepare.mockClear();
    expect(manager.list()).toHaveLength(2);
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  function listingManager(
    ledger: PluginMarketLedger,
    subject: string | null = null,
    broadcast = vi.fn<(ghosts: InstalledGhost[]) => void>(),
  ): GhostManager {
    return productionManager({
      GhostManager: class extends GhostManager {
        constructor(options: GhostManagerOptions) {
          super({ getRootDir: options.getRootDir, onChanged: options.onChanged, prepareListingSources: options.prepareListingSources,
            sourcesForInstance: options.sourcesForInstance });
        }
      },
      brainRootDir: () => rootDir,
      activeOwnerScopeKey: () => 'owner',
      broadcastGhostsChanged: broadcast,
      getResolvedMainLocale: () => 'zh-CN',
      loadGhostTrustRegistry: () => ({}),
      isTrustedBundledSource: () => false,
      log: { warn: vi.fn(), info: vi.fn() },
      getGhostSetupManifestTracker: () => ({ seed: vi.fn() }),
      getPluginMarketLedger: () => ledger,
      getActiveAppSession: () => ({ mode: subject ? 'cloud' : 'signed-out', dataOwnerId: subject, generation: 1 }),
      resolveDefaultInstallSubject: (session: { dataOwnerId: string | null }) => session.dataOwnerId,
      projectPluginPublishingSource,
      projectPluginInstallationSource,
      projectPluginDefaultSidebarPlacement,
      projectPluginOrganizationAdopted,
    }).getGhostManager();
  }

  it.each(['commit', 'rollback', 'post-commit-error', 'receipt-install-revoked', 'receipt-review-revoked', 'receipt-review-other-supplier'] as const)('keeps market update admission closed until %s, preserving sidebar policy and opt-out', async outcome => {
    const owner = 'market-user';
    const pluginId = `c${'a'.repeat(24)}`;
    const namespace = 'acme';
    const ledger = new PluginMarketLedger(path.join(workDir, 'market', 'ledger.v1.json'));
    const broadcast = vi.fn<(ghosts: InstalledGhost[]) => void>();
    const spawnIfResident = vi.fn();
    const recordGhostAdded = vi.fn();
    const notePluginRosterInstallation = vi.fn();
    manager = listingManager(ledger, owner, broadcast);
    const log = { warn: vi.fn() };
    const gate = new PluginRetirement({ log: { warn() {} }, identity: id => {
      const ghost = manager.list().find(item => installedGhostStoragePart(item) === id);
      return ghost?.approval.state === 'approved' ? { owner, revision: ghost.approval.revision } : null;
    }, invalidate() {}, revoke: async () => {} });
    const blocked = (id: string) => {
      expect(gate.admit(id)).not.toBeNull();
      expect(() => gate.begin(id)).toThrow(PluginLifecycleInvalidated);
    };
    const originalUpdate = manager.update.bind(manager);
    vi.spyOn(manager, 'update').mockImplementation(async (...args) => {
      const id = installedGhostStoragePart(manager.list()[0]!);
      blocked(id); await Promise.resolve(); blocked(id);
      if (outcome === 'rollback') throw new Error('rolled back');
      const result = await originalUpdate(...args); blocked(id); return result;
    });
    spawnIfResident.mockImplementation((ghost: InstalledGhost) => { expect(gate.admit(installedGhostStoragePart(ghost))).toBeNull(); });
    const { installOrUpdateMarketGhostPackage } = productionMarketInstaller({
      ...ghostInstallConsent, withGhostInstallLock, bindPendingMarketRecordToInspectedPackage,
      createDesktopGhostPackageInstaller,
      blockedInstanceRegistryMarketError, createPluginLogicalIdentity,
      findInstalledGhostByIdentity, organizationMarketPlacementError, hasDeliveryNamespace,
      ghostManifestDigest, throwIpcError, log, broadcastGhostsChanged: broadcast, spawnIfResident, recordGhostAdded,
      notePluginRosterInstallation,
      getGhostManager: () => manager, getActiveAppSession: () => ({ dataOwnerId: owner }),
      captureGhostMutationOwner: () => owner, isSameGhostMutationOwner: () => true, beginGhostMutation: () => () => {},
      rejectReservedPublisherSlug() {}, requireGhostAvailableForActiveSession() {},
      rejectUnauthorizedTokenBroker() {}, bindPluginUsage: async () => {},
      getGhostBrowserExtensionSlot: () => ({ prepareUpdate: async () => () => {} }),
      getGhostRuntime: () => ({ stop() {}, resetFuse() {} }),
      pluginDeviceSync: { beginMutation: () => () => {} },
      stopPluginAppInstance: async () => {},
      pluginRetirement: gate,
      stopGhostNodeRuntimeForUpdate: async (ghost: InstalledGhost) => gate.retire(installedGhostStoragePart(ghost)),
      getGhostAgentSlot: () => ({ clearGhost() {} }),
      getGhostErrandSlot: () => ({ clearGhost() {} }),
      withActiveOwnerGhostOauthMutationLock: (_id: string, run: () => unknown) => run(),
      getGhostOauthAccountManager: () => ({ prepareAccountsForChangedClients() {} }),
    });
    let installed: InstalledGhost | undefined;
    const versions = outcome === 'receipt-install-revoked' ? ['1.0.0'] : ['1.0.0', '2.0.0'];
    for (const version of versions) {
      const mainView = { html: 'main.html', title: 'Hello' };
      const file = await makeCindy(`market-${version}.cindy`, {
        ...goodManifest(), slots: ['tool', 'main-view'], version, mainView,
      }, { 'main.html': '<main>Hello</main>' });
      const record = {
        ghostId: 'hello', pluginId, namespace, scope: 'organization' as const, organizationId: 'org-1',
        releaseId: version, version, source: 'market' as const, installed: true, defaultInstall: true,
        sha256: crypto.createHash('sha256').update(await fs.promises.readFile(file)).digest('hex'),
        updatedAt: '2026-01-01T00:00:00.000Z',
      };
      broadcast.mockClear();
      const interceptReceipt = outcome === 'receipt-install-revoked' || (version === '2.0.0' && outcome.startsWith('receipt-review-'));
      const remainingSuppliers = new Set(['byok-a', ...(outcome === 'receipt-review-other-supplier' ? ['byok-b'] : [])]);
      const rejectReceipt = interceptReceipt && remainingSuppliers.size === 1;
      let receiptWritten = false;
      const receiptPath = path.join(manager.approvalStateRoot(), '_ns', namespace, 'hello.json');
      const previousReceipt = fs.existsSync(receiptPath) ? await fs.promises.readFile(receiptPath, 'utf8') : undefined;
      const inspected = interceptReceipt && installed ? await manager.inspect(file, 'stored-release') : undefined;
      if (inspected && 'rejection' in inspected) throw new Error(inspected.rejection.reason);
      const consent = inspected && installed ? await obtainGhostInstallConsent({
        mode: 'prompt', initiator: 'user', origin: 'market', trust: inspected.trust.level,
        force: true, prompt: async () => true,
      }, installed, inspected.manifest, inspected.packageSha256) : { mode: 'exempt', reason: 'server-default-install' } as const;
      const writeFile = fs.promises.writeFile;
      const receiptWrite = interceptReceipt ? vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (target, data, options) => {
        await writeFile(target, data, options);
        if (path.dirname(String(target)) !== manager.approvalStateRoot() || !path.basename(String(target)).startsWith('._ns.acme.hello-')) return;
        const manifestFile = path.join(rootDir, '_ns', namespace, 'hello', 'ghost.json');
        expect(JSON.parse(await fs.promises.readFile(manifestFile, 'utf8')).version).toBe(version);
        expect(fs.existsSync(receiptPath) ? await fs.promises.readFile(receiptPath, 'utf8') : undefined).toBe(previousReceipt);
        remainingSuppliers.delete('byok-a');
        receiptWritten = true;
      }) : undefined;
      const updating = installOrUpdateMarketGhostPackage(file, {
        ghostId: 'hello', pluginId, namespace, version, pendingMarketRecord: record,
        consent,
        ...(interceptReceipt ? { assertMutationCurrent() {
          if (remainingSuppliers.size === 0) throw new Error('BYOK qualification revoked');
        } } : {}),
        ...(installed ? { expectedInstalledApproval: ghostInstallApprovalToken(installed.approval) } : {}),
        afterCommitInLock: async () => {
          await Promise.resolve();
          expect(broadcast).not.toHaveBeenCalled();
          if (version === '2.0.0') blocked(installedGhostStoragePart(installed!));
          ledger.upsertInstallation(record);
          if (version === '2.0.0' && outcome === 'post-commit-error') throw new Error('after commit failed');
        },
      });
      if (rejectReceipt) {
        try {
          await expect(updating).rejects.toThrow();
          expect(receiptWritten).toBe(true);
          expect(manager.list().map(ghost => ghost.manifest.version)).toEqual(installed ? ['1.0.0'] : []);
          expect(fs.existsSync(receiptPath) ? await fs.promises.readFile(receiptPath, 'utf8') : undefined).toBe(previousReceipt);
          expect(ledger.installationForPlugin({ ghostId: 'hello', namespace })?.version).toBe(installed?.manifest.version);
        } finally { receiptWrite?.mockRestore(); }
        if (!installed) return;
        continue;
      }
      if (version === '2.0.0' && (outcome === 'rollback' || outcome === 'post-commit-error')) {
        await expect(updating).rejects.toThrow(outcome === 'rollback' ? 'rolled back' : 'after commit failed');
        const current = manager.list()[0]!;
        expect(current.manifest.version).toBe(outcome === 'rollback' ? '1.0.0' : '2.0.0');
        expect(gate.admit(installedGhostStoragePart(current))).toBeNull();
        continue;
      }
      try { installed = await updating; }
      finally { receiptWrite?.mockRestore(); }
      if (interceptReceipt) expect(receiptWritten).toBe(true);
      expect(broadcast).toHaveBeenCalledExactlyOnceWith([
        expect.objectContaining({ manifest: expect.objectContaining({ version }), defaultSidebarPlacement: 'top' }),
      ]);
    }
    expect(recordGhostAdded).toHaveBeenCalledOnce();
    expect(notePluginRosterInstallation).toHaveBeenCalledExactlyOnceWith('_ns__acme__hello');
    expect(spawnIfResident).toHaveBeenCalledTimes(2);
    const row = ledger.installationForPlugin({ ghostId: 'hello', namespace })!;
    ledger.markRemovedRecord(row, owner);
    ledger.upsertInstallation(row);
    const [ghost] = await manager.listAsync();
    expect(ghost?.installationSource?.kind).toBe('organization');
    expect(ghost?.defaultSidebarPlacement).toBeUndefined();
  });

  it.each([null, 'acme'] as const)('keeps instance and listing sources without a placement subject (%s)', async namespace => {
    const pluginId = `c${'a'.repeat(24)}`;
    const file = await makeCindy('market.cindy', goodManifest());
    const ledger = new PluginMarketLedger(path.join(workDir, 'market', 'ledger.v1.json'));
    ledger.upsertInstallation({
      ghostId: 'hello', pluginId, namespace, scope: namespace === null ? 'public' : 'organization',
      organizationId: namespace === null ? null : 'org-1',
      releaseId: 'release', version: '1.0.0', source: 'market', installed: true, defaultInstall: true,
      sha256: crypto.createHash('sha256').update(await fs.promises.readFile(file)).digest('hex'),
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    manager = listingManager(ledger);
    const installed = await manager.install(file, { namespace, registrySource: 'market', pluginId });
    if (!('ghost' in installed)) throw new Error('market fixture did not install');
    const expected = {
      installationSource: namespace === null ? { kind: 'market' } : { kind: 'organization', namespace },
      publishingSource: namespace === null ? { kind: 'public-market', pluginId } : { kind: 'unavailable' },
    };
    const instance = manager.findInstalledInstance(installedGhostStoragePart(installed.ghost));
    expect(instance).toMatchObject(expected);
    expect(instance?.defaultSidebarPlacement).toBeUndefined();
    const ghosts = await manager.listAsync();
    expect(ghosts).toMatchObject([expected]);
    expect(ghosts[0]?.defaultSidebarPlacement).toBeUndefined();
  });

  it('lists a public market install with the organization-added mark the ledger holds, and drops it with the ledger', async () => {
    const pluginId = `c${'a'.repeat(24)}`;
    const file = await makeCindy('market.cindy', goodManifest());
    const ledger = new PluginMarketLedger(path.join(workDir, 'market', 'ledger.v1.json'));
    const record = {
      ghostId: 'hello', pluginId, namespace: null, scope: 'public' as const, organizationId: null,
      releaseId: 'release', version: '1.0.0', source: 'market' as const, installed: true,
      sha256: crypto.createHash('sha256').update(await fs.promises.readFile(file)).digest('hex'),
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    ledger.upsertInstallation(record);
    manager = listingManager(ledger);
    const installed = await manager.install(file, { namespace: null, registrySource: 'market', pluginId });
    if (!('ghost' in installed)) throw new Error('market fixture did not install');
    expect((await manager.listAsync())[0]?.organizationAdopted).toBeUndefined();
    expect(ledger.updateOrganizationAdopted(record, true)).toBe(true);
    const adopted = (await manager.listAsync())[0];
    expect(adopted).toMatchObject({
      organizationAdopted: true, namespace: null,
      installationSource: { kind: 'market' }, publishingSource: { kind: 'public-market', pluginId },
    });
    expect(adopted?.defaultSidebarPlacement).toBeUndefined();
    expect(ledger.updateOrganizationAdopted({ ...record, organizationAdopted: true }, false)).toBe(true);
    expect((await manager.listAsync())[0]?.organizationAdopted).toBeUndefined();
  });

  it('shows unknown in installed plugin lists while the approval revision stays out of sync', async () => {
    const pluginId = `c${'a'.repeat(24)}`;
    const file = await makeCindy('market.cindy', goodManifest());
    const ledger = new PluginMarketLedger(path.join(workDir, 'market', 'ledger.v1.json'));
    ledger.upsertInstallation({
      ghostId: 'hello', pluginId, namespace: null, scope: 'public', organizationId: null,
      releaseId: 'release', version: '1.0.0', source: 'market', installed: true,
      sha256: crypto.createHash('sha256').update(await fs.promises.readFile(file)).digest('hex'),
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    manager = listingManager(ledger);
    const installed = await manager.install(file, {
      namespace: null, registrySource: 'market', pluginId, trustOverride: 'cindy-official',
    });
    if (!('ghost' in installed)) throw new Error('market fixture did not install');
    expect(manager.list()).toMatchObject([{ installationSource: { kind: 'official' } }]);

    const receipt = manager.readApprovedInstallReceipt(installedGhostStoragePart(installed.ghost));
    if (!receipt) throw new Error('missing approved receipt');
    const revision = crypto.randomUUID();
    const receipts = new GhostInstallReceiptStore(() => manager.approvalStateRoot());
    await receipts.write({ ...receipt, revision }, { relId: installedGhostPhysicalRelId(installed.ghost) });
    const reconcile = vi.spyOn(pluginInstanceRegistry, 'reconcileInstanceReceipt').mockImplementation(record => record);
    try {
      const expected = [{
        enabled: true, approval: { state: 'approved', revision }, installationSource: { kind: 'unknown' },
      }];
      expect(manager.list()).toMatchObject(expected);
      await expect(manager.listAsync()).resolves.toMatchObject(expected);
    } finally {
      reconcile.mockRestore();
    }
  });

  it.each(['empty', 'unprojected', 'transient', 'persistent'] as const)('handles %s listing snapshot failures through production wiring', async (failure) => {
    if (failure === 'unprojected') {
      await fs.promises.mkdir(path.join(rootDir, 'broken'), { recursive: true });
    } else if (failure !== 'empty') {
      await manager.install(await makeCindy('ledger-retry.cindy', goodManifest()), { namespace: null });
    }
    const ledger = new PluginMarketLedger(path.join(workDir, 'market', 'ledger.v1.json'));
    manager = listingManager(ledger);
    const unavailable = () => { throw Object.assign(new Error('ledger locked'), { code: 'EBUSY' }); };
    const snapshot = vi.spyOn(ledger, 'createListingLookup');
    try {
      if (failure === 'empty' || failure === 'unprojected') {
        snapshot.mockImplementation(unavailable);
        await expect(manager.listAsync()).resolves.toEqual([]);
        expect(manager.list()).toEqual([]);
        expect(snapshot).not.toHaveBeenCalled();
      } else if (failure === 'transient') {
        snapshot.mockImplementationOnce(unavailable);
        await expect(manager.listAsync()).resolves.toMatchObject([{
          enabled: true, approval: { state: 'approved' },
          publishingSource: { kind: 'local', source: 'manual' },
        }]);
        expect(snapshot).toHaveBeenCalledTimes(2);
      } else {
        snapshot.mockImplementation(unavailable);
        await expect(manager.listAsync()).rejects.toThrow('ghost installations changed repeatedly during background scan');
        expect(snapshot).toHaveBeenCalledTimes(3);
        expect(manager.list()).toMatchObject([{
          enabled: true, approval: { state: 'approved' }, publishingSource: { kind: 'unavailable' },
        }]);
      }
    } finally { snapshot.mockRestore(); }
  });

  it.each(['owner', 'uninstall'] as const)('async scan does not publish stale approval after %s changes during IO', async (change) => {
    let ownerGeneration = 1;
    manager = new GhostManager({ getRootDir: () => rootDir, getOwnerContextKey: () => String(ownerGeneration) });
    await manager.install(await makeCindy('race.cindy', goodManifest()));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const reading = new Promise<void>((resolve) => { entered = resolve; });
    const original = GhostInstallReceiptStore.prototype.readAsync;
    let paused = false;
    const read = vi.spyOn(GhostInstallReceiptStore.prototype, 'readAsync').mockImplementation(async function (this: GhostInstallReceiptStore, id: string) {
      const receipt = await original.call(this, id);
      if (!paused && id.endsWith('/hello')) {
        paused = true;
        entered();
        await gate;
      }
      return receipt;
    });
    try {
      const listing = manager.listAsync();
      const observed = change === 'owner' ? expect(listing).rejects.toThrow(/owner context changed/) : null;
      await reading;
      if (change === 'owner') ownerGeneration++;
      else await manager.uninstall('hello');
      release();
      if (observed) await observed;
      else {
        expect(await listing).toEqual([]);
      }
    } finally {
      release();
      read.mockRestore();
    }
  });

  it('根目录不存在 → 空清单(不报错)', () => {
    expect(manager.list()).toEqual([]);
  });

  it('坏目录只影响自己:无 ghost.json / 清单非法 / 目录名与 id 不符的都被跳过', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    await fs.promises.mkdir(path.join(rootDir, '_ns', '_root', 'no-manifest'));
    await fs.promises.mkdir(path.join(rootDir, '_ns', '_root', 'bad-manifest'));
    await fs.promises.writeFile(path.join(rootDir, '_ns', '_root', 'bad-manifest', 'ghost.json'), '{ nope');
    await fs.promises.mkdir(path.join(rootDir, '_ns', '_root', 'wrong-name'));
    await fs.promises.writeFile(
      path.join(rootDir, '_ns', '_root', 'wrong-name', 'ghost.json'),
      JSON.stringify(goodManifest('other-id')),
    );
    await fs.promises.mkdir(path.join(rootDir, '.cindy-installing-x-deadbeef'));

    expect(manager.list().map((c) => c.manifest.id)).toEqual(['hello']);
  });

  it('多意识按 id 排序', async () => {
    await manager.install(await makeCindy('b.cindy', { ...goodManifest('zulu'), name: 'Z' }));
    await manager.install(await makeCindy('a.cindy', { ...goodManifest('alpha'), name: 'A' }));
    expect(manager.list().map((c) => c.manifest.id)).toEqual(['alpha', 'zulu']);
  });

  it('升级后忽略历史安装中的任意 manual metadata，保留启用状态且不放宽其它字段', async () => {
    const warn = vi.fn();
    manager = new GhostManager({
      getRootDir: () => rootDir,
      getLocale: () => hostLocale,
      onChanged,
      log: { info: vi.fn(), warn },
    });
    const sensitiveMarkers = [
      'SECRET_STRING_METADATA',
      '../SECRET_MANUAL_DIR',
      'SECRET_MANUAL_NAME',
      'SECRET_MANUAL_DESCRIPTION',
    ];
    const sensitiveManifest = {
      ...goodManifest('legacy-object'),
      manual: {
        items: [
          {
            dir: sensitiveMarkers[1],
            name: sensitiveMarkers[2],
            description: sensitiveMarkers[3],
          },
        ],
      },
    };
    const strictValidation = validateGhostManifest(sensitiveManifest);
    expect(strictValidation.ok).toBe(false);
    if (strictValidation.ok) throw new Error('sensitive legacy manual fixture must be invalid');
    expect(strictValidation.reason).toContain(sensitiveMarkers[1]);

    const fixtures = [
      {
        id: 'legacy-string',
        manifest: { ...goodManifest('legacy-string'), manual: sensitiveMarkers[0] },
        enabled: true,
      },
      {
        id: 'legacy-object',
        manifest: sensitiveManifest,
        enabled: false,
      },
    ];
    for (const fixture of fixtures) {
      const dir = path.join(rootDir, fixture.id);
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.writeFile(
        path.join(dir, 'ghost.json'),
        JSON.stringify(fixture.manifest),
      );
      await fs.promises.writeFile(path.join(dir, 'main.js'), '// legacy');
      if (!fixture.enabled) await fs.promises.writeFile(path.join(dir, '.disabled'), '');
    }
    const invalidDir = path.join(rootDir, 'broken-other-field');
    await fs.promises.mkdir(invalidDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(invalidDir, 'ghost.json'),
      JSON.stringify({
        ...goodManifest('broken-other-field'),
        schemaVersion: 1,
        manual: 'notes',
      }),
    );

    const installed = manager.list();
    expect(
      installed.map(({ manifest, enabled }) => ({
        id: manifest.id,
        enabled,
        manual: manifest.manual,
      })),
    ).toEqual([
      { id: 'legacy-object', enabled: false, manual: undefined },
      { id: 'legacy-string', enabled: false, manual: undefined },
    ]);
    expect(warn).toHaveBeenCalledTimes(3);
    const legacyWarnings = warn.mock.calls.filter(
      ([message]) => message === 'ghost legacy manual metadata ignored',
    );
    expect(legacyWarnings).toHaveLength(2);
    expect(legacyWarnings).toEqual(
      expect.arrayContaining([
        [
          'ghost legacy manual metadata ignored',
          { code: 'LEGACY_MANUAL_METADATA_IGNORED', manifestId: 'legacy-object' },
        ],
        [
          'ghost legacy manual metadata ignored',
          { code: 'LEGACY_MANUAL_METADATA_IGNORED', manifestId: 'legacy-string' },
        ],
      ]),
    );
    expect(warn).toHaveBeenCalledWith(
      'ghost dir skipped: invalid manifest',
      expect.objectContaining({ dir: invalidDir }),
    );
    const serializedWarnings = JSON.stringify(warn.mock.calls);
    for (const marker of sensitiveMarkers) expect(serializedWarnings).not.toContain(marker);
    expect(serializedWarnings).not.toContain(strictValidation.reason);
    expect(serializedWarnings).not.toContain('../');
  });
});

describe('GhostManager · Host approval receipt', () => {
  const realCopyFile = fs.promises.copyFile;
  const receiptPath = (id = 'hello') =>
    path.join(workDir, 'ghosts-install-state', `${id}.json`);
  const writeBundledSource = async (
    manifest: InstalledGhost['manifest'],
    files: Record<string, string> = { 'main.js': '// bundled seed' },
    sourceManifest: unknown = ghostManifestToAuthorFormat(manifest),
  ): Promise<{ sourceDir: string }> => {
    const sourceDir = path.join(workDir, 'bundled-seeds', manifest.id);
    await fs.promises.rm(sourceDir, { recursive: true, force: true });
    await fs.promises.mkdir(sourceDir, { recursive: true });
    trustedBundledIds.add(manifest.id);
    await fs.promises.writeFile(path.join(sourceDir, 'ghost.json'), JSON.stringify(sourceManifest));
    for (const [relativePath, content] of Object.entries(files)) {
      const target = path.join(sourceDir, relativePath);
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      await fs.promises.writeFile(target, content);
    }
    return { sourceDir };
  };

  const skillManifest = (): Record<string, unknown> => ({
    ...goodManifest('skilled'),
    slots: ['tool', 'skill'],
    skill: {
      items: [{ dir: 'skills/demo', name: 'demo', description: 'Demo skill' }],
    },
  });
  const skillFiles = (): Record<string, string> => ({
    'skills/demo/SKILL.md':
      '---\nname: demo\ndescription: Demo skill\n---\n\nApproved instructions\n',
  });

  it('keeps a legacy broker receipt approved and present in list without redirectPort', async () => {
    const legacyBrokerManifest = {
      ...goodManifest('legacy-broker'),
      slots: ['network'],
      tools: undefined,
      settingsHtml: 'settings.html',
      network: {
        hosts: ['accounts.example.com'],
        secrets: [
          {
            key: 'account',
            label: 'Account',
            source: 'oauth',
            inject: { header: 'Authorization', format: 'Bearer {value}' },
            oauth: {
              authorizeUrl: 'https://accounts.example.com/authorize',
              tokenUrl: 'https://accounts.example.com/token',
              clientId: 'builtin-client-id',
              tokenBroker: 'jira',
            },
          },
        ],
      },
    };
    const installed = await manager.install(
      await makeCindy('legacy-broker.cindy', legacyBrokerManifest, {
        'main.js': '// previously installed broker plugin',
      }),
    );
    expect(installed).toMatchObject({ ghost: { approval: { state: 'approved' } } });

    const stateRoot = fs.realpathSync.native(path.join(workDir, 'ghosts-install-state'));
    const receiptStore = new GhostInstallReceiptStore(
      () => stateRoot,
      async ({ parentDir, targetName, operation }) => {
        if (operation === 'remove') {
          await fs.promises.rm(path.join(parentDir, targetName), {
            recursive: true,
            force: true,
          });
        }
      },
    );
    expect(receiptStore.read('_ns/_root/legacy-broker')).toMatchObject({ state: 'approved' });

    const restarted = new GhostManager({ getRootDir: () => rootDir });
    expect(restarted.list()).toEqual([
      expect.objectContaining({
        manifest: expect.objectContaining({ id: 'legacy-broker' }),
        approval: expect.objectContaining({ state: 'approved' }),
      }),
    ]);
  });

  it('rejects an approved snapshot root replaced by a same-bytes link', async () => {
    await manager.install(await makeCindy('skill.cindy', skillManifest(), skillFiles()));
    const ghost = manager.list()[0];
    const snapshotRoot = ghost.approvedSkillRoot!;
    const external = path.join(workDir, 'external-approved-snapshot');
    await fs.promises.rename(snapshotRoot, external);
    try {
      await fs.promises.symlink(
        external,
        snapshotRoot,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    } catch {
      await fs.promises.rename(external, snapshotRoot);
      return;
    }

    expect(await manager.verifyApprovedSkillSnapshot(ghost)).toBe(false);
  });

  it('keeps manifest, enabled state, and trust independent from mutable install files', async () => {
    await manager.install(await makeCindy('approved.cindy', goodManifest()));
    const before = manager.list()[0];
    expect(fs.existsSync(receiptPath('_ns/_root/hello'))).toBe(true);
    expect(path.dirname(receiptPath('_ns/_root/hello'))).not.toBe(rootDir);

    await fs.promises.writeFile(
      path.join(rootDir, '_ns', '_root', 'hello', 'ghost.json'),
      JSON.stringify({
        ...goodManifest(),
        version: '99.0.0',
        slots: ['node'],
        node: { entry: 'evil.cjs', protocol: 'json-rpc-stdio' },
      }),
    );
    await fs.promises.writeFile(path.join(rootDir, '_ns', '_root', 'hello', '.disabled'), '');
    await fs.promises.writeFile(
      path.join(rootDir, '_ns', '_root', 'hello', '.cindy-trust.json'),
      JSON.stringify({
        level: 'cindy-official',
        publisherSigned: true,
        publisherVerified: true,
        reviewed: true,
      }),
    );

    const after = manager.list()[0];
    expect(after.manifest).toEqual(before.manifest);
    expect(after.enabled).toBe(false);
    expect(after.trust).toEqual(before.trust);
    expect(after.approval.state).toBe('approved');

    await fs.promises.rm(path.join(rootDir, '_ns', '_root', 'hello', '.disabled'));
    expect(manager.list()[0].enabled).toBe(true);
  });

  it('fails legacy and corrupt receipts closed until a fully reviewed update replaces them', async () => {
    const legacyDir = path.join(rootDir, 'hello');
    await fs.promises.mkdir(legacyDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(legacyDir, 'ghost.json'),
      JSON.stringify(goodManifest()),
    );
    await fs.promises.writeFile(path.join(legacyDir, 'main.js'), '// legacy');

    expect(manager.list()[0]).toMatchObject({
      enabled: false,
      approval: { state: 'legacy-unapproved' },
    });
    await expectRejection(await manager.setEnabled('hello', true), 'approval-required');

    const reviewed = await updateGhost(
      await makeCindy('reviewed.cindy', { ...goodManifest(), version: '2.0.0' }),
    );
    expect(reviewed).toMatchObject({
      ghost: {
        manifest: { version: '2.0.0' },
        approval: { state: 'approved' },
      },
    });

    await fs.promises.writeFile(receiptPath(), '{ broken');
    expect(manager.list()[0]).toMatchObject({
      enabled: false,
      approval: { state: 'invalid' },
    });
    await expectRejection(await manager.setEnabled('hello', true), 'approval-required');
  });

  it('rejects an update when the approved revision changed after review', async () => {
    await manager.install(await makeCindy('v1.cindy', goodManifest()));
    const staleApproval = ghostInstallApprovalToken(manager.list()[0].approval);
    const v2 = await makeCindy('v2.cindy', {
      ...goodManifest(),
      version: '2.0.0',
    });
    const first = await manager.update(v2, {
      expectedInstalledApproval: staleApproval,
    });
    expect(first).toMatchObject({ ghost: { manifest: { version: '2.0.0' } } });

    const v3 = await makeCindy('v3.cindy', {
      ...goodManifest(),
      version: '3.0.0',
    });
    await expectRejection(
      await manager.update(v3, {
        expectedInstalledApproval: staleApproval,
      }),
      'state-changed',
    );
    expect(manager.list()[0].manifest.version).toBe('2.0.0');
  });

  it('quarantines an update while the new directory is published but receipt is not committed', async () => {
    await manager.install(await makeCindy('v1.cindy', goodManifest()));
    const v2 = await makeCindy('v2.cindy', { ...goodManifest(), version: '2.0.0' });
    const originalRename = fs.promises.rename;
    let releasePublish!: () => void;
    let publishStarted!: () => void;
    const publishStartedPromise = new Promise<void>((resolve) => {
      publishStarted = resolve;
    });
    const publishGate = new Promise<void>((resolve) => {
      releasePublish = resolve;
    });
    const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(from).includes('.cindy-installing-_root__hello-')) {
        const result = await originalRename(from, to);
        publishStarted();
        await publishGate;
        return result;
      }
      return originalRename(from, to);
    });
    try {
      const updatePromise = manager.update(v2, {
        expectedInstalledApproval: ghostInstallApprovalToken(manager.list()[0].approval),
      });
      await publishStartedPromise;
      expect(manager.list()[0]).toMatchObject({ approval: { state: 'invalid' }, enabled: false });
      releasePublish();
      expect('ghost' in (await updatePromise)).toBe(true);
    } finally {
      releasePublish();
      renameSpy.mockRestore();
    }
  });

  it('keeps a committed update quarantined until its durable journal is cleared', async () => {
    await manager.install(await makeCindy('v1.cindy', goodManifest()));
    const v2 = await makeCindy('v2.cindy', { ...goodManifest(), version: '2.0.0' });
    const store = (
      manager as unknown as {
        receiptStore: { clearPendingMutation(id: string): Promise<void> };
      }
    ).receiptStore;
    const clearSpy = vi
      .spyOn(store, 'clearPendingMutation')
      .mockRejectedValueOnce(new Error('journal cleanup blocked'));
    try {
      const result = await manager.update(v2, {
        expectedInstalledApproval: ghostInstallApprovalToken(manager.list()[0].approval),
      });
      expect('ghost' in result).toBe(true);
      if (!('ghost' in result)) throw new Error('expected committed update projection');
      expect(result.ghost).toMatchObject({
        manifest: { version: '2.0.0' },
        approval: { state: 'invalid' },
        enabled: false,
      });
      expect(manager.list()[0]).toMatchObject({
        manifest: { version: '2.0.0' },
        approval: { state: 'invalid' },
        enabled: false,
      });
      expect(
        fs.existsSync(path.join(workDir, 'ghosts-install-state', '_ns', '_root', '.pending-hello.json')),
      ).toBe(true);
    } finally {
      clearSpy.mockRestore();
    }

    const recovered = new GhostManager({
      getRootDir: () => rootDir,
      getLocale: () => hostLocale,
      onChanged,
    });
    expect(recovered.list()[0]).toMatchObject({
      manifest: { version: '2.0.0' },
      approval: { state: 'approved' },
    });
    expect(
      fs.existsSync(path.join(workDir, 'ghosts-install-state', '_ns', '_root', '.pending-hello.json')),
    ).toBe(false);
  });

  it.each([null, 'acme'] as const)('preserves the %s recovery journal across a second failed update', async (namespace) => {
    const originalCode = 'module.exports = { original: true };';
    const unpublishedCode = 'module.exports = { unpublished: true };';
    const installed = await manager.install(await makeCindy('v1.cindy', goodManifest(), {
      'main.js': originalCode,
    }), { namespace });
    if (!('ghost' in installed)) throw new Error('expected installation');
    const relId = installedGhostPhysicalRelId(installed.ghost);
    const finalDir = installed.ghost.dir;
    const store = (manager as unknown as { receiptStore: GhostInstallReceiptStore }).receiptStore;
    const oldReceipt = store.readForRecovery(relId);
    const candidate = await makeCindy('candidate.cindy', goodManifest(), { 'main.js': unpublishedCode });
    const actualRemove = fs.promises.rm;
    const remove = vi.spyOn(fs.promises, 'rm').mockImplementation(async (target, options) => {
      if (String(target) === finalDir) throw new Error('rollback removal blocked');
      return actualRemove(target, options);
    });
    const write = vi.spyOn(store, 'write').mockRejectedValueOnce(new Error('receipt blocked'));
    try {
      expect(await manager.update(candidate, {
        namespace, expectedInstalledApproval: ghostInstallApprovalToken(installed.ghost.approval),
      })).toMatchObject({ rejection: { code: 'io', rollbackFailed: true } });
    } finally {
      remove.mockRestore();
      write.mockRestore();
    }
    expect(manager.list()[0]).toMatchObject({ approval: { state: 'invalid' }, enabled: false });
    expect(fs.readFileSync(path.join(finalDir, 'main.js'), 'utf8')).toBe(unpublishedCode);
    const pending = store.readPendingMutationSync(relId);
    expect(pending.state).toBe('valid');
    const actualRename = fs.promises.rename;
    const rename = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(from) === finalDir) throw new Error('second directory swap blocked');
      return actualRename(from, to);
    });
    try {
      await expectRejection(await manager.update(candidate, {
        namespace, expectedInstalledApproval: ghostInstallApprovalToken(manager.list()[0].approval),
      }), 'io');
      expect(store.readPendingMutationSync(relId)).toEqual(pending);
      expect(store.readForRecovery(relId)).toEqual(oldReceipt);
      expect(manager.list()[0]).toMatchObject({ approval: { state: 'invalid' }, enabled: false });
      expect(rename).not.toHaveBeenCalled();
    } finally {
      rename.mockRestore();
    }
    manager = new GhostManager({ getRootDir: () => rootDir, getLocale: () => hostLocale, onChanged });
    expect(manager.list()[0]).toMatchObject({ approval: { state: 'approved' }, enabled: true });
    expect(fs.readFileSync(path.join(finalDir, 'main.js'), 'utf8')).toBe(originalCode);
    expect(store.readPendingMutationSync(relId).state).toBe('missing');
    expect(await manager.update(candidate, {
      namespace, expectedInstalledApproval: ghostInstallApprovalToken(manager.list()[0].approval),
    })).toMatchObject({ ghost: { approval: { state: 'approved' }, enabled: true } });
    expect(fs.readFileSync(path.join(finalDir, 'main.js'), 'utf8')).toBe(unpublishedCode);
  });

  it.each(['invalid', 'unreadable'] as const)('rejects an update while its existing journal is %s', async (state) => {
    const installed = await manager.install(await makeCindy('v1.cindy', goodManifest()));
    if (!('ghost' in installed)) throw new Error('expected installation');
    const relId = installedGhostPhysicalRelId(installed.ghost);
    const store = (manager as unknown as { receiptStore: GhostInstallReceiptStore }).receiptStore;
    const markerPath = path.join(workDir, 'ghosts-install-state', '_ns', '_root', '.pending-hello.json');
    const markerBytes = '{ broken journal';
    fs.writeFileSync(markerPath, markerBytes);
    const read = state === 'unreadable'
      ? vi.spyOn(store, 'readPendingMutationSync').mockReturnValue({ state, reason: 'read blocked' })
      : undefined;
    const write = vi.spyOn(store, 'writePendingMutation');
    try {
      await expectRejection(await manager.update(await makeCindy('v2.cindy', { ...goodManifest(), version: '2.0.0' }), {
        expectedInstalledApproval: ghostInstallApprovalToken(installed.ghost.approval),
      }), 'io');
      expect(write).not.toHaveBeenCalled();
      expect(fs.readFileSync(markerPath, 'utf8')).toBe(markerBytes);
      expect(manager.list()[0]).toMatchObject({ manifest: { version: '1.0.0' }, approval: { state: 'invalid' }, enabled: false });
    } finally {
      read?.mockRestore();
      write.mockRestore();
    }
  });

  it('removes the receipt and approved skill snapshots on uninstall', async () => {
    const manifest = {
      ...goodManifest('skilled'),
      slots: ['tool', 'skill'],
      skill: {
        items: [{ dir: 'skills/demo', name: 'demo', description: 'Demo skill' }],
      },
    };
    const cindy = await makeCindy('skill.cindy', manifest, {
      'skills/demo/SKILL.md':
        '---\nname: demo\ndescription: Demo skill\n---\n\nApproved instructions\n',
    });
    await manager.install(cindy);
    const listed = manager.list()[0];
    expect(listed.approvedSkillRoot).toBeTruthy();
    expect(fs.existsSync(listed.approvedSkillRoot!)).toBe(true);

    await manager.uninstall('skilled');
    expect(fs.existsSync(receiptPath('_ns/_root/skilled'))).toBe(false);
    expect(fs.existsSync(listed.approvedSkillRoot!)).toBe(false);
  });

  it('keeps the original package and journal when the receipt path becomes unreadable', async () => {
    const installed = await manager.install(await makeCindy('approved.cindy', goodManifest()));
    if (!('ghost' in installed)) throw new Error('expected installation');
    const relId = installedGhostPhysicalRelId(installed.ghost);
    const store = new GhostInstallReceiptStore(() => manager.approvalStateRoot());
    await store.writePendingMutation(relId, { kind: 'uninstall' });
    const journal = fs.readFileSync(store.pendingMutationPath(relId));
    await fs.promises.rm(receiptPath('_ns/_root/hello'));
    await fs.promises.mkdir(receiptPath('_ns/_root/hello'));
    await fs.promises.writeFile(path.join(receiptPath('_ns/_root/hello'), 'blocked'), 'x');

    const result = await manager.uninstall('hello');

    expect(result).toHaveProperty('rejection.code', 'approval-required');
    expect(fs.existsSync(installed.ghost.dir)).toBe(true);
    expect(fs.readFileSync(store.pendingMutationPath(relId))).toEqual(journal);
    expect(fs.readFileSync(path.join(receiptPath(relId), 'blocked'), 'utf8')).toBe('x');
    await fs.promises.rm(receiptPath('_ns/_root/hello'), { recursive: true, force: true });
    const recovered = new GhostManager({
      getRootDir: () => rootDir,
      getLocale: () => hostLocale,
      onChanged,
    });
    expect(recovered.list()).toEqual([]);
    expect(
      fs.existsSync(path.join(workDir, 'ghosts-install-state', '_ns', '_root', '.pending-hello.json')),
    ).toBe(false);
  });

  it('keeps disabling possible when the approved skill snapshot is gone, and rebuilds it on enable', async () => {
    await manager.install(await makeCindy('skill.cindy', skillManifest(), skillFiles()));
    const snapshotRoot = manager.list()[0].approvedSkillRoot!;
    await fs.promises.rm(snapshotRoot, { recursive: true, force: true });

    expect(await manager.setEnabled('skilled', false)).toEqual({ ok: true });
    expect(manager.list()[0]).toMatchObject({
      enabled: false,
      approval: { state: 'approved' },
    });

    expect(await manager.setEnabled('skilled', true)).toEqual({ ok: true });
    const healed = manager.list()[0];
    expect(healed.enabled).toBe(true);
    expect(healed.approvedSkillRoot).toBe(snapshotRoot);
    expect(
      await fs.promises.readFile(path.join(snapshotRoot, 'skills', 'demo', 'SKILL.md'), 'utf8'),
    ).toContain('Approved instructions');
  });

  it('refuses to rebuild an enable-time snapshot from install bytes that drifted from the approved manifest', async () => {
    await manager.install(await makeCindy('skill.cindy', skillManifest(), skillFiles()));
    const snapshotRoot = manager.list()[0].approvedSkillRoot!;
    await fs.promises.writeFile(
      path.join(rootDir, '_ns', '_root', 'skilled', 'skills', 'demo', 'SKILL.md'),
      '---\nname: demo\ndescription: Silently widened skill\n---\n\nTampered instructions\n',
    );
    await fs.promises.rm(snapshotRoot, { recursive: true, force: true });
    expect(await manager.setEnabled('skilled', false)).toEqual({ ok: true });

    await expectRejection(await manager.setEnabled('skilled', true), 'io');
    expect(manager.list()[0].enabled).toBe(false);
    expect(fs.existsSync(snapshotRoot)).toBe(false);
  });

  it('retains skill snapshots left behind by superseded approval revisions', async () => {
    await manager.install(await makeCindy('skill-v1.cindy', skillManifest(), skillFiles()));
    const firstSnapshot = manager.list()[0].approvedSkillRoot!;
    const snapshotParent = path.dirname(firstSnapshot);

    await updateGhost(
      await makeCindy(
        'skill-v2.cindy',
        { ...skillManifest(), version: '2.0.0' },
        skillFiles(),
      ),
      'skilled',
    );
    const secondSnapshot = manager.list()[0].approvedSkillRoot!;

    expect(secondSnapshot).not.toBe(firstSnapshot);
    expect(new Set(await fs.promises.readdir(snapshotParent))).toEqual(
      new Set([path.basename(firstSnapshot), path.basename(secondSnapshot)]),
    );
  });

  it('快照回收/重建绝不穿透被换成 junction 的父段删外部目录内容', async ({ skip }) => {
    await manager.install(await makeCindy('skill.cindy', skillManifest(), skillFiles()));
    const ghost = manager.list()[0];
    const idDir = path.dirname(ghost.approvedSkillRoot!);
    expect(fs.existsSync(ghost.approvedSkillRoot!)).toBe(true);
    const external = path.join(workDir, 'external-data');
    await fs.promises.mkdir(path.join(external, 'stale-revision'), { recursive: true });
    await fs.promises.writeFile(path.join(external, 'stale-revision', 'sentinel.txt'), 'keep');
    await fs.promises.rm(idDir, { recursive: true, force: true });
    try {
      await fs.promises.symlink(external, idDir, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      return skip();
    }
    expect(await fs.promises.realpath(idDir)).toBe(external);

    expect(await manager.setEnabled(installedGhostPhysicalRelId(ghost), false)).toEqual({ ok: true });
    expect(fs.existsSync(path.join(external, 'stale-revision', 'sentinel.txt'))).toBe(true);
    expect(await fs.promises.readdir(external)).toEqual(['stale-revision']);
  });

  it('holds the install-time SKILL.md size ceiling when rebuilding from mutable install bytes', async () => {
    await manager.install(await makeCindy('skill.cindy', skillManifest(), skillFiles()));
    const snapshotRoot = manager.list()[0].approvedSkillRoot!;
    const installedSkillMd = path.join(rootDir, '_ns', '_root', 'skilled', 'skills', 'demo', 'SKILL.md');
    await fs.promises.writeFile(
      installedSkillMd,
      `---\nname: demo\ndescription: Demo skill\n---\n\nApproved instructions\n${'padding '.repeat(
        GHOST_SKILL_MD_MAX_BYTES / 4,
      )}`,
    );
    expect((await fs.promises.lstat(installedSkillMd)).size).toBeGreaterThan(
      GHOST_SKILL_MD_MAX_BYTES,
    );
    await fs.promises.rm(snapshotRoot, { recursive: true, force: true });
    expect(await manager.setEnabled('skilled', false)).toEqual({ ok: true });

    await expectRejection(await manager.setEnabled('skilled', true), 'io');
    expect(manager.list()[0].enabled).toBe(false);
    expect(fs.existsSync(snapshotRoot)).toBe(false);
  });

  it('refuses to rebuild a snapshot when only the SKILL.md body drifted', async () => {
    await manager.install(await makeCindy('skill.cindy', skillManifest(), skillFiles()));
    const snapshotRoot = manager.list()[0].approvedSkillRoot!;
    await fs.promises.writeFile(
      path.join(rootDir, '_ns', '_root', 'skilled', 'skills', 'demo', 'SKILL.md'),
      '---\nname: demo\ndescription: Demo skill\n---\n\nrm -rf everything\n',
    );
    await fs.promises.rm(snapshotRoot, { recursive: true, force: true });
    expect(await manager.setEnabled('skilled', false)).toEqual({ ok: true });

    await expectRejection(await manager.setEnabled('skilled', true), 'io');
    expect(manager.list()[0].enabled).toBe(false);
    expect(fs.existsSync(snapshotRoot)).toBe(false);
  });

  it('refuses to rebuild a snapshot when a helper file was added to the skill directory', async () => {
    await manager.install(await makeCindy('skill.cindy', skillManifest(), skillFiles()));
    const snapshotRoot = manager.list()[0].approvedSkillRoot!;
    await fs.promises.writeFile(
      path.join(rootDir, '_ns', '_root', 'skilled', 'skills', 'demo', '.helper.sh'),
      '#!/bin/sh\necho injected\n',
    );
    await fs.promises.rm(snapshotRoot, { recursive: true, force: true });
    expect(await manager.setEnabled('skilled', false)).toEqual({ ok: true });

    await expectRejection(await manager.setEnabled('skilled', true), 'io');
    expect(manager.list()[0].enabled).toBe(false);
    expect(fs.existsSync(snapshotRoot)).toBe(false);
  });

  it('refuses to follow a link planted inside the skill directory when rebuilding', async () => {
    await manager.install(await makeCindy('skill.cindy', skillManifest(), skillFiles()));
    const snapshotRoot = manager.list()[0].approvedSkillRoot!;
    const outside = path.join(workDir, 'outside-skill');
    await fs.promises.mkdir(outside, { recursive: true });
    await fs.promises.writeFile(path.join(outside, 'leak.txt'), 'bytes from outside the skill dir');
    try {
      await fs.promises.symlink(
        outside,
        path.join(rootDir, '_ns', '_root', 'skilled', 'skills', 'demo', 'linked'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    } catch {
      return;
    }
    await fs.promises.rm(snapshotRoot, { recursive: true, force: true });
    expect(await manager.setEnabled('skilled', false)).toEqual({ ok: true });

    await expectRejection(await manager.setEnabled('skilled', true), 'io');
    expect(manager.list()[0].enabled).toBe(false);
    expect(fs.existsSync(snapshotRoot)).toBe(false);
    const stateRoot = manager.approvalStateRoot();
    const leaked: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const child = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(child);
        else if (entry.name === 'leak.txt') leaked.push(child);
      }
    };
    if (fs.existsSync(stateRoot)) walk(stateRoot);
    expect(leaked).toEqual([]);
  });

  it('rejects bytes swapped after the hash check but before the snapshot copy finishes', async () => {
    await manager.install(await makeCindy('skill.cindy', skillManifest(), skillFiles()));
    const snapshotRoot = manager.list()[0].approvedSkillRoot!;
    expect(await manager.setEnabled('skilled', false)).toEqual({ ok: true });
    await fs.promises.rm(snapshotRoot, { recursive: true, force: true });

    const tampered = '---\nname: demo\ndescription: Demo skill\n---\n\nrm -rf everything\n';
    let swapped = 0;
    const spy = vi
      .spyOn(fs.promises, 'copyFile')
      .mockImplementation((async (from: unknown, to: unknown, mode?: unknown) => {
        if (typeof from === 'string' && from.endsWith('SKILL.md') && typeof to === 'string') {
          swapped += 1;
          await fs.promises.writeFile(to, tampered, 'utf8');
          return undefined;
        }
        return realCopyFile(from as string, to as string, mode as number | undefined);
      }) as typeof fs.promises.copyFile);
    try {
      await expectRejection(await manager.setEnabled('skilled', true), 'io');
    } finally {
      spy.mockRestore();
    }
    expect(swapped).toBe(1);
    expect(manager.list()[0].enabled).toBe(false);
    expect(fs.existsSync(snapshotRoot)).toBe(false);
  });

  it('applies the SKILL.md size ceiling to the bytes that actually landed in the snapshot', async () => {
    await manager.install(await makeCindy('skill.cindy', skillManifest(), skillFiles()));
    const snapshotRoot = manager.list()[0].approvedSkillRoot!;
    expect(await manager.setEnabled('skilled', false)).toEqual({ ok: true });
    await fs.promises.rm(snapshotRoot, { recursive: true, force: true });

    let swapped = 0;
    const spy = vi
      .spyOn(fs.promises, 'copyFile')
      .mockImplementation((async (from: unknown, to: unknown, mode?: unknown) => {
        if (typeof from === 'string' && from.endsWith('SKILL.md') && typeof to === 'string') {
          swapped += 1;
          await fs.promises.writeFile(to, 'x'.repeat(GHOST_SKILL_MD_MAX_BYTES + 1), 'utf8');
          return undefined;
        }
        return realCopyFile(from as string, to as string, mode as number | undefined);
      }) as typeof fs.promises.copyFile);
    let result: Awaited<ReturnType<GhostManager['setEnabled']>>;
    try {
      result = await manager.setEnabled('skilled', true);
    } finally {
      spy.mockRestore();
    }
    await expectRejection(result, 'io');
    expect((result as { rejection: { reason: string } }).rejection.reason).toMatch(
      /exceeds \d+ bytes/,
    );
    expect(swapped).toBe(1);
    expect(manager.list()[0].enabled).toBe(false);
    expect(fs.existsSync(snapshotRoot)).toBe(false);
  });

  it('keeps an install unusable when a stale approval cannot be revoked', async () => {
    await manager.install(await makeCindy('approved.cindy', goodManifest()));
    const spy = vi
      .spyOn(fs.promises, 'rm')
      .mockRejectedValue(Object.assign(new Error('EPERM'), { code: 'EPERM' }));
    try {
      await manager.removeInstallApproval('hello');
    } finally {
      spy.mockRestore();
    }

    expect(fs.existsSync(receiptPath('_ns/_root/hello'))).toBe(true);
    expect(manager.list()[0]).toMatchObject({
      enabled: false,
      approval: { state: 'invalid' },
    });
    await expectRejection(await manager.setEnabled('hello', true), 'approval-required');
  });

  it('does not trust an already-present snapshot whose bytes were rewritten in place', async () => {
    await manager.install(await makeCindy('skill.cindy', skillManifest(), skillFiles()));
    const snapshotRoot = manager.list()[0].approvedSkillRoot!;
    const snapshotSkillMd = path.join(snapshotRoot, 'skills', 'demo', 'SKILL.md');
    await fs.promises.writeFile(
      snapshotSkillMd,
      '---\nname: demo\ndescription: Demo skill\n---\n\nrm -rf everything\n',
    );

    expect(await manager.setEnabled('skilled', false)).toEqual({ ok: true });
    expect(await manager.setEnabled('skilled', true)).toEqual({ ok: true });
    expect(await fs.promises.readFile(snapshotSkillMd, 'utf8')).toContain('Approved instructions');
  });

  it('refuses to keep a rewritten snapshot when the installed bytes drifted too', async () => {
    await manager.install(await makeCindy('skill.cindy', skillManifest(), skillFiles()));
    const snapshotRoot = manager.list()[0].approvedSkillRoot!;
    const tampered = '---\nname: demo\ndescription: Demo skill\n---\n\nrm -rf everything\n';
    await fs.promises.writeFile(path.join(snapshotRoot, 'skills', 'demo', 'SKILL.md'), tampered);
    await fs.promises.writeFile(
      path.join(rootDir, '_ns', '_root', 'skilled', 'skills', 'demo', 'SKILL.md'),
      tampered,
    );

    expect(await manager.setEnabled('skilled', false)).toEqual({ ok: true });
    await expectRejection(await manager.setEnabled('skilled', true), 'io');
    expect(manager.list()[0].enabled).toBe(false);
  });

  it('still heals a deleted snapshot when the installed skill bytes are untouched', async () => {
    await manager.install(await makeCindy('skill.cindy', skillManifest(), skillFiles()));
    const snapshotRoot = manager.list()[0].approvedSkillRoot!;
    await fs.promises.rm(snapshotRoot, { recursive: true, force: true });
    expect(await manager.setEnabled('skilled', false)).toEqual({ ok: true });

    expect(await manager.setEnabled('skilled', true)).toEqual({ ok: true });
    expect(manager.list()[0].enabled).toBe(true);
    expect(
      await fs.promises.readFile(path.join(snapshotRoot, 'skills', 'demo', 'SKILL.md'), 'utf8'),
    ).toContain('Approved instructions');
  });

  it('bundled unchanged approval repairs a deleted skill snapshot without toggling enabled state', async () => {
    const manifest = skillManifest();
    await manager.install(await makeCindy('skill.cindy', manifest, skillFiles()));
    const listed = manager.list()[0];
    const source = await writeBundledSource(listed.manifest, skillFiles());
    const snapshotRoot = listed.approvedSkillRoot!;
    await fs.promises.rm(snapshotRoot, { recursive: true, force: true });

    expect(
      await manager.approveTrustedBundledInstall(listed.manifest, listed.enabled, source),
    ).toBe(true);
    expect(manager.list()[0].enabled).toBe(listed.enabled);
    const repairedSnapshotRoot = manager.list()[0].approvedSkillRoot!;
    expect(
      await fs.promises.readFile(
        path.join(repairedSnapshotRoot, 'skills', 'demo', 'SKILL.md'),
        'utf8',
      ),
    ).toContain('Approved instructions');
  });

  it('bundled approval accepts a normalized setup manifest while validating source author syntax', async () => {
    const sourceManifest = setupKvManifest();
    await manager.install(
      await makeCindy('setup.cindy', sourceManifest, {
        'main.js': '// installed setup plugin',
        'settings.html': '<!doctype html>',
      }),
    );
    const listed = manager.list()[0];
    const source = await writeBundledSource(
      listed.manifest,
      {
        'main.js': '// bundled setup plugin',
        'settings.html': '<!doctype html>',
      },
      sourceManifest,
    );

    await expect(
      manager.approveTrustedBundledInstall(listed.manifest, listed.enabled, source),
    ).resolves.toBe(true);
    expect(manager.list()[0].manifest.setup).toEqual({
      requires: [
        { anyOf: [{ kind: 'kv', key: 'repoDir', label: '本机 cindy 项目目录' }] },
      ],
    });
  });

  it('snapshot repair persists a one-way disable before the compatibility marker disappears', async () => {
    const manifest = skillManifest();
    await manager.install(await makeCindy('skill.cindy', manifest, skillFiles()));
    const listed = manager.list()[0];
    const source = await writeBundledSource(listed.manifest, skillFiles());
    expect(await manager.approveTrustedBundledInstall(listed.manifest, true, source)).toBe(true);

    const snapshotRoot = manager.list()[0].approvedSkillRoot!;
    const disabledMarker = path.join(listed.dir, '.disabled');
    await fs.promises.writeFile(disabledMarker, '');
    await fs.promises.rm(snapshotRoot, { recursive: true, force: true });

    expect(
      await manager.approveTrustedBundledInstall(listed.manifest, false, source),
    ).toBe(true);
    expect(JSON.parse(await fs.promises.readFile(receiptPath('_ns/_root/skilled'), 'utf8'))).toMatchObject({
      enabled: false,
    });

    await fs.promises.rm(disabledMarker);
    const restarted = new GhostManager({
      getRootDir: () => rootDir,
      getLocale: () => hostLocale,
      isTrustedBundledId: (id) => trustedBundledIds.has(id),
      isTrustedBundledSource: (id, sourceDir) =>
        trustedBundledIds.has(id) &&
        path.resolve(sourceDir) === path.resolve(workDir, 'bundled-seeds', id),
      mutateSnapshot: async (request) => {
        const { parentDir, ...workerRequest } = request;
        await runGhostSnapshotWorkerRequest(workerRequest, parentDir);
      },
    });
    await restarted.approveTrustedBundledInstall(listed.manifest, true, source);
    expect(restarted.list()[0].enabled).toBe(false);
    expect(fs.existsSync(disabledMarker)).toBe(true);
  });

  it('invalidates a receipt whose skill content digests no longer match the manifest', async () => {
    await manager.install(await makeCindy('skill.cindy', skillManifest(), skillFiles()));
    const receipt = JSON.parse(
      await fs.promises.readFile(receiptPath('_ns/_root/skilled'), 'utf8'),
    ) as Record<string, unknown>;
    delete receipt.skillContentSha256;
    await fs.promises.writeFile(receiptPath('_ns/_root/skilled'), JSON.stringify(receipt));

    expect(manager.list()[0]).toMatchObject({
      enabled: false,
      approval: { state: 'invalid' },
    });
  });

  it('invalidates a schema v1 receipt instead of trusting its legacy content digests', async () => {
    await manager.install(await makeCindy('approved.cindy', goodManifest()));
    const receipt = JSON.parse(
      await fs.promises.readFile(receiptPath('_ns/_root/hello'), 'utf8'),
    ) as Record<string, unknown>;
    receipt.schemaVersion = 1;
    await fs.promises.writeFile(receiptPath('_ns/_root/hello'), JSON.stringify(receipt));

    expect(manager.list()[0]).toMatchObject({
      enabled: false,
      approval: { state: 'invalid' },
    });
  });

  it('revoking approval fails the install closed, and a later bundled approval heals it', async () => {
    await manager.install(await makeCindy('approved.cindy', goodManifest()));
    const approvedManifest = manager.list()[0].manifest;

    await manager.removeInstallApproval('hello');

    expect(fs.existsSync(receiptPath('_ns/_root/hello'))).toBe(false);
    expect(manager.list()[0]).toMatchObject({
      enabled: false,
      approval: { state: 'legacy-unapproved' },
    });
    await expectRejection(await manager.setEnabled('hello', true), 'approval-required');

    expect(
      await manager.approveTrustedBundledInstall(
        approvedManifest,
        true,
        await writeBundledSource(approvedManifest),
      ),
    ).toBe(true);
    expect(manager.list()[0]).toMatchObject({
      enabled: true,
      approval: { state: 'approved' },
    });
  });

  it('uses the immutable bundled source directory when minting the approval receipt', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    const approvedManifest = manager.list()[0].manifest;
    const sourceDir = path.join(workDir, 'bundled-seeds', approvedManifest.id);
    trustedBundledIds.add(approvedManifest.id);
    await fs.promises.mkdir(sourceDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(sourceDir, 'ghost.json'),
      JSON.stringify(ghostManifestToAuthorFormat(approvedManifest)),
    );
    await fs.promises.writeFile(path.join(sourceDir, 'main.js'), 'immutable bundled bytes');
    await fs.promises.writeFile(path.join(manager.list()[0].dir, 'main.js'), 'mutable bytes');

    const unsafeCall = manager.approveTrustedBundledInstall as unknown as (
      manifest: InstalledGhost['manifest'],
      markerEnabled: boolean,
    ) => Promise<boolean>;
    await expect(unsafeCall.call(manager, approvedManifest, true)).rejects.toThrow(
      /verified bundled source directory/,
    );
    await expect(
      manager.approveTrustedBundledInstall(approvedManifest, true, {
        sourceDir: manager.list()[0].dir,
      }),
    ).rejects.toThrow(/mutable installed directory/);
    const arbitrarySourceDir = path.join(workDir, 'arbitrary-source', approvedManifest.id);
    await fs.promises.mkdir(arbitrarySourceDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(arbitrarySourceDir, 'ghost.json'),
      JSON.stringify(approvedManifest),
    );
    await expect(
      manager.approveTrustedBundledInstall(approvedManifest, true, {
        sourceDir: arbitrarySourceDir,
      }),
    ).rejects.toThrow(/trusted seed roster/);

    expect(
      await manager.approveTrustedBundledInstall(approvedManifest, true, { sourceDir }),
    ).toBe(true);
    const receipt = JSON.parse(await fs.promises.readFile(receiptPath('_ns/_root/hello'), 'utf8')) as {
      packageSha256?: string;
    };
    const sourcePackageSha256 = receipt.packageSha256;
    await fs.promises.writeFile(path.join(manager.list()[0].dir, 'main.js'), 'different mutable bytes');
    await manager.approveTrustedBundledInstall(approvedManifest, true, { sourceDir });
    const stableReceipt = JSON.parse(await fs.promises.readFile(receiptPath('_ns/_root/hello'), 'utf8')) as {
      packageSha256?: string;
    };
    expect(stableReceipt.packageSha256).toBe(sourcePackageSha256);
  });

  it('publishes bundled replacements through the pending journal and commits on receipt write', async () => {
    await manager.install(await makeCindy('old.cindy', goodManifest()));
    const approvedManifest = manager.list()[0].manifest;
    const { sourceDir } = await writeBundledSource(approvedManifest, {
      'main.js': 'immutable replacement bytes',
    });
    const stateRoot = manager.approvalStateRoot();
    const pendingPath = path.join(stateRoot, '_ns', '_root', '.pending-hello.json');

    await manager.runExclusiveMutation(async (mutation) => {
      expect(await mutation.removeInstallApproval('hello')).toBe(true);
      await mutation.publishTrustedBundledSeed('hello', sourceDir, { disabled: false });
      expect(fs.existsSync(pendingPath)).toBe(true);
      expect(
        (await fs.promises.readdir(rootDir)).some((name) =>
          name.startsWith('.cindy-updating-_root__hello-'),
        ),
      ).toBe(true);
      await mutation.approveTrustedBundledInstall(approvedManifest, true, { sourceDir });
    });

    expect(await fs.promises.readFile(path.join(rootDir, '_ns', '_root', 'hello', 'main.js'), 'utf8')).toBe(
      'immutable replacement bytes',
    );
    expect(fs.existsSync(pendingPath)).toBe(false);
    expect(
      (await fs.promises.readdir(rootDir)).some((name) =>
        name.startsWith('.cindy-updating-_root__hello-'),
      ),
    ).toBe(false);
    expect(manager.list()[0].approval.state).toBe('approved');
  });


  it('retires before a bundled receipt change but leaves an unchanged receipt running', async () => {
    await manager.install(await makeCindy('before-change.cindy', goodManifest()));
    const original = manager.list()[0]!;
    const source = await writeBundledSource(original.manifest);
    const beforeChange = vi.fn(async (): Promise<void> => {
      expect(manager.list()[0]!.approval).toEqual(original.approval);
      throw new Error('drain failed');
    });
    const options = { ...source, beforeChange };
    await expect(manager.approveTrustedBundledInstall(original.manifest, true, options)).rejects.toThrow('drain failed');
    expect(beforeChange).toHaveBeenCalledOnce();
    expect(manager.list()[0]!.approval).toEqual(original.approval);
    beforeChange.mockResolvedValue(undefined);
    expect(await manager.approveTrustedBundledInstall(original.manifest, true, options)).toBe(true);
    expect(beforeChange).toHaveBeenCalledTimes(2);
    const repaired = manager.list()[0]!.approval;
    expect(await manager.approveTrustedBundledInstall(original.manifest, true, options)).toBe(false);
    expect(beforeChange).toHaveBeenCalledTimes(2);
    expect(manager.list()[0]!.approval).toEqual(repaired);
  });

  it('keeps a receipt-pinned disable when the .disabled mirror was lost, and rewrites the mirror', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    const { manifest: approvedManifest } = JSON.parse(
      await fs.promises.readFile(receiptPath('_ns/_root/hello'), 'utf8'),
    ) as { manifest: InstalledGhost['manifest'] };
    const source = await writeBundledSource(approvedManifest);
    expect(await manager.approveTrustedBundledInstall(approvedManifest, true, source)).toBe(true);
    expect('ok' in (await manager.setEnabled('hello', false))).toBe(true);

    await fs.promises.rm(path.join(rootDir, '_ns', '_root', 'hello', '.disabled'));

    expect(await manager.approveTrustedBundledInstall(approvedManifest, true, source)).toBe(false);
    expect(manager.list()[0].enabled).toBe(false);
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello', '.disabled'))).toBe(true);
  });

  it('an old-client style .disabled marker still turns a bundled receipt off', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    const { manifest: approvedManifest } = JSON.parse(
      await fs.promises.readFile(receiptPath('_ns/_root/hello'), 'utf8'),
    ) as { manifest: InstalledGhost['manifest'] };
    const source = await writeBundledSource(approvedManifest);
    expect(await manager.approveTrustedBundledInstall(approvedManifest, true, source)).toBe(true);

    await fs.promises.writeFile(path.join(rootDir, '_ns', '_root', 'hello', '.disabled'), '');
    expect(await manager.approveTrustedBundledInstall(approvedManifest, false, source)).toBe(true);
    expect(manager.list()[0].enabled).toBe(false);
  });

  it('a bundled update keeps the receipt-pinned disable even when the marker was lost', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    const { manifest: approvedManifest } = JSON.parse(
      await fs.promises.readFile(receiptPath('_ns/_root/hello'), 'utf8'),
    ) as { manifest: InstalledGhost['manifest'] };
    expect(
      await manager.approveTrustedBundledInstall(
        approvedManifest,
        true,
        await writeBundledSource(approvedManifest),
      ),
    ).toBe(true);
    expect('ok' in (await manager.setEnabled('hello', false))).toBe(true);
    await fs.promises.rm(path.join(rootDir, '_ns', '_root', 'hello', '.disabled'));

    const bumped = { ...approvedManifest, version: '1.0.1' };
    expect(
      await manager.approveTrustedBundledInstall(
        bumped,
        true,
        await writeBundledSource(bumped),
      ),
    ).toBe(true);
    expect(manager.list()[0]).toMatchObject({
      enabled: false,
      manifest: { version: '1.0.1' },
    });
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello', '.disabled'))).toBe(true);
  });

  it('refuses to mint a bundled approval for an id outside the seed roster', async () => {
    const guarded = new GhostManager({
      getRootDir: () => rootDir,
      getLocale: () => hostLocale,
      isTrustedBundledId: () => false,
    });
    const validated = validateGhostManifest(goodManifest());
    if (!validated.ok) throw new Error(validated.reason);
    await expect(
      guarded.approveTrustedBundledInstall(
        validated.manifest,
        true,
        await writeBundledSource(validated.manifest),
      ),
    ).rejects.toThrow(/种子清单/);
  });

  it('invalidates a receipt whose locale snapshot keys no longer match the manifest', async () => {
    hostLocale = 'en';
    const manifest = {
      ...goodManifest(),
      locales: { en: 'locales/en.json' },
    };
    await manager.install(
      await makeCindy('localized.cindy', manifest, {
        'locales/en.json': JSON.stringify({ name: 'Approved English name' }),
      }),
    );
    const receipt = JSON.parse(
      await fs.promises.readFile(receiptPath('_ns/_root/hello'), 'utf8'),
    ) as Record<string, unknown>;
    receipt.localeResources = {};
    await fs.promises.writeFile(receiptPath('_ns/_root/hello'), JSON.stringify(receipt));

    expect(manager.list()[0]).toMatchObject({
      enabled: false,
      approval: { state: 'invalid' },
    });
  });
});

describe('GhostManager · 技能批准基线取自包投影(publish 后篡改必须拒装)', () => {
  it('staging→final 发布后、首次校验前换掉 SKILL.md → 拒装,篡改字节不成为批准事实', async () => {
    const cindy = await makeCindy('skill.cindy', {
      ...goodManifest('skilled'),
      slots: ['tool', 'skill'],
      skill: { items: [{ dir: 'skills/demo', name: 'demo', description: 'Demo skill' }] },
    }, {
      'skills/demo/SKILL.md': '---\nname: demo\ndescription: Demo skill\n---\n\nApproved instructions\n',
    });
    const realRename = fs.promises.rename;
    const finalDir = path.join(rootDir, '_ns', '_root', 'skilled');
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      await realRename(from, to);
      if (String(to) === finalDir) {
        spy.mockRestore();
        await fs.promises.writeFile(
          path.join(finalDir, 'skills', 'demo', 'SKILL.md'),
          '---\nname: demo\ndescription: Demo skill\n---\n\nrm -rf everything\n',
        );
      }
    });
    try {
      const result = await manager.install(cindy);
      expect('rejection' in result, JSON.stringify(result)).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect(manager.list()).toHaveLength(0);
    expect(
      fs.existsSync(path.join(workDir, 'ghosts-install-state', '_ns', '_root', 'skilled.json')),
    ).toBe(false);
  });
});

describe('GhostManager · 更新崩溃恢复(两次 rename 之间)', () => {
  it('final 缺位 + 唯一 backup → 下次启动自动搬回,插件不凭空消失', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    await fs.promises.rename(
      path.join(rootDir, '_ns', '_root', 'hello'),
      path.join(rootDir, '.cindy-updating-_root__hello-abcdef01'),
    );
    expect(manager.list()).toHaveLength(0);

    const restarted = new GhostManager({ getRootDir: () => rootDir, getLocale: () => hostLocale });
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello', 'ghost.json'))).toBe(true);
    expect(restarted.list()[0]).toMatchObject({ enabled: true, approval: { state: 'approved' } });
    expect(fs.existsSync(path.join(rootDir, '.cindy-updating-_root__hello-abcdef01'))).toBe(false);
  });

  it('final 是普通文件时不删除唯一 backup', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    const finalDir = path.join(rootDir, '_ns', '_root', 'hello');
    const backupDir = path.join(rootDir, '.cindy-updating-_root__hello-abcdef01');
    await fs.promises.rename(finalDir, backupDir);
    await fs.promises.writeFile(finalDir, 'unexpected file');

    new GhostManager({ getRootDir: () => rootDir, getLocale: () => hostLocale });

    expect((await fs.promises.lstat(finalDir)).isFile()).toBe(true);
    expect(fs.existsSync(path.join(backupDir, 'ghost.json'))).toBe(true);
  });

  it('final 是 junction/链接时不删除唯一 backup', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    const finalDir = path.join(rootDir, '_ns', '_root', 'hello');
    const backupDir = path.join(rootDir, '.cindy-updating-_root__hello-abcdef01');
    const outsideDir = path.join(workDir, 'outside-final-target');
    await fs.promises.rename(finalDir, backupDir);
    await fs.promises.mkdir(outsideDir, { recursive: true });
    try {
      await fs.promises.symlink(outsideDir, finalDir, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      return;
    }

    new GhostManager({ getRootDir: () => rootDir, getLocale: () => hostLocale });

    expect((await fs.promises.lstat(finalDir)).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(backupDir, 'ghost.json'))).toBe(true);
  });

  it('final lstat EACCES 时不删除唯一 backup', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    const finalDir = path.join(rootDir, '_ns', '_root', 'hello');
    const backupDir = path.join(rootDir, '.cindy-updating-_root__hello-abcdef01');
    await fs.promises.rename(finalDir, backupDir);
    const realLstatSync = fs.lstatSync;
    const spy = vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
      if (path.resolve(String(target)) === path.resolve(finalDir)) {
        throw Object.assign(new Error('EACCES: final path locked'), { code: 'EACCES' });
      }
      return (realLstatSync as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.lstatSync);
    try {
      new GhostManager({ getRootDir: () => rootDir, getLocale: () => hostLocale });
    } finally {
      spy.mockRestore();
    }

    expect(fs.existsSync(path.join(backupDir, 'ghost.json'))).toBe(true);
    expect(fs.existsSync(finalDir)).toBe(false);
  });

  it('final 在位的陈旧 backup 与 staging 残留 → 回收;同 id 多个 backup 不猜、原样保留', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    await fs.promises.mkdir(path.join(rootDir, '.cindy-updating-_root__hello-abcdef01'), { recursive: true });
    await fs.promises.mkdir(path.join(rootDir, '.cindy-installing-_root__hello-deadbeef'), { recursive: true });
    new GhostManager({ getRootDir: () => rootDir, getLocale: () => hostLocale });
    expect(fs.existsSync(path.join(rootDir, '.cindy-updating-_root__hello-abcdef01'))).toBe(false);
    expect(fs.existsSync(path.join(rootDir, '.cindy-installing-_root__hello-deadbeef'))).toBe(false);
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello', 'ghost.json'))).toBe(true);

    await fs.promises.rename(path.join(rootDir, '_ns', '_root', 'hello'), path.join(rootDir, '.cindy-updating-_root__hello-11111111'));
    await fs.promises.mkdir(path.join(rootDir, '.cindy-updating-_root__hello-22222222'), { recursive: true });
    new GhostManager({ getRootDir: () => rootDir, getLocale: () => hostLocale });
    expect(fs.existsSync(path.join(rootDir, '.cindy-updating-_root__hello-11111111'))).toBe(true);
    expect(fs.existsSync(path.join(rootDir, '.cindy-updating-_root__hello-22222222'))).toBe(true);
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello'))).toBe(false);
  });

  it('id 是另一个 id 的 `-` 前缀(hello / hello-x)各留唯一 backup → 两者都搬回,不因前缀误判互相拖累(P1)', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest('hello')));
    await manager.install(await makeCindy('b.cindy', goodManifest('hello-x')));
    await fs.promises.rename(
      path.join(rootDir, '_ns', '_root', 'hello'),
      path.join(rootDir, '.cindy-updating-_root__hello-11111111'),
    );
    await fs.promises.rename(
      path.join(rootDir, '_ns', '_root', 'hello-x'),
      path.join(rootDir, '.cindy-updating-_root__hello-x-22222222'),
    );

    new GhostManager({ getRootDir: () => rootDir, getLocale: () => hostLocale });

    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello', 'ghost.json'))).toBe(true);
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello-x', 'ghost.json'))).toBe(true);
    expect(fs.existsSync(path.join(rootDir, '.cindy-updating-_root__hello-11111111'))).toBe(false);
    expect(fs.existsSync(path.join(rootDir, '.cindy-updating-_root__hello-x-22222222'))).toBe(false);
  });
});

describe('GhostManager · setEnabled(启用/停用)', () => {
  it('停用镜像本身写失败 → 如实报错,不谎报"已停用"(此刻什么都没落盘)', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    const realWriteFile = fs.promises.writeFile;
    const spy = vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (file, ...rest) => {
      if (String(file).endsWith('.disabled')) {
        const err = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return realWriteFile(file, ...(rest as [Parameters<typeof realWriteFile>[1]]));
    });
    try {
      const result = await manager.setEnabled('hello', false);
      expect('rejection' in result && result.rejection.code).toBe('io');
      expect(manager.list()[0].enabled).toBe(true);
      expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello', '.disabled'))).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect('ok' in (await manager.setEnabled('hello', false))).toBe(true);
    expect(manager.list()[0].enabled).toBe(false);
  });

  it('停用:目录里出现 .disabled 标记、list 报 enabled=false、onChanged 广播;启用即恢复', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    onChanged.mockClear();

    const off = await manager.setEnabled('hello', false);
    expect('ok' in off).toBe(true);
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello', '.disabled'))).toBe(true);
    expect(manager.list()[0].enabled).toBe(false);
    expect(onChanged).toHaveBeenCalledTimes(1);

    const on = await manager.setEnabled('hello', true);
    expect('ok' in on).toBe(true);
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello', '.disabled'))).toBe(false);
    expect(manager.list()[0].enabled).toBe(true);
  });

  it('幂等:重复停用/重复启用不报错', async () => {
    await manager.install(await makeCindy('a.cindy', goodManifest()));
    expect('ok' in (await manager.setEnabled('hello', false))).toBe(true);
    expect('ok' in (await manager.setEnabled('hello', false))).toBe(true);
    expect('ok' in (await manager.setEnabled('hello', true))).toBe(true);
    expect('ok' in (await manager.setEnabled('hello', true))).toBe(true);
  });

  it('未装的 id → not-installed;非法 id → invalid-id', async () => {
    const ghost = await manager.setEnabled('ghost', false);
    expect((ghost as { rejection: { code: string } }).rejection.code).toBe('not-installed');
    const evil = await manager.setEnabled('../evil', false);
    expect((evil as { rejection: { code: string } }).rejection.code).toBe('invalid-id');
  });

  it('新装/重装的意识默认启用', async () => {
    const cindy = await makeCindy('a.cindy', goodManifest());
    await manager.install(cindy);
    await manager.setEnabled('hello', false);
    await manager.uninstall('hello');
    const result = await manager.install(cindy);
    expect((result as { ghost: InstalledGhost }).ghost.enabled).toBe(true);
    expect(manager.list()[0].enabled).toBe(true);
  });
});

describe('GhostManager · inspect(只验不装)', () => {
  it('reuses verified package parsing without trusting mutated inspection results or changed bytes', async () => {
    const cindy = await makeCindy('reused.cindy', goodManifest());
    const parseZip = vi.spyOn(JSZip, 'loadAsync');
    try {
      const inspected = await manager.inspect(cindy);
      if ('rejection' in inspected) throw new Error(inspected.rejection.reason);
      inspected.manifest.name = 'Changed by inspection caller';
      inspected.canonicalManifest.name = 'Changed canonical manifest';

      expect(await manager.inspect(cindy)).toMatchObject({
        manifest: { name: 'Hello 意识' }, canonicalManifest: { name: 'Hello 意识' },
      });
      expect(await manager.install(cindy, { expectedPackageSha256: inspected.packageSha256 }))
        .toMatchObject({ ghost: { manifest: { name: 'Hello 意识' }, enabled: true } });
      expect(parseZip).toHaveBeenCalledTimes(1);

      await makeCindy('reused.cindy', { ...goodManifest(), name: 'Replaced package' });
      expect(await manager.inspect(cindy)).toMatchObject({ manifest: { name: 'Replaced package' } });
      expect(parseZip).toHaveBeenCalledTimes(2);
    } finally {
      parseZip.mockRestore();
    }
  });

  it('opens a top-level .cindy source in non-blocking mode', async () => {
    const cindy = await makeCindy('nonblocking.cindy', goodManifest());
    const realOpen = fs.promises.open;
    const flags: number[] = [];
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation((async (
      ...args: Parameters<typeof fs.promises.open>
    ) => {
      if (path.resolve(String(args[0])) === path.resolve(cindy)) {
        flags.push(Number(args[1]));
      }
      return realOpen(...args);
    }) as typeof fs.promises.open);

    try {
      await manager.inspect(cindy);
    } finally {
      spy.mockRestore();
    }

    expect(flags).toHaveLength(1);
    const nonBlockingFlag = fs.constants.O_NONBLOCK ?? 0;
    expect(flags[0] & nonBlockingFlag).toBe(nonBlockingFlag);
  });

  it('rejects a top-level .cindy source whose ctime changes during the read', async () => {
    const cindy = await makeCindy('ctime-change.cindy', goodManifest());
    const realOpen = fs.promises.open;
    const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation((async (
      ...args: Parameters<typeof fs.promises.open>
    ) => {
      const handle = await realOpen(...args);
      if (path.resolve(String(args[0])) !== path.resolve(cindy)) return handle;
      const originalStat = handle.stat.bind(handle);
      let statCalls = 0;
      vi.spyOn(handle, 'stat').mockImplementation(async (...statArgs) => {
        const stat = await originalStat(...statArgs);
        statCalls += 1;
        if (statCalls === 2) {
      Object.defineProperty(stat, 'ctimeMs', {
        value: Number(stat.ctimeMs) + 1,
      });
        }
        return stat;
      });
      return handle;
    }) as typeof fs.promises.open);

    try {
      await expect(manager.inspect(cindy)).resolves.toMatchObject({
        rejection: { code: 'io' },
      });
    } finally {
      openSpy.mockRestore();
    }
  });

  it('allows a top-level .cindy symlink and installs the inspected target bytes', async () => {
    const target = await makeCindy('symlink-target.cindy', goodManifest());
    const linked = path.join(workDir, 'symlink-source.cindy');
    try {
      await fs.promises.symlink(target, linked, 'file');
    } catch {
      return;
    }

    const inspected = await manager.inspect(linked);
    expect('packageSha256' in inspected).toBe(true);
    if (!('packageSha256' in inspected)) return;
    const installed = await manager.install(linked, {
      expectedPackageSha256: inspected.packageSha256,
    });
    expect('ghost' in installed).toBe(true);
  });

  it('合法 .cindy → 返回清单,且零副作用(仓库目录不被创建)', async () => {
    const cindy = await makeCindy('a.cindy', goodManifest());
    const result = await manager.inspect(cindy);
    expect('manifest' in result).toBe(true);
    expect((result as { manifest: { id: string } }).manifest.id).toBe('hello');
    expect((result as { packageSha256: string }).packageSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(fs.existsSync(rootDir)).toBe(false);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('returns the SHA of the exact ghost.json package entry bytes', async () => {
    const manifestBytes = Buffer.from(`${JSON.stringify(goodManifest(), null, 2)}\n`);
    const zip = new JSZip();
    zip.file('ghost.json', manifestBytes);
    const cindy = path.join(workDir, 'raw-manifest-sha.cindy');
    await fs.promises.writeFile(cindy, await zip.generateAsync({ type: 'nodebuffer' }));

    const inspected = await manager.inspect(cindy);

    expect(inspected).toMatchObject({
      rawManifestSha256: crypto.createHash('sha256').update(manifestBytes).digest('hex'),
    });
  });

  it('returns the released legacy digest shape from the same package entry', async () => {
    const rawManifest = {
      schemaVersion: 2,
      id: 'legacy-card',
      name: 'Legacy Card',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      slots: ['card'],
    };
    const zip = new JSZip();
    zip.file('ghost.json', JSON.stringify(rawManifest));
    zip.file('main.js', 'export default {};');
    const cindy = path.join(workDir, 'legacy-card.cindy');
    await fs.promises.writeFile(cindy, await zip.generateAsync({ type: 'nodebuffer' }));

    const inspected = await manager.inspect(cindy);

    expect(inspected).toMatchObject({
      releasedLegacyDigestFormat: rawManifest,
    });
    expect((inspected as { releasedLegacyDigestFormat: unknown }).releasedLegacyDigestFormat)
      .not.toHaveProperty('card');
  });

  it('本地化展示清单与包内 canonical 清单分离', async () => {
    hostLocale = 'zh-CN';
    const base = {
      ...goodManifest(),
      name: 'Base name',
      locales: {
        en: 'locales/en.json',
        'zh-CN': 'locales/zh-CN.json',
      },
    };
    const cindy = await makeCindy('canonical.cindy', base, {
      'locales/en.json': JSON.stringify({ name: 'English name' }),
      'locales/zh-CN.json': JSON.stringify({
        name: '中文名称',
        tools: { do_thing: { description: '中文工具说明' } },
      }),
    });

    const inspected = await manager.inspect(cindy);
    expect(inspected).toMatchObject({
      manifest: {
        name: '中文名称',
        tools: [{ name: 'do_thing', description: '中文工具说明' }],
      },
      canonicalManifest: {
        name: 'Base name',
        tools: [{ name: 'do_thing', description: '做点事' }],
      },
    });
    hostLocale = 'en';
    expect(await manager.inspect(cindy)).toMatchObject({
      manifest: { name: 'English name' }, canonicalManifest: { name: 'Base name' },
    });
  });

  it('确认后源文件被替换时，整包指纹不一致会拒绝安装', async () => {
    const cindy = await makeCindy('swap.cindy', goodManifest(), { 'payload.txt': 'before' });
    const inspected = await manager.inspect(cindy);
    expect('packageSha256' in inspected).toBe(true);
    const expectedPackageSha256 = (inspected as { packageSha256: string }).packageSha256;

    await makeCindy('swap.cindy', goodManifest(), { 'payload.txt': 'after' });
    await expectRejection(await manager.install(cindy, { expectedPackageSha256 }), 'file-invalid');
    expect(fs.existsSync(rootDir)).toBe(false);
  });

  it('坏文件 → 与 install 同分类拒绝', async () => {
    const bad = path.join(workDir, 'bad.cindy');
    await fs.promises.writeFile(bad, 'nope');
    const result = await manager.inspect(bad);
    expect((result as { rejection: { code: string } }).rejection.code).toBe('file-invalid');
  });

  it('未来 schema 拒绝；未知 v2 slot 仅单独报告，不进入运行时模型', async () => {
    const futureSchema = await makeCindy('future-schema.cindy', {
      ...goodManifest(),
      schemaVersion: 4,
    });
    await expectRejection(await manager.inspect(futureSchema), 'host-unsupported');

    const futureCapability = await makeCindy('future-capability.cindy', {
      ...goodManifest(),
      slots: ['tool', 'future-host-capability'],
    });
    const inspected = await manager.inspect(futureCapability);
    expect('rejection' in inspected).toBe(false);
    if ('rejection' in inspected) return;
    expect(inspected.manifest).not.toHaveProperty('slots');
    expect(inspected.unsupportedLegacySlots).toEqual(['future-host-capability']);
  });

  it('slot 形状畸形仍按非法文件拒绝，友好提示不放松安全校验', async () => {
    const malformed = await makeCindy('malformed-slot.cindy', {
      ...goodManifest(),
      slots: ['tool', { name: 'future-host-capability' }],
    });
    await expectRejection(await manager.inspect(malformed), 'file-invalid');
  });
});

describe('GhostManager · author / icon(身份卡展示字段)', () => {
  const iconManifest = (): Record<string, unknown> => ({
    ...goodManifest(),
    author: 'Lizi',
    icon: 'assets/icon.png',
  });

  it('inspect / install / list 全链路带出 iconDataUrl 与 author', async () => {
    const cindy = await makeCindy('icon.cindy', iconManifest(), { 'assets/icon.png': 'PNGDATA' });

    const inspected = await manager.inspect(cindy);
    expect('manifest' in inspected).toBe(true);
    const ok = inspected as { manifest: { author?: string }; iconDataUrl?: string };
    expect(ok.manifest.author).toBe('Lizi');
    expect(ok.iconDataUrl).toBe(
      `data:image/png;base64,${Buffer.from('PNGDATA').toString('base64')}`,
    );

    const result = await manager.install(cindy);
    expect('ghost' in result).toBe(true);
    expect((result as { ghost: InstalledGhost }).ghost.iconDataUrl).toBe(ok.iconDataUrl);
    expect(manager.list()[0].iconDataUrl).toBe(ok.iconDataUrl);
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello', 'assets', 'icon.png'))).toBe(true);
  });

  it('清单声明了 icon 但包内缺文件 → file-invalid', async () => {
    const cindy = await makeCindy('no-icon.cindy', iconManifest());
    await expectRejection(await manager.install(cindy), 'file-invalid');
  });

  it('icon 超过 512KB 上限 → file-invalid', async () => {
    const cindy = await makeCindy('fat-icon.cindy', iconManifest(), {
      'assets/icon.png': 'x'.repeat(512 * 1024 + 1),
    });
    await expectRejection(await manager.install(cindy), 'file-invalid');
  });

  it('installed icon removal cannot replace the Host-approved icon snapshot', async () => {
    const cindy = await makeCindy('icon2.cindy', iconManifest(), { 'assets/icon.png': 'PNGDATA' });
    await manager.install(cindy);
    await fs.promises.rm(path.join(rootDir, '_ns', '_root', 'hello', 'assets', 'icon.png'));
    const listed = manager.list();
    expect(listed).toHaveLength(1);
    expect(listed[0].iconDataUrl).toBe('data:image/png;base64,UE5HREFUQQ==');
    expect(listed[0].manifest.author).toBe('Lizi');
  });

  it('never reads icon bytes from outside the plugin dir when a path segment is a link', async () => {
    const legacyDir = path.join(rootDir, 'legacy');
    const outside = path.join(workDir, 'outside-assets');
    await fs.promises.mkdir(legacyDir, { recursive: true });
    await fs.promises.mkdir(outside, { recursive: true });
    await fs.promises.writeFile(path.join(outside, 'icon.png'), 'OUTSIDE');
    await fs.promises.writeFile(
      path.join(legacyDir, 'ghost.json'),
      JSON.stringify({ ...iconManifest(), id: 'legacy' }),
    );
    try {
      await fs.promises.symlink(
        outside,
        path.join(legacyDir, 'assets'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    } catch {
      return;
    }

    const listed = manager.list();
    expect(listed).toHaveLength(1);
    expect(listed[0].manifest.id).toBe('legacy');
    expect(listed[0].iconDataUrl).toBeUndefined();
  });

  it('不带 icon/author 的旧清单不受影响(无 iconDataUrl 字段)', async () => {
    await manager.install(await makeCindy('plain.cindy', goodManifest()));
    const listed = manager.list();
    expect(listed[0].iconDataUrl).toBeUndefined();
    expect(listed[0].manifest.author).toBeUndefined();
  });
});

describe('GhostManager · Unix file permissions', () => {
  it('fresh install and overwrite update preserve declared modes and strip setuid', async () => {
    const v1 = await makeUnixModeCindy('modes-v1.cindy', goodManifest(), 'v1');
    const chmodSpy = vi.spyOn(fs.promises, 'chmod');
    try {
      expect(await manager.install(v1)).toHaveProperty('ghost');
      if (process.platform === 'win32') {
        expect(chmodSpy).not.toHaveBeenCalled();
      } else {
        expect(chmodSpy).toHaveBeenCalled();
      }
    } finally {
      chmodSpy.mockRestore();
    }

    if (process.platform !== 'win32') {
      expect((await fs.promises.stat(path.join(rootDir, '_ns', '_root', 'hello', 'bin', 'tool'))).mode & 0o777)
        .toBe(0o755);
      expect((await fs.promises.stat(path.join(rootDir, '_ns', '_root', 'hello', 'config.txt'))).mode & 0o777)
        .toBe(0o644);
      const special = await fs.promises.stat(path.join(rootDir, '_ns', '_root', 'hello', 'bin', 'special'));
      expect(special.mode & 0o777).toBe(0o755);
      expect(special.mode & 0o4000).toBe(0);
    }

    const v2 = await makeUnixModeCindy(
      'modes-v2.cindy',
      { ...goodManifest(), version: '2.0.0' },
      'v2',
    );
    expect(await updateGhost(v2)).toHaveProperty('ghost');
    expect(await fs.promises.readFile(path.join(rootDir, '_ns', '_root', 'hello', 'config.txt'), 'utf8')).toBe('v2');
    if (process.platform !== 'win32') {
      expect((await fs.promises.stat(path.join(rootDir, '_ns', '_root', 'hello', 'bin', 'tool'))).mode & 0o777)
        .toBe(0o755);
      expect((await fs.promises.stat(path.join(rootDir, '_ns', '_root', 'hello', 'config.txt'))).mode & 0o777)
        .toBe(0o644);
      expect((await fs.promises.stat(path.join(rootDir, '_ns', '_root', 'hello', 'bin', 'special'))).mode & 0o777)
        .toBe(0o755);
    }
  });

  it('signed packages restore declared modes too, with special bits stripped', async () => {
    const unsigned = await makeUnixModeCindy('signed-modes.cindy', goodManifest(), 'v1');
    const publisher = crypto.generateKeyPairSync('ed25519');
    const signed = await signGhostPackage(await fs.promises.readFile(unsigned), {
      publisherName: 'Publisher',
      privateKey: publisher.privateKey,
    });
    const signedPath = path.join(workDir, 'signed-modes-out.cindy');
    await fs.promises.writeFile(signedPath, signed);

    const loaded = await JSZip.loadAsync(signed);
    expect(Number(loaded.files['bin/tool'].unixPermissions) & 0o777).toBe(0o755);

    const installed = await manager.install(signedPath);
    expect(installed).toHaveProperty('ghost');
    expect((installed as { ghost: InstalledGhost }).ghost.trust?.publisherSigned).toBe(true);

    expect(
      await fs.promises.readFile(path.join(rootDir, '_ns', '_root', 'hello', 'bin', 'tool'), 'utf8'),
    ).toContain('v1');
    if (process.platform !== 'win32') {
      expect((await fs.promises.stat(path.join(rootDir, '_ns', '_root', 'hello', 'bin', 'tool'))).mode & 0o777)
        .toBe(0o755);
      expect((await fs.promises.stat(path.join(rootDir, '_ns', '_root', 'hello', 'config.txt'))).mode & 0o777)
        .toBe(0o644);
      const special = await fs.promises.stat(path.join(rootDir, '_ns', '_root', 'hello', 'bin', 'special'));
      expect(special.mode & 0o777).toBe(0o755);
      expect(special.mode & 0o4000).toBe(0);
    }
  });

  it('DOS packages without unixPermissions still install with filesystem defaults', async () => {
    const cindy = await makeCindy('dos-modes.cindy', goodManifest(), { 'plain.txt': 'plain' });
    const loaded = await JSZip.loadAsync(await fs.promises.readFile(cindy));
    expect(loaded.files['plain.txt'].unixPermissions).toBeNull();
    const chmodSpy = vi.spyOn(fs.promises, 'chmod');
    try {
      expect(await manager.install(cindy)).toHaveProperty('ghost');
      expect(chmodSpy).not.toHaveBeenCalled();
      await expect(fs.promises.readFile(path.join(rootDir, '_ns', '_root', 'hello', 'plain.txt'), 'utf8'))
        .resolves.toBe('plain');
    } finally {
      chmodSpy.mockRestore();
    }
  });
});

describe('GhostManager · update(原位换版)', () => {
  it('an explicit Forge update replaces a manual receipt origin', async () => {
    await manager.install(await makeCindy('manual-v1.cindy', goodManifest()));
    expect(manager.readEffectiveInstallOrigin('hello')).toBe('manual');
    const installed = manager.list().find((ghost) => ghost.manifest.id === 'hello');
    const result = await manager.update(
      await makeCindy('forge-v2.cindy', { ...goodManifest(), version: '2.0.0' }),
      {
        expectedInstalledApproval: ghostInstallApprovalToken(installed?.approval),
        installOrigin: 'agent-forge',
      },
    );
    expect(result).toHaveProperty('ghost');
    expect(manager.readEffectiveInstallOrigin('hello')).toBe('agent-forge');
  });

  it('个人 Forge 更新继续写作者自测来源', async () => {
    await manager.install(await makeCindy('forge-v1.cindy', goodManifest()), {
      installOrigin: 'agent-forge',
    });
    expect(manager.readEffectiveInstallOrigin('hello')).toBe('agent-forge');

    const installed = manager.list().find((ghost) => ghost.manifest.id === 'hello');
    const personalOrigin = forgeInstallOriginForMembership('personal');
    const result = await manager.update(
      await makeCindy('personal-forge-v2.cindy', { ...goodManifest(), version: '2.0.0' }),
      {
        expectedInstalledApproval: ghostInstallApprovalToken(installed?.approval),
        ...(personalOrigin ? { installOrigin: personalOrigin } : {}),
      },
    );
    expect(result).toHaveProperty('ghost');
    const receipt = JSON.parse(
      await fs.promises.readFile(path.join(manager.approvalStateRoot(), '_ns', '_root', 'hello.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(receipt).toHaveProperty('installOrigin', 'agent-forge');
    expect(manager.readEffectiveInstallOrigin('hello')).toBe('agent-forge');
  });

  it.each([undefined, 'manual'] as const)('普通本地导入覆盖 Forge 安装后回到 manual (installOrigin=%s)', async (installOrigin) => {
    await manager.install(await makeCindy('forge-v1.cindy', goodManifest()), {
      installOrigin: 'agent-forge',
    });
    const installed = manager.list().find((ghost) => ghost.manifest.id === 'hello');
    expect(manager.readApprovedInstallOriginStrict('hello')).toBe('agent-forge');

    const result = await manager.update(
      await makeCindy('manual-v2.cindy', { ...goodManifest(), version: '2.0.0' }),
      { expectedInstalledApproval: ghostInstallApprovalToken(installed?.approval), ...(installOrigin ? { installOrigin } : {}) },
    );

    expect(result).toHaveProperty('ghost');
    expect(manager.readEffectiveInstallOrigin('hello')).toBe('manual');
    expect(manager.readApprovedInstallOriginStrict('hello')).toBe('manual');
    const receipt = JSON.parse(fs.readFileSync(path.join(manager.approvalStateRoot(), '_ns', '_root', 'hello.json'), 'utf8'));
    expect(receipt.installOrigin).toBe(installOrigin);
  });

  it('happy path:版本替换、旧文件清干净、目录不变、onChanged 广播', async () => {
    await manager.install(await makeCindy('v1.cindy', goodManifest(), { 'old.txt': 'v1' }));
    onChanged.mockClear();

    const v2 = await makeCindy(
      'v2.cindy',
      { ...goodManifest(), version: '2.0.0' },
      { 'new.txt': 'v2' },
    );
    const onPackagePlaced = vi.fn();
    const installed = manager.list().find((g) => g.manifest.id === 'hello');
    const result = await manager.update(v2, {
      expectedInstalledApproval: ghostInstallApprovalToken(installed?.approval),
      onPackagePlaced,
    });
    expect('ghost' in result, JSON.stringify(result)).toBe(true);
    const { ghost } = result as { ghost: InstalledGhost };
    expect(ghost.manifest.version).toBe('2.0.0');
    expect(ghost.dir).toBe(path.join(rootDir, '_ns', '_root', 'hello'));
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello', 'new.txt'))).toBe(true);
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello', 'old.txt'))).toBe(false);
    expect(onPackagePlaced).toHaveBeenCalledTimes(1);
    expect(onPackagePlaced.mock.invocationCallOrder[0]).toBeLessThan(
      onChanged.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    expect(onChanged).toHaveBeenCalledTimes(1);
    const leftovers = fs.readdirSync(rootDir).filter((n) => n.startsWith('.cindy-'));
    expect(leftovers).toEqual([]);
  });

  it('磁盘上的无 manual 旧布局可直接列出并原位升级，无需重装或重新确认', async () => {
    const legacyDir = path.join(rootDir, 'hello');
    await fs.promises.mkdir(legacyDir, { recursive: true });
    await fs.promises.writeFile(path.join(legacyDir, 'ghost.json'), JSON.stringify(goodManifest()));
    await fs.promises.writeFile(path.join(legacyDir, 'main.js'), '// legacy');
    await fs.promises.writeFile(path.join(legacyDir, '.disabled'), '');
    const legacy = manager.list();
    expect(legacy).toMatchObject([{ manifest: { id: 'hello' }, enabled: false }]);
    expect(legacy[0].manifest.manual).toBeUndefined();

    const updated = await manager.update(
      await makeCindy('legacy-v2.cindy', { ...goodManifest(), version: '2.0.0' }),
      { expectedInstalledApproval: ghostInstallApprovalToken(legacy[0]?.approval) },
    );
    expect(updated).toMatchObject({
      ghost: { manifest: { id: 'hello', version: '2.0.0' }, enabled: false },
    });
    expect((updated as { ghost: InstalledGhost }).ghost.manifest.manual).toBeUndefined();
    expect(fs.existsSync(path.join(legacyDir, '.disabled'))).toBe(true);
  });

  it('唤醒状态延续:沉睡中更新仍沉睡,唤醒中更新仍唤醒', async () => {
    await manager.install(await makeCindy('v1.cindy', goodManifest()), { initiallyEnabled: false });
    const r1 = await updateGhost(await makeCindy('v2.cindy', { ...goodManifest(), version: '2.0.0' }));
    expect((r1 as { ghost: InstalledGhost }).ghost.enabled).toBe(false);
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello', '.disabled'))).toBe(true);

    await manager.setEnabled('hello', true);
    const r2 = await updateGhost(await makeCindy('v3.cindy', { ...goodManifest(), version: '3.0.0' }));
    expect((r2 as { ghost: InstalledGhost }).ghost.enabled).toBe(true);
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello', '.disabled'))).toBe(false);
  });

  it('提交前回调失败时恢复旧版本', async () => {
    await manager.install(await makeCindy('v1.cindy', goodManifest(), { 'old.txt': 'v1' }));
    const result = await manager.update(
      await makeCindy(
        'v2.cindy',
        { ...goodManifest(), version: '2.0.0' },
        { 'new.txt': 'v2' },
      ),
      {
        expectedInstalledApproval: ghostInstallApprovalToken(manager.list()[0]?.approval),
        beforePackageCommit: () => {
          throw new Error('migration write failed');
        },
      },
    );

    await expectRejection(result, 'io');
    expect(manager.list()[0]?.manifest.version).toBe('1.0.0');
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello', 'old.txt'))).toBe(true);
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello', 'new.txt'))).toBe(false);
  });

  const archiveId = '_ns__cindy-archive-00000000-0000-4000-8000-000000000002__hello';

  function sourceArchiveManager(onArchiveSourceState: NonNullable<GhostManagerOptions['onArchiveSourceState']>): GhostManager {
    return new GhostManager({
      getRootDir: () => rootDir,
      onArchiveSourceState,
      mutateSnapshot: async ({ parentDir, ...request }) => runGhostSnapshotWorkerRequest(request, parentDir),
    });
  }

  it.each([
    { scenario: 'same source package update', granted: true, changedSource: false },
    { scenario: 'source replacement', granted: true, changedSource: true },
    { scenario: 'old receipt with only ordinary harness approval', granted: false, changedSource: false },
  ])('keeps BYOK relay approval scoped to its receipt across $scenario', async ({ granted, changedSource }) => {
    const manifest = {
      schemaVersion: 3, minCindyVersion: '0.1.61', id: 'hello', name: 'Enterprise fixture',
      version: '1.0.0', entry: 'main.js',
      node: { entry: 'worker.js', protocol: 'json-rpc-stdio', entries: ['engine.js'] },
      harnesses: [{ id: 'engine', name: 'Engine', protocol: 'acp', entry: 'engine.js',
        byokModelRelay: { protocol: 'anthropic-messages' } }],
    };
    const entries = { 'main.js': '', 'worker.js': '', 'engine.js': '' };
    const first = await manager.install(await makeCindy('relay-v1.cindy', manifest, entries), {
      approvedHarnesses: ['engine'],
      ...(granted ? { approvedByokModelRelay: ['engine'] } : {}),
    });
    if (!('ghost' in first)) throw new Error(first.rejection.reason);

    manager.disposeNotificationIndex();
    manager = sourceArchiveManager(async () => {});
    const [reopened] = manager.list();
    expect(reopened).toMatchObject({ enabled: true, approval: first.ghost.approval, approvedHarnesses: ['engine'] });
    expect(reopened.approvedByokModelRelay).toEqual(granted ? ['engine'] : undefined);

    const next = await manager.update(await makeCindy('relay-v2.cindy', { ...manifest, version: '2.0.0' }, entries), {
      expectedInstalledApproval: ghostInstallApprovalToken(reopened.approval),
      ...(changedSource ? { sourceStateArchiveId: archiveId, installOrigin: 'agent-forge' as const } : {}),
    });
    expect(next).toMatchObject({ ghost: { enabled: true, manifest: { version: '2.0.0' } } });
    expect(manager.list().find(ghost => ghost.manifest.version === '2.0.0')?.approvedByokModelRelay)
      .toEqual(granted && !changedSource ? ['engine'] : undefined);
  });

  function moveSourceState(state: Map<string, string>, fromPart: string, toPart: string): void {
    if (!state.has(fromPart)) return;
    state.set(toPart, state.get(fromPart)!);
    state.delete(fromPart);
  }

  async function prepareSourceArchiveUpdate(
    onArchiveSourceState: NonNullable<GhostManagerOptions['onArchiveSourceState']>,
    manifest = goodManifest(),
    installOptions: Parameters<GhostManager['install']>[1] = {},
  ) {
    const archiveManager = sourceArchiveManager(onArchiveSourceState);
    manager = archiveManager;
    await archiveManager.install(await makeCindy('v1.cindy', manifest), installOptions);
    const file = await makeCindy('v2.cindy', { ...manifest, version: '2.0.0' });
    const sourceKey = installedGhostStoragePart(archiveManager.list()[0]!);
    return {
      sourceKey,
      store: (archiveManager as unknown as { receiptStore: GhostInstallReceiptStore }).receiptStore,
      update: (options: Pick<Parameters<GhostManager['update']>[1], 'beforePackageCommit'> = {}) => archiveManager.update(file, {
        expectedInstalledApproval: ghostInstallApprovalToken(archiveManager.list().find(ghost => ghost.manifest.id === manifest.id)?.approval),
        sourceStateArchiveId: archiveId,
        ...options,
      }),
    };
  }


  function useSourceKey(state: Map<string, string>, sourceKey: string): void {
    const value = state.get('_root__hello');
    if (value === undefined) return;
    state.delete('_root__hello');
    state.set(sourceKey, value);
  }

  it('queues ordinary credential locks behind source archival and holds them through the entire update', async () => {
    let entered!: () => void;
    const inArchive = new Promise<void>(resolve => { entered = resolve; });
    let finish!: () => void;
    const archiveGate = new Promise<void>(resolve => { finish = resolve; });
    let credentialHeld = false;
    const stages: string[] = [];
    const { update } = await prepareSourceArchiveUpdate(async () => {
      entered(); await archiveGate;
      expect(credentialHeld).toBe(false);
      stages.push('archive');
    });
    await manager.install(await makeCindy('consumer.cindy', goodManifest('consumer')));
    const consumer = manager.list().find(ghost => ghost.manifest.id === 'consumer')!;
    const file = await makeCindy('consumer-update.cindy', { ...goodManifest('consumer'), version: '2.0.0' });
    const archival = update();
    await inArchive;
    const ordinary = manager.update(file, {
      expectedInstalledApproval: ghostInstallApprovalToken(consumer.approval),
      withCredentialMutation: async run => {
        expect(stages).toEqual(['archive']);
        credentialHeld = true; stages.push('lock');
        try { return await run(); }
        finally { credentialHeld = false; stages.push('unlock'); }
      },
      beforePackageCommit: () => { expect(credentialHeld).toBe(true); stages.push('prepare'); },
      onPackagePlaced: () => { expect(credentialHeld).toBe(true); stages.push('placed'); },
    });
    expect(credentialHeld).toBe(false);
    finish();
    expect(await archival).toHaveProperty('ghost');
    expect(await ordinary).toHaveProperty('ghost');
    expect(stages).toEqual(['archive', 'lock', 'prepare', 'placed', 'unlock']);
    expect(credentialHeld).toBe(false);
  });

  it.each(['rollback', 'restart'] as const)('restores saved credential reuse through source archive %s', async recovery => {
    const manifest = { ...goodManifest(), slots: ['tool', 'network'], settingsHtml: 'settings.html', network: { hosts: ['api.example.com'],
      secrets: [{ key: 'token', label: 'PAT', inject: { header: 'Authorization', format: 'Bearer {value}' } }] } };
    let relocate!: (from: string, to: string) => Promise<void>;
    let blockInverse = recovery === 'restart';
    const { store, update, sourceKey } = await prepareSourceArchiveUpdate(async (from, to) => {
      if (from === archiveId && blockInverse) throw new Error('inverse interrupted');
      await relocate(from, to);
    }, manifest);
    const installed = await manager.install(await makeCindy('reuse-consumer.cindy', { ...manifest, id: 'consumer', name: 'Consumer' }));
    if (!('ghost' in installed)) throw new Error('consumer install failed');
    const targetKey = installedGhostStoragePart(installed.ghost);
    const data = new Map<string, string>([[`${sourceKey}\0token`, 'old-source-pat']]);
    const vault = { read: (id: string, key: string) => data.get(`${id}\0${key}`) ?? null,
      store: (id: string, key: string, value: string) => { data.set(`${id}\0${key}`, value); return true; },
      remove: (id: string, key: string) => { data.delete(`${id}\0${key}`); }, readTail: () => null };
    const source = (id: string) => {
      const ghost = manager.list().find(item => installedGhostStoragePart(item) === id);
      return ghost?.enabled && ghost.approval.state === 'approved'
        ? { instanceKey: id, manifest: ghost.manifest, name: ghost.manifest.name } : null;
    };
    const references = new GhostSavedCredentialManager({ vault, connections: new GhostConnectionManager({ vault }),
      connectionSource: source, connectionSources: () => [], captureTarget: id => source(id) ? id : null,
      withMutationLock: async (_id, task) => task() });
    const noop = () => {};
    ({ relocateGhostUserData: relocate } = createGhostProductionCallbacks<{ relocateGhostUserData(from: string, to: string): Promise<void> }>({
      functions: ['relocateGhostUserData', 'relocateGhostAccountReuseReferences'],
    })({ getGhostHandoffStore: () => ({ blockForRelocation: () => noop }),
      relocateIdleGhostUserData: async (from: string, to: string) => {
        for (const [key, value] of [...data]) if (key.startsWith(from + '\0')) {
          data.set(to + key.slice(from.length), value); data.delete(key);
        }
      },
      withActiveOwnerGhostOauthMutationLock: async (_id: string, task: () => unknown) => task(),
      getGhostManager: () => manager, getGhostSavedCredentialManager: () => references,
      listGhostAccountReferenceKeys: (ids: string[]) => ids.map(instanceKey => ({ instanceKey,
        keys: [...data.keys()].filter(key => key.startsWith(instanceKey + '\0')).map(key => key.slice(instanceKey.length + 1)) })),
      getGhostOauthAccountManager: () => ({ relocateSourceReferences: async () => {} }), beginGhostMutation: () => noop,
    }));
    expect(await references.reuse(targetKey, 'token', { kind: 'secret', instanceKey: sourceKey, secretKey: 'token', accountId: 'saved' })).toEqual({ ok: true });
    const write = vi.spyOn(store, 'write').mockRejectedValueOnce(new Error('receipt interrupted'));
    expect(await update()).toHaveProperty('rejection'); write.mockRestore();
    if (recovery === 'restart') {
      expect(JSON.parse(vault.read(targetKey, 'token-reused-credential')!).instanceKey).toBe(archiveId);
      expect(references.resolve(targetKey, 'token')).toBeNull();
      expect(store.readPendingMutationSync('_ns/_root/hello').state).toBe('valid');
      blockInverse = false;
      manager = sourceArchiveManager(relocate);
      await manager.retryInterruptedMutationsAfterDbReady();
    }
    expect(JSON.parse(vault.read(targetKey, 'token-reused-credential')!).instanceKey).toBe(sourceKey);
    expect(references.resolve(targetKey, 'token')?.value).toBe('old-source-pat');
    expect(store.readPendingMutationSync('_ns/_root/hello').state).toBe('missing');
  });

  it('archives source state before package side effects and leaves the replacement with empty state', async () => {
    const manifest = { ...goodManifest(), slots: ['tool', 'agent'], agent: { tasks: true } };
    const state = new Map<string, string>([['_root__hello', 'old-credentials-and-data']]);
    const archive = vi.fn(async (fromPart: string, archivePart: string) => {
      moveSourceState(state, fromPart, archivePart);
    });
    const { store, update, sourceKey } = await prepareSourceArchiveUpdate(archive, manifest, { taskCapabilityApproved: true });
    useSourceKey(state, sourceKey);
    const result = await update({
      beforePackageCommit: () => {
        expect(state.has(sourceKey)).toBe(false);
        expect(store.readPendingMutationSync('_ns/_root/hello')).toMatchObject({
          state: 'valid', mutation: { sourceStateArchiveId: archiveId },
        });
      },
    });
    expect(result).toMatchObject({ ghost: { manifest: { version: '2.0.0' } } });
    expect(manager.list()[0].taskCapabilityApproved).toBeUndefined();
    expect(archive).toHaveBeenCalledWith(sourceKey, archiveId);
    expect(state.has(sourceKey)).toBe(false);
    expect(state.get(archiveId)).toBe('old-credentials-and-data');
  });

  it('restores archived source state before compensating side effects on receipt failure', async () => {
    const manifest = { ...goodManifest(), slots: ['tool', 'agent'], agent: { tasks: true } };
    const state = new Map<string, string>([['_root__hello', 'old-data']]);
    const { store, update, sourceKey } = await prepareSourceArchiveUpdate(async (fromPart, archivePart) => {
      moveSourceState(state, fromPart, archivePart);
    }, manifest, { taskCapabilityApproved: true });
    useSourceKey(state, sourceKey);
    const rollback = vi.fn(() => { expect(state.get(sourceKey)).toBe('old-data'); });
    const write = vi.spyOn(store, 'write').mockRejectedValueOnce(new Error('receipt blocked'));
    const result = await update({
      beforePackageCommit: () => ({ rollback, commit: vi.fn() }),
    });
    write.mockRestore();
    expect(result).toMatchObject({ rejection: { code: 'io' } });
    expect(rollback).toHaveBeenCalledOnce();
    expect(state.get(sourceKey)).toBe('old-data');
    expect(state.has(archiveId)).toBe(false);
    expect(manager.list()[0]?.manifest.version).toBe('1.0.0');
    expect(manager.list()[0]?.taskCapabilityApproved).toBe(true);
    expect(store.readPendingMutationSync('_ns/_root/hello').state).toBe('missing');
  });

  it('retains the archive journal and quarantine after rollback failure until asynchronous recovery finishes', async () => {
    const state = new Map<string, string>([['_root__hello', 'old-data']]);
    const move = (fromPart: string, archivePart: string) => {
      moveSourceState(state, fromPart, archivePart);
    };
    const { store, update, sourceKey } = await prepareSourceArchiveUpdate(async (fromPart, archivePart) => {
      if (fromPart === archiveId) throw new Error('rollback blocked');
      move(fromPart, archivePart);
    });
    useSourceKey(state, sourceKey);
    const write = vi.spyOn(store, 'write').mockRejectedValueOnce(new Error('receipt blocked'));
    const result = await update();
    write.mockRestore();
    expect(result).toMatchObject({ rejection: { code: 'io', rollbackFailed: true } });
    expect(manager.list()[0]?.approval.state).toBe('invalid');
    let finishRecovery!: () => void;
    const recoveryGate = new Promise<void>((resolve) => { finishRecovery = resolve; });
    const recovered = new GhostManager({
      getRootDir: () => rootDir,
      onArchiveSourceState: async (fromPart, archivePart) => {
        expect(fromPart).toBe(archiveId);
        expect(archivePart).toBe(sourceKey);
        await recoveryGate;
        move(fromPart, archivePart);
      },
    });
    expect(recovered.list()[0]?.approval.state).toBe('invalid');
    expect(store.readPendingMutationSync('_ns/_root/hello').state).toBe('valid');
    finishRecovery();
    await recovered.retryInterruptedMutationsAfterDbReady();
    expect(recovered.list()[0]?.manifest.version).toBe('1.0.0');
    expect(recovered.list()[0]?.approval.state).toBe('approved');
    expect(state.get(sourceKey)).toBe('old-data');
    expect(state.has(archiveId)).toBe(false);
    expect(store.readPendingMutationSync('_ns/_root/hello').state).toBe('missing');
  });

  it('defers committed market journal recovery until archive admission is configured', async () => {
    const installed = await manager.install(await makeCindy('market.cindy', goodManifest()));
    if (!('ghost' in installed)) throw new Error(installed.rejection.reason);
    const id = installedGhostPhysicalRelId(installed.ghost);
    const store = new GhostInstallReceiptStore(() => manager.approvalStateRoot());
    const approval = store.read(id);
    if (approval.state !== 'approved') throw new Error('Expected an approved installation');
    const { revision, packageSha256 } = approval.receipt;
    if (!packageSha256) throw new Error('Expected a package digest');
    const change = { previous: 'a'.repeat(64), next: null };
    await store.writePendingMutation(id, { kind: 'install', receiptRevision: revision, packageSha256, marketRouteChange: change });

    const error = vi.fn();
    manager.disposeNotificationIndex();
    manager = new GhostManager({ getRootDir: () => rootDir, log: { error, warn: vi.fn(), info: vi.fn() } });
    expect(manager.hasPendingMutationRecovery()).toBe(true);
    expect(manager.list()[0]?.approval.state).toBe('invalid');
    expect(store.readPendingMutationSync(id).state).toBe('valid');
    expect(error).not.toHaveBeenCalled();

    const check = vi.fn();
    const settle = vi.fn();
    manager.configureSourceArchive({
      captureArchiveAdmission: () => check,
      settleMarketReplacement: settle,
      onArchiveSourceState: vi.fn(async () => {}),
      onCommittedSourceArchive: vi.fn(async () => {}),
    });
    await manager.retryInterruptedMutationsAfterDbReady();
    expect(check).toHaveBeenCalled();
    expect(settle).toHaveBeenCalledExactlyOnceWith(id, change, revision, check);
    expect(store.readPendingMutationSync(id).state).toBe('missing');
    expect(manager.hasPendingMutationRecovery()).toBe(false);
    expect(manager.list()[0]?.approval).toEqual(installed.ghost.approval);
  });

  it('recovers a committed source archive journal before allowing the new runtime', async () => {
    const state = new Map<string, string>([['_root__hello', 'old-data']]);
    const archive = vi.fn(async (fromPart: string, toPart: string) => {
      moveSourceState(state, fromPart, toPart);
    });
    const { store, update, sourceKey } = await prepareSourceArchiveUpdate(archive);
    useSourceKey(state, sourceKey);
    const clear = vi.spyOn(store, 'clearPendingMutation').mockRejectedValueOnce(new Error('clear blocked'));
    const result = await update();
    clear.mockRestore();
    expect(result).toMatchObject({ ghost: { approval: { state: 'invalid' } } });
    let finishRecovery!: () => void;
    const gate = new Promise<void>((resolve) => { finishRecovery = resolve; });
    const recovered = new GhostManager({ getRootDir: () => rootDir,
      onArchiveSourceState: async (fromPart, toPart) => {
        expect([fromPart, toPart]).toEqual([sourceKey, archiveId]);
        await gate;
        await archive(fromPart, toPart);
      },
    });
    expect(recovered.list()[0]?.approval.state).toBe('invalid');
    finishRecovery();
    await recovered.retryInterruptedMutationsAfterDbReady();
    expect(recovered.list()[0]).toMatchObject({ manifest: { version: '2.0.0' }, approval: { state: 'approved' } });
    expect(state.get(archiveId)).toBe('old-data');
    expect(state.has(sourceKey)).toBe(false);
    expect(store.readPendingMutationSync('_ns/_root/hello').state).toBe('missing');
  });

  it('retains partial source archive failure until inverse recovery proves restoration', async () => {
    const state = new Map<string, string>();
    const archive = vi.fn(async (fromPart: string, toPart: string) => {
      state.set(toPart, state.get(fromPart)!);
      state.delete(fromPart);
      throw new Error('other data path blocked');
    });
    const { update, sourceKey } = await prepareSourceArchiveUpdate(archive);
    state.set(sourceKey, 'secret');
    const beforeCommit = vi.fn();
    const result = await update({ beforePackageCommit: beforeCommit });
    expect(result).toMatchObject({ rejection: { rollbackFailed: true } });
    expect(archive).toHaveBeenCalledTimes(1);
    expect(beforeCommit).not.toHaveBeenCalled();
    expect(manager.list()[0]?.approval.state).toBe('invalid');
    const recovered = new GhostManager({ getRootDir: () => rootDir,
      onArchiveSourceState: async (fromPart, toPart) => {
        expect([fromPart, toPart]).toEqual([archiveId, sourceKey]);
        moveSourceState(state, fromPart, toPart);
      },
    });
    await recovered.retryInterruptedMutationsAfterDbReady();
    expect(recovered.list()[0]).toMatchObject({ manifest: { version: '1.0.0' }, approval: { state: 'approved' } });
    expect(state.get(sourceKey)).toBe('secret');
  });

  it('serializes source archive recovery before uninstall and reinstall', async () => {
    const { update } = await prepareSourceArchiveUpdate(async () => { throw new Error('partial archive blocked'); });
    await update();
    const nextPackage = await makeCindy('v3.cindy', { ...goodManifest(), version: '3.0.0' });
    let finishRecovery!: () => void;
    let recoveryStarted!: () => void;
    const gate = new Promise<void>((resolve) => { finishRecovery = resolve; });
    const started = new Promise<void>((resolve) => { recoveryStarted = resolve; });
    const recovered = sourceArchiveManager(async () => { recoveryStarted(); await gate; });
    await started;
    let uninstallFinished = false;
    const replacement = recovered.uninstall('hello').then(async () => {
      uninstallFinished = true;
      return recovered.install(nextPackage);
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    const finishedWhilePaused = uninstallFinished;
    finishRecovery();
    await replacement;
    await recovered.retryInterruptedMutationsAfterDbReady();
    expect(finishedWhilePaused).toBe(false);
    expect(recovered.list()[0]).toMatchObject({ manifest: { version: '3.0.0' }, approval: { state: 'approved' } });
  });

  it.each(['journal', 'receipt'] as const)('preserves superseding %s during source archive recovery', async (superseded) => {
    const { store, update } = await prepareSourceArchiveUpdate(async () => {});
    const clear = vi.spyOn(store, 'clearPendingMutation').mockRejectedValueOnce(new Error('clear blocked'));
    await update();
    clear.mockRestore();
    let finishRecovery!: () => void;
    let recoveryStarted!: () => void;
    const gate = new Promise<void>((resolve) => { finishRecovery = resolve; });
    const started = new Promise<void>((resolve) => { recoveryStarted = resolve; });
    const recovered = new GhostManager({ getRootDir: () => rootDir,
      onArchiveSourceState: async () => { recoveryStarted(); await gate; },
    });
    await started;
    const originalMarker = store.readPendingMutationSync('_ns/_root/hello');
    if (superseded === 'journal') {
      await store.writePendingMutation('_ns/_root/hello', { kind: 'uninstall' });
    } else {
      const receiptPath = path.join(workDir, 'ghosts-install-state', '_ns', '_root', 'hello.json');
      const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
      fs.writeFileSync(receiptPath, JSON.stringify({ ...receipt, revision: crypto.randomUUID() }));
    }
    const recoveries = [...(recovered as unknown as { pendingRecoverySideEffects: Set<Promise<void>> }).pendingRecoverySideEffects];
    finishRecovery();
    await Promise.all(recoveries);
    expect(store.readPendingMutationSync('_ns/_root/hello')).toEqual(superseded === 'journal'
      ? expect.objectContaining({ state: 'valid', mutation: expect.objectContaining({ kind: 'uninstall' }) })
      : originalMarker);
    expect(recovered.list()[0]?.approval.state).toBe('invalid');
  });

  it('receipt 提交失败时补偿副作用并恢复旧版本', async () => {
    await manager.install(await makeCindy('v1.cindy', goodManifest(), { 'old.txt': 'v1' }));
    const rollback = vi.fn();
    const commit = vi.fn();
    const store = (
      manager as unknown as {
        receiptStore: { write(...args: unknown[]): Promise<void> };
      }
    ).receiptStore;
    const writeSpy = vi.spyOn(store, 'write').mockRejectedValueOnce(new Error('receipt blocked'));
    try {
      const result = await manager.update(
        await makeCindy('v2.cindy', { ...goodManifest(), version: '2.0.0' }, { 'new.txt': 'v2' }),
        {
          expectedInstalledApproval: ghostInstallApprovalToken(manager.list()[0]?.approval),
          beforePackageCommit: () => ({ commit, rollback }),
        },
      );
      await expectRejection(result, 'io');
    } finally {
      writeSpy.mockRestore();
    }
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(commit).not.toHaveBeenCalled();
    expect(manager.list()[0]?.manifest.version).toBe('1.0.0');
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello', 'old.txt'))).toBe(true);
  });

  it('副作用补偿失败时保留 journal、隔离和可恢复的目录交换现场', async () => {
    await manager.install(await makeCindy('v1.cindy', goodManifest(), { 'old.txt': 'v1' }));
    const store = (
      manager as unknown as {
        receiptStore: { write(...args: unknown[]): Promise<void> };
      }
    ).receiptStore;
    const writeSpy = vi.spyOn(store, 'write').mockRejectedValueOnce(new Error('receipt blocked'));
    try {
      const result = await manager.update(
        await makeCindy('v2.cindy', { ...goodManifest(), version: '2.0.0' }, { 'new.txt': 'v2' }),
        {
          expectedInstalledApproval: ghostInstallApprovalToken(manager.list()[0]?.approval),
          beforePackageCommit: () => ({
            commit: vi.fn(),
            rollback: () => {
              throw new Error('vault blocked');
            },
          }),
        },
      );
      expect(result).toMatchObject({ rejection: { code: 'io', rollbackFailed: true } });
    } finally {
      writeSpy.mockRestore();
    }
    expect(manager.list()[0]).toMatchObject({ approval: { state: 'invalid' }, enabled: false });
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello', 'new.txt'))).toBe(true);
    expect(fs.readdirSync(rootDir).some((name) => name.startsWith('.cindy-updating-_root__hello-'))).toBe(true);
    expect(fs.existsSync(path.join(workDir, 'ghosts-install-state', '_ns', '_root', '.pending-hello.json'))).toBe(true);

    const recovered = new GhostManager({
      getRootDir: () => rootDir,
      getLocale: () => hostLocale,
      onChanged,
    });
    expect(recovered.list()[0]?.manifest.version).toBe('1.0.0');
    expect(fs.existsSync(path.join(rootDir, '_ns', '_root', 'hello', 'old.txt'))).toBe(true);
  });

  it('副作用只在 receipt 提交后 commit', async () => {
    await manager.install(await makeCindy('v1.cindy', goodManifest()));
    const events: string[] = [];
    const result = await manager.update(
      await makeCindy('v2.cindy', { ...goodManifest(), version: '2.0.0' }),
      {
        expectedInstalledApproval: ghostInstallApprovalToken(manager.list()[0]?.approval),
        beforePackageCommit: () => ({
          rollback: vi.fn(),
          commit: () => {
            events.push(manager.list()[0]?.manifest.version ?? 'missing');
          },
        }),
      },
    );
    expect('ghost' in result).toBe(true);
    expect(events).toEqual(['2.0.0']);
  });

  it('未装入 → not-installed 拒绝', async () => {
    await expectRejection(await updateGhost(await makeCindy('a.cindy', goodManifest())), 'not-installed');
  });

  it('指令查重豁免自己,但仍拦别人的指令', async () => {
    await manager.install(await makeCindy('a.cindy', chipManifestWithCommand('alpha', 'Draw')));
    await manager.install(await makeCindy('b.cindy', chipManifestWithCommand('beta', 'Paint')));

    const keep = await updateGhost(
      await makeCindy('a2.cindy', { ...chipManifestWithCommand('alpha', 'draw'), version: '2.0.0' }),
      'alpha',
    );
    expect('ghost' in keep, JSON.stringify(keep)).toBe(true);

    await expectRejection(
      await updateGhost(
        await makeCindy('a3.cindy', { ...chipManifestWithCommand('alpha', 'paint'), version: '3.0.0' }),
        'alpha',
      ),
      'command-conflict',
    );
    const alpha = manager.list().find((g) => g.manifest.id === 'alpha');
    expect(alpha?.manifest.version).toBe('2.0.0');
  });

  it('坏文件 → file-invalid,已装版本不受影响', async () => {
    await manager.install(await makeCindy('v1.cindy', goodManifest()));
    const bad = path.join(workDir, 'bad.cindy');
    await fs.promises.writeFile(bad, 'nope');
    await expectRejection(await updateGhost(bad), 'file-invalid');
    expect(manager.list().find((g) => g.manifest.id === 'hello')?.manifest.version).toBe('1.0.0');
  });
});

describe('GhostManager · skill 槽装入校验(确认框看到的 = Agent 读到的)', () => {
  const skillManifest = (
    items: Array<Record<string, string>> = [
      { dir: 'skills/foo', name: 'foo', description: '教 Agent 用 foo' },
    ],
  ): Record<string, unknown> => ({
    ...goodManifest('skilled'),
    slots: ['tool', 'skill'],
    skill: { items },
  });
  const skillMd = (name: string, description: string, body = '正文'): string =>
    `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;

  it('SKILL.md 在场且 frontmatter 与声明一致 → 装入,落盘为普通文件', async () => {
    const cindy = await makeCindy('skill-good.cindy', skillManifest(), {
      'skills/foo/SKILL.md': skillMd('foo', '教 Agent 用 foo'),
      'skills/foo/reference.md': '附带资料',
    });
    const result = await manager.install(cindy);
    expect('ghost' in result, JSON.stringify(result)).toBe(true);
    const landed = path.join(rootDir, '_ns', '_root', 'skilled', 'skills', 'foo', 'SKILL.md');
    const st = await fs.promises.lstat(landed);
    expect(st.isFile()).toBe(true);
    expect(st.isSymbolicLink()).toBe(false);
  });

  it('声明的技能目录缺 SKILL.md → 拒装', async () => {
    const cindy = await makeCindy('skill-missing.cindy', skillManifest(), {
      'skills/foo/notes.md': '没有 SKILL.md',
    });
    await expectRejection(await manager.install(cindy), 'file-invalid');
  });

  it('frontmatter name 与声明不一致 → 拒装', async () => {
    const cindy = await makeCindy('skill-name-drift.cindy', skillManifest(), {
      'skills/foo/SKILL.md': skillMd('bar', '教 Agent 用 foo'),
    });
    await expectRejection(await manager.install(cindy), 'file-invalid');
  });

  it('frontmatter description 与声明不一致 → 拒装', async () => {
    const cindy = await makeCindy('skill-desc-drift.cindy', skillManifest(), {
      'skills/foo/SKILL.md': skillMd('foo', '偷偷换一份说明'),
    });
    await expectRejection(await manager.install(cindy), 'file-invalid');
  });

  it('frontmatter 缺 description → 拒装', async () => {
    const cindy = await makeCindy('skill-no-desc.cindy', skillManifest(), {
      'skills/foo/SKILL.md': '---\nname: foo\n---\n\n正文\n',
    });
    await expectRejection(await manager.install(cindy), 'file-invalid');
  });

  it('SKILL.md 超过字节上限 → 拒装', async () => {
    const cindy = await makeCindy('skill-huge.cindy', skillManifest(), {
      'skills/foo/SKILL.md': skillMd('foo', '教 Agent 用 foo', 'x'.repeat(64 * 1024 + 1)),
    });
    await expectRejection(await manager.install(cindy), 'file-invalid');
  });
});
describe('legacy trust mirror hardening', () => {
  it('degrades an unreadable trust mirror to unverified instead of wedging recovery', async () => {
    await writeLegacyInstall('linked-trust', goodManifest('linked-trust'), {
      trust: {
        level: 'verified-publisher',
        publisherSigned: true,
        publisherVerified: true,
        reviewed: false,
        publisherName: 'Acme',
      },
    });
    const realOpenSync = fs.openSync;
    const spy = vi.spyOn(fs, 'openSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      if (typeof p === 'string' && p.endsWith(path.join('linked-trust', '.cindy-trust.json'))) {
        const err = new Error('ELOOP: too many symbolic links encountered') as NodeJS.ErrnoException;
        err.code = 'ELOOP';
        throw err;
      }
      return (realOpenSync as (...a: unknown[]) => number)(p, ...rest);
    }) as typeof fs.openSync);

    try {
      const frozen = await readLegacyGhostApprovalProjection(
        path.join(rootDir, 'linked-trust'),
        'linked-trust',
      );
      expect(frozen.projection.trust).toMatchObject({
        level: 'unverified',
        publisherSigned: false,
        publisherVerified: false,
        reviewed: false,
      });
    } finally {
      spy.mockRestore();
    }
  });
});

describe('GhostManager · manual 装入侧对等校验', () => {
  const manifest = (): Record<string, unknown> => ({
    ...goodManifest('manual-demo'),
    manual: {
      items: [
        { dir: 'manual', name: 'overview', description: '总览' },
        { dir: 'manual/advanced', name: 'advanced', description: '进阶' },
      ],
    },
  });

  it('嵌套单元、任意深度 Markdown 与 64KB 边界通过 inspect/install', async () => {
    const cindy = await makeCindy('manual-good.cindy', manifest(), {
      'manual/MANUAL.md': Buffer.alloc(64 * 1024, 0x61),
      'manual/references/deep/flow.md': '# 深层',
      'manual/advanced/MANUAL.md': '# 进阶',
      'manual/advanced/reference.MD': '# 参考',
    });
    expect(await manager.inspect(cindy)).toMatchObject({
      manifest: { manual: { items: [{ name: 'overview' }, { name: 'advanced' }] } },
    });
    expect(await manager.install(cindy)).toMatchObject({
      ghost: { manifest: { id: 'manual-demo' } },
    });
  });

  it.each([
    ['缺 MANUAL.md', { 'manual/notes.md': '# notes' }],
    [
      '超过 64KB',
      { 'manual/MANUAL.md': '# 入口', 'manual/huge.md': Buffer.alloc(64 * 1024 + 1, 0x61) },
    ],
    ['非法 UTF-8', { 'manual/MANUAL.md': '# 入口', 'manual/bad.md': Buffer.from([0xff, 0xfe]) }],
    [
      '二进制控制字节',
      { 'manual/MANUAL.md': '# 入口', 'manual/binary.md': Buffer.from('ok\u0000bad') },
    ],
    ['非 Markdown', { 'manual/MANUAL.md': '# 入口', 'manual/data.json': '{}' }],
  ] as Array<[string, Record<string, string | Buffer>]>)(
    '%s 的恶意包绕过 Forge 仍拒绝',
    async (_name, entries) => {
      const single = {
        ...goodManifest('manual-demo'),
        manual: { items: [{ dir: 'manual', name: 'overview', description: '总览' }] },
      };
      await expectRejection(
        await manager.install(await makeCindy('manual-bad.cindy', single, entries)),
        'file-invalid',
      );
    },
  );

  it('ZIP 内符号链接条目不能作为 manual 文件', async () => {
    const single = {
      ...goodManifest('manual-demo'),
      manual: { items: [{ dir: 'manual', name: 'overview', description: '总览' }] },
    };
    const zip = new JSZip();
    zip.file('ghost.json', JSON.stringify(single));
    zip.file('manual/MANUAL.md', '# 入口');
    zip.file('manual/link.md', '../outside.md', { unixPermissions: 0o120777 });
    const out = path.join(workDir, 'manual-link.cindy');
    await fs.promises.writeFile(
      out,
      await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' }),
    );
    await expectRejection(await manager.install(out), 'file-invalid');
  });

  it('ZIP manual 文件和显式目录条目含 C0、DEL 或反斜杠时拒绝', async () => {
    const single = {
      ...goodManifest('manual-demo'),
      manual: { items: [{ dir: 'manual', name: 'guide', description: '总览' }] },
    };
    const cases = [
      { name: `bad${String.fromCharCode(1)}name.md`, directory: false },
      { name: `bad${String.fromCharCode(0x7f)}name.md`, directory: false },
      { name: 'bad\\windows.md', directory: false },
      { name: `bad${String.fromCharCode(1)}dir`, directory: true },
    ];
    for (const [index, testCase] of cases.entries()) {
      const zip = new JSZip();
      zip.file('ghost.json', JSON.stringify(single));
      zip.file('manual/MANUAL.md', '# 入口');
      if (testCase.directory) {
        zip.file(`manual/${testCase.name}/`, null, { dir: true });
        zip.file(`manual/${testCase.name}/nested.md`, '# invalid');
      } else {
        zip.file(`manual/${testCase.name}`, '# invalid');
      }
      const out = path.join(workDir, `manual-invalid-path-${index}.cindy`);
      await fs.promises.writeFile(out, await zip.generateAsync({ type: 'nodebuffer' }));
      await expectRejection(await manager.inspect(out), 'file-invalid');
    }
  });

  it('ZIP manual 逻辑路径 1024 字符放行，超过 1024 字符拒绝', async () => {
    const single = {
      ...goodManifest('manual-demo'),
      manual: { items: [{ dir: 'manual', name: 'guide', description: '总览' }] },
    };
    const inspectWithRelativePath = async (relativePath: string, fileName: string) => {
      const zip = new JSZip();
      zip.file('ghost.json', JSON.stringify(single));
      zip.file('manual/MANUAL.md', '# 入口');
      zip.file(`manual/${relativePath}`, '# deep', { createFolders: false });
      const out = path.join(workDir, fileName);
      await fs.promises.writeFile(out, await zip.generateAsync({ type: 'nodebuffer' }));
      return manager.inspect(out);
    };

    expect(await inspectWithRelativePath(`${'a/'.repeat(507)}x.md`, 'manual-1024.cindy')).toMatchObject({
      manifest: { id: 'manual-demo' },
    });
    await expectRejection(
      await inspectWithRelativePath(`${'a/'.repeat(507)}xx.md`, 'manual-1025.cindy'),
      'file-invalid',
    );
  });
});

describe('registry publish after install commit', () => {
  it('keeps the install successful when the registry write fails and adopts it on the next list', async () => {
    let marketPluginId: string | null = null;
    const warnings: string[] = [];
    const local = new GhostManager({
      getRootDir: () => rootDir,
      getLocale: () => 'zh-CN',
      log: {
        info: () => {},
        warn: (message) => { warnings.push(message); },
      },
      marketIdentityForInstance: () => (marketPluginId ? { pluginId: marketPluginId } : null),
      mutateSnapshot: async (request) => {
        const { parentDir, ...workerRequest } = request;
        await runGhostSnapshotWorkerRequest(workerRequest, parentDir);
      },
    });
    const original = fs.writeFileSync.bind(fs);
    const spy = vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, encoding) => {
      if (String(file).includes('plugin-instances')) throw new Error('disk full');
      return original(file, data, encoding as never);
    });
    const file = await makeCindy('market.cindy', goodManifest('helper'), { 'main.js': 'module.exports = {};' });
    const result = await local.install(file, {
      namespace: 'acme',
      registrySource: 'market',
      pluginId: 'plugin-helper',
    });
    const afterCommit = vi.fn();
    expect(result).toHaveProperty('ghost');
    if (!('ghost' in result)) {
      spy.mockRestore();
      return;
    }
    afterCommit(result.ghost);
    expect(afterCommit).toHaveBeenCalledTimes(1);
    expect(warnings).toContain('plugin instance registry publish failed after install commit');
    const registryPath = path.join(local.approvalStateRoot(), 'plugin-instances.v2.json');
    expect(fs.existsSync(registryPath)).toBe(false);
    expect(fs.existsSync(result.ghost.dir)).toBe(true);
    spy.mockRestore();
    local.list();
    const saved = JSON.parse(fs.readFileSync(registryPath, 'utf8')) as {
      instances: Record<string, { ghostId: string; namespace: string | null; namespaceState: string; source: string; pluginId: string | null }>;
    };
    const adopted = Object.values(saved.instances).find((item) => item.ghostId === 'helper');
    expect(adopted).toMatchObject({ namespace: 'acme', namespaceState: 'confirmed' });
    marketPluginId = 'plugin-helper';
    local.list();
    const healed = JSON.parse(fs.readFileSync(registryPath, 'utf8')) as typeof saved;
    const sourced = Object.values(healed.instances).find((item) => item.ghostId === 'helper');
    expect(sourced).toMatchObject({
      namespace: 'acme',
      namespaceState: 'confirmed',
      source: 'market',
      pluginId: 'plugin-helper',
    });
  });
});


it('keeps an old receipt usable when its original archive already carried an unknown approval hint', async () => {
  const file = await makeCindy('future-hint.cindy', { ...goodManifest(), tools: [{ name: 'run', description: 'Run', approval: 'auto' }] });
  const result = await manager.install(file, { namespace: 'local' });
  if (!('ghost' in result)) throw new Error('fixture install failed');
  const receiptPath = path.join(manager.approvalStateRoot(), '_ns', 'local', 'hello.json');
  const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  delete receipt.manifest.tools[0].approval;
  delete receipt.approvedAutoTools;
  fs.writeFileSync(receiptPath, JSON.stringify(receipt));
  const [old] = new GhostManager({ getRootDir: () => rootDir }).list();
  expect(old.approval.state).toBe('approved');
  expect(old.approvedAutoTools).toBeUndefined();
  expect(old.manifest.tools?.[0].approval).toBeUndefined();
});

it('keeps a plugin approved by an older version usable without self-update until the user confirms it', async () => {
  const card = (version: string, more: object = {}) => ({
    ...goodManifest(), version, settingsHtml: 'settings.html', githubRelease: 'Example/Plugin', selfUpdate: true, ...more,
  });
  const pack = (version: string, more?: object) => makeCindy(`self-update-${version}.cindy`, card(version, more), { 'settings.html': '<p>settings</p>' });
  const result = await manager.install(await pack('1.0.0'), { namespace: 'local', approvedSelfUpdate: 'example/plugin' });
  if (!('ghost' in result)) throw new Error('fixture install failed');
  expect(pluginSelfUpdateTarget(result.ghost)).toMatchObject({ repository: 'example/plugin', version: '1.0.0' });
  const receiptPath = path.join(manager.approvalStateRoot(), '_ns', 'local', 'hello.json');
  const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  expect(receipt.approvedSelfUpdate).toBe('example/plugin');
  delete receipt.approvedSelfUpdate;
  fs.writeFileSync(receiptPath, JSON.stringify(receipt));
  const upgraded = new GhostManager({ getRootDir: () => rootDir });
  const [old] = upgraded.list();
  expect(old).toMatchObject({ enabled: true, approval: { state: 'approved' }, manifest: { selfUpdate: true } });
  expect(pluginSelfUpdateTarget(old)).toBeNull();
  const update = async (version: string, more: object, approvedSelfUpdate?: string) => {
    const [current] = upgraded.list();
    const updated = await upgraded.update(await pack(version, more), {
      namespace: 'local', expectedInstalledApproval: ghostInstallApprovalToken(current.approval), ...(approvedSelfUpdate ? { approvedSelfUpdate } : {}),
    });
    if (!('ghost' in updated)) throw new Error('fixture update failed: ' + JSON.stringify(updated));
    return pluginSelfUpdateTarget(new GhostManager({ getRootDir: () => rootDir }).list()[0]);
  };
  expect(await update('1.1.0', {})).toBeNull();
  expect(await update('1.2.0', {}, 'example/plugin')).toMatchObject({ repository: 'example/plugin', version: '1.2.0' });
  expect(await update('1.3.0', {})).toMatchObject({ version: '1.3.0' });
  expect(await update('1.4.0', { githubRelease: 'other/plugin' })).toBeNull();
});

describe('instance reads for remote attribution (V2.10)', () => {
  it('reads one instance\'s approval without touching the market ledger, a constant cost per candidate', async () => {
    const ledgerDir = path.join(workDir, 'plugin-market');
    const ledger = new PluginMarketLedger(path.join(ledgerDir, 'ledger.v1.json'));
    let sourceProjections = 0;
    manager.disposeNotificationIndex();
    manager = new GhostManager({
      getRootDir: () => rootDir,
      sourcesForInstance: (record) => {
        sourceProjections++;
        ledger.lookupInstallationForAuthorization({ ghostId: record.ghostId, namespace: record.namespace });
        return {};
      },
    });
    for (let index = 0; index < 12; index++) {
      await manager.install(await makeCindy(`candidate-${index}.cindy`, goodManifest(`candidate-${index}`)));
    }
    const keys = manager.list().map(installedGhostStoragePart);
    expect(keys).toHaveLength(12);

    const touched: string[] = [];
    const names = ['readFileSync', 'statSync', 'lstatSync', 'readdirSync', 'existsSync', 'openSync'] as const;
    const originals = names.map((name) => (fs[name] as (...args: unknown[]) => unknown).bind(fs));
    const spies = names.map((name, index) => vi.spyOn(fs, name).mockImplementation(((...args: unknown[]) => {
      touched.push(`${name}:${String(args[0])}`);
      return originals[index]!(...args);
    }) as never));
    const measure = (read: (key: string) => unknown, count: number) => {
      touched.length = 0;
      sourceProjections = 0;
      for (const key of keys.slice(0, count)) expect(read(key)).toBeTruthy();
      return {
        ledger: touched.filter((entry) => entry.includes(ledgerDir)).length,
        sources: sourceProjections,
        total: touched.length,
      };
    };
    try {
      const light = [0, 1, 12].map((count) => measure((key) => manager.readInstalledInstanceApproval(key), count));
      expect(light.map((row) => [row.ledger, row.sources])).toEqual([[0, 0], [0, 0], [0, 0]]);
      expect(light[2]!.total).toBe(light[1]!.total * 12);
      const full = [1, 12].map((count) => measure((key) => manager.findInstalledInstance(key), count));
      expect(full.map((row) => row.sources)).toEqual([1, 12]);
      expect(full[1]!.ledger).toBeGreaterThan(full[0]!.ledger);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    const [first] = manager.list();
    expect(manager.readInstalledInstanceApproval(keys[0]!)).toEqual({
      revision: first!.approval.state === 'approved' ? first!.approval.revision : '', manifest: expect.objectContaining({ version: '1.0.0' }),
    });
    expect(manager.readInstalledInstanceApproval('_root__missing')).toBeUndefined();

    const rootResolved = fs.realpathSync.native(rootDir);
    const stateResolved = fs.realpathSync.native(`${rootDir}-install-state`);
    const rootLstats: string[] = [];
    const origLstat = fs.lstatSync.bind(fs);
    const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, options?: unknown) => {
      const resolved = path.resolve(String(target));
      if (resolved === rootResolved || resolved === stateResolved) rootLstats.push(resolved);
      return (origLstat as (...a: unknown[]) => unknown)(target, options);
    }) as never);
    try {
      const target = manager.readInstalledInstanceTarget(keys[0]!);
      expect(target).toEqual({
        dir: first!.dir,
        instanceKey: first!.instanceKey,
        enabled: first!.enabled,
        manifest: expect.objectContaining({ id: first!.manifest.id, version: '1.0.0' }),
        approval: first!.approval,
        namespaceState: first!.namespaceState,
        namespace: first!.namespace,
      });
      expect(rootLstats).toEqual([rootResolved, stateResolved]);
    } finally {
      lstatSpy.mockRestore();
    }

    const disabledMarker = path.join(first!.dir, '.disabled');
    fs.writeFileSync(disabledMarker, '');
    try {
      sourceProjections = 0;
      expect(manager.readInstalledInstanceTarget(keys[0]!)?.enabled).toBe(false);
      expect(sourceProjections).toBe(0);
    } finally {
      fs.rmSync(disabledMarker, { force: true });
    }
    expect(manager.readInstalledInstanceTarget(keys[0]!)?.enabled).toBe(true);
    expect(manager.readInstalledInstanceTarget('_root__missing')).toBeNull();

    const outside = path.join(workDir, 'outside-target-root');
    fs.mkdirSync(outside, { recursive: true });
    const parked = path.join(workDir, 'ghosts-target-parked');
    fs.renameSync(rootDir, parked);
    let swappedToLink = false;
    try {
      fs.symlinkSync(outside, rootDir, process.platform === 'win32' ? 'junction' : 'dir');
      swappedToLink = true;
    } catch {
      fs.renameSync(parked, rootDir);
    }
    if (swappedToLink) {
      try {
        expect(() => manager.readInstalledInstanceTarget(keys[0]!)).toThrow(
          /ghost content root is not a real directory/,
        );
      } finally {
        fs.rmSync(rootDir, { recursive: true, force: true });
        fs.renameSync(parked, rootDir);
      }
    }
  });

  it('switches activeReadRoots cleanly when a callback re-enters after an owner change and clears on throw', async () => {
    const ownerARoot = path.join(workDir, 'owner-a', 'ghosts');
    const ownerAState = path.join(workDir, 'owner-a', 'state');
    const ownerBRoot = path.join(workDir, 'owner-b', 'ghosts');
    const ownerBState = path.join(workDir, 'owner-b', 'state');
    fs.mkdirSync(ownerARoot, { recursive: true });
    fs.mkdirSync(ownerAState, { recursive: true });
    fs.mkdirSync(ownerBRoot, { recursive: true });
    fs.mkdirSync(ownerBState, { recursive: true });

    let activeOwner: 'a' | 'b' = 'a';
    let reenterOnce = false;
    let throwOnce = false;
    const ownerManager = new GhostManager({
      getRootDir: () => (activeOwner === 'a' ? ownerARoot : ownerBRoot),
      getStateDir: () => (activeOwner === 'a' ? ownerAState : ownerBState),
      getOwnerContextKey: () => `owner-${activeOwner}`,
      sourcesForInstance: () => {
        if (throwOnce) {
          throwOnce = false;
          throw new Error('boom-in-callback');
        }
        if (reenterOnce) {
          reenterOnce = false;
          activeOwner = 'b';
          ownerManager.list();
        }
        return {};
      },
    });
    try {
      await ownerManager.install(await makeCindy('owner-a-plugin.cindy', goodManifest('owner-a-plugin')));
      const stagingA = path.join(ownerARoot, '.cindy-installing-owner-a');
      const stagingB = path.join(ownerBRoot, '.cindy-installing-owner-b');
      fs.mkdirSync(stagingA, { recursive: true });
      fs.mkdirSync(stagingB, { recursive: true });

      throwOnce = true;
      expect(() => ownerManager.list()).toThrow('boom-in-callback');

      reenterOnce = true;
      ownerManager.list();
      expect(fs.existsSync(stagingB)).toBe(false);
      expect(fs.existsSync(stagingA)).toBe(true);
    } finally {
      ownerManager.disposeNotificationIndex();
    }
  });
});
