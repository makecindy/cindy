import { createLogger } from '../logger.js';
import { hasCompanionPayloadPlugins, readRuntimePluginSettings, readTaskRuntimePluginSettings } from './runtime-plugin-settings.js';
import { getGhostRuntimePluginControl } from '../cindy-brain/index.js';
import { createRuntimeModelRequestProxyPolicy } from '../maker-ipc/runtimeModelRequestCore.js';
import { readCompanionPayloadTargets } from '../maker-ipc/companionPayloadPluginScope.js';
import { createRemoteModelRequestReviewer } from '../maker-ipc/remoteModelRequestCore.js';
import type { RemoteModelRequestHostPort, RemoteModelRequestSessionPort } from '../remote-agent/modelRequest.js';
import { getPluginHarnessRegistry } from '../cindy-brain/pluginHarnesses.js';
import { readClaudeApiKey } from './auth-adapters.js';
import { hasClaudeNativeLogin } from './claude-native-auth.js';
import { bindHostedModelRequests } from './hosted-model-request-control.js';
import { claudeModelRequestBodyReachable, managedModelRequestBodyReachable } from './model-request-route-support.js';
import { isXaiSubscriptionProviderId } from './subscription-account-auth.js';

const log = createLogger('runtime-plugin-request');

export const {
  runPayload,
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

export const remoteModelRequestSessionPort: RemoteModelRequestSessionPort = createRemoteModelRequestReviewer({
  control: () => getGhostRuntimePluginControl(),
  runPayload,
  readSettings: readRuntimePluginSettings,
  readTaskSettings: readTaskRuntimePluginSettings,
  hasCompanionPayloadPlugins,
  readCompanionPayloadTargets,
  unsupported: (sessionId, pluginId, reason) => log.info('remote task model request control unavailable', { sessionId, pluginId, reason }),
});

export const remoteModelRequestHostPort: RemoteModelRequestHostPort = {
  bind: bindHostedModelRequests,
  supportsRoute({ kind, providerId, model }) {
    if (kind === 'claude-code') {
      return claudeModelRequestBodyReachable({ providerId, model }, { readClaudeApiKey, hasClaudeNativeLogin });
    }
    if (kind !== 'acp') return true;
    return managedModelRequestBodyReachable(providerId, {
      readHostModelRouting: key => getPluginHarnessRegistry().list().find(harness => harness.key === key)?.hostModelRouting,
      isXaiSubscriptionProviderId,
    });
  },
};
