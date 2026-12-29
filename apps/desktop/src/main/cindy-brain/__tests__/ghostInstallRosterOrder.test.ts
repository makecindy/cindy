import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InstalledGhost } from '../../../shared/ghost.js';
import { ghostInstallApprovalToken } from '../../../shared/ghost.js';
import {
  findInstalledGhostForDeliveryTarget,
  installedGhostStoragePart,
} from '../../../shared/pluginIdentity.js';
import { GhostManager, type GhostManagerOptions } from '../GhostManager.js';
import { createDesktopGhostPackageInstaller } from '../ghostPackageInstall.desktop.js';
import { obtainGhostInstallConsent } from '../ghostInstallConsent.js';
import { withGhostInstallLock } from '../ghostInstallLock.js';
import { confirmForgeOidcInstall, forgeOidcInstallConfirmFacts } from '../forgeOidcInstallConfirmBridge.js';
import { runGhostSnapshotWorkerRequest } from '../ghostSnapshotWorkerProcess.js';
import { readGhostActivityTimestampsById } from '../ghostOrderMetadata.js';
import {
  markGhostRecommendationInstalled,
  readGhostRecommendationEntries,
  recordGhostAdded,
  recordGhostUpdated,
} from '../ghostRecommendationStore.js';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';
import { writeTestCindyPackage } from './cindyPackageFixture.js';

const state = vi.hoisted(() => ({ root: '' }));
vi.mock('../../appSessionState.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../appSessionState.js')>();
  return {
    ...actual,
    ownerScopedUserDataPath: (...parts: string[]) => path.join(state.root, 'owner', ...parts),
    activeOwnerScopeKey: () => 'owner',
    isAppSessionBoundaryPending: () => false,
  };
});

let directory = '';
beforeEach(async () => {
  directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-install-roster-order-')));
  state.root = path.join(directory, 'data');
});
afterEach(async () => {
  await fs.rm(directory, { recursive: true, force: true });
});

type Activity = Map<string, { installedAt?: number; updatedAt?: number }>;

async function setup() {
  const notifications: Activity[] = [];
  const options: GhostManagerOptions = {
    getRootDir: () => path.join(directory, 'plugins'),
    mutateSnapshot: async ({ parentDir, ...request }) => runGhostSnapshotWorkerRequest(request, parentDir),
    onChanged: () => {
      notifications.push(readGhostActivityTimestampsById(manager.list()));
    },
  };
  const manager = new GhostManager(options);
  const install = createDesktopGhostPackageInstaller({
    reject: rejection => { throw new Error(rejection.reason); },
    rememberAddition: instanceKey => recordGhostAdded(instanceKey),
    rememberUpdate: instanceKey => recordGhostUpdated(instanceKey),
    startIfResident: () => {},
    bindUsage: async () => {},
    warn: () => {},
  });
  const broadcastGhostsChanged = () => {
    notifications.push(readGhostActivityTimestampsById(manager.list()));
  };
  return { manager, notifications, install, broadcastGhostsChanged };
}

