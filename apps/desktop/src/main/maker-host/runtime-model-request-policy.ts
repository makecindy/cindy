import { createLogger } from '../logger.js';
import { hasCompanionPayloadPlugins, readRuntimePluginSettings, readTaskRuntimePluginSettings } from './runtime-plugin-settings.js';
import { getGhostRuntimePluginControl, pluginRequiresFullModelHistory } from '../cindy-brain/index.js';
import { createRuntimeModelRequestProxyPolicy } from '../maker-ipc/runtimeModelRequestCore.js';
import { readCompanionPayloadTargets } from '../maker-ipc/companionPayloadPluginScope.js';

const log = createLogger('runtime-plugin-request');

export const {
  requiresFullModelHistory,
  withScopedRuntimeModelRequestPolicy: withRuntimeModelRequestPolicy,
  transformWebSocketModelRequest,
  prepareManagedModelRequest,
} = createRuntimeModelRequestProxyPolicy({
  control: () => getGhostRuntimePluginControl(),
  readSettings: (sessionId) => readRuntimePluginSettings(sessionId),
  readTaskSettings: (sessionId) => readTaskRuntimePluginSettings(sessionId),
  hasCompanionPayloadPlugins,
  readCompanionPayloadTargets,
  pluginRequiresFullModelHistory: (...args) => pluginRequiresFullModelHistory(...args),
  changed: (sessionId, pluginId, phase) => log.info('runtime plugin changed model request', { sessionId, pluginId, phase }),
});
