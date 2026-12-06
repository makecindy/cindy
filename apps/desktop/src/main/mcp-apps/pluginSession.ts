import { and, eq, ne } from 'drizzle-orm';
import { getGhostManager, getPluginSessionInstallationKey } from '../cindy-brain/index.js';
import { pluginTaskRequests, sessions } from '../localDb/schema.js';
import type { CurrentDbClientSnapshot } from '../localDb/client/current.js';
import { findInstalledGhostByInstanceId } from '../../shared/pluginIdentity.js';
import { parsePluginPageBinding } from '../maker-ipc/pluginTaskService.js';
import { readPluginHostUi } from '../mcp-integrations/plugin-app-registry.js';
import type { AppServerConfig } from './connection.js';
import type { McpAppResourceBinding } from './host.js';
import { onPagePermissionSessionChanged } from './pagePermissions.js';

function sessionPageError(code: string): never {
  throw Object.assign(new Error(code), { code });
}

/** Source identity comes from the registered, approved installation, never from a page request. */
export function requirePluginSessionView(instanceId: string, viewId: string, sourceKey?: string) {
  const manager = getGhostManager();
  const ghost = manager.findInstalledInstance(instanceId)
    ?? findInstalledGhostByInstanceId(manager.list(), instanceId);
  if (!ghost) return sessionPageError('MCP_APP_PLUGIN_UNINSTALLED');
  const origin = getPluginSessionInstallationKey(ghost);
  if (sourceKey !== undefined && sourceKey !== origin) return sessionPageError('MCP_APP_PLUGIN_UNINSTALLED');
  if (!ghost.enabled) return sessionPageError('MCP_APP_PLUGIN_DISABLED');
  if (!origin) return sessionPageError('MCP_APP_SOURCE_UNAVAILABLE');
  const entry = readPluginHostUi(instanceId);
  const plugin = entry?.config.plugin;
  const view = entry?.host.views?.find(view => view.id === viewId && view.scope === 'task');
  if (!entry || !plugin || !view) return sessionPageError('MCP_APP_SOURCE_UNAVAILABLE');
  plugin.assertCurrent();
  return { entry, view, sourceKey: origin };
}

export async function bindPluginSessionPage(sessionId: string, options: {
  currentOwner(): CurrentDbClientSnapshot | null | undefined;
  revision(config: AppServerConfig): string;
  assertViewer?(): void;
}): Promise<McpAppResourceBinding> {
  const owner = options.currentOwner();
  if (!owner) return sessionPageError('MCP_APP_OWNER_UNAVAILABLE');
  const assertOwner = () => {
    if (options.currentOwner() !== owner) return sessionPageError('MCP_APP_OWNER_CHANGED');
    options.assertViewer?.();
  };
  const read = async () => {
    assertOwner();
    const [row] = await owner.client.drizzle.select({
      instance: pluginTaskRequests.pluginId, payload: pluginTaskRequests.payload,
      title: sessions.title, status: sessions.status,
    }).from(sessions).innerJoin(pluginTaskRequests, and(eq(pluginTaskRequests.id, sessions.id),
      eq(pluginTaskRequests.operation, 'createPage')))
      .where(and(eq(sessions.id, sessionId), eq(sessions.source, 'plugin-page'), ne(sessions.status, 'deleted'))).limit(1);
    assertOwner();
    return row;
  };
  const row = await read();
  const binding = row && parsePluginPageBinding(row.payload);
  if (!row || !binding) return sessionPageError('MCP_APP_SESSION_UNAVAILABLE');
  const { entry, view } = requirePluginSessionView(row.instance, binding.viewId, binding.sourceKey);
  let title = row.title;
  let status = row.status;
  const assertBindingCurrent = () => {
    assertOwner();
    if (status === 'deleted') return sessionPageError('MCP_APP_SESSION_UNAVAILABLE');
    if (readPluginHostUi(row.instance) !== entry) {
      requirePluginSessionView(row.instance, binding.viewId, binding.sourceKey);
      return sessionPageError('MCP_APP_SERVER_CHANGED');
    }
  };
  const assertCurrent = () => {
    assertBindingCurrent();
    entry.config.plugin!.assertCurrent();
  };
  return {
    pluginSession: true,
    ...(view.readyWhen === 'document-load' ? { readyWhen: view.readyWhen } : {}),
    config: entry.config,
    id: `${row.instance}:${view.id}`,
    title: view.title,
    serverId: entry.config.id,
    serverRevision: options.revision(entry.config),
    resourceUri: view.resourceUri,
    assertCurrent,
    assertBindingCurrent,
    async assertOperation() {
      assertCurrent();
      const latest = await read();
      assertCurrent();
      const currentBinding = latest && parsePluginPageBinding(latest.payload);
      if (!latest || latest.instance !== row.instance || !currentBinding
          || currentBinding.viewId !== binding.viewId || currentBinding.sourceKey !== binding.sourceKey
          || currentBinding.name !== binding.name)
        return sessionPageError('MCP_APP_SESSION_UNAVAILABLE');
      title = latest.title;
      status = latest.status;
    },
    projectContext() {
      assertCurrent();
      return { source: { instanceId: row.instance, viewId: view.id, sessionId }, input: {},
        context: { sessionId, task: { title, status } } };
    },
    async observeContext(changed, signal) {
      if (signal.aborted) return () => {};
      return onPagePermissionSessionChanged((id, patch) => {
        if (id !== sessionId || options.currentOwner() !== owner) return;
        if (patch.status === 'deleted' || patch.status === 'active' || patch.status === 'archived') status = patch.status;
        if (typeof patch.title === 'string') title = patch.title;
        if (status !== 'deleted' && ('title' in patch || 'status' in patch)) {
          // A lifecycle update can retire the View before delivery.
          try { changed(); } catch { /* The standard View lifecycle releases it. */ }
        }
      });
    },
  };
}
