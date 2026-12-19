import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { gzip as gzipCb, gunzip as gunzipCb } from 'node:zlib';
import { promisify } from 'node:util';
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import {
  listAllFiles,
  listDir,
  loadIgnoreMatcher,
  readFile,
  writeFile,
  createFile,
  createFolder,
  renameEntry,
  deleteEntry,
  statEntry,
  RipgrepSearcher,
  type SearchEvent,
  type SearchMatch,
} from '@cindy/file-browser-core';
import { createLogger } from '../logger.js';
import {
  getCurrentDbClientSnapshot,
  getDbClient,
  type CurrentDbClientSnapshot,
} from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { normalizeWorkingDirForStorage } from '../../shared/workingDir.js';
import { describeErrorChain } from '../utils/errorChain.js';
import {
  remoteWorkingDirRejectionToIpcError,
  type RemoteWorkingDirCheckResult,
} from '../device-link/remote-workdir-guard.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import { sharedTaskFileOperation } from '../device-link/sharedTaskDispatch.js';
import { assertSharedTaskWorkdir } from '../device-link/sharedTaskFileAccess.js';
import { generateFileThumbnail } from './thumbnail.js';

const log = createLogger('file-browser/device-op');

export const DEVICE_READ_MAX_JSON_BYTES = 1_800_000;

function exceedsFrameBudget(content: string): boolean {
  return Buffer.byteLength(JSON.stringify(content), 'utf8') > DEVICE_READ_MAX_JSON_BYTES;
}

const gzipAsync = promisify(gzipCb);
const gunzipAsync = promisify(gunzipCb);

export const CONTENT_GZ_MAX_DECODED_BYTES = 4 * 1024 * 1024;

export const SEARCH_COLLECT_MAX_MATCHES = 500;
export const SEARCH_COLLECT_TIMEOUT_MS = 20_000;

export const READ_ONLY_FILE_BROWSER_REMOTE_OPS: ReadonlySet<string> = new Set([
  'caps',
  'listDir',
  'readFile',
  'stat',
  'listAllFiles',
  'searchCollect',
  'thumbnail',
  'fileUrl',
  'exportFileStatus',
  'exportDirStatus',
]);

export async function encodeReadFileResult(
  data: { relPath: string; content: string; size: number; mtimeMs: number; truncated?: boolean },
  acceptGzip: boolean | undefined,
): Promise<unknown> {
  if (!exceedsFrameBudget(data.content)) {
    return { ok: true as const, data };
  }
  if (acceptGzip === true) {
    const gzB64 = (await gzipAsync(Buffer.from(data.content, 'utf8'))).toString('base64');
    if (!exceedsFrameBudget(gzB64)) {
      return {
        ok: true as const,
        data: { ...data, content: gzB64, contentEncoding: 'gzip' as const },
      };
    }
  }
  return {
    ok: false as const,
    code: 'OVERSIZE' as const,
    stat: { relPath: data.relPath, type: 'file' as const, size: data.size, mtimeMs: data.mtimeMs },
  };
}

export interface RemoteOpArgs {
  expectedResolvedPath?: string;
  op: string;
  workdir: string;
  relPath?: string;
  fromRel?: string;
  toRel?: string;
  content?: string;
  contentGz?: string;
  acceptGzip?: boolean;
  hideMetaFiles?: boolean;
  includeIgnored?: boolean;
  maxEntries?: number;
  docMode?: boolean;
  showIgnoredDirs?: boolean;
  cap?: number;
  query?: string;
  caseSensitive?: boolean;
  maxMatches?: number;
  transferId?: string;
  maxBytes?: number;
  videoCompat?: 'mp4';
  reusable?: boolean;
  skipCache?: boolean;
  name?: unknown;
  file?: unknown;
}

export type WorkdirExecution =
  | { kind: 'local' }
  | { kind: 'ssh'; hostId: string }
  | { kind: 'ambiguous'; reason: string }
  | { kind: 'unavailable'; reason: 'unavailable' | 'timeout' };

export interface ResolveWorkdirExecutionOptions {
  assertCurrent?: () => void;
  getDb?: () => { drizzle: ReturnType<typeof getDbClient>['drizzle'] };
  getDbSnapshot?: () => CurrentDbClientSnapshot | null;
}

