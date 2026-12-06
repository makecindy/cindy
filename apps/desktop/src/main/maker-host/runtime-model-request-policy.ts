/** Desktop platform assembly for cross-Harness `will-model-request` proxy policy. */
import { createLogger } from '../logger.js';
import { hasCompanionPayloadPlugins, readRuntimePluginSettings } from './runtime-plugin-settings.js';
import { getGhostRuntimePluginControl } from '../cindy-brain/index.js';
import { createRuntimeModelRequestProxyPolicy } from '../maker-ipc/runtimeModelRequestCore.js';
import { readCompanionPayloadTargets } from '../maker-ipc/companionPayloadPluginScope.js';

const log = createLogger('runtime-plugin-request');

export const {
  withScopedRuntimeModelRequestPolicy: withRuntimeModelRequestPolicy,
  transformWebSocketModelRequest,
} = createRuntimeModelRequestProxyPolicy({
  control: () => getGhostRuntimePluginControl(),
  readSettings: (sessionId) => readRuntimePluginSettings(sessionId),
  hasCompanionPayloadPlugins,
  readCompanionPayloadTargets,
  changed: (sessionId, pluginId, phase) => log.info('runtime plugin changed model request', { sessionId, pluginId, phase }),
});
