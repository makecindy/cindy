import {
  AppServerResponseError, CodexAppServerClient, listCodexModels,
  type CodexModelListResponse, type Logger,
} from '@cindy/maker-core';
import type { RemoteHost } from '@cindy/maker-remote-ssh';
import type { ProviderView } from '@cindy/model-providers';
import {
  createSshDaemonTransport, probeSshCodexDaemon,
} from '../../../desktop/src/main/maker-host/codex-remote-transport.js';
import { createRemoteAgentFileOps } from '../../../desktop/src/main/maker-host/remote-agent-file-ops.js';
import { createMakerLogger } from '../../../desktop/src/main/maker-host/logger-adapter.js';
import { remoteCodexProvider } from '../../../desktop/src/main/maker-host/ssh-codex-models.js';
import { createIpcError, isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import type { SupportedLocale } from '../../../desktop/src/shared/locale.js';
import { createHostCodexDaemonPreparation } from './codex-daemon.js';
import type { createHostSshPool } from './pool.js';
import { assertSshDispatchHost } from './task-dispatch.js';

type Pool = ReturnType<typeof createHostSshPool>;

const quiet: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => quiet };

export function createHostSshCodex(pool: Pool) {
  const logger = createMakerLogger('host-ssh-codex');
  function ready(hostId: string) {
    const check = pool.captureAdmission();
    const host = pool.get(hostId);
    if (!host || host.getStatus() !== 'ready') {
      throw createIpcError('SSH_NOT_CONNECTED', 'Connect to the SSH host first');
    }
    return { host, check };
  }

  function transport(host: RemoteHost, assertCurrent: () => void, socketPath?: string, log = logger) {
    return createSshDaemonTransport({
      remoteHost: host, logger: log, autoStartDaemon: false, sourceAgentProxy: false,
      redactRemoteDiagnostics: true, assertCurrent, socketPath,
    });
  }

  async function withSignedInDaemon<T>(
    host: RemoteHost, socketPath: string, assertCurrent: () => void, signal: AbortSignal | undefined,
    consume: (request: <R>(method: string, params: unknown) => Promise<R>) => Promise<T>,
  ): Promise<T> {
    const client = new CodexAppServerClient({
      createTransport: () => transport(host, assertCurrent, socketPath, quiet), logger: quiet,
    });
    const close = () => { void client.close(); };
    let initializing = false;
    signal?.addEventListener('abort', close, { once: true });
    try {
      assertCurrent();
      client.start();
      const deadline = Date.now() + 12_000;
      const request = <R>(method: string, params: unknown): Promise<R> => {
        assertCurrent();
        const timeoutMs = deadline - Date.now();
        if (timeoutMs <= 0) throw createIpcError('SSH_EXEC_FAILED', 'SSH Codex daemon check timed out; try again');
        return client.request<R>(method, params, { timeoutMs });
      };
      initializing = true;
      await request('initialize', { clientInfo: { name: 'cindy', version: '0.0.0' } });
      initializing = false;
      const status = await request<{ account?: { type?: string } | null }>('account/read', { refreshToken: false });
      assertCurrent();
      if (status?.account === null || status?.account?.type === 'apiKey') {
        throw createIpcError('REMOTE_CODEX_NOT_SIGNED_IN', 'Sign in to Codex on the SSH host');
      }
      if (status?.account?.type !== 'chatgpt') {
        throw createIpcError('REMOTE_CODEX_INCOMPATIBLE', 'The SSH Codex daemon returned an incompatible account status');
      }
      return await consume(request);
    } catch (error) {
      assertCurrent();
      if (isIpcError(error)) throw error;
      if (error instanceof AppServerResponseError && error.code === -32601) {
        throw createIpcError('REMOTE_CODEX_INCOMPATIBLE', 'The SSH Codex daemon does not support account or catalog reads');
      }
      if (initializing) throw createIpcError('REMOTE_CODEX_DAEMON_UNAVAILABLE', 'The SSH Codex daemon is not ready');
      throw createIpcError('SSH_EXEC_FAILED', 'Could not read from the SSH Codex daemon; reconnect and try again');
    } finally {
      signal?.removeEventListener('abort', close);
      await client.close();
    }
  }

  async function listReadyProviders(host: RemoteHost, assertCurrent: () => void, signal?: AbortSignal): Promise<ProviderView[]> {
    const socketPath = await probeSshCodexDaemon(host, assertCurrent);
    return withSignedInDaemon(host, socketPath, assertCurrent, signal, async request => {
      const models = await listCodexModels(cursor =>
        request<CodexModelListResponse>('model/list', { cursor, limit: 100, includeHidden: false }));
      const provider = remoteCodexProvider(models);
      if (!provider.models.codex?.length) throw createIpcError('SSH_EXEC_FAILED', 'SSH Codex returned no selectable models');
      return [provider];
    });
  }

  return {
    listReadyProviders,
    prepareDaemon: createHostCodexDaemonPreparation(pool, (host, socketPath, check, signal) =>
      withSignedInDaemon(host, socketPath, check, signal, async () => {})),
    async listProviders(id: string, signal?: AbortSignal, requestLocale?: SupportedLocale): Promise<ProviderView[]> {
      const check = pool.captureAdmission();
      signal?.throwIfAborted();
      const host = await pool.connectForCatalog(id, signal, requestLocale);
      let disconnected = false;
      const stop = host.onStatus(status => { if (status.status !== 'ready') disconnected = true; });
      const assertCurrent = () => {
        check();
        signal?.throwIfAborted();
        if (disconnected || pool.get(id) !== host || host.getStatus() !== 'ready') {
          throw createIpcError('SSH_NOT_CONNECTED', 'The SSH connection changed');
        }
      };
      try {
        const providers = await listReadyProviders(host, assertCurrent, signal);
        assertCurrent();
        return providers;
      } catch (error) {
        assertCurrent();
        if (isIpcError(error)) throw error;
        throw createIpcError('SSH_EXEC_FAILED', 'Could not read the SSH Codex catalog; reconnect and try again');
      } finally {
        stop();
      }
    },
    async prepareRemote(id: string) {
      const { host, check } = ready(id);
      await pool.assertConfigured(host.config);
      check();
      if (ready(id).host !== host) throw createIpcError('SSH_NOT_CONNECTED', 'The SSH connection changed');
      return { extraArgs: [], extraEnv: {}, codexProxyActive: false, codexBrowserUseAvailable: false };
    },
    getRemoteCodexTransport(id: string) {
      const { host, check } = ready(id);
      return transport(host, () => { check(); assertSshDispatchHost(id); });
    },
    getRemoteAgentFileOps(id: string) {
      const { host, check } = ready(id);
      return createRemoteAgentFileOps(host, check);
    },
  };
}
