/**
 * Mobile pure-JS/TS resumable chunked file transfer adapter (zero native / cold-update changes).
 *
 * Uses existing Expo packages (`expo-file-system`, `@noble/hashes/sha256`) and shares the exact
 * wire contract & backpressure/watchdog driver from `@cindy/device-link`.
 */

import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
} from '@/auth/authOwnerGeneration';
import {
  RESUMABLE_FILE_TRANSFER_CHANNEL,
  RESUMABLE_FILE_CHUNK_BYTES,
  RESUMABLE_FILE_MAX_BYTES,
  createResumableTransferControl,
  extractFileTransferErrorCode,
  isProviderSharePeer,
  isSharedTaskPeer,
  runResumableDownload,
  runResumableUpload,
  sanitizeTransferFileName,
  type FileConflictPolicy,
  type ResumableFileTransferErrorCode,
  type ResumableFileTransferRequest,
  type ResumableInvoke,
  type ResumableTransferDirection,
  type ResumableTransferProgress,
  type ResumableTransferSource,
  type ResumableTransferState,
  type ResumableTransferTarget,
} from '@cindy/device-link';

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += BASE64_CHARS[(triple >> 18) & 0x3f]!;
    out += BASE64_CHARS[(triple >> 12) & 0x3f]!;
    out += i + 1 < bytes.length ? BASE64_CHARS[(triple >> 6) & 0x3f]! : '=';
    out += i + 2 < bytes.length ? BASE64_CHARS[triple & 0x3f]! : '=';
  }
  return out;
}

const BASE64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64_CHARS.length; i++) {
    table[BASE64_CHARS.charCodeAt(i)] = i;
  }
  return table;
})();

export function base64ToUint8Array(base64: string): Uint8Array {
  const len = base64.length;
  if (len === 0) return new Uint8Array(0);
  const pad = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  const out = new Uint8Array((len * 3) / 4 - pad);
  let pos = 0;
  for (let i = 0; i < len; i += 4) {
    const c0 = BASE64_LOOKUP[base64.charCodeAt(i)] ?? 0;
    const c1 = BASE64_LOOKUP[base64.charCodeAt(i + 1)] ?? 0;
    const c2 = i + 2 < len && base64[i + 2] !== '=' ? (BASE64_LOOKUP[base64.charCodeAt(i + 2)] ?? 0) : 0;
    const c3 = i + 3 < len && base64[i + 3] !== '=' ? (BASE64_LOOKUP[base64.charCodeAt(i + 3)] ?? 0) : 0;
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (pos < out.length) out[pos++] = (triple >> 16) & 0xff;
    if (pos < out.length) out[pos++] = (triple >> 8) & 0xff;
    if (pos < out.length) out[pos++] = triple & 0xff;
  }
  return out;
}

export interface MobileFileHandleLike {
  offset: number | null;
  readBytes(length: number): Uint8Array | Promise<Uint8Array>;
  writeBytesSync(bytes: Uint8Array): void;
  close(): void;
}

export interface MobileCommitPublishHooks {
  /** Re-verify cancel / epoch / auth immediately before touching the destination file. */
  assertAllowed(): void;
  /** Called synchronously immediately before the irreversible publish mutation. */
  enterPublish(): void;
  /** Called synchronously if the publish mutation fails so cancellation reopens. */
  rollbackPublish(): void;
}

export interface MobileFileStoragePort {
  readFileInfo(uri: string): Promise<{ size: number; exists: boolean }>;
  openRead(uri: string): Promise<MobileFileHandleLike> | MobileFileHandleLike;
  createStagingFile(
    id: string,
  ):
    | Promise<{ uri: string; open(): MobileFileHandleLike; remove(): void; size(): number }>
    | { uri: string; open(): MobileFileHandleLike; remove(): void; size(): number };
  commitStagedFile(
    stagedUri: string,
    fileName: string,
    conflictPolicy: FileConflictPolicy,
    hooks?: MobileCommitPublishHooks,
  ): Promise<{ savedUri: string; finalName: string }>;
}

function splitFileName(fileName: string): { stem: string; ext: string } {
  const dot = fileName.lastIndexOf('.');
  if (dot <= 0) return { stem: fileName, ext: '' };
  return { stem: fileName.slice(0, dot), ext: fileName.slice(dot) };
}

/**
 * Serializes destination candidate selection and `File.move()` publication per receive directory
 * so concurrent same-basename downloads (e.g. multi-file clipboard handoff) never race on the
 * same free filename or let Android's two-phase `renameTo` / NIO fallback overwrite another file.
 */
const receiveDirPublishChains = new Map<string, Promise<void>>();

