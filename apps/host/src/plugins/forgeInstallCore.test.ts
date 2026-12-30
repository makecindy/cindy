import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE } from '@cindy/maker-shared/interaction';
import { getActiveAppSession } from '../../../desktop/src/main/appSessionState.js';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import {
  verifyGhostPackageApproval,
  type GhostInstallConsentPrompt,
} from '../../../desktop/src/main/cindy-brain/ghostInstallConsent.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { User } from '../../../desktop/src/shared/authUser.js';
import { ghostInstallApprovalToken } from '../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostGhostManager } from '../plugins-installed.js';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostForgeInstallService } from './forgeInstallCore.js';
import { createHostPluginIdentity } from './identity.js';

function testUser(kind: 'personal' | 'org' = 'org'): User {
  return {
    id: `forge-unit-${kind}`,
    name: `forge-unit-${kind}`,
    avatar: null,
    email: null,
    defaultModel: 'fixture',
    defaultEffort: 'medium',
    membershipKind: kind,
    membershipRole: kind === 'org' ? 'member' : 'owner',
    orgId: kind === 'org' ? 'org-unit' : null,
    orgName: kind === 'org' ? 'Unit Org' : null,
    orgSlug: kind === 'org' ? 'unit-org' : null,
    orgLogoUrl: null,
    passportId: `passport-${kind}`,
  };
}

async function createPackage(root: string, id: string, version: string, extra?: Record<string, unknown>) {
  const filePath = await writeTestCindyPackage(path.join(root, `${id}-${version}.cindy`), {
    schemaVersion: 3,
    minCindyVersion: '0.1.61',
    id,
    name: `Pkg ${id}`,
    kind: 'chip',
    version,
    entry: 'main.js',
    tools: [{ name: 'ping', description: 'Ping', parameters: { type: 'object' } }],
    ...extra,
  }, { 'main.js': `export default ${JSON.stringify(version)};` });
  const packageSha256 = createHash('sha256').update(await readFile(filePath)).digest('hex');
  return { filePath, packageSha256 };
}

async function createHarness(context: TestContext, kind: 'personal' | 'org' = 'org') {
  const t = lifoCleanup(context);
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'forge-install-core-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const seedRoot = path.join(root, 'seed-root');
  await mkdir(profile, { recursive: true });
  await mkdir(seedRoot, { recursive: true });

  const user = testUser(kind);
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: user.id });
  configureGhostSnapshotProcess(createSnapshotProcess);

  const manager = createHostGhostManager({
    userDataDir: profile,
    ownerId: user.id,
    trustedSeedRoots: [seedRoot],
  });
  t.after(() => manager.disposeNotificationIndex());

  const ownerRoot = path.join(profile, 'owners', user.id);
  await mkdir(ownerRoot, { recursive: true });
  const rootPath = (...parts: string[]) => path.join(ownerRoot, ...parts);
  const identity = createHostPluginIdentity({
    manager,
    root: rootPath,
    findGhost: id => manager.list().find(g => installedGhostStoragePart(g) === id || g.manifest.id === id) ?? null,
    getUser: () => user,
    assertCurrent() {},
  });

  let writable = true;
  let oidcCalls = 0;
  let oidcHandler: ((facts: { ghostId: string; hosts: string[]; purpose?: 'debug' }) => Promise<boolean>) | undefined;
  const committedNew: string[] = [];

  const service = createHostForgeInstallService({
    manager,
    identity,
    trustedSeedRoots: [seedRoot],
    root: rootPath,
    translate: key => key,
    assertWritable() {
      if (!writable) throw new Error('[PRECONDITION_FAILED] Profile held');
    },
    acquireMutationLease() {
      return () => {};
    },
    requestForgeOidcConfirm: async facts => {
      oidcCalls += 1;
      if (!oidcHandler) return true;
      return oidcHandler(facts);
    },
    readLocalUpdateSource: () => ({
      sourceChanged: false,
      legacyFirstPartyEligible: false,
      market: null,
    }),
    runInstallLocked: (_ghostId, run) => run(),
    updateLocalPackageLocked: async (file, existing, inspected, consent, check, options) => {
      check();
      const approval = verifyGhostPackageApproval(consent, existing, inspected.manifest, inspected.packageSha256);
      const result = await manager.update(file, {
        ...approval,
        expectedInstalledApproval: ghostInstallApprovalToken(existing.approval),
        expectedInstalledInstanceId: installedGhostStoragePart(existing),
        expectedPackageSha256: inspected.packageSha256,
        namespace: existing.namespace ?? null,
        installOrigin: options.forge.installOrigin,
        assertMutationCurrent: options.assertMutationCurrent,
      });
      if ('rejection' in result) throw new Error(JSON.stringify(result.rejection));
      options.forge.beforeStart(result.ghost);
      return result.ghost;
    },
    onNewInstallCommitted: async ghost => {
      committedNew.push(installedGhostStoragePart(ghost));
    },
  });

  return {
    root,
    seedRoot,
    manager,
    service,
    committedNew,
    getOidcCalls: () => oidcCalls,
    setWritable(next: boolean) { writable = next; },
    setOidcHandler(fn: typeof oidcHandler) { oidcHandler = fn; },
  };
}

