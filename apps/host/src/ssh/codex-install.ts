import {
  installRemoteAgent, PINNED_CODEX_RELEASE_VERSION, probeRemoteAgent, RemoteCodexInstallPreflightError,
  type RemoteHost,
} from '@cindy/maker-remote-ssh';
import { createIpcError, isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import type { createHostSshPool } from './pool.js';

const installed = () => ({
  ok: true as const,
  result: { agentKind: 'codex' as const, ready: true as const, installed: true as const,
    installedVersion: PINNED_CODEX_RELEASE_VERSION,
    // Keep the existing window envelope while redacting remote paths and diagnostics.
    nodeReady: false as const, nodeVersion: null, installDir: '', binaryPath: null, error: null },
});

const unknownReceipt = () => createIpcError('RESULT_UNKNOWN',
  'Remote Codex installation may have run. Check the remote installation before trying again');

function isPinnedVersion(version: string | null) {
  return version?.trim().split(/\s+/).at(-1) === PINNED_CODEX_RELEASE_VERSION;
}

/** One explicit action per endpoint in this owner runtime. */
export function createHostCodexInstaller(pool: ReturnType<typeof createHostSshPool>) {
  const inFlight = new Map<string, Promise<void>>();

  async function run(host: RemoteHost, assertAdmitted: () => void, callerSignal?: AbortSignal) {
    const connection = new AbortController();
    const signal = callerSignal ? AbortSignal.any([connection.signal, callerSignal]) : connection.signal;
    const checkConnection = () => {
      assertAdmitted();
      signal.throwIfAborted();
      if (pool.get(host.id) !== host || host.getStatus() !== 'ready') {
        throw createIpcError('SSH_NOT_CONNECTED', 'The SSH connection changed');
      }
    };
    const stop = host.onStatus(status => {
      if (status.status !== 'ready') {
        connection.abort(createIpcError('SSH_NOT_CONNECTED', 'The SSH connection changed'));
      }
    });
    try {
      const assertTarget = await pool.captureInstallTarget(host.config);
      await host.assertReadyHostKeyCurrent();
      const check = () => { assertTarget(); checkConnection(); };
      const reader: Pick<RemoteHost, 'exec'> = {
        exec: (command, opts) => host.exec(command, {
          ...opts, signal, maxOutputBytes: 128 * 1024, beforeDispatch: check, beforeInput: check,
        }),
      };
      const probe = await probeRemoteAgent(reader, 'codex', { missingCodexOnly: true });
      check();
      if (probe.installed) return;

      const writer: Pick<RemoteHost, 'exec'> = {
        async exec(command, opts) {
          let sent = false;
          let receipt;
          try {
            receipt = await host.exec(command, {
              ...opts, signal, maxOutputBytes: 512 * 1024, beforeDispatch: check,
              beforeInput: () => { check(); sent = true; },
            });
          } catch (error) {
            if (sent) throw unknownReceipt();
            throw error;
          }
          if (receipt.truncated || receipt.exitCode == null || receipt.signal
              || (receipt.exitCode === 0 && !receipt.stdout.split(/\r?\n/).some(line =>
                line.startsWith('READY ') && isPinnedVersion(line)))) throw unknownReceipt();
          return receipt;
        },
      };
      const result = await installRemoteAgent(writer, 'codex', undefined, undefined,
        { copyCodexLogin: false, missingCodexOnly: true });
      if (!result.ready || !isPinnedVersion(result.installedVersion)) {
        throw createIpcError('SSH_INSTALL_FAILED', 'Remote Codex installation did not finish');
      }
    } catch (error) {
      assertAdmitted();
      if (error instanceof RemoteCodexInstallPreflightError) {
        if (error.reason === 'incompatible') {
          throw createIpcError('REMOTE_CODEX_INCOMPATIBLE', 'The existing managed Codex installation needs a separate upgrade');
        }
        if (error.reason === 'busy') {
          throw createIpcError('PRECONDITION_FAILED', 'A remote Codex installation is already in progress');
        }
      }
      if (isIpcError(error)) throw error;
      signal.throwIfAborted();
      if ((error as { code?: string })?.code === 'SSH_HOST_UNVERIFIED') {
        throw createIpcError('SSH_HOST_UNVERIFIED', 'SSH host key was not confirmed');
      }
      throw createIpcError('SSH_INSTALL_FAILED', 'Could not check or install remote Codex');
    } finally {
      stop();
    }
  }

  return async (id: string, signal?: AbortSignal) => {
    const assertAdmitted = pool.captureAdmission();
    signal?.throwIfAborted();
    const host = await pool.connectForInstall(id, signal);
    assertAdmitted();
    signal?.throwIfAborted();
    const { hostname, port, user } = host.config;
    const target = JSON.stringify([hostname.toLowerCase(), port, user]);
    let pending = inFlight.get(target);
    if (!pending) {
      pending = run(host, assertAdmitted, signal).finally(() => inFlight.delete(target));
      inFlight.set(target, pending);
    }
    await pending;
    assertAdmitted();
    signal?.throwIfAborted();
    return installed();
  };
}
