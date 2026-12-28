import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { issueGhostPickedDirectory } from '../../../../desktop/src/main/cindy-brain/pickGrantsStore.js';
import { GhostPickSlot, type PickSlotDeps } from '../../../../desktop/src/main/cindy-brain/pickSlot.js';
import type { DirDepositReceiptShape, GhostPipePickResult } from '../../../../desktop/src/shared/ghost.js';
import type { HostPromptDocumentTarget } from '../../host-confirmations.js';

export interface HostPluginPickPlatform {
  canPickPluginDirectory(): boolean;
  requestPluginPickDialog(request: {
    documentId: string;
    ownerGeneration: number;
    ghostName: string;
    purpose: string | null;
    fileAccess: boolean;
  }, signal: AbortSignal): Promise<{ cancelled: boolean; directory: string | null; assertCurrent(): void }>;
}

export interface HostPluginPickCall extends Pick<PickSlotDeps, 'getGhost' | 'getMutationTarget'> {
  readonly signal: AbortSignal;
  readonly protectedRoot: string;
  isLive(): boolean;
  getPendingCallSignal(id: string, callId: string): AbortSignal | null;
  holdCall(id: string, callId: string, budgetMs: number): void;
  releaseCall(id: string, callId: string): void;
  depositDir(
    ghostId: string,
    dirAbs: string,
    expectedRealPath?: string,
  ): { ok: true; receipt: DirDepositReceiptShape } | { ok: false; message: string; reason?: 'PATH_CHANGED' };
  discardDeposit?(ghostId: string, token: string): void;
  recordPickedDir(id: string, dirAbs: string): void;
  issueDirectory(id: string, dirAbs: string, assertCurrent: () => void): Promise<string>;
}

