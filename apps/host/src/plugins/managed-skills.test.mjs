/*
 * 测试价值（放行表第 2b 行，3c 第一段的 Host 接线）
 * - 可观察结果：Host 的正式插件运行时（createHostPluginRuntime）列出的托管 Skill：
 *   用夹具先按桌面的发布流程（prepareBuiltInSkills）发布仓库里的内置 Skill 后，它们以
 *   cindy:<名字> 出现并标为官方；没发布过时没有内置 Skill、不报错，插件 Skill 照常列出；
 *   插件 Skill 以 cindy-plugin-<实例>:<名字> 出现，只有市场公开、包指纹对得上的 cindy- 插件标为官方。
 *   身份读取改用桌面的 findGhostForInstanceId 之后：账号服务可用时，四类插件的首方事实、
 *   isVerifiedPublicMarket、brokerAuthorized 与改之前（运行时自己的 getGhost）完全相同；
 *   账号服务不可用时，需要账号的插件不进托管 Skill 清单，它的连接受众读不到安装清单。
 * - 规则依据：桌面 managed-skills.ts（经 managedSkillsCore.ts）与 cindy-brain/index.ts 的
 *   findGhostForInstanceId、listAvailableGhostsAsync（经 ghostAvailability.ts）；内置 Skill 只读
 *   桌面最后一次发布的快照（放行表第 25 行）。
 * - 最小失败输入：运行时不接托管 Skill；未发布时抛错；身份读取绕过账号可用性；
 *   账号服务不可用时仍列出需要账号的插件 Skill。
 * - tier：integration（真实安装、快照子进程、真实市场台账文件与临时 profile，不起插件进程、不调模型）。
 */
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostService } from '../service.mjs';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { createHostGhostManager } from '../plugins-installed.ts';
import { createHostPluginRuntime } from './runtime.ts';
import { createHostRemotePluginManagement } from './remote-management.ts';
import { runLegacyPluginMigrationPreflight } from './legacy-approvals.ts';
import { createHostPluginIdentity } from './identity.ts';
import { GhostInstallReceiptStore } from '../../../desktop/src/main/cindy-brain/ghostInstallReceipt.ts';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.ts';
import { prepareBuiltInSkills } from '../../../desktop/src/main/maker-host/built-in-skills.ts';
import { getDesktopMcpToolApprovalPolicy, setGhostToolApprovalResolver } from '../../../desktop/src/main/maker-host/mcp-tool-approval-policy.ts';
import { writeRuntimePluginSettings } from '../../../desktop/src/main/maker-host/runtime-plugin-settings.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { commitVolatileAppSession, LOCAL_DATA_OWNER_ID } from '../../../desktop/src/main/appSessionState.ts';
import { getAppCapabilities } from '../../../desktop/src/main/appCapabilities.ts';
import { dataOwnerStorageKey, ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.ts';
import { PluginMarketLedger } from '../../../desktop/src/main/plugin-market/ledger.ts';
import { ghostInstallApprovalToken } from '../../../desktop/src/shared/ghost.ts';
import { ghostSecretStorageKey } from '../../../desktop/src/shared/providerSecrets.ts';
import { findInstalledGhostByInstanceId, installedGhostPhysicalRelId, installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';

// node:test has no default timeout. These tests start subprocesses or use real temporary
// files; an explicit bound turns a stuck child or lock into a failure, not a stalled gate.
const TEST_TIMEOUT_MS = 120_000;

const require = createRequire(new URL('../../../desktop/package.json', import.meta.url));
const JSZip = require('jszip');
const SYSTEM_SKILLS = fileURLToPath(new URL('../../../desktop/resources/system-skills', import.meta.url));

/** The four plugin classes the comparison covers (Host cannot mark a builtin, see the report). */
const PLUGINS = {
  thirdParty: { id: 'skill-fixture', namespace: null },
  marketOfficial: { id: 'cindy-market-fixture', namespace: null, market: true },
  accountOfficial: { id: 'cindy-account-fixture', namespace: null, market: true, account: true },
  organization: { id: 'skill-fixture', namespace: 'acme', organizationMarket: true },
};

/** A member of the organization that owns the acme namespace. */
const ORG_USER = { id: 'user_1', email: 'member@example.com', membershipKind: 'org', orgId: 'org_1', orgSlug: 'acme' };

async function profileFor(t, mode, ownerId) {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-plugin-skills-'));
  t.after(() => fs.rm(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId });
  if (mode === 'local') commitVolatileAppSession('local', null, true);
  // Host main injects the machine app-data root at startup (main.ts configureAppDataDir).
  configureAppDataDir(path.join(profile, 'app-data'));
  configureGhostSnapshotProcess(createSnapshotProcess);
  const owner = mode === 'local' ? LOCAL_DATA_OWNER_ID : ownerId;
  const manager = createHostGhostManager({ userDataDir: profile, ownerId: owner });
  t.after(() => manager.disposeNotificationIndex());
  return { profile, owner, manager };
}

async function install(manager, profile, { id, namespace, account, manifest = {} }) {
  const zip = new JSZip();
  zip.file('ghost.json', JSON.stringify({ schemaVersion: 3, minCindyVersion: '0.1.61', id,
    name: `Fixture ${id}`, kind: 'chip', version: '1.0.0', entry: 'main.js',
    tools: [{ name: 'noop', description: 'fixture tool', parameters: { type: 'object' } }],
    ...(account ? { network: { hosts: ['api.example.com'], secrets: [{ key: 'email', label: 'Email', source: 'login-email', inject: { header: 'X-User', format: '{value}' } }] } } : {}),
    skill: { items: [{ dir: 'skills/demo', name: 'demo', description: `Skill of ${id}` }] }, ...manifest }));
  zip.file('main.js', '// fixture');
  zip.file('skills/demo/SKILL.md', `---\nname: demo\ndescription: Skill of ${id}\n---\n\nApproved body\n`);
  const archive = path.join(profile, `${id}-${namespace ?? 'root'}.cindy`);
  await fs.writeFile(archive, await zip.generateAsync({ type: 'nodebuffer' }));
  const result = await manager.install(archive, { namespace, uiCapabilityApproved: true });
  assert.ok(result.ghost, JSON.stringify(result));
  return installedGhostStoragePart(result.ghost);
}

async function installAll(manager, profile, owner, plugins = PLUGINS) {
  const parts = {};
  const ledger = new PluginMarketLedger(ownerScopedPath(profile, owner, 'plugin-market', 'ledger.v1.json'));
  for (const [name, plugin] of Object.entries(plugins)) {
    parts[name] = await install(manager, profile, plugin);
    if (!plugin.market && !plugin.organizationMarket) continue;
    // What a market install records: the approved package's own sha256.
    const sha256 = manager.approvedInstallEvidence(parts[name])?.packageSha256;
    assert.match(sha256 ?? '', /^[0-9a-f]{64}$/);
    ledger.upsertInstallation({ pluginId: `c${String(Object.keys(parts).length).repeat(24)}`, ghostId: plugin.id,
      releaseId: 'release-1', version: '1.0.0', sha256,
      ...(plugin.organizationMarket ? { scope: 'organization', organizationId: ORG_USER.orgId, namespace: plugin.namespace }
        : { scope: 'public', organizationId: null, namespace: null }),
      source: 'market', installed: true, updatedAt: '2026-11-13T00:00:00.000Z' });
  }
  return parts;
}

async function hostRuntime(t, { profile, owner, manager, credentials }, user = null, log, chromium) {
  const secrets = new Map();
  const runtime = await createHostPluginRuntime({ profileDir: profile, ownerId: owner, manager,
    credentials: credentials ?? { read: key => secrets.get(key) ?? null, write: (key, value) => { secrets.set(key, value); }, remove: key => { secrets.delete(key); } },
    getLoginEmail: () => user?.email ?? null, getUser: () => user,
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    log,
    chromium,
    appContext: () => ({ ok: false, error: 'unavailable' }), getSession: () => undefined,
    requestFileConfirmation: async () => false, publish() {},
    // No plugin process is started here; the worker assets are never read.
    assets: { nodeWorker: path.join(profile, 'unused-node-worker.cjs'), libraryWorker: path.join(profile, 'unused-library-worker.mjs'),
      bridgeSource: '', executablePath: null, close: async () => {} } });
  t.after(() => runtime.close());
  return runtime;
}

// Host integration: a failed browser probe must not remove an approved
// installation from the real management snapshot or change its receipt.
test('unavailable Chromium hides file installation and preserves the installed approval', async t => {
  t = lifoCleanup(t);
  const env = await profileFor(t, 'cloud', 'chromium-unavailable-fixture');
  const part = await install(env.manager, env.profile, { id: 'chromium-fixture', namespace: 'local' });
  const before = env.manager.findInstalledInstance(part);
  assert.ok(before?.enabled);
  const diagnostic = {
    available: false, code: 'CHROMIUM_APPARMOR_USERNS_RESTRICTED',
    message: 'Chromium sandbox is unavailable: AppArmor restricts unprivileged user namespaces. Restart the Host after fixing it.',
  };
  const runtime = await hostRuntime(t, env, null, undefined, diagnostic);
  await runtime.reconcile();
  const { provider } = createHostRemotePluginManagement({
    runtime, capture: () => () => true, captureLink: () => () => true, captureReceipt: () => () => true,
  });
  const snapshot = await provider.invoke({ controllerDeviceId: 'fixture-controller' }, {
    collectionId: 'plugins', actionId: 'management:snapshot', input: {},
    client: { protocolVersion: 1, primitives: [] },
  });
  assert.equal(snapshot.result.installFile, false);
  assert.equal(snapshot.result.ghosts.length, 1);
  assert.deepEqual(snapshot.result.ghosts[0].approval, before.approval);
  assert.equal(snapshot.result.ghosts[0].enabled, true);
  await assert.rejects(runtime.openPage(part, 'index.html'), /Chromium sandbox is unavailable: AppArmor/);
  assert.deepEqual(env.manager.findInstalledInstance(part).approval, before.approval);
  assert.equal(env.manager.findInstalledInstance(part).enabled, true);
});

// §3.2 integration: exercise the manager and the startup runtime's actual
// uninstall callback. A vault failure must leave the isolated transaction
// replayable. The retry should remove only the original instance's private data.
test('startup retries an interrupted explicit uninstall without deleting library or other plugin data', async t => {
  t = lifoCleanup(t);
  const env = await profileFor(t, 'cloud', 'plugin-uninstall-fixture');
  const { profile, owner } = env;
  const root = (...parts) => ownerScopedPath(profile, owner, ...parts);
  const part = await install(env.manager, profile, { id: 'uninstall-fixture', namespace: 'test' });
  const ghost = env.manager.findInstalledInstance(part);
  assert.ok(ghost?.enabled);
  const relativeId = installedGhostPhysicalRelId(ghost);
  const state = root('ghost-install-state');
  const receipts = new GhostInstallReceiptStore(() => state);
  const kvFile = root('ghost-kv', `${part}.json`);
  const otherKvFile = root('ghost-kv', '_ns__test__other.json');
  const libraryFile = root('libraries', part, 'keep.txt');
  const secretKey = `owner_${dataOwnerStorageKey(owner)}_${ghostSecretStorageKey(part, 'fixture')}`;
  const secretFile = path.join(profile, 'safe-storage', `${secretKey}.enc`);
  for (const file of [kvFile, libraryFile, secretFile]) await fs.mkdir(path.dirname(file), { recursive: true });
  for (const file of [kvFile, otherKvFile]) await fs.writeFile(file, '{"fixture":true}');
  await fs.writeFile(libraryFile, 'retained');
  await fs.writeFile(secretFile, 'synthetic vault record');
  // Interrupt the real uninstall after it commits its journal. At this point
  // the first manager has no runtime cleanup port available.
  const interrupted = await env.manager.uninstall(relativeId, { cleanupPrivateState: true });
  assert.equal(interrupted.rejection?.reason, 'Plugin account cleanup is unavailable');
  env.manager.disposeNotificationIndex();
  let runtime;
  const manager = createHostGhostManager({ userDataDir: profile, ownerId: owner,
    onUninstallSourceState: async (id, context) => {
      if (!runtime) throw new Error('Plugin runtime is unavailable');
      return runtime.cleanupUninstalledSource(id, context);
    } });
  t.after(() => manager.disposeNotificationIndex());
  let vaultBlocked = true;
  const credentials = {
    read: () => null,
    write: () => assert.fail('uninstall must not write credentials'),
    remove(key) {
      assert.equal(key, secretKey);
      if (vaultBlocked) throw new Error('fixture vault unavailable');
      rmSync(secretFile, { force: true });
    },
  };
  runtime = await hostRuntime(t, { ...env, manager, credentials });
  await manager.retryInterruptedMutationsAfterDbReady();
  assert.equal(manager.findInstalledInstance(part)?.approval.state, 'invalid');
  assert.deepEqual(receipts.readPendingMutationSync(relativeId), {
    state: 'valid', mutation: { kind: 'uninstall', privateStateStoragePart: part },
  });
  assert.equal(await fs.readFile(kvFile, 'utf8'), '{"fixture":true}');
  // A non-vault failure during startup should let the package go while the
  // old instance remains journaled until its KV can be removed.
  await fs.unlink(kvFile);
  await fs.mkdir(kvFile);
  vaultBlocked = false;
  await manager.retryInterruptedMutationsAfterDbReady();
  await assert.rejects(fs.stat(ghost.dir), { code: 'ENOENT' });
  assert.deepEqual(receipts.readPendingMutationSync(relativeId), {
    state: 'valid', mutation: { kind: 'uninstall', privateStateStoragePart: part },
  });
  await fs.rmdir(kvFile);
  await fs.writeFile(kvFile, '{"fixture":true}');
  await manager.retryInterruptedMutationsAfterDbReady();
  await runtime.reconcile();
  assert.equal(manager.findInstalledInstance(part), undefined);
  assert.deepEqual(receipts.readPendingMutationSync(relativeId), { state: 'missing' });
  await assert.rejects(fs.stat(kvFile), { code: 'ENOENT' });
  await assert.rejects(fs.stat(secretFile), { code: 'ENOENT' });
  assert.equal(await fs.readFile(otherKvFile, 'utf8'), '{"fixture":true}');
  assert.equal(await fs.readFile(libraryFile, 'utf8'), 'retained');
});

async function writeLegacyPlugin(dir, id, overrides = {}) {
  const manifest = JSON.stringify({ id, schemaVersion: 3, minCindyVersion: '0.1.61', kind: 'chip',
    name: 'Legacy fixture', version: '1.0.0', entry: 'main.js', ...overrides });
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'ghost.json'), manifest);
  await fs.writeFile(path.join(dir, 'main.js'), '// fixture');
  return manifest;
}

