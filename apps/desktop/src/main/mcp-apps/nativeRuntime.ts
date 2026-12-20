import { webContents } from 'electron';
import { activeOwnerScopeKey } from '../appSessionState.js';
import { sendToGhostLogic } from '../cindy-brain/runtime/electronSandboxAdapter.js';
import { readPluginHostUi } from '../mcp-integrations/plugin-app-registry.js';
import { NativePluginUiState } from './nativeState.js';
import { parsePluginUiInterests, parsePluginUiUpdates } from './pluginUiInterests.js';

export const nativePluginUi = new NativePluginUiState({
  owner: activeOwnerScopeKey,
  isSessionBadge(instance, id) {
    return readPluginHostUi(instance)?.host.contributions?.some(item => item.id === id && item.position === 'session.badge') === true;
  },
  authority(interest) {
    const entry = readPluginHostUi(interest.instanceId);
    return entry?.owner === activeOwnerScopeKey() && entry.host.contributions?.some(item => item.id === interest.id && item.position !== 'message.body' && item.position !== 'tool.body') ? entry : undefined;
  },
  demand(instance, consumers) { sendToGhostLogic(instance, { type: 'ui-consumers', consumers }); },
  send(caller, epoch, updates) {
    const match = /^renderer:(\d+)$/.exec(caller);
    const window = match ? webContents.fromId(Number(match[1])) : undefined;
    if (!window || window.isDestroyed()) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
    window.send('plugin-ui:state', { epoch, updates });
  },
});

export { parsePluginUiInterests };

export function publishPluginUiControl(instance: string, raw: unknown) {
  const updates = parsePluginUiUpdates(instance, raw);
  return { ok: true, observed: updates.map(input => nativePluginUi.publish(instance, input.id, input.target, () => input.state)) };
}
