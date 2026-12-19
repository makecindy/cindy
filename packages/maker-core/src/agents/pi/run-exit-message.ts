import type { PiRpcExitInfo } from './rpc-client.js';

export function formatPiRunExit({ code, signal, turnDiagnostic, termination }: PiRpcExitInfo): string {
  const summary = termination === 'sigterm'
    ? 'Pi reply interrupted: the process received a termination signal'
    : termination === 'status-143'
      ? 'Pi reply interrupted: the exit status is consistent with termination'
      : 'pi process exited unexpectedly';
  const context = termination === 'status-143'
    ? ' A system restart, shutdown, or another termination may have interrupted the reply.'
    : '';
  return `${summary} (code=${code}, signal=${signal})${context}`
    + (turnDiagnostic ? `\nPi RPC: ${turnDiagnostic}` : '');
}
