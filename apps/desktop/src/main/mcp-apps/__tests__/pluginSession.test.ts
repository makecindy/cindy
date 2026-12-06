import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { createBetterSqliteDatabase } from '../../localDb/betterSqliteFactory';
import { createDbClient } from '../../localDb/client/DbClient';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current';
import type { CurrentDbClientSnapshot } from '../../localDb/client/current';
import * as schema from '../../localDb/schema';
import { GhostManager } from '../../cindy-brain/GhostManager';
import { writeTestCindyPackage } from '../../cindy-brain/__tests__/cindyPackageFixture';
import { projectPluginInstallationSource } from '../../cindy-brain/pluginPublishingSource';
import {
  clearStalePluginPageActivityOnKeyChange,
  resolvePluginSessionCleanupKey,
  resolvePluginSessionInstallationKey,
} from '../../cindy-brain/pluginSessionInstallationKey';
import { readInstalledGhostManifestSnapshot } from '../../installedGhostManifest';
import { createPluginTaskService } from '../../maker-ipc/pluginTaskService';
import {
  clearArchivedPluginPageActivity,
  clearPluginPageActivity,
  createPluginTaskStore,
  openPluginPageSession,
  updatePluginPageSession,
} from '../../maker-ipc/pluginTaskStore';
import { PLUGIN_SESSION_SOURCE_SQL } from '../../localDb/sessionQueries';
import { createGhostProductionCallbacks } from '../../cindy-brain/__tests__/ghostProductionCallbacksFixture';
import { obtainGhostInstallConsent } from '../../cindy-brain/ghostInstallConsent';
import { eq } from 'drizzle-orm';
import { PluginMarketLedger, type PluginMarketInstallationRecord } from '../../plugin-market/ledger';
import { createMarketSourceIdOf } from '../../plugin-market/sources/sourceId';
import { ghostInstallApprovalToken, GHOST_INSTALL_MANIFEST_MAX_BYTES, type InstalledGhost } from '../../../shared/ghost';
import { installedGhostPhysicalRelId, installedGhostStoragePart } from '../../../shared/pluginIdentity';
import { marketSourceKey, pluginMarketFetchAddress } from '../../../shared/pluginMarket';
import { bindPluginSessionPage, requirePluginSessionView } from '../pluginSession';
import { McpAppsHost, appServerRevision } from '../host';
import type { AppConnection, AppServerConfig } from '../connection';
import { pagePermissionSessionChanged } from '../pagePermissions';

const registry = vi.hoisted(() => ({
  ghost: undefined as { enabled: boolean; origin: string } | undefined,
  manager: undefined as GhostManager | undefined,
  getKey: undefined as ((ghost: InstalledGhost) => string | undefined) | undefined,
  getCleanupKey: undefined as ((ghost: InstalledGhost) => string | undefined) | undefined,
  activeInstance: 'origin' as string,
  entry: { host: { views: [
    { id: 'page', scope: 'task', title: 'Page', resourceUri: 'ui://fixture' },
    { id: 'document', scope: 'task', title: 'Document', resourceUri: 'ui://fixture', readyWhen: 'document-load' },
  ] },
    config: { id: 'plugin-session', plugin: { title: 'Provider A', assertCurrent: () => {} } } },
}));
vi.mock('../../cindy-brain/index.js', () => ({
  getGhostManager: () => registry.manager ?? {
    findInstalledInstance: (id: string) => id === registry.activeInstance ? registry.ghost : undefined,
    list: () => [],
  },
  getPluginSessionInstallationKey: (ghost: InstalledGhost & { origin?: string }) =>
    registry.getKey ? registry.getKey(ghost) : ghost.origin,
}));
vi.mock('../../mcp-integrations/plugin-app-registry.js', () => ({
  readPluginHostUi: (id: string) => {
    if (registry.manager) {
      const ghost = registry.manager.findInstalledInstance(id);
      return ghost?.enabled ? registry.entry : undefined;
    }
    return id === registry.activeInstance && registry.ghost?.enabled ? registry.entry : undefined;
  },
}));

