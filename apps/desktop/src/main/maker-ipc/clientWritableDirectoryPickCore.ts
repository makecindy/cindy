import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { isIpcError } from '../../shared/ipc-errors.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { normalizeRecentWorkdirPath } from '../localDb/ipc/recentWorkdirsCore.js';
import {
  issueWritableDirectoryRecentGrant,
  recordClientDirectorySelection,
  takeClientDirectorySelections,
  WritableDirectoryPickerGrantError,
} from './writableDirectoryPickerGrant.js';

export interface ClientPickerWindow {
  document: { id: string; signal: AbortSignal } | undefined;
  owner: HostIpcOwnerStamp;
  instance: string | null | undefined;
  boundaryPending: boolean;
}

export interface ClientWritablePick {
  readonly document: string;
  readonly signal: AbortSignal;
  readonly owner: HostIpcOwnerStamp;
  readonly instance: string;
  readonly sessionId: string;
}

function expired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Window, account or Host changed while choosing a directory');
}

export function captureClientWritablePick(window: ClientPickerWindow, sessionId: string): ClientWritablePick {
  const { document, owner, instance } = window;
  if (!document || document.signal.aborted || window.boundaryPending || !owner.dataOwnerId || !instance || !sessionId) expired();
  return Object.freeze({ document: document.id, signal: document.signal, instance, sessionId,
    owner: { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration } });
}

export async function recordClientWritablePick(pick: ClientWritablePick, directory: string, current: () => ClientPickerWindow) {
  const check = () => {
    const now = current();
    if (pick.signal.aborted || now.boundaryPending || now.document?.id !== pick.document || now.document.signal !== pick.signal ||
        now.instance !== pick.instance || !matchesHostIpcOwnerStamp(pick.owner, now.owner)) expired();
  };
  check();
  const scope = { instance: pick.instance, document: pick.document, sessionId: pick.sessionId, owner: pick.owner };
  const path = await recordClientDirectorySelection(scope, pick.signal, directory);
  try {
    check();
  } catch (error) {
    if (!pick.signal.aborted) takeClientDirectorySelections(scope, pick.signal, [path]);
    throw error;
  }
  return path;
}

export interface RecentWritablePickClient {
  current(): ClientPickerWindow;
  listRecentProjects(signal: AbortSignal): Promise<readonly string[]>;
}

export interface RecentWritablePickInput {
  scopeId: string;
  directory: string;
  senderId: number;
  isRecentProject: (directory: string) => Promise<boolean>;
  client?: RecentWritablePickClient;
}

export async function authorizeRecentWritablePick(input: RecentWritablePickInput): Promise<void> {
  if (!input.client) {
    await issueWritableDirectoryRecentGrant({
      scopeId: input.scopeId,
      senderId: input.senderId,
      directory: input.directory,
      isRecentProject: input.isRecentProject,
    });
    return;
  }
  const client = input.client;
  const pick = captureClientWritablePick(client.current(), input.scopeId);
  const normalized = normalizeRecentWorkdirPath(input.directory);
  let recent = false;
  if (normalized && normalized === input.directory) {
    let paths: readonly string[];
    try {
      paths = await client.listRecentProjects(pick.signal);
    } catch (error) {
      if (pick.signal.aborted) expired();
      throw error;
    }
    recent = paths.some(path => typeof path === 'string' && sameRecentPath(path, normalized));
  }
  if (!recent) {
    throw new WritableDirectoryPickerGrantError(
      'WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED',
      'Writable directory is not a recent project',
    );
  }
  try {
    await recordClientWritablePick(pick, input.directory, () => client.current());
  } catch (error) {
    if (pick.signal.aborted && !(error instanceof WritableDirectoryPickerGrantError) && !isIpcError(error)) expired();
    if (error instanceof WritableDirectoryPickerGrantError || isIpcError(error)) throw error;
    throw new WritableDirectoryPickerGrantError('WRITABLE_DIRECTORY_UNAVAILABLE', 'Writable directory is unavailable');
  }
}

function sameRecentPath(left: string, right: string): boolean {
  return process.platform === 'win32' && (/^[A-Za-z]:\//.test(left) || left.startsWith('//'))
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}