function resolveDefaultDbSnapshotReader(): (() => CurrentDbClientSnapshot | null) | undefined {
  try {
    return typeof getCurrentDbClientSnapshot === 'function'
      ? getCurrentDbClientSnapshot
      : undefined;
  } catch {
    return undefined;
  }
}

export async function resolveWorkdirExecution(
  workdir: string,
  localProbe: RemoteWorkingDirCheckResult,
  options: ResolveWorkdirExecutionOptions = {},
): Promise<WorkdirExecution> {
  options.assertCurrent?.();
  const isLocalDir = localProbe.allowed;
  const normalizedWorkdir = normalizeWorkingDirForStorage(workdir);
  if (!normalizedWorkdir) return { kind: 'local' };
  const expandedWorkdir =
    localProbe.allowed && localProbe.workingDir
      ? normalizeWorkingDirForStorage(localProbe.workingDir)
      : null;
  const lookupDirs =
    expandedWorkdir && expandedWorkdir !== normalizedWorkdir
      ? [normalizedWorkdir, expandedWorkdir]
      : [normalizedWorkdir];

  const readDbSnapshot =
    options.getDbSnapshot ?? (!options.getDb ? resolveDefaultDbSnapshotReader() : undefined);
  const snapshotBefore = readDbSnapshot ? readDbSnapshot() : undefined;
  if (readDbSnapshot && !snapshotBefore) {
    log.warn('workdir execution lookup skipped: database unavailable');
    options.assertCurrent?.();
    if (!localProbe.allowed && localProbe.reason === 'timeout') {
      return { kind: 'unavailable', reason: 'timeout' };
    }
    return { kind: 'unavailable', reason: 'unavailable' };
  }

  let sshHosts: string[] = [];
  try {
    const db = options.getDb
      ? options.getDb().drizzle
      : snapshotBefore
        ? snapshotBefore.client.drizzle
        : getDbClient().drizzle;
    const workdirCondition =
      lookupDirs.length === 1
        ? eq(sessions.workingDir, normalizedWorkdir)
        : inArray(sessions.workingDir, lookupDirs);
    const rows = await db
      .selectDistinct({ remoteHostId: sessions.remoteHostId })
      .from(sessions)
      .where(and(workdirCondition, isNotNull(sessions.remoteHostId)));
    sshHosts = rows.map((r) => r.remoteHostId).filter((h): h is string => !!h);
  } catch (err) {
    log.warn('workdir execution lookup failed', { error: describeErrorChain(err) });
    options.assertCurrent?.();
    if (!localProbe.allowed && localProbe.reason === 'timeout') {
      return { kind: 'unavailable', reason: 'timeout' };
    }
    return { kind: 'unavailable', reason: 'unavailable' };
  }

  options.assertCurrent?.();
  if (readDbSnapshot && readDbSnapshot() !== snapshotBefore) {
    return { kind: 'unavailable', reason: 'unavailable' };
  }

  if (isLocalDir && sshHosts.length > 0) {
    return {
      kind: 'ambiguous',
      reason: `workdir exists locally and belongs to SSH session(s) [${sshHosts.join(', ')}]`,
    };
  }
  if (sshHosts.length > 1) {
    return {
      kind: 'ambiguous',
      reason: `workdir belongs to multiple SSH hosts [${sshHosts.join(', ')}]`,
    };
  }
  if (isLocalDir) return { kind: 'local' };
  if (sshHosts.length === 1) return { kind: 'ssh', hostId: sshHosts[0] };
  if (
    !localProbe.allowed &&
    (localProbe.reason === 'timeout' || localProbe.reason === 'unavailable')
  ) {
    return { kind: 'unavailable', reason: localProbe.reason };
  }
  return { kind: 'local' };
}