// §5 upgrade contract, integration: a pre-namespace install with a v2
// manifest and a historical receipt must stay enabled and expose its approved
// Skill across startup and enable-state writes. When a KV unlink is blocked,
// reinstall on the original bare storage key must finish the journal without a
// restart. The other uninstall case covers startup replay of a strict failure.
test('an approved legacy plugin and its Skill survive the Host upgrade and restart', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const env = await profileFor(t, 'cloud', 'legacy-approved-fixture');
  const { profile, owner, manager } = env;
  const id = 'legacy-approved';
  const dir = ownerScopedPath(profile, owner, 'cindy-brain', id);
  const manifest = await writeLegacyPlugin(dir, id, {
    schemaVersion: 2, slots: ['tool', 'skill'], tools: [{ name: 'noop', description: 'Legacy tool' }],
    skill: { items: [{ dir: 'skills/demo', name: 'demo', description: 'Approved legacy Skill' }] },
  });
  const skillBody = '---\nname: demo\ndescription: Approved legacy Skill\n---\n\nApproved instructions\n';
  await fs.mkdir(path.join(dir, 'skills', 'demo'), { recursive: true });
  await fs.writeFile(path.join(dir, 'skills', 'demo', 'SKILL.md'), skillBody);
  // Produce the on-disk approval using the existing desktop backfill before
  // handing the legacy owner root to either instance of the Host runtime.
  assert.deepEqual((await manager.migrateLegacyApprovalsOnce()).migrated, [id]);
  const receipts = new GhostInstallReceiptStore(() => ownerScopedPath(profile, owner, 'ghost-install-state'));
  const receiptPath = ownerScopedPath(profile, owner, 'ghost-install-state', `${id}.json`);
  const previousBytes = await fs.readFile(receiptPath, 'utf8');
  const { schemaVersion, namespace, revision, skillContentSha256 } = JSON.parse(previousBytes);
  assert.equal(schemaVersion, 2);
  assert.equal(namespace, undefined);
  assert.match(skillContentSha256['skills/demo'], /^[0-9a-f]{64}$/);
  manager.disposeNotificationIndex();

  const start = async () => {
    let runtime;
    const fresh = createHostGhostManager({ userDataDir: profile, ownerId: owner,
      onUninstallSourceState: async (part, context) => {
        if (!runtime) throw new Error('Plugin runtime is unavailable');
        return runtime.cleanupUninstalledSource(part, context);
      } });
    t.after(() => fresh.disposeNotificationIndex());
    runtime = await hostRuntime(t, { ...env, manager: fresh });
    await fresh.retryInterruptedMutationsAfterDbReady();
    await runtime.reconcile();
    const invoke = createHostService({ ghosts: runtime.list, setPluginEnabled: runtime.setEnabled });
    return { manager: fresh, runtime, invoke };
  };
  const verifyUsable = async ({ runtime, invoke }) => {
    const { status, body } = await invoke('/api/ghosts');
    assert.equal(status, 200);
    const ghost = body.find(item => item.manifest.id === id);
    assert.equal(ghost?.enabled, true);
    assert.deepEqual(ghost.approval, { state: 'approved', revision });
    assert.equal(installedGhostPhysicalRelId(ghost), id);
    const skills = await runtime.listManagedSkills();
    const skill = skills.find(item => item.claudeCommandName === `cindy-plugin-${id}:demo`);
    assert.equal(skill?.enabled, true);
    assert.equal(await fs.readFile(skill.path, 'utf8'), skillBody);
    return ghost;
  };
  const first = await start();
  const ghost = await verifyUsable(first);
  assert.equal(await fs.readFile(receiptPath, 'utf8'), previousBytes);
  for (const enabled of [false, true]) {
    const reply = await first.invoke('/api/ghosts/set-enabled', {
      id: installedGhostStoragePart(ghost), enabled, expectedInstalledApproval: ghostInstallApprovalToken(ghost.approval),
    });
    assert.deepEqual(reply, { status: 200, body: { ok: true } });
    assert.equal((await first.runtime.listManagedSkills()).some(item => item.claudeCommandName === `cindy-plugin-${id}:demo`), enabled);
  }
  await first.runtime.close();

  const upgraded = await start();
  await verifyUsable(upgraded);
  assert.equal(await fs.readFile(path.join(dir, 'ghost.json'), 'utf8'), manifest);
  const written = receipts.readForRecovery(id);
  assert.equal(written.state, 'approved');
  assert.deepEqual({ schemaVersion: written.receipt.schemaVersion, namespace: written.receipt.namespace,
    revision: written.receipt.revision, skillContentSha256: written.receipt.skillContentSha256 },
  { schemaVersion, namespace, revision, skillContentSha256 });

  const legacyKv = ownerScopedPath(profile, owner, 'ghost-kv', `${id}.json`);
  await fs.mkdir(legacyKv, { recursive: true });
  assert.deepEqual(await upgraded.manager.uninstall(id, { cleanupPrivateState: true }), { ok: true });
  await assert.rejects(fs.stat(dir), { code: 'ENOENT' });
  assert.deepEqual(receipts.readPendingMutationSync(id), {
    state: 'valid', mutation: { kind: 'uninstall', privateStateStoragePart: id },
  });
  await fs.rmdir(legacyKv);
  await fs.writeFile(legacyKv, '{"fixture":true}');
  const part = await install(upgraded.manager, profile, { id, namespace: null, manifest: { version: '2.0.0' } });
  assert.equal(part, id);
  assert.deepEqual(receipts.readPendingMutationSync(id), { state: 'missing' });
  await assert.rejects(fs.stat(legacyKv), { code: 'ENOENT' });
  await upgraded.runtime.close();

  const restarted = await start();
  const { status, body: [replacement] } = await restarted.invoke('/api/ghosts');
  assert.equal(status, 200);
  assert.equal(installedGhostPhysicalRelId(replacement), id);
  assert.equal(replacement.manifest.version, '2.0.0');
  assert.equal(replacement.enabled, true);
  assert.equal(replacement.approval.state, 'approved');
  assert.notEqual(replacement.approval.revision, revision);
  const replacementSkill = (await restarted.runtime.listManagedSkills())
    .find(item => item.claudeCommandName === `cindy-plugin-${id}:demo`);
  assert.equal(replacementSkill?.enabled, true);
  assert.match(await fs.readFile(replacementSkill.path, 'utf8'), /Approved body/);

  // The same bare layout also has to settle its journal at startup without a reinstall.
  await fs.mkdir(legacyKv, { recursive: true });
  assert.deepEqual(await restarted.manager.uninstall(id, { cleanupPrivateState: true }), { ok: true });
  assert.deepEqual(receipts.readPendingMutationSync(id), {
    state: 'valid', mutation: { kind: 'uninstall', privateStateStoragePart: id },
  });
  await fs.rmdir(legacyKv);
  await fs.writeFile(legacyKv, '{"fixture":true}');
  await restarted.runtime.close();
  const recovered = await start();
  assert.deepEqual((await recovered.invoke('/api/ghosts')).body, []);
  assert.deepEqual(receipts.readPendingMutationSync(id), { state: 'missing' });
  await assert.rejects(fs.stat(legacyKv), { code: 'ENOENT' });
  assert.equal((await recovered.runtime.listManagedSkills())
    .some(item => item.claudeCommandName === `cindy-plugin-${id}:demo`), false);
});

