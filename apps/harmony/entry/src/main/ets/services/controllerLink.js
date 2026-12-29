import { PROTOCOL_VERSION, SHARED_TASK_CAPABILITY, CONTROLLER_CAPABILITY_PLUGIN_ENGINE_SWITCH_INTENT_V1, CONTROLLER_CAPABILITY_SET_MODEL_EXPLICIT_PROVIDER_NULL_V1, CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1 } from './protocol.generated';

export const CONTROLLER_CAPABILITIES = [
  SHARED_TASK_CAPABILITY,
  CONTROLLER_CAPABILITY_PLUGIN_ENGINE_SWITCH_INTENT_V1,
  CONTROLLER_CAPABILITY_SET_MODEL_EXPLICIT_PROVIDER_NULL_V1,
  CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1,
];
export const DEFAULT_APP_VERSION = '0.1.0';
let currentAppVersion = DEFAULT_APP_VERSION;

export function setControllerAppVersion(version) {
  const trimmed = typeof version === 'string' ? version.trim() : '';
  currentAppVersion = trimmed || DEFAULT_APP_VERSION;
}

export function getControllerAppVersion() {
  return currentAppVersion;
}

export function openControllerLink(client, peer, appVersion = currentAppVersion) {
  const version = typeof appVersion === 'string' && appVersion.trim() ? appVersion.trim() : currentAppVersion;
  return client.openLink(peer, {
    controllerName: 'Cindy HarmonyOS',
    protocolVersion: PROTOCOL_VERSION,
    appVersion: version,
    capabilities: CONTROLLER_CAPABILITIES,
  });
}
