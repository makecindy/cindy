import { drizzle } from 'drizzle-orm/better-sqlite3';
import { expect, it, vi } from 'vitest';
import { createBetterSqliteDatabase } from '../../localDb/betterSqliteFactory';
import * as schema from '../../localDb/schema';
import type { CurrentDbClientSnapshot } from '../../localDb/client/current';
import { bindPluginSessionPage } from '../pluginSession';
import { pagePermissionSessionChanged } from '../pagePermissions';

const registry = vi.hoisted(() => ({
  ghost: undefined as { enabled: boolean; origin: string } | undefined,
  entry: { host: { views: [
    { id: 'page', scope: 'task', title: 'Page', resourceUri: 'ui://fixture' },
    { id: 'document', scope: 'task', title: 'Document', resourceUri: 'ui://fixture', readyWhen: 'document-load' },
  ] },
    config: { id: 'plugin-session', plugin: { assertCurrent: () => {} } } },
}));
vi.mock('../../cindy-brain/index.js', () => ({
  getGhostManager: () => ({ findInstalledInstance: (id: string) => id === 'origin' ? registry.ghost : undefined, list: () => [] }),
  getPluginSessionInstallationKey: (ghost: { origin: string }) => ghost.origin,
}));
vi.mock('../../mcp-integrations/plugin-app-registry.js', () => ({
  readPluginHostUi: (id: string) => id === 'origin' && registry.ghost?.enabled ? registry.entry : undefined,
}));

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