async function withReceiveDirPublishLock<T>(dirUri: string, fn: () => Promise<T>): Promise<T> {
  const key = (dirUri || 'cindy-received').replace(/\/+$/, '');
  const prev = receiveDirPublishChains.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate);
  receiveDirPublishChains.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (receiveDirPublishChains.get(key) === tail) {
      receiveDirPublishChains.delete(key);
    }
  }
}

export function createExpoFileStoragePort(
  loadFs: () => Promise<typeof import('expo-file-system')> = () => import('expo-file-system'),
): MobileFileStoragePort {
  const stagingDir = async () => {
    const { Directory, Paths } = await loadFs();
    const dir = new Directory(Paths.cache, 'resumable-transfers');
    dir.create({ intermediates: true, idempotent: true });
    return dir;
  };
  const receiveDir = async () => {
    const { Directory, Paths } = await loadFs();
    const dir = new Directory(Paths.document, 'cindy-received');
    dir.create({ intermediates: true, idempotent: true });
    return dir;
  };

  return {
    async readFileInfo(uri) {
      const { File } = await loadFs();
      const file = new File(uri);
      return { exists: file.exists, size: file.exists ? (file.size ?? 0) : 0 };
    },
    async openRead(uri) {
      const { File } = await loadFs();
      return new File(uri).open() as unknown as MobileFileHandleLike;
    },
    async createStagingFile(id) {
      const { File } = await loadFs();
      const file = new File(await stagingDir(), `${id}.part`);
      if (!file.exists) file.create();
      return {
        uri: file.uri,
        open: () => file.open() as unknown as MobileFileHandleLike,
        remove: () => {
          try {
            if (file.exists) file.delete();
          } catch {
            /* best-effort cleanup */
          }
        },
        size: () => (file.exists ? (file.size ?? 0) : 0),
      };
    },
    async commitStagedFile(stagedUri, fileName, conflictPolicy, hooks) {
      hooks?.assertAllowed();
      const { File } = await loadFs();
      hooks?.assertAllowed();
      const safeName = sanitizeTransferFileName(fileName);
      if (!safeName) throw new Error('FILE_TRANSFER_PATH_ESCAPE');
      const dir = await receiveDir();
      hooks?.assertAllowed();

      return withReceiveDirPublishLock(dir.uri, async () => {
        // Re-verify authorization/cancel/epoch AFTER acquiring the receive-dir publish lock
        // and BEFORE picking a destination filename or mutating files.
        hooks?.assertAllowed();
        const source = new File(stagedUri);
        const pickDest = (): { destUri: string; finalName: string; targetExists: boolean } => {
          if (conflictPolicy === 'overwrite') {
            const target = new File(dir, safeName);
            return { destUri: target.uri, finalName: safeName, targetExists: target.exists };
          }
          const first = new File(dir, safeName);
          if (!first.exists) {
            return { destUri: first.uri, finalName: safeName, targetExists: false };
          }
          if (conflictPolicy === 'reject') throw new Error('FILE_TRANSFER_EXISTS');
          const { stem, ext } = splitFileName(safeName);
          for (let i = 1; i <= 9999; i++) {
            const candidateName = `${stem} (${i})${ext}`;
            const candidate = new File(dir, candidateName);
            if (!candidate.exists) {
              return { destUri: candidate.uri, finalName: candidateName, targetExists: false };
            }
          }
          throw new Error('FILE_TRANSFER_EXISTS');
        };
        const { destUri, finalName, targetExists } = pickDest();
        hooks?.assertAllowed();
        if (conflictPolicy === 'overwrite' && targetExists) {
          const backupUri = new File(
            dir,
            `.cindy-backup-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}.tmp`,
          ).uri;
          hooks?.enterPublish();
          let movedOriginalToBackup = false;
          let sourceMoveAttempted = false;
          try {
            // Use fresh File instances from pinned URIs because Expo File.move() is async and
            // mutates the source File's `uri` property to the destination URI on completion.
            await new File(destUri).move(new File(backupUri));
            movedOriginalToBackup = true;
            // Re-verify authorization across the async backup boundary before overwriting target.
            hooks?.assertAllowed();
            sourceMoveAttempted = true;
            await source.move(new File(destUri));
            // Re-verify authorization before deleting backup and releasing the publish lock so
            // an account switch / reset mid-move restores the original file cleanly.
            hooks?.assertAllowed();
          } catch (error) {
            let restoreError: unknown = null;
            const pinnedBackup = new File(backupUri);
            if (movedOriginalToBackup) {
              if (pinnedBackup.exists) {
                try {
                  const pinnedTarget = new File(destUri);
                  if (pinnedTarget.exists) {
                    if (!sourceMoveAttempted) {
                      throw new Error('Target path unexpectedly exists before replacement');
                    }
                    // Expo Android copy+delete fallback can leave copied/partial bytes at `destUri`
                    // even when `source.move()` rejects (e.g. failed source delete). Because we hold
                    // the receive-dir publish lock, remove that leftover target before restoring.
                    pinnedTarget.delete();
                  }
                  await pinnedBackup.move(new File(destUri));
                } catch (err) {
                  restoreError = err;
                }
              }
            } else if (pinnedBackup.exists) {
              const pinnedTarget = new File(destUri);
              if (pinnedTarget.exists) {
                try {
                  pinnedBackup.delete();
                } catch {
                  /* best-effort cleanup of duplicate backup after failed backup move */
                }
              } else {
                try {
                  await pinnedBackup.move(new File(destUri));
                } catch (err) {
                  restoreError = err;
                }
              }
            }
            hooks?.rollbackPublish();
            if (restoreError) {
              const baseMsg = error instanceof Error ? error.message : String(error);
              const restoreMsg =
                restoreError instanceof Error ? restoreError.message : String(restoreError);
              const wrapped = new Error(
                `${baseMsg} (restore failed; backup preserved at ${backupUri}: ${restoreMsg})`,
              ) as Error & { backupUri?: string; cause?: unknown };
              wrapped.backupUri = backupUri;
              wrapped.cause = error;
              throw wrapped;
            }
            throw error;
          }
          try {
            const pinnedBackup = new File(backupUri);
            if (pinnedBackup.exists) pinnedBackup.delete();
          } catch {
            /* best-effort backup cleanup */
          }
          return { savedUri: destUri, finalName };
        }
        hooks?.enterPublish();
        try {
          await source.move(new File(destUri));
          // Re-verify authorization before releasing the publish lock so a reset / account switch
          // that occurred mid-move (e.g. between Android copy and source delete) removes any
          // newly written destination instead of leaving an orphaned file when the transfer aborts.
          hooks?.assertAllowed();
        } catch (error) {
          // Because we hold the receive-dir publish lock and verified `!targetExists` before
          // `source.move()`, any file at `destUri` after a failed or revoked move was written by
          // this attempt and must be removed before releasing the lock.
          try {
            const pinnedTarget = new File(destUri);
            if (pinnedTarget.exists) {
              pinnedTarget.delete();
            }
          } catch {
            /* best-effort cleanup of leftover destination after failed/aborted move */
          }
          hooks?.rollbackPublish();
          throw error;
        }
        return { savedUri: destUri, finalName };
      });
    },
  };
}

