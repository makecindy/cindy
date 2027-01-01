import { CLOUD_CLIENT_CHANNELS } from '../../../desktop/src/shared/cloudSettingsChannels.js';
import {
  createCloudSessionOperations, type CloudSessionPorts,
} from '../../../desktop/src/main/cloud-settings-client/cloudSessionOperationsCore.js';
import { createCloudInstanceOperations } from '../../../desktop/src/main/cloud-settings-client/cloudInstanceOperationsCore.js';
import { cloudSettingsOperationHandlers } from '../../../desktop/src/main/cloud-settings-client/ipc.js';
import { CloudClientError } from '../../../desktop/src/main/cloud-settings-client/transport.js';

interface DocumentScope {
  readonly signal: AbortSignal;
  assertCurrent(): void;
}

type HostCloudPorts = CloudSessionPorts & {
  keepAlive: NonNullable<CloudSessionPorts['keepAlive']>;
  readonly lifetime: AbortSignal;
  readonly admission: DocumentScope | null;
};

export function createHostCloudSettingsOperations(ports: HostCloudPorts) {
  const sessions = createCloudSessionOperations(ports);
  const instances = createCloudInstanceOperations(ports);
  const handlers = cloudSettingsOperationHandlers({
    ...sessions,
    instancePolicy: instances.policy,
    instancePower: instances.power,
    instanceUpgrade: instances.upgrade,
  });
  type Name = keyof typeof handlers;
  type Wire = typeof CLOUD_CLIENT_CHANNELS[Name];
  const routes = new Map((Object.keys(handlers) as Name[]).map(name =>
    [CLOUD_CLIENT_CHANNELS[name], handlers[name]] as const));
  let nextId = 0;

  function attach(document: DocumentScope) {
    const ownerKey = ports.identity()?.key;
    const admission = ports.admission;
    if (!admission) throw new CloudClientError('CLOUD_SETTINGS_SCOPE_CHANGED');
    const retired = new AbortController();
    const signal = AbortSignal.any([ports.lifetime, document.signal, admission.signal, retired.signal]);
    const assertCurrent = () => {
      try {
        if (signal.aborted || !ownerKey || ports.identity()?.key !== ownerKey || ports.admission !== admission)
          throw new CloudClientError('CLOUD_SETTINGS_SCOPE_CHANGED');
        document.assertCurrent();
        admission.assertCurrent();
      } catch {
        retired.abort();
        throw new CloudClientError('CLOUD_SETTINGS_SCOPE_CHANGED');
      }
    };
    assertCurrent();
    const caller = { id: ++nextId, assertCurrent };
    signal.addEventListener('abort', () => {
      sessions.invalidate(caller.id);
      instances.invalidate(caller.id);
    }, { once: true });
    return async (channel: Wire, payload: unknown) => {
      assertCurrent();
      const handler = routes.get(channel);
      if (!handler) throw new CloudClientError('CLOUD_SETTINGS_UNSUPPORTED');
      const result = await handler(caller, payload);
      assertCurrent();
      return result;
    };
  }
  return { attach };
}