async function preflight(profile) {
  const stdout = [];
  const stderr = [];
  const exitCode = await runLegacyPluginMigrationPreflight([profile], { log: value => stdout.push(value), error: value => stderr.push(value) });
  return { exitCode, report: JSON.parse(stdout[0]), stderr };
}

// §3.2 integration, migration release table §5: use the real startup plugin
// reconciliation and offline preflight on one unapproved bare install. A migrated
// copy alone cannot prove either the block or the safe discovery of an old profile.
test('legacy plugin startup reports missing approvals and preflight only passes after desktop backfill', async t => {
  t = lifoCleanup(t);
  const env = await profileFor(t, 'local', null);
  const { profile, owner, manager } = env;
  const id = 'legacy-fixture';
  const dir = ownerScopedPath(profile, owner, 'cindy-brain', id);
  const receipt = ownerScopedPath(profile, owner, 'ghost-install-state', `${id}.json`);
  const manifest = await writeLegacyPlugin(dir, id);
  const report = { count: 1, installIds: [id] };
  const preflightReport = { ...report, allowed: false, installIds: [path.relative(profile, dir).split(path.sep).join('/')] };
  const refused = await preflight(profile);
  assert.equal(refused.exitCode, 1);
  assert.deepEqual(refused.report, preflightReport);
  assert.match(refused.stderr.join('\n'), /Cindy Desktop v0\.1\.48 or later/);

  const logs = [];
  const runtime = await hostRuntime(t, env, null, { info: (...args) => logs.push(args), trace() {}, debug() {}, warn() {}, error() {}, fatal() {} });
  const censusLogs = () => logs.filter(([message]) => message === 'legacy plugin approval census: %j');
  assert.equal(runtime.legacyPluginApprovals(), null);
  await runtime.reconcile();
  assert.deepEqual(runtime.legacyPluginApprovals(), report);
  assert.deepEqual(censusLogs(), [['legacy plugin approval census: %j', report]]);
  assert.equal((await runtime.list()).find(ghost => ghost.manifest.id === id)?.approval.state, 'legacy-unapproved');
  await assert.rejects(fs.stat(receipt), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(dir, 'ghost.json'), 'utf8'), manifest);
  assert.equal(await fs.readFile(path.join(dir, 'main.js'), 'utf8'), '// fixture');

  assert.deepEqual((await manager.migrateLegacyApprovalsOnce()).migrated, [id]);
  const approved = await fs.readFile(receipt);
  assert.deepEqual(await preflight(profile), { exitCode: 0, report: { allowed: true, count: 0, installIds: [] }, stderr: [] });
  await runtime.reconcile();
  assert.deepEqual(runtime.legacyPluginApprovals(), { count: 0, installIds: [] });
  assert.equal(censusLogs().length, 1);
  assert.deepEqual(await fs.readFile(receipt), approved);
  assert.equal((await runtime.list()).find(ghost => ghost.manifest.id === id)?.enabled, true);
});