export interface FileBrowserRemoteOpPorts {
  checkRemoteWorkingDir: (workdir: string) => Promise<RemoteWorkingDirCheckResult>;
  getRipgrepBinaryPath: () => string;
  captureWriteAdmission: () => () => void;
  assertCurrent: () => void;
  capabilities: {
    fileRead: boolean;
    dirExport: boolean;
    folderAttachment: boolean;
  };
  resolveWorkdirExecution: (
    workdir: string,
    localProbe: RemoteWorkingDirCheckResult,
  ) => Promise<WorkdirExecution>;
  executeSshOp?: (params: {
    hostId: string;
    args: RemoteOpArgs;
    writeContent: string | undefined;
    gate?: { beforeSend: () => void | Promise<void> };
  }) => Promise<unknown>;
  fileUrl?: (workdir: string, relPath: string) => Promise<unknown>;
  exportFileStart?: (
    workdir: string,
    relPath: string,
    options: {
      maxBytes?: number;
      videoCompat?: 'mp4';
      reusable?: boolean;
      skipCache?: boolean;
    },
  ) => Promise<unknown>;
  exportFileStatus?: (transferId: string | undefined) => unknown;
  exportDirStart?: (workdir: string, relPath: string) => Promise<unknown>;
  exportDirStatus?: (transferId: string | undefined) => unknown;
}

export function badRemoteOp(message: string): { ok: false; message: string } {
  return { ok: false, message };
}

function localSearchCollect(
  rgPath: string,
  q: {
    workdir: string;
    query: string;
    caseSensitive: boolean;
    maxMatches: number;
  },
): Promise<{
  matches: SearchMatch[];
  truncated: boolean;
  totalMatches: number;
  totalFiles: number;
}> {
  const searcher = new RipgrepSearcher({ rgPath, logger: log });
  const matches: SearchMatch[] = [];
  return new Promise((resolve, reject) => {
    searcher.on('event', (evt: SearchEvent) => {
      if (evt.type === 'match') {
        matches.push(evt);
      } else if (evt.type === 'end') {
        resolve({
          matches,
          truncated: evt.truncated,
          totalMatches: evt.totalMatches,
          totalFiles: evt.totalFiles,
        });
      } else {
        reject(new Error(evt.message));
      }
    });
    searcher.start(q);
  });
}

