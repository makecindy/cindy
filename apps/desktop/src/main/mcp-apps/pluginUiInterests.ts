import { PLUGIN_UI_INTEREST_LIMIT, PLUGIN_UI_STATE_BATCH_LIMIT, type PluginUiControlState, type PluginUiInterest, type PluginUiTarget } from '../../shared/pluginUi.js';

export function parsePluginUiInterests(raw: unknown): PluginUiInterest[] {
  if (!Array.isArray(raw) || raw.length > PLUGIN_UI_INTEREST_LIMIT) throw new Error('MCP_APP_INVALID_REQUEST');
  return raw.map(value => {
    if (!value || typeof value !== 'object' || typeof value.instanceId !== 'string' || value.instanceId.length > 256 ||
      typeof value.id !== 'string' || value.id.length > 64 ||
      value.sessionId !== undefined && value.sessionId !== null && (typeof value.sessionId !== 'string' || value.sessionId.length > 256) ||
      value.clientId !== undefined && (typeof value.clientId !== 'string' || value.clientId.length > 256)) throw new Error('MCP_APP_INVALID_REQUEST');
    return { instanceId: value.instanceId, id: value.id, sessionId: value.sessionId ?? null,
      ...(value.clientId ? { clientId: value.clientId } : {}) };
  });
}

export function parsePluginUiUpdates(instance: string, raw: unknown): Array<{ id: string; target: PluginUiTarget | undefined; state: PluginUiControlState }> {
  if (!raw || typeof raw !== 'object' || !('updates' in raw) || !Array.isArray(raw.updates) || raw.updates.length > PLUGIN_UI_STATE_BATCH_LIMIT)
    throw new Error('MCP_APP_INVALID_REQUEST');
  return raw.updates.map(value => {
    if (!value || typeof value !== 'object' || typeof value.id !== 'string' || value.target !== undefined &&
      (!value.target || typeof value.target !== 'object' || Array.isArray(value.target))) throw new Error('MCP_APP_INVALID_REQUEST');
    const interest = parsePluginUiInterests([{ instanceId: instance, id: value.id,
      sessionId: value.target?.sessionId, clientId: value.target?.clientId }])[0];
    const target: PluginUiTarget | undefined = value.target === undefined ? undefined : {
      sessionId: interest.sessionId, ...(interest.clientId ? { clientId: interest.clientId } : {}),
    };
    return { id: value.id, target, state: value.state as PluginUiControlState };
  });
}