async function computeStreamSha256(
  handle: MobileFileHandleLike,
  size: number,
  chunkSize = RESUMABLE_FILE_CHUNK_BYTES,
  onCheck?: () => void,
): Promise<string> {
  onCheck?.();
  const hash = sha256.create();
  let offset = 0;
  while (offset < size) {
    onCheck?.();
    const toRead = Math.min(chunkSize, size - offset);
    handle.offset = offset;
    const chunk = await handle.readBytes(toRead);
    onCheck?.();
    if (!chunk.length) break;
    hash.update(chunk);
    offset += chunk.length;
  }
  onCheck?.();
  return bytesToHex(hash.digest());
}

export interface MobileFileTransferRecord {
  id: string;
  remoteTransferId?: string;
  peerDeviceId: string;
  direction: ResumableTransferDirection;
  fileName: string;
  size: number;
  sha256: string;
  transferredBytes: number;
  speedBps: number;
  etaSeconds: number | null;
  state: ResumableTransferState;
  savedUri?: string;
  errorCode?: ResumableFileTransferErrorCode;
  createdAt: number;
  updatedAt: number;
}

export interface MobilePeerLifecycleGuards {
  /**
   * False once the user explicitly closed the peer link (`closeLink` / `getUserCloseEpoch` advanced).
   * Enforced on BOTH business/resume requests AND cleanup cancels.
   */
  isPeerNotUserClosed?: () => boolean;
  /**
   * Captures a predicate bound to the current live connection instance/epoch (`getConnectionEpoch`).
   * Used ONLY to bind remote `cancel` cleanup (not business chunks/resume), so normal same-account
   * reconnects keep resuming from persisted offsets while post-exit late cancels never ride a new connection.
   */
  snapshotConnectionCurrent?: () => () => boolean;
}