// §3.2 integration: an active-owner-only or cindy-brain-only scan can incorrectly
// clear the profile gate. Include the older flat and inactive owner layouts.
test('legacy plugin preflight includes unclaimed and dormant owner roots and rejects an incomplete census', async t => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-legacy-preflight-'));
  t.after(() => fs.rm(profile, { recursive: true, force: true }));
  const dormant = ownerScopedPath(profile, 'dormant-owner', 'brain', 'dormant-fixture');
  await writeLegacyPlugin(dormant, 'dormant-fixture');
  await writeLegacyPlugin(path.join(profile, 'brain', 'shared-fixture'), 'shared-fixture');
  const refused = await preflight(profile);
  assert.equal(refused.exitCode, 1);
  assert.deepEqual(refused.report, { allowed: false, count: 2,
    installIds: ['brain/shared-fixture', path.relative(profile, dormant).split(path.sep).join('/')] });
  const unknownRoot = ownerScopedPath(profile, 'unreadable-owner');
  await fs.writeFile(unknownRoot, 'not a directory');
  await assert.rejects(preflight(profile), /owner projection namespace is not a regular directory/);
});

/** The identity as it was before 3c: the runtime's own lookup (manager.findInstalledInstance, then the list). */
function previousIdentity({ profile, owner, manager }, user = null) {
  return createHostPluginIdentity({ manager, root: (...parts) => ownerScopedPath(profile, owner, ...parts),
    findGhost: id => manager.findInstalledInstance(id) ?? findInstalledGhostByInstanceId(manager.list(), id) ?? null,
    getUser: () => user, assertCurrent() {} });
}