export interface HostPluginPickDialogsPorts {
  selectMainDocument(): HostPromptDocumentTarget | null;
  readOwnerStamp(): HostIpcOwnerStamp | null;
  platform(): HostPluginPickPlatform | null | undefined;
  isRemoteCallActive?: (id: string, callId?: string) => boolean;
  now?(): number;
  log?: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

export interface HostPluginPickDialogs {
  available(): boolean;
  handlePickRequest(id: string, payload: unknown, call: HostPluginPickCall): Promise<GhostPipePickResult>;
  invalidatePlugin(id: string): void;
  invalidateAll(): void;
  close(): void;
}

interface ActivePick {
  readonly id: string;
  readonly call: HostPluginPickCall;
  readonly owner: HostIpcOwnerStamp;
  readonly callSignal: AbortSignal | null;
  readonly cancel: AbortController;
  readonly deferIssueForDeposit: boolean;
  target?: HostPromptDocumentTarget | null;
  requested: boolean;
  dialog?: Promise<unknown>;
  expectedRealPath?: string;
  heldCallId?: string;
  pendingRecordDir?: string;
  pendingIssue?: { readonly dirAbs: string; readonly assertCurrent: () => void };
  pendingGrantedLog?: { readonly msg: string; readonly meta?: Record<string, unknown> };
  denied?: string;
  deniedLogged?: boolean;
}

type HostPickedDirectoryDeniedStage =
  | 'validate_selected'
  | 'validate_protected_root'
  | 'realpath_selected'
  | 'realpath_protected_root'
  | 'lstat_selected'
  | 'verify_directory_type'
  | 'verify_expected_path'
  | 'verify_protected_overlap'
  | 'deposit_dir'
  | 'record_picked_dir';

type HostPickedDirectoryDeniedBoundary =
  | 'dialog_reply'
  | 'issue_directory'
  | 'deposit_dir'
  | 'record_picked_dir';

class HostPickedDirectoryDeniedError extends Error {
  constructor(
    readonly stage: HostPickedDirectoryDeniedStage,
    readonly reasonCode: string,
  ) {
    super(HOST_STORAGE_PROTECTED);
    this.name = 'HostPickedDirectoryDeniedError';
  }
}

function controlledFsErrorCode(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'UNKNOWN';
}

const WINDOW_UNAVAILABLE = 'PLUGIN_PICK_WINDOW_UNAVAILABLE';
const HOST_STORAGE_PROTECTED = 'HOST_STORAGE_PROTECTED';
const PROTECTED_DIR_MESSAGE = '所选目录不可授权或授权状态已变化';

function unsupported(message: string): GhostPipePickResult {
  return { ok: false, errorCode: 'UNSUPPORTED', message };
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function normalizeForOverlap(filePath: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' || platform === 'darwin' ? filePath.toLowerCase() : filePath;
}

export function isSameCanonicalHostPath(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const normalizedA = pathApi.normalize(a);
  const normalizedB = pathApi.normalize(b);
  return platform === 'win32' ? normalizedA.toLowerCase() === normalizedB.toLowerCase() : normalizedA === normalizedB;
}

export function isProtectedHostDirectoryOverlap(
  selected: string,
  protectedRoot: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const normalizedSelected = normalizeForOverlap(selected, platform);
  const normalizedProtected = normalizeForOverlap(protectedRoot, platform);
  const contains = (parent: string, child: string): boolean => {
    const relative = pathApi.relative(parent, child);
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(relative));
  };
  return contains(normalizedSelected, normalizedProtected) || contains(normalizedProtected, normalizedSelected);
}

function isValidAbsolutePath(target: string): boolean {
  return target.length > 0 && !target.includes('\0') && path.isAbsolute(target);
}

export async function resolveAllowedHostPickedDirectory(
  protectedRoot: string,
  selected: string,
  expectedRealPath?: string,
): Promise<string> {
  if (!isValidAbsolutePath(protectedRoot)) {
    throw new HostPickedDirectoryDeniedError('validate_protected_root', 'INVALID_PATH');
  }
  if (!isValidAbsolutePath(selected)) {
    throw new HostPickedDirectoryDeniedError('validate_selected', 'INVALID_PATH');
  }
  const [selectedResult, protectedResult] = await Promise.all([
    fs.realpath(selected).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, code: controlledFsErrorCode(error) }),
    ),
    fs.realpath(protectedRoot).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, code: controlledFsErrorCode(error) }),
    ),
  ]);
  if (!protectedResult.ok) {
    throw new HostPickedDirectoryDeniedError('realpath_protected_root', protectedResult.code);
  }
  if (!selectedResult.ok) {
    throw new HostPickedDirectoryDeniedError('realpath_selected', selectedResult.code);
  }
  const directory = selectedResult.value;
  const managed = protectedResult.value;
  let stat: fsSync.Stats;
  try {
    stat = await fs.lstat(directory);
  } catch (error) {
    throw new HostPickedDirectoryDeniedError('lstat_selected', controlledFsErrorCode(error));
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new HostPickedDirectoryDeniedError(
      'verify_directory_type',
      stat.isSymbolicLink() ? 'SYMLINK' : 'NOT_DIRECTORY',
    );
  }
  if (isProtectedHostDirectoryOverlap(directory, managed)) {
    throw new HostPickedDirectoryDeniedError('verify_protected_overlap', 'PROTECTED_OVERLAP');
  }
  if (expectedRealPath !== undefined && !isSameCanonicalHostPath(directory, expectedRealPath)) {
    throw new HostPickedDirectoryDeniedError('verify_expected_path', 'PATH_CHANGED');
  }
  return directory;
}