export interface MobileResumableFileTransferDeps {
  /**
   * Matches `DeviceLinkContext.invoke`: resolves to the unwrapped business payload
   * and throws an Error on transport or remote handler failure.
   * `opts.preSend` runs synchronously right before packet transmission on the wire.
   */
  invokePeer(
    peerDeviceId: string,
    channel: string,
    args: unknown[],
    opts?: { background?: boolean; noResultCache?: boolean; preSend?: () => void },
  ): Promise<unknown>;
  /**
   * Optional viewer/device/account scope key (for example `${userId}:${deviceId}:${viewerEpoch}`).
   * Captured synchronously when `sendFile`/`receiveFile` begins; if it changes or `reset()`
   * runs during preparation or execution, further business requests abort with
   * `FILE_TRANSFER_CANCELLED` and any created staging file is cleaned up.
   */
  getScopeKey?: () => string;
  /**
   * Captures live ref-backed peer lifecycle guards from `DeviceLinkContext` (`getUserCloseEpoch`
   * and `getConnectionEpoch`) that stay accurate even after the viewer screen unmounts.
   */
  capturePeerGuards?: (peerDeviceId: string) => MobilePeerLifecycleGuards;
  /**
   * Optional cleanup-authorization key override (for unit tests without auth owner setup).
   * In production, module-level `getMobileAuthOwner()` / `isMobileAuthOwnerCurrent()` +
   * `capturePeerGuards` enforce account and connection binding even after unmount.
   */
  getCleanupAuthKey?: () => string | null;
  storage?: MobileFileStoragePort;
  now?: () => number;
  nextId?: () => string;
}

interface TransferEpoch {
  generation: number;
  scopeKey: string | undefined;
  cleanupAuthKey: string | null | undefined;
  isAuthOwnerCurrent: () => boolean;
  isPeerNotUserClosed: () => boolean;
  isCleanupConnectionCurrent: () => boolean;
  refreshCleanupConnection: () => void;
}

interface InternalMobileTransfer {
  epoch: TransferEpoch;
  record: MobileFileTransferRecord;
  control: ReturnType<typeof createResumableTransferControl>;
  commitLocked?: boolean;
  resumeFn?: () => Promise<MobileFileTransferRecord>;
  cleanupFn?: (allowRemoteCancel?: boolean) => Promise<void>;
}

let fallbackSeq = 0;
const defaultNextId = () => `mft-${Date.now().toString(36)}-${(++fallbackSeq).toString(36)}`;