test('forgeInstallCore exposes forbidden roots, validates package identity, and rejects target drift after consent', async context => {
  const h = await createHarness(context, 'org');
  const forbidden = h.service.ghostForgeForbiddenRootDirs();
  assert.ok(forbidden.includes(h.seedRoot));
  for (const managed of h.manager.managedRootDirs()) {
    assert.ok(forbidden.includes(managed));
  }

  const pkg = await createPackage(h.root, 'drift-demo', '1.0.0');
  await assert.rejects(
    h.service.installOrUpdateLocalGhostPackageFromForge(pkg.filePath, {
      ghostId: 'wrong-id',
      packageSha256: pkg.packageSha256,
      mutationOwner: getActiveAppSession(),
      consentPrompt: async () => true,
    }),
    /GHOST_FILE_INVALID/,
  );

  await assert.rejects(
    h.service.installOrUpdateLocalGhostPackageFromForge(pkg.filePath, {
      ghostId: 'drift-demo',
      packageSha256: '0'.repeat(64),
      mutationOwner: getActiveAppSession(),
      consentPrompt: async () => true,
    }),
    /GHOST_FILE_INVALID/,
  );

  const installV1 = await h.service.installOrUpdateLocalGhostPackageFromForge(pkg.filePath, {
    ghostId: 'drift-demo',
    packageSha256: pkg.packageSha256,
    mutationOwner: getActiveAppSession(),
    consentPrompt: async () => true,
  });
  assert.equal(installV1.action, 'installed');
  assert.equal(h.committedNew.length, 1);

  const vDrift = await createPackage(h.root, 'drift-demo', '1.0.1');
  const v2 = await createPackage(h.root, 'drift-demo', '1.1.0', {
    network: { hosts: ['drift-v2.x.test'] },
  });
  await assert.rejects(
    h.service.installOrUpdateLocalGhostPackageFromForge(v2.filePath, {
      ghostId: 'drift-demo',
      packageSha256: v2.packageSha256,
      mutationOwner: getActiveAppSession(),
      consentPrompt: async () => {
        const res = await h.manager.update(vDrift.filePath, {
          expectedInstalledApproval: ghostInstallApprovalToken(installV1.ghost.approval),
          expectedInstalledInstanceId: installedGhostStoragePart(installV1.ghost),
          expectedPackageSha256: vDrift.packageSha256,
          namespace: installV1.ghost.namespace ?? null,
          installOrigin: 'agent-forge',
        });
        assert.ok('ghost' in res);
        return true;
      },
    }),
    /目标插件在确认后已变化/,
  );
});