const tempRoots: string[] = [];
afterEach(() => {
  registry.ghost = undefined;
  registry.manager = undefined;
  registry.getKey = undefined;
  registry.getCleanupKey = undefined;
  registry.activeInstance = 'origin';
  clearCurrentDbClient();
  for (const dir of tempRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

// Real DB join and resource binding. Card tests do not cover a persisted page
// identity, offline installation states or subsequent task changes. Tier: unit.
it('binds the recorded provider and task, distinguishes unavailable installs, and fences a live page', async () => {
  const sqlite = createBetterSqliteDatabase(':memory:');
  sqlite.exec(`
    CREATE TABLE sessions (id text primary key, title text, status text, source text);
    CREATE TABLE plugin_task_requests (id text primary key, plugin_id text, operation text, payload text);
    INSERT INTO sessions VALUES ('a', '同名', 'active', 'plugin-page'),
      ('b', '同名', 'archived', 'plugin-page'), ('ordinary', '同名', 'active', 'plugin');
  `);
  const insert = sqlite.prepare('INSERT INTO plugin_task_requests VALUES (?, ?, ?, ?)');
  for (const id of ['a', 'b', 'ordinary']) insert.run(id, 'origin', 'createPage', JSON.stringify({
    viewId: id === 'b' ? 'document' : 'page', name: 'Provider A', sourceKey: 'market-a',
  }));
  let owner = { client: { drizzle: drizzle(sqlite, { schema }) } } as unknown as CurrentDbClientSnapshot;
  let viewerCurrent = true;
  const open = (id: string) => bindPluginSessionPage(id, {
    currentOwner: () => owner, revision: () => 'rev',
    assertViewer() { if (!viewerCurrent) throw new Error('VIEWER_EXPIRED'); },
  });
  try {
    registry.ghost = undefined;
    await expect(open('a')).rejects.toThrow('MCP_APP_PLUGIN_UNINSTALLED');
    registry.ghost = { enabled: false, origin: 'market-a' };
    await expect(open('a')).rejects.toThrow('MCP_APP_PLUGIN_DISABLED');
    registry.ghost = { enabled: true, origin: 'market-b' };
    await expect(open('a')).rejects.toThrow('MCP_APP_PLUGIN_UNINSTALLED');
    registry.ghost = { enabled: true, origin: 'market-a' };
    const a = await open('a');
    const b = await open('b');
    expect(a.readyWhen).toBeUndefined();
    expect(b.readyWhen).toBe('document-load');
    expect(a.projectContext?.({})).toMatchObject({ source: { sessionId: 'a', instanceId: 'origin' } });
    expect(b.projectContext?.({})).toMatchObject({ source: { sessionId: 'b' }, context: { task: { status: 'archived' } } });
    await expect(open('ordinary')).rejects.toThrow('MCP_APP_SESSION_UNAVAILABLE');

    const changed = vi.fn();
    const stop = await a.observeContext!(changed, new AbortController().signal);
    try {
      pagePermissionSessionChanged('b', { title: 'Unrelated' });
      pagePermissionSessionChanged('a', { title: 'Retitled' });
      expect(changed).toHaveBeenCalledOnce();
      expect(a.projectContext?.({})).toMatchObject({ context: { task: { title: 'Retitled' } } });
      // The receipt can gain public list metadata while the page is open.
      // Only its existing binding fields may revoke this already-bound View.
      sqlite.prepare("UPDATE plugin_task_requests SET payload=json_set(payload,'$.hoverText','Demo','$.phase','running') WHERE id='a'").run();
      await expect(a.assertOperation!()).resolves.toBeUndefined();
      viewerCurrent = false;
      await expect(a.assertOperation!()).rejects.toThrow('VIEWER_EXPIRED');
      viewerCurrent = true;
      pagePermissionSessionChanged('a', { status: 'deleted' });
      await expect(a.assertOperation!()).rejects.toThrow('MCP_APP_SESSION_UNAVAILABLE');
      owner = { ...owner };
      await expect(b.assertOperation!()).rejects.toThrow('MCP_APP_OWNER_CHANGED');
    } finally { stop(); }
  } finally { sqlite.close(); }
});

/*
 * 测试价值（GLOBAL-54SD-M26R：真实 bindPluginSessionPage + McpAppsHost.assertViewAuthorized 单次鉴权不放大）
 * - 生产入口与可观察结果：bindPluginSessionPage + McpAppsHost.openResource / assertViewAuthorized；
 *   断言同步路径下 assertViewAuthorized 仅调用一次 plugin.assertCurrent（原实现调用 4 次），
 *   单独调用 binding.assertCurrent() 仍会完整调用 plugin.assertCurrent，且删除会话／viewer 失效／
 *   plugin.assertCurrent 抛错均严格阻断。
 * - Bug／规则依据：GLOBAL-54SD-M26R（assertCurrentView 同步放大）；plugin-security-and-authoring.md。
 * - 现有覆盖缺口：上方 bindPluginSessionPage 用例未经过 McpAppsHost.assertViewAuthorized 链路，
 *   无法验证 host 与 pluginSession 协作时不重复触发 plugin.assertCurrent 且保留所有拒绝分支。
 * - 最小失败输入：经 bindPluginSessionPage 打开 1 个真实 View 后执行一次 assertViewAuthorized。
 * - tier：unit（内存 SQLite + 真实 McpAppsHost，无外部 IO）。
 */
it('runs plugin.assertCurrent once per assertViewAuthorized for bindPluginSessionPage while preserving all revocations', async () => {
  const sqlite = createBetterSqliteDatabase(':memory:');
  sqlite.exec(`
    CREATE TABLE sessions (id text primary key, title text, status text, source text);
    CREATE TABLE plugin_task_requests (id text primary key, plugin_id text, operation text, payload text);
    INSERT INTO sessions VALUES ('page-1', 'Demo', 'active', 'plugin-page');
    INSERT INTO plugin_task_requests VALUES ('page-1', 'origin', 'createPage', '{"viewId":"page","name":"Provider A","sourceKey":"market-a"}');
  `);
  let pluginRevoked = false;
  let viewerCurrent = true;
  const assertPlugin = vi.fn(() => {
    if (pluginRevoked) throw new Error('MCP_APP_SERVER_CHANGED');
  });
  const savedConfig = registry.entry.config;
  const testConfig: AppServerConfig = {
    id: 'plugin-session',
    url: '',
    transport: 'in-process',
    plugin: {
      ghostId: 'origin',
      instance: 'origin',
      revision: 'rev-1',
      packageSha256: 'a'.repeat(64),
      directory: '/fixture',
      title: 'Provider A',
      trust: 'unverified',
      installationSource: { kind: 'unknown' },
      domains: [],
      assertCurrent: assertPlugin,
      createTransport: () => { throw new Error('unused'); },
    },
  };
  registry.entry.config = testConfig as never;
  registry.ghost = { enabled: true, origin: 'market-a' };
  const owner = { client: { drizzle: drizzle(sqlite, { schema }) } } as unknown as CurrentDbClientSnapshot;
  const connection = {
    config: testConfig,
    isClosed: false,
    getClient: async () => ({ getServerCapabilities: () => ({}) }),
    resource: async () => ({ result: { contents: [{ uri: 'ui://fixture', mimeType: 'text/html;profile=mcp-app', text: '<html>Page</html>' }] } }),
    listen: () => () => {},
    close: async () => {},
  } as unknown as AppConnection;
  const host = new McpAppsHost({
    owner: () => owner,
    config: () => testConfig,
    readCard: async () => { throw new Error('unused'); },
    writeCard: async () => {},
    authorizeTool: async () => {},
    sendMessage: async () => {},
    connection: () => connection,
  });
  try {
    const binding = await bindPluginSessionPage('page-1', {
      currentOwner: () => owner,
      revision: (cfg) => appServerRevision(cfg),
      assertViewer: () => { if (!viewerCurrent) throw new Error('VIEWER_EXPIRED'); },
    });
    const doc = await host.openResource('renderer:1', 'page-1', binding, {});
    assertPlugin.mockClear();

    await host.assertViewAuthorized('renderer:1', 'page-1', doc.viewId);
    expect(assertPlugin).toHaveBeenCalledTimes(1);

    // Standalone binding.assertCurrent() still executes plugin.assertCurrent().
    assertPlugin.mockClear();
    binding.assertCurrent();
    expect(assertPlugin).toHaveBeenCalledTimes(1);

    // Binding-local checks (viewer expiry, session deletion) and plugin revocation all fail closed.
    viewerCurrent = false;
    await expect(host.assertViewAuthorized('renderer:1', 'page-1', doc.viewId)).rejects.toThrow('VIEWER_EXPIRED');
    viewerCurrent = true;
    pluginRevoked = true;
    await expect(host.assertViewAuthorized('renderer:1', 'page-1', doc.viewId)).rejects.toThrow('MCP_APP_SERVER_CHANGED');
    pluginRevoked = false;
    pagePermissionSessionChanged('page-1', { status: 'deleted' });
    await expect(host.assertViewAuthorized('renderer:1', 'page-1', doc.viewId)).rejects.toThrow('MCP_APP_SESSION_UNAVAILABLE');
  } finally {
    await host.reset();
    registry.entry.config = savedConfig;
    sqlite.close();
  }
});

/*
 * 测试价值（PR #12731 复审 6112492274：自定义 Git 市场卸载后换实际仓库重装不得接管旧任务页）
 * - 生产入口与可观察结果：resolvePluginSessionInstallationKey + requirePluginSessionView + bindPluginSessionPage +
 *   createPluginTaskService(createPage / updatePage / withUninstall) + SQLite worker(openPluginPageSession /
 *   updatePluginPageSession / clearPluginPageActivity)；断言同源更新仍可打开与更新旧页，换实际仓库重装及旧无证回执
 *   均拒绝打开（MCP_APP_PLUGIN_UNINSTALLED）且拒绝更新（TASK_NOT_FOUND / MCP_APP_SOURCE_UNAVAILABLE）。
 * - Bug／规则依据：PR #12731 维护者复审 6112492274（#14008 合入后，普通卸载保留 createPage 回执，原实现只按配置
 *   sourceKey 绑定，导致同一自定义 Git 市场配置改指实际仓库 B 并重装后 B 可接管 A 的旧任务页）。
 * - 现有覆盖缺口：上方用例把 getPluginSessionInstallationKey mock 成固定字符串，不经过真实账本 sourceIdBinding、
 *   真实 GhostManager 卸载／重装／同源更新与真实 SQLite createPage／updatePage 校验链。
 * - 最小失败输入：自定义 Git 市场配置 K_cfg → 实际仓库 A 装包建页 → 卸载 → 同一配置 K_cfg 改指实际仓库 B 重装同 ID
 *   同 viewId → B 尝试打开／更新 A 旧页；以及仅含配置 sourceKey 的旧回执配上有／无 sourceIdBinding 的 Git 安装。
 * - tier：unit（内存 SQLite inline worker + 临时目录 GhostManager／账本／HMAC 密钥，无外网或子进程）。
 * - 实测耗时：~0.3s（测试段 276ms，pnpm --dir apps/desktop exec vitest run src/main/mcp-apps/__tests__/pluginSession.test.ts）。
 */
async function setupCustomGitPageHarness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-plugin-session-git-'));
  tempRoots.push(root);
  const ledger = new PluginMarketLedger(() => path.join(root, 'ledger.v1.json'));
  const sourceIdOf = createMarketSourceIdOf(path.join(root, 'source-id'));
  await sourceIdOf.prepare!();
  const db = await createDbClient({ useInlineWorker: true });
  setCurrentDbClient(db, 'git-page-test');
  for (const table of [schema.sessions, schema.pluginTaskRequests]) {
    const columns = Object.values(getTableColumns(table)).map(column =>
      column.name + (column.name === 'id' ? ' TEXT PRIMARY KEY' : ''));
    await db.exec('CREATE TABLE ' + getTableName(table) + ' (' + columns.join(', ') + ')');
  }
  const taskStore = createPluginTaskStore(db);
  const manager = new GhostManager({
    getRootDir: () => path.join(root, 'ghosts'),
    getStateDir: () => path.join(root, 'approval'),
    onUninstallSourceState: async () => {},
    onArchiveSourceState: (from, to) => taskStore.relocatePlugin(from, to),
    sourcesForInstance: (record, receipt) => ({
      installationSource: projectPluginInstallationSource(
        record,
        receipt,
        ledger.lookupInstallationForAuthorization({ ghostId: record.ghostId, namespace: record.namespace }),
      ),
    }),
  });
  const readInstalledRawSha = (dir: string) => {
    const snapshot = readInstalledGhostManifestSnapshot(dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
    return snapshot.ok ? snapshot.snapshot.rawManifestSha256 : null;
  };
  registry.manager = manager;
  registry.getKey = (ghost) =>
    resolvePluginSessionInstallationKey(
      ghost,
      (target) => ledger.lookupInstallationForAuthorization(target),
      readInstalledRawSha,
    );
  registry.getCleanupKey = (ghost) =>
    resolvePluginSessionCleanupKey(
      ghost,
      (target) => ledger.lookupInstallationForAuthorization(target),
      readInstalledRawSha,
    );

  const ownerSnapshot = { client: db } as unknown as CurrentDbClientSnapshot;
  const service = createPluginTaskService({
    store: taskStore,
    assertCurrent: () => {},
    assertAuthorized: () => {},
    readPermissionMode: () => undefined,
    readModelPreference: () => ({}),
    resolveRoute: async () => ({ agentKind: 'cc', providerId: 'p', model: 'm', effort: 'medium', fastMode: false }),
    createSession: async () => {},
    readSession: async () => null,
    readLiveSession: () => undefined,
    dispatch: async () => ({ ok: true }),
    inspect: async () => ({ execution: null, pending: [] }),
    cancel: async () => 'stale',
    resolvePage: (pluginId, viewId) => {
      const entry = requirePluginSessionView(pluginId, viewId);
      return { viewId, name: entry.entry.config.plugin!.title, sourceKey: entry.sourceKey };
    },
    readPage: async (taskId) => {
      const row = await db.queryOne<{ title: string; status: 'active' | 'archived' | 'deleted' }>(
        "SELECT title,status FROM sessions WHERE id=? AND source='plugin-page'", [taskId],
      );
      return row && row.status !== 'deleted' ? { taskId, title: row.title, status: row.status } : null;
    },
    createPage: (receipt, title, assertCurrent) => openPluginPageSession(db, receipt, title, assertCurrent),
    updatePage: async (taskId, { unread: _unread, ...patch }, assertCurrent, owner) => {
      await updatePluginPageSession(db, taskId, patch, assertCurrent, owner);
    },
    clearPageActivity: async (pluginId, sourceKey) => {
      await clearPluginPageActivity(db, pluginId, sourceKey);
    },
    clearArchivedPageActivity: async (archivePluginId) => {
      await clearArchivedPluginPageActivity(db, archivePluginId);
    },
  });

  const pluginId = 'custom:team:alpha';
  const configSourceKey = marketSourceKey({
    type: 'git',
    url: 'https://origin.example.test/team/market.git',
    ref: 'main',
    sparsePaths: [],
  });
  const installFromRepo = async (opts: {
    version: string;
    actualUrl: string | null;
    updateExisting?: boolean;
    omitBinding?: boolean;
    sourceStateArchiveId?: string;
    beforePackageCommit?: () => undefined;
    asLocalReplacement?: boolean;
  }) => {
    const pkg = await writeTestCindyPackage(path.join(root, `alpha-${opts.version}-${Math.random().toString(16).slice(2)}.cindy`), {
      schemaVersion: 2,
      id: 'alpha',
      name: 'Alpha',
      version: opts.version,
      kind: 'chip',
      entry: 'main.js',
      slots: ['tool'],
      tools: [{ name: 'do_thing', description: 'do' }],
    });
    const existing = manager.list().find((g) => g.manifest.id === 'alpha');
    const result = opts.updateExisting && existing
      ? await manager.update(pkg, {
        namespace: null,
        expectedInstalledApproval: ghostInstallApprovalToken(existing.approval),
        ...(opts.sourceStateArchiveId ? { sourceStateArchiveId: opts.sourceStateArchiveId } : {}),
        ...(opts.beforePackageCommit ? { beforePackageCommit: opts.beforePackageCommit } : {}),
        ...(opts.asLocalReplacement ? { installOrigin: 'manual' as const } : {}),
      })
      : await manager.install(pkg, { namespace: null, registrySource: 'market', pluginId });
    if ('rejection' in result) throw new Error(`install failed: ${result.rejection.reason}`);
    const manifestSnap = readInstalledGhostManifestSnapshot(result.ghost.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
    if (!manifestSnap.ok) throw new Error('unreadable installed manifest');
    const addr = opts.actualUrl ? pluginMarketFetchAddress(opts.actualUrl) : null;
    const sourceId = addr ? sourceIdOf({ kind: 'git', sourceKey: configSourceKey, address: addr }) : null;
    const keyId = sourceIdOf.keyId();
    const writtenRecord: PluginMarketInstallationRecord = {
      pluginId,
      ghostId: 'alpha',
      releaseId: `custom:team:alpha:${opts.version}`,
      version: opts.version,
      sha256: 'custom-unverified',
      scope: 'public',
      organizationId: null,
      namespace: null,
      source: 'git-market',
      installed: true,
      updatedAt: '2026-11-30T12:00:00.000Z',
      sourceKey: configSourceKey,
      rawManifestSha256: manifestSnap.snapshot.rawManifestSha256,
      ...(!opts.omitBinding && sourceId && keyId
        ? {
            sourceIdBinding: {
              sourceId,
              sourceKey: configSourceKey,
              rawManifestSha256: manifestSnap.snapshot.rawManifestSha256,
              keyId,
              ...(result.ghost.approval.state === 'approved'
                ? { approval: ghostInstallApprovalToken(result.ghost.approval) }
                : {}),
            },
          }
        : {}),
    };
    if (!opts.asLocalReplacement) {
      ledger.upsertInstallation(writtenRecord);
    }
    const ghost = manager.findInstalledInstance(installedGhostStoragePart(result.ghost))!;
    if (!opts.asLocalReplacement) {
      expect(ghost.installationSource).toEqual({ kind: 'third-party' });
    }
    return { ghost, instanceId: installedGhostStoragePart(ghost), record: writtenRecord };
  };

  const openPage = (sessionId: string) =>
    bindPluginSessionPage(sessionId, { currentOwner: () => ownerSnapshot, revision: () => 'rev' });

  return { root, db, ledger, manager, taskStore, service, pluginId, configSourceKey, installFromRepo, openPage };
}

it('keeps custom Git task pages working across same-source updates, but blocks takeover after uninstall and reinstall from another actual repository', async () => {
  const h = await setupCustomGitPageHarness();
  try {
    // 1. Install A v1 from actual repo A and create a task page.
    const a1 = await h.installFromRepo({ version: '1.0.0', actualUrl: 'https://repo-a.example.test/team/market.git' });
    const created = await h.service.createPage(a1.instanceId, { requestKey: 'board-1', viewId: 'page', title: 'Repo A Secret' });
    await h.service.updatePage(a1.instanceId, { taskId: created.taskId, phase: 'running' });
    const openedA1 = await h.openPage(created.taskId);
    expect(openedA1.projectContext?.({})).toMatchObject({
      source: { instanceId: a1.instanceId, viewId: 'page', sessionId: created.taskId },
      context: { sessionId: created.taskId, task: { title: 'Repo A Secret', status: 'active' } },
    });

    // 2. Same-source update (repo A v1 -> v2): existing page must still open and accept updates.
    const a2 = await h.installFromRepo({
      version: '2.0.0',
      actualUrl: 'https://repo-a.example.test/team/market.git',
      updateExisting: true,
    });
    expect(a2.instanceId).toBe(a1.instanceId);
    const openedA2 = await h.openPage(created.taskId);
    expect(openedA2.projectContext?.({})).toMatchObject({
      context: { sessionId: created.taskId, task: { title: 'Repo A Secret', status: 'active' } },
    });
    await h.service.updatePage(a2.instanceId, { taskId: created.taskId, title: 'Updated by A v2', phase: 'running' });

    // 3. Ordinary uninstall of A: retains createPage receipt and clears activity phase.
    const a2Key = registry.getKey!(a2.ghost);
    expect(a2Key).toBeTruthy();
    await h.service.withUninstall(a2.instanceId, async () => {
      const removed = await h.manager.uninstall(installedGhostPhysicalRelId(a2.ghost), { cleanupPrivateState: true });
      if ('rejection' in removed) throw new Error(removed.rejection.reason);
    }, a2Key);
    h.ledger.markRemovedRecord(a2.record, null);
    const receiptAfterUninstall = await h.db.queryOne<{ payload: string }>(
      "SELECT payload FROM plugin_task_requests WHERE id = ? AND operation = 'createPage'", [created.taskId],
    );
    expect(JSON.parse(receiptAfterUninstall!.payload).phase).toBe('idle');

    // 4. Same market config now resolves to actual repo B; reinstall with same ghostId, pluginId, instanceId and viewId.
    const b1 = await h.installFromRepo({ version: '1.0.0', actualUrl: 'https://repo-b.example.test/team/market.git' });
    expect(b1.instanceId).toBe(a1.instanceId);
    expect(b1.record.pluginId).toBe(a1.record.pluginId);
    expect(b1.record.sourceKey).toBe(a1.record.sourceKey);
    expect(b1.record.sourceIdBinding?.sourceId).not.toBe(a1.record.sourceIdBinding?.sourceId);

    // 5. B must not open A's old page, must not update it, and must not replay A's createPage requestKey.
    await expect(h.openPage(created.taskId)).rejects.toThrow('MCP_APP_PLUGIN_UNINSTALLED');
    await expect(h.service.updatePage(b1.instanceId, { taskId: created.taskId, title: 'Hijacked by B', phase: 'running' }))
      .rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
    await expect(h.service.createPage(b1.instanceId, { requestKey: 'board-1', viewId: 'page', title: 'Repo A Secret' }))
      .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    const sessionRow = await h.db.queryOne<{ title: string; status: string }>(
      'SELECT title, status FROM sessions WHERE id = ?', [created.taskId],
    );
    expect(sessionRow).toEqual({ title: 'Updated by A v2', status: 'active' });
  } finally {
    clearCurrentDbClient();
    await h.db.dispose();
  }
});

it('never re-grants access to a legacy custom Git page receipt lacking actual-source proof, even when config sourceKey matches', async () => {
  const h = await setupCustomGitPageHarness();
  try {
    const installed = await h.installFromRepo({ version: '1.0.0', actualUrl: 'https://repo-b.example.test/team/market.git' });
    const legacyTaskId = 'legacy-git-page';
    const legacySourceKey = JSON.stringify(['market', null, h.pluginId, h.configSourceKey]);
    await h.db.exec(
      "INSERT INTO sessions (id, title, status, source) VALUES (?, 'Legacy Title', 'active', 'plugin-page')",
      [legacyTaskId],
    );
    await h.db.exec(
      "INSERT INTO plugin_task_requests (id, plugin_id, operation, target_id, request_key, fingerprint, payload, revision, created_at) VALUES (?, ?, 'createPage', '', 'legacy-key', 'fp', ?, 0, 1)",
      [legacyTaskId, installed.instanceId, JSON.stringify({ viewId: 'page', name: 'Alpha', sourceKey: legacySourceKey })],
    );

    // Case 1: current install has verified sourceIdBinding -> must not match legacy config-only receipt.
    await expect(h.openPage(legacyTaskId)).rejects.toThrow('MCP_APP_PLUGIN_UNINSTALLED');
    await expect(h.service.updatePage(installed.instanceId, { taskId: legacyTaskId, title: 'Hijacked' }))
      .rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });

    // Case 2a: legitimate unverified install (no sourceIdBinding) binds to the per-install revision key,
    // so legacy config-only receipts still fail open/update.
    const noBinding = { ...installed.record };
    delete noBinding.sourceIdBinding;
    h.ledger.upsertInstallation(noBinding);
    await expect(h.openPage(legacyTaskId)).rejects.toThrow('MCP_APP_PLUGIN_UNINSTALLED');
    await expect(h.service.updatePage(installed.instanceId, { taskId: legacyTaskId, title: 'Hijacked' }))
      .rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });

    // Case 2b: stale, unaligned, or malformed sourceIdBinding fails closed (suspends access).
    const invalidBindingCases: Array<() => void> = [
      () => {
        h.ledger.upsertInstallation({
          ...installed.record,
          sourceIdBinding: { ...installed.record.sourceIdBinding!, rawManifestSha256: 'f'.repeat(64) },
        });
      },
      () => {
        h.ledger.upsertInstallation({
          ...installed.record,
          sourceIdBinding: { ...installed.record.sourceIdBinding!, keyId: 'bad' },
        });
      },
      () => {
        const withoutApproval = { ...installed.record.sourceIdBinding! };
        delete withoutApproval.approval;
        h.ledger.upsertInstallation({ ...installed.record, sourceIdBinding: withoutApproval });
      },
    ];
    for (const mutate of invalidBindingCases) {
      mutate();
      await expect(h.openPage(legacyTaskId)).rejects.toThrow('MCP_APP_PLUGIN_UNINSTALLED');
      await expect(h.service.updatePage(installed.instanceId, { taskId: legacyTaskId, title: 'Hijacked' }))
        .rejects.toThrow('MCP_APP_SOURCE_UNAVAILABLE');
    }

    // Case 3: ledger rawManifestSha256 mismatches installed disk manifest -> fail closed completely.
    h.ledger.upsertInstallation({ ...installed.record, rawManifestSha256: 'e'.repeat(64) });
    await expect(h.openPage(legacyTaskId)).rejects.toThrow('MCP_APP_PLUGIN_UNINSTALLED');
    await expect(h.service.updatePage(installed.instanceId, { taskId: legacyTaskId, title: 'Hijacked' }))
      .rejects.toThrow('MCP_APP_SOURCE_UNAVAILABLE');
    await expect(h.service.createPage(installed.instanceId, { requestKey: 'mismatch-new', viewId: 'page', title: 'New' }))
      .rejects.toThrow('MCP_APP_SOURCE_UNAVAILABLE');
  } finally {
    clearCurrentDbClient();
    await h.db.dispose();
  }
});

