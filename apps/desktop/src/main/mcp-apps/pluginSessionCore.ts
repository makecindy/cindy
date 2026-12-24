import { and, eq, ne } from 'drizzle-orm';
import { pluginTaskRequests, sessions } from '../localDb/schema.js';
import type { CurrentDbClientSnapshot } from '../localDb/client/current.js';
import type { InstalledGhost } from '../../shared/ghost.js';
import { parsePluginPageBinding } from '../maker-ipc/pluginTaskService.js';
import type { createPluginAppRegistry } from '../mcp-integrations/pluginAppRegistryCore.js';
import type { AppServerConfig } from './connection.js';
import type { McpAppResourceBinding } from './host.js';
import { onPagePermissionSessionChanged } from './pagePermissions.js';

export type PluginHostUiEntry = NonNullable<ReturnType<ReturnType<typeof createPluginAppRegistry>['readPluginHostUi']>>;

export interface PluginSessionPagePorts {
  findGhost(instanceId: string): InstalledGhost | null | undefined;
  sourceKey(ghost: InstalledGhost): string | undefined;
  readHostUi(instanceId: string): PluginHostUiEntry | undefined;
}

export interface PluginSessionPageOptions {
  currentOwner(): CurrentDbClientSnapshot | null | undefined;
  revision(config: AppServerConfig): string;
  assertViewer?(): void;
  sharedGuest?: boolean;
}

function sessionPageError(code: string): never {
  throw Object.assign(new Error(code), { code });
}

export function createPluginSessionPages(ports: PluginSessionPagePorts) {
  function requireView(instanceId: string, viewId: string, sourceKey?: string) {
    const ghost = ports.findGhost(instanceId);
    if (!ghost) return sessionPageError('MCP_APP_PLUGIN_UNINSTALLED');
    const origin = ports.sourceKey(ghost);
    if (sourceKey !== undefined && sourceKey !== origin) return sessionPageError('MCP_APP_PLUGIN_UNINSTALLED');
    if (!ghost.enabled) return sessionPageError('MCP_APP_PLUGIN_DISABLED');
    if (!origin) return sessionPageError('MCP_APP_SOURCE_UNAVAILABLE');
    const entry = ports.readHostUi(instanceId);
    const plugin = entry?.config.plugin;
    const view = entry?.host.views?.find(view => view.id === viewId && view.scope === 'task');
    if (!entry || !plugin || !view) return sessionPageError('MCP_APP_SOURCE_UNAVAILABLE');
    plugin.assertCurrent();
    return { entry, view, sourceKey: origin };
  }

  async function bind(sessionId: string, options: PluginSessionPageOptions): Promise<McpAppResourceBinding> {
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
    const { entry, view } = requireView(row.instance, binding.viewId, binding.sourceKey);
    let title = row.title;
    let status = row.status;
    const assertBindingCurrent = () => {
      assertOwner();
      if (status === 'deleted') return sessionPageError('MCP_APP_SESSION_UNAVAILABLE');
      if (ports.readHostUi(row.instance) !== entry) {
        requireView(row.instance, binding.viewId, binding.sourceKey);
        return sessionPageError('MCP_APP_SERVER_CHANGED');
      }
    };
    const assertCurrent = () => {
      assertBindingCurrent();
      entry.config.plugin!.assertCurrent();
    };
    return {
      pluginSession: true,
      ...(options.sharedGuest ? { sharedGuest: true } : {}),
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
            try { changed(); } catch { }
          }
        });
      },
    };
  }

  return { requireView, bind };
}
