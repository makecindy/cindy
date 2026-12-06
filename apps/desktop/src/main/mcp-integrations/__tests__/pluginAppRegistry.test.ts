import { afterEach, expect, it, vi } from 'vitest';
import nodeFs from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { getPluginToolUi } from '@cindy/plugin-protocol';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { sharedPluginConnection, type AppServerConfig } from '../../mcp-apps/connection.js';
import { McpAppsHost, appServerRevision, type McpAppResourceBinding } from '../../mcp-apps/host.js';
import { validateGhostManifest, validateNormalizedGhostManifest, type InstalledGhost } from '../../../shared/ghost.js';
import {
  findInstalledGhostByInstanceId,
  installedGhostPhysicalRelId,
  installedGhostStoragePart,
} from '../../../shared/pluginIdentity.js';
import type { McpAppRecord } from '../../../shared/mcpApps.js';
import { MCP_APPS_MAX_BYTES } from '../../mcp-apps/protocol.js';
import { publishPluginAppResult } from '../../mcp-apps/pluginCards.js';
import { GhostManager } from '../../cindy-brain/GhostManager.js';
import { GhostInstallReceiptStore } from '../../cindy-brain/ghostInstallReceipt.js';
import { PluginMarketLedger } from '../../plugin-market/ledger.js';
import { refreshGhostLocalizationIfChanged } from '../../cindy-brain/ghostLocalizationRefresh.js';
import { createGhostProductionCallbacks } from '../../cindy-brain/__tests__/ghostProductionCallbacksFixture.js';
import { createPluginAppRegistry } from '../pluginAppRegistryCore.js';
const state = vi.hoisted(() => ({
  owner: 'A',
  configs: new Map<string, () => AppServerConfig>(),
  reads: 0,
  realFiles: false,
}));
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => state.owner }));
vi.mock('../../mcp-apps/runtime.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../mcp-apps/runtime.js')>();
  return {
    ...actual,
    replacePluginAppServers: (next: typeof state.configs) => {
      actual.replacePluginAppServers(next);
      state.configs = next;
    },
  };
});
vi.mock('../../cindy-brain/ghostContentTree.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../cindy-brain/ghostContentTree.js')>();
  return {
    ...actual,
    resolveGhostContentPathSync: (...args: Parameters<typeof actual.resolveGhostContentPathSync>) => {
      state.reads++;
      if (state.realFiles) return actual.resolveGhostContentPathSync(...args);
      throw new Error('no file may be read');
    },
  };
});
import { resetAppServers, setMcpAppsHost, readAppServer } from '../../mcp-apps/runtime.js';
import { pagePermissionGrants } from '../../mcp-apps/pagePermissions.js';
import { refreshPluginApps, pluginAppServerId, readPluginHostUi } from '../plugin-app-registry.js';
afterEach(() => {
  resetAppServers();
  state.owner = 'A';
  state.configs.clear();
  state.reads = 0;
  state.realFiles = false;
});
function fixture() {
  let ghost: InstalledGhost = {
    manifest: {
      schemaVersion: 3,
      id: 'planner',
      name: 'Planner',
      kind: 'chip',
      entry: 'main.js',
      version: '1',
      tools: [{ name: 'open', description: 'Open' }],
      mcpApps: { ui: { resources: [{
            uri: "ui://form",
            file: 'form.html'
        }], tools: { open: { resourceUri: "ui://form" } } } },
    },
    enabled: true,
    dir: '/fixture',
    approval: { state: 'approved', revision: 'one' },
    uiCapabilityApproved: true,
  };
  let fingerprint = 'hash',
    available = true;
  const refresh = () =>
    refreshPluginApps([ghost], {
      find: () => ghost,
      evidence: () => ({ packageSha256: fingerprint }),
      available: () => available,
    });
  return {
    ghost,
    refresh,
    setGhost: (next: InstalledGhost) => {
      ghost = next;
    },
    setFingerprint: () => {
      fingerprint = 'changed';
    },
    unavailable: () => {
      available = false;
    },
  };
}

it('projects all installed Host declarations while keeping unapproved legacy pages out of their registry', () => {
  const f = fixture();
  f.ghost.manifest.mcpApps = { ui: getPluginToolUi(f.ghost.manifest), host: {
    views: [{ id: 'view', title: 'View', resourceUri: 'ui://form' }],
    settings: [{ id: 'enabled', title: 'Enabled', type: 'boolean', default: true }] } };

  const instance = installedGhostStoragePart(f.ghost);
  f.refresh();
  const old = readPluginHostUi(instance)!;
  f.setGhost({ ...f.ghost, uiCapabilityApproved: undefined });
  expect(() => old.config.plugin!.assertCurrent()).toThrow();
  f.refresh();
  expect(readPluginHostUi(instance)?.host.settings).toHaveLength(1);
  expect(readPluginHostUi(instance)?.host.views).toHaveLength(1);
  expect(state.configs.size).toBe(0);
});