test('forgeInstallCore revokes auto-consent when source directory changes and supports task consent prompt', async context => {
  const h = await createHarness(context, 'personal');
  const srcA = path.join(h.root, 'src-a');
  const srcB = path.join(h.root, 'src-b');
  await mkdir(srcA, { recursive: true });
  await mkdir(srcB, { recursive: true });

  const v1 = await createPackage(h.root, 'auto-demo', '1.0.0');
  let prompts = 0;
  const grantPrompt: GhostInstallConsentPrompt = Object.assign(
    async () => {
      prompts += 1;
      return true;
    },
    {
      requestOutcome: async () => {
        prompts += 1;
        return { approved: true as const, alwaysAllowForge: true as const };
      },
    },
  );
  const r1 = await h.service.installOrUpdateLocalGhostPackageFromForge(v1.filePath, {
    ghostId: 'auto-demo',
    packageSha256: v1.packageSha256,
    canonicalSourceDir: srcA,
    mutationOwner: getActiveAppSession(),
    consentPrompt: grantPrompt,
  });
  assert.equal(r1.action, 'installed');
  assert.equal(prompts, 1);

  const v2 = await createPackage(h.root, 'auto-demo', '1.1.0', {
    network: { hosts: ['auto-v2.x.test'] },
  });
  const r2 = await h.service.installOrUpdateLocalGhostPackageFromForge(v2.filePath, {
    ghostId: 'auto-demo',
    packageSha256: v2.packageSha256,
    canonicalSourceDir: srcA,
    mutationOwner: getActiveAppSession(),
    consentPrompt: async () => {
      prompts += 1;
      return true;
    },
  });
  assert.equal(r2.action, 'updated');
  assert.equal(prompts, 1);

  const v3 = await createPackage(h.root, 'auto-demo', '1.2.0', {
    network: { hosts: ['auto-v2.x.test', 'auto-v3.x.test'] },
  });
  const r3 = await h.service.installOrUpdateLocalGhostPackageFromForge(v3.filePath, {
    ghostId: 'auto-demo',
    packageSha256: v3.packageSha256,
    canonicalSourceDir: srcB,
    mutationOwner: getActiveAppSession(),
    consentPrompt: async () => {
      prompts += 1;
      return true;
    },
  });
  assert.equal(r3.action, 'updated');
  assert.equal(prompts, 2);

  const v4 = await createPackage(h.root, 'auto-demo', '1.3.0', {
    network: { hosts: ['auto-v2.x.test', 'auto-v3.x.test', 'auto-v4.x.test'] },
  });
  await h.service.installOrUpdateLocalGhostPackageFromForge(v4.filePath, {
    ghostId: 'auto-demo',
    packageSha256: v4.packageSha256,
    canonicalSourceDir: srcA,
    mutationOwner: getActiveAppSession(),
    consentPrompt: async () => {
      prompts += 1;
      return true;
    },
  });
  assert.equal(prompts, 3);

  const deniedPrompt = h.service.createTaskInstallConsentPrompt(null, undefined);
  await assert.rejects(
    deniedPrompt({
      initiator: 'agent',
      origin: 'forge',
      trust: 'unverified',
      pluginScope: 'public',
      facts: {
        kind: 'install',
        ghostId: 'auto-demo',
        name: 'Auto Demo',
        version: '1.0.0',
        permissions: [],
      },
    }),
    /requires the calling task/,
  );

  const allowedPrompt = h.service.createTaskInstallConsentPrompt(
    { sessionId: 'sess-1', sessionInstanceId: 'inst-1' },
    async () => ({
      kind: 'permission',
      behavior: 'allow',
      permissionUpdates: [PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE],
    }),
  );
  const allowedOutcome = await allowedPrompt.requestOutcome!({
    initiator: 'agent',
    origin: 'forge',
    trust: 'unverified',
    pluginScope: 'public',
    allowAlwaysForForge: true,
    facts: {
      kind: 'install',
      ghostId: 'auto-demo',
      name: 'Auto Demo',
      version: '1.0.0',
      permissions: [],
    },
  });
  assert.deepEqual(allowedOutcome, { approved: true, alwaysAllowForge: true });
});