function resolveAllowedHostPickedDirectorySync(
  protectedRoot: string,
  selected: string,
  expectedRealPath?: string,
): string {
  if (!isValidAbsolutePath(protectedRoot)) {
    throw new HostPickedDirectoryDeniedError('validate_protected_root', 'INVALID_PATH');
  }
  if (!isValidAbsolutePath(selected)) {
    throw new HostPickedDirectoryDeniedError('validate_selected', 'INVALID_PATH');
  }
  let managed: string;
  try {
    managed = fsSync.realpathSync.native(protectedRoot);
  } catch (error) {
    throw new HostPickedDirectoryDeniedError('realpath_protected_root', controlledFsErrorCode(error));
  }
  let directory: string;
  try {
    directory = fsSync.realpathSync.native(selected);
  } catch (error) {
    throw new HostPickedDirectoryDeniedError('realpath_selected', controlledFsErrorCode(error));
  }
  let stat: fsSync.Stats;
  try {
    stat = fsSync.lstatSync(directory);
  } catch (error) {
    throw new HostPickedDirectoryDeniedError('lstat_selected', controlledFsErrorCode(error));
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new HostPickedDirectoryDeniedError(
      'verify_directory_type',
      stat.isSymbolicLink() ? 'SYMLINK' : 'NOT_DIRECTORY',
    );
  }
  if (isProtectedHostDirectoryOverlap(directory, managed)) {
    throw new HostPickedDirectoryDeniedError('verify_protected_overlap', 'PROTECTED_OVERLAP');
  }
  if (expectedRealPath !== undefined && !isSameCanonicalHostPath(directory, expectedRealPath)) {
    throw new HostPickedDirectoryDeniedError('verify_expected_path', 'PATH_CHANGED');
  }
  return directory;
}

export async function issueHostPickedDirectory(
  protectedRoot: string,
  ghostId: string,
  selected: string,
  assertCurrent: () => void,
  options?: { readonly skipSyncReverify?: boolean },
): Promise<string> {
  const directory = await resolveAllowedHostPickedDirectory(protectedRoot, selected);
  let verified = options?.skipSyncReverify === true;
  return issueGhostPickedDirectory(ghostId, directory, () => {
    assertCurrent();
    if (!verified) {
      resolveAllowedHostPickedDirectorySync(protectedRoot, directory, directory);
      verified = true;
    }
  });
}