const byCommand = skills => Object.fromEntries(skills.map(skill => [skill.claudeCommandName, skill.cindyOfficial]));

test('the Host plugin runtime lists the published built-in Skills and approved plugin Skills, marking official ones like the desktop', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const fixture = await profileFor(t, 'cloud', 'plugin-skills-published');
  const published = await prepareBuiltInSkills({ bundledRoot: SYSTEM_SKILLS, userDataDir: fixture.profile,
    appDataDir: path.join(fixture.profile, 'app-data'), homeDir: path.join(fixture.profile, 'home'),
    withSharedMutation: async (_names, work) => work() });
  assert.deepEqual(published.warnings, []);
  assert.ok(published.descriptors.length >= 4, 'the repository bundle publishes its built-in Skills');
  const parts = await installAll(fixture.manager, fixture.profile, fixture.owner);
  const runtime = await hostRuntime(t, fixture);
  const listed = byCommand(await runtime.listManagedSkills());
  for (const descriptor of published.descriptors) assert.equal(listed[`cindy:${descriptor.name}`], true, descriptor.name);
  assert.ok('cindy:learn' in listed, 'the /learn Skill row 18 depends on');
  assert.equal(listed[`cindy-plugin-${parts.thirdParty}:demo`], false);
  assert.equal(listed[`cindy-plugin-${parts.marketOfficial}:demo`], true);
  assert.equal(listed[`cindy-plugin-${parts.accountOfficial}:demo`], true);
  assert.equal(listed[`cindy-plugin-${parts.organization}:demo`], false);
  assert.equal(Object.keys(listed).length, published.descriptors.length + 4);
});

