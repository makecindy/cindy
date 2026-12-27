import { isDraftAppend } from '@cindy/plugin-protocol';
import { allowsRemotePluginStatus } from '../../shared/ghost.js';
import { onRemoteStatusAccessChanged, remoteStatusAvailable } from './remoteStatus.js';
import { webContents } from 'electron';
import { activeOwnerScopeKey } from '../appSessionState.js';
import { sendToGhostLogic } from '../cindy-brain/runtime/electronSandboxAdapter.js';
import { readPluginHostUi } from '../mcp-integrations/plugin-app-registry.js';
import { NativePluginUiState } from './nativeState.js';
import { parsePluginUiInterests, parsePluginUiUpdates } from './pluginUiInterests.js';

export const nativePluginUi = new NativePluginUiState({
  owner: activeOwnerScopeKey,
  staticDraftAppend(interest) {
    const item = readPluginHostUi(interest.instanceId)?.host.contributions?.find(c => c.id === interest.id);
    return !!item && !item.dynamicItems && isDraftAppend(item);
  },
  messageHost(instance) {
    const entry = readPluginHostUi(instance);
    entry?.config.plugin!.assertCurrent();
    return entry?.host;
  },
  remoteAvailable: remoteStatusAvailable,
  authority(interest) {
    const entry = readPluginHostUi(interest.instanceId);
    if (!entry || entry.owner !== activeOwnerScopeKey()) return;
    const item = entry.host.contributions?.find(item => item.id === interest.id);
    if (!item || item.position === 'message.body' || item.position === 'tool.body') return;
    if (isDraftAppend(item) && (!interest.sessionId || interest.clientId || interest.deviceId)) return;
    if (interest.deviceId && !allowsRemotePluginStatus(entry.ghost, item)) return;
    return entry;
  },
  demand(instance, consumers) { sendToGhostLogic(instance, { type: 'ui-consumers', consumers }); },
  send(caller, epoch, updates) {
    const match = /^renderer:(\d+)$/.exec(caller);
    const window = match ? webContents.fromId(Number(match[1])) : undefined;
    if (!window || window.isDestroyed()) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
    window.send('plugin-ui:state', { epoch, updates });
  },
});

onRemoteStatusAccessChanged(() => nativePluginUi.refreshRemote());

export { parsePluginUiInterests };

export function publishPluginUiControl(instance: string, raw: unknown) {
  const updates = parsePluginUiUpdates(instance, raw);
  return { ok: true, observed: nativePluginUi.publishBatch(instance, updates) };
}