/*
 * 测试价值（PR #12731 复审 6113305839 第 1、2 条：无来源证明 Git 安装仍可新建/维护本安装页且重装不继承；旧回执停用/卸载清活动态）
 * - 生产入口与可观察结果：resolvePluginSessionInstallationKey + requirePluginSessionView + bindPluginSessionPage +
 *   createPluginTaskService(createPage / updatePage / clearPageActivity / withUninstall) + clearPluginPageActivity。
 * - Bug／规则依据：PR #12731 复审 6113305839（1. 合法 Git 安装因 includeIf.onbranch 等原因缺省 sourceIdBinding 时此前
 *   createPage 报 MCP_APP_SOURCE_UNAVAILABLE；2. 升级前残留 running/needs-interaction 的旧回执在停用/卸载时按新键清不到）。
 * - 现有覆盖缺口：上方用例未覆盖无 sourceIdBinding 时的建页／重开／更新／重装轮换，以及旧回执在停用与卸载时的清活动态。
 * - 最小失败输入：omitBinding: true 的 Git 安装调 createPage；以及 phase 为 running/needs-interaction 的旧 4 元组回执经
 *   clearPageActivity / withUninstall 清理。
 * - tier：unit（内存 SQLite inline worker + 临时目录 GhostManager／账本，无外网或子进程）。
 */
it('allows an unverified custom Git install to create, reopen and update its own pages, while rotating identity on reinstall', async () => {
  const h = await setupCustomGitPageHarness();
  try {
    // 1. Legitimate Git install whose sourceIdBinding was omitted (e.g. unrelated includeIf.onbranch in git config).
    const a = await h.installFromRepo({ version: '1.0.0', actualUrl: null, omitBinding: true });
    expect(a.record.sourceIdBinding).toBeUndefined();
    const created = await h.service.createPage(a.instanceId, { requestKey: 'unverified-1', viewId: 'page', title: 'First Install Page' });
    const opened = await h.openPage(created.taskId);
    expect(opened.projectContext?.({})).toMatchObject({
      context: { sessionId: created.taskId, task: { title: 'First Install Page', status: 'active' } },
    });
    await h.service.updatePage(a.instanceId, { taskId: created.taskId, title: 'Edited In Same Install', phase: 'running' });

    // Disable + re-enable preserves the persisted approval revision, so the same installation still owns its page.
    await h.manager.setEnabled(installedGhostPhysicalRelId(a.ghost), false);
    await expect(h.openPage(created.taskId)).rejects.toThrow('MCP_APP_PLUGIN_DISABLED');
    await h.manager.setEnabled(installedGhostPhysicalRelId(a.ghost), true);
    const reopened = await h.openPage(created.taskId);
    expect(reopened.projectContext?.({})).toMatchObject({
      context: { sessionId: created.taskId, task: { title: 'Edited In Same Install', status: 'active' } },
    });

    // 2. Uninstall and reinstall (still without sourceIdBinding) -> new install gets a fresh revision and must not inherit old pages.
    const aKey = registry.getKey!(h.manager.findInstalledInstance(a.instanceId)!);
    expect(aKey).toBeTruthy();
    await h.service.withUninstall(a.instanceId, async () => {
      const removed = await h.manager.uninstall(installedGhostPhysicalRelId(a.ghost), { cleanupPrivateState: true });
      if ('rejection' in removed) throw new Error(removed.rejection.reason);
    }, aKey);
    h.ledger.markRemovedRecord(a.record, null);

    const b = await h.installFromRepo({ version: '1.0.0', actualUrl: null, omitBinding: true });
    expect(b.instanceId).toBe(a.instanceId);
    await expect(h.openPage(created.taskId)).rejects.toThrow('MCP_APP_PLUGIN_UNINSTALLED');
    await expect(h.service.updatePage(b.instanceId, { taskId: created.taskId, title: 'Hijacked After Reinstall' }))
      .rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
    await expect(h.service.createPage(b.instanceId, { requestKey: 'unverified-1', viewId: 'page', title: 'First Install Page' }))
      .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });

    // The reinstalled plugin can still create and manage its own brand-new page.
    const ownNew = await h.service.createPage(b.instanceId, { requestKey: 'unverified-2', viewId: 'page', title: 'Fresh Page B' });
    expect((await h.openPage(ownNew.taskId)).projectContext?.({})).toMatchObject({
      context: { sessionId: ownNew.taskId, task: { title: 'Fresh Page B', status: 'active' } },
    });
  } finally {
    clearCurrentDbClient();
    await h.db.dispose();
  }
});

it('clears stale activity on pre-upgrade custom Git page receipts during disable and uninstall without re-granting access', async () => {
  const h = await setupCustomGitPageHarness();
  try {
    const installed = await h.installFromRepo({ version: '1.0.0', actualUrl: 'https://repo-a.example.test/team/market.git' });
    const legacyKey = JSON.stringify(['market', null, h.pluginId, h.configSourceKey]);
    const otherConfigKey = JSON.stringify([
      'market',
      null,
      h.pluginId,
      marketSourceKey({ type: 'git', url: 'https://other.example.test/team/market.git', ref: 'main', sparsePaths: [] }),
    ]);
    const seedLegacy = async (id: string, phase: 'running' | 'needs-interaction', sourceKey: string) => {
      await h.db.exec("INSERT INTO sessions (id, title, status, source) VALUES (?, ?, 'active', 'plugin-page')", [id, id]);
      await h.db.exec(
        "INSERT INTO plugin_task_requests (id, plugin_id, operation, target_id, request_key, fingerprint, payload, revision, created_at) VALUES (?, ?, 'createPage', '', ?, ?, ?, 0, 1)",
        [id, installed.instanceId, `req-${id}`, `fp-${id}`, JSON.stringify({ viewId: 'page', name: 'Alpha', sourceKey, phase })],
      );
    };
    const readPhase = async (id: string) => {
      const row = await h.db.queryOne<{ payload: string }>(
        "SELECT payload FROM plugin_task_requests WHERE id = ? AND operation = 'createPage'", [id],
      );
      return JSON.parse(row!.payload).phase as string;
    };

    await seedLegacy('legacy-running', 'running', legacyKey);
    await seedLegacy('legacy-waiting', 'needs-interaction', legacyKey);
    await seedLegacy('other-config', 'running', otherConfigKey);

    // 1. Disable path (clearPageActivity with the current post-upgrade key) clears legacy receipts to idle.
    const currentKey = registry.getKey!(installed.ghost)!;
    expect(currentKey).not.toBe(legacyKey);
    await h.service.clearPageActivity(installed.instanceId, currentKey);
    expect(await readPhase('legacy-running')).toBe('idle');
    expect(await readPhase('legacy-waiting')).toBe('idle');
    expect(await readPhase('other-config')).toBe('running');
    // Access restrictions remain enforced on the legacy receipts.
    await expect(h.openPage('legacy-running')).rejects.toThrow('MCP_APP_PLUGIN_UNINSTALLED');
    await expect(h.service.updatePage(installed.instanceId, { taskId: 'legacy-running', title: 'Hijacked' }))
      .rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });

    // 2. Uninstall path (also tested with an unverified Git install lacking sourceIdBinding) clears legacy receipts to idle.
    await h.db.exec("UPDATE plugin_task_requests SET payload = json_set(payload, '$.phase', 'needs-interaction') WHERE id = 'legacy-waiting'");
    const noBinding = { ...installed.record };
    delete noBinding.sourceIdBinding;
    h.ledger.upsertInstallation(noBinding);
    const unverifiedKey = registry.getKey!(installed.ghost)!;
    expect(unverifiedKey).toBeTruthy();
    expect(unverifiedKey).not.toBe(legacyKey);
    await h.service.withUninstall(installed.instanceId, async () => {
      const removed = await h.manager.uninstall(installedGhostPhysicalRelId(installed.ghost), { cleanupPrivateState: true });
      if ('rejection' in removed) throw new Error(removed.rejection.reason);
    }, unverifiedKey);
    expect(await readPhase('legacy-waiting')).toBe('idle');
    expect(await readPhase('other-config')).toBe('running');
  } finally {
    clearCurrentDbClient();
    await h.db.dispose();
  }
});