test('a profile the desktop never published lists no built-in Skill and does not fail', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const fixture = await profileFor(t, 'cloud', 'plugin-skills-unpublished');
  const parts = await installAll(fixture.manager, fixture.profile, fixture.owner, { thirdParty: PLUGINS.thirdParty });
  const runtime = await hostRuntime(t, fixture);
  const listed = byCommand(await runtime.listManagedSkills());
  assert.deepEqual(listed, { [`cindy-plugin-${parts.thirdParty}:demo`]: false });
});

test('with account services available, plugin identity reads are the same as before the lookup change', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const fixture = await profileFor(t, 'cloud', 'plugin-identity-cloud');
  assert.equal(getAppCapabilities().canUseCindyAccountServices, true);
  const parts = await installAll(fixture.manager, fixture.profile, fixture.owner);
  const { identity } = await hostRuntime(t, fixture, ORG_USER);
  const previous = previousIdentity(fixture, ORG_USER);
  const verified = {}, broker = {};
  for (const [name, part] of Object.entries(parts)) {
    assert.deepEqual(identity.loadFirstPartyFacts(part, 'runtime'), previous.loadFirstPartyFacts(part, 'runtime'), name);
    assert.equal(identity.isVerifiedPublicMarket(part), previous.isVerifiedPublicMarket(part), name);
    assert.equal(identity.brokerAuthorized(part), previous.brokerAuthorized(part), name);
    verified[name] = identity.isVerifiedPublicMarket(part);
    broker[name] = identity.brokerAuthorized(part);
  }
  // The comparison is not vacuous: public market installs are verified, and the
  // current organization's own market install may use the token broker.
  assert.deepEqual(verified, { thirdParty: false, marketOfficial: true, accountOfficial: true, organization: false });
  assert.deepEqual(broker, { thirdParty: false, marketOfficial: false, accountOfficial: false, organization: true });
  // Regression (GLOBAL-96ZM-N6GP): namespaced/root identity reads must hit
  // findInstalledInstance directly instead of falling back to full list() scans.
  let listCalls = 0;
  const origList = fixture.manager.list.bind(fixture.manager);
  fixture.manager.list = () => { listCalls++; return origList(); };
  try {
    for (const part of Object.values(parts)) identity.loadFirstPartyFacts(part, 'runtime');
    assert.equal(listCalls, 0);
  } finally {
    fixture.manager.list = origList;
  }
});

