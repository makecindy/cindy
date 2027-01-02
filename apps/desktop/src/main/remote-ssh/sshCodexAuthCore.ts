import { captureCodexAuthFile } from './sshLocalFileCore.js';
import type { RemoteHost, CodexAuthState } from '@cindy/maker-remote-ssh';
import { createIpcError, isIpcError } from '../../shared/ipc-errors.js';
import { createLogger } from '../logger.js';
import { extractSafeTransportErrorCode } from '../utils/errorChain.js';
import { throwIpcError } from '../utils/ipcValidate.js';

const log = createLogger('remote-ssh:codex-auth');

type Connection = Pick<RemoteHost, 'exec' | 'id'>;
type Check = () => void;
type Restart = { ok: true; deferred?: true } | { ok: false; reason: 'pkill_failed'; detail?: string };

export interface SshCodexAuthExecutor {
  select(current: Check): Promise<null | { current: Check; publish(host: Connection, current: Check): Promise<void> }>;
  inspect(host: Connection): Promise<CodexAuthState>;
  restart(host: Connection, current: Check): Promise<Restart>;
}

export async function selectDesktopCodexAuth(managed: string, system: string, current: Check,
  publish: (host: Connection, content: string) => Promise<void>): ReturnType<SshCodexAuthExecutor['select']> {
  for (const candidate of [managed, system]) {
    current();
    const file = captureCodexAuthFile(candidate, system);
    if (!file || file.size === 0n) continue;
    file.check();
    return { current: file.check, async publish(host, check) {
      const bytes = await file.read(1024 * 1024, check);
      try {
        check();
        await publish(host, bytes.toString('utf8'));
      } finally { bytes.fill(0); }
    } };
  }
  return null;
}

function checkedConnection(host: Connection, check: Check, dispatched?: Check, started?: Check): Connection {
  return { id: host.id, exec(command, options) {
    check();
    started?.();
    const hasInput = options?.input != null;
    return host.exec(command, { ...options,
      beforeDispatch() { options?.beforeDispatch?.(); check(); if (!hasInput) dispatched?.(); },
      beforeInput() { options?.beforeInput?.(); check(); if (hasInput) dispatched?.(); },
    });
  } };
}

export function sshCodexAuthActions(host: Connection, current: Check, executor: SshCodexAuthExecutor) {
  const connection = checkedConnection(host, current);
  return {
    async check() {
      current();
      const selected = await executor.select(current);
      current();
      selected?.current();
      let remote: CodexAuthState;
      try { remote = await executor.inspect(connection); }
      catch (error) {
        current();
        if (isIpcError(error)) throw error;
        if (!(error instanceof Error && error.name === 'AbortError')) {
          log.warn(`Codex login check failed stage=inspect code=${extractSafeTransportErrorCode(error)}`);
        }
        throwIpcError('SSH_EXEC_FAILED', 'Could not check the remote Codex login');
      }
      current();
      selected?.current();
      return { localExists: !!selected, remoteExists: remote.remoteExists, remoteMtime: remote.remoteMtime };
    },
    async sync() {
      current();
      const selected = await executor.select(current);
      current();
      if (!selected) throwIpcError('SSH_AGENT_NOT_INSTALLED', 'No local Codex login is available');
      let refused: unknown;
      const admit = () => {
        try {
          current();
          selected.current();
        } catch (admitError) {
          if (isIpcError(admitError) || (admitError instanceof Error && admitError.name === 'AbortError')) {
            refused = admitError;
            throw admitError;
          }
          if (admitError && typeof admitError === 'object' && typeof (admitError as NodeJS.ErrnoException).errno === 'number') {
            log.warn(`Codex login sync failed stage=publish code=${extractSafeTransportErrorCode(admitError)}`);
            const normalized = createIpcError('PRECONDITION_FAILED', 'The selected SSH resource changed');
            refused = normalized;
            throw normalized;
          }
          refused = admitError;
          throw admitError;
        }
      };
      admit();
      let started = false;
      let dispatched = false;
      const writer = checkedConnection(host, admit, () => { dispatched = true; }, () => { started = true; });
      try {
        await selected.publish(writer, admit);
      } catch (error) {
        if (!dispatched) {
          if (error === refused) throw error;
          admit();
          if (isIpcError(error) || (error instanceof Error && error.name === 'AbortError')) throw error;
          if (!started) {
            log.warn(`Codex login sync failed stage=read code=${extractSafeTransportErrorCode(error)}`);
            throwIpcError('PRECONDITION_FAILED', 'Could not read the local Codex login');
          }
          log.warn(`Codex login sync failed stage=publish code=${extractSafeTransportErrorCode(error)}`);
          throwIpcError('SSH_EXEC_FAILED', 'Could not update the remote Codex login');
        }
        try { current(); await executor.inspect(connection); } catch {}
        log.warn(`Codex login sync failed stage=publish code=${extractSafeTransportErrorCode(error)}`);
        throwIpcError('RESULT_UNKNOWN', 'The original SSH connection did not confirm the update');
      }
      current();
      let daemonRestart: Restart;
      try { daemonRestart = await executor.restart(connection, current); }
      catch { current(); daemonRestart = { ok: false, reason: 'pkill_failed' }; }
      current();
      return { ok: true as const, daemonRestart: daemonRestart.ok
        ? daemonRestart.deferred ? { ok: true as const, deferred: true as const } : { ok: true as const }
        : { ok: false as const, reason: daemonRestart.reason } };
    },
  };
}