it('preserves Host UI bindings across unchanged directory refreshes and revokes changed approval', () => {
  const f = fixture();
  f.ghost.manifest.mcpApps = { ui: getPluginToolUi(f.ghost.manifest), host: {
    views: [{ id: 'workspace', title: 'Workspace', resourceUri: 'ui://form' }], capabilities: ['context'],
  } };

  const instance = installedGhostStoragePart(f.ghost);
  f.refresh();
  const binding = readPluginHostUi(instance);
  expect(binding).toBeDefined();
  f.ghost.manifest.name = 'Localized';
  f.refresh();
  expect(readPluginHostUi(instance)).toBe(binding);
  expect(state.reads).toBe(0);
  f.setGhost({ ...f.ghost, approval: { state: 'approved', revision: 'two' } });
  f.refresh();
  expect(readPluginHostUi(instance)).not.toBe(binding);
  expect(() => binding!.config.plugin!.assertCurrent()).toThrow();
});

const localeCallbacks = createGhostProductionCallbacks<{ refreshGhostLocalization(locale: string): void }>({
  functions: ['refreshGhostLocalization'],
});
it('uses the new locale for cards published after a locale-only refresh', async () => {
  const f = fixture();
  f.refresh();
  const owner = {};
  const records: McpAppRecord[] = [];
  const host = new McpAppsHost({
    owner: () => owner, config: readAppServer,
    readCard: async () => { throw new Error('no existing card'); },
    writeCard: async (_session, _client, record) => { records.push(record); },
    authorizeTool: async () => {}, sendMessage: async () => {},
  });
  setMcpAppsHost(host);
  try {
    await publishPluginAppResult(f.ghost, 'task', 'open', {}, 'done');
    expect(records.at(-1)?.tool.title).toBe('Planner');
    const localized = { ...f.ghost, manifest: { ...f.ghost.manifest, name: 'Planificateur' } };
    f.setGhost(localized);
    const manager = { list: () => [localized], approvedInstallEvidence: () => ({ packageSha256: 'hash' }) };
    const { refreshGhostLocalization } = localeCallbacks({
      managerSingleton: manager, getGhostManager: () => manager,
      currentGhostAppContext: () => ({ context: { region: 'global' } }),
      getResolvedMainLocale: () => 'fr', refreshGhostLocalizationIfChanged, refreshPluginApps,
      findGhostForInstanceId: () => localized, isGhostBoundaryPending: () => false,
      broadcastGhostsChanged: vi.fn(), sendToGhostLogic: vi.fn(), reconcilePluginHarnesses: vi.fn(),
    });
    refreshGhostLocalization('en');
    await publishPluginAppResult(localized, 'task', 'open', {}, 'done');
    expect(records.at(-1)?.tool).toMatchObject({
      title: 'Planificateur', _meta: { 'cindy/plugin': { name: 'Planificateur' } },
    });
  } finally {
    await host.reset();
  }
});
it.each(['unapproved', 'disabled', 'invalid'] as const)(
  'does not register or read HTML for %s page authority',
  (kind) => {
    const f = fixture();
    if (kind === 'unapproved') delete f.ghost.uiCapabilityApproved;
    if (kind === 'disabled') f.ghost.enabled = false;
    if (kind === 'invalid') f.ghost.manifest.mcpApps = { ui: { resources: null, tools: null } } as never;
    f.refresh();
    expect(state.configs.size).toBe(0);
    expect(state.reads).toBe(0);
  },
);
it.each([['240', undefined], [-1, 80], [240, 240], [900, 720]] as const)(
  'opens the approved page and projects its initialHeight %s', async (initialHeight, expected) => {
    const f = fixture();
    const uri = 'ui://form';
    const manifest = { ...f.ghost.manifest, minCindyVersion: '0.1.122-beta',
      mcpApps: { ui: { resources: [{ uri, file: 'form.html', initialHeight }], tools: { open: { resourceUri: uri } } } } };
    const installed = validateNormalizedGhostManifest(manifest);
    if (!installed.ok) throw new Error(installed.reason);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-card-height-'));
    const client = new Client({ name: 'host', version: '1' });
    try {
      await fs.writeFile(path.join(dir, 'form.html'), '<p>Form</p>');
      state.realFiles = true;
      f.setGhost({ ...f.ghost, dir, manifest: installed.manifest });
      f.refresh();
      const config = readAppServer(pluginAppServerId(f.ghost))!;
      expect(config.plugin!.revision).toBe('one');
      await client.connect(config.plugin!.createTransport());
      const resource = (await client.readResource({ uri })).contents[0];
      expect(resource).toMatchObject({ uri, text: '<p>Form</p>' });
      expect(resource._meta?.['cindy/initial-height']).toBe(expected);
      expect((await client.listTools()).tools[0]._meta?.['cindy/initial-height']).toBe(expected);
      expect(validateGhostManifest(manifest).ok).toBe(typeof initialHeight === 'number');
    } finally {
      await client.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  },
);
it('discovers tools with the real SDK without reading HTML during registration or initialization', async () => {
  const f = fixture();
  f.refresh();
  const config = state.configs.get(pluginAppServerId(f.ghost))!();
  const client = new Client({ name: 'host', version: '1' });
  try {
    await client.connect(config.plugin!.createTransport());
    expect((await client.listTools()).tools[0]._meta?.ui).toMatchObject({
      resourceUri: 'ui://form',
    });
    expect(state.reads).toBe(0);
  } finally {
    await client.close();
  }
});
it.each(['owner', 'revision', 'package', 'directory', 'disabled', 'boundary'] as const)(
  'rejects an existing virtual connection after %s changes',
  (kind) => {
    const f = fixture();
    f.refresh();
    const old = state.configs.get(pluginAppServerId(f.ghost))!();
    if (kind === 'owner') state.owner = 'B';
    if (kind === 'revision')
      f.setGhost({ ...f.ghost, approval: { state: 'approved', revision: 'two' } });
    if (kind === 'package') f.setFingerprint();
    if (kind === 'directory') f.setGhost({ ...f.ghost, dir: '/moved/planner' });
    if (kind === 'disabled') f.ghost.enabled = false;
    if (kind === 'boundary') f.unavailable();
    expect(() => old.plugin!.assertCurrent()).toThrow('MCP_APP_SERVER_CHANGED');
    if (kind === 'owner') {
      f.refresh();
      expect(() => state.configs.get(old.id)!().plugin!.assertCurrent()).not.toThrow();
      expect(() => old.plugin!.assertCurrent()).toThrow();
    }
  },
);
it('keeps organization and personal instances separate', () => {
  const { ghost } = fixture();
  expect(pluginAppServerId({ ...ghost, namespace: null })).not.toBe(
    pluginAppServerId({ ...ghost, namespace: 'xd' }),
  );
});

it('preserves unchanged page grants across localization and unrelated plugin updates', () => {
  const f = fixture();
  const other = { ...f.ghost, manifest: { ...f.ghost.manifest, id: 'other' } };
  const ghosts = [f.ghost, other];
  const refresh = () => refreshPluginApps(ghosts, {
    find: (id) => ghosts.find(g => g.manifest.id === id) ?? null,
    evidence: () => ({ packageSha256: 'hash' }), available: () => true,
  });
  refresh();
  const grant = { sessionId: 'task', serverId: pluginAppServerId(f.ghost), tool: 'open', revision: 'one', clearedAt: null };
  const otherGrant = { ...grant, serverId: pluginAppServerId(other) };
  pagePermissionGrants.allow('A', grant);
  pagePermissionGrants.allow('A', otherGrant);
  f.ghost.manifest.name = 'Localized title';
  refresh();
  expect(pagePermissionGrants.has('A', grant)).toBe(true);
  other.approval = { state: 'approved', revision: 'two' };
  refresh();
  expect(pagePermissionGrants.has('A', grant)).toBe(true);
  expect(pagePermissionGrants.has('A', otherGrant)).toBe(false);
  expect(pagePermissionGrants.has('A', { ...grant, tool: 'another' })).toBe(false);
  expect(pagePermissionGrants.has('A', { ...grant, sessionId: 'another' })).toBe(false);
});
it.each(['revision', 'resource-package', 'approval', 'instance', 'owner'] as const)(
  'revokes remembered page grants when %s changes', kind => {
    const f = fixture(); f.refresh();
    const grant = { sessionId: 'task', serverId: pluginAppServerId(f.ghost), tool: 'open', revision: 'one', clearedAt: null };
    pagePermissionGrants.allow('A', grant);
    if (kind === 'revision') f.setGhost({ ...f.ghost, approval: { state: 'approved', revision: 'two' } });
    if (kind === 'resource-package') { getPluginToolUi(f.ghost.manifest)!.resources[0].file = 'new.html'; f.setFingerprint(); }
    if (kind === 'approval') delete f.ghost.uiCapabilityApproved;
    if (kind === 'instance') f.setGhost({ ...f.ghost, namespace: 'another' });
    if (kind === 'owner') state.owner = 'B';
    f.refresh();
    expect(pagePermissionGrants.has('A', grant)).toBe(false);
  },
);

it('reads a 4 MiB plugin page and rejects an oversized resource', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-ui-resource-'));
  const client = new Client({ name: 'host', version: '1' });
  try {
    const f = fixture();
    f.ghost.dir = dir;
    state.realFiles = true;
    const html = 'x'.repeat(4 * 1024 * 1024);
    await fs.writeFile(path.join(dir, 'form.html'), html);
    f.refresh();
    await client.connect(state.configs.get(pluginAppServerId(f.ghost))!().plugin!.createTransport());
    expect((await client.readResource({ uri: 'ui://form' })).contents[0]).toMatchObject({ text: html });
    await fs.appendFile(path.join(dir, 'form.html'), 'x');
    await expect(client.readResource({ uri: 'ui://form' })).rejects.toThrow('MCP_APP_RESOURCE_UNAVAILABLE');
  } finally {
    await client.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it('revokes old Views and transports when the approved package moves directories', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-ui-move-'));
  const beforeDir = path.join(root, 'before');
  const afterDir = path.join(root, 'after');
  const f = fixture();
  const owner = {};
  let host: McpAppsHost | undefined;
  try {
    await fs.mkdir(beforeDir);
    await fs.writeFile(path.join(beforeDir, 'form.html'), '<p>Approved page</p>');
    f.ghost.dir = beforeDir;
    f.ghost.instanceKey = '_root__planner';
    state.realFiles = true;
    f.refresh();
    const before = readAppServer(pluginAppServerId(f.ghost))!;
    const connection = sharedPluginConnection(before, owner);
    const client = await connection.getClient();
    const tool = (await connection.tools())[0];
    host = new McpAppsHost({
      owner: () => owner, config: readAppServer,
      readCard: async () => ({ version: 1, serverId: before.id,
        serverRevision: appServerRevision(before), resourceUri: 'ui://form', tool,
        arguments: {}, result: { content: [] } }),
      writeCard: async () => {}, authorizeTool: async () => {}, sendMessage: async () => {},
    });
    setMcpAppsHost(host);
    const view = await host.open('renderer:1', 'task', 'card', {});
    await fs.rename(beforeDir, afterDir);
    await fs.mkdir(beforeDir);
    await fs.writeFile(path.join(beforeDir, 'form.html'), '<p>Unrelated installation</p>');
    f.setGhost({ ...f.ghost, dir: afterDir });
    await expect(client.readResource({ uri: 'ui://form' })).rejects.toThrow('MCP_APP_SERVER_CHANGED');
    const revoke = vi.spyOn(host, 'revokePluginServers');
    f.refresh();
    await revoke.mock.results[0].value;
    const after = readAppServer(before.id)!;
    expect(appServerRevision(after)).not.toBe(appServerRevision(before));
    expect(connection.isClosed).toBe(true);
    await expect(host.poll('renderer:1', 'task', view.viewId, 0)).rejects.toThrow();
    const next = sharedPluginConnection(after, owner);
    try {
      expect(next).not.toBe(connection);
      expect((await (await next.getClient()).readResource({ uri: 'ui://form' })).contents[0])
        .toMatchObject({ text: '<p>Approved page</p>' });
    } finally { await next.close(); }
  } finally {
    await host?.reset();
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  }
});

// 存量兼容，unit：eeb35b2637 的真实安装目录和批准 receipt（无 assetRoot）。
// 现有测试用当前安装器写 receipt，会掩盖新宿主拒绝旧快照或意外授予新能力的问题。
// 最小输入是一个已启用的单文件页面。只启动新版宿主，不运行安装或批准流程。
it('opens an already approved pre-assetRoot installation without changing its grants', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-app-upgrade-'));
  state.realFiles = true;
  const manager = new GhostManager({ getRootDir: () => path.join(tmp, 'brain') });
  let host: McpAppsHost | undefined;
  try {
    await fs.cp(new URL('./fixtures/pre-asset-root/', import.meta.url), tmp, { recursive: true });
    const receiptPath = path.join(tmp, 'brain-install-state', '_ns', '_root', 'perf-app.json');
    const before = await fs.readFile(receiptPath, 'utf8');
    const receipt = JSON.parse(before);
    const ghosts = manager.list();
    expect(ghosts).toHaveLength(1);
    const ghost = ghosts[0]!;
    expect(ghost).toMatchObject({ enabled: true, approval: { state: 'approved', revision: receipt.revision } });

    let configs = new Map<string, () => AppServerConfig>();
    const registry = createPluginAppRegistry(next => { configs = next; });
    registry.refreshPluginApps(ghosts, {
      available: () => true,
      find: id => manager.findInstalledInstance(id) ?? null,
      evidence: id => manager.approvedInstallEvidence(id),
      verify: id => manager.readInstalledInstanceAppAuth(id),
    });
    const config = configs.get(pluginAppServerId(ghost))!();
    const uri = 'ui://page';
    expect(config.plugin!.assetPage(uri)).toBeUndefined();
    expect(config.plugin!.browserFeatures(uri)).toBeUndefined();
    const owner = {};
    host = new McpAppsHost({
      owner: () => owner, config: id => configs.get(id)?.(),
      readCard: async () => { throw new Error('unexpected card read'); },
      writeCard: async () => {}, authorizeTool: async () => {}, sendMessage: async () => {},
      pluginFiles: { describe: async () => null, read: async () => new Response(null, { status: 404 }) },
    });
    const doc = await host.openResource('renderer:1', 'task', {
      config, id: 'main', title: 'Main', serverId: config.id, serverRevision: host.serverRevision(config),
      resourceUri: uri, assertCurrent: () => config.plugin!.assertCurrent(),
    }, {});
    expect(doc.html).toContain('<body>Page</body>');
    await host.dispatch('renderer:1', 'task', doc.viewId, { jsonrpc: '2.0', id: 1, method: 'ui/initialize',
      params: { protocolVersion: '2026-01-26', appInfo: { name: 'Perf App', version: '1' }, appCapabilities: {} } });
    const events = await host.poll('renderer:1', 'task', doc.viewId, 0);
    const initialized = events.map(event => event.message).find(message => message && 'id' in message && message.id === 1);
    const capabilities = initialized && 'result' in initialized ? initialized.result.hostCapabilities : undefined;
    expect(capabilities).toBeDefined();
    expect(capabilities).not.toHaveProperty(['experimental', 'cindy/package-assets']);
    expect(await fs.readFile(receiptPath, 'utf8')).toBe(before);
  } finally {
    await host?.reset();
    manager.disposeNotificationIndex();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

/*
 * 测试价值（线上性能报告 GLOBAL-54SD-M26R：消除 assertCurrent 双重读盘与 assertCurrentView 3–4× 放大）
 * - 生产入口与可观察结果：真实 GhostManager.readInstalledInstanceAppAuth + createPluginAppRegistry +
 *   McpAppsHost(assertViewAuthorized / poll) + 真实 PluginMarketLedger 与 migration-ledger.json；
 *   断言单次 assertCurrent() 与 assertViewAuthorized() 仅打开一次 receipt、零市场账本读取、零 migration
 *   ledger 读取，单次 poll() 仅在 await 前后各校验一次（2 次 receipt 读取，不再放大至 14 次）；
 *   同时对照旧 findInstalledInstance + approvedInstallEvidence 路径验证其确实触发 2× receipt + 市场账本 +
 *   migration ledger 读取。
 * - Bug／规则依据：GLOBAL-54SD-M26R 主进程 profile（assertCurrentView/view/assertCurrent 占 3,565.9ms / 17.3%）；
 *   docs/dev-rules/plugin-security-and-authoring.md 权限安全不变量与存量兼容红线。
 * - 现有覆盖缺口：上方测试全部使用内存 mock 的 find/evidence，无法观测真实 GhostManager 同步读盘次数、
 *   市场账本／migration ledger 读取与 McpAppsHost.assertCurrentView 的同步重复放大。
 * - 最小失败输入：安装 1 个真实带 UI/Host View 的 .cindy 插件并落盘 migration-ledger.json，执行一次
 *   assertCurrent()、assertViewAuthorized() 与 poll()。
 * - tier：unit（临时目录、真实 zip 与 receipt 文件，无子进程／网络）。
 * - 实测耗时：见单测运行输出（< 1s，pnpm --dir apps/desktop exec vitest run src/main/mcp-integrations/__tests__/pluginAppRegistry.test.ts）。
 */
async function installRealUiPlugin(tmp: string, id = 'perf-app') {
  const rootDir = path.join(tmp, 'brain');
  const ledgerDir = path.join(tmp, 'plugin-market');
  const ledger = new PluginMarketLedger(path.join(ledgerDir, 'ledger.v1.json'));
  let sourceProjections = 0;
  const manager = new GhostManager({
    getRootDir: () => rootDir,
    sourcesForInstance: (record) => {
      sourceProjections++;
      ledger.lookupInstallationForAuthorization({ ghostId: record.ghostId, namespace: record.namespace });
      return {};
    },
  });
  const manifest = {
    schemaVersion: 3,
    id,
    name: 'Perf App',
    description: 'Perf App',
    version: '1.0.0',
    minCindyVersion: '0.1.122-beta',
    kind: 'chip',
    entry: 'main.js',
    tools: [{ name: 'open', description: 'Open' }],
    mcpApps: {
      ui: {
        resources: [{ uri: 'ui://page', file: 'page.html' }],
        tools: { open: { resourceUri: 'ui://page' } },
      },
      host: {
        views: [{ id: 'main', title: 'Main', scope: 'task', resourceUri: 'ui://page' }],
      },
    },
  };
  const zip = new JSZip();
  zip.file('ghost.json', JSON.stringify(manifest));
  zip.file('main.js', 'module.exports = {};');
  zip.file('page.html', '<!doctype html><html><body>Page</body></html>');
  const pkgPath = path.join(tmp, `${id}.cindy`);
  await fs.writeFile(pkgPath, await zip.generateAsync({ type: 'nodebuffer' }));
  await manager.install(pkgPath, { uiCapabilityApproved: true });
  const ghosts = manager.list();
  const ghost = ghosts[0]!;
  const stateDir = manager.approvalStateRoot();
  await fs.writeFile(path.join(stateDir, 'migration-ledger.json'), JSON.stringify({
    version: 1, state: 'completed', migratedAt: new Date().toISOString(), migratedIds: ['legacy-id'],
  }));
  return {
    manager,
    ghosts,
    ghost,
    instance: installedGhostStoragePart(ghost),
    relId: installedGhostPhysicalRelId(ghost),
    stateDir,
    ledgerDir,
    getSourceProjections: () => sourceProjections,
    resetSourceProjections: () => { sourceProjections = 0; },
  };
}

it('verifies plugin apps in one receipt read with zero market or migration ledger reads and no sync view amplification', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-app-single-pass-'));
  state.realFiles = true;
  let host: McpAppsHost | undefined;
  let manager: GhostManager | undefined;
  try {
    const env = await installRealUiPlugin(tmp);
    manager = env.manager;
    let configs = new Map<string, () => AppServerConfig>();
    const registry = createPluginAppRegistry((next) => { configs = next; });
    registry.refreshPluginApps(env.ghosts, {
      find: (id) => env.manager.findInstalledInstance(id) ?? null,
      evidence: (id) => env.manager.approvedInstallEvidence(id),
      verify: (id) => env.manager.readInstalledInstanceAppAuth(id),
      available: () => true,
    });
    const entry = registry.readPluginHostUi(env.instance)!;
    expect(entry).toBeDefined();
    const assertSpy = vi.spyOn(entry.config.plugin!, 'assertCurrent');

    const owner = {};
    host = new McpAppsHost({
      owner: () => owner,
      config: (id) => configs.get(id)?.(),
      readCard: async () => { throw new Error('unused'); },
      writeCard: async () => {},
      authorizeTool: async () => {},
      sendMessage: async () => {},
    });
    const binding: McpAppResourceBinding = {
      pluginSession: true,
      config: entry.config,
      id: `${env.instance}:main`,
      title: 'Main',
      serverId: entry.config.id,
      serverRevision: appServerRevision(entry.config),
      resourceUri: 'ui://page',
      assertCurrent: () => { entry.config.plugin!.assertCurrent(); },
      assertBindingCurrent: () => {},
    };
    const doc = await host.openResource('renderer:1', 'task-1', binding, {});
    await host.dispatch('renderer:1', 'task-1', doc.viewId, { jsonrpc: '2.0', id: 1, method: 'ping' });

    const touched: string[] = [];
    const names = ['openSync', 'readFileSync', 'lstatSync', 'statSync', 'realpathSync', 'readdirSync', 'existsSync'] as const;
    const originals = names.map((name) => (nodeFs[name] as (...args: unknown[]) => unknown).bind(nodeFs));
    const spies = names.map((name, idx) => vi.spyOn(nodeFs, name).mockImplementation(((...args: unknown[]) => {
      touched.push(`${name}:${String(args[0])}`);
      return originals[idx]!(...args);
    }) as never));
    const countReads = () => ({
      assertCalls: assertSpy.mock.calls.length,
      sources: env.getSourceProjections(),
      receiptOpens: touched.filter(s => s.startsWith('openSync:') && s.includes(env.stateDir) && !s.includes('migration') && !s.includes('pending')).length,
      migrationTouches: touched.filter(s => s.includes('migration')).length,
      marketLedgerTouches: touched.filter(s => s.includes(env.ledgerDir)).length,
    });
    const reset = () => { touched.length = 0; env.resetSourceProjections(); assertSpy.mockClear(); };

    try {
      reset();
      entry.config.plugin!.assertCurrent();
      expect(countReads()).toEqual({
        assertCalls: 1, sources: 0, receiptOpens: 1, migrationTouches: 0, marketLedgerTouches: 0,
      });

      reset();
      await host.assertViewAuthorized('renderer:1', 'task-1', doc.viewId);
      expect(countReads()).toEqual({
        assertCalls: 1, sources: 0, receiptOpens: 1, migrationTouches: 0, marketLedgerTouches: 0,
      });

      reset();
      await host.poll('renderer:1', 'task-1', doc.viewId, 0);
      expect(countReads()).toEqual({
        assertCalls: 2, sources: 0, receiptOpens: 2, migrationTouches: 0, marketLedgerTouches: 0,
      });

      reset();
      expect(env.manager.findInstalledInstance(env.instance)).toBeDefined();
      expect(env.manager.approvedInstallEvidence(env.instance)?.packageSha256).toBeTruthy();
      const legacy = countReads();
      expect(legacy.receiptOpens).toBe(2);
      expect(legacy.sources).toBe(1);
      expect(legacy.marketLedgerTouches).toBeGreaterThan(0);
      expect(legacy.migrationTouches).toBeGreaterThan(0);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  } finally {
    await host?.reset();
    manager?.disposeNotificationIndex();
    vi.restoreAllMocks();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

it.each([
  'packageSha256',
  'revision',
  'ui-revoked',
  'ui-html-deleted',
  'ui-html-oversized',
  'disabled',
  'directory',
  'pending-journal',
  'receipt-corrupted',
  'uninstalled',
  'owner',
] as const)('fails closed with MCP_APP_SERVER_CHANGED on %s through real GhostManager single-pass auth without fallback', async (mutation) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), `plugin-app-failclosed-${mutation}-`));
  state.realFiles = true;
  let manager: GhostManager | undefined;
  try {
    const env = await installRealUiPlugin(tmp);
    manager = env.manager;
    const findSpy = vi.fn(() => { throw new Error('single-pass verify must not call find'); });
    const evidenceSpy = vi.fn(() => { throw new Error('single-pass verify must not call evidence'); });
    const listSpy = vi.spyOn(env.manager, 'list');
    let configs = new Map<string, () => AppServerConfig>();
    const registry = createPluginAppRegistry((next) => { configs = next; });
    registry.refreshPluginApps(env.ghosts, {
      find: findSpy,
      evidence: evidenceSpy,
      verify: (id) => env.manager.readInstalledInstanceAppAuth(id),
      available: () => true,
    });
    const config = configs.get(pluginAppServerId(env.ghost))!();
    const receiptStore = new GhostInstallReceiptStore(() => env.stateDir);
    const currentReceipt = receiptStore.read(env.relId);
    expect(currentReceipt.state).toBe('approved');
    if (currentReceipt.state !== 'approved') throw new Error('expected approved receipt');

    if (mutation === 'packageSha256') {
      await receiptStore.write({ ...currentReceipt.receipt, packageSha256: 'a'.repeat(64) }, { relId: env.relId });
    } else if (mutation === 'revision') {
      await receiptStore.write({ ...currentReceipt.receipt, revision: '00000000-0000-4000-8000-000000000002' }, { relId: env.relId });
    } else if (mutation === 'ui-revoked') {
      const { uiCapabilityApproved: _drop, ...withoutUiApproval } = currentReceipt.receipt;
      await receiptStore.write(withoutUiApproval, { relId: env.relId });
    } else if (mutation === 'ui-html-deleted') {
      await fs.rm(path.join(env.ghost.dir, 'page.html'));
    } else if (mutation === 'ui-html-oversized') {
      await fs.writeFile(path.join(env.ghost.dir, 'page.html'), Buffer.alloc(MCP_APPS_MAX_BYTES + 1, 0x78));
    } else if (mutation === 'disabled') {
      await fs.writeFile(path.join(env.ghost.dir, '.disabled'), '');
    } else if (mutation === 'directory') {
      await fs.rename(env.ghost.dir, `${env.ghost.dir}-moved`);
    } else if (mutation === 'pending-journal') {
      await receiptStore.writePendingMutation(env.relId, { kind: 'uninstall' });
    } else if (mutation === 'receipt-corrupted') {
      await fs.writeFile(path.join(env.stateDir, `${env.relId}.json`), '{broken-json');
    } else if (mutation === 'uninstalled') {
      const removed = await env.manager.uninstall(env.relId);
      expect(removed).not.toHaveProperty('rejection');
      expect(env.manager.readInstalledInstanceAppAuth(env.instance)).toBeNull();
    } else if (mutation === 'owner') {
      state.owner = 'B';
    }

    listSpy.mockClear();
    expect(() => config.plugin!.assertCurrent()).toThrow('MCP_APP_SERVER_CHANGED');
    expect(findSpy).not.toHaveBeenCalled();
    expect(evidenceSpy).not.toHaveBeenCalled();
    expect(listSpy).not.toHaveBeenCalled();
  } finally {
    manager?.disposeNotificationIndex();
    vi.restoreAllMocks();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

it('falls back to find + evidence when the instance registry is blocked so installed apps remain available', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-app-registry-blocked-'));
  state.realFiles = true;
  let manager: GhostManager | undefined;
  let degraded: GhostManager | undefined;
  try {
    const env = await installRealUiPlugin(tmp);
    manager = env.manager;
    await fs.writeFile(
      path.join(env.stateDir, 'plugin-instances.v2.json'),
      JSON.stringify({ schemaVersion: 999, census: null, instances: {} }),
    );
    degraded = new GhostManager({ getRootDir: () => path.join(tmp, 'brain') });
    expect(degraded.readInstalledInstanceAppAuth(env.instance)).toBeUndefined();
    const degradedGhosts = degraded.list();
    expect(degradedGhosts).toHaveLength(1);
    const degradedInstance = installedGhostStoragePart(degradedGhosts[0]!);
    expect(degraded.readInstalledInstanceAppAuth(degradedInstance)).toBeUndefined();

    const findFallback = vi.fn((id: string) =>
      degraded!.findInstalledInstance(id) ?? findInstalledGhostByInstanceId(degraded!.list(), id) ?? null,
    );
    const evidenceFallback = vi.fn((id: string) => degraded!.approvedInstallEvidence(id));
    let configs = new Map<string, () => AppServerConfig>();
    const registry = createPluginAppRegistry((next) => { configs = next; });
    registry.refreshPluginApps(degradedGhosts, {
      find: findFallback,
      evidence: evidenceFallback,
      verify: (id) => degraded!.readInstalledInstanceAppAuth(id),
      available: () => true,
    });

    const config = configs.get(pluginAppServerId(degradedGhosts[0]!))?.();
    expect(config).toBeDefined();
    expect(registry.readPluginHostUi(degradedInstance)).toBeDefined();
    expect(() => config!.plugin!.assertCurrent()).not.toThrow();
    expect(findFallback).toHaveBeenCalled();
    expect(evidenceFallback).toHaveBeenCalled();
  } finally {
    degraded?.disposeNotificationIndex();
    manager?.disposeNotificationIndex();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

it('revalidates plugin authority after async await boundaries in assertViewAuthorized', async () => {
  const f = fixture();
  f.refresh();
  const config = state.configs.get(pluginAppServerId(f.ghost))!();
  const owner = {};
  let revokeDuringAsync = false;
  let cardRevokeDuringAsync = false;
  const host = new McpAppsHost({
    owner: () => owner,
    config: (id) => (id === config.id ? config : undefined),
    readCard: async () => {
      await Promise.resolve();
      if (cardRevokeDuringAsync) f.setFingerprint();
      return {
        version: 1,
        serverId: config.id,
        serverRevision: appServerRevision(config),
        resourceUri: 'ui://form',
        tool: { name: 'open', description: 'Open', inputSchema: { type: 'object' } },
        arguments: {},
        result: { content: [] },
      };
    },
    writeCard: async () => {},
    authorizeTool: async () => {},
    sendMessage: async () => {},
    connection: () => ({
      config,
      isClosed: false,
      getClient: async () => ({ getServerCapabilities: () => ({}) }),
      tools: async () => [{ name: 'open', description: 'Open', inputSchema: { type: 'object' }, _meta: { ui: { resourceUri: 'ui://form' } } }],
      resource: async () => ({ result: { contents: [{ uri: 'ui://form', mimeType: 'text/html;profile=mcp-app', text: '<html>Form</html>' }] } }),
      listen: () => () => {},
      close: async () => {},
    }) as never,
  });
  try {
    const asyncBinding: McpAppResourceBinding = {
      config,
      id: 'planner:async',
      title: 'Async',
      serverId: config.id,
      serverRevision: appServerRevision(config),
      resourceUri: 'ui://form',
      assertCurrent: async () => {
        await Promise.resolve();
        if (revokeDuringAsync) f.setFingerprint();
      },
    };
    const resourceDoc = await host.openResource('renderer:1', 'task-1', asyncBinding, {});
    revokeDuringAsync = true;
    await expect(host.assertViewAuthorized('renderer:1', 'task-1', resourceDoc.viewId))
      .rejects.toThrow('MCP_APP_SERVER_CHANGED');

    const f2 = fixture();
    f2.refresh();
    const config2 = state.configs.get(pluginAppServerId(f2.ghost))!();
    const host2 = new McpAppsHost({
      owner: () => owner,
      config: (id) => (id === config2.id ? config2 : undefined),
      readCard: async () => {
        await Promise.resolve();
        if (cardRevokeDuringAsync) f2.setFingerprint();
        return {
          version: 1,
          serverId: config2.id,
          serverRevision: appServerRevision(config2),
          resourceUri: 'ui://form',
          tool: { name: 'open', description: 'Open', inputSchema: { type: 'object' } },
          arguments: {},
          result: { content: [] },
        };
      },
      writeCard: async () => {},
      authorizeTool: async () => {},
      sendMessage: async () => {},
      connection: () => ({
        config: config2,
        isClosed: false,
        getClient: async () => ({ getServerCapabilities: () => ({}) }),
        tools: async () => [{ name: 'open', description: 'Open', inputSchema: { type: 'object' }, _meta: { ui: { resourceUri: 'ui://form' } } }],
        resource: async () => ({ result: { contents: [{ uri: 'ui://form', mimeType: 'text/html;profile=mcp-app', text: '<html>Form</html>' }] } }),
        listen: () => () => {},
        close: async () => {},
      }) as never,
    });
    try {
      const cardDoc = await host2.open('renderer:1', 'task-2', 'card-1', {});
      cardRevokeDuringAsync = true;
      await expect(host2.assertViewAuthorized('renderer:1', 'task-2', cardDoc.viewId))
        .rejects.toThrow('MCP_APP_SERVER_CHANGED');
    } finally {
      await host2.reset();
    }
  } finally {
    await host.reset();
  }
});