test('with account services unavailable, a plugin that needs an account is left out of the Skill list; its identity facts read as on the desktop', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const fixture = await profileFor(t, 'local', 'plugin-identity-local');
  assert.equal(getAppCapabilities().canUseCindyAccountServices, false);
  const parts = await installAll(fixture.manager, fixture.profile, fixture.owner,
    { thirdParty: PLUGINS.thirdParty, accountOfficial: PLUGINS.accountOfficial });
  const runtime = await hostRuntime(t, fixture);
  assert.deepEqual(byCommand(await runtime.listManagedSkills()), { [`cindy-plugin-${parts.thirdParty}:demo`]: false });
  // The lookup now drops the account-requiring instance (desktop findGhostForInstanceId),
  // but a market install is still found in the ledger through its instance id, exactly
  // as desktop pluginMarketAuthorizationTargetFor falls back. Its facts do not change.
  const previous = previousIdentity(fixture);
  for (const [name, part] of Object.entries(parts)) {
    assert.deepEqual(runtime.identity.loadFirstPartyFacts(part, 'runtime'), previous.loadFirstPartyFacts(part, 'runtime'), name);
    assert.equal(runtime.identity.isVerifiedPublicMarket(part), previous.isVerifiedPublicMarket(part), name);
    assert.equal(runtime.identity.brokerAuthorized(part), previous.brokerAuthorized(part), name);
  }
  assert.equal(runtime.identity.isVerifiedPublicMarket(parts.accountOfficial), true);
});

