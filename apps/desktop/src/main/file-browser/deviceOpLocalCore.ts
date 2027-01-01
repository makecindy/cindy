import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { gzip as gzipCb, gunzip as gunzipCb } from 'node:zlib';
import { promisify } from 'node:util';
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import {
  createFile,
  createFolder,
  deleteEntry,
  listAllFiles,
  listDir,
  loadIgnoreMatcher,
  readFile,
  renameEntry,
  RipgrepSearcher,
  statEntry,
  writeFile,
  type SearchEvent,
  type SearcherLogger,
  type SearchMatch,
} from '@cindy/file-browser-core';
import { normalizeWorkingDirForStorage } from '../../shared/workingDir.js';
import { isSameOrInside } from '../git-snapshot/pathContainment.js';
import {
  checkRemoteWorkingDir,
  remoteWorkingDirRejectionToIpcError,
  type RemoteWorkingDirCheckResult,
} from '../device-link/remote-workdir-guard.js';
import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { trackManualTeammateWrite } from '../maker-ipc/memoryTidyWriteActivityCore.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { generateFileThumbnail } from './thumbnail.js';

export { WorkdirWatchManager } from '@cindy/remote-file-service';

export interface LocalFileOpPorts {
  rgPath(): string;
  logger: SearcherLogger;
  assertWritable?(): void;
  preserveAccessAcl?: boolean;
  searchExclude?: readonly string[];
  accepts?(relPath: string): boolean;
  projectRootOnly?: boolean;
}

export async function admitGuestFileOp(
  scope: { readonly exclude: readonly string[]; accepts(relPath: string): boolean; assertReachable(relPaths: readonly string[], write: boolean): Promise<void> },
  args: Pick<RemoteOpArgs, 'op' | 'relPath' | 'fromRel' | 'toRel'>,
  write: boolean,
): Promise<Pick<LocalFileOpPorts, 'searchExclude' | 'accepts'>> {
  const wholeFolder = args.op === 'listAllFiles' || args.op === 'searchCollect';
  const relPaths = args.op === 'renameEntry' ? [args.fromRel ?? '', args.toRel ?? ''] : [wholeFolder ? '' : args.relPath ?? ''];
  await scope.assertReachable(relPaths, write);
  return { searchExclude: scope.exclude, accepts: scope.accepts };
}

const DEVICE_READ_MAX_JSON_BYTES = 1_800_000;

function exceedsFrameBudget(content: string): boolean {
  return Buffer.byteLength(JSON.stringify(content), 'utf8') > DEVICE_READ_MAX_JSON_BYTES;
}

const gzipAsync = promisify(gzipCb);
const gunzipAsync = promisify(gunzipCb);

const CONTENT_GZ_MAX_DECODED_BYTES = 4 * 1024 * 1024;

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

export const SEARCH_COLLECT_MAX_MATCHES = 500;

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