describe('desktop plugin install roster timestamps', () => {
  it.each([
    { failure: null, expectedCode: null },
    { failure: 'EACCES', expectedCode: 'EACCES' },
    { failure: 'private-value', expectedCode: 'UNKNOWN' },
  ])('records the share install time even if refresh fails ($failure)', async ({ failure, expectedCode }) => {
    const { manager, notifications, install, broadcastGhostsChanged } = await setup();
    const file = await writeTestCindyPackage(path.join(directory, 'shared.cindy'), {
      schemaVersion: 3,
      minCindyVersion: '0.0.0',
      id: 'shared-example',
      name: 'Shared Example',
      version: '1.0.0',
      entry: 'main.js',
    });
    const sha256 = createHash('sha256').update(await fs.readFile(file)).digest('hex');
    const warn = vi.fn();
    const factory = createGhostProductionCallbacks<{
      installLocalPluginSharePackage: (file: string, options: Record<string, unknown>) => Promise<InstalledGhost>;
    }>({ functions: ['warnGhostInstallRefreshFailure', 'installLocalPluginSharePackage'] });
    const installShare = factory({
      getGhostManager: () => manager,
      captureGhostMutationOwner: () => ({ mode: 'local', dataOwnerId: 'owner', generation: 1 }),
      isSameGhostMutationOwner: () => true,
      beginGhostMutation: () => () => {},
      findInstalledGhostForDeliveryTarget,
      obtainGhostInstallConsent,
      installAndDock: install,
      withGhostInstallLock,
      rejectReservedGhostId() {},
      rejectBrokerWithoutDeclaredRedirectPort() {},
      rejectUnauthorizedTokenBroker() {},
      throwInstallError: (value: { reason: string }) => { throw new Error(value.reason); },
      throwIpcError: (code: string) => { throw new Error(code); },
      broadcastGhostsChanged: failure ? () => {
        throw Object.assign(new Error(file), { code: failure });
      } : broadcastGhostsChanged,
      installedGhostStoragePart,
      log: { warn },
    }).installLocalPluginSharePackage;
    const ghost = await installShare(file, {
      ghostId: 'shared-example',
      version: '1.0.0',
      sha256,
      prompt: async () => true,
      assertCurrent() {},
    });
    const key = installedGhostStoragePart(ghost);
    if (failure) {
      expect(warn.mock.calls).toEqual([[
        'failed to refresh plugin list after share installation', { errorCode: expectedCode },
      ]]);
      expect(readGhostActivityTimestampsById(manager.list()).get(key)?.installedAt).toEqual(expect.any(Number));
      return;
    }
    expect(warn).not.toHaveBeenCalled();
    expect(notifications).toHaveLength(2);
    expect(notifications[0]?.get(key)?.installedAt).toBeUndefined();
    expect(notifications[1]?.get(key)?.installedAt).toEqual(expect.any(Number));
    const entry = readGhostRecommendationEntries().find(item => item.id === key);
    expect(entry?.addedAt).toEqual(expect.any(Number));
    expect(entry?.installedAt).toBeUndefined();
  });

  it('refreshes the installed list with the install time after a remote file install', async () => {
    const { manager, notifications, install, broadcastGhostsChanged } = await setup();
    const warn = vi.fn();
    const sourceFile = await writeTestCindyPackage(path.join(directory, 'remote.cindy'), {
      schemaVersion: 3,
      minCindyVersion: '0.0.0',
      id: 'remote-example',
      name: 'Remote Example',
      version: '1.0.0',
      entry: 'main.js',
    });
    const factory = createGhostProductionCallbacks<{
      installRemoteGhostFile: (
        peer: string,
        attachment: string,
        target: string | undefined,
        expectedApproval: string | undefined,
        prompt: () => Promise<boolean>,
        assertCurrent: () => void,
      ) => Promise<void>;
    }>({ functions: ['warnGhostInstallRefreshFailure', 'installRemoteGhostFile'] });
    const installRemote = factory({
      parsePeerAttachmentRef: () => ({ size: 1 }),
      PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES: 1024,
      captureGhostMutationOwner: () => ({ mode: 'local', dataOwnerId: 'owner', generation: 1 }),
      isSameGhostMutationOwner: () => true,
      fs: { promises: { mkdtemp: async () => path.join(directory, 'remote-stage'), rm: async () => {} } },
      path,
      app: { getPath: () => directory },
      takePeerAttachment: async (_peer: string, _ref: unknown, dest: string) => {
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.copyFile(sourceFile, dest);
      },
      getGhostManager: () => manager,
      throwInstallError: (value: { reason: string }) => { throw new Error(value.reason); },
      throwIpcError: (code: string) => { throw new Error(code); },
      rejectReservedGhostId() {},
      rejectBrokerWithoutDeclaredRedirectPort() {},
      rejectUnauthorizedTokenBroker() {},
      findInstalledGhostForDeliveryTarget,
      obtainGhostInstallConsent,
      beginGhostMutation: () => () => {},
      withGhostInstallLock,
      updateLocalGhostPackageLocked: async () => { throw new Error('unused'); },
      installAndDock: install,
      broadcastGhostsChanged,
      log: { warn },
    }).installRemoteGhostFile;
    await installRemote('peer', 'attachment', undefined, undefined, async () => true, () => {});
    const installed = manager.list()[0];
    expect(installed).toBeDefined();
    const key = installedGhostStoragePart(installed!);
    expect(warn).not.toHaveBeenCalled();
    expect(notifications).toHaveLength(2);
    expect(notifications[0]?.get(key)?.installedAt).toBeUndefined();
    expect(notifications[1]?.get(key)?.installedAt).toEqual(expect.any(Number));
    const entry = readGhostRecommendationEntries().find(item => item.id === key);
    expect(entry?.addedAt).toEqual(expect.any(Number));
    expect(entry?.installedAt).toBeUndefined();
  });

  it('refreshes the installed list with the install time after a Forge install', async () => {
    const { manager, notifications, install, broadcastGhostsChanged } = await setup();
    const warn = vi.fn();
    const file = await writeTestCindyPackage(path.join(directory, 'helper.cindy'), {
      schemaVersion: 3,
      minCindyVersion: '0.0.0',
      id: 'helper',
      name: 'Helper',
      version: '1.0.0',
      entry: 'main.js',
    });
    const inspected = await manager.inspect(file, 'stored-release');
    expect('rejection' in inspected).toBe(false);
    if ('rejection' in inspected) return;
    const factory = createGhostProductionCallbacks<{
      installOrUpdateLocalGhostPackageFromForge: (
        file: string,
        options: Record<string, unknown>,
      ) => Promise<{ action: string; ghost: InstalledGhost }>;
    }>({ functions: ['warnGhostInstallRefreshFailure', 'installOrUpdateLocalGhostPackageFromForge'] });
    const installForge = factory({
      getGhostManager: () => manager,
      rejectReservedGhostId() {},
      rejectBrokerWithoutDeclaredRedirectPort() {},
      rejectUnauthorizedTokenBroker() {},
      getAuthState: () => ({ isAuthenticated: true, user: { membershipKind: 'personal', orgSlug: null } }),
      forgeInstallOriginForMembership: () => 'agent-forge',
      isValidPluginNamespace: () => true,
      isValidNewGhostId: () => true,
      readLocalGhostUpdateSource: () => ({ sourceChanged: false, authorizationOverrides: {} }),
      ghostInstallApprovalToken,
      obtainGhostInstallConsent,
      findInstalledGhostForDeliveryTarget,
      forgeOidcInstallConfirmFacts: () => null,
      confirmForgeOidcInstall,
      beginGhostMutation: () => () => {},
      withGhostInstallLock,
      installAndDock: install,
      updateLocalGhostPackageLocked: async () => { throw new Error('unused'); },
      markGhostRecommendationInstalled,
      broadcastGhostsChanged,
      isSameGhostMutationOwner: () => true,
      syncForgeDebugIdentityConfirmation() {},
      throwIpcError: (code: string) => { throw new Error(code); },
      log: { info() {}, warn },
    }).installOrUpdateLocalGhostPackageFromForge;
    const result = await installForge(file, {
      ghostId: 'helper',
      packageSha256: inspected.packageSha256,
      mutationOwner: { mode: 'local', dataOwnerId: 'owner', generation: 1 },
      consentPrompt: async () => true,
    });
    expect(result.action).toBe('installed');
    const key = installedGhostStoragePart(result.ghost);
    expect(warn).not.toHaveBeenCalled();
    expect(notifications).toHaveLength(2);
    expect(notifications[0]?.get(key)?.installedAt).toBeUndefined();
    expect(notifications[1]?.get(key)?.installedAt).toEqual(expect.any(Number));
    const entry = readGhostRecommendationEntries().find(item => item.id === key);
    expect(entry?.installedAt).toEqual(expect.any(Number));
  });

  it('skips recommendation history write and roster refresh when Forge task is no longer current', async () => {
    const { manager, notifications, install } = await setup();
    const file = await writeTestCindyPackage(path.join(directory, 'stale-helper.cindy'), {
      schemaVersion: 3,
      minCindyVersion: '0.0.0',
      id: 'stale-helper',
      name: 'Stale Helper',
      version: '1.0.0',
      entry: 'main.js',
    });
    const inspected = await manager.inspect(file, 'stored-release');
    expect('rejection' in inspected).toBe(false);
    if ('rejection' in inspected) return;
    let current = true;
    const mark = vi.fn();
    const refresh = vi.fn();
    const factory = createGhostProductionCallbacks<{
      installOrUpdateLocalGhostPackageFromForge: (
        file: string,
        options: Record<string, unknown>,
      ) => Promise<{ action: string; ghost: InstalledGhost }>;
    }>({ functions: ['warnGhostInstallRefreshFailure', 'installOrUpdateLocalGhostPackageFromForge'] });
    const installForge = factory({
      getGhostManager: () => manager,
      rejectReservedGhostId() {},
      rejectBrokerWithoutDeclaredRedirectPort() {},
      rejectUnauthorizedTokenBroker() {},
      getAuthState: () => ({ isAuthenticated: true, user: { membershipKind: 'personal', orgSlug: null } }),
      forgeInstallOriginForMembership: () => 'agent-forge',
      isValidPluginNamespace: () => true,
      isValidNewGhostId: () => true,
      readLocalGhostUpdateSource: () => ({ sourceChanged: false, authorizationOverrides: {} }),
      ghostInstallApprovalToken,
      obtainGhostInstallConsent,
      findInstalledGhostForDeliveryTarget,
      forgeOidcInstallConfirmFacts: () => null,
      confirmForgeOidcInstall,
      beginGhostMutation: () => () => {},
      withGhostInstallLock,
      installAndDock: async (...args: Parameters<typeof install>) => {
        const ghost = await install(...args);
        current = false;
        return ghost;
      },
      updateLocalGhostPackageLocked: async () => { throw new Error('unused'); },
      markGhostRecommendationInstalled: mark,
      broadcastGhostsChanged: refresh,
      isSameGhostMutationOwner: () => true,
      syncForgeDebugIdentityConfirmation() {},
      throwIpcError: (code: string) => { throw new Error(code); },
      log: { info() {}, warn: vi.fn() },
    }).installOrUpdateLocalGhostPackageFromForge;
    const result = await installForge(file, {
      ghostId: 'stale-helper',
      packageSha256: inspected.packageSha256,
      mutationOwner: { mode: 'local', dataOwnerId: 'owner', generation: 1 },
      isCurrent: () => current,
      consentPrompt: async () => true,
    });
    expect(result.action).toBe('installed');
    expect(notifications).toHaveLength(1);
    expect(mark).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });
});