/*
 * 测试价值（PR #12731 复审 6113785068：无来源证明自定义 Git 原位更新轮换批准修订后，旧键页面不得残留活动态）
 * - 生产入口与可观察结果：GhostManager.install / GhostManager.update（原位更新）+ resolvePluginSessionInstallationKey +
 *   clearStalePluginPageActivityOnKeyChange + createPluginTaskService(createPage / updatePage / clearPageActivity) +
 *   clearPluginPageActivity + bindPluginSessionPage。
 * - Bug／规则依据：PR #12731 复审 6113785068（v1、v2 均无 sourceIdBinding 时，原位更新会轮换 approval.revision，
 *   旧页归属键失效但未被清理，且后续按 v2 键停用/卸载也清不到 v1 修订键的 running/needs-interaction 行）。
 * - 现有覆盖缺口：既有测试只覆盖停用与卸载后重装，未走真实 GhostManager.update 的 v1 → v2 原位更新。
 * - 最小失败输入：omitBinding: true 的 v1 建页并置为 running/needs-interaction，经真实 GhostManager.update 原位更新到 v2。
 * - tier：unit（内存 SQLite inline worker + 临时目录 GhostManager／账本，无外网或子进程）。
 */
it('clears stale activity when an unverified custom Git in-place update rotates approval revision while preserving verified same-source updates', async () => {
  const h = await setupCustomGitPageHarness();
  try {
    const readPhase = async (id: string) => {
      const row = await h.db.queryOne<{ payload: string }>(
        "SELECT payload FROM plugin_task_requests WHERE id = ? AND operation = 'createPage'", [id],
      );
      return JSON.parse(row!.payload).phase as string;
    };

    // 1. Unverified Git v1 creates pages with active phases.
    const v1 = await h.installFromRepo({ version: '1.0.0', actualUrl: null, omitBinding: true });
    expect(v1.ghost.approval.state).toBe('approved');
    const v1Key = registry.getKey!(v1.ghost)!;
    const runningPage = await h.service.createPage(v1.instanceId, { requestKey: 'inplace-1', viewId: 'page', title: 'V1 Running' });
    await h.service.updatePage(v1.instanceId, { taskId: runningPage.taskId, phase: 'running' });
    const waitingPage = await h.service.createPage(v1.instanceId, { requestKey: 'inplace-2', viewId: 'page', title: 'V1 Waiting' });
    await h.service.updatePage(v1.instanceId, { taskId: waitingPage.taskId, phase: 'needs-interaction' });

    // Seed an unrelated custom Git config's active page under the same storagePart to verify isolation.
    const otherConfigKey = JSON.stringify([
      'market-installation',
      null,
      h.pluginId,
      marketSourceKey({ type: 'git', url: 'https://other.example.test/team/market.git', ref: 'main', sparsePaths: [] }),
      'other-rev',
    ]);
    await h.db.exec("INSERT INTO sessions (id, title, status, source) VALUES ('other-inplace', 'Other', 'active', 'plugin-page')");
    await h.db.exec(
      "INSERT INTO plugin_task_requests (id, plugin_id, operation, target_id, request_key, fingerprint, payload, revision, created_at) VALUES ('other-inplace', ?, 'createPage', '', 'req-other-inplace', 'fp-other', ?, 0, 1)",
      [v1.instanceId, JSON.stringify({ viewId: 'page', name: 'Alpha', sourceKey: otherConfigKey, phase: 'running' })],
    );

    // 2. Real GhostManager in-place update v1 -> v2 (both unverified): approval.revision rotates.
    const v2 = await h.installFromRepo({ version: '2.0.0', actualUrl: null, updateExisting: true, omitBinding: true });
    expect(v2.instanceId).toBe(v1.instanceId);
    expect(v2.ghost.approval.state).toBe('approved');
    if (v1.ghost.approval.state !== 'approved' || v2.ghost.approval.state !== 'approved') throw new Error('expected approved');
    expect(v2.ghost.approval.revision).not.toBe(v1.ghost.approval.revision);
    const v2Key = registry.getKey!(v2.ghost)!;
    expect(v2Key).not.toBe(v1Key);

    // 2a. Host post-update cleanup clears superseded v1 active pages to idle immediately on key change.
    const clearedOnUpdate = await clearStalePluginPageActivityOnKeyChange(
      { pluginId: v1.instanceId, sourceKey: v1Key },
      { pluginId: v2.instanceId, sourceKey: v2Key },
      (pluginId, sourceKey) => h.service.clearPageActivity(pluginId, sourceKey),
    );
    expect(clearedOnUpdate).toBe(true);
    expect(await readPhase(runningPage.taskId)).toBe('idle');
    expect(await readPhase(waitingPage.taskId)).toBe('idle');
    expect(await readPhase('other-inplace')).toBe('running');

    // 2b. Crash-safe fallback: even if update cleanup were missed, disable/uninstall with v2's rotated key clears v1 rows.
    await h.db.exec("UPDATE plugin_task_requests SET payload = json_set(payload, '$.phase', 'running') WHERE id = ?", [runningPage.taskId]);
    await h.db.exec("UPDATE plugin_task_requests SET payload = json_set(payload, '$.phase', 'needs-interaction') WHERE id = ?", [waitingPage.taskId]);
    await h.service.clearPageActivity(v2.instanceId, v2Key);
    expect(await readPhase(runningPage.taskId)).toBe('idle');
    expect(await readPhase(waitingPage.taskId)).toBe('idle');
    expect(await readPhase('other-inplace')).toBe('running');

    // Old v1 pages remain inaccessible after in-place revision rotation; v2 can create and update its own page.
    await expect(h.openPage(runningPage.taskId)).rejects.toThrow('MCP_APP_PLUGIN_UNINSTALLED');
    await expect(h.service.updatePage(v2.instanceId, { taskId: runningPage.taskId, title: 'Hijacked' }))
      .rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
    await expect(h.service.createPage(v2.instanceId, { requestKey: 'inplace-1', viewId: 'page', title: 'V1 Running' }))
      .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    const v2Page = await h.service.createPage(v2.instanceId, { requestKey: 'inplace-3', viewId: 'page', title: 'V2 Page' });
    await h.service.updatePage(v2.instanceId, { taskId: v2Page.taskId, phase: 'running' });
    expect(await readPhase(v2Page.taskId)).toBe('running');

    // 3. Verified same-source in-place update keeps the exact same key and preserves active pages.
    const verifiedV1 = await h.installFromRepo({
      version: '3.0.0',
      actualUrl: 'https://repo-a.example.test/team/market.git',
      updateExisting: true,
    });
    const verifiedV1Key = registry.getKey!(verifiedV1.ghost)!;
    // Switching from unverified v2 -> verified v3 also clears v2's superseded active page.
    expect(await clearStalePluginPageActivityOnKeyChange(
      { pluginId: v2.instanceId, sourceKey: v2Key },
      { pluginId: verifiedV1.instanceId, sourceKey: verifiedV1Key },
      (pluginId, sourceKey) => h.service.clearPageActivity(pluginId, sourceKey),
    )).toBe(true);
    expect(await readPhase(v2Page.taskId)).toBe('idle');

    const verifiedPage = await h.service.createPage(verifiedV1.instanceId, { requestKey: 'verified-inplace', viewId: 'page', title: 'Verified Active' });
    await h.service.updatePage(verifiedV1.instanceId, { taskId: verifiedPage.taskId, phase: 'running' });
    const verifiedV2 = await h.installFromRepo({
      version: '3.1.0',
      actualUrl: 'https://repo-a.example.test/team/market.git',
      updateExisting: true,
    });
    const verifiedV2Key = registry.getKey!(verifiedV2.ghost)!;
    expect(verifiedV2Key).toBe(verifiedV1Key);
    expect(await clearStalePluginPageActivityOnKeyChange(
      { pluginId: verifiedV1.instanceId, sourceKey: verifiedV1Key },
      { pluginId: verifiedV2.instanceId, sourceKey: verifiedV2Key },
      (pluginId, sourceKey) => h.service.clearPageActivity(pluginId, sourceKey),
    )).toBe(false);
    expect(await readPhase(verifiedPage.taskId)).toBe('running');
    expect((await h.openPage(verifiedPage.taskId)).projectContext?.({})).toMatchObject({
      context: { sessionId: verifiedPage.taskId, task: { title: 'Verified Active', status: 'active' } },
    });
  } finally {
    clearCurrentDbClient();
    await h.db.dispose();
  }
});

/*
 * 测试价值（PR #12731 复审 6114148618：确认换源归档后必须按本次归档实例键清理旧页活动，回滚须保留原活动）
 * - 生产入口与可观察结果：GhostManager.update(sourceStateArchiveId + onArchiveSourceState -> relocatePlugin) +
 *   clearStalePluginPageActivityOnKeyChange + clearPluginPageActivity + PLUGIN_SESSION_SOURCE_SQL（列表投影）+
 *   bindPluginSessionPage。
 * - Bug／规则依据：PR #12731 复审 6114148618（换源事务把 A 的 createPage 回执移到归档实例，提交后清理此前仍查更新前
 *   物理实例键，导致归档旧页在任务列表中残留 running/needs-interaction；本地包替换市场来源同路径）。
 * - 现有覆盖缺口：既有测试只覆盖同配置无归档原位更新与卸载重装，未覆盖 sourceStateArchiveId 归档迁移与回滚。
 * - 最小失败输入：A 建页置为 running/needs-interaction，确认换源到 B（归档至 archiveId），检查列表投影 phase。
 * - tier：unit（内存 SQLite inline worker + 临时目录 GhostManager／账本，无外网或子进程）。
 */
it('clears archived plugin page activity on confirmed source change and local replacement while preserving activity on rollback', async () => {
  const h = await setupCustomGitPageHarness();
  try {
    const projectPage = async (sessionId: string) => {
      const [row] = await h.db.drizzle
        .select({ pluginSessionJson: PLUGIN_SESSION_SOURCE_SQL })
        .from(schema.sessions)
        .where(eq(schema.sessions.id, sessionId));
      return row?.pluginSessionJson ? JSON.parse(row.pluginSessionJson) as { instanceId: string; phase: string } : null;
    };

    // 1. Install repo A and create active pages (running & needs-interaction).
    const a = await h.installFromRepo({ version: '1.0.0', actualUrl: 'https://repo-a.example.test/team/market.git' });
    const aKey = registry.getKey!(a.ghost)!;
    const runningPage = await h.service.createPage(a.instanceId, { requestKey: 'swap-1', viewId: 'page', title: 'Repo A Running' });
    await h.service.updatePage(a.instanceId, { taskId: runningPage.taskId, phase: 'running' });
    const waitingPage = await h.service.createPage(a.instanceId, { requestKey: 'swap-2', viewId: 'page', title: 'Repo A Waiting' });
    await h.service.updatePage(a.instanceId, { taskId: waitingPage.taskId, phase: 'needs-interaction' });
    expect(await projectPage(runningPage.taskId)).toMatchObject({ instanceId: a.instanceId, phase: 'running' });

    // 2. Rollback during source-change update must relocate rows back to A and preserve A's active phases.
    const rollbackArchiveId = '_ns__cindy-archive-00000000-0000-4000-8000-000000000011__alpha';
    await expect(h.installFromRepo({
      version: '2.0.0',
      actualUrl: 'https://repo-b.example.test/team/market.git',
      updateExisting: true,
      sourceStateArchiveId: rollbackArchiveId,
      beforePackageCommit: () => { throw new Error('simulated commit failure'); },
    })).rejects.toThrow('simulated commit failure');
    expect(await projectPage(runningPage.taskId)).toMatchObject({ instanceId: a.instanceId, phase: 'running' });
    expect(await projectPage(waitingPage.taskId)).toMatchObject({ instanceId: a.instanceId, phase: 'needs-interaction' });
    expect((await h.openPage(runningPage.taskId)).projectContext?.({})).toMatchObject({
      context: { sessionId: runningPage.taskId, task: { title: 'Repo A Running', status: 'active' } },
    });

    // 3. Confirmed source-change update A -> B archives A's receipts to archiveId; post-commit cleanup clears them to idle.
    const swapArchiveId = '_ns__cindy-archive-00000000-0000-4000-8000-000000000012__alpha';
    const b = await h.installFromRepo({
      version: '2.0.0',
      actualUrl: 'https://repo-b.example.test/team/market.git',
      updateExisting: true,
      sourceStateArchiveId: swapArchiveId,
    });
    const bKey = registry.getKey!(b.ghost)!;
    expect(b.instanceId).toBe(a.instanceId);
    expect(bKey).not.toBe(aKey);
    // Before post-commit cleanup runs, rows were archived under swapArchiveId with their original active phase.
    expect(await projectPage(runningPage.taskId)).toMatchObject({ instanceId: swapArchiveId, phase: 'running' });

    const clearedSwap = await clearStalePluginPageActivityOnKeyChange(
      { pluginId: a.instanceId, sourceKey: aKey, archivedPluginId: swapArchiveId },
      { pluginId: b.instanceId, sourceKey: bKey },
      (pluginId, sourceKey) => h.service.clearPageActivity(pluginId, sourceKey),
    );
    expect(clearedSwap).toBe(true);
    expect(await projectPage(runningPage.taskId)).toMatchObject({ instanceId: swapArchiveId, phase: 'idle' });
    expect(await projectPage(waitingPage.taskId)).toMatchObject({ instanceId: swapArchiveId, phase: 'idle' });
    await expect(h.openPage(runningPage.taskId)).rejects.toThrow('MCP_APP_PLUGIN_UNINSTALLED');
    await expect(h.service.updatePage(b.instanceId, { taskId: runningPage.taskId, title: 'Hijacked B' }))
      .rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });

    // 4. Local package replacing market source B uses the same archive path and clears B's archived page activity.
    const bPage = await h.service.createPage(b.instanceId, { requestKey: 'swap-3', viewId: 'page', title: 'Repo B Running' });
    await h.service.updatePage(b.instanceId, { taskId: bPage.taskId, phase: 'running' });
    const localArchiveId = '_ns__cindy-archive-00000000-0000-4000-8000-000000000013__alpha';
    h.ledger.markRemovedRecord(b.record, null);
    const localReplacement = await h.installFromRepo({
      version: '3.0.0',
      actualUrl: null,
      updateExisting: true,
      sourceStateArchiveId: localArchiveId,
      asLocalReplacement: true,
    });
    const localKey = registry.getKey!(localReplacement.ghost)!;
    const clearedLocal = await clearStalePluginPageActivityOnKeyChange(
      { pluginId: b.instanceId, sourceKey: bKey, archivedPluginId: localArchiveId },
      { pluginId: localReplacement.instanceId, sourceKey: localKey },
      (pluginId, sourceKey) => h.service.clearPageActivity(pluginId, sourceKey),
    );
    expect(clearedLocal).toBe(true);
    expect(await projectPage(bPage.taskId)).toMatchObject({ instanceId: localArchiveId, phase: 'idle' });
    await expect(h.openPage(bPage.taskId)).rejects.toThrow('MCP_APP_PLUGIN_UNINSTALLED');
  } finally {
    clearCurrentDbClient();
    await h.db.dispose();
  }
});

