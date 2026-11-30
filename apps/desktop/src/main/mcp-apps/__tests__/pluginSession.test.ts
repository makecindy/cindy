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
import { resolvePluginSessionInstallationKey } from '../../cindy-brain/pluginSessionInstallationKey';
import { readInstalledGhostManifestSnapshot } from '../../installedGhostManifest';
import { createPluginTaskService } from '../../maker-ipc/pluginTaskService';
import { clearPluginPageActivity, createPluginTaskStore, openPluginPageSession, updatePluginPageSession } from '../../maker-ipc/pluginTaskStore';
import { PluginMarketLedger, type PluginMarketInstallationRecord } from '../../plugin-market/ledger';
import { createMarketSourceIdOf } from '../../plugin-market/sources/sourceId';
import { ghostInstallApprovalToken, GHOST_INSTALL_MANIFEST_MAX_BYTES, type InstalledGhost } from '../../../shared/ghost';
import { installedGhostPhysicalRelId, installedGhostStoragePart } from '../../../shared/pluginIdentity';
import { pluginMarketFetchAddress } from '../../../shared/pluginMarket';
import { bindPluginSessionPage, requirePluginSessionView } from '../pluginSession';
import { pagePermissionSessionChanged } from '../pagePermissions';

const registry = vi.hoisted(() => ({
  ghost: undefined as { enabled: boolean; origin: string } | undefined,
  manager: undefined as GhostManager | undefined,
  getKey: undefined as ((ghost: InstalledGhost) => string | undefined) | undefined,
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
  const manager = new GhostManager({
    getRootDir: () => path.join(root, 'ghosts'),
    getStateDir: () => path.join(root, 'approval'),
    onUninstallSourceState: async () => {},
    sourcesForInstance: (record, receipt) => ({
      installationSource: projectPluginInstallationSource(
        record,
        receipt,
        ledger.lookupInstallationForAuthorization({ ghostId: record.ghostId, namespace: record.namespace }),
      ),
    }),
  });
  registry.manager = manager;
  registry.getKey = (ghost) =>
    resolvePluginSessionInstallationKey(
      ghost,
      (target) => ledger.lookupInstallationForAuthorization(target),
      (dir) => {
        const snapshot = readInstalledGhostManifestSnapshot(dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
        return snapshot.ok ? snapshot.snapshot.rawManifestSha256 : null;
      },
    );

  const db = await createDbClient({ useInlineWorker: true });
  setCurrentDbClient(db, 'git-page-test');
  for (const table of [schema.sessions, schema.pluginTaskRequests]) {
    const columns = Object.values(getTableColumns(table)).map(column =>
      column.name + (column.name === 'id' ? ' TEXT PRIMARY KEY' : ''));
    await db.exec('CREATE TABLE ' + getTableName(table) + ' (' + columns.join(', ') + ')');
  }
  const ownerSnapshot = { client: db } as unknown as CurrentDbClientSnapshot;
  const service = createPluginTaskService({
    store: createPluginTaskStore(db),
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
  });

  const pluginId = 'custom:team:alpha';
  const configSourceKey = 'git:https://origin.example.test/team/market.git#main';
  const installFromRepo = async (opts: {
    version: string;
    actualUrl: string | null;
    updateExisting?: boolean;
    omitBinding?: boolean;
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
        ? { sourceIdBinding: { sourceId, sourceKey: configSourceKey, rawManifestSha256: manifestSnap.snapshot.rawManifestSha256, keyId } }
        : {}),
    };
    ledger.upsertInstallation(writtenRecord);
    const ghost = manager.findInstalledInstance(installedGhostStoragePart(result.ghost))!;
    expect(ghost.installationSource).toEqual({ kind: 'third-party' });
    return { ghost, instanceId: installedGhostStoragePart(ghost), record: writtenRecord };
  };

  const openPage = (sessionId: string) =>
    bindPluginSessionPage(sessionId, { currentOwner: () => ownerSnapshot, revision: () => 'rev' });

  return { root, db, ledger, manager, service, pluginId, configSourceKey, installFromRepo, openPage };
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

    // Case 2: current install ALSO lacks valid sourceIdBinding (missing, malformed, or manifest mismatch) ->
    // config sourceKey equality must never re-grant access to the legacy page or allow creating an unbound Git page.
    const unverifiedCases: Array<() => void> = [
      () => {
        const noBinding = { ...installed.record };
        delete noBinding.sourceIdBinding;
        h.ledger.upsertInstallation(noBinding);
      },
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
        h.ledger.upsertInstallation({ ...installed.record, rawManifestSha256: 'e'.repeat(64) });
      },
    ];
    for (const mutate of unverifiedCases) {
      mutate();
      await expect(h.openPage(legacyTaskId)).rejects.toThrow('MCP_APP_PLUGIN_UNINSTALLED');
      await expect(h.service.updatePage(installed.instanceId, { taskId: legacyTaskId, title: 'Hijacked' }))
        .rejects.toThrow('MCP_APP_SOURCE_UNAVAILABLE');
      await expect(h.service.createPage(installed.instanceId, { requestKey: `new-${Math.random()}`, viewId: 'page', title: 'New' }))
        .rejects.toThrow('MCP_APP_SOURCE_UNAVAILABLE');
    }
  } finally {
    clearCurrentDbClient();
    await h.db.dispose();
  }
});