export function createHostPluginPickDialogs(ports: HostPluginPickDialogsPorts): HostPluginPickDialogs {
  const stop = new AbortController();
  let active: ActivePick | null = null;

  const accountCurrent = (entry: ActivePick) => {
    const owner = ports.readOwnerStamp();
    return !stop.signal.aborted && !!owner?.dataOwnerId && matchesHostIpcOwnerStamp(owner, entry.owner);
  };
  const windowCurrent = (entry: ActivePick) => {
    const target = entry.target;
    return target === undefined || (!!target && !target.registration.signal.aborted
      && matchesHostIpcOwnerStamp(target.registration.owner, entry.owner)
      && ports.selectMainDocument()?.registration === target.registration);
  };
  const current = (entry: ActivePick) => active === entry && !entry.cancel.signal.aborted && entry.call.isLive()
    && accountCurrent(entry) && windowCurrent(entry);
  const entryOf = (id: string) => (active?.id === id ? active : null);
  const callOf = (id: string) => entryOf(id)?.call ?? null;
  const recordDenied = (
    entry: ActivePick,
    id: string,
    boundary: HostPickedDirectoryDeniedBoundary,
    error: unknown,
  ) => {
    entry.denied = HOST_STORAGE_PROTECTED;
    if (entry.deniedLogged) return;
    entry.deniedLogged = true;
    const stage = error instanceof HostPickedDirectoryDeniedError ? error.stage : boundary;
    const reasonCode = error instanceof HostPickedDirectoryDeniedError
      ? error.reasonCode
      : HOST_STORAGE_PROTECTED;
    ports.log?.warn('host plugin pick directory denied', {
      ghostId: id,
      boundary,
      stage,
      reasonCode,
    });
  };

  async function openOnOriginalWindow(params: Parameters<PickSlotDeps['showDirectoryDialog']>[0]): Promise<string | null> {
    const entry = active;
    if (!entry || entry.requested || params.ghostId !== entry.id || params.mobilePageId !== undefined) {
      throw new Error(WINDOW_UNAVAILABLE);
    }
    entry.requested = true;
    const platform = ports.platform();
    entry.target = ports.selectMainDocument();
    const target = entry.target;
    if (!platform?.canPickPluginDirectory() || !target || !current(entry)) throw new Error(WINDOW_UNAVAILABLE);
    const signal = AbortSignal.any([stop.signal, entry.cancel.signal, entry.call.signal, target.registration.signal,
      ...(entry.callSignal ? [entry.callSignal] : [])]);
    const request = platform.requestPluginPickDialog({
      documentId: target.registration.document,
      ownerGeneration: entry.owner.ownerGeneration,
      ghostName: params.ghostName,
      purpose: params.purpose,
      fileAccess: params.fileAccess === true,
    }, signal);
    entry.dialog = request.catch(() => undefined);
    const reply = await untilAborted(request, signal);
    reply.assertCurrent();
    if (!current(entry)) throw new Error(WINDOW_UNAVAILABLE);
    if (reply.cancelled || !reply.directory) return null;
    let allowed: string;
    try {
      allowed = await untilAborted(
        resolveAllowedHostPickedDirectory(entry.call.protectedRoot, reply.directory, reply.directory),
        signal,
      );
    } catch (error) {
      if (signal.aborted) throw error;
      recordDenied(entry, entry.id, 'dialog_reply', error);
      throw error instanceof HostPickedDirectoryDeniedError ? error : new Error(HOST_STORAGE_PROTECTED);
    }
    reply.assertCurrent();
    if (!current(entry)) throw new Error(WINDOW_UNAVAILABLE);
    entry.expectedRealPath = allowed;
    return allowed;
  }

  const runIssueDirectory = async (
    entry: ActivePick,
    id: string,
    dirAbs: string,
    assertCurrent: () => void,
  ): Promise<string> => {
    if (!current(entry) || !entry.expectedRealPath) {
      throw new Error(WINDOW_UNAVAILABLE);
    }
    const expectedRealPath = entry.expectedRealPath;
    let verified = false;
    const guardedAssertCurrent = () => {
      assertCurrent();
      if (!current(entry)) throw new Error(WINDOW_UNAVAILABLE);
      if (!verified) {
        try {
          resolveAllowedHostPickedDirectorySync(entry.call.protectedRoot, dirAbs, expectedRealPath);
        } catch (error) {
          recordDenied(entry, id, 'issue_directory', error);
          throw error instanceof HostPickedDirectoryDeniedError ? error : new Error(HOST_STORAGE_PROTECTED);
        }
        verified = true;
      }
    };
    try {
      const ref = await entry.call.issueDirectory(id, dirAbs, guardedAssertCurrent);
      guardedAssertCurrent();
      return ref;
    } catch (error) {
      if (error instanceof HostPickedDirectoryDeniedError || (error instanceof Error && error.message === HOST_STORAGE_PROTECTED)) {
        recordDenied(entry, id, 'issue_directory', error);
      }
      throw error;
    }
  };

  const slot = new GhostPickSlot({
    getGhost: id => callOf(id)?.getGhost(id) ?? null,
    ...(ports.isRemoteCallActive ? { isRemoteCallActive: ports.isRemoteCallActive } : {}),
    getMutationTarget: id => callOf(id)?.getMutationTarget(id) ?? null,
    getPendingCallSignal: (id, callId) => callOf(id)?.getPendingCallSignal(id, callId) ?? null,
    holdCall: (id, callId, budgetMs) => {
      const entry = entryOf(id);
      if (!entry) return;
      entry.heldCallId = callId;
      entry.call.holdCall(id, callId, budgetMs);
    },
    releaseCall: () => {},
    showDirectoryDialog: openOnOriginalWindow,
    issueDirectory: async (id, dirAbs, assertCurrent) => {
      const entry = entryOf(id);
      if (!entry || !current(entry) || !entry.expectedRealPath) {
        throw new Error(WINDOW_UNAVAILABLE);
      }
      if (entry.deferIssueForDeposit) {
        entry.pendingIssue = { dirAbs, assertCurrent };
        return '';
      }
      return runIssueDirectory(entry, id, dirAbs, assertCurrent);
    },
    depositDir: (id, dirAbs) => {
      const entry = entryOf(id);
      if (!entry || !current(entry) || !entry.expectedRealPath) {
        return { ok: false, message: WINDOW_UNAVAILABLE };
      }
      let realDir: string;
      try {
        realDir = resolveAllowedHostPickedDirectorySync(entry.call.protectedRoot, dirAbs, entry.expectedRealPath);
      } catch (error) {
        recordDenied(entry, id, 'deposit_dir', error);
        return { ok: false, message: HOST_STORAGE_PROTECTED };
      }
      const deposited = entry.call.depositDir(id, realDir, entry.expectedRealPath);
      if (!deposited.ok && deposited.reason === 'PATH_CHANGED') {
        recordDenied(entry, id, 'deposit_dir', new HostPickedDirectoryDeniedError('deposit_dir', 'PATH_CHANGED'));
      }
      return deposited;
    },
    recordPickedDir: (id, dirAbs) => {
      const entry = entryOf(id);
      if (!entry || !current(entry) || !entry.expectedRealPath) {
        throw new Error(WINDOW_UNAVAILABLE);
      }
      if (!isSameCanonicalHostPath(dirAbs, entry.expectedRealPath)) {
        const denied = new HostPickedDirectoryDeniedError('record_picked_dir', 'PATH_CHANGED');
        recordDenied(entry, id, 'record_picked_dir', denied);
        throw denied;
      }
      entry.pendingRecordDir = dirAbs;
    },
    ...(ports.now ? { now: ports.now } : {}),
    ...(ports.log ? {
      log: {
        info: (msg: string, meta?: Record<string, unknown>) => {
          if (msg === 'ghost pick granted' && active) {
            active.pendingGrantedLog = { msg, meta };
            return;
          }
          ports.log?.info(msg, meta);
        },
        warn: (msg: string, meta?: Record<string, unknown>) => {
          if (msg === 'ghost pick dialog failed' && active?.deniedLogged) {
            return;
          }
          ports.log?.warn(msg, meta);
        },
      },
    } : {}),
  });

  const available = () => {
    if (stop.signal.aborted || ports.platform()?.canPickPluginDirectory() !== true) return false;
    const owner = ports.readOwnerStamp();
    const target = ports.selectMainDocument();
    return !!owner?.dataOwnerId && !!target && !target.registration.signal.aborted
      && matchesHostIpcOwnerStamp(target.registration.owner, owner);
  };

  return {
    available,
    async handlePickRequest(id, payload, call) {
      const request = payload && typeof payload === 'object' && !Array.isArray(payload)
        ? payload as { mode?: unknown; mobilePageId?: unknown; callId?: unknown; access?: unknown; deposit?: unknown } : null;
      if (request?.mode === 'file') return unsupported('This Host cannot import picked files');
      if (request?.mobilePageId !== undefined) return unsupported('This Host cannot pick from a phone plugin page');
      if (!available()) return unsupported('The original Cindy window is unavailable');
      if (active) return { ok: false, errorCode: 'BUSY', message: 'Another directory picker is waiting for the user' };
      const owner = ports.readOwnerStamp();
      if (!owner?.dataOwnerId || !call.isLive()) return unsupported('The original Cindy window is unavailable');
      const entry: ActivePick = {
        id,
        call,
        owner: { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration },
        callSignal: typeof request?.callId === 'string' && request.callId ? call.getPendingCallSignal(id, request.callId) : null,
        cancel: new AbortController(),
        deferIssueForDeposit: request?.access === 'files' && request?.deposit === true,
        requested: false,
      };
      active = entry;
      try {
        const result = await slot.handleRequest(id, payload, () => current(entry));
        if (!result.ok) {
          if (result.errorCode !== 'CANCELLED' && entry.denied === HOST_STORAGE_PROTECTED) {
            return { ok: false, errorCode: 'PERMISSION_DENIED', message: PROTECTED_DIR_MESSAGE };
          }
          return result;
        }
        const discardProvisionalDeposit = () => {
          if (result.dir_deposit?.token) {
            entry.call.discardDeposit?.(id, result.dir_deposit.token);
          }
        };
        if (entry.pendingIssue) {
          const issueSignal = AbortSignal.any([
            stop.signal,
            entry.cancel.signal,
            entry.call.signal,
            ...(entry.target ? [entry.target.registration.signal] : []),
            ...(entry.callSignal ? [entry.callSignal] : []),
          ]);
          if (issueSignal.aborted) {
            discardProvisionalDeposit();
            if (entry.callSignal?.aborted) {
              return { ok: false, errorCode: 'CANCELLED', message: '原页面或调用已结束' };
            }
            return { ok: false, errorCode: 'PERMISSION_DENIED', message: PROTECTED_DIR_MESSAGE };
          }
          try {
            result.directoryRef = await untilAborted(
              runIssueDirectory(entry, id, entry.pendingIssue.dirAbs, entry.pendingIssue.assertCurrent),
              issueSignal,
            );
          } catch (error) {
            discardProvisionalDeposit();
            if (entry.callSignal?.aborted) {
              return { ok: false, errorCode: 'CANCELLED', message: '原页面或调用已结束' };
            }
            if (!entry.deniedLogged && !issueSignal.aborted) {
              ports.log?.warn('host plugin pick directory issue failed', {
                ghostId: id,
                boundary: 'issue_directory',
                reasonCode: controlledFsErrorCode(error),
              });
            }
            return { ok: false, errorCode: 'PERMISSION_DENIED', message: PROTECTED_DIR_MESSAGE };
          }
          if (!current(entry)) {
            discardProvisionalDeposit();
            return { ok: false, errorCode: 'PERMISSION_DENIED', message: PROTECTED_DIR_MESSAGE };
          }
        }
        if (entry.pendingRecordDir) {
          if (!current(entry) || !entry.expectedRealPath) {
            discardProvisionalDeposit();
            return { ok: false, errorCode: 'CANCELLED', message: '原窗口或调用状态已变化' };
          }
          let verifiedRecordDir: string;
          try {
            verifiedRecordDir = resolveAllowedHostPickedDirectorySync(
              entry.call.protectedRoot,
              entry.pendingRecordDir,
              entry.expectedRealPath,
            );
          } catch (error) {
            recordDenied(entry, id, 'record_picked_dir', error);
            discardProvisionalDeposit();
            return { ok: false, errorCode: 'PERMISSION_DENIED', message: PROTECTED_DIR_MESSAGE };
          }
          try {
            entry.call.recordPickedDir(id, verifiedRecordDir);
          } catch (error) {
            discardProvisionalDeposit();
            throw error;
          }
        }
        if (entry.pendingGrantedLog) {
          ports.log?.info(entry.pendingGrantedLog.msg, entry.pendingGrantedLog.meta);
        }
        return result;
      } catch (error) {
        if (entry.denied === HOST_STORAGE_PROTECTED) {
          return { ok: false, errorCode: 'PERMISSION_DENIED', message: PROTECTED_DIR_MESSAGE };
        }
        if (error instanceof Error && error.message === WINDOW_UNAVAILABLE) {
          return { ok: false, errorCode: 'CANCELLED', message: '原窗口或调用状态已变化' };
        }
        throw error;
      } finally {
        if (entry.heldCallId) {
          const heldCallId = entry.heldCallId;
          entry.heldCallId = undefined;
          entry.call.releaseCall(id, heldCallId);
        }
        const release = () => { if (active === entry) active = null; };
        if (entry.dialog) void entry.dialog.then(release);
        else release();
      }
    },
    invalidatePlugin(id) {
      if (active?.id === id) active.cancel.abort();
    },
    invalidateAll() {
      active?.cancel.abort();
    },
    close() {
      stop.abort();
    },
  };
}