/*
 * 测试价值（PR #12731 复审 6114402626：走真实市场更新入口，包提交后账本写失败或进程中断时，归档旧页清理仍可重试并在重启后幂等收敛）
 * - 生产入口与可观察结果：installOrUpdateMarketGhostPackageLocked（生产函数）+ GhostManager.update /
 *   retryInterruptedMutationsAfterDbReady + onArchiveSourceState + onCommittedSourceArchive +
 *   clearArchivedPluginPageActivity + PLUGIN_SESSION_SOURCE_SQL。
 * - Bug／规则依据：PR #12731 复审（包提交与回执归档完成后、afterCommitInLock 写账本报错或该窗口进程退出会跳过清理，
 *   旧事务记录已在包提交时清除，重启后也无法补清，导致归档旧页在任务列表残留 running/needs-interaction）。
 * - 现有覆盖缺口：上方用例未走生产 installOrUpdateMarketGhostPackageLocked 入口，也未覆盖包落位后账本写失败与重启恢复。
 * - 最小失败输入：经 installOrUpdateMarketGhostPackageLocked 换源更新，注入 afterCommitInLock 抛错及清理中断后重启。
 * - tier：unit（内存 SQLite inline worker + 临时目录真实 GhostManager 持久化收据与事务日志，无外网或子进程）。
 */
