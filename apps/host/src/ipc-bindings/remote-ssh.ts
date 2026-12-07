import type { HostSnapshot } from '@cindy/maker-remote-ssh';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import type { HostReplyScopeClaim } from '../assembly/context.js';
import { captureReplyIdentity } from '../assembly/reply-scope.js';
import type { createHostSshRuntime } from '../ssh/runtime.js';
import type { createHostIpcRoute } from '../ipc-route.mjs';
import type { HostIpcBinding, HostIpcResultFields } from './index.js';

export interface RemoteSshDeps {
  getSshRuntime(): ReturnType<typeof createHostSshRuntime> | null;
}

const INSTALL_CHANNEL = 'maker:remote-ssh:install-agent';
const PREPARE_CHANNEL = 'maker:remote-ssh:prepare-codex-daemon';

export const REMOTE_SSH_REPLY_SCOPE: HostReplyScopeClaim = {
  family: 'remote-ssh',
  replyChannels: [INSTALL_CHANNEL, PREPARE_CHANNEL],
  replyScope: ctx => captureReplyIdentity(() => ctx.remoteSsh.getSshRuntime()),
};

type LogEvent = Parameters<NonNullable<Parameters<typeof createHostIpcRoute>[0]['log']>>[0];

export function createHostIpcLogger(logger: {
  debug(message: string, event: LogEvent): void;
  warn(message: string, event: LogEvent): void;
}) {
  return (event: LogEvent) => {
    // A catalog probe must leave the profile unchanged, even on failure.
    if (event.channel === 'maker:remote-ssh:list-codex-models'
        || event.channel === INSTALL_CHANNEL || event.channel === PREPARE_CHANNEL) return;
    if (event.outcome === 'ok') logger.debug('ipc call', event);
    else logger.warn('ipc call', event);
  };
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
  [INSTALL_CHANNEL]: {
    result: { ok: 'required', result: 'required' },
    'result.result': { agentKind: 'required', ready: 'required', installed: 'required', installedVersion: 'required',
      nodeReady: 'required', nodeVersion: 'required', installDir: 'required', binaryPath: 'required', error: 'required' },
  },
  [PREPARE_CHANNEL]: { result: { ready: 'required' } },
  'maker:remote-ssh:list-codex-models': {
    'result[]': { id: 'required', name: 'required', source: 'required', connected: 'required',
      agents: 'required', auth: 'required', routing: 'required', models: 'required' },
    'result[].auth': { method: 'required', native: 'required' },
    'result[].routing': { codex: 'required' },
    'result[].routing.codex': { upstream: 'required', authStrategy: 'required' },
    'result[].models': { codex: 'required' },
    'result[].models.codex[]': { id: 'required', name: 'required', group: 'required', sortOrder: 'required',
      description: 'optional', contextWindow: 'required', efforts: 'required', defaultEffort: 'required',
      status: 'required', defaultEnabled: 'required', supportsFastMode: 'optional', supportsUltrafastMode: 'required',
      effortDisplayNames: 'optional', discoveredMetadata: 'required' },
    'result[].models.codex[].effortDisplayNames': { xhigh: 'required' },
    'result[].models.codex[].discoveredMetadata': { name: 'optional', description: 'optional',
      efforts: 'optional', defaultEffort: 'optional', supportsFastMode: 'optional' },
  },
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
  const runtime = () => {
    const value = deps.getSshRuntime();
    if (!value) throw createIpcError('PRECONDITION_FAILED', 'Host SSH runtime is not ready');
    return value;
  };
  return {
    'maker:remote-ssh:connect': async ([arg], ctx) => project(await runtime().pool.connect((arg as { id: string }).id, ctx.signal)),
    'maker:remote-ssh:disconnect': async ([arg], ctx) => {
      ctx.signal?.throwIfAborted();
      return project(await runtime().pool.disconnect((arg as { id: string }).id));
    },
    'maker:remote-ssh:list-codex-models': ([arg], ctx) =>
      runtime().codex.listProviders((arg as { id: string }).id, ctx.signal),
    [INSTALL_CHANNEL]: ([arg], ctx) => runtime().installCodex((arg as { id: string }).id, ctx.signal, ctx.checkBeforeReply),
    [PREPARE_CHANNEL]: ([arg], ctx) => runtime().codex.prepareDaemon((arg as { id: string }).id, ctx.signal, ctx.checkBeforeReply),
  };
}
