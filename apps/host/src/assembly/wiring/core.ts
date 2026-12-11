import type { HostAssemblySources } from '../context.js';
import type { SharedWiringServices } from './services.js';

export interface CoreServices extends Pick<SharedWiringServices, 'eventHub' | 'inputQueue' | 'profileDir' | 'runtime' | 'taskWriteAdmission'> {
  readonly assertHostIpcWritable: HostAssemblySources['assertWritable'];
}

export function wireCore(ports: CoreServices) {
  return {
    profileDir: ports.profileDir,
    runtime: ports.runtime,
    eventHub: ports.eventHub,
    assertWritable: ports.assertHostIpcWritable,
    localDbAdmission: ports.taskWriteAdmission,
    profileHoldGeneration: () => ports.inputQueue.profileHoldGeneration(),
  } satisfies Partial<HostAssemblySources>;
}