export async function resolveWorkdirExecution(
  workdir: string,
  localProbe: RemoteWorkingDirCheckResult,
  log: Pick<SearcherLogger, 'warn'>,
): Promise<WorkdirExecution> {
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
  let sshHosts: string[] = [];
  try {
    const db = getDbClient().drizzle;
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
    log.warn('workdir execution lookup failed', { error: String(err) });
    if (
      !localProbe.allowed &&
      (localProbe.reason === 'timeout' || localProbe.reason === 'unavailable')
    ) {
      return { kind: 'unavailable', reason: localProbe.reason };
    }
    return { kind: 'local' };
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

export async function resolveRequestedWorkdir(
  args: Pick<RemoteOpArgs, 'op' | 'workdir'>,
  sharedEndpoint: { remoteHostId: string | null } | null,
  log: Pick<SearcherLogger, 'warn'>,
): Promise<{ exec: Extract<WorkdirExecution, { kind: 'local' | 'ssh' }>; workdir: string }> {
  const guardResult = await checkRemoteWorkingDir(args.workdir);
  if (!guardResult.allowed && guardResult.reason === 'invalid') {
    const rejection = remoteWorkingDirRejectionToIpcError(guardResult.reason);
    throwIpcError(rejection.code, rejection.message);
  }

  const exec: WorkdirExecution = sharedEndpoint
    ? sharedEndpoint.remoteHostId
      ? { kind: 'ssh', hostId: sharedEndpoint.remoteHostId }
      : { kind: 'local' }
    : await resolveWorkdirExecution(args.workdir, guardResult, log);
  const workdir =
    exec.kind === 'local' && guardResult.allowed && guardResult.workingDir
      ? guardResult.workingDir
      : args.workdir;

  if (exec.kind === 'unavailable') {
    const rejection = remoteWorkingDirRejectionToIpcError(exec.reason);
    throwIpcError(rejection.code, rejection.message);
  }
  if (exec.kind === 'ambiguous') {
    log.warn('remote-op workdir endpoint ambiguous', { op: args.op, workdir, reason: exec.reason });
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
  return { exec, workdir };
}

export function bad(message: string): { ok: false; message: string } {
  return { ok: false, message };
}

export async function decodeWriteContent(
  args: RemoteOpArgs,
  log: Pick<SearcherLogger, 'warn'>,
): Promise<{ ok: true; content?: string } | { ok: false }> {
  if (typeof args.contentGz !== 'string') return { ok: true, content: args.content };
  try {
    const bytes = await gunzipAsync(Buffer.from(args.contentGz, 'base64'), {
      maxOutputLength: CONTENT_GZ_MAX_DECODED_BYTES,
    });
    return { ok: true, content: bytes.toString('utf8') };
  } catch (err) {
    log.warn('remote-op contentGz decode failed', { op: args.op, error: String(err) });
    return { ok: false };
  }
}

function localSearchCollect(ports: LocalFileOpPorts, q: {
  workdir: string;
  query: string;
  caseSensitive: boolean;
  maxMatches: number;
}): Promise<{
  matches: SearchMatch[];
  truncated: boolean;
  totalMatches: number;
  totalFiles: number;
}> {
  const searcher = new RipgrepSearcher({
    rgPath: ports.rgPath(),
    logger: ports.logger,
    projectRootOnly: ports.projectRootOnly ?? true,
  });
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
    searcher.start({ ...q, exclude: ports.searchExclude, accepts: ports.accepts });
  });
}

export async function runLocalFileOp(
  workdir: string,
  args: RemoteOpArgs,
  writeContent: string | undefined,
  ports: LocalFileOpPorts,
): Promise<unknown> {
  switch (args.op) {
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
        accepts: ports.accepts,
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
        const relPath = args.relPath ?? '';
        const r = await trackManualTeammateWrite(
          { path: path.resolve(workdir, relPath) },
          () => writeFile(
            workdir,
            relPath,
            writeContent ?? '',
            args.expectedResolvedPath,
            ports.assertWritable,
            { preserveAccessAcl: ports.preserveAccessAcl },
          ),
        );
        return { ok: true as const, ...r };
      } catch (err) {
        return bad(String(err));
      }
    }
    case 'createFile': {
      try {
        const relPath = args.relPath ?? '';
        const stat = await trackManualTeammateWrite(
          { path: path.resolve(workdir, relPath) },
          () => createFile(workdir, relPath, ports.assertWritable),
        );
        return { ok: true as const, stat };
      } catch (err) {
        return bad(String(err));
      }
    }
    case 'createFolder': {
      try {
        const relPath = args.relPath ?? '';
        const stat = await trackManualTeammateWrite(
          { path: path.resolve(workdir, relPath) },
          () => createFolder(workdir, relPath, ports.assertWritable),
        );
        return { ok: true as const, stat };
      } catch (err) {
        return bad(String(err));
      }
    }
    case 'renameEntry': {
      try {
        const fromRel = args.fromRel ?? '';
        const toRel = args.toRel ?? '';
        const stat = await trackManualTeammateWrite(
          { paths: [path.resolve(workdir, fromRel), path.resolve(workdir, toRel)] },
          () => renameEntry(workdir, fromRel, toRel, ports.assertWritable),
        );
        return { ok: true as const, stat };
      } catch (err) {
        return bad(String(err));
      }
    }
    case 'deleteEntry': {
      try {
        const relPath = args.relPath ?? '';
        await trackManualTeammateWrite(
          { path: path.resolve(workdir, relPath) },
          () => deleteEntry(workdir, relPath, ports.assertWritable),
        );
        return { ok: true as const };
      } catch (err) {
        return bad(String(err));
      }
    }
    case 'listAllFiles': {
      try {
        return await listAllFiles({
          workdir,
          rgPath: ports.rgPath(),
          cap: args.cap,
          exclude: ports.searchExclude,
          accepts: ports.accepts,
          projectRootOnly: ports.projectRootOnly ?? true,
        });
      } catch (err) {
        return { files: [] as string[], truncated: false, elapsedMs: 0, error: String(err) };
      }
    }
    case 'searchCollect':
      return localSearchCollect(ports, {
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
        const abs = path.join(workdir, st.relPath);
        const realAbs = await fsp.realpath(abs);
        const realRoot = await fsp.realpath(workdir);
        if (!isSameOrInside(realRoot, realAbs)) {
          return bad(`path escapes workdir: ${relPath}`);
        }
        const thumb = await generateFileThumbnail(realAbs);
        if (!thumb.ok) return thumb;
        return { ...thumb, size: st.size, mtimeMs: st.mtimeMs };
      } catch (err) {
        return { ok: false as const, code: 'THUMB_FAILED' as const, message: String(err) };
      }
    }
    default:
      return bad(`unknown op: ${args.op}`);
  }
}