export function createFileBrowserRemoteOpHandler(
  ports: FileBrowserRemoteOpPorts,
): (args: RemoteOpArgs) => Promise<unknown> {
  return async function handleRemoteOp(args: RemoteOpArgs): Promise<unknown> {
    ports.assertCurrent();
    if (!args || typeof args.op !== 'string' || typeof args.workdir !== 'string' || !args.workdir) {
      return badRemoteOp('invalid remote-op args');
    }
    const sharedTask = getDeviceLinkInvokeContext()?.sharedTask;
    const sharedTaskOperation = sharedTask ? sharedTaskFileOperation(args.op) : null;
    if (sharedTask && !sharedTaskOperation) return badRemoteOp('REMOTE_UNSUPPORTED');
    const sharedTaskEndpoint =
      sharedTask && sharedTaskOperation && args.op !== 'caps'
        ? await assertSharedTaskWorkdir(sharedTask, args.workdir, sharedTaskOperation)
        : null;
    if (args.op === 'caps') {
      const caps = ports.capabilities;
      return {
        ok: true as const,
        gzip: true as const,
        showIgnoredDirs: true as const,
        completeDirectoryListing: true as const,
        fileRead: caps.fileRead,
        dirExport: caps.dirExport,
        folderAttachment: caps.folderAttachment && !sharedTask,
      };
    }

    const isReadOnlyOp = READ_ONLY_FILE_BROWSER_REMOTE_OPS.has(args.op);
    const assertWriteAllowed = isReadOnlyOp ? undefined : ports.captureWriteAdmission();
    assertWriteAllowed?.();

    const guardResult = await ports.checkRemoteWorkingDir(args.workdir);
    ports.assertCurrent();
    if (!guardResult.allowed && guardResult.reason === 'invalid') {
      const rejection = remoteWorkingDirRejectionToIpcError(guardResult.reason);
      throwIpcError(rejection.code, rejection.message);
    }

    const exec: WorkdirExecution = sharedTaskEndpoint
      ? sharedTaskEndpoint.remoteHostId
        ? { kind: 'ssh', hostId: sharedTaskEndpoint.remoteHostId }
        : { kind: 'local' }
      : await ports.resolveWorkdirExecution(args.workdir, guardResult);
    ports.assertCurrent();
    const workdir =
      exec.kind === 'local' && guardResult.allowed && guardResult.workingDir
        ? guardResult.workingDir
        : args.workdir;

    if (exec.kind === 'unavailable') {
      const rejection = remoteWorkingDirRejectionToIpcError(exec.reason);
      throwIpcError(rejection.code, rejection.message);
    }
    if (exec.kind === 'ambiguous') {
      log.warn('remote-op workdir endpoint ambiguous', {
        op: args.op,
        workdir,
        reason: exec.reason,
      });
      throwIpcError('INVALID_PARAMS', 'Remote working directory endpoint is ambiguous.');
    }
    if (exec.kind === 'local' && !guardResult.allowed) {
      log.warn('remote-op workdir rejected by guard', {
        op: args.op,
        workdir: args.workdir,
        reason: guardResult.reason,
      });
      const rejection = remoteWorkingDirRejectionToIpcError(guardResult.reason);
      throwIpcError(rejection.code, rejection.message);
    }

    let writeContent = args.content;
    if (typeof args.contentGz === 'string') {
      try {
        writeContent = (
          await gunzipAsync(Buffer.from(args.contentGz, 'base64'), {
            maxOutputLength: CONTENT_GZ_MAX_DECODED_BYTES,
          })
        ).toString('utf8');
      } catch (err) {
        log.warn('remote-op contentGz decode failed', { op: args.op, error: String(err) });
        return badRemoteOp('invalid contentGz');
      }
    }

    ports.assertCurrent();
    assertWriteAllowed?.();

    if (sharedTask && sharedTaskEndpoint) {
      const current = await assertSharedTaskWorkdir(sharedTask, args.workdir, sharedTaskOperation!);
      if (current.remoteHostId !== sharedTaskEndpoint.remoteHostId)
        throw new Error('[PERMISSION_DENIED] Shared task working directory endpoint mismatch');
    }

    if (exec.kind === 'ssh') {
      if (!ports.executeSshOp) {
        const rejection = remoteWorkingDirRejectionToIpcError('unavailable');
        throwIpcError(rejection.code, rejection.message);
      }
      const hostId = exec.hostId;
      const gate =
        (sharedTask && sharedTaskEndpoint) || assertWriteAllowed
          ? {
              beforeSend: async () => {
                assertWriteAllowed?.();
                if (sharedTask && sharedTaskEndpoint) {
                  const latest = await assertSharedTaskWorkdir(
                    sharedTask,
                    args.workdir,
                    sharedTaskOperation!,
                  );
                  if (latest.remoteHostId !== hostId)
                    throw new Error(
                      '[PERMISSION_DENIED] Shared task working directory endpoint mismatch',
                    );
                }
              },
            }
          : undefined;
      const result = await ports.executeSshOp({ hostId, args, writeContent, gate });
      ports.assertCurrent();
      return result;
    }

    const result = await executeLocalOp(ports, args, workdir, writeContent, assertWriteAllowed);
    ports.assertCurrent();
    return result;
  };
}