it('converges archived page activity to idle across post-commit ledger write failure and restart via the production market entry while keeping pre-commit rollback intact', async () => {
  const h = await setupCustomGitPageHarness();
  try {
    const projectPage = async (sessionId: string) => {
      const [row] = await h.db.drizzle
        .select({ pluginSessionJson: PLUGIN_SESSION_SOURCE_SQL })
        .from(schema.sessions)
        .where(eq(schema.sessions.id, sessionId));
      return row?.pluginSessionJson ? JSON.parse(row.pluginSessionJson) as { instanceId: string; phase: string } : null;
    };

    // Use a real GhostManager with controllable onCommittedSourceArchive to test:
    // (a) pre-commit rollback never triggers archive cleanup,
    // (b) post-commit cleanup interruption + ledger write failure retains the durable journal,
    // (c) restart recovery retries onCommittedSourceArchive idempotently only for committed archives.
    let failArchiveCleanup = false;
    let committedArchiveCalls = 0;
    const makeManager = () => new GhostManager({
      getRootDir: () => path.join(h.root, 'ghosts'),
      getStateDir: () => path.join(h.root, 'approval'),
      onUninstallSourceState: async () => {},
      onArchiveSourceState: (from, to) => h.taskStore.relocatePlugin(from, to),
      onCommittedSourceArchive: async (archivePart) => {
        committedArchiveCalls += 1;
        if (failArchiveCleanup) throw new Error('db unavailable during post-commit archive cleanup');
        await h.service.clearArchivedPageActivity(archivePart);
      },
      sourcesForInstance: (record, receipt) => ({
        installationSource: projectPluginInstallationSource(
          record,
          receipt,
          h.ledger.lookupInstallationForAuthorization({ ghostId: record.ghostId, namespace: record.namespace }),
        ),
      }),
    });
    const manager = makeManager();
    registry.manager = manager;

    // 1. Install repo A and create active pages.
    const pkgA = await writeTestCindyPackage(path.join(h.root, 'alpha-a-1.0.0.cindy'), {
      schemaVersion: 2,
      id: 'alpha',
      name: 'Alpha',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      slots: ['tool'],
      tools: [{ name: 'do_thing', description: 'do' }],
    });
    const installA = await manager.install(pkgA, { namespace: null, registrySource: 'market', pluginId: h.pluginId });
    if ('rejection' in installA) throw new Error(installA.rejection.reason);
    const snapA = readInstalledGhostManifestSnapshot(installA.ghost.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
    if (!snapA.ok) throw new Error('unreadable manifest A');
    h.ledger.upsertInstallation({
      pluginId: h.pluginId,
      ghostId: 'alpha',
      releaseId: 'custom:team:alpha:1.0.0',
      version: '1.0.0',
      sha256: 'custom-unverified',
      scope: 'public',
      organizationId: null,
      namespace: null,
      source: 'git-market',
      installed: true,
      updatedAt: '2026-11-30T12:00:00.000Z',
      sourceKey: h.configSourceKey,
      rawManifestSha256: snapA.snapshot.rawManifestSha256,
    });
    const ghostA = manager.findInstalledInstance(installedGhostStoragePart(installA.ghost))!;
    const instanceId = installedGhostStoragePart(ghostA);
    const runningPage = await h.service.createPage(instanceId, { requestKey: 'mkt-1', viewId: 'page', title: 'Market A Running' });
    await h.service.updatePage(instanceId, { taskId: runningPage.taskId, phase: 'running' });
    const waitingPage = await h.service.createPage(instanceId, { requestKey: 'mkt-2', viewId: 'page', title: 'Market A Waiting' });
    await h.service.updatePage(instanceId, { taskId: waitingPage.taskId, phase: 'needs-interaction' });

    const pkgB = await writeTestCindyPackage(path.join(h.root, 'alpha-b-2.0.0.cindy'), {
      schemaVersion: 2,
      id: 'alpha',
      name: 'Alpha',
      version: '2.0.0',
      kind: 'chip',
      entry: 'main.js',
      slots: ['tool'],
      tools: [{ name: 'do_thing', description: 'do' }],
    });
    const inspectedB = await manager.inspect(pkgB);
    if ('rejection' in inspectedB) throw new Error(inspectedB.rejection.reason);

    let nextArchiveId = '_ns__cindy-archive-00000000-0000-4000-8000-000000000098__alpha';
    let postCommitCleanerAvailable = true;
    const buildMarketEntry = createGhostProductionCallbacks<{
      installOrUpdateMarketGhostPackageLocked: (
        cindyFilePath: string,
        expected: Record<string, unknown>,
      ) => Promise<InstalledGhost>;
    }>({ functions: ['installOrUpdateMarketGhostPackageLocked'] });

    const { installOrUpdateMarketGhostPackageLocked } = buildMarketEntry({
      getGhostManager: () => manager,
      blockedInstanceRegistryMarketError: () => null,
      throwIpcError: (code: string, message: string) => { throw Object.assign(new Error(message), { code }); },
      throwInstallError: (rejection: { reason: string }) => { throw new Error(rejection.reason); },
      ghostManifestDigest: () => 'digest',
      rejectReservedPublisherSlug: () => {},
      requireGhostAvailableForActiveSession: () => {},
      hasDeliveryNamespace: (value: { namespace?: string | null }) => value.namespace !== undefined,
      createPluginLogicalIdentity: (namespace: string | null, ghostId: string) => ({ namespace, ghostId }),
      findInstalledGhostByIdentity: (list: InstalledGhost[], identity: { namespace: string | null; ghostId: string }) =>
        list.find((item) => item.manifest.id === identity.ghostId && (item.namespace ?? null) === identity.namespace),
      organizationMarketPlacementError: () => null,
      rejectUnauthorizedTokenBroker: () => {},
      captureGhostMutationOwner: () => ({ owner: 'u1' }),
      beginGhostMutation: () => () => {},
      isSameGhostMutationOwner: () => true,
      assertGhostRelocationIdle: () => {},
      getGhostBrowserExtensionSlot: () => ({ prepareUpdate: async () => () => {} }),
      getGhostRuntime: () => ({ stop: () => {}, resetFuse: () => {} }),
      pluginDeviceSync: { beginMutation: () => () => {} },
      stopGhostNodeRuntimeForUpdate: async () => {},
      stopPluginAppInstance: async () => {},
      getGhostAgentSlot: () => ({ clearGhost: () => {} }),
      getGhostErrandSlot: () => ({ clearGhost: () => {} }),
      getGhostOauthAccountManager: () => ({ prepareAccountsForChangedClients: () => undefined }),
      ghostSourceStateArchiveId: () => nextArchiveId,
      getPluginSessionCleanupKey: (ghost: InstalledGhost) => registry.getCleanupKey!(ghost),
      getPluginSessionInstallationKey: (ghost: InstalledGhost) => registry.getKey!(ghost),
      pluginPageActivityCleaner: async (pluginId: string, sourceKey: string) => {
        if (!postCommitCleanerAvailable) throw new Error('process interrupted before post-commit cleaner');
        await h.service.clearPageActivity(pluginId, sourceKey);
      },
      spawnIfResident: () => {},
      bindPluginUsage: async () => {},
      broadcastGhostsChanged: () => {},
      log: { warn: () => {}, info: () => {}, error: () => {} },
    });

    const consent = await obtainGhostInstallConsent(
      { mode: 'prompt', initiator: 'user', origin: 'custom-market', force: true, freshGrant: true, prompt: async () => true },
      ghostA,
      inspectedB.manifest,
      inspectedB.packageSha256,
    );

    // 2. Pre-commit failure (assertCurrent throws in beforePackageCommit) rolls back archive & preserves A's activity.
    let assertCallCount = 0;
    await expect(installOrUpdateMarketGhostPackageLocked(pkgB, {
      ghostId: 'alpha',
      version: '2.0.0',
      namespace: null,
      sourceChanged: true,
      expectedInstalledApproval: ghostInstallApprovalToken(ghostA.approval),
      consent,
      assertCurrent: () => {
        assertCallCount += 1;
        if (assertCallCount >= 2) throw new Error('aborted before receipt commit');
      },
    })).rejects.toThrow('aborted before receipt commit');
    expect(committedArchiveCalls).toBe(0);
    expect(await projectPage(runningPage.taskId)).toMatchObject({ instanceId, phase: 'running' });
    expect(await projectPage(waitingPage.taskId)).toMatchObject({ instanceId, phase: 'needs-interaction' });

    // 3. Committed source-change update where BOTH post-commit archive cleanup and ledger write fail (interrupt window).
    const committedArchiveId = '_ns__cindy-archive-00000000-0000-4000-8000-000000000099__alpha';
    nextArchiveId = committedArchiveId;
    failArchiveCleanup = true;
    postCommitCleanerAvailable = false;
    await expect(installOrUpdateMarketGhostPackageLocked(pkgB, {
      ghostId: 'alpha',
      version: '2.0.0',
      namespace: null,
      sourceChanged: true,
      expectedInstalledApproval: ghostInstallApprovalToken(ghostA.approval),
      consent,
      afterCommitInLock: async () => { throw new Error('ledger write failed after package commit'); },
    })).rejects.toThrow('ledger write failed after package commit');

    // Durable journal & quarantine stay active because archive cleanup has not yet succeeded.
    expect(manager.hasPendingMutationRecovery()).toBe(true);
    expect(await projectPage(runningPage.taskId)).toMatchObject({ instanceId: committedArchiveId, phase: 'running' });
    expect(await projectPage(waitingPage.taskId)).toMatchObject({ instanceId: committedArchiveId, phase: 'needs-interaction' });

    // 4. Restart while DB/cleaner is still temporarily unavailable -> journal remains retryable; once ready -> converges to idle.
    const restartedBeforeReady = makeManager();
    await restartedBeforeReady.retryInterruptedMutationsAfterDbReady();
    expect(restartedBeforeReady.hasPendingMutationRecovery()).toBe(true);
    expect(await projectPage(runningPage.taskId)).toMatchObject({ instanceId: committedArchiveId, phase: 'running' });

    failArchiveCleanup = false;
    const restarted = makeManager();
    await restarted.retryInterruptedMutationsAfterDbReady();
    expect(restarted.hasPendingMutationRecovery()).toBe(false);
    expect(restarted.findInstalledInstance(instanceId)?.approval.state).toBe('approved');
    expect(await projectPage(runningPage.taskId)).toMatchObject({ instanceId: committedArchiveId, phase: 'idle' });
    expect(await projectPage(waitingPage.taskId)).toMatchObject({ instanceId: committedArchiveId, phase: 'idle' });

    // Idempotent retry on subsequent startup does not fail or alter state.
    await restarted.retryInterruptedMutationsAfterDbReady();
    expect(await projectPage(runningPage.taskId)).toMatchObject({ instanceId: committedArchiveId, phase: 'idle' });
  } finally {
    clearCurrentDbClient();
    await h.db.dispose();
  }
});

/*
 * 测试价值（PR #12731 复审：已核实同源自定义 Git 原位更新在 afterCommitInLock 写账本失败时，不得误清未归档活页活动）
 * - 生产入口与可观察结果：installOrUpdateMarketGhostPackageLocked + GhostManager.update +
 *   resolvePluginSessionInstallationKey + clearStalePluginPageActivityOnKeyChange +
 *   PLUGIN_SESSION_SOURCE_SQL + bindPluginSessionPage。
 * - Bug／规则依据：PR #12731 复审（同源原位更新落盘后 afterCommitInLock 失败导致旧账本摘要与新包暂不一致、
 *   绑定键返回 undefined；catch 兜底与空键比较此前把它误判为键变更，将仍在使用的 running/needs-interaction 清成 idle）。
 * - 现有覆盖缺口：上方用例只覆盖 sourceChanged=true 的归档失败恢复，未覆盖同源原位更新的账本写入失败与补写恢复。
 * - 最小失败输入：带有效 sourceIdBinding 的同源 v1 建页置为 running 与 needs-interaction，经真实市场入口原位更新 v2
 *   并注入 afterCommitInLock 失败，再补写同源 v2 账本记录。
 * - tier：unit（内存 SQLite inline worker + 临时目录真实 GhostManager／账本，无外网或子进程）。
 */
it('preserves running and needs-interaction task page activity when a verified same-source in-place update fails ledger write', async () => {
  const h = await setupCustomGitPageHarness();
  try {
    const projectPage = async (sessionId: string) => {
      const [row] = await h.db.drizzle
        .select({ pluginSessionJson: PLUGIN_SESSION_SOURCE_SQL })
        .from(schema.sessions)
        .where(eq(schema.sessions.id, sessionId));
      return row?.pluginSessionJson ? JSON.parse(row.pluginSessionJson) as { instanceId: string; phase: string } : null;
    };

    // 1. Install verified custom Git repo A v1 and create running & needs-interaction pages.
    const repoAUrl = 'https://repo-a.example.test/team/market.git';
    const v1 = await h.installFromRepo({ version: '1.0.0', actualUrl: repoAUrl });
    expect(v1.record.sourceIdBinding).toBeDefined();
    const v1Key = registry.getKey!(v1.ghost)!;
    const runningPage = await h.service.createPage(v1.instanceId, { requestKey: 'same-src-1', viewId: 'page', title: 'Same Source Running' });
    await h.service.updatePage(v1.instanceId, { taskId: runningPage.taskId, phase: 'running' });
    const waitingPage = await h.service.createPage(v1.instanceId, { requestKey: 'same-src-2', viewId: 'page', title: 'Same Source Waiting' });
    await h.service.updatePage(v1.instanceId, { taskId: waitingPage.taskId, phase: 'needs-interaction' });

    const pkgV2 = await writeTestCindyPackage(path.join(h.root, 'alpha-same-2.0.0.cindy'), {
      schemaVersion: 2,
      id: 'alpha',
      name: 'Alpha',
      version: '2.0.0',
      kind: 'chip',
      entry: 'main.js',
      slots: ['tool'],
      tools: [{ name: 'do_thing', description: 'do' }],
    });
    const inspectedV2 = await h.manager.inspect(pkgV2);
    if ('rejection' in inspectedV2) throw new Error(inspectedV2.rejection.reason);

    const buildMarketEntry = createGhostProductionCallbacks<{
      installOrUpdateMarketGhostPackageLocked: (
        cindyFilePath: string,
        expected: Record<string, unknown>,
      ) => Promise<InstalledGhost>;
    }>({ functions: ['installOrUpdateMarketGhostPackageLocked'] });

    const { installOrUpdateMarketGhostPackageLocked } = buildMarketEntry({
      getGhostManager: () => h.manager,
      blockedInstanceRegistryMarketError: () => null,
      throwIpcError: (code: string, message: string) => { throw Object.assign(new Error(message), { code }); },
      throwInstallError: (rejection: { reason: string }) => { throw new Error(rejection.reason); },
      ghostManifestDigest: () => 'digest',
      rejectReservedPublisherSlug: () => {},
      requireGhostAvailableForActiveSession: () => {},
      hasDeliveryNamespace: (value: { namespace?: string | null }) => value.namespace !== undefined,
      createPluginLogicalIdentity: (namespace: string | null, ghostId: string) => ({ namespace, ghostId }),
      findInstalledGhostByIdentity: (list: InstalledGhost[], identity: { namespace: string | null; ghostId: string }) =>
        list.find((item) => item.manifest.id === identity.ghostId && (item.namespace ?? null) === identity.namespace),
      organizationMarketPlacementError: () => null,
      rejectUnauthorizedTokenBroker: () => {},
      captureGhostMutationOwner: () => ({ owner: 'u1' }),
      beginGhostMutation: () => () => {},
      isSameGhostMutationOwner: () => true,
      assertGhostRelocationIdle: () => {},
      getGhostBrowserExtensionSlot: () => ({ prepareUpdate: async () => () => {} }),
      getGhostRuntime: () => ({ stop: () => {}, resetFuse: () => {} }),
      pluginDeviceSync: { beginMutation: () => () => {} },
      stopGhostNodeRuntimeForUpdate: async () => {},
      stopPluginAppInstance: async () => {},
      getGhostAgentSlot: () => ({ clearGhost: () => {} }),
      getGhostErrandSlot: () => ({ clearGhost: () => {} }),
      getGhostOauthAccountManager: () => ({ prepareAccountsForChangedClients: () => undefined }),
      withActiveOwnerGhostOauthMutationLock: async (_id: string, task: () => unknown) => task(),
      ghostSourceStateArchiveId: () => { throw new Error('unexpected archive on same-source update'); },
      getPluginSessionCleanupKey: (ghost: InstalledGhost) => registry.getCleanupKey!(ghost),
      getPluginSessionInstallationKey: (ghost: InstalledGhost) => registry.getKey!(ghost),
      pluginPageActivityCleaner: (pluginId: string, sourceKey: string) => h.service.clearPageActivity(pluginId, sourceKey),
      spawnIfResident: () => {},
      bindPluginUsage: async () => {},
      broadcastGhostsChanged: () => {},
      log: { warn: () => {}, info: () => {}, error: () => {} },
    });

    const consent = await obtainGhostInstallConsent(
      { mode: 'prompt', initiator: 'user', origin: 'custom-market', force: true, prompt: async () => true },
      v1.ghost,
      inspectedV2.manifest,
      inspectedV2.packageSha256,
    );

    // 2. Same-source in-place update commits package v2 on disk, then ledger write fails in afterCommitInLock.
    await expect(installOrUpdateMarketGhostPackageLocked(pkgV2, {
      ghostId: 'alpha',
      version: '2.0.0',
      namespace: null,
      sourceChanged: false,
      expectedInstalledApproval: ghostInstallApprovalToken(v1.ghost.approval),
      consent,
      afterCommitInLock: async () => { throw new Error('transient ledger write failure'); },
    })).rejects.toThrow('transient ledger write failure');

    // While ledger still has v1's digest, current binding key is temporarily undefined,
    // and direct helper calls must not clear live unarchived pages either.
    const ghostV2 = h.manager.findInstalledInstance(v1.instanceId)!;
    expect(registry.getKey!(ghostV2)).toBeUndefined();
    expect(await clearStalePluginPageActivityOnKeyChange(
      { pluginId: v1.instanceId, sourceKey: v1Key },
      { pluginId: v1.instanceId, sourceKey: undefined },
      (pluginId, sourceKey) => h.service.clearPageActivity(pluginId, sourceKey),
    )).toBe(false);
    expect(await projectPage(runningPage.taskId)).toMatchObject({ instanceId: v1.instanceId, phase: 'running' });
    expect(await projectPage(waitingPage.taskId)).toMatchObject({ instanceId: v1.instanceId, phase: 'needs-interaction' });

    // 3. After backfilling the same-source v2 ledger record, binding key matches v1, old pages reopen, and both phases stay intact.
    const snapV2 = readInstalledGhostManifestSnapshot(ghostV2.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
    if (!snapV2.ok) throw new Error('unreadable v2 manifest');
    h.ledger.upsertInstallation({
      ...v1.record,
      releaseId: 'custom:team:alpha:2.0.0',
      version: '2.0.0',
      rawManifestSha256: snapV2.snapshot.rawManifestSha256,
      sourceIdBinding: {
        ...v1.record.sourceIdBinding!,
        rawManifestSha256: snapV2.snapshot.rawManifestSha256,
        approval: ghostInstallApprovalToken(ghostV2.approval),
      },
    });
    expect(registry.getKey!(ghostV2)).toBe(v1Key);
    expect((await h.openPage(runningPage.taskId)).projectContext?.({})).toMatchObject({
      context: { sessionId: runningPage.taskId, task: { title: 'Same Source Running', status: 'active' } },
    });
    expect((await h.openPage(waitingPage.taskId)).projectContext?.({})).toMatchObject({
      context: { sessionId: waitingPage.taskId, task: { title: 'Same Source Waiting', status: 'active' } },
    });
    expect(await projectPage(runningPage.taskId)).toMatchObject({ instanceId: v1.instanceId, phase: 'running' });
    expect(await projectPage(waitingPage.taskId)).toMatchObject({ instanceId: v1.instanceId, phase: 'needs-interaction' });
  } finally {
    clearCurrentDbClient();
    await h.db.dispose();
  }
});

/*
 * 测试价值（PR #12731 复审 P2：无来源证明自定义 Git 原位更新后若 afterCommitInLock 写账本失败，已因修订号轮换失效的旧页仍须清为 idle）
 * - 生产入口与可观察结果：installOrUpdateMarketGhostPackageLocked + GhostManager.update +
 *   pluginSessionRevisionBinding / clearStalePluginPageActivityOnKeyChange + PLUGIN_SESSION_SOURCE_SQL +
 *   bindPluginSessionPage + createPluginTaskService.updatePage。
 * - Bug／规则依据：PR #12731 复审（无 sourceIdBinding 安装绑定 approval.revision；包提交后 revision 已轮换，
 *   若 afterCommitInLock 写账本失败，相同清单重装或摘要变化后补写账本两种场景下旧页均已不可打开/更新，此前跳过清理导致列表残留活跃）。
 * - 现有覆盖缺口：既有测试只覆盖了已核实同源更新写账本失败保活，未覆盖无来源证明的相同清单重装与摘要变化补写账本两条故障路径。
 * - 最小失败输入：omitBinding: true 的安装建页置为 running/needs-interaction，经真实市场入口原位更新（同摘要/变摘要）并注入 afterCommitInLock 失败。
 * - tier：unit（内存 SQLite inline worker + 临时目录真实 GhostManager／账本，无外网或子进程）。
 */
it.each(['same-manifest', 'changed-manifest'] as const)(
  'clears invalidated revision-bound pages on afterCommitInLock ledger failure for unverified Git in-place update (%s)',
  async (scenario) => {
    const h = await setupCustomGitPageHarness();
    try {
      const projectPage = async (sessionId: string) => {
        const [row] = await h.db.drizzle
          .select({ pluginSessionJson: PLUGIN_SESSION_SOURCE_SQL })
          .from(schema.sessions)
          .where(eq(schema.sessions.id, sessionId));
        return row?.pluginSessionJson ? JSON.parse(row.pluginSessionJson) as { instanceId: string; phase: string } : null;
      };

      // 1. Install unverified custom Git v1 (no sourceIdBinding) and create running & needs-interaction pages.
      const v1 = await h.installFromRepo({ version: '1.0.0', actualUrl: null, omitBinding: true });
      expect(v1.record.sourceIdBinding).toBeUndefined();
      const v1Key = registry.getKey!(v1.ghost)!;
      const runningPage = await h.service.createPage(v1.instanceId, { requestKey: `unv-${scenario}-1`, viewId: 'page', title: 'Unverified Running' });
      await h.service.updatePage(v1.instanceId, { taskId: runningPage.taskId, phase: 'running' });
      const waitingPage = await h.service.createPage(v1.instanceId, { requestKey: `unv-${scenario}-2`, viewId: 'page', title: 'Unverified Waiting' });
      await h.service.updatePage(v1.instanceId, { taskId: waitingPage.taskId, phase: 'needs-interaction' });

      const nextVersion = scenario === 'same-manifest' ? '1.0.0' : '2.0.0';
      const pkgNext = await writeTestCindyPackage(path.join(h.root, `alpha-unv-${scenario}-${nextVersion}.cindy`), {
        schemaVersion: 2,
        id: 'alpha',
        name: 'Alpha',
        version: nextVersion,
        kind: 'chip',
        entry: 'main.js',
        slots: ['tool'],
        tools: [{ name: 'do_thing', description: 'do' }],
      });
      const inspectedNext = await h.manager.inspect(pkgNext);
      if ('rejection' in inspectedNext) throw new Error(inspectedNext.rejection.reason);

      const buildMarketEntry = createGhostProductionCallbacks<{
        installOrUpdateMarketGhostPackageLocked: (
          cindyFilePath: string,
          expected: Record<string, unknown>,
        ) => Promise<InstalledGhost>;
      }>({ functions: ['installOrUpdateMarketGhostPackageLocked'] });

      const { installOrUpdateMarketGhostPackageLocked } = buildMarketEntry({
        getGhostManager: () => h.manager,
        blockedInstanceRegistryMarketError: () => null,
        throwIpcError: (code: string, message: string) => { throw Object.assign(new Error(message), { code }); },
        throwInstallError: (rejection: { reason: string }) => { throw new Error(rejection.reason); },
        ghostManifestDigest: () => 'digest',
        rejectReservedPublisherSlug: () => {},
        requireGhostAvailableForActiveSession: () => {},
        hasDeliveryNamespace: (value: { namespace?: string | null }) => value.namespace !== undefined,
        createPluginLogicalIdentity: (namespace: string | null, ghostId: string) => ({ namespace, ghostId }),
        findInstalledGhostByIdentity: (list: InstalledGhost[], identity: { namespace: string | null; ghostId: string }) =>
          list.find((item) => item.manifest.id === identity.ghostId && (item.namespace ?? null) === identity.namespace),
        organizationMarketPlacementError: () => null,
        rejectUnauthorizedTokenBroker: () => {},
        captureGhostMutationOwner: () => ({ owner: 'u1' }),
        beginGhostMutation: () => () => {},
        isSameGhostMutationOwner: () => true,
        assertGhostRelocationIdle: () => {},
        getGhostBrowserExtensionSlot: () => ({ prepareUpdate: async () => () => {} }),
        getGhostRuntime: () => ({ stop: () => {}, resetFuse: () => {} }),
        pluginDeviceSync: { beginMutation: () => () => {} },
        stopGhostNodeRuntimeForUpdate: async () => {},
        stopPluginAppInstance: async () => {},
        getGhostAgentSlot: () => ({ clearGhost: () => {} }),
        getGhostErrandSlot: () => ({ clearGhost: () => {} }),
        getGhostOauthAccountManager: () => ({ prepareAccountsForChangedClients: () => undefined }),
        withActiveOwnerGhostOauthMutationLock: async (_id: string, task: () => unknown) => task(),
        ghostSourceStateArchiveId: () => { throw new Error('unexpected archive on same-config update'); },
        getPluginSessionCleanupKey: (ghost: InstalledGhost) => registry.getCleanupKey!(ghost),
      getPluginSessionInstallationKey: (ghost: InstalledGhost) => registry.getKey!(ghost),
        pluginPageActivityCleaner: (pluginId: string, sourceKey: string) => h.service.clearPageActivity(pluginId, sourceKey),
        spawnIfResident: () => {},
        bindPluginUsage: async () => {},
        broadcastGhostsChanged: () => {},
        log: { warn: () => {}, info: () => {}, error: () => {} },
      });

      const consent = await obtainGhostInstallConsent(
        { mode: 'prompt', initiator: 'user', origin: 'custom-market', force: true, prompt: async () => true },
        v1.ghost,
        inspectedNext.manifest,
        inspectedNext.packageSha256,
      );

      // 2. Commit package update (rotating approval.revision), then fail ledger write in afterCommitInLock.
      await expect(installOrUpdateMarketGhostPackageLocked(pkgNext, {
        ghostId: 'alpha',
        version: nextVersion,
        namespace: null,
        sourceChanged: false,
        expectedInstalledApproval: ghostInstallApprovalToken(v1.ghost.approval),
        consent,
        afterCommitInLock: async () => { throw new Error(`ledger write failed (${scenario})`); },
      })).rejects.toThrow(`ledger write failed (${scenario})`);

      const ghostAfter = h.manager.findInstalledInstance(v1.instanceId)!;
      if (v1.ghost.approval.state !== 'approved' || ghostAfter.approval.state !== 'approved') {
        throw new Error('expected approved ghosts');
      }
      expect(ghostAfter.approval.revision).not.toBe(v1.ghost.approval.revision);

      if (scenario === 'same-manifest') {
        // Same manifest digest: binding key immediately resolves to the new rotated revision key.
        const nextKey = registry.getKey!(ghostAfter);
        expect(nextKey).toBeTruthy();
        expect(nextKey).not.toBe(v1Key);
      } else {
        // Changed manifest digest: binding key is temporarily undefined until ledger is backfilled.
        expect(registry.getKey!(ghostAfter)).toBeUndefined();
        expect(await projectPage(runningPage.taskId)).toMatchObject({ instanceId: v1.instanceId, phase: 'idle' });
        expect(await projectPage(waitingPage.taskId)).toMatchObject({ instanceId: v1.instanceId, phase: 'idle' });

        // Backfill the unverified v2 ledger record -> resolves to a new rotated revision key.
        const snapNext = readInstalledGhostManifestSnapshot(ghostAfter.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
        if (!snapNext.ok) throw new Error('unreadable updated manifest');
        h.ledger.upsertInstallation({
          ...v1.record,
          releaseId: `custom:team:alpha:${nextVersion}`,
          version: nextVersion,
          rawManifestSha256: snapNext.snapshot.rawManifestSha256,
        });
        const backfilledKey = registry.getKey!(ghostAfter);
        expect(backfilledKey).toBeTruthy();
        expect(backfilledKey).not.toBe(v1Key);
      }

      // 3. In both scenarios, old pages are idle in list projection and rejected on open & update.
      expect(await projectPage(runningPage.taskId)).toMatchObject({ instanceId: v1.instanceId, phase: 'idle' });
      expect(await projectPage(waitingPage.taskId)).toMatchObject({ instanceId: v1.instanceId, phase: 'idle' });
      await expect(h.openPage(runningPage.taskId)).rejects.toThrow('MCP_APP_PLUGIN_UNINSTALLED');
      await expect(h.openPage(waitingPage.taskId)).rejects.toThrow('MCP_APP_PLUGIN_UNINSTALLED');
      await expect(h.service.updatePage(v1.instanceId, { taskId: runningPage.taskId, title: 'Hijacked Running' }))
        .rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
      await expect(h.service.updatePage(v1.instanceId, { taskId: waitingPage.taskId, title: 'Hijacked Waiting' }))
        .rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
    } finally {
      clearCurrentDbClient();
      await h.db.dispose();
    }
  },
);

/*
 * 测试价值（PR #12731 复审：来源证明必须与当前已提交安装回执绑定；同清单原位更新写账本失败时，旧证明不得给本次无证明安装授权）
 * - 生产入口与可观察结果：installOrUpdateMarketGhostPackageLocked + GhostManager.update +
 *   verifiedGitMarketSourceBinding / resolvePluginSessionInstallationKey + bindPluginSessionPage +
 *   createPluginTaskService(createPage / updatePage) + PLUGIN_SESSION_SOURCE_SQL。
 * - Bug／规则依据：PR #12731 复审（已核实 Git 安装原位更新时若清单未变且 afterCommitInLock 写账本失败，
 *   仅按 rawManifestSha256 校验会沿用旧六元组，使本次可能无来源证明的新提交仍能打开/更新旧页）。
 * - 现有覆盖缺口：上方用例未覆盖“已核实旧安装 + 同清单原位更新 + 账本写入失败导致回执与旧证明未对齐”的路径。
 * - 最小失败输入：带 sourceIdBinding 的 v1 建页置为 running/needs-interaction，用相同清单原位更新并注入 afterCommitInLock 失败。
 * - tier：unit（内存 SQLite inline worker + 临时目录真实 GhostManager／账本，无外网或子进程）。
 */
it('suspends task page access when a same-manifest in-place update leaves a stale sourceIdBinding from the previous receipt, and resumes access plus activity once aligned', async () => {
  const h = await setupCustomGitPageHarness();
  try {
    const projectPage = async (sessionId: string) => {
      const [row] = await h.db.drizzle
        .select({ pluginSessionJson: PLUGIN_SESSION_SOURCE_SQL })
        .from(schema.sessions)
        .where(eq(schema.sessions.id, sessionId));
      return row?.pluginSessionJson ? JSON.parse(row.pluginSessionJson) as { instanceId: string; phase: string } : null;
    };

    // 1. Install verified custom Git repo A v1 and create running & needs-interaction pages.
    const repoAUrl = 'https://repo-a.example.test/team/market.git';
    const v1 = await h.installFromRepo({ version: '1.0.0', actualUrl: repoAUrl });
    expect(v1.record.sourceIdBinding).toBeDefined();
    const v1Key = registry.getKey!(v1.ghost)!;
    const runningPage = await h.service.createPage(v1.instanceId, { requestKey: 'receipt-align-1', viewId: 'page', title: 'Receipt Bound Running' });
    await h.service.updatePage(v1.instanceId, { taskId: runningPage.taskId, phase: 'running' });
    const waitingPage = await h.service.createPage(v1.instanceId, { requestKey: 'receipt-align-2', viewId: 'page', title: 'Receipt Bound Waiting' });
    await h.service.updatePage(v1.instanceId, { taskId: waitingPage.taskId, phase: 'needs-interaction' });

    // Package with the EXACT same manifest bytes/digest as v1.
    const pkgSameManifest = await writeTestCindyPackage(path.join(h.root, 'alpha-same-manifest-1.0.0.cindy'), {
      schemaVersion: 2,
      id: 'alpha',
      name: 'Alpha',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      slots: ['tool'],
      tools: [{ name: 'do_thing', description: 'do' }],
    });
    const inspectedSame = await h.manager.inspect(pkgSameManifest);
    if ('rejection' in inspectedSame) throw new Error(inspectedSame.rejection.reason);
    expect(inspectedSame.rawManifestSha256).toBe(v1.record.rawManifestSha256);

    const buildMarketEntry = createGhostProductionCallbacks<{
      installOrUpdateMarketGhostPackageLocked: (
        cindyFilePath: string,
        expected: Record<string, unknown>,
      ) => Promise<InstalledGhost>;
    }>({ functions: ['installOrUpdateMarketGhostPackageLocked'] });

    const { installOrUpdateMarketGhostPackageLocked } = buildMarketEntry({
      getGhostManager: () => h.manager,
      blockedInstanceRegistryMarketError: () => null,
      throwIpcError: (code: string, message: string) => { throw Object.assign(new Error(message), { code }); },
      throwInstallError: (rejection: { reason: string }) => { throw new Error(rejection.reason); },
      ghostManifestDigest: () => 'digest',
      rejectReservedPublisherSlug: () => {},
      requireGhostAvailableForActiveSession: () => {},
      hasDeliveryNamespace: (value: { namespace?: string | null }) => value.namespace !== undefined,
      createPluginLogicalIdentity: (namespace: string | null, ghostId: string) => ({ namespace, ghostId }),
      findInstalledGhostByIdentity: (list: InstalledGhost[], identity: { namespace: string | null; ghostId: string }) =>
        list.find((item) => item.manifest.id === identity.ghostId && (item.namespace ?? null) === identity.namespace),
      organizationMarketPlacementError: () => null,
      rejectUnauthorizedTokenBroker: () => {},
      captureGhostMutationOwner: () => ({ owner: 'u1' }),
      beginGhostMutation: () => () => {},
      isSameGhostMutationOwner: () => true,
      assertGhostRelocationIdle: () => {},
      getGhostBrowserExtensionSlot: () => ({ prepareUpdate: async () => () => {} }),
      getGhostRuntime: () => ({ stop: () => {}, resetFuse: () => {} }),
      pluginDeviceSync: { beginMutation: () => () => {} },
      stopGhostNodeRuntimeForUpdate: async () => {},
      stopPluginAppInstance: async () => {},
      getGhostAgentSlot: () => ({ clearGhost: () => {} }),
      getGhostErrandSlot: () => ({ clearGhost: () => {} }),
      getGhostOauthAccountManager: () => ({ prepareAccountsForChangedClients: () => undefined }),
      withActiveOwnerGhostOauthMutationLock: async (_id: string, task: () => unknown) => task(),
      ghostSourceStateArchiveId: () => { throw new Error('unexpected archive on same-manifest update'); },
      getPluginSessionCleanupKey: (ghost: InstalledGhost) => registry.getCleanupKey!(ghost),
      getPluginSessionInstallationKey: (ghost: InstalledGhost) => registry.getKey!(ghost),
      pluginPageActivityCleaner: (pluginId: string, sourceKey: string) => h.service.clearPageActivity(pluginId, sourceKey),
      spawnIfResident: () => {},
      bindPluginUsage: async () => {},
      broadcastGhostsChanged: () => {},
      log: { warn: () => {}, info: () => {}, error: () => {} },
    });

    const consent = await obtainGhostInstallConsent(
      { mode: 'prompt', initiator: 'user', origin: 'custom-market', force: true, prompt: async () => true },
      v1.ghost,
      inspectedSame.manifest,
      inspectedSame.packageSha256,
    );

    // 2. Commit the same-manifest update (rotating approval receipt), then fail ledger write in afterCommitInLock.
    await expect(installOrUpdateMarketGhostPackageLocked(pkgSameManifest, {
      ghostId: 'alpha',
      version: '1.0.0',
      namespace: null,
      sourceChanged: false,
      expectedInstalledApproval: ghostInstallApprovalToken(v1.ghost.approval),
      consent,
      afterCommitInLock: async () => { throw new Error('ledger write failed on same-manifest update'); },
    })).rejects.toThrow('ledger write failed on same-manifest update');

    // Old v1 sourceIdBinding still sits in the ledger with the same rawManifestSha256,
    // but its approval does NOT match the newly committed receipt -> access MUST be suspended!
    const ghostAfter = h.manager.findInstalledInstance(v1.instanceId)!;
    expect(ghostInstallApprovalToken(ghostAfter.approval)).not.toBe(ghostInstallApprovalToken(v1.ghost.approval));
    expect(registry.getKey!(ghostAfter)).toBeUndefined();
    await expect(h.openPage(runningPage.taskId)).rejects.toThrow('MCP_APP_PLUGIN_UNINSTALLED');
    await expect(h.openPage(waitingPage.taskId)).rejects.toThrow('MCP_APP_PLUGIN_UNINSTALLED');
    await expect(h.service.updatePage(v1.instanceId, { taskId: runningPage.taskId, title: 'Unaligned Update' }))
      .rejects.toThrow('MCP_APP_SOURCE_UNAVAILABLE');
    await expect(h.service.createPage(v1.instanceId, { requestKey: 'unaligned-new', viewId: 'page', title: 'Blocked' }))
      .rejects.toThrow('MCP_APP_SOURCE_UNAVAILABLE');
    // Both active phases stay preserved while ledger alignment is pending.
    expect(await projectPage(runningPage.taskId)).toMatchObject({ instanceId: v1.instanceId, phase: 'running' });
    expect(await projectPage(waitingPage.taskId)).toMatchObject({ instanceId: v1.instanceId, phase: 'needs-interaction' });

    // 3. Contrast A (real retry via installOrUpdateMarketGhostPackageLocked with verified same-source ledger alignment):
    // access resumes AND both original active phases remain preserved.
    const consentRetrySameSource = await obtainGhostInstallConsent(
      { mode: 'prompt', initiator: 'user', origin: 'custom-market', force: true, prompt: async () => true },
      ghostAfter,
      inspectedSame.manifest,
      inspectedSame.packageSha256,
    );
    const ghostAligned = await installOrUpdateMarketGhostPackageLocked(pkgSameManifest, {
      ghostId: 'alpha',
      version: '1.0.0',
      namespace: null,
      sourceChanged: false,
      expectedInstalledApproval: ghostInstallApprovalToken(ghostAfter.approval),
      consent: consentRetrySameSource,
      afterCommitInLock: async (committed: InstalledGhost) => {
        h.ledger.upsertInstallation({
          ...v1.record,
          sourceIdBinding: {
            ...v1.record.sourceIdBinding!,
            approval: ghostInstallApprovalToken(committed.approval),
          },
        });
      },
    });
    expect(registry.getKey!(ghostAligned)).toBe(v1Key);
    expect((await h.openPage(runningPage.taskId)).projectContext?.({})).toMatchObject({
      context: { sessionId: runningPage.taskId, task: { title: 'Receipt Bound Running', status: 'active' } },
    });
    expect((await h.openPage(waitingPage.taskId)).projectContext?.({})).toMatchObject({
      context: { sessionId: waitingPage.taskId, task: { title: 'Receipt Bound Waiting', status: 'active' } },
    });
    expect(await projectPage(runningPage.taskId)).toMatchObject({ instanceId: v1.instanceId, phase: 'running' });
    expect(await projectPage(waitingPage.taskId)).toMatchObject({ instanceId: v1.instanceId, phase: 'needs-interaction' });
    await h.service.updatePage(v1.instanceId, { taskId: runningPage.taskId, title: 'Aligned Same-Source Edit' });

    // 4. Contrast B: enter the suspended window again (afterCommitInLock fails -> getKey is undefined),
    // then run a REAL retry via installOrUpdateMarketGhostPackageLocked that succeeds without sourceIdBinding.
    // Old 6-tuple pages must remain permanently rejected AND their SQLite list activity must reset to idle.
    const consentFailAgain = await obtainGhostInstallConsent(
      { mode: 'prompt', initiator: 'user', origin: 'custom-market', force: true, prompt: async () => true },
      ghostAligned,
      inspectedSame.manifest,
      inspectedSame.packageSha256,
    );
    await expect(installOrUpdateMarketGhostPackageLocked(pkgSameManifest, {
      ghostId: 'alpha',
      version: '1.0.0',
      namespace: null,
      sourceChanged: false,
      expectedInstalledApproval: ghostInstallApprovalToken(ghostAligned.approval),
      consent: consentFailAgain,
      afterCommitInLock: async () => { throw new Error('ledger write failed before unverified retry'); },
    })).rejects.toThrow('ledger write failed before unverified retry');

    const ghostSuspendedAgain = h.manager.findInstalledInstance(v1.instanceId)!;
    expect(registry.getKey!(ghostSuspendedAgain)).toBeUndefined();
    expect(await projectPage(runningPage.taskId)).toMatchObject({ instanceId: v1.instanceId, phase: 'running' });
    expect(await projectPage(waitingPage.taskId)).toMatchObject({ instanceId: v1.instanceId, phase: 'needs-interaction' });

    const consentUnverifiedRetry = await obtainGhostInstallConsent(
      { mode: 'prompt', initiator: 'user', origin: 'custom-market', force: true, prompt: async () => true },
      ghostSuspendedAgain,
      inspectedSame.manifest,
      inspectedSame.packageSha256,
    );
    const ghostUnverified = await installOrUpdateMarketGhostPackageLocked(pkgSameManifest, {
      ghostId: 'alpha',
      version: '1.0.0',
      namespace: null,
      sourceChanged: false,
      expectedInstalledApproval: ghostInstallApprovalToken(ghostSuspendedAgain.approval),
      consent: consentUnverifiedRetry,
      afterCommitInLock: async () => {
        const withoutProof = { ...v1.record };
        delete withoutProof.sourceIdBinding;
        h.ledger.upsertInstallation(withoutProof);
      },
    });
    expect(registry.getKey!(ghostUnverified)).toContain('market-installation');
    await expect(h.openPage(runningPage.taskId)).rejects.toThrow('MCP_APP_PLUGIN_UNINSTALLED');
    await expect(h.openPage(waitingPage.taskId)).rejects.toThrow('MCP_APP_PLUGIN_UNINSTALLED');
    await expect(h.service.updatePage(v1.instanceId, { taskId: runningPage.taskId, title: 'Unauthorized After Drop' }))
      .rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
    expect(await projectPage(runningPage.taskId)).toMatchObject({ instanceId: v1.instanceId, phase: 'idle' });
    expect(await projectPage(waitingPage.taskId)).toMatchObject({ instanceId: v1.instanceId, phase: 'idle' });
    const ownPage = await h.service.createPage(v1.instanceId, { requestKey: 'unverified-own', viewId: 'page', title: 'Own Page' });
    expect((await h.openPage(ownPage.taskId)).projectContext?.({})).toMatchObject({
      context: { sessionId: ownPage.taskId, task: { title: 'Own Page', status: 'active' } },
    });
  } finally {
    clearCurrentDbClient();
    await h.db.dispose();
  }
});

/* 测试价值（PR #12731 复审 6117034564 P2-1：访问暂停窗口内的停用与卸载也必须清掉旧页活动）
 * - 生产入口与可观察结果：resolvePluginSessionCleanupKey + clearPageActivity（停用路径）/ withUninstall（卸载路径）+
 *   PLUGIN_SESSION_SOURCE_SQL，同时校验 resolvePluginSessionInstallationKey 在暂停窗口仍拒绝访问。
 * - 缺口：停用与卸载此前依赖访问键 getPluginSessionInstallationKey，账本未对齐或 sourceIdBinding 损坏时返回
 *   undefined，导致停用或卸载后旧页仍留在 running / needs-interaction。
 * - 最小失败输入：带 sourceIdBinding 的 v1 建页置为 running/needs-interaction，制造回执不对齐或损坏 binding 后
 *   执行停用与卸载。
 * - tier：unit（内存 SQLite inline worker + 临时目录真实 GhostManager／账本，无外网或子进程）。
 */
it('clears suspended custom Git page activity on disable and uninstall while keeping access blocked', async () => {
  const h = await setupCustomGitPageHarness();
  try {
    const projectPage = async (sessionId: string) => {
      const [row] = await h.db.drizzle
        .select({ pluginSessionJson: PLUGIN_SESSION_SOURCE_SQL })
        .from(schema.sessions)
        .where(eq(schema.sessions.id, sessionId));
      return row?.pluginSessionJson ? JSON.parse(row.pluginSessionJson) as { instanceId: string; phase: string } : null;
    };

    const v1 = await h.installFromRepo({ version: '1.0.0', actualUrl: 'https://repo-a.example.test/team/market.git' });
    const runningPage = await h.service.createPage(v1.instanceId, { requestKey: 'suspend-disable-1', viewId: 'page', title: 'Suspended Running' });
    await h.service.updatePage(v1.instanceId, { taskId: runningPage.taskId, phase: 'running' });
    const waitingPage = await h.service.createPage(v1.instanceId, { requestKey: 'suspend-disable-2', viewId: 'page', title: 'Suspended Waiting' });
    await h.service.updatePage(v1.instanceId, { taskId: waitingPage.taskId, phase: 'needs-interaction' });

    // Suspend access with a stale approval token on sourceIdBinding (simulating post-commit ledger mismatch).
    h.ledger.upsertInstallation({
      ...v1.record,
      sourceIdBinding: { ...v1.record.sourceIdBinding!, approval: 'approved:00000000-0000-4000-8000-0000000000ff' },
    });
    expect(registry.getKey!(v1.ghost)).toBeUndefined();
    await expect(h.openPage(runningPage.taskId)).rejects.toThrow('MCP_APP_PLUGIN_UNINSTALLED');

    // 1. Disable path uses the host-only cleanup key and clears both active phases to idle.
    const cleanupKeyOnDisable = registry.getCleanupKey!(v1.ghost);
    expect(cleanupKeyOnDisable).toBeDefined();
    await h.service.clearPageActivity(v1.instanceId, cleanupKeyOnDisable!);
    expect(await projectPage(runningPage.taskId)).toMatchObject({ instanceId: v1.instanceId, phase: 'idle' });
    expect(await projectPage(waitingPage.taskId)).toMatchObject({ instanceId: v1.instanceId, phase: 'idle' });

    // 2. Restore aligned binding, mark active again, then corrupt sourceIdBinding to exercise the
    // cleanup-only `market-cleanup` scope fallback during uninstall.
    h.ledger.upsertInstallation(v1.record);
    await h.service.updatePage(v1.instanceId, { taskId: runningPage.taskId, phase: 'running' });
    await h.service.updatePage(v1.instanceId, { taskId: waitingPage.taskId, phase: 'needs-interaction' });
    h.ledger.upsertInstallation({
      ...v1.record,
      sourceIdBinding: 'broken' as unknown as typeof v1.record.sourceIdBinding,
    });
    expect(registry.getKey!(v1.ghost)).toBeUndefined();
    const cleanupKeyOnUninstall = registry.getCleanupKey!(v1.ghost);
    expect(cleanupKeyOnUninstall).toContain('market-cleanup');
    await h.service.withUninstall(v1.instanceId, async () => {
      const removed = await h.manager.uninstall(installedGhostPhysicalRelId(v1.ghost), { notify: false, cleanupPrivateState: true });
      if ('rejection' in removed) throw new Error(removed.rejection.reason);
    }, cleanupKeyOnUninstall);
    expect(await projectPage(runningPage.taskId)).toMatchObject({ instanceId: v1.instanceId, phase: 'idle' });
    expect(await projectPage(waitingPage.taskId)).toMatchObject({ instanceId: v1.instanceId, phase: 'idle' });
  } finally {
    clearCurrentDbClient();
    await h.db.dispose();
  }
});
