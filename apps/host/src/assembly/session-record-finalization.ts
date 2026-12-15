import type { HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import {
  createSessionRecordFinalizationExecutor,
  type SessionRecordFinalizationChannel,
  type SessionRecordFinalizationServices,
} from '../agent/wave4/sessionRecordFinalizationCore.js';
import type { HostIpcBinding, HostIpcHandlerContext } from '../ipc-bindings/index.js';

export type SessionRecordFinalizationExecute = (
  request: HostIpcHandlerContext,
  channel: SessionRecordFinalizationChannel,
  args: readonly unknown[],
) => Promise<unknown>;

const writer = {
  access: 'write',
  nativeOnly: true,
  documentScope: 'connection',
  audience: ['local'],
  sender: 'trusted-app-renderer',
  contractVersion: 1,
  awaitsAcceptedWork: 'write',
} as const;

const id = { type: 'string', nonBlank: true } as const;

export const SESSION_RECORD_FINALIZATION_STAGING_ENTRIES = [
  {
    ...writer,
    channel: 'local-db:sessions:discard-unused',
    params: [id],
    result: { type: 'json' },
  },
  {
    ...writer,
    channel: 'local-db:sessions:patch-meta',
    params: [id, { type: 'json' }],
    result: { type: 'json' },
  },
  {
    ...writer,
    channel: 'local-db:sessions:project-archive',
    params: [{ type: 'json' }],
    result: { type: 'json' },
  },
] as const satisfies readonly HostIpcEntry[];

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