async function executeLocalOp(
  ports: FileBrowserRemoteOpPorts,
  args: RemoteOpArgs,
  workdir: string,
  writeContent: string | undefined,
  assertWriteAllowed?: () => void,
): Promise<unknown> {
  const mutationOptions = assertWriteAllowed ? { beforeMutation: assertWriteAllowed } : undefined;
  switch (args.op) {
    case 'fileUrl': {
      if (!ports.fileUrl) return badRemoteOp('REMOTE_UNSUPPORTED');
      return ports.fileUrl(workdir, args.relPath ?? '');
    }
    case 'listDir': {
      const matcher =
        args.includeIgnored === true
          ? null
          : await loadIgnoreMatcher(workdir, {
              hideMetaFiles: args.hideMetaFiles ?? true,
              honorVcsIgnore: false,
              showIgnoredDirs: args.showIgnoredDirs === true,
            });
      return listDir(workdir, args.relPath ?? '', matcher, {
        docMode: args.includeIgnored === true ? false : args.docMode,
        maxEntries: args.maxEntries,
      });
    }
    case 'readFile': {
      try {
        const data = await readFile(workdir, args.relPath ?? '');
        return await encodeReadFileResult(data, args.acceptGzip);
      } catch (err) {
        const code = (err as Error & { code?: string }).code;
        if (code === 'BINARY_FILE') return { ok: false as const, code: 'BINARY_FILE' as const };
        return { ok: false as const, code: 'READ_FAILED' as const, message: String(err) };
      }
    }
    case 'stat':
      return statEntry(workdir, args.relPath ?? '');
    case 'writeFile': {
      try {
        const r = await writeFile(
          workdir,
          args.relPath ?? '',
          writeContent ?? '',
          args.expectedResolvedPath,
          mutationOptions,
        );
        return { ok: true as const, ...r };
      } catch (err) {
        if (isIpcError(err)) throw err;
        return badRemoteOp(String(err));
      }
    }
    case 'createFile': {
      try {
        return {
          ok: true as const,
          stat: await createFile(workdir, args.relPath ?? '', mutationOptions),
        };
      } catch (err) {
        if (isIpcError(err)) throw err;
        return badRemoteOp(String(err));
      }
    }
    case 'createFolder': {
      try {
        return {
          ok: true as const,
          stat: await createFolder(workdir, args.relPath ?? '', mutationOptions),
        };
      } catch (err) {
        if (isIpcError(err)) throw err;
        return badRemoteOp(String(err));
      }
    }
    case 'renameEntry': {
      try {
        return {
          ok: true as const,
          stat: await renameEntry(
            workdir,
            args.fromRel ?? '',
            args.toRel ?? '',
            mutationOptions,
          ),
        };
      } catch (err) {
        if (isIpcError(err)) throw err;
        return badRemoteOp(String(err));
      }
    }
    case 'deleteEntry': {
      try {
        await deleteEntry(workdir, args.relPath ?? '', mutationOptions);
        return { ok: true as const };
      } catch (err) {
        if (isIpcError(err)) throw err;
        return badRemoteOp(String(err));
      }
    }
    case 'listAllFiles': {
      try {
        return await listAllFiles({
          workdir,
          rgPath: ports.getRipgrepBinaryPath(),
          cap: args.cap,
        });
      } catch (err) {
        return { files: [] as string[], truncated: false, elapsedMs: 0, error: String(err) };
      }
    }
    case 'exportFileStart': {
      if (!ports.exportFileStart) return badRemoteOp('REMOTE_UNSUPPORTED');
      return ports.exportFileStart(workdir, args.relPath ?? '', {
        maxBytes: args.maxBytes,
        videoCompat: args.videoCompat,
        reusable: args.reusable,
        skipCache: args.skipCache,
      });
    }
    case 'exportFileStatus': {
      if (!ports.exportFileStatus) return badRemoteOp('REMOTE_UNSUPPORTED');
      return ports.exportFileStatus(args.transferId);
    }
    case 'exportDirStart': {
      if (!ports.exportDirStart) return badRemoteOp('REMOTE_UNSUPPORTED');
      return ports.exportDirStart(workdir, args.relPath ?? '');
    }
    case 'exportDirStatus': {
      if (!ports.exportDirStatus) return badRemoteOp('REMOTE_UNSUPPORTED');
      return ports.exportDirStatus(args.transferId);
    }
    case 'searchCollect':
      return localSearchCollect(ports.getRipgrepBinaryPath(), {
        workdir,
        query: args.query ?? '',
        caseSensitive: args.caseSensitive === true,
        maxMatches: Math.min(
          args.maxMatches ?? SEARCH_COLLECT_MAX_MATCHES,
          SEARCH_COLLECT_MAX_MATCHES,
        ),
      });
    case 'thumbnail': {
      try {
        const relPath = args.relPath ?? '';
        const st = await statEntry(workdir, relPath);
        if (st.type !== 'file')
          return { ok: false as const, code: 'THUMB_FAILED' as const, message: 'not a file' };
        const abs = path.resolve(workdir, relPath);
        const realAbs = await fsp.realpath(abs);
        const realRoot = await fsp.realpath(workdir);
        if (realAbs !== realRoot && !realAbs.startsWith(realRoot + path.sep)) {
          return badRemoteOp(`path escapes workdir: ${relPath}`);
        }
        const thumb = await generateFileThumbnail(realAbs);
        if (!thumb.ok) return thumb;
        return { ...thumb, size: st.size, mtimeMs: st.mtimeMs };
      } catch (err) {
        return { ok: false as const, code: 'THUMB_FAILED' as const, message: String(err) };
      }
    }
    default:
      return badRemoteOp(`unknown op: ${args.op}`);
  }
}