// §3.2, integration: a pre-existing desktop installation must answer a runtime
// point without a second approval. Exercise real install facts, gateway wake,
// sandbox admission, host-request binding and verdict delivery. Only Chromium's
// process boundary is a fixture. The legacy variant starts with no receipt and
// takes the existing desktop backfill before handing its profile to the Host.
for (const layout of ['receipt', 'desktop backfill']) {
  test(`Host hook delivery uses the existing ${layout} approval and the plugin’s each-call policy`, async t => {
    t = lifoCleanup(t);
    const env = await profileFor(t, 'local', null);
    const id = 'approved-hook';
    const installed = () => env.manager.list().find(ghost => ghost.manifest.id === id);
    const manifest = { id, schemaVersion: 3, minCindyVersion: '0.1.61', kind: 'chip',
      name: 'Approved hook', version: '1.0.0', entry: 'main.js',
      subscribe: { hooks: ['will-compose-context', 'will-tool-call', 'did-tool-result'] },
      tools: [{ name: 'noop', description: 'fixture tool', parameters: { type: 'object' }, approval: 'each-call' }] };
    if (layout === 'desktop backfill') {
      const dir = ownerScopedPath(env.profile, env.owner, 'cindy-brain', id);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'ghost.json'), JSON.stringify(manifest));
      await fs.writeFile(path.join(dir, 'main.js'), '// fixture');
      assert.equal(installed()?.approval.state, 'legacy-unapproved');
      assert.deepEqual((await env.manager.migrateLegacyApprovalsOnce()).migrated, [id]);
    } else {
      await install(env.manager, env.profile, { id, namespace: null, manifest });
    }
    const ghost = installed();
    assert.ok(ghost);
    assert.equal(ghost.approval.state, 'approved');
    let onRequest, href;
    const delivered = [];
    const replies = [];
    const verdicts = {
      'will-compose-context': { action: 'context', blocks: [{ id: 'reference', text: 'approved reference' }] },
      'will-tool-call': { action: 'tool', tool: { decision: 'deny', reason: 'fixture denied call' } },
      'did-tool-result': { action: 'tool', tool: { result: { details: { edited: true } } } },
    };
    const frame = { url: () => href };
    const page = {
      on() {}, close: async () => {}, isClosed: () => false, mainFrame: () => frame,
      exposeBinding(_name, handler) { onRequest = handler; },
      route: async () => {}, goto: async url => { href = url; }, addScriptTag: async () => {},
      evaluateHandle: async () => ({
        async evaluate(_deliver, message) {
          delivered.push(message.name);
          const result = await onRequest({ page, frame }, 'send', { type: 'event-verdict',
            hookId: message.hookId, ...verdicts[message.name] });
          replies.push(result);
        },
      }),
    };
    const browser = { once() {}, close: async () => {}, isConnected: () => true, newContext: async () => ({
      once() {}, on() {}, route: async () => {}, routeWebSocket: async () => {}, close: async () => {},
      browser: () => browser, newPage: async () => page,
    }) };
    t.mock.method(chromium, 'launch', async () => browser);
    const runtime = await hostRuntime(t, env);
    const installation = installedGhostStoragePart(ghost);
    const screen = await runtime.taskPlugins.screenGhostControlPoint('will-compose-context', { sessionId: 'task', text: 'work' },
      { pluginId: installation, onFailure: 'block' });
    assert.equal(screen.action, 'context');
    const selection = [{ pluginId: installation, onFailure: 'block' }];
    await writeRuntimePluginSettings('task', { 'will-tool-call': selection, 'did-tool-result': selection });
    const lifecycle = runtime.taskPlugins.ghostToolLifecycleControl;
    const call = { engine: 'pi', phase: 'call', toolName: 'noop', toolCallId: 'call', input: {} };
    assert.deepEqual(await lifecycle.run('task', call), { decision: 'deny', reason: 'fixture denied call' });
    assert.deepEqual(await lifecycle.run('task', { ...call, phase: 'result',
      result: { content: [{ type: 'text', text: 'original' }], details: {} } }), {
      result: { content: [{ type: 'text', text: 'original' }], details: { edited: true } },
    });
    assert.deepEqual(delivered, ['will-compose-context', 'will-tool-call', 'did-tool-result']);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(replies, [{ ok: true }, { ok: true }, { ok: true }]);
    assert.deepEqual(installed()?.approval, ghost.approval);
    setGhostToolApprovalResolver(runtime.taskPlugins.resolveToolApproval);
    try {
      const invocation = { serverName: 'cindy', toolName: 'ghost_call', toolParams: { ghost_id: id, tool: 'noop' } };
      assert.deepEqual([getDesktopMcpToolApprovalPolicy(invocation), getDesktopMcpToolApprovalPolicy(invocation)],
        ['prompt-each-time', 'prompt-each-time']);
    } finally {
      setGhostToolApprovalResolver(null);
    }
  });
}
