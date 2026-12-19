import { createLogger } from '../logger.js';
import { hasCompanionPayloadPlugins, readRuntimePluginSettings, readTaskRuntimePluginSettings } from './runtime-plugin-settings.js';
import { getGhostRuntimePluginControl } from '../cindy-brain/index.js';
import { createRuntimeModelRequestProxyPolicy } from '../maker-ipc/runtimeModelRequestCore.js';
import { createCompanionPiModelRequestControlResolver } from '../maker-ipc/runtimePlugins.js';
import { readCompanionPayloadTargets } from '../maker-ipc/companionPayloadPluginScope.js';

const log = createLogger('runtime-plugin-request');

export const {
  withScopedRuntimeModelRequestPolicy: withRuntimeModelRequestPolicy,
  transformWebSocketModelRequest,
  prepareManagedModelRequest,
} = createRuntimeModelRequestProxyPolicy({
  control: () => getGhostRuntimePluginControl(),
  readSettings: (sessionId) => readRuntimePluginSettings(sessionId),
  readTaskSettings: (sessionId) => readTaskRuntimePluginSettings(sessionId),
  hasCompanionPayloadPlugins,
  readCompanionPayloadTargets,
  changed: (sessionId, pluginId, phase) => log.info('runtime plugin changed model request', { sessionId, pluginId, phase }),
});

export const resolveCompanionPiModelRequestControl = createCompanionPiModelRequestControlResolver({
  control: () => getGhostRuntimePluginControl(),
  readTaskSettings: (sessionId) => readTaskRuntimePluginSettings(sessionId),
  hasCompanionPayloadPlugins,
  readCompanionPayloadTargets,
  changed: (sessionId, pluginId, phase) => log.info('runtime plugin changed model request', { sessionId, pluginId, phase }),
});