export function createMobileResumableFileTransferManager(
  deps: MobileResumableFileTransferDeps,
) {
  const storage = deps.storage ?? createExpoFileStoragePort();
  const now = deps.now ?? Date.now;
  const nextId = deps.nextId ?? defaultNextId;
  const transfers = new Map<string, InternalMobileTransfer>();
  const listeners = new Set<(records: MobileFileTransferRecord[]) => void>();
  const sentRemoteCancels = new Set<string>();
  let generation = 0;
  let lastResetAllowsRemoteCancel = true;

  const captureEpoch = (peerDeviceId: string): TransferEpoch => {
    const authOwner = getMobileAuthOwner();
    const peerGuards = deps.capturePeerGuards?.(peerDeviceId);
    const isPeerNotUserClosed = peerGuards?.isPeerNotUserClosed ?? (() => true);
    let checkCleanupConn = peerGuards?.snapshotConnectionCurrent?.() ?? (() => true);
    return {
      generation,
      scopeKey: deps.getScopeKey?.(),
      cleanupAuthKey: deps.getCleanupAuthKey?.(),
      isAuthOwnerCurrent: () =>
        !getMobileAuthOwner().switching && isMobileAuthOwnerCurrent(authOwner),
      isPeerNotUserClosed,
      isCleanupConnectionCurrent: () => checkCleanupConn(),
      refreshCleanupConnection: () => {
        if (peerGuards?.snapshotConnectionCurrent) {
          checkCleanupConn = peerGuards.snapshotConnectionCurrent();
        }
      },
    };
  };

  /**
   * Business-request & resume liveness: binds to viewer generation, module-level account owner,
   * viewer/device scope, and absence of explicit user close — while allowing same-account
   * transient disconnects/reconnects (connectionEpoch bumps) to resume from persisted offsets.
   */
  const isEpochCurrent = (epoch: TransferEpoch): boolean => {
    if (epoch.generation !== generation) return false;
    if (!epoch.isAuthOwnerCurrent()) return false;
    if (!epoch.isPeerNotUserClosed()) return false;
    if (deps.getScopeKey && deps.getScopeKey() !== epoch.scopeKey) return false;
    return true;
  };

  const assertEpochCurrent = (epoch: TransferEpoch): void => {
    if (!isEpochCurrent(epoch)) {
      throw new Error('FILE_TRANSFER_CANCELLED');
    }
  };

  const canSendRemoteCancel = (
    epoch: TransferEpoch,
    allowRemoteCancel: boolean,
  ): boolean => {
    if (!allowRemoteCancel) return false;
    // Authoritative module-level account generation + live peer guards remain accurate
    // even after the viewer screen has unmounted and its React refs stopped updating.
    if (!epoch.isAuthOwnerCurrent()) return false;
    if (!epoch.isPeerNotUserClosed()) return false;
    if (!epoch.isCleanupConnectionCurrent()) return false;
    if (deps.getCleanupAuthKey) {
      const currentAuth = deps.getCleanupAuthKey();
      return (
        typeof currentAuth === 'string' &&
        currentAuth.length > 0 &&
        currentAuth === epoch.cleanupAuthKey
      );
    }
    return true;
  };

  const sendRemoteCancel = async (
    peerDeviceId: string,
    transferId: string,
    epoch: TransferEpoch,
    allowRemoteCancel: boolean,
  ): Promise<void> => {
    if (!transferId || sentRemoteCancels.has(transferId) || !canSendRemoteCancel(epoch, allowRemoteCancel)) {
      return;
    }
    if (!peerDeviceId || isSharedTaskPeer(peerDeviceId) || isProviderSharePeer(peerDeviceId)) {
      return;
    }
    sentRemoteCancels.add(transferId);
    await deps
      .invokePeer(
        peerDeviceId,
        RESUMABLE_FILE_TRANSFER_CHANNEL,
        [{ action: 'cancel', transferId } satisfies ResumableFileTransferRequest],
        {
          // Re-verify account generation and live connection right before packet dispatch.
          preSend: () => {
            if (!canSendRemoteCancel(epoch, allowRemoteCancel)) {
              throw new Error('FILE_TRANSFER_CANCELLED');
            }
          },
        },
      )
      .catch(() => {});
  };

  const pruneStaleTransfers = (): boolean => {
    let pruned = false;
    for (const [id, item] of [...transfers]) {
      if (!isEpochCurrent(item.epoch)) {
        transfers.delete(id);
        item.resumeFn = undefined;
        item.control.cancel();
        if (item.record.state !== 'completed') {
          void item.cleanupFn?.(canSendRemoteCancel(item.epoch, true)).catch(() => {});
        }
        pruned = true;
      }
    }
    return pruned;
  };

  const snapshot = (): MobileFileTransferRecord[] => {
    pruneStaleTransfers();
    return [...transfers.values()]
      .map((item) => ({ ...item.record }))
      .sort((a, b) => b.createdAt - a.createdAt);
  };

  const emit = () => {
    const list = snapshot();
    for (const listener of listeners) {
      try {
        listener(list);
      } catch {
        /* observer only */
      }
    }
  };

  const assertSameAccountPeer = (peerDeviceId: string) => {
    if (!peerDeviceId || isSharedTaskPeer(peerDeviceId) || isProviderSharePeer(peerDeviceId)) {
      throw new Error('FILE_TRANSFER_DENIED');
    }
  };

  const makeInvoke = (
    peerDeviceId: string,
    epoch: TransferEpoch,
    item?: InternalMobileTransfer,
  ): ResumableInvoke => {
    return async <T = unknown>(req: ResumableFileTransferRequest): Promise<T> => {
      assertEpochCurrent(epoch);
      assertSameAccountPeer(peerDeviceId);
      // While the viewer is live under the same account, track the active connection epoch
      // used by this business invoke so a later normal exit cancels on this same connection,
      // while post-exit connection replacement or account switch blocks any late cancel.
      epoch.refreshCleanupConnection();
      const isChunk = req.action === 'chunk';
      const preSend = () => {
        assertEpochCurrent(epoch);
        // Bind cleanup to the EXACT connection on which the packet is actually sent (after
        // DeviceLinkContext's reconnect wait). After viewer exit, assertEpochCurrent throws
        // so the binding stays frozen at the connection that transmitted `init`.
        epoch.refreshCleanupConnection();
      };
      const result = (await deps.invokePeer(
        peerDeviceId,
        RESUMABLE_FILE_TRANSFER_CHANNEL,
        [req],
        isChunk ? { background: true, noResultCache: true, preSend } : { preSend },
      )) as T;
      if (req.action === 'init') {
        const returnedId = (result as { transferId?: unknown } | null)?.transferId;
        if (typeof returnedId === 'string' && returnedId) {
          if (item && !item.record.remoteTransferId) {
            item.record.remoteTransferId = returnedId;
          }
          if (!isEpochCurrent(epoch)) {
            void sendRemoteCancel(peerDeviceId, returnedId, epoch, lastResetAllowsRemoteCancel);
            throw new Error('FILE_TRANSFER_CANCELLED');
          }
        }
      }
      return result;
    };
  };

  const applyProgress = (
    item: InternalMobileTransfer,
    progress: ResumableTransferProgress,
  ) => {
    if (!isEpochCurrent(item.epoch) || transfers.get(item.record.id) !== item) return;
    item.record.remoteTransferId = progress.transferId;
    item.record.transferredBytes = progress.transferredBytes;
    item.record.size = progress.totalBytes;
    item.record.speedBps = progress.speedBps;
    item.record.etaSeconds = progress.etaSeconds;
    item.record.state = progress.state;
    item.record.updatedAt = now();
    emit();
  };

  async function sendFile(params: {
    peerDeviceId: string;
    uri: string;
    fileName: string;
    mimeType?: string;
    target?: ResumableTransferTarget;
    conflictPolicy?: FileConflictPolicy;
    chunkSize?: number;
  }): Promise<MobileFileTransferRecord> {
    const epoch = captureEpoch(params.peerDeviceId);
    assertEpochCurrent(epoch);
    assertSameAccountPeer(params.peerDeviceId);
    const safeName = sanitizeTransferFileName(params.fileName);
    if (!safeName) throw new Error('FILE_TRANSFER_PATH_ESCAPE');
    const info = await storage.readFileInfo(params.uri);
    assertEpochCurrent(epoch);
    if (!info.exists) throw new Error('FILE_TRANSFER_NOT_FOUND');
    if (info.size > RESUMABLE_FILE_MAX_BYTES) throw new Error('FILE_TRANSFER_TOO_LARGE');

    const hashHandle = await storage.openRead(params.uri);
    let fileSha256: string;
    try {
      assertEpochCurrent(epoch);
      fileSha256 = await computeStreamSha256(
        hashHandle,
        info.size,
        RESUMABLE_FILE_CHUNK_BYTES,
        () => assertEpochCurrent(epoch),
      );
    } finally {
      hashHandle.close();
    }

    assertEpochCurrent(epoch);
    const id = nextId();
    const t = now();
    const control = createResumableTransferControl();
    const record: MobileFileTransferRecord = {
      id,
      peerDeviceId: params.peerDeviceId,
      direction: 'upload',
      fileName: safeName,
      size: info.size,
      sha256: fileSha256,
      transferredBytes: 0,
      speedBps: 0,
      etaSeconds: null,
      state: 'pending',
      createdAt: t,
      updatedAt: t,
    };

    const item: InternalMobileTransfer = { epoch, record, control };
    let uploadCleaned = false;
    item.cleanupFn = async (allowRemoteCancel = true) => {
      if (uploadCleaned) return;
      uploadCleaned = true;
      const remoteTransferId = item.record.remoteTransferId;
      if (remoteTransferId) {
        await sendRemoteCancel(params.peerDeviceId, remoteTransferId, epoch, allowRemoteCancel);
      }
    };
    transfers.set(id, item);
    emit();

    const run = async (
      remoteId: string | undefined,
      activeControl: ReturnType<typeof createResumableTransferControl>,
    ): Promise<MobileFileTransferRecord> => {
      assertEpochCurrent(epoch);
      const handle = await storage.openRead(params.uri);
      try {
        assertEpochCurrent(epoch);
        const result = await runResumableUpload({
          fileName: safeName,
          size: info.size,
          sha256: fileSha256,
          mimeType: params.mimeType,
          target: params.target ?? { kind: 'inbox' },
          conflictPolicy: params.conflictPolicy ?? 'rename',
          transferId: remoteId,
          chunkSize: params.chunkSize,
          now,
          control: activeControl,
          invoke: makeInvoke(params.peerDeviceId, epoch, item),
          readChunk: async (offset, length) => {
            assertEpochCurrent(epoch);
            handle.offset = offset;
            const bytes = await handle.readBytes(length);
            assertEpochCurrent(epoch);
            return {
              data: uint8ArrayToBase64(bytes),
              chunkSha256: bytesToHex(sha256(bytes)),
            };
          },
          onProgress: (progress) => applyProgress(item, progress),
        });
        assertEpochCurrent(epoch);
        item.record.remoteTransferId = result.transferId;
        item.record.state = 'completed';
        item.record.transferredBytes = result.size;
        item.record.fileName = result.fileName;
        item.record.errorCode = undefined;
        item.record.updatedAt = now();
        emit();
        return { ...item.record };
      } catch (error) {
        if (!isEpochCurrent(epoch) || transfers.get(id) !== item) {
          if (transfers.get(id) === item) {
            transfers.delete(id);
            emit();
          }
          throw error;
        }
        item.record.state = activeControl.isCancelled ? 'cancelled' : 'failed';
        item.record.errorCode =
          extractFileTransferErrorCode(error) ?? 'FILE_TRANSFER_UNAVAILABLE';
        item.record.updatedAt = now();
        emit();
        throw error;
      } finally {
        handle.close();
      }
    };

    item.resumeFn = () => {
      if (!isEpochCurrent(epoch) || transfers.get(id) !== item) {
        return Promise.reject(new Error('FILE_TRANSFER_CANCELLED'));
      }
      const nextControl = createResumableTransferControl();
      item.control = nextControl;
      item.record.state = 'active';
      item.record.errorCode = undefined;
      item.record.updatedAt = now();
      emit();
      return run(item.record.remoteTransferId, nextControl);
    };

    return run(undefined, control);
  }

  async function receiveFile(params: {
    peerDeviceId: string;
    source: ResumableTransferSource;
    conflictPolicy?: FileConflictPolicy;
    chunkSize?: number;
  }): Promise<MobileFileTransferRecord> {
    const epoch = captureEpoch(params.peerDeviceId);
    assertEpochCurrent(epoch);
    assertSameAccountPeer(params.peerDeviceId);
    const id = nextId();
    const staged = await storage.createStagingFile(id);
    if (!isEpochCurrent(epoch)) {
      try {
        staged.remove();
      } catch {
        /* best-effort cleanup of stale staging file */
      }
      throw new Error('FILE_TRANSFER_CANCELLED');
    }
    const t = now();
    const control = createResumableTransferControl();
    const record: MobileFileTransferRecord = {
      id,
      peerDeviceId: params.peerDeviceId,
      direction: 'download',
      fileName: '',
      size: 0,
      sha256: '',
      transferredBytes: 0,
      speedBps: 0,
      etaSeconds: null,
      state: 'pending',
      createdAt: t,
      updatedAt: t,
    };

    const item: InternalMobileTransfer = { epoch, record, control };
    let downloadCleaned = false;
    let publishInProgress = false;
    let deferredStagingCleanup = false;
    const removeStagedSafely = () => {
      try {
        staged.remove();
      } catch {
        /* best-effort staging removal */
      }
    };
    item.cleanupFn = async (allowRemoteCancel = true) => {
      if (downloadCleaned) return;
      downloadCleaned = true;
      try {
        const remoteTransferId = item.record.remoteTransferId;
        if (remoteTransferId) {
          await sendRemoteCancel(params.peerDeviceId, remoteTransferId, epoch, allowRemoteCancel);
        }
      } finally {
        if (publishInProgress) {
          // Publish owns `.part` until move & rollback complete; defer removal to publish exit.
          deferredStagingCleanup = true;
        } else {
          removeStagedSafely();
        }
      }
    };
    transfers.set(id, item);
    emit();

    const run = async (
      remoteId: string | undefined,
      activeControl: ReturnType<typeof createResumableTransferControl>,
    ): Promise<MobileFileTransferRecord> => {
      item.commitLocked = false;
      const initialOffset = staged.size();
      let preservedRestoreFailure: (Error & { backupUri?: string }) | null = null;
      try {
        assertEpochCurrent(epoch);
        const result = await runResumableDownload({
          source: params.source,
          transferId: remoteId,
          initialOffset,
          chunkSize: params.chunkSize,
          now,
          control: activeControl,
          invoke: makeInvoke(params.peerDeviceId, epoch, item),
          writeChunk: async (offset, dataBase64, chunkSha256, meta) => {
            assertEpochCurrent(epoch);
            if (!item.record.fileName) {
              item.record.fileName = meta.fileName;
              item.record.size = meta.size;
              item.record.sha256 = meta.sha256;
            }
            const bytes = base64ToUint8Array(dataBase64);
            if (chunkSha256 && bytesToHex(sha256(bytes)) !== chunkSha256) {
              throw new Error('FILE_TRANSFER_INTEGRITY');
            }
            const handle = staged.open();
            try {
              handle.offset = offset;
              handle.writeBytesSync(bytes);
            } finally {
              handle.close();
            }
          },
          commitDownload: async (meta) => {
            const assertDownloadCommitAllowed = () => {
              if (activeControl.isCancelled) throw new Error('FILE_TRANSFER_CANCELLED');
              assertEpochCurrent(epoch);
            };
            assertDownloadCommitAllowed();
            const verifyHandle = staged.open();
            let actualHash: string;
            try {
              if (staged.size() !== meta.size) {
                throw new Error('FILE_TRANSFER_INTEGRITY');
              }
              actualHash = await computeStreamSha256(
                verifyHandle,
                meta.size,
                RESUMABLE_FILE_CHUNK_BYTES,
                assertDownloadCommitAllowed,
              );
            } finally {
              verifyHandle.close();
            }
            assertDownloadCommitAllowed();
            if (actualHash !== meta.sha256) {
              staged.remove();
              throw new Error('FILE_TRANSFER_INTEGRITY');
            }
            assertDownloadCommitAllowed();
            let enteredViaStorage = false;
            publishInProgress = true;
            let committed: { savedUri: string; finalName: string };
            try {
              committed = await storage.commitStagedFile(
                staged.uri,
                meta.fileName,
                params.conflictPolicy ?? 'rename',
                {
                  assertAllowed: assertDownloadCommitAllowed,
                  enterPublish: () => {
                    enteredViaStorage = true;
                    item.commitLocked = true;
                  },
                  rollbackPublish: () => {
                    item.commitLocked = false;
                  },
                },
              );
            } catch (commitError) {
              if (
                commitError instanceof Error &&
                typeof (commitError as Error & { backupUri?: unknown }).backupUri === 'string' &&
                (commitError as Error & { backupUri?: string }).backupUri
              ) {
                preservedRestoreFailure = commitError as Error & { backupUri?: string };
              }
              throw commitError;
            } finally {
              publishInProgress = false;
              if (deferredStagingCleanup) {
                deferredStagingCleanup = false;
                removeStagedSafely();
              }
            }
            if (!enteredViaStorage) {
              item.commitLocked = true;
            }
            item.record.fileName = committed.finalName;
            item.record.savedUri = committed.savedUri;
            return { savedPath: committed.savedUri };
          },
          discardLocalPartial: async () => {
            staged.remove();
          },
          onProgress: (progress) => applyProgress(item, progress),
        });
        assertEpochCurrent(epoch);
        item.record.remoteTransferId = result.transferId;
        item.record.state = 'completed';
        item.record.transferredBytes = result.size;
        item.record.savedUri = result.savedPath;
        item.record.errorCode = undefined;
        item.record.updatedAt = now();
        emit();
        return { ...item.record };
      } catch (error) {
        const surfacedError = preservedRestoreFailure ?? error;
        if (!isEpochCurrent(epoch) || transfers.get(id) !== item) {
          try {
            staged.remove();
          } catch {
            /* best-effort cleanup of stale staging file */
          }
          if (transfers.get(id) === item) {
            transfers.delete(id);
            emit();
          }
          throw surfacedError;
        }
        item.record.state = activeControl.isCancelled ? 'cancelled' : 'failed';
        item.record.errorCode =
          extractFileTransferErrorCode(surfacedError) ?? 'FILE_TRANSFER_UNAVAILABLE';
        item.record.updatedAt = now();
        emit();
        throw surfacedError;
      }
    };

    item.resumeFn = () => {
      if (!isEpochCurrent(epoch) || transfers.get(id) !== item) {
        return Promise.reject(new Error('FILE_TRANSFER_CANCELLED'));
      }
      const nextControl = createResumableTransferControl();
      item.control = nextControl;
      item.record.state = 'active';
      item.record.errorCode = undefined;
      item.record.updatedAt = now();
      emit();
      return run(item.record.remoteTransferId, nextControl);
    };

    return run(undefined, control);
  }

  function pause(id: string): boolean {
    if (pruneStaleTransfers()) emit();
    const item = transfers.get(id);
    if (!item || !isEpochCurrent(item.epoch) || item.record.state !== 'active') return false;
    item.control.pause();
    item.record.state = 'paused';
    item.record.updatedAt = now();
    emit();
    return true;
  }

  function resume(id: string): boolean {
    if (pruneStaleTransfers()) emit();
    const item = transfers.get(id);
    if (!item || !isEpochCurrent(item.epoch)) return false;
    if (item.control.isPaused) {
      item.control.resume();
      item.record.state = 'active';
      item.record.updatedAt = now();
      emit();
      return true;
    }
    if (item.record.state === 'failed' && item.resumeFn) {
      void item.resumeFn().catch(() => {});
      return true;
    }
    return false;
  }

  function cancel(id: string): boolean {
    if (pruneStaleTransfers()) emit();
    const item = transfers.get(id);
    if (!item) return false;
    if (item.commitLocked || item.record.state === 'completed' || item.record.state === 'cancelled') {
      return false;
    }
    const wasStopped = item.record.state === 'failed';
    item.resumeFn = undefined;
    item.control.cancel();
    item.record.state = 'cancelled';
    item.record.updatedAt = now();
    emit();
    if (wasStopped) {
      void item.cleanupFn?.().catch(() => {});
    }
    return true;
  }

  function clearFinished(): void {
    pruneStaleTransfers();
    for (const [id, item] of [...transfers]) {
      if (
        item.record.state === 'completed' ||
        item.record.state === 'failed' ||
        item.record.state === 'cancelled'
      ) {
        if (item.record.state !== 'completed') {
          void item.cleanupFn?.().catch(() => {});
        }
        item.resumeFn = undefined;
        transfers.delete(id);
      }
    }
    emit();
  }

  function reset(options?: { allowRemoteCancel?: boolean }): void {
    const allowRemoteCancel = options?.allowRemoteCancel ?? true;
    lastResetAllowsRemoteCancel = allowRemoteCancel;
    generation += 1;
    const stale = [...transfers.values()];
    transfers.clear();
    for (const item of stale) {
      item.resumeFn = undefined;
      item.control.cancel();
      if (item.record.state !== 'completed') {
        void item.cleanupFn?.(allowRemoteCancel).catch(() => {});
      }
    }
    emit();
  }

  function subscribe(listener: (records: MobileFileTransferRecord[]) => void): () => void {
    listeners.add(listener);
    listener(snapshot());
    return () => {
      listeners.delete(listener);
    };
  }

  return {
    sendFile,
    receiveFile,
    pause,
    resume,
    cancel,
    clearFinished,
    reset,
    list: snapshot,
    subscribe,
  };
}
