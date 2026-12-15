import type { ComposerPlugin } from './remoteComposerPlugins';

export const PLUGIN_MESSAGE_MENU_PREFIX = 'plugin-ui:' as const;
const MAX_MOBILE_SELECTION_CHARS = 16_000;

export type PluginMessageMenuActionId = `${typeof PLUGIN_MESSAGE_MENU_PREFIX}${string}`;

export interface PluginTaskEntry {
  key: string;
  actionId: PluginMessageMenuActionId;
  instanceId: string;
  pluginId: string;
  pluginName: string;
  viewId: string;
  viewTitle: string;
  label: string;
  arguments?: Record<string, unknown>;
}

export interface PluginTaskViewRequest {
  entry: PluginTaskEntry;
  messageId?: string;
  messageRole?: 'user' | 'assistant';
  selection?: string;
}

export interface PluginMessageMenuEntries {
  user: readonly PluginTaskEntry[];
  assistant: readonly PluginTaskEntry[];
}

export const EMPTY_PLUGIN_TASK_ENTRIES: readonly PluginTaskEntry[] = [];
export const EMPTY_PLUGIN_MESSAGE_MENU_ENTRIES: PluginMessageMenuEntries = {
  user: EMPTY_PLUGIN_TASK_ENTRIES,
  assistant: EMPTY_PLUGIN_TASK_ENTRIES,
};

export function encodePluginMessageMenuActionId(instanceId: string, contributionId: string): PluginMessageMenuActionId {
  return `${PLUGIN_MESSAGE_MENU_PREFIX}${encodeURIComponent(instanceId)}:${encodeURIComponent(contributionId)}`;
}

export function isPluginMessageMenuActionId(id: string): id is PluginMessageMenuActionId {
  return id.startsWith(PLUGIN_MESSAGE_MENU_PREFIX);
}

export function resolveSessionHeaderPluginEntries(plugins: readonly ComposerPlugin[]): PluginTaskEntry[] {
  const entries: PluginTaskEntry[] = [];
  for (const plugin of plugins) {
    if (!plugin.enabled || !plugin.taskUi?.views.length) continue;
    const instanceId = plugin.instanceKey ?? plugin.manifest.id;
    const viewsById = new Map(plugin.taskUi.views.map((view) => [view.id, view]));
    const coveredViews = new Set<string>();
    for (const contribution of plugin.taskUi.contributions) {
      if (contribution.position !== 'session.header') continue;
      const view = viewsById.get(contribution.view);
      if (!view) continue;
      coveredViews.add(view.id);
      entries.push({
        key: `${instanceId}:header:${contribution.id}`,
        actionId: encodePluginMessageMenuActionId(instanceId, contribution.id),
        instanceId,
        pluginId: plugin.manifest.id,
        pluginName: plugin.manifest.name,
        viewId: view.id,
        viewTitle: view.title,
        label: contribution.title,
        ...(contribution.arguments ? { arguments: contribution.arguments } : {}),
      });
    }
    for (const view of plugin.taskUi.views) {
      if (coveredViews.has(view.id)) continue;
      entries.push({
        key: `${instanceId}:view:${view.id}`,
        actionId: encodePluginMessageMenuActionId(instanceId, `view:${view.id}`),
        instanceId,
        pluginId: plugin.manifest.id,
        pluginName: plugin.manifest.name,
        viewId: view.id,
        viewTitle: view.title,
        label: view.title,
      });
    }
  }
  return entries;
}

export function resolveMessageMenuPluginEntries(
  plugins: readonly ComposerPlugin[],
  role: 'user' | 'assistant',
): PluginTaskEntry[] {
  const entries: PluginTaskEntry[] = [];
  for (const plugin of plugins) {
    if (!plugin.enabled || !plugin.taskUi?.views.length || !plugin.taskUi.contributions.length) continue;
    const instanceId = plugin.instanceKey ?? plugin.manifest.id;
    const viewsById = new Map(plugin.taskUi.views.map((view) => [view.id, view]));
    for (const contribution of plugin.taskUi.contributions) {
      if (contribution.position !== 'message.menu') continue;
      if (contribution.roles && !contribution.roles.includes(role)) continue;
      const view = viewsById.get(contribution.view);
      if (!view) continue;
      entries.push({
        key: `${instanceId}:message:${contribution.id}`,
        actionId: encodePluginMessageMenuActionId(instanceId, contribution.id),
        instanceId,
        pluginId: plugin.manifest.id,
        pluginName: plugin.manifest.name,
        viewId: view.id,
        viewTitle: view.title,
        label: contribution.title,
        ...(contribution.arguments ? { arguments: contribution.arguments } : {}),
      });
    }
  }
  return entries;
}

export function buildPluginTaskCindyContext(
  request: PluginTaskViewRequest,
  sessionId: string,
): Record<string, unknown> {
  const context: Record<string, unknown> = { sessionId };
  if (request.messageId) {
    context.messageId = request.messageId;
    context.message = {
      id: request.messageId,
      ...(request.messageRole ? { role: request.messageRole } : {}),
    };
  }
  const selection = typeof request.selection === 'string' && request.selection.length > 0
    ? request.selection.slice(0, MAX_MOBILE_SELECTION_CHARS)
    : undefined;
  return {
    input: request.entry.arguments ?? {},
    context,
    ...(selection !== undefined ? { selection } : {}),
  };
}
