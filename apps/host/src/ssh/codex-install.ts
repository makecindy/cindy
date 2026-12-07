import {
  connectionIdentity, installRemoteAgent, PINNED_CODEX_RELEASE_VERSION, probeRemoteAgent, RemoteCodexInstallPreflightError,
  type RemoteHost,
} from '@cindy/maker-remote-ssh';
import { createIpcError, isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { captureReplyIdentity } from '../assembly/reply-scope.js';
import { pathRevision, type createHostSshPool } from './pool.js';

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

interface SharedAction<T> {
  abort: AbortController;
  promise: Promise<T>;
  waiters: number;
}

async function waitForAction<T>(
  pending: Map<string, SharedAction<T>>,
  key: string,
  signal: AbortSignal | undefined,
  start: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  let action = pending.get(key);
  if (!action) {
    const abort = new AbortController();
    const promise = start(abort.signal);
    const created = { abort, promise, waiters: 0 };
    action = created;
    pending.set(key, created);
    const forget = () => { if (pending.get(key) === created) pending.delete(key); };
    void promise.then(forget, forget);
  }
  action.waiters++;
  const cancelled = Promise.withResolvers<never>();
  const onAbort = () => cancelled.reject(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    if (signal?.aborted) onAbort();
    return await Promise.race([action.promise, cancelled.promise]);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (--action.waiters === 0 && pending.get(key) === action) {
      pending.delete(key);
      action.abort.abort();
    }
  }
}

/** One explicit action per verified endpoint in this owner runtime. */
export function createHostCodexInstaller(pool: ReturnType<typeof createHostSshPool>) {
  const connecting = new Map<string, SharedAction<RemoteHost>>();
  const installing = new Map<string, SharedAction<boolean>>();

  async function run(host: RemoteHost, assertAdmitted: () => void, assertTarget: () => void, actionSignal: AbortSignal) {
    const connection = new AbortController();
    const signal = AbortSignal.any([connection.signal, actionSignal]);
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
    let sent = false;
    try {
      const check = () => { checkConnection(); assertTarget(); };
      const reader: Pick<RemoteHost, 'exec'> = {
        exec: (command, opts) => host.exec(command, {
          ...opts, signal, maxOutputBytes: 128 * 1024, beforeDispatch: check, beforeInput: check,
        }),
      };
      const probe = await probeRemoteAgent(reader, 'codex', { missingCodexOnly: true });
      if (probe.installed) return false;
      check();

      const writer: Pick<RemoteHost, 'exec'> = {
        async exec(command, opts) {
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
      if (result.codexCompletionMarkerFailed) {
        throw createIpcError('SSH_INSTALL_FAILED',
          'Remote Codex was installed but its completion marker could not be saved. Check the managed installation on the SSH host');
      }
      if (!result.ready || !isPinnedVersion(result.installedVersion)) {
        throw createIpcError('SSH_INSTALL_FAILED', 'Remote Codex installation did not finish');
      }
      return true;
    } catch (error) {
      // A same-owner hold can reject a dispatch, but cannot make an already
      // dispatched write safe to retry. The route separately fences the owner.
      if (isIpcError(error) && error.code === 'RESULT_UNKNOWN') throw error;
      if (!sent) assertAdmitted();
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
      throw createIpcError('SSH_INSTALL_FAILED', 'Could not check or install remote Codex');
    } finally {
      stop();
    }
  }

  return async (id: string, signal?: AbortSignal, checkBeforeReply?: HostIpcHandlerContext['checkBeforeReply']) => {
    const assertAdmitted = pool.captureAdmission();
    const host = await waitForAction(connecting, id, signal, shared => pool.connectForInstall(id, shared));
    assertAdmitted();
    signal?.throwIfAborted();
    const config = host.config;
    const identityFile = config.authMethod === 'key' ? config.identityFile : undefined;
    const identityRevision = identityFile ? pathRevision(identityFile) : null;
    const assertConfigured = await pool.captureInstallTarget(config);
    const key = await host.captureReadyHostKey().catch(error => {
      if ((error as { code?: string })?.code === 'SSH_HOST_UNVERIFIED') {
        throw createIpcError('SSH_HOST_UNVERIFIED', 'SSH host key was not confirmed');
      }
      throw error;
    });
    const assertConnection = () => {
      try {
        if (pool.get(id) === host) { key.assertCurrent(); return; }
      } catch {}
      throw createIpcError('SSH_NOT_CONNECTED', 'The SSH connection changed');
    };
    const assertTarget = () => { assertConnection(); assertConfigured(); };
    assertAdmitted();
    assertTarget();
    const target = JSON.stringify([connectionIdentity(config), key.fingerprint]);
    let receiptKey = key;
    const isReceiptTargetCurrent = captureReplyIdentity(
      () => pool.get(id), () => connectionIdentity(host.config), () => receiptKey.fingerprint,
    );
    const dispatched = await waitForAction(installing, target, signal, shared =>
      run(host, assertAdmitted, assertTarget, shared));
    signal?.throwIfAborted();
    let assertReceiptConfig = assertConfigured;
    const receiptError = (error: unknown) => dispatched ? unknownReceipt() : error;
    const assertReceiptTarget = () => {
      assertConnection();
      if (!isReceiptTargetCurrent()) throw createIpcError('PRECONDITION_FAILED', 'SSH target or fingerprint changed');
    };
    const check = () => {
      try { assertReceiptTarget(); assertReceiptConfig(); } catch (error) { throw receiptError(error); }
    };
    const prepareReply = async () => {
      try {
        assertReceiptTarget();
        try { assertReceiptConfig(); } catch {
          const refreshed = await pool.captureInstallTarget(config);
          if (identityFile && pathRevision(identityFile) !== identityRevision) {
            throw createIpcError('PRECONDITION_FAILED', 'SSH connection configuration changed; disconnect and reconnect');
          }
          try { receiptKey = await host.captureReadyHostKey(); } catch {
            assertConnection();
            throw createIpcError('SSH_HOST_UNVERIFIED', 'SSH host key was not confirmed');
          }
          assertReceiptConfig = refreshed;
        }
        return check;
      } catch (error) { throw receiptError(error); }
    };
    (await prepareReply())();
    checkBeforeReply?.(prepareReply);
    return installed();
  };
}
