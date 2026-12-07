import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import {
  probeRemoteAgent, RemoteCodexInstallPreflightError, type RemoteHost,
} from '@cindy/maker-remote-ssh';
import {
  DAEMON_PREPARE_ALREADY_READY, DAEMON_PREPARE_DISPATCHED, probeSshCodexDaemon, startSshCodexDaemonIfStopped,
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
  const dispatched = receipt.stdout.includes(DAEMON_PREPARE_DISPATCHED);
  if (receipt.exitCode === 0) return dispatched || !receipt.stdout.includes(DAEMON_PREPARE_ALREADY_READY);
  if (dispatched) throw unknownReceipt();
  switch (receipt.exitCode) {
    case 73: throw createIpcError('PRECONDITION_FAILED', 'Could not reserve remote Codex daemon startup; try again');
    case 74: throw createIpcError('SSH_EXEC_FAILED', 'Could not verify the remote Codex daemon status');
    case 75: throw createIpcError('PRECONDITION_FAILED', 'Another computer may be preparing remote Codex; try again after it finishes');
    case 76: throw createIpcError('REMOTE_CODEX_INCOMPATIBLE', 'The remote Codex version changed before startup');
    case 77: throw createIpcError('SSH_EXEC_FAILED', 'Permission denied reading the SSH Codex daemon socket');
    case 78: throw createIpcError('SSH_EXEC_FAILED', 'SSH Codex startup requires flock on Linux or lockf on macOS');
    default: throw unknownReceipt();
  }
}

/** Explicit action scoped to one admitted SSH connection and managed Codex installation. */
export function createHostCodexDaemonPreparation(pool: ReturnType<typeof createHostSshPool>, verifyLogin: VerifyLogin) {
  const inFlight = new Map<string, SharedAction<{ dispatched: boolean; error?: Error }>>();

  async function run(host: RemoteHost, admitted: () => void, assertTarget: () => void, actionSignal: AbortSignal) {
    const connection = new AbortController();
    const signal = AbortSignal.any([actionSignal, connection.signal]);
    const stop = host.onStatus(({ status }) => {
      if (status !== 'ready') connection.abort(createIpcError('SSH_NOT_CONNECTED', 'The SSH connection changed'));
    });
    let dispatched = false;
    try {
      // Login and socket checks can settle a sent startup during a hold.
      const check = () => {
        pool.assertReplyIdentity();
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
      try {
        socketPath = await probe();
      } catch (error) {
        if (!isIpcError(error) || error.code !== 'REMOTE_CODEX_DAEMON_UNAVAILABLE') throw error;
        dispatched = await startStoppedDaemon(host, () => { admitted(); check(); }, signal);
        socketPath = await probe();
      }
      check();
      await verifyLogin(host, socketPath, check, signal);
      check();
      return { dispatched };
    } catch (error) {
      pool.assertReplyIdentity();
      if (isIpcError(error) && error.code === 'RESULT_UNKNOWN') throw error;
      // Once startup may have happened, target invalidation is a lost outcome.
      // The route separately rejects changes of the authenticated owner.
      if (dispatched) {
        try { assertTarget(); } catch { throw unknownReceipt(); }
      }
      if (isIpcError(error)) {
        if (dispatched) return { dispatched, error };
        throw error;
      }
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
    checkBeforeReply?.(async () => pool.assertReplyIdentity);
    signal?.throwIfAborted();
    const host = await pool.connectForExplicitAction(id, signal);
    admitted();
    const { identity, assertTarget } = await captureSshActionTarget(pool, host);
    admitted();
    assertTarget();
    const { dispatched, error } = await waitForAction(inFlight, JSON.stringify([id, identity]), signal, shared =>
      run(host, admitted, assertTarget, shared));
    const check = () => {
      pool.assertReplyIdentity();
      try { assertTarget(); } catch (error) { throw dispatched ? unknownReceipt() : error; }
    };
    check();
    signal?.throwIfAborted();
    checkBeforeReply?.(async () => check);
    if (error) throw error;
    return { ready: true as const };
  };
}
