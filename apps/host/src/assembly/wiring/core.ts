import { publishHostComposerDraftChanges } from '../../agent/composer-drafts.js';
import type { HostAssemblySources } from '../context.js';
import type { SharedWiringServices } from './services.js';

function registerComposerDraftPush(eventHub: CoreServices['eventHub']) {
  if (typeof eventHub?.publish === 'function' && typeof eventHub?.subscribe === 'function') {
    publishHostComposerDraftChanges(event => eventHub.publish(event));
  }
  return eventHub;
}

export interface CoreServices extends Pick<SharedWiringServices,
  'account' | 'accountUser' | 'eventHub' | 'inputQueue' | 'profileDir' | 'runtime' | 'taskWriteAdmission'
> {
  readonly admission?: HostAssemblySources['admission'];
  readonly assertHostIpcWritable: HostAssemblySources['assertWritable'];
  readonly currentDeviceId: string | null;
  readonly currentSessionToken: string | null;
}

export function wireCore(ports: CoreServices) {
  return {
    admission: ports.admission,
    profileDir: ports.profileDir,
    runtime: ports.runtime,
    readAccountSnapshot: () => ({
      authenticated: ports.account.authenticated,
      realm: ports.account.realm,
      accountOwner: ports.accountUser?.id ?? null,
      runtimeOwner: ports.runtime.owner,
      token: ports.currentSessionToken,
      device: ports.currentDeviceId,
    }),
    eventHub: registerComposerDraftPush(ports.eventHub),
    assertWritable: ports.assertHostIpcWritable,
    localDbAdmission: ports.taskWriteAdmission,
    profileHoldGeneration: () => ports.inputQueue.profileHoldGeneration(),
  } satisfies Partial<HostAssemblySources>;
}
