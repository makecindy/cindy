import type { HostSnapshot } from '@cindy/maker-remote-ssh';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import type { createHostSshCodex } from '../ssh/codex.js';
import type { createHostSshPool } from '../ssh/pool.js';
import type { HostIpcBinding, HostIpcResultFields } from './index.js';

export interface RemoteSshDeps {
  getSshPool(): ReturnType<typeof createHostSshPool> | null;
  getSshCodex(): ReturnType<typeof createHostSshCodex> | null;
}

const RESULT_FIELDS = {
  result: { host: 'required' },
  'result.host': { config: 'required', status: 'required', statusChangedAt: 'required', lastAuthLabel: 'optional' },
  'result.host.config': { id: 'required', hostname: 'required', port: 'required', user: 'required',
    authMethod: 'required', identityFileConfigured: 'required', source: 'required', managedByCindy: 'required' },
} as const;

export const REMOTE_SSH_RESULT_FIELDS = {
  'maker:remote-ssh:connect': RESULT_FIELDS,
  'maker:remote-ssh:disconnect': RESULT_FIELDS,
} as const satisfies HostIpcResultFields;

function project(snapshot: HostSnapshot | null) {
  if (!snapshot) return { host: null };
  const { id, hostname, port, user, authMethod, identityFile, source, managedByCindy } = snapshot.config;
  return { host: {
    config: { id, hostname, port, user, authMethod, identityFileConfigured: Boolean(identityFile), source, managedByCindy },
    status: snapshot.status,
    statusChangedAt: snapshot.statusChangedAt,
    ...(snapshot.lastAuthLabel ? { lastAuthLabel: snapshot.lastAuthLabel } : {}),
  } };
}

export function remoteSshIpcBindings(deps: RemoteSshDeps): Record<string, HostIpcBinding> {
  const pool = () => {
    const value = deps.getSshPool();
    if (!value) throw createIpcError('PRECONDITION_FAILED', 'Host SSH runtime is not ready');
    return value;
  };
  return {
    'maker:remote-ssh:connect': async ([arg], ctx) => project(await pool().connect((arg as { id: string }).id, ctx.signal)),
    'maker:remote-ssh:disconnect': async ([arg], ctx) => {
      ctx.signal?.throwIfAborted();
      return project(await pool().disconnect((arg as { id: string }).id));
    },
    'maker:remote-ssh:list-codex-models': ([arg], ctx) => {
      const codex = deps.getSshCodex();
      if (!codex) throw createIpcError('PRECONDITION_FAILED', 'Host SSH runtime is not ready');
      return codex.listProviders((arg as { id: string }).id, ctx.signal);
    },
  };
}
