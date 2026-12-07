import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import {
  probeRemoteAgent, RemoteCodexInstallPreflightError, type RemoteHost,
} from '@cindy/maker-remote-ssh';
import {
  probeSshCodexDaemon, startSshCodexDaemonIfStopped,
} from '../../../desktop/src/main/maker-host/codex-remote-transport.js';
import { createIpcError, isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import type { createHostSshPool } from './pool.js';
import { captureSshActionTarget, waitForAction, type SharedAction } from './explicit-action.js';

type VerifyLogin = (host: RemoteHost, socketPath: string, check: () => void, signal: AbortSignal) => Promise<void>;

function unknownReceipt() {
  return createIpcError('RESULT_UNKNOWN', 'Remote Codex may have started. Check its status before trying again');
}

async function startStoppedDaemon(host: RemoteHost, check: () => void, signal: AbortSignal) {
  let sent = false;
  const writer: Pick<RemoteHost, 'exec'> = {
    exec: (command, opts) => host.exec(command, {
      ...opts, signal, beforeDispatch: check, beforeInput: () => { check(); sent = true; },
    }),
  };
  const receipt = await startSshCodexDaemonIfStopped(writer).catch(error => {
    if (sent) throw unknownReceipt();
    throw error;
  });
  if (receipt.exitCode == null || receipt.signal || receipt.truncated) throw unknownReceipt();
  if (receipt.exitCode === 76) {
    throw createIpcError('REMOTE_CODEX_INCOMPATIBLE', 'The remote Codex version changed before startup');
  }
  if (receipt.exitCode !== 0) {
    throw createIpcError('REMOTE_CODEX_DAEMON_UNAVAILABLE', 'Could not prepare the remote Codex daemon');
  }
}

/** Explicit action scoped to one admitted SSH connection and managed Codex installation. */
export function createHostCodexDaemonPreparation(pool: ReturnType<typeof createHostSshPool>, verifyLogin: VerifyLogin) {
  const inFlight = new Map<string, SharedAction<boolean>>();

  async function run(host: RemoteHost, admitted: () => void, assertTarget: () => void, actionSignal: AbortSignal) {
    const connection = new AbortController();
    const signal = AbortSignal.any([actionSignal, connection.signal]);
    const stop = host.onStatus(({ status }) => {
      if (status !== 'ready') connection.abort(createIpcError('SSH_NOT_CONNECTED', 'The SSH connection changed'));
    });
    try {
      const check = () => {
        admitted();
        signal.throwIfAborted();
        assertTarget();
      };
      const reader: Pick<RemoteHost, 'exec'> = {
        exec: (command, opts) => host.exec(command, {
          ...opts, signal, maxOutputBytes: opts?.maxOutputBytes ?? 128 * 1024,
          beforeDispatch: check, beforeInput: check,
        }),
      };
      const installation = await probeRemoteAgent(reader, 'codex', { missingCodexOnly: true });
      check();
      if (!installation.installed) throw createIpcError('REMOTE_CODEX_NOT_INSTALLED', 'Codex is not installed on the SSH host');
      const probe = () => probeSshCodexDaemon(reader, check, true);
      let socketPath: string;
      let dispatched = false;
      try {
        socketPath = await probe();
      } catch (error) {
        if (!isIpcError(error) || error.code !== 'REMOTE_CODEX_DAEMON_UNAVAILABLE') throw error;
        await startStoppedDaemon(host, check, signal);
        dispatched = true;
        socketPath = await probe();
      }
      check();
      await verifyLogin(host, socketPath, check, signal);
      check();
      return dispatched;
    } catch (error) {
      if (isIpcError(error) && error.code === 'RESULT_UNKNOWN') throw error;
      admitted();
      if (isIpcError(error)) throw error;
      signal.throwIfAborted();
      if (error instanceof RemoteCodexInstallPreflightError) {
        if (error.reason === 'incompatible') {
          throw createIpcError('REMOTE_CODEX_INCOMPATIBLE', 'The existing managed Codex installation needs a separate upgrade');
        }
        if (error.reason === 'busy') throw createIpcError('PRECONDITION_FAILED', 'A remote Codex installation is in progress');
      }
      throw createIpcError('SSH_EXEC_FAILED', 'Could not verify the remote Codex daemon');
    } finally {
      stop();
    }
  }

  return async (id: string, signal?: AbortSignal, checkBeforeReply?: HostIpcHandlerContext['checkBeforeReply']) => {
    const admitted = pool.captureAdmission();
    signal?.throwIfAborted();
    const host = await pool.connectForExplicitAction(id, signal);
    admitted();
    const { identity, assertTarget } = await captureSshActionTarget(pool, host);
    admitted();
    assertTarget();
    const dispatched = await waitForAction(inFlight, JSON.stringify([id, identity]), signal, shared =>
      run(host, admitted, assertTarget, shared));
    admitted();
    signal?.throwIfAborted();
    const check = () => {
      try { assertTarget(); } catch (error) { throw dispatched ? unknownReceipt() : error; }
    };
    check();
    checkBeforeReply?.(async () => check);
    return { ready: true as const };
  };
}
