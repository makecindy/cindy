import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { isCindyPackageFilePath, type CindyFileOpenResult } from '../../shared/cindyFile.js';
import { createIpcError } from '../../shared/ipc-errors.js';
import type { CindyFileOpenPorts } from './cindyFilesCore.js';
import { selectLocalFile, type createFileCallerCapture } from './localFileActionsCore.js';

type Request = Record<string, unknown>;
type Native = Pick<CindyFileOpenPorts, 'claimPendingInstall' | 'broadcastThemes' | 'reportFailure'> & {
  capture: ReturnType<typeof createFileCallerCapture>;
  confirm(event: IpcMainInvokeEvent, source: string, signal: AbortSignal): Promise<boolean>;
  themes(): string;
};
const requests = new Map<string, (op: Request, signal: AbortSignal) => Promise<unknown>>();
let services: Native | undefined;

export function installCindyFileWindow(ports: Native) {
  services = ports;
}

function expired(): never {
  throw createIpcError('PRECONDITION_FAILED', 'Original package selection unavailable');
}

export function answerCindyFileWindow(op: Request, signal: AbortSignal) {
  signal.throwIfAborted();
  if (typeof op.ticket !== 'string') expired();
  return (requests.get(op.ticket) ?? expired())(op, signal);
}

export async function invokeCindyFileWindow(
  event: IpcMainInvokeEvent, document: { id: string; signal: AbortSignal }, args: readonly unknown[],
  current: (() => boolean) | null | undefined, call: (ticket: string) => Promise<unknown>,
): Promise<CindyFileOpenResult> {
  const native = services ?? expired();
  const { sender, senderFrame: frame } = event;
  const scope = native.capture(sender);
  const verify = () => {
    if (!current?.() || services !== native || document.signal.aborted || !frame || frame.parent ||
        frame.detached || frame.isDestroyed() || sender.isDestroyed() || sender.mainFrame !== frame) expired();
    scope.assertCurrent();
  };
  verify();
  const input = args[0];
  if (args.length !== 1) return { type: 'invalid' };
  const pending = typeof input !== 'string';
  const claim = pending && input && typeof input === 'object' && Object.keys(input).length === 1 &&
    'pendingInstallId' in input && typeof input.pendingInstallId === 'string'
    ? native.claimPendingInstall(sender.id, input.pendingInstallId) : null;
  if (pending && !claim) return { type: 'cancelled' };
  const filePath = claim?.filePath ?? input;
  if (typeof filePath !== 'string' || filePath.length > 4096 || !path.isAbsolute(filePath) ||
      !isCindyPackageFilePath(filePath) || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(filePath) ||
      (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(filePath))) return { type: 'invalid' };
  const selected = claim?.selection ?? selectLocalFile(filePath);
  if (!selected || !selected.current() || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(selected.physical))
    return { type: 'invalid' };
  const ticket = randomUUID();
  let phase: 'ready' | 'confirming' | 'selected' | 'theme' | 'publishing' | 'cancelled' = 'ready';
  requests.set(ticket, async (op, signal) => {
    const check = () => {
      verify();
      signal.throwIfAborted();
      if (!requests.has(ticket) || op.document !== document.id || !selected.current()) expired();
    };
    check();
    if (op.action === 'take' && phase === 'ready') {
      phase = 'confirming';
      const approved = pending || await native.confirm(event, selected.physical, AbortSignal.any([signal, document.signal]));
      check();
      if (!approved) {
        phase = 'cancelled';
        return { cancelled: true };
      }
      phase = 'selected';
      return { filePath, physical: selected.physical, version: selected.version };
    }
    if (op.action === 'theme' && phase === 'selected') {
      phase = 'theme';
      return { directory: native.themes() };
    }
    if (op.action === 'publish' && phase === 'theme') {
      phase = 'publishing';
      return { ticket };
    }
    expired();
  });
  const reached = (expected: string) => phase === expected;
  try {
    const answer = await call(ticket) as CindyFileOpenResult & { packageSha256?: string };
    verify();
    if (answer.type === 'plugin') {
      if (!reached('selected') || !selected.current() || !answer.packageSha256 || !/^[a-f0-9]{64}$/.test(answer.packageSha256)) expired();
      return { type: 'plugin', selection: { filePath, packageSha256: answer.packageSha256 } };
    }
    if (answer.type === 'theme') {
      if (!reached('publishing')) expired();
      try { await native.broadcastThemes(verify); }
      catch { verify(); native.reportFailure(); }
      verify();
    }
    return answer;
  } finally {
    requests.delete(ticket);
  }
}
