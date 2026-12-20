import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import {
  createSessionRecordFinalizationExecutor,
  type SessionRecordFinalizationChannel,
  type SessionRecordFinalizationServices,
} from '../agent/wave4/sessionRecordFinalizationCore.js';
import type { HostIpcBinding, HostIpcHandlerContext } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly sessionRecordFinalization?: SessionRecordFinalizationExecute;
  }
}

export type SessionRecordFinalizationExecute = (
  request: HostIpcHandlerContext,
  channel: SessionRecordFinalizationChannel,
  args: readonly unknown[],
) => Promise<unknown>;

export const SESSION_RECORD_FINALIZATION_ENTRIES = HOST_IPC_FAMILIES['session-record-finalization'];

export function wireSessionRecordFinalization(ports: SessionRecordFinalizationServices): {
  readonly sessionRecordFinalization: SessionRecordFinalizationExecute;
} {
  return {
    sessionRecordFinalization: (request, channel, args) =>
      createSessionRecordFinalizationExecutor(ports)(request, channel, args),
  };
}

export function createSessionRecordFinalizationBindings(
  execute: SessionRecordFinalizationExecute,
): Record<SessionRecordFinalizationChannel, HostIpcBinding> {
  const bind = (channel: SessionRecordFinalizationChannel): HostIpcBinding =>
    (args, request) => execute(request, channel, args);
  return {
    'local-db:sessions:discard-unused': bind('local-db:sessions:discard-unused'),
    'local-db:sessions:patch-meta': bind('local-db:sessions:patch-meta'),
    'local-db:sessions:project-archive': bind('local-db:sessions:project-archive'),
  };
}

export const sessionRecordFinalization = {
  family: 'session-record-finalization',
  ports: { sessionRecordFinalization: 'lazy' },
  resultFields: {},
  bind(ctx) {
    return createSessionRecordFinalizationBindings((request, channel, args) => {
      const execute = ctx.sessionRecordFinalization;
      if (!execute) throwIpcError('PRECONDITION_FAILED', 'Original session record writer unavailable');
      return execute(request, channel, args);
    });
  },
} satisfies HostFamilyAssembly;
