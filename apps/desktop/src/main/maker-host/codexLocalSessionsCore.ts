import { historyHomeForRollout, type CodexHistoryAncestorIndex, type ThreadLocation } from './codex-thread-locations.js';
import { atomicWriteFileSync } from '../utils/atomicWriteFile';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import type Database from 'better-sqlite3';
import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import { createReadStream } from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { Readable } from 'node:stream';
import { createZstdDecompress } from 'node:zlib';
import { parseCodexConfigToml as parseToml } from './codex-config-toml.js';

import {
  allUserDataDirNames,
  brandUserDataDirName,
} from '@cindy/maker-shared/brand-identity';
import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';

import {
  CodexResumePreparationBlockedError,
  isOversizedLiveTailStats,
  measureRolloutLiveTailStats,
} from '@cindy/maker-core';

import { getCurrentDbClientSnapshot, getDbClient } from '../localDb/client/current.js';
import { createBetterSqliteDatabase } from '../localDb/betterSqliteFactory.js';
import { createLogger } from '../logger.js';

export interface CodexLocalSessionsPorts {
  getUserDataDir(): string;
  assertCurrent?(): void;
}

export type SqlScalar = string | number | bigint | Buffer | null;

export type SqlRow = Record<string, SqlScalar | undefined>;

export interface CodexThreadSummary {
  threadId: string;
  sourceHome: string;
  sourceDbPath: string | null;
  rolloutPath: string;
  title: string;
  cwd: string;
  workspaceKind: 'project' | 'dialogue';
  model: string;
  effort: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';
  permissionMode: 'ask' | 'auto' | 'bypassPermissions';
  tokensUsed: number;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
}

export interface CodexThreadStateDump {
  threads: Array<Record<string, unknown>>;
  threadDynamicTools: Array<Record<string, unknown>>;
  threadSpawnEdges: Array<Record<string, unknown>>;
  rolloutPath: string | null;
}

export interface ImportSharedCodexThreadParams {
  pathFor?(logical: string): string;
  assertCurrent?(): void;
  migration?: boolean;
  threadId: string;
  stateRows: {
    threads: Array<Record<string, unknown>>;
    threadDynamicTools: Array<Record<string, unknown>>;
    threadSpawnEdges: Array<Record<string, unknown>>;
  };
  rolloutBuffer: Buffer | null;
  writeRollout?: (target: string) => Promise<void>;
  rolloutFilename: string | null;
  newCwd: string;
  title: string;
  updatedAt: number;
}

export interface ImportSharedCodexThreadResult {
  rolloutPath: string | null;
  rolloutWritten: boolean;
  stateWritten: boolean;
  previousState: {
    dbPath: string;
    values: Record<string, SqlScalar>;
  } | null;
  statePresent: boolean;
}

export type CodexHistoryOversizedClass = 'oversized' | 'healthy' | 'unknown';

export interface CodexSessionIndexEntry {
  title: string;
  customTitle: string | null;
  updatedAt: number | null;
}

export function createCodexLocalSessions(ports: CodexLocalSessionsPorts) {
  const log = createLogger('codex-local-sessions');

  const SQLITE_BUSY_TIMEOUT_MS = 3000;
  const EMPTY_ROLLOUT_RECOVERY_GRACE_MS = 15 * 60_000;
  const MAX_RECOVERY_PATH_ATTEMPTS = 8;

  function isNonEmptyRolloutFile(filePath: string, threadId: string): boolean {
    const state = readRegularRolloutPathState(filePath);
    if (state === 'unsafe') {
      throw resumePreparationBlocked(threadId, 'the rollout path is not a stable regular file');
    }
    return state === 'non-empty-file';
  }

  interface EmptyRolloutSnapshot {
    dev: bigint;
    ino: bigint;
    mtimeMs: number;
    ctimeMs: number;
    birthtimeMs: number | null;
  }

  interface NonEmptyRolloutSnapshot extends EmptyRolloutSnapshot {
    size: number;
  }

  function readEmptyRolloutSnapshot(filePath: string): EmptyRolloutSnapshot | null {
    try {
      const before = fs.lstatSync(filePath, { bigint: true });
      if (!before.isFile() || before.size !== 0n) return null;
      const stat = fs.lstatSync(filePath, { bigint: true });
      if (
        !stat.isFile()
        || stat.size !== 0n
        || before.dev !== stat.dev
        || before.ino !== stat.ino
      ) return null;
      return {
        dev: stat.dev,
        ino: stat.ino,
        mtimeMs: msFromNs(stat.mtimeNs),
        ctimeMs: msFromNs(stat.ctimeNs),
        birthtimeMs: usableBirthtimeMs(stat),
      };
    } catch {
      return null;
    }
  }

  function isStableEmptyRollout(snapshot: EmptyRolloutSnapshot): boolean {
    const latestIdentityTime = Math.max(
      snapshot.mtimeMs,
      snapshot.ctimeMs,
      snapshot.birthtimeMs ?? 0,
    );
    return Date.now() - latestIdentityTime >= EMPTY_ROLLOUT_RECOVERY_GRACE_MS;
  }

  function msFromNs(ns: bigint): number {
    let seconds = ns / 1_000_000_000n;
    let nanoseconds = ns % 1_000_000_000n;
    if (nanoseconds < 0n) {
      seconds -= 1n;
      nanoseconds += 1_000_000_000n;
    }
    return Number(seconds) * 1e3 + Number(nanoseconds) / 1e6;
  }

  function usableBirthtimeMs(stat: fs.BigIntStats): number | null {
    const birthtimeMs = msFromNs(stat.birthtimeNs);
    return Number.isFinite(birthtimeMs) && birthtimeMs > 0 ? birthtimeMs : null;
  }

  function emptyRolloutStillMatches(
    filePath: string,
    expected: EmptyRolloutSnapshot,
  ): boolean {
    const current = readEmptyRolloutSnapshot(filePath);
    return !!current
      && current.dev === expected.dev
      && current.ino === expected.ino
      && current.mtimeMs === expected.mtimeMs
      && current.ctimeMs === expected.ctimeMs
      && current.birthtimeMs === expected.birthtimeMs;
  }

  function readRegularEmptyRolloutSnapshot(filePath: string): EmptyRolloutSnapshot | null {
    try {
      const before = fs.lstatSync(filePath, { bigint: true });
      if (!before.isFile() || before.size !== 0n) return null;
      const after = fs.lstatSync(filePath, { bigint: true });
      if (
        !after.isFile()
        || after.size !== 0n
        || before.dev !== after.dev
        || before.ino !== after.ino
      ) return null;
      return {
        dev: after.dev,
        ino: after.ino,
        mtimeMs: msFromNs(after.mtimeNs),
        ctimeMs: msFromNs(after.ctimeNs),
        birthtimeMs: usableBirthtimeMs(after),
      };
    } catch {
      return null;
    }
  }

  function regularEmptyRolloutStillMatches(
    filePath: string,
    expected: EmptyRolloutSnapshot,
  ): boolean {
    const current = readRegularEmptyRolloutSnapshot(filePath);
    return !!current
      && current.dev === expected.dev
      && current.ino === expected.ino
      && current.mtimeMs === expected.mtimeMs
      && current.ctimeMs === expected.ctimeMs
      && current.birthtimeMs === expected.birthtimeMs;
  }

  function readNonEmptyRolloutSnapshot(filePath: string): NonEmptyRolloutSnapshot | null {
    try {
      const before = fs.lstatSync(filePath, { bigint: true });
      if (!before.isFile() || before.size <= 0n) return null;
      const stat = fs.lstatSync(filePath, { bigint: true });
      if (
        !stat.isFile()
        || stat.size <= 0n
        || before.dev !== stat.dev
        || before.ino !== stat.ino
      ) return null;
      return {
        dev: stat.dev,
        ino: stat.ino,
        size: Number(stat.size),
        mtimeMs: msFromNs(stat.mtimeNs),
        ctimeMs: msFromNs(stat.ctimeNs),
        birthtimeMs: usableBirthtimeMs(stat),
      };
    } catch {
      return null;
    }
  }

  function nonEmptyRolloutStillMatches(
    filePath: string,
    expected: NonEmptyRolloutSnapshot,
  ): boolean {
    const current = readNonEmptyRolloutSnapshot(filePath);
    return !!current
      && current.dev === expected.dev
      && current.ino === expected.ino
      && current.size === expected.size
      && current.mtimeMs === expected.mtimeMs
      && current.ctimeMs === expected.ctimeMs
      && current.birthtimeMs === expected.birthtimeMs;
  }

  function filesHaveSameContents(leftPath: string, rightPath: string, prefixBytes?: number): boolean {
    let leftFd: number | null = null;
    let rightFd: number | null = null;
    try {
      const leftStat = fs.statSync(leftPath);
      const rightStat = fs.statSync(rightPath);
      if (!leftStat.isFile() || !rightStat.isFile()) return false;
      if (prefixBytes === undefined ? leftStat.size !== rightStat.size
        : leftStat.size < prefixBytes || rightStat.size < prefixBytes) return false;
      leftFd = fs.openSync(leftPath, 'r');
      rightFd = fs.openSync(rightPath, 'r');
      const left = Buffer.allocUnsafe(64 * 1024);
      const right = Buffer.allocUnsafe(64 * 1024);
      let remaining = prefixBytes ?? leftStat.size;
      while (remaining > 0) {
        const length = Math.min(left.length, remaining);
        const leftRead = fs.readSync(leftFd, left, 0, length, null);
        const rightRead = fs.readSync(rightFd, right, 0, length, null);
        if (leftRead !== rightRead) return false;
        if (leftRead === 0) return false;
        if (!left.subarray(0, leftRead).equals(right.subarray(0, rightRead))) return false;
        remaining -= leftRead;
      }
      return true;
    } catch {
      return false;
    } finally {
      if (leftFd !== null) {
        try { fs.closeSync(leftFd); } catch { }
      }
      if (rightFd !== null) {
        try { fs.closeSync(rightFd); } catch { }
      }
    }
  }

  function readPrivateExactRolloutSnapshot(
    targetHome: string,
    filePath: string,
    contents: string,
  ): NonEmptyRolloutSnapshot | null {
    const expected = Buffer.from(contents, 'utf-8');
    if (expected.length === 0 || !isPathInside(targetHome, filePath)) return null;

    let fd: number | null = null;
    try {
      const expectedSize = BigInt(expected.length);
      const before = fs.lstatSync(filePath, { bigint: true });
      if (!before.isFile() || before.size !== expectedSize) return null;

      const noFollow = typeof fs.constants.O_NOFOLLOW === 'number'
        ? fs.constants.O_NOFOLLOW
        : 0;
      fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow);
      const opened = fs.fstatSync(fd, { bigint: true });
      if (
        !opened.isFile()
        || opened.size !== expectedSize
        || opened.dev !== before.dev
        || opened.ino !== before.ino
      ) return null;

      const chunk = Buffer.allocUnsafe(64 * 1024);
      let offset = 0;
      while (offset < expected.length) {
        const read = fs.readSync(fd, chunk, 0, Math.min(chunk.length, expected.length - offset), null);
        if (read <= 0 || !chunk.subarray(0, read).equals(expected.subarray(offset, offset + read))) {
          return null;
        }
        offset += read;
      }
      if (fs.readSync(fd, chunk, 0, 1, null) !== 0) return null;

      const after = fs.lstatSync(filePath, { bigint: true });
      if (
        !after.isFile()
        || after.dev !== opened.dev
        || after.ino !== opened.ino
        || after.size !== opened.size
        || !isPathInside(targetHome, filePath)
      ) return null;
      return {
        dev: after.dev,
        ino: after.ino,
        size: Number(after.size),
        mtimeMs: msFromNs(after.mtimeNs),
        ctimeMs: msFromNs(after.ctimeNs),
        birthtimeMs: usableBirthtimeMs(after),
      };
    } catch {
      return null;
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { }
      }
    }
  }







  function readCodexThreadStorageForArchive(threadId: string): {
    historyHome: string; sqliteHome: string; rolloutPath: string;
  } | undefined {
    if (!isLikelyThreadId(threadId)) return;
    const thread = findThreadByIdInHome(getDesktopCodexHome(), threadId)
      ?? findExternalThreadById(threadId);
    return archiveStorageForThread(thread);
  }

  async function readCodexThreadStorageForArchiveAsync(threadId: string): Promise<{
    historyHome: string; sqliteHome: string; rolloutPath: string;
  } | undefined> {
    if (!isLikelyThreadId(threadId)) return;
    const currentHome = getDesktopCodexHome();
    const externalHomes = discoverExternalCodexHomesSync();
    const find = async (home: string) =>
      findThreadByIdInDatabase(home, threadId) ?? await findRolloutAsync(home, threadId);
    const current = await find(currentHome);
    if (current) return archiveStorageForThread(current);
    let best: CodexThreadSummary | null = null;
    for (const home of externalHomes) {
      const found = await find(home);
      if (found && (!best || best.updatedAt < found.updatedAt)) best = found;
    }
    return archiveStorageForThread(best);
  }

  function locateChildRollout(storage: { sqliteHome: string; historyHome: string }, childId: string) {
    if (!isLikelyThreadId(childId)) return;
    const dbPath = findLatestStateDb(storage.sqliteHome);
    const file = dbPath && readThreadRolloutPath(dbPath, childId);
    if (file && readPrivateRolloutPathState(storage.historyHome, file) === 'non-empty-file') return { rolloutPath: file };
  }

  async function locateDamagedCodexIndex(threadId: string, ownerId: string, accountsDir: string) {
    if (!isLikelyThreadId(threadId)) return;
    const ownerDb = getCurrentDbClientSnapshot();
    if (!ownerDb || ownerDb.userId !== ownerId) return;
    const anchors = await ownerDb.client.query<{ turnId: string | null }>(
      `SELECT (SELECT CASE WHEN json_valid(m.agent_meta) AND json_extract(m.agent_meta, '$.turnCompleted') = 1
        AND json_extract(m.agent_meta, '$.nativeForkAnchor.sdkSessionId') = s.sdk_session_id
        AND json_extract(m.agent_meta, '$.nativeForkAnchor.kind') = 'turn'
        AND json_extract(m.agent_meta, '$.nativeForkAnchor.agentKind') = 'codex'
        THEN json_extract(m.agent_meta, '$.nativeForkAnchor.id') END FROM messages m
        WHERE m.session_id = s.id AND m.role = 'assistant'
        ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS turnId
       FROM sessions s WHERE s.agent_kind = 'codex' AND s.sdk_session_id = ? AND s.remote_host_id IS NULL
        AND (s.agent_device_id IS NULL OR TRIM(s.agent_device_id) = '') LIMIT 2`,
      [threadId],
    );
    const turnId = anchors.length === 1 && anchors[0]?.turnId;
    if (!turnId) return;
    const sharedHome = getDesktopCodexHome();
    const accountEntries = await fsp.readdir(accountsDir, { withFileTypes: true });
    if (accountEntries.some(entry => entry.isSymbolicLink())) return;
    const homes = accountEntries.filter(entry => entry.isDirectory() && entry.name !== 'thread-index')
      .map(entry => path.join(accountsDir, entry.name));
    homes.push(sharedHome);
    let candidate: { threadId: string; path: string; sqliteHome: string } | undefined;
    for (const home of homes) {
      let entries: fs.Dirent[];
      try { entries = await fsp.readdir(home, { withFileTypes: true }); }
      catch (error) {
        if (home === sharedHome && (error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      const states = entries.filter(entry => /^state_\d+\.sqlite$/.test(entry.name))
        .sort((a, b) => b.name.localeCompare(a.name, 'en', { numeric: true }));
      if (!states.length) continue;
      if (!states[0]!.isFile() || (await fsp.realpath(home)) !== home) return;
      const db = openReadonlyDb(path.join(home, states[0]!.name));
      let rolloutPath;
      try {
        rolloutPath = queryThreadRolloutPath(db, threadId);
      } finally { db.close(); }
      if (rolloutPath === undefined) continue;
      const file = normalizeCodexWindowsPath(rolloutPath);
      if (candidate || !path.isAbsolute(file) || !isCanonicalCodexRolloutPath(file, threadId)) return;
      const historyHome = historyHomeForRollout(file);
      if (!homes.includes(historyHome) || readPrivateRolloutPathState(historyHome, file) !== 'non-empty-file'
        || await fsp.realpath(file) !== file) return;
      const meta: unknown = JSON.parse(readFirstLineSync(file) ?? 'null');
      if (!isRecord(meta) || meta.type !== 'session_meta' || !isRecord(meta.payload) || meta.payload.id !== threadId) return;
      if (!await matchesCompletedCodexTurn(file, turnId)) return;
      candidate = { threadId, path: file, sqliteHome: home };
    }
    if (ownerDb === getCurrentDbClientSnapshot()) return candidate;
  }

  async function matchesCompletedCodexTurn(file: string, turnId: string): Promise<boolean> {
    const handle = await fsp.open(file, 'r');
    try {
      const stats = await handle.stat({ bigint: true });
      if (stats.size > BigInt(Number.MAX_SAFE_INTEGER)) return false;
      const size = Number(stats.size);
      const length = Math.min(size, 2 * 1024 * 1024);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, size - length);
      if (bytesRead !== length) return false;
      const lines = buffer.toString('utf8').trimEnd().split('\n');
      if (length < size) lines.shift();
      for (const line of lines.reverse()) {
        const entry: unknown = JSON.parse(line);
        if (!isRecord(entry) || !isRecord(entry.payload)) continue;
        if (entry.type === 'turn_context') return false;
        if (entry.type === 'event_msg') {
          if (entry.payload.type === 'task_complete') return entry.payload.turn_id === turnId;
          if (entry.payload.type === 'task_started' || entry.payload.type === 'turn_aborted') return false;
        }
      }
      return false;
    } finally { await handle.close(); }
  }

  function archiveStorageForThread(thread: CodexThreadSummary | null): {
    historyHome: string; sqliteHome: string; rolloutPath: string;
  } | undefined {
    if (!thread) return;
    let sqliteHome = thread.sourceDbPath ? path.dirname(thread.sourceDbPath) : thread.sourceHome;
    if (!thread.sourceDbPath) {
      let config: Record<string, unknown>;
      try { config = parseToml(fs.readFileSync(path.join(thread.sourceHome, 'config.toml'), 'utf8')); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        config = {};
      }
      if (config.sqlite_home !== undefined && typeof config.sqlite_home !== 'string') {
        throw new Error('Invalid Codex sqlite_home');
      }
      if (typeof config.sqlite_home === 'string') sqliteHome = path.resolve(thread.sourceHome, config.sqlite_home);
    }
    return { historyHome: historyHomeForRollout(thread.rolloutPath),
      sqliteHome,
      rolloutPath: thread.rolloutPath };
  }

  async function prepareExternalCodexSessionForResume(
    threadId: string,
    subscription?: { codexHome?: string; sourceCodexHome?: string; skipExternalDiscovery?: boolean },
  ): Promise<string | undefined> {
    const targetHome = subscription?.codexHome ?? getDesktopCodexHome();
    const sourceHome = subscription?.sourceCodexHome;
    const prepared = await prepareExternalCodexSessionStorage(
      threadId,
      targetHome,
      sourceHome,
      subscription?.skipExternalDiscovery ? { skipExternalDiscovery: true } : undefined,
    );
    return prepared ? prepareCodexRolloutForResume(threadId, prepared, targetHome, true, sourceHome) : prepared;
  }

  async function prepareExternalCodexSessionStorage(
    threadId: string,
    targetHome: string,
    sourceHome?: string,
    options?: { skipExternalDiscovery?: boolean },
  ): Promise<string | undefined> {
    if (!isLikelyThreadId(threadId)) return;
    const targetDbPath = findLatestStateDb(targetHome);
    if (!targetDbPath) {
      if (options?.skipExternalDiscovery) {
        const localThread = findExternalThreadByIdFromRollouts(targetHome, threadId);
        if (localThread?.rolloutPath && isNonEmptyRolloutFile(localThread.rolloutPath, threadId)) {
          return localThread.rolloutPath;
        }
      }
      log.debug('prepare resume skipped: target Codex state DB missing', { threadId });
      return;
    }

    let targetRollout = readThreadRolloutPath(targetDbPath, threadId);
    if (targetRollout) {
      const recordedTargetRollout = targetRollout;
      const targetIsPrivate = isPathInside(targetHome, targetRollout);

      if (
        targetIsPrivate
        && readPrivateRolloutPathState(targetHome, targetRollout) === 'non-empty-file'
      ) {
        return targetRollout;
      }

      const nativeWinner = restoreInterruptedNativeCanonicalWithoutState(
        targetHome,
        threadId,
        { requireAllNativePrecursorsConverged: true },
      );
      if (nativeWinner) {
        const snapshot = readPrivateNonEmptyRolloutSnapshot(targetHome, nativeWinner);
        if (!snapshot) {
          throw resumePreparationBlocked(
            threadId,
            'the native private rollout changed before state reconciliation',
          );
        }
        const remainingEmptyGuard = observePendingInterruptedEmptyPreservations(
          targetHome,
          threadId,
        );
        const assertNativeCanonicalNamespaceUnchanged = () => {
          assertNoUnexpectedCanonicalRollouts(
            threadId,
            targetHome,
            [nativeWinner],
          );
        };
        const assertNativeHandoffUnchanged = combineHandoffGuards(
          remainingEmptyGuard,
          assertNativeCanonicalNamespaceUnchanged,
        );
        if (handoffThreadToNativeRollout(
          targetDbPath,
          threadId,
          targetHome,
          targetRollout,
          { path: nativeWinner, created: false, snapshot },
          assertNativeHandoffUnchanged,
        )) {
          return acceptStateBackedWinnerAfterRecovery(
            targetDbPath,
            threadId,
            targetHome,
            nativeWinner,
            { beforeReturn: assertNativeCanonicalNamespaceUnchanged },
          );
        }
        const concurrentWinner = readPrivateNonEmptyRollout(
          targetDbPath,
          threadId,
          targetHome,
        );
        if (concurrentWinner) {
          if (!samePath(concurrentWinner, nativeWinner)) {
            throw resumePreparationBlocked(
              threadId,
              'concurrent state selected a different private winner during native reconciliation',
            );
          }
          return acceptStateBackedWinnerAfterRecovery(
            targetDbPath,
            threadId,
            targetHome,
            concurrentWinner,
            { beforeReturn: assertNativeCanonicalNamespaceUnchanged },
          );
        }
        throw resumePreparationBlocked(
          threadId,
          'state changed before native rollout reconciliation',
        );
      }

      const localCanonicalSet = observeCurrentHomeCanonicalRollouts(targetHome, threadId);
      if (localCanonicalSet.nonEmpty.length > 0) {
        throw resumePreparationBlocked(
          threadId,
          'a private canonical rollout materialized during recovery planning',
        );
      }
      const canonicalEmptiesToPreserve = targetIsPrivate
        ? localCanonicalSet.empties.filter(
          (candidate) => !samePath(candidate.path, recordedTargetRollout),
        )
        : localCanonicalSet.empties;
      const retainedCanonicalEmpties = targetIsPrivate
        ? localCanonicalSet.empties.filter(
          (candidate) => samePath(candidate.path, recordedTargetRollout),
        )
        : [];
      const assertCanonicalEmptiesUnchanged = preserveAdditionalCanonicalEmptiesBeforeHandoff(
        threadId,
        targetHome,
        canonicalEmptiesToPreserve,
      );
      const assertCanonicalNamespaceUnchanged = createCanonicalNamespaceGuard(
        threadId,
        targetHome,
        retainedCanonicalEmpties,
      );
      assertCanonicalNamespaceUnchanged();
      const assertInterruptedEmptiesUnchanged = observePendingInterruptedEmptyPreservations(
        targetHome,
        threadId,
      );
      const assertExistingStatePrecursorsUnchanged = combineHandoffGuards(
        assertCanonicalEmptiesUnchanged,
        assertInterruptedEmptiesUnchanged,
        assertCanonicalNamespaceUnchanged,
      );

      if (readEmptyRolloutSnapshot(targetRollout)) {
        try {
          return await recoverStableEmptyRollout(
            threadId,
            targetDbPath,
            targetHome,
            targetRollout,
            assertExistingStatePrecursorsUnchanged,
            assertCanonicalNamespaceUnchanged,
          );
        } catch (error) {
          failClosedResumePreparation(threadId, 'empty rollout recovery', error);
        }
      }

      if (!targetIsPrivate && isNonEmptyRolloutFile(targetRollout, threadId)) {
        try {
          const row = readRawThreadRow(targetDbPath, threadId);
          const preferred = privateRolloutPathForStateRow(targetHome, targetRollout, row);
          const adopted = await copyExternalRolloutAtomically(
            targetRollout,
            preferred,
            threadId,
            {
              targetHome,
              allowSibling: true,
              skipPreferred: true,
            },
          );
          if (!adopted) {
            throw resumePreparationBlocked(threadId, 'external rollout changed during private adoption');
          }
          if (await readPaginatedBase(threadId, adopted.path)) {
            await rememberCodexHistorySource(threadId, targetHome, adopted.path, targetRollout);
          }
          if (handoffThreadToCopiedRollout(
            targetDbPath,
            threadId,
            targetHome,
            targetRollout,
            adopted,
            assertExistingStatePrecursorsUnchanged,
          )) {
            return acceptStateBackedWinnerAfterRecovery(
              targetDbPath,
              threadId,
              targetHome,
              adopted.path,
              { beforeReturn: assertCanonicalNamespaceUnchanged },
            );
          }
          const winner = readPrivateNonEmptyRollout(targetDbPath, threadId, targetHome);
          if (winner) {
            return acceptStateBackedWinnerAfterRecovery(
              targetDbPath,
              threadId,
              targetHome,
              winner,
              { beforeReturn: assertCanonicalNamespaceUnchanged },
            );
          }
          throw resumePreparationBlocked(threadId, 'external rollout pointer changed during private adoption');
        } catch (error) {
          failClosedResumePreparation(threadId, 'external rollout adoption', error);
        }
      }

      if (!targetIsPrivate) {
        try {
          return await recoverMissingExternalRollout(
            threadId,
            targetDbPath,
            targetHome,
            targetRollout,
            assertExistingStatePrecursorsUnchanged,
            assertCanonicalNamespaceUnchanged,
          );
        } catch (error) {
          failClosedResumePreparation(threadId, 'missing external rollout recovery', error);
        }
      }

      const expectedMissingPrivateRollout = targetRollout;
      const external = options?.skipExternalDiscovery ? null : await findExternalThreadAsync(threadId, sourceHome);
      if (external && isNonEmptyRolloutFile(external.rolloutPath, threadId)) {
        try {
          const adopted = await copyExternalRolloutAtomically(
            external.rolloutPath,
            expectedMissingPrivateRollout,
            threadId,
            {
              targetHome,
              allowSibling: true,
              skipPreferred: true,
            },
          );
          if (!adopted) {
            throw resumePreparationBlocked(threadId, 'external fallback changed during private adoption');
          }
          if (samePath(adopted.path, expectedMissingPrivateRollout)) {
            if (privateRolloutPublicationOwnsPath(targetHome, adopted)) {
              return acceptStateBackedWinnerAfterRecovery(
                targetDbPath,
                threadId,
                targetHome,
                adopted.path,
                { allowedCanonicalPaths: [adopted.path] },
              );
            }
            throw resumePreparationBlocked(threadId, 'private adoption target changed during publication');
          }
          const assertMissingPrivateHandoffUnchanged = () => {
            assertExistingStatePrecursorsUnchanged?.();
            if (
              readPrivateRolloutPathState(targetHome, expectedMissingPrivateRollout) !== 'missing'
            ) {
              throw resumePreparationBlocked(
                threadId,
                'the missing private rollout materialized before state handoff',
              );
            }
          };
          if (handoffThreadToCopiedRollout(
            targetDbPath,
            threadId,
            targetHome,
            expectedMissingPrivateRollout,
            adopted,
            assertMissingPrivateHandoffUnchanged,
          )) {
            return acceptStateBackedWinnerAfterRecovery(
              targetDbPath,
              threadId,
              targetHome,
              adopted.path,
              { beforeReturn: assertCanonicalNamespaceUnchanged },
            );
          }
          const winner = readPrivateNonEmptyRollout(targetDbPath, threadId, targetHome);
          if (winner) {
            return acceptStateBackedWinnerAfterRecovery(
              targetDbPath,
              threadId,
              targetHome,
              winner,
              { beforeReturn: assertCanonicalNamespaceUnchanged },
            );
          }
          throw resumePreparationBlocked(threadId, 'private orphan pointer changed during adoption');
        } catch (error) {
          failClosedResumePreparation(threadId, 'external orphan adoption', error);
        }
      }

      try {
        return await recoverMissingPrivateRollout(
          threadId,
          targetDbPath,
          targetHome,
          targetRollout,
          assertExistingStatePrecursorsUnchanged,
          assertCanonicalNamespaceUnchanged,
        );
      } catch (error) {
        failClosedResumePreparation(threadId, 'missing private rollout recovery', error);
      }
    }

    const interruptedNativeCanonical = restoreInterruptedNativeCanonicalWithoutState(
      targetHome,
      threadId,
    );
    if (interruptedNativeCanonical) return interruptedNativeCanonical;
    const assertInterruptedPreservedEmptiesUnchanged =
      observePendingInterruptedEmptyPreservations(targetHome, threadId);
    const currentHomeCanonicalSet = observeCurrentHomeCanonicalRollouts(targetHome, threadId);
    const recentCurrentHomeCanonicalEmpty = currentHomeCanonicalSet.empties.find(
      (candidate) => !isStableEmptyRollout(candidate.snapshot),
    );
    if (recentCurrentHomeCanonicalEmpty) {
      throw resumePreparationBlocked(threadId, 'private rollout may still be materializing');
    }
    if (currentHomeCanonicalSet.nonEmpty.length > 1) {
      throw resumePreparationBlocked(threadId, 'multiple private canonical rollouts conflict');
    }
    if (currentHomeCanonicalSet.nonEmpty.length === 1) {
      const existingWinner = currentHomeCanonicalSet.nonEmpty[0];
      preserveStableCanonicalEmptiesBesideWinner(
        threadId,
        targetHome,
        currentHomeCanonicalSet.empties,
      );
      const converged = observeCurrentHomeCanonicalRollouts(targetHome, threadId);
      if (
        converged.empties.length > 0
        || converged.nonEmpty.length !== 1
        || !samePath(converged.nonEmpty[0], existingWinner)
      ) {
        throw resumePreparationBlocked(threadId, 'the private canonical winner changed during handoff');
      }
      return existingWinner;
    }
    const [currentHomeCanonicalEmptyObservation, ...additionalCanonicalEmpties] =
      currentHomeCanonicalSet.empties;
    const assertAdditionalCanonicalEmptiesUnchanged = preserveAdditionalCanonicalEmptiesBeforeHandoff(
      threadId,
      targetHome,
      additionalCanonicalEmpties,
    );
    const assertLocalCanonicalPrecursorsUnchanged = combineHandoffGuards(
      assertInterruptedPreservedEmptiesUnchanged,
      assertAdditionalCanonicalEmptiesUnchanged,
    );
    const currentHomeCanonicalEmpty = currentHomeCanonicalEmptyObservation?.path ?? null;
    const currentHomeCanonicalEmptySnapshot = currentHomeCanonicalEmptyObservation?.snapshot ?? null;
    const currentHomeThread = await findRolloutAsync(targetHome, threadId);
    if (
      currentHomeThread?.rolloutPath
      && isNonEmptyRolloutFile(currentHomeThread.rolloutPath, threadId)
      && !currentHomeCanonicalEmpty
      && isCanonicalCodexRolloutPath(currentHomeThread.rolloutPath, threadId)
    ) {
      const converged = observeCurrentHomeCanonicalRollouts(targetHome, threadId);
      if (
        converged.empties.length === 0
        && converged.nonEmpty.length === 1
        && samePath(converged.nonEmpty[0], currentHomeThread.rolloutPath)
      ) return currentHomeThread.rolloutPath;
      throw resumePreparationBlocked(
        threadId,
        'the private canonical rollout namespace changed during native discovery',
      );
    }

    if (options?.skipExternalDiscovery) {
      if (
        currentHomeThread?.rolloutPath
        && isNonEmptyRolloutFile(currentHomeThread.rolloutPath, threadId)
        && !currentHomeCanonicalEmpty
      ) {
        return currentHomeThread.rolloutPath;
      }
      return;
    }

    const found = await findExternalThreadAsync(threadId, sourceHome);
    let stateBackedLocalHandoffGuard = assertLocalCanonicalPrecursorsUnchanged;
    let stateBackedCanonicalNamespaceGuard: (() => void) | undefined;
    if (
      found?.sourceDbPath
      && currentHomeCanonicalEmpty
      && currentHomeCanonicalEmptySnapshot
    ) {
      const preservation = preserveStableEmptyCanonical(
        threadId,
        targetHome,
        currentHomeCanonicalEmpty,
        currentHomeCanonicalEmptySnapshot,
      );
      if (preservation.kind === 'native-winner') {
        return acceptSoleCanonicalNativeWinner(
          threadId,
          targetHome,
          currentHomeCanonicalEmpty,
          stateBackedLocalHandoffGuard,
        );
      }
      const preservedState = readPrivateRolloutPathState(targetHome, preservation.path);
      if (preservedState === 'non-empty-file') {
        return restoreSoleCanonicalNativeWinner(
          threadId,
          targetHome,
          preservation.path,
          currentHomeCanonicalEmpty,
          stateBackedLocalHandoffGuard,
        );
      }
      const preservedSnapshot = readRegularEmptyRolloutSnapshot(preservation.path);
      if (!preservedSnapshot) {
        if (readPrivateRolloutPathState(targetHome, preservation.path) === 'non-empty-file') {
          return restoreSoleCanonicalNativeWinner(
            threadId,
            targetHome,
            preservation.path,
            currentHomeCanonicalEmpty,
            stateBackedLocalHandoffGuard,
          );
        }
        throw resumePreparationBlocked(
          threadId,
          'the primary private rollout changed before state-backed adoption',
        );
      }
      const assertPrimaryCanonicalUnchanged = () => {
        if (!regularEmptyRolloutStillMatches(preservation.path, preservedSnapshot)) {
          throw resumePreparationBlocked(
            threadId,
            'the primary private rollout changed before state handoff',
          );
        }
      };
      stateBackedLocalHandoffGuard = combineHandoffGuards(
        stateBackedLocalHandoffGuard,
        assertPrimaryCanonicalUnchanged,
      );
    }
    if (found?.sourceDbPath) {
      stateBackedCanonicalNamespaceGuard = createCanonicalNamespaceGuard(
        threadId,
        targetHome,
        [],
      );
      stateBackedCanonicalNamespaceGuard();
      stateBackedLocalHandoffGuard = combineHandoffGuards(
        stateBackedLocalHandoffGuard,
        stateBackedCanonicalNamespaceGuard,
      );
    }
    if (found && isNonEmptyRolloutFile(found.rolloutPath, threadId)) {
      try {
        const preferred = targetRolloutPathForExternalThread(found, targetHome);
        const stateHandoffGuard = found.sourceDbPath
          ? stateBackedLocalHandoffGuard
          : assertLocalCanonicalPrecursorsUnchanged;
        if (
          !found.sourceDbPath
          && currentHomeCanonicalEmpty
          && currentHomeCanonicalEmptySnapshot
        ) {
          return await adoptExternalRolloutOverStableCanonicalWithoutState(
            threadId,
            targetHome,
            found.rolloutPath,
            currentHomeCanonicalEmpty,
            currentHomeCanonicalEmptySnapshot,
            assertLocalCanonicalPrecursorsUnchanged,
          );
        }
        if (
          !found.sourceDbPath
          && isCanonicalCodexRolloutPath(preferred, threadId)
        ) {
          return await adoptExternalRolloutAfterPendingLocalHandoff(
            threadId,
            targetHome,
            found.rolloutPath,
            preferred,
            assertLocalCanonicalPrecursorsUnchanged ?? (() => undefined),
          );
        }
        const adopted = await copyExternalRolloutAtomically(
          found.rolloutPath,
          preferred,
          threadId,
          {
            targetHome,
            allowSibling: !!found.sourceDbPath,
            skipPreferred: !!found.sourceDbPath && !!stateHandoffGuard,
          },
        );
        if (!adopted) {
          throw resumePreparationBlocked(threadId, 'external rollout changed during private adoption');
        }

        const copiedState = copyThreadStateToTarget(found, targetDbPath, {
          rolloutPathOverride: adopted.path,
          validateBeforeCopy: () => {
            stateHandoffGuard?.();
            return privateRolloutPublicationStillMatches(targetHome, adopted);
          },
          validateAfterCopy: () => {
            stateHandoffGuard?.();
            return privateRolloutPublicationStillMatches(targetHome, adopted);
          },
        });
        targetRollout = readThreadRolloutPath(targetDbPath, threadId);
        if (targetRollout) {
          if (
            isPathInside(targetHome, targetRollout)
            && readPrivateRolloutPathState(targetHome, targetRollout) === 'non-empty-file'
          ) {
            return acceptStateBackedWinnerAfterRecovery(
              targetDbPath,
              threadId,
              targetHome,
              targetRollout,
              { beforeReturn: stateBackedCanonicalNamespaceGuard },
            );
          }
          if (!isPathInside(targetHome, targetRollout) && handoffThreadToCopiedRollout(
            targetDbPath,
            threadId,
            targetHome,
            targetRollout,
            adopted,
            stateHandoffGuard,
          )) {
            return acceptStateBackedWinnerAfterRecovery(
              targetDbPath,
              threadId,
              targetHome,
              adopted.path,
              { beforeReturn: stateBackedCanonicalNamespaceGuard },
            );
          }
          throw resumePreparationBlocked(threadId, 'concurrent state prevented safe private adoption');
        }
        if (
          samePath(adopted.path, preferred)
          && isCanonicalCodexRolloutPath(adopted.path, threadId)
          && privateRolloutPublicationOwnsPath(targetHome, adopted)
        ) {
          assertSoleCanonicalPath(threadId, targetHome, adopted.path, true);
          return adopted.path;
        }
        log.warn('external rollout copied to sibling but source state was not available', {
          threadId,
          copiedState,
          adoptedRolloutPath: adopted.path,
        });
        throw resumePreparationBlocked(threadId, 'private rollout sibling is not discoverable without state');
      } catch (error) {
        failClosedResumePreparation(threadId, 'external rollout import', error);
      }
    }
    const externalEmpty = found ? readEmptyRolloutSnapshot(found.rolloutPath) : null;
    if (found && externalEmpty) {
      try {
        return await recoverStableExternalEmptyWithoutTargetState(
          threadId,
          targetDbPath,
          targetHome,
          found,
          externalEmpty,
          stateBackedLocalHandoffGuard,
          stateBackedCanonicalNamespaceGuard,
        );
      } catch (error) {
        failClosedResumePreparation(threadId, 'external empty rollout import', error);
      }
    }
    if (found?.sourceDbPath && rolloutPathIsMissing(found.rolloutPath)) {
      try {
        const sourceRow = readRawThreadRow(found.sourceDbPath, threadId);
        if (sourceRow) {
          const preferred = targetRolloutPathForExternalThread(found, targetHome);
          const published = await publishFreshSyntheticBeforeHandoff(
            preferred,
            targetHome,
            threadId,
            sourceRow,
            { skipPreferred: true },
          );
          if (!published) {
            throw resumePreparationBlocked(threadId, 'a private recovery file could not be published safely');
          }
          const assertMissingSourceAndLocalPrecursorsUnchanged = () => {
            stateBackedLocalHandoffGuard?.();
            if (!rolloutPathIsMissing(found.rolloutPath)) {
              throw resumePreparationBlocked(
                threadId,
                'the missing external rollout materialized before state handoff',
              );
            }
          };
          copyThreadStateToTarget(found, targetDbPath, {
            rolloutPathOverride: published.path,
            validateBeforeCopy: () => {
              assertMissingSourceAndLocalPrecursorsUnchanged();
              return syntheticPublicationStillMatches(targetHome, published);
            },
            validateAfterCopy: () => {
              assertMissingSourceAndLocalPrecursorsUnchanged();
              return syntheticPublicationOwnsPath(targetHome, published);
            },
          });
          const winner = readPrivateNonEmptyRollout(targetDbPath, threadId, targetHome);
          if (isAcceptableSyntheticWinner(targetHome, winner, published)) {
            return acceptStateBackedWinnerAfterRecovery(
              targetDbPath,
              threadId,
              targetHome,
              winner!,
              { beforeReturn: stateBackedCanonicalNamespaceGuard },
            );
          }
          throw resumePreparationBlocked(threadId, 'external state could not be copied after recovery');
        }
      } catch (error) {
        failClosedResumePreparation(threadId, 'missing external thread import', error);
      }
    }

    const unindexedExternalEmpties = observeUnindexedExternalEmptyRolloutsById(threadId);
    const recentUnindexedExternalEmpty = unindexedExternalEmpties.find(
      (candidate) => !isStableEmptyRollout(candidate.snapshot),
    );
    if (recentUnindexedExternalEmpty) {
      throw resumePreparationBlocked(threadId, 'external rollout may still be materializing');
    }
    const assertUnindexedExternalEmptiesUnchanged = unindexedExternalEmpties.length > 0
      ? () => assertExternalEmptyObservationsUnchanged(threadId, unindexedExternalEmpties)
      : undefined;
    const assertPrivateRecoverySourcesUnchanged = combineHandoffGuards(
      assertLocalCanonicalPrecursorsUnchanged,
      assertUnindexedExternalEmptiesUnchanged,
    );
    if (unindexedExternalEmpties.length > 0) {
      log.info('ignoring stable unindexed external empty during private recovery', {
        threadId,
        externalRolloutPaths: unindexedExternalEmpties.map((candidate) => candidate.path),
      });
    }

    if (currentHomeCanonicalEmpty && currentHomeCanonicalEmptySnapshot) {
      try {
        const recovered = await recoverStableCanonicalEmptyWithoutTargetState(
          threadId,
          targetHome,
          currentHomeCanonicalEmpty,
          currentHomeCanonicalEmptySnapshot,
          assertPrivateRecoverySourcesUnchanged,
        );
        if (recovered) return recovered;
      } catch (error) {
        failClosedResumePreparation(threadId, 'state-less empty rollout recovery', error);
      }
    }

    if (
      currentHomeThread?.rolloutPath
      && isNonEmptyRolloutFile(currentHomeThread.rolloutPath, threadId)
      && !isCanonicalCodexRolloutPath(currentHomeThread.rolloutPath, threadId)
    ) {
      throw resumePreparationBlocked(threadId, 'private rollout is not discoverable without state');
    }

    const currentHomeEmpty = (await rolloutPaths(targetHome, threadId)).find(
      (candidate) => threadIdFromRolloutPath(candidate) === threadId
        && !!readEmptyRolloutSnapshot(candidate),
    );
    if (currentHomeEmpty) {
      throw resumePreparationBlocked(threadId, 'private rollout may still be materializing');
    }

    if (!targetRollout) {
      try {
        const synthesizedPath = await synthesizeRolloutForMissingThreadState(
          threadId,
          targetHome,
          assertPrivateRecoverySourcesUnchanged,
        );
        if (!synthesizedPath) {
          if (unindexedExternalEmpties.length > 0) {
            throw resumePreparationBlocked(
              threadId,
              'the stable external empty rollout has no readable private recovery history',
            );
          }
          log.debug('prepare resume: no localDb recovery source for missing thread state', { threadId });
        } else if (readEmptyRolloutSnapshot(synthesizedPath)) {
          throw resumePreparationBlocked(threadId, 'a same-thread rollout began materializing during recovery');
        } else {
          return synthesizedPath;
        }
      } catch (err) {
        if (err instanceof CodexResumePreparationBlockedError) throw err;
        log.warn('synthesize rollout for missing Codex thread state failed', {
          threadId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    const lateStatePath = readThreadRolloutPath(targetDbPath, threadId);
    if (!lateStatePath) return undefined;
    const preparedRollout = readPrivateNonEmptyRollout(targetDbPath, threadId, targetHome);
    if (!preparedRollout) {
      throw resumePreparationBlocked(
        threadId,
        'late Codex state appeared outside a readable private recovery boundary',
      );
    }
    return acceptStateBackedWinnerAfterRecovery(
      targetDbPath,
      threadId,
      targetHome,
      preparedRollout,
      {
        allowedCanonicalPaths: isCanonicalCodexRolloutPath(preparedRollout, threadId)
          ? [preparedRollout]
          : [],
      },
    );
  }

  function targetRolloutPathForExternalThread(thread: CodexThreadSummary, targetHome: string): string {
    const relative = path.relative(
      normalizeCodexWindowsPath(thread.sourceHome),
      normalizeCodexWindowsPath(thread.rolloutPath),
    );
    const firstSegment = relative.split(path.sep)[0];
    const isSafeCodexRelativePath = relative !== ''
      && relative !== '..'
      && !relative.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relative)
      && (firstSegment === 'sessions' || firstSegment === 'archived_sessions');
    if (isSafeCodexRelativePath) return path.join(targetHome, relative);

    const directory = thread.archived ? 'archived_sessions' : 'sessions';
    const filename = path.basename(thread.rolloutPath) || `rollout-migrated-${thread.threadId}.jsonl`;
    return path.join(targetHome, directory, filename);
  }

  function normalizeCodexWindowsPath(value: string): string {
    if (/^\\\\\?\\UNC\\/i.test(value)) return `\\\\${value.slice(8)}`;
    return /^\\\\\?\\[a-z]:\\/i.test(value) ? value.slice(4) : value;
  }

  function originalCodexRolloutName(file: string): string {
    return path.basename(file).replace(/^(?:rollout-cindy-(?:adopted|empty-recovery|synthetic)(?:-\d+)?-)+/, '');
  }

  function canonicalPaginatedRolloutName(threadId: string, rolloutPath: string): string | undefined {
    const filename = originalCodexRolloutName(rolloutPath);
    const match = filename.match(/^rollout-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}))?\.jsonl$/i);
    const timestamp = match?.[1]?.replace(/T(\d{2})-(\d{2})-(\d{2})$/, 'T$1:$2:$3');
    if (!match || match[2]!.toLowerCase() !== threadId.toLowerCase() || !timestamp
      || !Number.isFinite(Date.parse(`${timestamp}Z`))
      || new Date(`${timestamp}Z`).toISOString().slice(0, 19) !== timestamp) return;
    return filename;
  }

  function uncompressedCodexRolloutName(file: string): string {
    return originalCodexRolloutName(file).replace(/\.zst$/, '');
  }

  function nativeRolloutIdentity(file: string): { threadId: string; rolloutId: string } | undefined {
    const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
    const match = originalCodexRolloutName(file).match(new RegExp(`^rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-(${uuid})(?:_(${uuid}))?\\.jsonl(?:\\.zst)?$`, 'i'));
    return match ? { threadId: match[1]!.toLowerCase(), rolloutId: (match[2] ?? match[1])!.toLowerCase() } : undefined;
  }

  function isZstdRollout(file: string): boolean {
    return file.endsWith('.jsonl.zst');
  }

  function createRolloutReadStream(file: string): Readable {
    const input = createReadStream(file);
    if (!isZstdRollout(file)) return input;
    const decompressor = createZstdDecompress();
    input.on('error', error => decompressor.destroy(error));
    decompressor.on('close', () => input.destroy());
    input.pipe(decompressor);
    return decompressor;
  }

  class RolloutByteCursor {
    private readonly iterator: AsyncIterator<Buffer>;
    private buffered: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    private done = false;

    constructor(private readonly stream: Readable) {
      this.iterator = stream[Symbol.asyncIterator]();
    }

    async readUpTo(maxBytes: number): Promise<Buffer> {
      while (this.buffered.length < maxBytes && !this.done) {
        const next = await this.iterator.next();
        if (next.done) {
          this.done = true;
          break;
        }
        const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
        this.buffered = this.buffered.length > 0 ? Buffer.concat([this.buffered, chunk]) : chunk;
      }
      const length = Math.min(maxBytes, this.buffered.length);
      const result = this.buffered.subarray(0, length);
      this.buffered = this.buffered.subarray(length);
      return result;
    }

    close(): void {
      this.stream.destroy();
    }
  }

  async function rolloutHasAtLeastBytes(file: string, byteCount: number): Promise<boolean> {
    if (!isZstdRollout(file)) return (readNonEmptyRolloutSnapshot(file)?.size ?? 0) >= byteCount;
    const cursor = new RolloutByteCursor(createRolloutReadStream(file));
    let total = 0;
    try {
      while (total < byteCount) {
        const chunk = await cursor.readUpTo(Math.min(64 * 1024, byteCount - total));
        if (chunk.length === 0) return false;
        total += chunk.length;
      }
      return true;
    } catch {
      return false;
    } finally {
      cursor.close();
    }
  }

  async function filesHaveSamePlaintextPrefix(leftPath: string, rightPath: string, byteCount: number): Promise<boolean> {
    const left = new RolloutByteCursor(createRolloutReadStream(leftPath));
    const right = new RolloutByteCursor(createRolloutReadStream(rightPath));
    try {
      let remaining = byteCount;
      while (remaining > 0) {
        const length = Math.min(64 * 1024, remaining);
        const [leftChunk, rightChunk] = await Promise.all([left.readUpTo(length), right.readUpTo(length)]);
        if (leftChunk.length !== length || rightChunk.length !== length || !leftChunk.equals(rightChunk)) return false;
        remaining -= length;
      }
      return true;
    } catch {
      return false;
    } finally {
      left.close();
      right.close();
    }
  }

  interface CodexHistoryBase {
    thread_id: string;
    end_ordinal_exclusive: number;
    end_byte_offset: number;
  }

  async function readPaginatedBase(threadId: string, file: string): Promise<CodexHistoryBase | undefined> {
    const line = await readFirstLineAsync(file);
    if (!line) return;
    let record: unknown;
    try { record = JSON.parse(line); } catch { return; }
    if (!isRecord(record) || record.type !== 'session_meta' || !isRecord(record.payload)
      || record.payload.history_mode !== 'paginated' || record.payload.history_base == null) return;
    const base = record.payload.history_base;
    if (!isRecord(base) || typeof base.thread_id !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(base.thread_id)
      || !Number.isSafeInteger(base.end_ordinal_exclusive) || (base.end_ordinal_exclusive as number) <= 0
      || !Number.isSafeInteger(base.end_byte_offset) || (base.end_byte_offset as number) <= 0) {
      throw resumePreparationBlocked(threadId, 'invalid paginated history ancestor reference');
    }
    return base as unknown as CodexHistoryBase;
  }

  class IndexedAncestorPublicationRequired extends Error {}

  async function prepareCodexRolloutForResume(
    threadId: string, rolloutPath: string, sqliteHome: string, verifyExternalSource = false, sourceHome?: string,
    ancestorIndex?: CodexHistoryAncestorIndex,
  ): Promise<string> {
    const prepare = async (allowIndexedPublication: boolean) => {
      const dbPath = findLatestStateDb(sqliteHome);
      const expected = dbPath ? readThreadRolloutPath(dbPath, threadId) : null;
      const indexed = await ensureCodexHistoryAncestors(
        threadId, rolloutPath, verifyExternalSource, sourceHome, ancestorIndex, allowIndexedPublication,
      );
      if (dbPath && readThreadRolloutPath(dbPath, threadId) !== expected) {
        throw resumePreparationBlocked(threadId, 'the selected Codex state changed during ancestor import');
      }
      indexed?.verify(rolloutPath);
      const repaired = repairCodexRolloutPath(threadId, rolloutPath, sqliteHome);
      if (indexed) await indexed.complete(repaired);
      return repaired;
    };
    try {
      return await prepare(false);
    } catch (error) {
      if (!(error instanceof IndexedAncestorPublicationRequired) || !ancestorIndex) throw error;
    }
    const targetHome = historyHomeForRollout(rolloutPath);
    try {
      ancestorIndex.checkHome(targetHome);
      return await withCrossProcessLock(path.join(targetHome, '.cindy-indexed-ancestor.lock'), {
        label: 'codex-indexed-ancestor',
        beforeAttempt: () => ancestorIndex.checkHome(targetHome),
      }, async lock => {
        if (!lock.held) throw resumePreparationBlocked(threadId, 'indexed paginated history import is busy');
        return prepare(true);
      });
    } catch (error) {
      failClosedResumePreparation(threadId, 'indexed paginated history publication', error);
    }
  }

  async function rememberCodexHistorySource(
    threadId: string,
    targetHome: string,
    rolloutPath: string,
    sourcePath: string,
  ): Promise<void> {
    const file = `${rolloutPath}.source.json`;
    const contents = JSON.stringify({ sourceHome: historyHomeForRollout(sourcePath), rootLine: await readFirstLineAsync(rolloutPath) });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, contents, { flag: 'wx', mode: 0o600 });
      try { fs.linkSync(temporary, file); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      if (!readPrivateNonEmptyRolloutSnapshot(targetHome, file) || fs.readFileSync(file, 'utf8') !== contents) {
        throw resumePreparationBlocked(threadId, 'conflicting paginated history source');
      }
    } finally { fs.rmSync(temporary, { force: true }); }
  }

  async function ensureCodexHistoryAncestors(
    threadId: string, rolloutPath: string, verifyExternalSource: boolean, selectedSourceHome?: string,
    ancestorIndex?: CodexHistoryAncestorIndex, allowIndexedPublication = false,
  ): Promise<{ verify(rootPath: string): void; complete(rootPath: string): Promise<void> } | undefined> {
    const targetHome = historyHomeForRollout(rolloutPath);
    const rootSnapshot = readPrivateNonEmptyRolloutSnapshot(targetHome, rolloutPath);
    if (!rootSnapshot) return;
    let base = await readPaginatedBase(threadId, rolloutPath);
    if (!base) return;
    const rootLine = await readFirstLineAsync(rolloutPath);
    const rootIdentity = nativeRolloutIdentity(rolloutPath);
    if (!rootIdentity || rootIdentity.threadId !== threadId.toLowerCase()) {
      throw resumePreparationBlocked(threadId, 'the selected paginated history has an invalid identity');
    }
    const filesByHome = new Map<string, string[]>();
    const files = async (home: string) => {
      let value = filesByHome.get(home);
      if (!value) { value = await rolloutPaths(home, undefined, samePath(home, targetHome)); filesByHome.set(home, value); }
      return value;
    };
    let sourceHome: string | undefined;
    let searchedSource = false;
    const source = async () => {
      if (!searchedSource) {
        searchedSource = true;
        const sourceFile = `${rolloutPath}.source.json`;
        let candidates: string[];
        if (fs.existsSync(sourceFile)) {
          if (!readPrivateNonEmptyRolloutSnapshot(targetHome, sourceFile)) {
            throw resumePreparationBlocked(threadId, 'unsafe paginated history source');
          }
          const saved: unknown = JSON.parse(fs.readFileSync(sourceFile, 'utf8'));
          if (!isRecord(saved) || typeof saved.sourceHome !== 'string' || !path.isAbsolute(saved.sourceHome)
            || saved.rootLine !== rootLine) {
            throw resumePreparationBlocked(threadId, 'invalid paginated history source');
          }
          candidates = [saved.sourceHome];
        } else {
          candidates = selectedSourceHome ? [selectedSourceHome] : discoverExternalCodexHomesSync();
        }
        const homes = (await Promise.all(candidates.filter(home => !samePath(home, targetHome)).map(async home => {
          for (const file of await files(home)) {
            if (uncompressedCodexRolloutName(file) !== uncompressedCodexRolloutName(rolloutPath)
              || !readPrivateNonEmptyRolloutSnapshot(home, file)) continue;
            if (await readFirstLineAsync(file) === rootLine) return home;
          }
          return undefined;
        }))).filter((home): home is string => home !== undefined);
        if (homes.length > 1) throw resumePreparationBlocked(threadId, 'ambiguous paginated history source');
        sourceHome = homes[0];
      }
      return sourceHome;
    };
    if (verifyExternalSource) await source();
    const duplicateSnapshots: Array<{ home: string; file: string; snapshot: NonEmptyRolloutSnapshot; identity: string | undefined }> = [];
    const readAncestorIdentity = (file: string): string | undefined => {
      try {
        const stat = fs.lstatSync(file, { bigint: true });
        if (stat.isFile() && stat.ino !== 0n) return `${stat.dev}:${stat.ino}`;
      } catch { return undefined; }
    };
    const find = async (home: string, id: string, byteCount: number, indexedPath?: string) => {
      const candidates = indexedPath ? await rolloutPaths(home, undefined, true, true) : await files(home);
      const matches = candidates.filter(file => nativeRolloutIdentity(file)?.rolloutId === id).sort();
      const plain = matches.filter(file => !isZstdRollout(file));
      const preferred = plain.length > 0 ? plain : matches;
      const file = indexedPath ? matches.find(candidate => samePath(candidate, indexedPath))
        : preferred.find(candidate => path.basename(candidate) === originalCodexRolloutName(candidate)) ?? preferred[0];
      if (!file) return;
      const snapshot = readPrivateNonEmptyRolloutSnapshot(home, file);
      if (!snapshot) {
        throw resumePreparationBlocked(threadId, 'paginated history ancestor is unsafe or shorter than its referenced range');
      }
      const identity = matches.length > 1 ? readAncestorIdentity(file) : undefined;
      for (const duplicate of matches) {
        if (duplicate === file) continue;
        const candidate = readPrivateNonEmptyRolloutSnapshot(home, duplicate);
        if (!candidate) throw resumePreparationBlocked(threadId, 'ambiguous paginated history ancestor');
        const candidateIdentity = readAncestorIdentity(duplicate);
        const sameFile = identity !== undefined && candidateIdentity === identity && isZstdRollout(file) === isZstdRollout(duplicate);
        if (!sameFile && (!await filesHaveSamePlaintextPrefix(file, duplicate, byteCount)
          || !nonEmptyRolloutStillMatches(file, snapshot) || !isPathInside(home, file)
          || !nonEmptyRolloutStillMatches(duplicate, candidate) || !isPathInside(home, duplicate))) {
          throw resumePreparationBlocked(threadId, 'ambiguous paginated history ancestor');
        }
        duplicateSnapshots.push({ home, file: duplicate, snapshot: candidate, identity: candidateIdentity });
      }
      return { file, snapshot };
    };
    const indexed = new Map<ThreadLocation, { home: string; db: string; snapshot: NonEmptyRolloutSnapshot; byteCount: number }>();
    const pendingMarkers = new Map<string, { path: string; dev: bigint; ino: bigint }>();
    const pendingPath = (id: string) => path.join(targetHome, `.cindy-indexed-ancestor-${id}.pending`);
    const readPendingMarker = (id: string) => {
      const marker = pendingPath(id);
      let stat;
      try { stat = fs.lstatSync(marker, { bigint: true }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      }
      if (!stat.isDirectory() || !isPathInside(targetHome, marker)) {
        throw resumePreparationBlocked(threadId, 'unsafe pending indexed paginated history ancestor');
      }
      return { path: marker, dev: stat.dev, ino: stat.ino };
    };
    const verifyPendingMarkers = () => {
      for (const [id, marker] of pendingMarkers) {
        const current = readPendingMarker(id);
        if (!current || current.dev !== marker.dev || current.ino !== marker.ino) {
          throw resumePreparationBlocked(threadId, 'pending indexed paginated history ancestor changed');
        }
      }
    };
    const statePathMatches = (location: ThreadLocation, home: string, pointer: string, expectedPath: string, expectedSnapshot?: NonEmptyRolloutSnapshot) => {
      const canonicalName = originalCodexRolloutName(location.path);
      if (canonicalName === path.basename(location.path)) return samePath(pointer, expectedPath);
      const canonical = path.join(path.dirname(location.path), canonicalName);
      const normalized = (value: string) => path.resolve(normalizeCodexWindowsPath(value));
      if (normalized(pointer) !== normalized(canonical)) {
        return expectedPath === location.path && samePath(pointer, location.path);
      }
      const snapshot = expectedSnapshot ?? readPrivateNonEmptyRolloutSnapshot(home, location.path);
      const identity = readAncestorIdentity(location.path);
      return !!snapshot && identity !== undefined && identity === readAncestorIdentity(canonical)
        && canonicalPaginatedRolloutName(location.threadId, location.path) === canonicalName
        && privateRolloutPublicationStillMatches(home, { path: canonical, created: false, snapshot });
    };
    const validateState = (location: ThreadLocation, expectedPath: string, expectedSnapshot?: NonEmptyRolloutSnapshot, expectedDb?: string) => {
      const home = historyHomeForRollout(location.path);
      const sqliteHome = location.sqliteHome ?? home;
      ancestorIndex!.checkHome(home);
      ancestorIndex!.checkHome(sqliteHome);
      const db = findLatestStateDb(sqliteHome);
      const pointer = db && isPathInside(sqliteHome, db) && readThreadRolloutPath(db, location.threadId);
      if (!db || (expectedDb !== undefined && !samePath(db, expectedDb)) ||
          !pointer || !statePathMatches(location, home, pointer, expectedPath, expectedSnapshot)) {
        throw resumePreparationBlocked(threadId, 'indexed paginated history state is unavailable or changed');
      }
      return { home, db };
    };
    let rootDb: string | undefined;
    const verifyIndexed = (rootPath = rolloutPath) => {
      if (!ancestorIndex || indexed.size === 0) return;
      try {
        ancestorIndex.verify(ancestorIndex.root);
        validateState(ancestorIndex.root, rootPath, rootSnapshot, rootDb);
        if (!privateRolloutPublicationStillMatches(targetHome, { path: rolloutPath, created: false, snapshot: rootSnapshot })) {
          throw resumePreparationBlocked(threadId, 'selected paginated history changed');
        }
        for (const [location, evidence] of indexed) {
          ancestorIndex.verify(location);
          validateState(location, location.path, evidence.snapshot, evidence.db);
          if (!readPrivateNonEmptyRolloutSnapshot(evidence.home, location.path) ||
              !nonEmptyRolloutStillMatches(location.path, evidence.snapshot)) {
            throw resumePreparationBlocked(threadId, 'indexed paginated history ancestor changed');
          }
        }
        ancestorIndex.checkHome(targetHome);
        verifyPendingMarkers();
      } catch (error) {
        failClosedResumePreparation(threadId, 'indexed paginated history validation', error);
      }
    };
    const verifyIndexedCopies = async (rootPath = rolloutPath) => {
      if (indexed.size === 0) return;
      verifyIndexed(rootPath);
      try {
        const candidates: Array<{ home: string; file: string; snapshot: NonEmptyRolloutSnapshot }> = [];
        for (const [location, evidence] of indexed) {
          for (const home of [targetHome, sourceHome, evidence.home].filter((home): home is string => !!home)) {
            for (const file of await rolloutPaths(home, undefined, samePath(home, targetHome) || samePath(home, evidence.home), true)) {
              if (nativeRolloutIdentity(file)?.rolloutId !== location.threadId || samePath(file, location.path)) continue;
              const snapshot = readPrivateNonEmptyRolloutSnapshot(home, file);
              if (!snapshot || !await filesHaveSamePlaintextPrefix(file, location.path, evidence.byteCount)) {
                throw resumePreparationBlocked(threadId, 'ambiguous paginated history ancestor');
              }
              candidates.push({ home, file, snapshot });
            }
          }
        }
        if (candidates.some(({ home, file, snapshot }) =>
          !nonEmptyRolloutStillMatches(file, snapshot) || !isPathInside(home, file))) {
          throw resumePreparationBlocked(threadId, 'paginated history ancestor changed during lookup');
        }
        verifyIndexed(rootPath);
      } catch (error) {
        failClosedResumePreparation(threadId, 'indexed paginated history validation', error);
      }
    };
    const findIndexed = async (id: string, byteCount: number, pending: boolean) => {
      if (!ancestorIndex) return;
      try {
        const location = ancestorIndex.read(id);
        if (!location) return;
        if (!allowIndexedPublication) throw new IndexedAncestorPublicationRequired();
        ancestorIndex.verify(ancestorIndex.root);
        rootDb ??= validateState(ancestorIndex.root, rolloutPath, rootSnapshot).db;
        for (const home of [targetHome, sourceHome].filter((home): home is string => !!home)) {
          const candidates = await rolloutPaths(home, undefined, samePath(home, targetHome), true);
          const known = pending ? await files(home) : [];
          if (candidates.some(file => nativeRolloutIdentity(file)?.rolloutId === id && !known.includes(file))) {
            throw resumePreparationBlocked(threadId, 'paginated history ancestor changed during lookup');
          }
        }
        const { home, db } = validateState(location, location.path);
        const identity = nativeRolloutIdentity(location.path);
        if (!readPrivateNonEmptyRolloutSnapshot(home, location.path) ||
            samePath(home, targetHome) || (sourceHome && samePath(home, sourceHome)) ||
            identity?.rolloutId !== id || identity.threadId !== id) {
          throw resumePreparationBlocked(threadId, 'invalid indexed paginated history ancestor');
        }
        const ancestor = await find(home, id, byteCount, location.path);
        if (!ancestor) throw resumePreparationBlocked(threadId, 'indexed paginated history ancestor is unavailable');
        indexed.set(location, { home, db, snapshot: ancestor.snapshot, byteCount });
        verifyIndexed();
        return { ...ancestor, home };
      } catch (error) {
        if (error instanceof IndexedAncestorPublicationRequired) throw error;
        failClosedResumePreparation(threadId, 'indexed paginated history validation', error);
      }
    };
    const seen = new Set([rootIdentity.rolloutId]);
    const plan: Array<{ sourcePath?: string; localAlias?: string; destination: string; snapshot: NonEmptyRolloutSnapshot; indexedId?: string }> = [];
    while (base) {
      const id = base.thread_id.toLowerCase();
      if (seen.has(id)) throw resumePreparationBlocked(threadId, 'cyclic paginated history ancestry');
      seen.add(id);
      const local = await find(targetHome, id, base.end_byte_offset);
      const pending = readPendingMarker(id);
      if (pending) {
        if (!ancestorIndex) throw resumePreparationBlocked(threadId, 'pending indexed paginated history ancestor requires verification');
        if (!allowIndexedPublication) throw new IndexedAncestorPublicationRequired();
        pendingMarkers.set(id, pending);
      }
      if (!local || pending) await source();
      const external = sourceHome ? await find(sourceHome, id, base.end_byte_offset) : undefined;
      const indexedAncestor = pending || (!local && !external)
        ? await findIndexed(id, base.end_byte_offset, !!pending) : undefined;
      if (pending && !indexedAncestor) throw resumePreparationBlocked(threadId, 'missing pending indexed paginated history ancestor');
      const ancestor = indexedAncestor ?? external ?? local;
      const home = indexedAncestor?.home ?? (external ? sourceHome! : targetHome);
      if (!ancestor) throw resumePreparationBlocked(threadId, 'missing paginated history ancestor');
      const { file: selected, snapshot } = ancestor;
      if (!(await rolloutHasAtLeastBytes(selected, base.end_byte_offset))) {
        throw resumePreparationBlocked(threadId, 'paginated history ancestor is unsafe or shorter than its referenced range');
      }
      const metaLine = await readFirstLineAsync(selected);
      let meta: unknown;
      try { meta = metaLine ? JSON.parse(metaLine) : undefined; }
      catch { throw resumePreparationBlocked(threadId, 'invalid paginated history ancestor metadata'); }
      if (!isRecord(meta) || meta.type !== 'session_meta' || !isRecord(meta.payload)
        || meta.payload.history_mode !== 'paginated' || typeof meta.payload.id !== 'string'
        || meta.payload.id.toLowerCase() !== nativeRolloutIdentity(selected)?.threadId) {
        throw resumePreparationBlocked(threadId, 'invalid paginated history ancestor metadata');
      }
      if (pending && indexedAncestor) {
        if (local && (!await rolloutHasAtLeastBytes(local.file, base.end_byte_offset) ||
            !filesHaveSameContents(local.file, indexedAncestor.file, local.snapshot.size) ||
            !nonEmptyRolloutStillMatches(local.file, local.snapshot))) {
          throw resumePreparationBlocked(threadId, 'pending indexed paginated history conflicts with local history');
        }
        if (external && (!await filesHaveSamePlaintextPrefix(external.file, indexedAncestor.file, base.end_byte_offset) ||
            !nonEmptyRolloutStillMatches(external.file, external.snapshot))) {
          throw resumePreparationBlocked(threadId, 'pending indexed paginated history conflicts with source history');
        }
        verifyIndexed();
      }
      if (local && external) {
        if (!await filesHaveSamePlaintextPrefix(local.file, external.file, base.end_byte_offset)
          || !nonEmptyRolloutStillMatches(local.file, local.snapshot) || !nonEmptyRolloutStillMatches(external.file, external.snapshot)) {
          throw resumePreparationBlocked(threadId, 'paginated history ancestor conflicts with local history');
        }
      }
      if (local) {
        plan.push({ localAlias: local.file, destination: path.join(path.dirname(local.file), originalCodexRolloutName(local.file)), snapshot: local.snapshot });
      } else {
        const relative = path.relative(normalizeCodexWindowsPath(home), normalizeCodexWindowsPath(selected));
        const destination = path.join(targetHome, indexedAncestor
          ? path.join(path.dirname(relative), originalCodexRolloutName(selected)) : relative);
        if (!isPathInside(targetHome, destination)) throw resumePreparationBlocked(threadId, 'invalid paginated ancestor destination');
        plan.push({ sourcePath: selected, destination, snapshot, indexedId: indexedAncestor ? id : undefined });
      }
      base = await readPaginatedBase(threadId, selected);
    }
    verifyIndexed();
    const publications: PrivateRolloutPublication[] = [];
    const linkedAncestorIdentities = new Set<string>();
    for (const entry of plan.reverse()) {
      verifyIndexed();
      if (!entry.sourcePath) {
        if (entry.localAlias && !samePath(entry.localAlias, entry.destination)) {
          if (indexed.size) await verifyIndexedCopies();
          verifyIndexed();
          const original = { path: entry.localAlias, created: false, snapshot: entry.snapshot };
          if (!privateRolloutPublicationStillMatches(targetHome, original)
            || !isPathInside(targetHome, entry.destination)) {
            throw resumePreparationBlocked(threadId, 'paginated history ancestor changed before publication');
          }
          const identity = readAncestorIdentity(entry.localAlias);
          try {
            await fsp.link(entry.localAlias, entry.destination);
            if (identity) linkedAncestorIdentities.add(identity);
          } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
          if (!privateRolloutPublicationOwnsPath(targetHome, original, entry.destination)) {
            throw resumePreparationBlocked(threadId, 'paginated history ancestor conflicts with local history');
          }
          publications.push(original);
        }
        publications.push({ path: entry.destination, created: false, snapshot: entry.snapshot });
        continue;
      }
      if (!nonEmptyRolloutStillMatches(entry.sourcePath, entry.snapshot)) {
        throw resumePreparationBlocked(threadId, 'paginated history ancestor changed during import');
      }
      if (entry.indexedId && !pendingMarkers.has(entry.indexedId)) {
        fs.mkdirSync(pendingPath(entry.indexedId), { mode: 0o700 });
        const marker = readPendingMarker(entry.indexedId);
        if (!marker) throw resumePreparationBlocked(threadId, 'pending indexed paginated history ancestor is unavailable');
        pendingMarkers.set(entry.indexedId, marker);
      }
      const publication = await copyExternalRolloutAtomically(entry.sourcePath, entry.destination, threadId,
        { allowSibling: false, targetHome, sourceSnapshot: entry.snapshot,
          ...(indexed.size ? { beforePublish: verifyIndexed, beforeLink: verifyIndexedCopies } : {}) });
      if (!publication) throw resumePreparationBlocked(threadId, 'paginated history ancestor changed or conflicts during import');
      publications.push(publication);
    }
    if (!privateRolloutPublicationOwnsPath(targetHome, { path: rolloutPath, created: false, snapshot: rootSnapshot })
      || await readFirstLineAsync(rolloutPath) !== rootLine
      || duplicateSnapshots.some(({ home, file, snapshot, identity }) => {
        if (identity && readAncestorIdentity(file) !== identity) return true;
        if (identity && linkedAncestorIdentities.has(identity)) {
          return !privateRolloutPublicationStillMatches(home, { path: file, created: false, snapshot });
        }
        return !nonEmptyRolloutStillMatches(file, snapshot) || !isPathInside(home, file);
      })
      || publications.some(publication => !privateRolloutPublicationStillMatches(targetHome, publication))) {
      throw resumePreparationBlocked(threadId, 'paginated history changed before resume');
    }
    verifyIndexed();
    return indexed.size ? {
      verify: verifyIndexed,
      complete: async rootPath => {
        await verifyIndexedCopies(rootPath);
        verifyIndexed(rootPath);
        if (publications.some(publication => !privateRolloutPublicationStillMatches(targetHome, publication))) {
          throw resumePreparationBlocked(threadId, 'paginated history changed before resume');
        }
        for (const marker of pendingMarkers.values()) fs.rmdirSync(marker.path);
      },
    } : undefined;
  }

  function repairCodexRolloutPath(threadId: string, rolloutPath: string, sqliteHome: string): string {
    const originalName = path.basename(rolloutPath);
    if (!originalName.startsWith('rollout-cindy-')) return rolloutPath;
    const historyHome = historyHomeForRollout(rolloutPath);
    const snapshot = readPrivateNonEmptyRolloutSnapshot(historyHome, rolloutPath);
    if (!snapshot) {
      if (readPrivateRolloutPathState(historyHome, rolloutPath) === 'unsafe') {
        throw resumePreparationBlocked(threadId, 'the selected rollout is not a private regular file');
      }
      return rolloutPath;
    }
    const line = readFirstLineSync(rolloutPath);
    if (!line) return rolloutPath;
    let meta: unknown;
    try { meta = JSON.parse(line); } catch { return rolloutPath; }
    if (!isRecord(meta) || meta.type !== 'session_meta' || !isRecord(meta.payload)
      || meta.payload.history_mode !== 'paginated') return rolloutPath;
    if (meta.payload.id !== threadId) {
      throw resumePreparationBlocked(threadId, 'the selected paginated rollout belongs to another thread');
    }

    const filename = canonicalPaginatedRolloutName(threadId, rolloutPath);
    if (!filename) {
      throw resumePreparationBlocked(threadId, 'the original paginated rollout filename cannot be recovered');
    }

    const canonical = path.join(path.dirname(rolloutPath), filename);
    if (!isPathInside(historyHome, canonical)) {
      throw resumePreparationBlocked(threadId, 'the selected paginated rollout is not a private regular file');
    }
    const dbPath = findLatestStateDb(sqliteHome);
    if (!dbPath) throw resumePreparationBlocked(threadId, 'the selected Codex state database is unavailable');
    const current = readThreadRolloutPath(dbPath, threadId);
    const normalized = (value: string) => path.resolve(normalizeCodexWindowsPath(value));
    if (!current || (normalized(current) !== normalized(rolloutPath) && normalized(current) !== normalized(canonical))) {
      throw resumePreparationBlocked(threadId, 'the selected Codex state changed before filename repair');
    }

    try { fs.linkSync(rolloutPath, canonical); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw resumePreparationBlocked(threadId, 'the canonical rollout could not be published');
      }
    }
    const publication: PrivateRolloutPublication = { path: canonical, created: false, snapshot };
    const validateIdentity = () => {
      if (!privateRolloutPublicationOwnsPath(historyHome, publication)
        || !privateRolloutPublicationOwnsPath(historyHome, publication, rolloutPath)) {
        throw resumePreparationBlocked(threadId, 'the canonical rollout conflicts with the selected history');
      }
    };
    validateIdentity();
    if (!handoffThreadToNativeRollout(dbPath, threadId, historyHome, current, publication, validateIdentity)) {
      throw resumePreparationBlocked(threadId, 'the selected Codex state changed during filename repair');
    }
    validateIdentity();
    return canonical;
  }

  function resolvePathForBoundary(candidate: string): string {
    let current = path.resolve(candidate);
    const missingSegments: string[] = [];
    for (;;) {
      const resolved = safeRealpathSync(current);
      if (resolved) return path.join(resolved, ...missingSegments);
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(candidate);
      missingSegments.unshift(path.basename(current));
      current = parent;
    }
  }

  function isPathInside(parentDir: string, candidate: string): boolean {
    const parent = resolvePathForBoundary(parentDir);
    const child = resolvePathForBoundary(candidate);
    const relative = path.relative(parent, child);
    return relative === ''
      || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  }

  type PrivateRolloutPathState = 'missing' | 'empty-file' | 'non-empty-file' | 'unsafe';

  function readRegularRolloutPathState(candidate: string): PrivateRolloutPathState {
    let before: fs.BigIntStats;
    try {
      before = fs.lstatSync(candidate, { bigint: true });
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unsafe';
    }
    if (!before.isFile()) return 'unsafe';
    try {
      const after = fs.lstatSync(candidate, { bigint: true });
      if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino) {
        return 'unsafe';
      }
      return after.size > 0n ? 'non-empty-file' : 'empty-file';
    } catch {
      return 'unsafe';
    }
  }

  function rolloutPathIsMissing(candidate: string): boolean {
    try {
      fs.lstatSync(candidate);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
  }

  function readPrivateRolloutPathState(targetHome: string, candidate: string): PrivateRolloutPathState {
    try {
      const before = fs.lstatSync(candidate, { bigint: true });
      if (!before.isFile() || !isPathInside(targetHome, candidate)) return 'unsafe';
      const after = fs.lstatSync(candidate, { bigint: true });
      if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino) return 'unsafe';
      return after.size > 0n ? 'non-empty-file' : 'empty-file';
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unsafe';
    }
  }

  function sameRegularFileIdentity(leftPath: string, rightPath: string): boolean {
    try {
      const left = fs.lstatSync(leftPath, { bigint: true });
      const right = fs.lstatSync(rightPath, { bigint: true });
      return left.isFile()
        && right.isFile()
        && left.dev === right.dev
        && left.ino === right.ino;
    } catch {
      return false;
    }
  }

  function regularFileIdentityMatchesSnapshot(
    filePath: string,
    expected: EmptyRolloutSnapshot,
  ): boolean {
    try {
      const current = fs.lstatSync(filePath, { bigint: true });
      return current.isFile()
        && current.dev === expected.dev
        && current.ino === expected.ino;
    } catch {
      return false;
    }
  }

  function resumePreparationBlocked(
    threadId: string,
    reason: string,
  ): CodexResumePreparationBlockedError {
    return new CodexResumePreparationBlockedError(
      `Codex thread ${threadId} is not safe to resume yet: ${reason}. Retry after the current write finishes.`,
    );
  }

  function failClosedResumePreparation(
    threadId: string,
    operation: string,
    error: unknown,
  ): never {
    if (error instanceof CodexResumePreparationBlockedError) throw error;
    log.warn('Codex resume preparation failed after detecting unsafe state', {
      threadId,
      operation,
      error: error instanceof Error ? error.message : String(error),
    });
    throw resumePreparationBlocked(threadId, `${operation} failed`);
  }

  function privateRolloutPathForStateRow(
    targetHome: string,
    recordedPath: string,
    row: SqlRow | null,
  ): string {
    const directory = numberValue(row?.archived) > 0 ? 'archived_sessions' : 'sessions';
    const filename = path.basename(recordedPath) || 'rollout-cindy-recovered.jsonl';
    return path.join(targetHome, directory, filename);
  }

  function readPrivateNonEmptyRollout(
    targetDbPath: string,
    threadId: string,
    targetHome: string,
  ): string | null {
    const current = readThreadRolloutPath(targetDbPath, threadId);
    return current
      && readPrivateRolloutPathState(targetHome, current) === 'non-empty-file'
      ? current
      : null;
  }

  function acceptStateBackedWinnerAfterRecovery(
    targetDbPath: string,
    threadId: string,
    targetHome: string,
    winner: string,
    opts: {
      beforeReturn?: () => void;
      allowedCanonicalPaths?: readonly string[];
    } = {},
  ): string {
    const validate = () => {
      opts.beforeReturn?.();
      if (opts.allowedCanonicalPaths) {
        assertNoUnexpectedCanonicalRollouts(
          threadId,
          targetHome,
          opts.allowedCanonicalPaths,
        );
      } else if (!opts.beforeReturn) {
        assertNoUnexpectedCanonicalRollouts(
          threadId,
          targetHome,
          isCanonicalCodexRolloutPath(winner, threadId) ? [winner] : [],
        );
      }
      const stateWinner = readThreadRolloutPath(targetDbPath, threadId);
      if (
        !stateWinner
        || !samePath(stateWinner, winner)
        || readPrivateRolloutPathState(targetHome, winner) !== 'non-empty-file'
      ) {
        throw resumePreparationBlocked(
          threadId,
          'the private state winner changed before recovery could return',
        );
      }
    };
    validate();
    validate();
    return winner;
  }

  function legacyBrandedCodexHomes(targetHome: string): string[] {
    const userDataParent = path.dirname(path.dirname(targetHome));
    return allUserDataDirNames(CURRENT_CINDY_REGION)
      .slice(1)
      .map((dirName) => path.join(userDataParent, dirName, 'codex-home'));
  }

  interface PrivateRolloutPublication {
    path: string;
    created: boolean;
    snapshot: NonEmptyRolloutSnapshot;
  }

  function readPrivateNonEmptyRolloutSnapshot(
    targetHome: string,
    candidate: string,
  ): NonEmptyRolloutSnapshot | null {
    if (!isPathInside(targetHome, candidate)) return null;
    const snapshot = readNonEmptyRolloutSnapshot(candidate);
    return snapshot
      && nonEmptyRolloutStillMatches(candidate, snapshot)
      && isPathInside(targetHome, candidate)
      ? snapshot
      : null;
  }

  function privateRolloutPublicationOwnsPath(
    targetHome: string,
    publication: PrivateRolloutPublication,
    candidatePath = publication.path,
  ): boolean {
    const current = readPrivateNonEmptyRolloutSnapshot(targetHome, candidatePath);
    return !!current
      && current.dev === publication.snapshot.dev
      && current.ino === publication.snapshot.ino;
  }

  function privateRolloutPublicationStillMatches(
    targetHome: string,
    publication: PrivateRolloutPublication,
  ): boolean {
    const current = readPrivateNonEmptyRolloutSnapshot(targetHome, publication.path);
    return !!current
      && current.dev === publication.snapshot.dev
      && current.ino === publication.snapshot.ino
      && current.size === publication.snapshot.size
      && current.mtimeMs === publication.snapshot.mtimeMs;
  }

  async function copyExternalRolloutAtomically(
    sourcePath: string,
    preferredPath: string,
    threadId: string,
    opts: { allowSibling: boolean; skipPreferred?: boolean; targetHome: string; sourceSnapshot?: NonEmptyRolloutSnapshot;
      beforePublish?: () => void; beforeLink?: () => Promise<void> },
  ): Promise<PrivateRolloutPublication | null> {
    if (samePath(sourcePath, preferredPath)) return null;
    const { targetHome } = opts;
    if (!isPathInside(targetHome, preferredPath)) return null;
    const sourceSnapshot = opts.sourceSnapshot ?? readNonEmptyRolloutSnapshot(sourcePath);
    if (!sourceSnapshot) return null;

    opts.beforePublish?.();
    await fsp.mkdir(path.dirname(preferredPath), { recursive: true });
    const tempPath = path.join(
      path.dirname(preferredPath),
      `.${path.basename(preferredPath)}.${randomUUID()}.migration-tmp`,
    );
    try {
      opts.beforePublish?.();
      if (opts.beforePublish && !isPathInside(targetHome, tempPath)) return null;
      await fsp.copyFile(sourcePath, tempPath, fs.constants.COPYFILE_EXCL);
      const tempSnapshot = readNonEmptyRolloutSnapshot(tempPath);
      if (
        !tempSnapshot
        || tempSnapshot.size !== sourceSnapshot.size
        || !nonEmptyRolloutStillMatches(sourcePath, sourceSnapshot)
      ) return null;

      const attempts = opts.allowSibling ? MAX_RECOVERY_PATH_ATTEMPTS : 1;
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        if (opts.beforeLink) await opts.beforeLink();
        opts.beforePublish?.();
        if (opts.beforePublish && !isPathInside(targetHome, preferredPath)) return null;
        if (!nonEmptyRolloutStillMatches(sourcePath, sourceSnapshot)) return null;
        let candidate = preferredPath;
        if (opts.skipPreferred) {
          candidate = recoveredSiblingRolloutPath(preferredPath, threadId, attempt, 'adopted');
        } else if (attempt > 0) {
          candidate = recoveredSiblingRolloutPath(preferredPath, threadId, attempt - 1, 'adopted');
        }
        if (fs.existsSync(candidate)) {
          const candidateSnapshot = readPrivateNonEmptyRolloutSnapshot(targetHome, candidate);
          if (
            candidateSnapshot
            && filesHaveSameContents(candidate, tempPath)
            && nonEmptyRolloutStillMatches(candidate, candidateSnapshot)
            && nonEmptyRolloutStillMatches(sourcePath, sourceSnapshot)
          ) return { path: candidate, created: false, snapshot: candidateSnapshot };
          if (!nonEmptyRolloutStillMatches(sourcePath, sourceSnapshot)) return null;
          continue;
        }

        if (!nonEmptyRolloutStillMatches(sourcePath, sourceSnapshot)) return null;
        try {
          await fsp.link(tempPath, candidate);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
          const candidateSnapshot = readPrivateNonEmptyRolloutSnapshot(targetHome, candidate);
          if (
            candidateSnapshot
            && filesHaveSameContents(candidate, tempPath)
            && nonEmptyRolloutStillMatches(candidate, candidateSnapshot)
            && nonEmptyRolloutStillMatches(sourcePath, sourceSnapshot)
          ) return { path: candidate, created: false, snapshot: candidateSnapshot };
          if (!nonEmptyRolloutStillMatches(sourcePath, sourceSnapshot)) return null;
          continue;
        }
        const candidateSnapshot = readPrivateNonEmptyRolloutSnapshot(targetHome, candidate);
        if (
          !candidateSnapshot
          || !sameRegularFileIdentity(tempPath, candidate)
          || !nonEmptyRolloutStillMatches(sourcePath, sourceSnapshot)
        ) return null;
        return { path: candidate, created: true, snapshot: candidateSnapshot };
      }
      return null;
    } finally {
      await fsp.rm(tempPath, { force: true }).catch(() => undefined);
    }
  }

  async function dumpCodexThreadStateRows(
    threadId: string,
    storage?: { sqliteHome: string; rolloutPath?: string },
  ): Promise<CodexThreadStateDump> {
    const empty: CodexThreadStateDump = {
      threads: [],
      threadDynamicTools: [],
      threadSpawnEdges: [],
      rolloutPath: null,
    };
    if (!isLikelyThreadId(threadId)) return empty;

    if (storage) {
      try {
        fs.accessSync(storage.sqliteHome, fs.constants.R_OK | fs.constants.X_OK);
      } catch {
        return empty;
      }
      const dbPath = findLatestStateDb(storage.sqliteHome);
      const rows = dbPath ? readThreadStateRows(dbPath, threadId) : empty;
      if (!rows) return empty;
      return {
        ...rows,
        rolloutPath: storage.rolloutPath && fs.existsSync(storage.rolloutPath) ? storage.rolloutPath : null,
      };
    }

    const dbCandidates: string[] = [];
    const desktopDb = findLatestStateDb(getDesktopCodexHome());
    if (desktopDb) dbCandidates.push(desktopDb);
    const external = await findExternalThreadAsync(threadId);
    if (external?.sourceDbPath) dbCandidates.push(external.sourceDbPath);

    let dump = empty;
    for (const dbPath of dbCandidates) {
      const rows = readThreadStateRows(dbPath, threadId);
      if (rows && rows.threads.length > 0) {
        dump = { ...rows, rolloutPath: null };
        break;
      }
    }

    const recorded = resolveRolloutPath(threadId);
    if (recorded && fs.existsSync(recorded)) {
      dump = { ...dump, rolloutPath: recorded };
    } else if (external?.rolloutPath && fs.existsSync(external.rolloutPath)) {
      dump = { ...dump, rolloutPath: external.rolloutPath };
    }
    return dump;
  }

  function reserveCodexForkCleanup(
    threadId: string,
    sourceThreadId: string,
  ): (() => Promise<void>) | null {
    if (!isLikelyThreadId(threadId) || threadId === sourceThreadId) return null;
    const home = getDesktopCodexHome();
    const stateDbPath = findLatestStateDb(home);
    if (!stateDbPath || !isPathInside(home, stateDbPath)) return null;
    const row = readRawThreadRow(stateDbPath, threadId);
    const rolloutPath = stringValue(row?.rollout_path);
    if (
      !rolloutPath ||
      !isPathInside(home, rolloutPath) ||
      threadIdFromRolloutPath(rolloutPath) !== threadId
    ) return null;
    try {
      const stateDb = fs.lstatSync(stateDbPath, { bigint: true });
      const rollout = fs.lstatSync(rolloutPath, { bigint: true });
      if (!stateDb.isFile() || !rollout.isFile()) return null;
      return async () => {
        let db: Database.Database | null = null;
        try {
          const currentDb = fs.lstatSync(stateDbPath, { bigint: true });
          const currentRollout = fs.lstatSync(rolloutPath, { bigint: true });
          if (
            !currentDb.isFile() || currentDb.dev !== stateDb.dev || currentDb.ino !== stateDb.ino ||
            !currentRollout.isFile() || currentRollout.dev !== rollout.dev || currentRollout.ino !== rollout.ino
          ) return;
          db = createBetterSqliteDatabase(stateDbPath);
          db.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
          const targetDb = db;
          let stateRemoved = false;
          targetDb.transaction(() => {
            const current = targetDb.prepare('SELECT rollout_path FROM threads WHERE id = ? LIMIT 1')
              .get(threadId) as { rollout_path?: string } | undefined;
            if (current?.rollout_path !== rolloutPath) return;
            if (tableExists(targetDb, 'thread_dynamic_tools')) {
              targetDb.prepare('DELETE FROM thread_dynamic_tools WHERE thread_id = ?').run(threadId);
            }
            if (tableExists(targetDb, 'thread_spawn_edges')) {
              targetDb.prepare('DELETE FROM thread_spawn_edges WHERE parent_thread_id = ?').run(threadId);
            }
            stateRemoved = targetDb.prepare('DELETE FROM threads WHERE id = ? AND rollout_path = ?')
              .run(threadId, rolloutPath).changes > 0;
          })();
          if (stateRemoved) await fsp.rm(rolloutPath, { force: true });
        } catch (error) {
          log.warn('forked Codex thread cleanup failed', {
            threadId,
            error: error instanceof Error ? error.message : String(error),
          });
          throw error;
        } finally {
          closeDbQuietly(db);
        }
      };
    } catch {
      return null;
    }
  }

  function readThreadStateRows(
    dbPath: string,
    threadId: string,
  ): Pick<CodexThreadStateDump, 'threads' | 'threadDynamicTools' | 'threadSpawnEdges'> | null {
    let db: Database.Database | null = null;
    try {
      db = openReadonlyDb(dbPath);
      const readTable = (table: string, whereColumn: string): Array<Record<string, unknown>> => {
        if (!db || !tableExists(db, table)) return [];
        const rows = db
          .prepare(`SELECT * FROM ${quoteIdent(table)} WHERE ${quoteIdent(whereColumn)} = ?`)
          .all(threadId) as SqlRow[];
        return rows.map(serializeSqlRow);
      };
      return {
        threads: readTable('threads', 'id'),
        threadDynamicTools: readTable('thread_dynamic_tools', 'thread_id'),
        threadSpawnEdges: readTable('thread_spawn_edges', 'parent_thread_id'),
      };
    } catch (err) {
      log.warn('readThreadStateRows failed, exporting without codex state', {
        dbPath,
        threadId,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    } finally {
      closeDbQuietly(db);
    }
  }

  function serializeSqlRow(row: SqlRow): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(row)) {
      if (value === undefined) continue;
      if (Buffer.isBuffer(value)) out[key] = { __xdtshareBlobB64: value.toString('base64') };
      else if (typeof value === 'bigint') out[key] = value.toString();
      else out[key] = value;
    }
    return out;
  }

  async function importSharedCodexThread(
    params: ImportSharedCodexThreadParams,
  ): Promise<ImportSharedCodexThreadResult> {
    params.assertCurrent?.();
    const home = getDesktopCodexHome();
    const bind = params.pathFor ?? ((file: string) => file);
    const foundDb = findLatestStateDb(home);
    const dbPath = foundDb && bind(foundDb);
    let rolloutPath: string | null = null;
    let rolloutWritten = false;
    if (params.rolloutBuffer || params.writeRollout) {
      const candidate = params.rolloutFilename && /^[\w.-]+\.jsonl$/.test(params.rolloutFilename)
        ? params.rolloutFilename
        : `rollout-imported-${params.threadId}.jsonl`;
      if (/^[\w.-]+\.jsonl$/.test(candidate) && !candidate.includes('..')) {
        rolloutPath = path.join(home, 'sessions', candidate);
        if (!params.migration && !params.writeRollout) {
          if (
            (dbPath && readRawThreadRow(dbPath, params.threadId) !== null)
            || (await rolloutPaths(home, params.threadId)).length > 0
          ) {
            throw Object.assign(new Error(`Codex thread already exists: ${params.threadId}`), {
              code: 'CODEX_THREAD_EXISTS',
            });
          }
        }
        await fsp.mkdir(bind(path.dirname(rolloutPath)), { recursive: true });
        try {
          params.assertCurrent?.();
          if (params.writeRollout) await params.writeRollout(bind(rolloutPath));
          else if (params.migration) atomicWriteFileSync(rolloutPath, params.rolloutBuffer!.toString('utf8'));
          else await fsp.writeFile(rolloutPath, params.rolloutBuffer!, { flag: 'wx' });
          rolloutWritten = true;
        } catch (err) {
          if (!params.migration && !params.writeRollout && (err as NodeJS.ErrnoException).code === 'EEXIST') {
            throw Object.assign(new Error(`Codex rollout already exists: ${params.threadId}`), {
              code: 'CODEX_THREAD_EXISTS',
            });
          }
          throw err;
        }
      } else {
        log.warn('import shared codex thread: unsafe rollout filename, skip rollout write', {
          threadId: params.threadId,
        });
      }
    }

    params.assertCurrent?.();
    let stateWritten = false;
    let previousState: ImportSharedCodexThreadResult['previousState'] = null;
    if (dbPath && params.stateRows.threads.length > 0) {
      const preExisting = readRawThreadRow(dbPath, params.threadId) !== null;
      let db: Database.Database | null = null;
      try {
        db = createBetterSqliteDatabase(dbPath);
        db.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
        const targetDb = db;
        if (preExisting) {
          if (tableExists(targetDb, 'threads')) {
            const columns = getTableColumns(targetDb, 'threads');
            const sets: string[] = [];
            const args: Record<string, SqlScalar> = { id: params.threadId };
            if (columns.includes('cwd')) {
              sets.push('cwd = @cwd');
              args.cwd = params.newCwd;
            }
            if (rolloutPath && columns.includes('rollout_path')) {
              sets.push('rollout_path = @rollout_path');
              args.rollout_path = rolloutPath;
            }
            if (sets.length > 0) {
              const previousRow = targetDb
                .prepare(
                  `SELECT ${sets.map((set) => quoteIdent(set.slice(0, set.indexOf(' =')))).join(', ')} FROM threads WHERE id = @id`,
                )
                .get({ id: params.threadId }) as SqlRow | undefined;
              if (previousRow) {
                previousState = {
                  dbPath,
                  values: Object.fromEntries(
                    Object.entries(previousRow).filter(
                      (entry): entry is [string, SqlScalar] => entry[1] !== undefined,
                    ),
                  ),
                };
              }
              targetDb.prepare(`UPDATE threads SET ${sets.join(', ')} WHERE id = @id`).run(args);
            }
          }
        } else {
          const insertRows = (table: string, rows: Array<Record<string, unknown>>, overrides: Record<string, SqlScalar>) => {
            if (rows.length === 0 || !tableExists(targetDb, table)) return;
            const targetColumns = getTableColumns(targetDb, table);
            for (const raw of rows) {
              const row = deserializeSqlRow(raw);
              const columns = targetColumns.filter((c) => c in row || c in overrides);
              if (columns.length === 0) continue;
              const colsSql = columns.map(quoteIdent).join(', ');
              const placeholders = columns.map((c) => `@${c}`).join(', ');
              targetDb
                .prepare(`INSERT OR IGNORE INTO ${quoteIdent(table)} (${colsSql}) VALUES (${placeholders})`)
                .run({ ...pickColumns(row, columns), ...overrides });
            }
          };
          targetDb.transaction(() => {
            insertRows('threads', params.stateRows.threads, {
              cwd: params.newCwd,
              ...(rolloutPath ? { rollout_path: rolloutPath } : {}),
            });
            insertRows('thread_dynamic_tools', params.stateRows.threadDynamicTools, {});
            insertRows('thread_spawn_edges', params.stateRows.threadSpawnEdges, {});
          })();
          stateWritten = true;
        }
      } catch (err) {
        log.warn('import shared codex thread: state write failed', {
          threadId: params.threadId,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        closeDbQuietly(db);
      }
    }

    params.assertCurrent?.();
    await appendSessionIndexEntry(home, {
      threadId: params.threadId,
      title: params.title,
      updatedAt: params.updatedAt,
    } as CodexThreadSummary, params.assertCurrent, bind);

    const statePresent = dbPath ? readRawThreadRow(dbPath, params.threadId) !== null : false;
    return { rolloutPath, rolloutWritten, stateWritten, previousState, statePresent };
  }

  async function removeSharedCodexThread(
    threadId: string,
    written: ImportSharedCodexThreadResult,
  ): Promise<void> {
    if (written.rolloutPath && written.rolloutWritten) {
      await fsp.rm(written.rolloutPath, { force: true }).catch(() => undefined);
    }
    if (written.previousState) {
      let db: Database.Database | null = null;
      try {
        db = createBetterSqliteDatabase(written.previousState.dbPath);
        db.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
        const entries = Object.entries(written.previousState.values);
        if (entries.length > 0 && tableExists(db, 'threads')) {
          const sets = entries.map(([column]) => `${quoteIdent(column)} = @${column}`);
          db.prepare(`UPDATE threads SET ${sets.join(', ')} WHERE id = @id`).run({
            id: threadId,
            ...written.previousState.values,
          });
        }
      } catch (err) {
        log.warn('restore shared codex thread state failed', {
          threadId,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        closeDbQuietly(db);
      }
    }
    if (!written.stateWritten) return;
    const dbPath = findLatestStateDb(getDesktopCodexHome());
    if (!dbPath) return;
    let db: Database.Database | null = null;
    try {
      db = createBetterSqliteDatabase(dbPath);
      db.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
      const targetDb = db;
      targetDb.transaction(() => {
        if (tableExists(targetDb, 'threads')) {
          targetDb.prepare('DELETE FROM threads WHERE id = ?').run(threadId);
        }
        if (tableExists(targetDb, 'thread_dynamic_tools')) {
          targetDb.prepare('DELETE FROM thread_dynamic_tools WHERE thread_id = ?').run(threadId);
        }
        if (tableExists(targetDb, 'thread_spawn_edges')) {
          targetDb.prepare('DELETE FROM thread_spawn_edges WHERE parent_thread_id = ?').run(threadId);
        }
      })();
    } catch (err) {
      log.warn('remove shared codex thread failed', {
        threadId,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      closeDbQuietly(db);
    }
  }

  function deserializeSqlRow(raw: Record<string, unknown>): Record<string, SqlScalar> {
    const out: Record<string, SqlScalar> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (
        value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        typeof (value as { __xdtshareBlobB64?: unknown }).__xdtshareBlobB64 === 'string'
      ) {
        out[key] = Buffer.from((value as { __xdtshareBlobB64: string }).__xdtshareBlobB64, 'base64');
      } else if (
        typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'bigint' ||
        value === null
      ) {
        out[key] = value;
      }
    }
    return out;
  }

  function pickColumns(row: Record<string, SqlScalar>, columns: string[]): Record<string, SqlScalar> {
    const out: Record<string, SqlScalar> = {};
    for (const c of columns) out[c] = c in row ? row[c] : null;
    return out;
  }

  async function recoverMissingPrivateRollout(
    threadId: string,
    targetDbPath: string,
    targetHome: string,
    recordedPath: string,
    beforeHandoff?: () => void,
    beforeReturn?: () => void,
  ): Promise<string | undefined> {
    const row = readRawThreadRow(targetDbPath, threadId);
    if (!row) throw resumePreparationBlocked(threadId, 'target state disappeared during recovery');

    const published = await publishFreshSyntheticBeforeHandoff(
      recordedPath,
      targetHome,
      threadId,
      row,
      { skipPreferred: true },
    );
    if (!published) {
      if ((await readXdtMessagesByThreadId(threadId)).length === 0) {
        log.debug('private orphan recovery skipped: no readable localDb messages', { threadId });
        return undefined;
      }
      throw resumePreparationBlocked(threadId, 'a private recovery file could not be published safely');
    }

    const materializedBeforeCas = readPrivateRolloutPathState(targetHome, recordedPath);
    if (materializedBeforeCas === 'non-empty-file') {
      return acceptStateBackedWinnerAfterRecovery(
        targetDbPath,
        threadId,
        targetHome,
        recordedPath,
        { allowedCanonicalPaths: [recordedPath] },
      );
    }
    if (materializedBeforeCas === 'empty-file') {
      throw resumePreparationBlocked(threadId, 'the private orphan began materializing during recovery');
    }
    if (materializedBeforeCas === 'unsafe') {
      throw resumePreparationBlocked(
        threadId,
        'the private orphan materialized outside Cindy storage or as a non-file',
      );
    }

    handoffThreadToSyntheticRollout(
      targetDbPath,
      threadId,
      targetHome,
      recordedPath,
      published,
      () => {
        beforeHandoff?.();
        return readPrivateRolloutPathState(targetHome, recordedPath) === 'missing';
      },
    );

    const stateWinnerPath = readThreadRolloutPath(targetDbPath, threadId);
    const materializedAfterCas = readPrivateRolloutPathState(targetHome, recordedPath);
    if (stateWinnerPath === recordedPath) {
      if (materializedAfterCas === 'non-empty-file') {
        return acceptStateBackedWinnerAfterRecovery(
          targetDbPath,
          threadId,
          targetHome,
          recordedPath,
          { allowedCanonicalPaths: [recordedPath] },
        );
      }
      if (materializedAfterCas === 'empty-file') {
        throw resumePreparationBlocked(threadId, 'the private orphan began materializing during recovery');
      }
      if (materializedAfterCas === 'unsafe') {
        throw resumePreparationBlocked(
          threadId,
          'the private orphan materialized outside Cindy storage or as a non-file',
        );
      }
    } else if (materializedAfterCas !== 'missing') {
      log.warn('late private orphan was preserved after committed recovery handoff', {
        threadId,
        originalRolloutPath: recordedPath,
        recoveredRolloutPath: published.path,
      });
    }

    const winner = readPrivateNonEmptyRollout(targetDbPath, threadId, targetHome);
    if (!isAcceptableSyntheticWinner(targetHome, winner, published)) {
      throw resumePreparationBlocked(threadId, 'target state changed during private orphan recovery');
    }
    log.info('recovered missing private Codex rollout from Cindy history', {
      threadId,
      originalRolloutPath: recordedPath,
      recoveredRolloutPath: winner,
      messageCount: published.messageCount,
      created: published.created,
    });
    return acceptStateBackedWinnerAfterRecovery(
      targetDbPath,
      threadId,
      targetHome,
      winner!,
      { beforeReturn },
    );
  }

  async function recoverMissingExternalRollout(
    threadId: string,
    targetDbPath: string,
    targetHome: string,
    recordedPath: string,
    beforeHandoff?: () => void,
    beforeReturn?: () => void,
  ): Promise<string> {
    const row = readRawThreadRow(targetDbPath, threadId);
    if (!row) throw resumePreparationBlocked(threadId, 'target state disappeared during recovery');

    const preferred = privateRolloutPathForStateRow(targetHome, recordedPath, row);
    const published = await publishFreshSyntheticBeforeHandoff(
      preferred,
      targetHome,
      threadId,
      row,
      { skipPreferred: true },
    );
    if (!published) {
      throw resumePreparationBlocked(
        threadId,
        'the external rollout is missing and no fresh readable history could be published safely',
      );
    }
    handoffThreadToSyntheticRollout(
      targetDbPath,
      threadId,
      targetHome,
      recordedPath,
      published,
      () => {
        beforeHandoff?.();
        return rolloutPathIsMissing(recordedPath);
      },
    );
    const winner = readPrivateNonEmptyRollout(targetDbPath, threadId, targetHome);
    if (!isAcceptableSyntheticWinner(targetHome, winner, published)) {
      throw resumePreparationBlocked(threadId, 'target state changed during missing-rollout recovery');
    }
    return acceptStateBackedWinnerAfterRecovery(
      targetDbPath,
      threadId,
      targetHome,
      winner!,
      { beforeReturn },
    );
  }

  async function recoverStableExternalEmptyWithoutTargetState(
    threadId: string,
    targetDbPath: string,
    targetHome: string,
    external: CodexThreadSummary,
    originalEmpty: EmptyRolloutSnapshot,
    beforeHandoff?: () => void,
    beforeReturn?: () => void,
  ): Promise<string> {
    if (!isStableEmptyRollout(originalEmpty)) {
      throw resumePreparationBlocked(threadId, 'external rollout may still be materializing');
    }
    if (!external.sourceDbPath) {
      throw resumePreparationBlocked(threadId, 'external empty rollout has no state metadata');
    }

    const sourceRow = readRawThreadRow(external.sourceDbPath, threadId);
    if (!sourceRow) {
      throw resumePreparationBlocked(threadId, 'external thread state disappeared during recovery');
    }

    const preferred = targetRolloutPathForExternalThread(external, targetHome);
    const published = await publishFreshSyntheticBeforeHandoff(
      preferred,
      targetHome,
      threadId,
      sourceRow,
      { skipPreferred: true },
    );
    if (!published) {
      throw resumePreparationBlocked(threadId, 'a private recovery file could not be published safely');
    }

    if (!emptyRolloutStillMatches(external.rolloutPath, originalEmpty)) {
      throw resumePreparationBlocked(threadId, 'external rollout changed before private state handoff');
    }

    const assertRecoverySourcesUnchanged = () => {
      beforeHandoff?.();
      if (!emptyRolloutStillMatches(external.rolloutPath, originalEmpty)) {
        throw resumePreparationBlocked(
          threadId,
          'external rollout changed before private state handoff',
        );
      }
    };
    const copiedState = copyThreadStateToTarget(external, targetDbPath, {
      rolloutPathOverride: published.path,
      validateBeforeCopy: () => {
        assertRecoverySourcesUnchanged();
        return syntheticPublicationStillMatches(targetHome, published);
      },
      validateAfterCopy: () => {
        assertRecoverySourcesUnchanged();
        return syntheticPublicationOwnsPath(targetHome, published);
      },
    });
    const winner = readPrivateNonEmptyRollout(targetDbPath, threadId, targetHome);
    if (!winner) {
      log.warn('external empty rollout recovery could not establish private state', {
        threadId,
        copiedState,
        recoveredRolloutPath: published.path,
      });
      throw resumePreparationBlocked(threadId, 'external state could not be copied after recovery');
    }
    if (!isAcceptableSyntheticWinner(targetHome, winner, published)) {
      throw resumePreparationBlocked(threadId, 'a concurrent state handoff selected a different recovery');
    }

    if (!emptyRolloutStillMatches(external.rolloutPath, originalEmpty)) {
      log.warn('external rollout changed after private state handoff; preserved outside Cindy append boundary', {
        threadId,
        externalRolloutPath: external.rolloutPath,
        recoveredRolloutPath: winner,
      });
    }
    log.info('recovered stable external empty rollout with source state', {
      threadId,
      externalRolloutPath: external.rolloutPath,
      recoveredRolloutPath: winner,
      messageCount: published.messageCount,
      created: published.created,
    });
    return acceptStateBackedWinnerAfterRecovery(
      targetDbPath,
      threadId,
      targetHome,
      winner,
      { beforeReturn },
    );
  }

  async function recoverStableEmptyRollout(
    threadId: string,
    targetDbPath: string,
    targetHome: string,
    rolloutPath: string,
    beforeHandoff?: () => void,
    beforeReturn?: () => void,
  ): Promise<string | undefined> {
    const originalEmpty = readEmptyRolloutSnapshot(rolloutPath);
    if (!originalEmpty || !isStableEmptyRollout(originalEmpty)) {
      log.debug('empty rollout recovery deferred: file may still be materializing', {
        threadId,
        rolloutPath,
      });
      throw resumePreparationBlocked(threadId, 'the rollout may still be materializing');
    }

    const row = readRawThreadRow(targetDbPath, threadId);
    if (!row) throw resumePreparationBlocked(threadId, 'target state disappeared during recovery');

    const originalIsPrivate = isPathInside(targetHome, rolloutPath);
    const preferredPrivatePath = originalIsPrivate
      ? rolloutPath
      : privateRolloutPathForStateRow(targetHome, rolloutPath, row);
    const published = await publishFreshSyntheticBeforeHandoff(
      preferredPrivatePath,
      targetHome,
      threadId,
      row,
      { skipPreferred: true },
    );
    if (!published) {
      throw resumePreparationBlocked(threadId, 'a private recovery file could not be published safely');
    }

    const originalChangedBeforeCas = !emptyRolloutStillMatches(rolloutPath, originalEmpty);
    if (originalChangedBeforeCas && originalIsPrivate) {
      const current = readPrivateRolloutPathState(targetHome, rolloutPath);
      if (current === 'non-empty-file') {
        return acceptStateBackedWinnerAfterRecovery(
          targetDbPath,
          threadId,
          targetHome,
          rolloutPath,
          { allowedCanonicalPaths: [rolloutPath] },
        );
      }
      if (current === 'empty-file') {
        throw resumePreparationBlocked(threadId, 'the private rollout changed during recovery');
      }
      throw resumePreparationBlocked(
        threadId,
        'the private rollout changed outside its safe storage boundary during recovery',
      );
    }

    handoffThreadToSyntheticRollout(
      targetDbPath,
      threadId,
      targetHome,
      rolloutPath,
      published,
      () => {
        beforeHandoff?.();
        return emptyRolloutStillMatches(rolloutPath, originalEmpty);
      },
    );
    let recoveredWinner = readPrivateNonEmptyRollout(targetDbPath, threadId, targetHome);

    const originalChangedAfterCas = !emptyRolloutStillMatches(rolloutPath, originalEmpty);
    if (originalChangedAfterCas && originalIsPrivate) {
      const current = readPrivateRolloutPathState(targetHome, rolloutPath);
      const stateWinner = readThreadRolloutPath(targetDbPath, threadId);
      if (stateWinner === rolloutPath) {
        if (current === 'non-empty-file') {
          return acceptStateBackedWinnerAfterRecovery(
            targetDbPath,
            threadId,
            targetHome,
            rolloutPath,
            { allowedCanonicalPaths: [rolloutPath] },
          );
        }
        if (current === 'empty-file') {
          throw resumePreparationBlocked(threadId, 'the private rollout began materializing during recovery');
        }
        throw resumePreparationBlocked(
          threadId,
          'the private rollout changed outside its safe storage boundary during recovery',
        );
      } else {
        log.warn('late private rollout was preserved after committed recovery handoff', {
          threadId,
          originalRolloutPath: rolloutPath,
          recoveredRolloutPath: published.path,
        });
      }
    }
    if ((originalChangedBeforeCas || originalChangedAfterCas) && !originalIsPrivate) {
      log.warn('external rollout changed during recovery; preserved outside Cindy append boundary', {
        threadId,
        externalRolloutPath: rolloutPath,
        recoveredRolloutPath: published.path,
      });
    }
    recoveredWinner = readPrivateNonEmptyRollout(targetDbPath, threadId, targetHome);
    if (!recoveredWinner) {
      throw resumePreparationBlocked(threadId, 'the rollout pointer changed during recovery');
    }

    if (!isAcceptableSyntheticWinner(targetHome, recoveredWinner, published)) {
      throw resumePreparationBlocked(threadId, 'a concurrent state handoff selected a different recovery');
    }

    log.info('recovered stable empty Codex rollout from Cindy history', {
      threadId,
      originalRolloutPath: rolloutPath,
      recoveredRolloutPath: recoveredWinner,
      messageCount: published.messageCount,
      created: published.created,
    });
    return acceptStateBackedWinnerAfterRecovery(
      targetDbPath,
      threadId,
      targetHome,
      recoveredWinner,
      { beforeReturn },
    );
  }

  function syntheticPublicationStillMatches(
    targetHome: string,
    publication: FreshSyntheticPublication,
  ): boolean {
    const current = readPrivateExactRolloutSnapshot(
      targetHome,
      publication.path,
      publication.contents,
    );
    return !!current
      && current.dev === publication.snapshot.dev
      && current.ino === publication.snapshot.ino
      && current.size === publication.snapshot.size
      && current.mtimeMs === publication.snapshot.mtimeMs
      && current.ctimeMs === publication.snapshot.ctimeMs
      && current.birthtimeMs === publication.snapshot.birthtimeMs;
  }

  function syntheticPublicationOwnsPath(
    targetHome: string,
    publication: FreshSyntheticPublication,
    candidatePath: string = publication.path,
  ): boolean {
    if (!isPathInside(targetHome, candidatePath)) return false;
    try {
      const before = fs.lstatSync(candidatePath, { bigint: true });
      if (
        !before.isFile()
        || before.size <= 0n
        || before.dev !== publication.snapshot.dev
        || before.ino !== publication.snapshot.ino
      ) return false;
      const after = fs.lstatSync(candidatePath, { bigint: true });
      return after.isFile()
        && after.size > 0n
        && after.dev === before.dev
        && after.ino === before.ino
        && isPathInside(targetHome, candidatePath);
    } catch {
      return false;
    }
  }

  function isAcceptableSyntheticWinner(
    targetHome: string,
    winner: string | null,
    publication: FreshSyntheticPublication,
  ): boolean {
    if (!winner) return false;
    if (samePath(winner, publication.path)) {
      return readPrivateRolloutPathState(targetHome, winner) === 'non-empty-file';
    }
    return !!readPrivateExactRolloutSnapshot(targetHome, winner, publication.contents);
  }

  function handoffThreadToNativeRollout(
    targetDbPath: string,
    threadId: string,
    targetHome: string,
    expectedRolloutPath: string,
    publication: PrivateRolloutPublication,
    expectedPathGuard?: () => void,
  ): boolean {
    let db: Database.Database | null = null;
    const rollback = new Error('native rollout identity changed during state reconciliation');
    try {
      db = createBetterSqliteDatabase(targetDbPath);
      db.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
      if (!tableExists(db, 'threads')) return false;
      const targetDb = db;
      const handoff = targetDb.transaction(() => {
        const current = targetDb
          .prepare('SELECT rollout_path AS rolloutPath FROM threads WHERE id = ? LIMIT 1')
          .get(threadId) as { rolloutPath?: unknown } | undefined;
        if (current?.rolloutPath === publication.path) {
          return privateRolloutPublicationOwnsPath(targetHome, publication);
        }
        if (current?.rolloutPath !== expectedRolloutPath) return false;
        expectedPathGuard?.();
        if (!privateRolloutPublicationOwnsPath(targetHome, publication)) return false;
        const updated = targetDb.prepare(
          'UPDATE threads SET rollout_path = ? WHERE id = ? AND rollout_path = ?',
        ).run(publication.path, threadId, expectedRolloutPath);
        if (updated.changes === 0) return false;
        if (!privateRolloutPublicationOwnsPath(targetHome, publication)) throw rollback;
        expectedPathGuard?.();
        return true;
      });
      return handoff.immediate();
    } catch (error) {
      if (error !== rollback) {
        log.warn('failed to reconcile Codex thread to native rollout', {
          threadId,
          rolloutPath: publication.path,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return false;
    } finally {
      closeDbQuietly(db);
    }
  }

  function handoffThreadToCopiedRollout(
    targetDbPath: string,
    threadId: string,
    targetHome: string,
    expectedRolloutPath: string,
    publication: PrivateRolloutPublication,
    expectedPathGuard?: () => void,
  ): boolean {
    let db: Database.Database | null = null;
    const rollback = new Error('copied rollout identity changed during state handoff');
    try {
      db = createBetterSqliteDatabase(targetDbPath);
      db.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
      if (!tableExists(db, 'threads')) return false;
      const targetDb = db;
      const handoff = targetDb.transaction(() => {
        const current = targetDb
          .prepare('SELECT rollout_path AS rolloutPath FROM threads WHERE id = ? LIMIT 1')
          .get(threadId) as { rolloutPath?: unknown } | undefined;
        if (current?.rolloutPath === publication.path) {
          return readPrivateRolloutPathState(targetHome, publication.path) === 'non-empty-file';
        }
        if (current?.rolloutPath !== expectedRolloutPath) return false;
        expectedPathGuard?.();
        if (!privateRolloutPublicationStillMatches(targetHome, publication)) return false;
        const updated = targetDb.prepare(
          'UPDATE threads SET rollout_path = ? WHERE id = ? AND rollout_path = ?',
        ).run(publication.path, threadId, expectedRolloutPath);
        if (updated.changes === 0) return false;
        if (!privateRolloutPublicationStillMatches(targetHome, publication)) throw rollback;
        expectedPathGuard?.();
        return true;
      });
      return handoff.immediate();
    } catch (error) {
      if (error !== rollback) {
        log.warn('failed to hand off Codex thread to copied rollout', {
          threadId,
          rolloutPath: publication.path,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return false;
    } finally {
      closeDbQuietly(db);
    }
  }

  function handoffThreadToSyntheticRollout(
    targetDbPath: string,
    threadId: string,
    targetHome: string,
    expectedRolloutPath: string,
    publication: FreshSyntheticPublication,
    expectedPathStillOwns?: () => boolean,
  ): boolean {
    let db: Database.Database | null = null;
    const rollback = new Error('synthetic rollout identity changed during state handoff');
    try {
      db = createBetterSqliteDatabase(targetDbPath);
      db.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
      if (!tableExists(db, 'threads')) return false;
      const targetDb = db;
      const handoff = targetDb.transaction(() => {
        const current = targetDb
          .prepare('SELECT rollout_path AS rolloutPath FROM threads WHERE id = ? LIMIT 1')
          .get(threadId) as { rolloutPath?: unknown } | undefined;
        if (current?.rolloutPath === publication.path) {
          return readPrivateRolloutPathState(targetHome, publication.path) === 'non-empty-file';
        }
        if (current?.rolloutPath !== expectedRolloutPath) return false;
        if (expectedPathStillOwns && !expectedPathStillOwns()) return false;
        if (!syntheticPublicationStillMatches(targetHome, publication)) return false;

        const updated = targetDb.prepare(
          'UPDATE threads SET rollout_path = ? WHERE id = ? AND rollout_path = ?',
        ).run(publication.path, threadId, expectedRolloutPath);
        if (updated.changes === 0) return false;
        if (
          !syntheticPublicationOwnsPath(targetHome, publication)
          || (expectedPathStillOwns && !expectedPathStillOwns())
        ) throw rollback;
        return true;
      });
      return handoff.immediate();
    } catch (error) {
      if (error !== rollback) {
        log.warn('failed to hand off Codex thread to synthetic rollout', {
          threadId,
          rolloutPath: publication.path,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return false;
    } finally {
      closeDbQuietly(db);
    }
  }

  interface LocalCodexRecoverySession {
    id: string;
    workingDir: string;
    model: string | null;
    createdAt: number;
    updatedAt: number;
  }

  interface LocalCodexRecoverySource {
    session: LocalCodexRecoverySession;
    messages: SyntheticRolloutMessage[];
    recoveryCreatedAt: number;
  }

  interface FreshLocalSyntheticPublication extends FreshSyntheticPublication {
    source: LocalCodexRecoverySource;
  }

  async function publishFreshLocalSyntheticBeforeHandoff(
    preferredPath: string,
    targetHome: string,
    threadId: string,
  ): Promise<FreshLocalSyntheticPublication | null> {
    for (let attempt = 0; attempt < MAX_RECOVERY_PATH_ATTEMPTS; attempt += 1) {
      const source = await readBestLocalCodexRecoverySource(threadId);
      if (!source) return null;
      const contents = buildSyntheticRollout(
        threadId,
        syntheticRowForLocalRecoverySource(source),
        source.messages,
      );
      const published = await publishSyntheticRollout(
        preferredPath,
        targetHome,
        threadId,
        contents,
        { skipPreferred: true, siblingKind: 'state-less-stage' },
      );
      if (!published) return null;

      const latestSource = await readBestLocalCodexRecoverySource(threadId);
      if (!latestSource) {
        throw resumePreparationBlocked(threadId, 'local recovery history disappeared before handoff');
      }
      const latestContents = buildSyntheticRollout(
        threadId,
        syntheticRowForLocalRecoverySource(latestSource),
        latestSource.messages,
      );
      const latestSnapshot = readPrivateExactRolloutSnapshot(
        targetHome,
        published.path,
        latestContents,
      );
      if (latestSnapshot) {
        return {
          ...published,
          snapshot: latestSnapshot,
          contents: latestContents,
          messageCount: latestSource.messages.length,
          source: latestSource,
        };
      }
    }
    throw resumePreparationBlocked(threadId, 'local recovery history did not stabilize before handoff');
  }

  interface CanonicalSyntheticPublication {
    path: string;
    created: boolean;
    synthetic: boolean;
  }

  function publishStagedSyntheticAtCanonical(
    threadId: string,
    targetHome: string,
    staged: FreshLocalSyntheticPublication,
    canonicalPath: string,
    expectedCanonicalStillAvailable?: () => boolean,
  ): CanonicalSyntheticPublication {
    if (
      !isCanonicalCodexRolloutPath(canonicalPath, threadId)
      || !isPathInside(targetHome, canonicalPath)
    ) {
      throw resumePreparationBlocked(threadId, 'the recovery target is outside the canonical private layout');
    }
    if (!syntheticPublicationStillMatches(targetHome, staged)) {
      throw resumePreparationBlocked(threadId, 'the staged recovery changed outside its safe boundary');
    }
    if (expectedCanonicalStillAvailable && !expectedCanonicalStillAvailable()) {
      throw resumePreparationBlocked(threadId, 'the preserved rollout materialized before canonical handoff');
    }
    try {
      fs.linkSync(staged.path, canonicalPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const winner = readPrivateRolloutPathState(targetHome, canonicalPath);
      if (
        winner === 'non-empty-file'
        && syntheticPublicationOwnsPath(targetHome, staged, canonicalPath)
      ) {
        assertSoleCanonicalPath(threadId, targetHome, canonicalPath, true);
        return { path: canonicalPath, created: false, synthetic: true };
      }
      if (
        winner === 'non-empty-file'
        && syntheticPublicationStillMatches(targetHome, staged)
        && readPrivateExactRolloutSnapshot(targetHome, canonicalPath, staged.contents)
      ) {
        assertSoleCanonicalPath(threadId, targetHome, canonicalPath, true);
        return { path: canonicalPath, created: false, synthetic: true };
      }
      if (winner === 'non-empty-file') {
        assertSoleCanonicalPath(threadId, targetHome, canonicalPath, true);
        return { path: canonicalPath, created: false, synthetic: false };
      }
      if (winner === 'empty-file') {
        throw resumePreparationBlocked(threadId, 'a same-thread rollout began materializing during recovery');
      }
      throw resumePreparationBlocked(threadId, 'the canonical recovery path changed outside its safe boundary');
    }
    if (syntheticPublicationOwnsPath(targetHome, staged, canonicalPath)) {
      assertSoleCanonicalPath(threadId, targetHome, canonicalPath, true);
      return { path: canonicalPath, created: true, synthetic: true };
    }

    if (
      readPrivateRolloutPathState(targetHome, staged.path) === 'non-empty-file'
      && readPrivateRolloutPathState(targetHome, canonicalPath) === 'non-empty-file'
      && sameRegularFileIdentity(staged.path, canonicalPath)
    ) {
      fs.unlinkSync(canonicalPath);
    }
    throw resumePreparationBlocked(threadId, 'the canonical recovery publication changed before handoff');
  }

  type EmptyCanonicalPreservation =
    | { kind: 'native-winner' }
    | { kind: 'preserved'; path: string };

  function preserveStableEmptyCanonical(
    threadId: string,
    targetHome: string,
    canonicalPath: string,
    originalEmpty: EmptyRolloutSnapshot,
    opts: { preserveLateNativeAsArtifact?: boolean } = {},
  ): EmptyCanonicalPreservation {
    const current = readPrivateRolloutPathState(targetHome, canonicalPath);
    if (current === 'non-empty-file' && !opts.preserveLateNativeAsArtifact) {
      return { kind: 'native-winner' };
    }
    const unchangedEmpty = current === 'empty-file'
      && emptyRolloutStillMatches(canonicalPath, originalEmpty);
    const sameInodeLateNative = current === 'non-empty-file'
      && opts.preserveLateNativeAsArtifact
      && regularFileIdentityMatchesSnapshot(canonicalPath, originalEmpty);
    if (!unchangedEmpty && !sameInodeLateNative) {
      throw resumePreparationBlocked(threadId, 'the stable empty canonical changed before preservation');
    }

    for (let attempt = 0; attempt < MAX_RECOVERY_PATH_ATTEMPTS; attempt += 1) {
      const preservedPath = recoveredSiblingRolloutPath(
        canonicalPath,
        threadId,
        attempt,
        opts.preserveLateNativeAsArtifact ? 'retired-empty' : 'preserved-empty',
      );
      try {
        fs.linkSync(canonicalPath, preservedPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (!sameRegularFileIdentity(canonicalPath, preservedPath)) continue;
      }

      if (
        !sameRegularFileIdentity(canonicalPath, preservedPath)
        || readPrivateRolloutPathState(targetHome, preservedPath) === 'unsafe'
      ) {
        throw resumePreparationBlocked(threadId, 'the preserved empty rollout crossed its safe boundary');
      }
      const originalAfterLink = readPrivateRolloutPathState(targetHome, canonicalPath);
      if (originalAfterLink === 'non-empty-file' && !opts.preserveLateNativeAsArtifact) {
        try {
          if (sameRegularFileIdentity(canonicalPath, preservedPath)) fs.unlinkSync(preservedPath);
        } catch {
        }
        return { kind: 'native-winner' };
      }
      if (originalAfterLink !== 'empty-file' && originalAfterLink !== 'non-empty-file') {
        throw resumePreparationBlocked(threadId, 'the canonical rollout changed during preservation');
      }
      try {
        fs.unlinkSync(canonicalPath);
      } catch (error) {
        if (!opts.preserveLateNativeAsArtifact) {
          try {
            if (sameRegularFileIdentity(canonicalPath, preservedPath)) fs.unlinkSync(preservedPath);
          } catch {
          }
        }
        throw resumePreparationBlocked(
          threadId,
          `the empty canonical could not be moved aside (${(error as NodeJS.ErrnoException).code ?? 'unknown'})`,
        );
      }
      return { kind: 'preserved', path: preservedPath };
    }
    throw resumePreparationBlocked(threadId, 'no safe preservation path was available for the empty rollout');
  }

  function restorePreservedCanonical(
    threadId: string,
    targetHome: string,
    preservedPath: string,
    canonicalPath: string,
  ): string {
    const preserved = readPrivateRolloutPathState(targetHome, preservedPath);
    if (preserved !== 'empty-file' && preserved !== 'non-empty-file') {
      throw resumePreparationBlocked(threadId, 'the preserved rollout changed outside its safe boundary');
    }
    try {
      fs.linkSync(preservedPath, canonicalPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (!sameRegularFileIdentity(preservedPath, canonicalPath)) {
        throw resumePreparationBlocked(threadId, 'another writer occupied the canonical rollout path');
      }
    }
    const restored = readPrivateRolloutPathState(targetHome, canonicalPath);
    if (restored !== preserved || !sameRegularFileIdentity(preservedPath, canonicalPath)) {
      throw resumePreparationBlocked(threadId, 'the preserved rollout could not be restored safely');
    }
    return canonicalPath;
  }

  function acceptSoleCanonicalNativeWinner(
    threadId: string,
    targetHome: string,
    canonicalPath: string,
    beforeReturn?: () => void,
  ): string {
    beforeReturn?.();
    assertSoleCanonicalPath(threadId, targetHome, canonicalPath, true);
    return canonicalPath;
  }

  function assertSoleCanonicalPath(
    threadId: string,
    targetHome: string,
    canonicalPath: string,
    requireNonEmpty: boolean,
  ): void {
    const current = observeCurrentHomeCanonicalRollouts(targetHome, threadId);
    const allCanonical = [
      ...current.empties.map((candidate) => candidate.path),
      ...current.nonEmpty,
    ];
    if (
      allCanonical.length !== 1
      || !samePath(allCanonical[0], canonicalPath)
      || (requireNonEmpty && current.nonEmpty.length !== 1)
    ) {
      throw resumePreparationBlocked(
        threadId,
        'the private canonical rollout namespace changed before completing the handoff',
      );
    }
  }

  function restoreSoleCanonicalNativeWinner(
    threadId: string,
    targetHome: string,
    preservedPath: string,
    canonicalPath: string,
    beforeReturn?: () => void,
  ): string {
    beforeReturn?.();
    assertNoUnexpectedCanonicalRollouts(threadId, targetHome, [canonicalPath]);
    const restored = restorePreservedCanonical(
      threadId,
      targetHome,
      preservedPath,
      canonicalPath,
    );
    return acceptSoleCanonicalNativeWinner(
      threadId,
      targetHome,
      restored,
      beforeReturn,
    );
  }

  function restorePreservedCanonicalAfterFailedHandoff(
    threadId: string,
    targetHome: string,
    preservedPath: string,
    canonicalPath: string,
    beforeRestore?: () => void,
  ): void {
    beforeRestore?.();
    assertNoUnexpectedCanonicalRollouts(threadId, targetHome, [canonicalPath]);
    if (readPrivateRolloutPathState(targetHome, canonicalPath) !== 'missing') return;
    restorePreservedCanonical(threadId, targetHome, preservedPath, canonicalPath);
    beforeRestore?.();
    assertSoleCanonicalPath(threadId, targetHome, canonicalPath, false);
    if (sameRegularFileIdentity(preservedPath, canonicalPath)) {
      fs.unlinkSync(preservedPath);
    }
  }

  async function recoverStableCanonicalEmptyWithoutTargetState(
    threadId: string,
    targetHome: string,
    canonicalPath: string,
    originalEmpty: EmptyRolloutSnapshot,
    beforeHandoff?: () => void,
  ): Promise<string | null> {
    if (!isStableEmptyRollout(originalEmpty)) {
      throw resumePreparationBlocked(threadId, 'private rollout may still be materializing');
    }
    if (
      !isCanonicalCodexRolloutPath(canonicalPath, threadId)
      || readPrivateRolloutPathState(targetHome, canonicalPath) !== 'empty-file'
    ) {
      throw resumePreparationBlocked(threadId, 'the empty rollout is not a regular private canonical file');
    }

    const staged = await publishFreshLocalSyntheticBeforeHandoff(canonicalPath, targetHome, threadId);
    if (!staged) return null;
    const preservation = preserveStableEmptyCanonical(
      threadId,
      targetHome,
      canonicalPath,
      originalEmpty,
    );
    if (preservation.kind === 'native-winner') {
      return acceptSoleCanonicalNativeWinner(
        threadId,
        targetHome,
        canonicalPath,
        beforeHandoff,
      );
    }

    const preservedBeforePublication = readPrivateRolloutPathState(targetHome, preservation.path);
    if (preservedBeforePublication === 'non-empty-file') {
      return restoreSoleCanonicalNativeWinner(
        threadId,
        targetHome,
        preservation.path,
        canonicalPath,
        beforeHandoff,
      );
    }
    if (preservedBeforePublication !== 'empty-file') {
      throw resumePreparationBlocked(threadId, 'the preserved empty rollout changed before handoff');
    }

    let published: CanonicalSyntheticPublication;
    try {
      published = publishStagedSyntheticAtCanonical(
        threadId,
        targetHome,
        staged,
        canonicalPath,
        () => {
          beforeHandoff?.();
          assertNoUnexpectedCanonicalRollouts(threadId, targetHome, [canonicalPath]);
          return readPrivateRolloutPathState(targetHome, preservation.path) === 'empty-file';
        },
      );
    } catch (error) {
      if (readPrivateRolloutPathState(targetHome, canonicalPath) === 'missing') {
        try {
          restorePreservedCanonicalAfterFailedHandoff(
            threadId,
            targetHome,
            preservation.path,
            canonicalPath,
            beforeHandoff,
          );
        } catch {
        }
      }
      throw error;
    }
    if (!published.synthetic) return published.path;

    if (readPrivateRolloutPathState(targetHome, preservation.path) === 'non-empty-file') {
      log.warn('late native rollout was preserved after canonical recovery handoff', {
        threadId,
        preservedRolloutPath: preservation.path,
        recoveredRolloutPath: canonicalPath,
      });
    }

    log.info('recovered stable canonical empty Codex rollout without target state', {
      threadId,
      originalRolloutPath: canonicalPath,
      preservedRolloutPath: preservation.path,
      recoveredRolloutPath: published.path,
      messageCount: staged.messageCount,
      created: published.created,
    });
    return published.path;
  }

  interface CanonicalFullRolloutPublication {
    path: string;
    created: boolean;
    staged: boolean;
  }

  function publishStagedFullRolloutAtCanonical(
    threadId: string,
    targetHome: string,
    staged: PrivateRolloutPublication,
    canonicalPath: string,
    expectedCanonicalStillAvailable?: () => boolean,
  ): CanonicalFullRolloutPublication {
    if (
      !isCanonicalCodexRolloutPath(canonicalPath, threadId)
      || !isPathInside(targetHome, canonicalPath)
    ) {
      throw resumePreparationBlocked(threadId, 'the external adoption target is outside private storage');
    }
    if (!privateRolloutPublicationStillMatches(targetHome, staged)) {
      throw resumePreparationBlocked(threadId, 'the staged external rollout changed outside private storage');
    }
    if (expectedCanonicalStillAvailable && !expectedCanonicalStillAvailable()) {
      throw resumePreparationBlocked(threadId, 'the preserved rollout materialized before external handoff');
    }
    try {
      fs.linkSync(staged.path, canonicalPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const winner = readPrivateRolloutPathState(targetHome, canonicalPath);
      if (
        winner === 'non-empty-file'
        && privateRolloutPublicationOwnsPath(targetHome, staged, canonicalPath)
      ) {
        assertSoleCanonicalPath(threadId, targetHome, canonicalPath, true);
        return { path: canonicalPath, created: false, staged: true };
      }
      if (winner === 'non-empty-file') {
        assertSoleCanonicalPath(threadId, targetHome, canonicalPath, true);
        return { path: canonicalPath, created: false, staged: false };
      }
      if (winner === 'empty-file') {
        throw resumePreparationBlocked(threadId, 'a same-thread rollout began materializing during adoption');
      }
      throw resumePreparationBlocked(threadId, 'the external adoption target changed outside its safe boundary');
    }
    if (privateRolloutPublicationOwnsPath(targetHome, staged, canonicalPath)) {
      assertSoleCanonicalPath(threadId, targetHome, canonicalPath, true);
      return { path: canonicalPath, created: true, staged: true };
    }

    if (
      readPrivateRolloutPathState(targetHome, staged.path) === 'non-empty-file'
      && readPrivateRolloutPathState(targetHome, canonicalPath) === 'non-empty-file'
      && sameRegularFileIdentity(staged.path, canonicalPath)
    ) {
      fs.unlinkSync(canonicalPath);
    }
    throw resumePreparationBlocked(threadId, 'the external rollout publication changed before handoff');
  }

  async function adoptExternalRolloutOverStableCanonicalWithoutState(
    threadId: string,
    targetHome: string,
    sourcePath: string,
    canonicalPath: string,
    originalEmpty: EmptyRolloutSnapshot,
    beforeHandoff?: () => void,
  ): Promise<string> {
    if (!isStableEmptyRollout(originalEmpty)) {
      throw resumePreparationBlocked(threadId, 'private rollout may still be materializing');
    }
    const staged = await copyExternalRolloutAtomically(
      sourcePath,
      canonicalPath,
      threadId,
      { targetHome, allowSibling: true, skipPreferred: true },
    );
    if (!staged) {
      throw resumePreparationBlocked(threadId, 'external rollout changed during private adoption');
    }
    const preservation = preserveStableEmptyCanonical(
      threadId,
      targetHome,
      canonicalPath,
      originalEmpty,
    );
    if (preservation.kind === 'native-winner') {
      return acceptSoleCanonicalNativeWinner(
        threadId,
        targetHome,
        canonicalPath,
        beforeHandoff,
      );
    }
    const preservedBeforePublication = readPrivateRolloutPathState(targetHome, preservation.path);
    if (preservedBeforePublication === 'non-empty-file') {
      return restoreSoleCanonicalNativeWinner(
        threadId,
        targetHome,
        preservation.path,
        canonicalPath,
        beforeHandoff,
      );
    }
    if (preservedBeforePublication !== 'empty-file') {
      throw resumePreparationBlocked(threadId, 'the preserved empty rollout changed before adoption');
    }

    let published: CanonicalFullRolloutPublication;
    try {
      published = publishStagedFullRolloutAtCanonical(
        threadId,
        targetHome,
        staged,
        canonicalPath,
        () => {
          beforeHandoff?.();
          assertNoUnexpectedCanonicalRollouts(threadId, targetHome, [canonicalPath]);
          return readPrivateRolloutPathState(targetHome, preservation.path) === 'empty-file';
        },
      );
    } catch (error) {
      if (readPrivateRolloutPathState(targetHome, canonicalPath) === 'missing') {
        try {
          restorePreservedCanonicalAfterFailedHandoff(
            threadId,
            targetHome,
            preservation.path,
            canonicalPath,
            beforeHandoff,
          );
        } catch {
        }
      }
      throw error;
    }
    if (!published.staged) return published.path;

    if (readPrivateRolloutPathState(targetHome, preservation.path) === 'non-empty-file') {
      log.warn('late native rollout was preserved after external canonical handoff', {
        threadId,
        preservedRolloutPath: preservation.path,
        recoveredRolloutPath: canonicalPath,
      });
    }

    log.info('adopted rollout-only external history over stable private empty', {
      threadId,
      sourceRolloutPath: sourcePath,
      preservedRolloutPath: preservation.path,
      recoveredRolloutPath: published.path,
      created: published.created,
    });
    return published.path;
  }

  async function adoptExternalRolloutAfterPendingLocalHandoff(
    threadId: string,
    targetHome: string,
    sourcePath: string,
    canonicalPath: string,
    beforeHandoff: () => void,
  ): Promise<string> {
    const staged = await copyExternalRolloutAtomically(
      sourcePath,
      canonicalPath,
      threadId,
      { targetHome, allowSibling: true, skipPreferred: true },
    );
    if (!staged) {
      throw resumePreparationBlocked(threadId, 'external rollout changed during guarded adoption');
    }
    const published = publishStagedFullRolloutAtCanonical(
      threadId,
      targetHome,
      staged,
      canonicalPath,
      () => {
        beforeHandoff();
        assertNoUnexpectedCanonicalRollouts(threadId, targetHome, [canonicalPath]);
        return true;
      },
    );
    log.info('adopted rollout-only external history after pending local handoff', {
      threadId,
      sourceRolloutPath: sourcePath,
      recoveredRolloutPath: published.path,
      created: published.created,
    });
    return published.path;
  }

  async function synthesizeRolloutForMissingThreadState(
    threadId: string,
    targetHome: string,
    beforeHandoff?: () => void,
  ): Promise<string | null> {
    const source = await readBestLocalCodexRecoverySource(threadId);
    if (!source) return null;
    const rolloutPath = recoveredRolloutPath(targetHome, threadId, source.recoveryCreatedAt);
    const staged = await publishFreshLocalSyntheticBeforeHandoff(rolloutPath, targetHome, threadId);
    if (!staged) return null;
    const published = publishStagedSyntheticAtCanonical(
      threadId,
      targetHome,
      staged,
      rolloutPath,
      () => {
        beforeHandoff?.();
        assertNoUnexpectedCanonicalRollouts(threadId, targetHome, [rolloutPath]);
        return true;
      },
    );
    log.info('synthesized rollout for missing Codex thread state', {
      threadId,
      rolloutPath: published.path,
      messageCount: staged.messageCount,
      created: published.created,
    });
    return published.path;
  }

  function syntheticRowForLocalRecoverySource(source: LocalCodexRecoverySource): SqlRow {
    return {
      created_at_ms: source.recoveryCreatedAt,
      cwd: source.session.workingDir,
      originator: 'cindy',
      source: 'cli',
      model: source.session.model,
    };
  }

  async function readBestLocalCodexRecoverySource(threadId: string): Promise<LocalCodexRecoverySource | null> {
    const sessions = await getDbClient().query<LocalCodexRecoverySession>(`
      SELECT
        id,
        working_dir AS workingDir,
        model,
        created_at AS createdAt,
        updated_at AS updatedAt
      FROM sessions
      WHERE agent_kind = 'codex' AND sdk_session_id = ? AND status <> 'deleted'
        AND remote_host_id IS NULL AND (agent_device_id IS NULL OR TRIM(agent_device_id) = '')
    `, [threadId]);

    let best: LocalCodexRecoverySource | null = null;
    for (const session of sessions) {
      const messages = await readXdtMessagesBySessionId(session.id);
      if (messages.length === 0) continue;
      const sessionCreatedAt = numberValue(session.createdAt);
      const firstPositiveMessageAt = messages.find((message) => message.createdAt > 0)?.createdAt ?? 0;
      const candidate: LocalCodexRecoverySource = {
        session,
        messages,
        recoveryCreatedAt: sessionCreatedAt > 0 ? sessionCreatedAt : firstPositiveMessageAt,
      };
      if (!best || isPreferredRecoverySource(candidate, best)) best = candidate;
    }
    return best;
  }

  function isPreferredRecoverySource(
    candidate: LocalCodexRecoverySource,
    current: LocalCodexRecoverySource,
  ): boolean {
    if (candidate.messages.length !== current.messages.length) {
      return candidate.messages.length > current.messages.length;
    }
    const candidateUpdatedAt = numberValue(candidate.session.updatedAt);
    const currentUpdatedAt = numberValue(current.session.updatedAt);
    if (candidateUpdatedAt !== currentUpdatedAt) return candidateUpdatedAt > currentUpdatedAt;

    const candidateCreatedAt = numberValue(candidate.session.createdAt);
    const currentCreatedAt = numberValue(current.session.createdAt);
    if (candidateCreatedAt !== currentCreatedAt) return candidateCreatedAt > currentCreatedAt;
    return candidate.session.id < current.session.id;
  }

  function recoveredRolloutPath(targetHome: string, threadId: string, createdAt: number): string {
    const created = new Date(Number.isFinite(createdAt) && createdAt > 0 ? createdAt : 0);
    const year = String(created.getUTCFullYear()).padStart(4, '0');
    const month = String(created.getUTCMonth() + 1).padStart(2, '0');
    const day = String(created.getUTCDate()).padStart(2, '0');
    const timestamp = created.toISOString().slice(0, 19).replaceAll(':', '-');
    return path.join(
      targetHome,
      'sessions',
      year,
      month,
      day,
      `rollout-${timestamp}-${threadId}.jsonl`,
    );
  }

  function recoveredSiblingRolloutPath(
    unreadablePath: string,
    threadId: string,
    attempt: number,
    kind: 'adopted' | 'empty-recovery' | 'preserved-empty' | 'retired-empty' | 'state-less-stage' | 'synthetic',
  ): string {
    const suffix = attempt === 0 ? '' : `-${attempt + 1}`;
    const originalName = path.basename(unreadablePath) || `rollout-${threadId}.jsonl`;
    if (kind === 'state-less-stage') {
      return path.join(
        path.dirname(unreadablePath),
        `.cindy-state-less-recovery${suffix}-${originalName}.stage`,
      );
    }
    return path.join(
      path.dirname(unreadablePath),
      `rollout-cindy-${kind}${suffix}-${originalName}`,
    );
  }

  type PublishedSyntheticRollout = PrivateRolloutPublication;

  interface FreshSyntheticPublication extends PublishedSyntheticRollout {
    contents: string;
    messageCount: number;
  }

  async function publishFreshSyntheticBeforeHandoff(
    preferredPath: string,
    targetHome: string,
    threadId: string,
    row: SqlRow,
    opts: { skipPreferred: boolean },
  ): Promise<FreshSyntheticPublication | null> {
    for (let attempt = 0; attempt < MAX_RECOVERY_PATH_ATTEMPTS; attempt += 1) {
      const messages = await readXdtMessagesByThreadId(threadId);
      if (messages.length === 0) return null;
      const contents = buildSyntheticRollout(threadId, row, messages);
      const published = await publishSyntheticRollout(
        preferredPath,
        targetHome,
        threadId,
        contents,
        opts,
      );
      if (!published) return null;

      const latestMessages = await readXdtMessagesByThreadId(threadId);
      if (latestMessages.length === 0) return null;
      const latestContents = buildSyntheticRollout(threadId, row, latestMessages);
      const latestSnapshot = readPrivateExactRolloutSnapshot(
        targetHome,
        published.path,
        latestContents,
      );
      if (latestSnapshot) {
        return {
          ...published,
          snapshot: latestSnapshot,
          contents: latestContents,
          messageCount: latestMessages.length,
        };
      }
    }
    return null;
  }

  async function publishSyntheticRollout(
    preferredPath: string,
    targetHome: string,
    threadId: string,
    contents: string,
    opts: { skipPreferred: boolean; siblingKind?: 'empty-recovery' | 'state-less-stage' },
  ): Promise<PublishedSyntheticRollout | null> {
    if (!isPathInside(targetHome, preferredPath)) return null;

    for (let attempt = 0; attempt < MAX_RECOVERY_PATH_ATTEMPTS; attempt += 1) {
      const candidate = !opts.skipPreferred && attempt === 0
        ? preferredPath
        : recoveredSiblingRolloutPath(
          preferredPath,
          threadId,
          opts.skipPreferred ? attempt : attempt - 1,
          opts.skipPreferred ? (opts.siblingKind ?? 'empty-recovery') : 'synthetic',
        );
      if (!isPathInside(targetHome, candidate)) return null;
      const candidateState = readPrivateRolloutPathState(targetHome, candidate);
      if (candidateState === 'unsafe') return null;
      if (candidateState === 'non-empty-file') {
        const snapshot = readPrivateExactRolloutSnapshot(targetHome, candidate, contents);
        if (snapshot) {
          return { path: candidate, created: false, snapshot };
        }
        continue;
      }

      if (candidateState === 'empty-file') {
        const empty = readEmptyRolloutSnapshot(candidate);
        if (!empty || !isStableEmptyRollout(empty)) return null;
        continue;
      }

      const created = await writeFileAtomicallyIfAbsent(targetHome, candidate, contents);
      const snapshot = readPrivateExactRolloutSnapshot(targetHome, candidate, contents);
      if (snapshot) return { path: candidate, created, snapshot };
      if (readPrivateRolloutPathState(targetHome, candidate) === 'unsafe') return null;
      const racedEmpty = readEmptyRolloutSnapshot(candidate);
      if (!racedEmpty || !isStableEmptyRollout(racedEmpty)) return null;
    }
    return null;
  }

  async function writeFileAtomicallyIfAbsent(
    targetHome: string,
    targetPath: string,
    contents: string,
  ): Promise<boolean> {
    if (!isPathInside(targetHome, targetPath)) return false;
    if (fs.existsSync(targetPath)) return false;
    await fsp.mkdir(path.dirname(targetPath), { recursive: true });
    const tempPath = path.join(
      path.dirname(targetPath),
      `.${path.basename(targetPath)}.${randomUUID()}.recovery-tmp`,
    );
    if (
      !isPathInside(targetHome, targetPath)
      || !isPathInside(targetHome, tempPath)
    ) return false;
    try {
      await fsp.writeFile(tempPath, contents, { encoding: 'utf-8', flag: 'wx' });
      if (
        readPrivateRolloutPathState(targetHome, tempPath) !== 'non-empty-file'
        || !isPathInside(targetHome, targetPath)
      ) return false;
      try {
        await fsp.link(tempPath, targetPath);
        return true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') return false;
        throw err;
      }
    } finally {
      if (isPathInside(targetHome, tempPath)) {
        await fsp.unlink(tempPath).catch(() => undefined);
      }
    }
  }

  function readRawThreadRow(dbPath: string, threadId: string): SqlRow | null {
    let db: Database.Database | null = null;
    try {
      db = openReadonlyDb(dbPath);
      if (!tableExists(db, 'threads')) return null;
      const row = db.prepare('SELECT * FROM threads WHERE id = ? LIMIT 1').get(threadId) as SqlRow | undefined;
      return row ?? null;
    } catch {
      return null;
    } finally {
      closeDbQuietly(db);
    }
  }

  interface SyntheticRolloutMessage {
    role: 'user' | 'assistant';
    text: string;
    createdAt: number;
  }

  async function readXdtMessagesByThreadId(threadId: string): Promise<SyntheticRolloutMessage[]> {
    return (await readBestLocalCodexRecoverySource(threadId))?.messages ?? [];
  }

  async function readXdtMessagesBySessionId(sessionId: string): Promise<SyntheticRolloutMessage[]> {
    const rows = await getDbClient().query<{ role: string; content: string | null; createdAt: number }>(`
      SELECT role, content, created_at AS createdAt
      FROM messages
      WHERE session_id = ? AND rewind_at IS NULL AND role IN ('user', 'assistant')
      ORDER BY created_at ASC, id ASC
    `, [sessionId]);
    const out: SyntheticRolloutMessage[] = [];
    for (const r of rows) {
      const text = extractXdtMessageText(r.content).trim();
      if (!text) continue;
      out.push({ role: r.role === 'assistant' ? 'assistant' : 'user', text, createdAt: numberValue(r.createdAt) });
    }
    return out;
  }

  function extractXdtMessageText(content: string | null): string {
    if (!content) return '';
    try {
      const o: unknown = JSON.parse(content);
      if (typeof o === 'string') return o;
      if (isRecord(o) && typeof o.text === 'string') return o.text;
    } catch {
    }
    return content;
  }

  function buildSyntheticRollout(threadId: string, row: SqlRow, messages: SyntheticRolloutMessage[]): string {
    const createdMs = timestampMs(row.created_at_ms, row.created_at) ?? messages[0]?.createdAt ?? 0;
    const metaIso = isoFromMs(createdMs);
    const recordedOriginator = stringValue(row.originator);
    const sessionMeta = {
      timestamp: metaIso,
      type: 'session_meta',
      payload: dropUndefined({
        session_id: threadId,
        id: threadId,
        timestamp: metaIso,
        cwd: stringValue(row.cwd) || os.homedir(),
        originator: recordedOriginator && recordedOriginator.toLowerCase() !== 'xdt-maker'
          ? recordedOriginator : 'cindy',
        cli_version: stringValue(row.cli_version) || '0.0.0',
        source: stringValue(row.source) || 'cli',
        model_provider: stringValue(row.model_provider) || null,
        base_instructions: null,
        model: stringValue(row.model) || undefined,
      }),
    };
    const lines = [JSON.stringify(sessionMeta)];
    for (const m of messages) {
      const isAsst = m.role === 'assistant';
      lines.push(JSON.stringify({
        timestamp: isoFromMs(m.createdAt),
        type: 'response_item',
        payload: {
          type: 'message',
          role: isAsst ? 'assistant' : 'user',
          content: [{ type: isAsst ? 'output_text' : 'input_text', text: m.text }],
        },
      }));
    }
    return `${lines.join('\n')}\n`;
  }

  function isoFromMs(ms: number): string {
    const n = Number.isFinite(ms) && ms > 0 ? ms : 0;
    return new Date(n).toISOString();
  }

  function dropUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
    const out: Partial<T> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v !== undefined) out[k as keyof T] = v as T[keyof T];
    }
    return out;
  }

  async function classifyCodexHistoryOversized(
    threadId: string,
    storage?: { rolloutPath?: string },
  ): Promise<CodexHistoryOversizedClass> {
    if (!threadId) return 'unknown';
    const rolloutPath = storage ? storage.rolloutPath : resolveRolloutPath(threadId);
    if (!rolloutPath) return 'unknown';
    try {
      const stats = await measureRolloutLiveTailStats(rolloutPath);
      return isOversizedLiveTailStats(stats) ? 'oversized' : 'healthy';
    } catch {
      return 'unknown';
    }
  }






  function findLatestStateDb(home: string): string | null {
    try {
      const entries = fs.readdirSync(home, { withFileTypes: true });
      const matches = entries
        .filter((entry) => entry.isFile())
        .map((entry) => {
          const m = entry.name.match(/^state_(\d+)\.sqlite$/);
          return m ? { n: Number(m[1]), file: path.join(home, entry.name) } : null;
        })
        .filter((x): x is { n: number; file: string } => !!x)
        .sort((a, b) => b.n - a.n);
      return matches[0]?.file ?? null;
    } catch {
      return null;
    }
  }

  function hasCodexSessionArtifactsSync(home: string): boolean {
    if (findLatestStateDb(home)) return true;
    if (fs.existsSync(path.join(home, 'session_index.jsonl'))) return true;
    if (fs.existsSync(path.join(home, 'sessions'))) return true;
    if (fs.existsSync(path.join(home, 'archived_sessions'))) return true;
    return false;
  }

  function getDesktopCodexHome(): string {
    ports.assertCurrent?.();
    try {
      const userData = ports.getUserDataDir();
      if (userData) return path.join(userData, 'codex-home');
    } catch {
    }

    const dirName = brandUserDataDirName(CURRENT_CINDY_REGION);
    if (process.platform === 'darwin') {
      return path.join(os.homedir(), 'Library', 'Application Support', dirName, 'codex-home');
    }
    if (process.platform === 'win32') {
      return path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), dirName, 'codex-home');
    }
    return path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config'), dirName, 'codex-home');
  }




  const sessionIndexCache = new Map<
    string,
    { mtimeMs: number; size: number; entries: Map<string, CodexSessionIndexEntry> }
  >();

  function readSessionIndex(home: string): Map<string, CodexSessionIndexEntry> {
    const indexPath = path.join(home, 'session_index.jsonl');
    let stat: fs.Stats;
    try {
      stat = fs.statSync(indexPath);
    } catch {
      sessionIndexCache.delete(home);
      return new Map();
    }
    const cached = sessionIndexCache.get(home);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.entries;
    }
    const entries = parseSessionIndexFile(indexPath, home);
    sessionIndexCache.set(home, { mtimeMs: stat.mtimeMs, size: stat.size, entries });
    return entries;
  }

  function parseSessionIndexFile(
    indexPath: string,
    home: string,
  ): Map<string, CodexSessionIndexEntry> {
    const out = new Map<string, CodexSessionIndexEntry>();
    try {
      const lines = fs.readFileSync(indexPath, 'utf-8').split(/\r?\n/);
      for (const line of lines) {
        if (!line.trim()) continue;
        let obj: unknown;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        if (!isRecord(obj)) continue;
        const id = stringValue(obj.id);
        if (!isLikelyThreadId(id)) continue;
        const customTitle = firstNonEmpty(stringValue(obj.thread_name), stringValue(obj.title), '');
        out.set(id, {
          title: customTitle || 'Codex Session',
          customTitle: customTitle || null,
          updatedAt: timestampFromAny(obj.updated_at),
        });
      }
    } catch (err) {
      log.debug('failed to read Codex session_index.jsonl', {
        home,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return out;
  }

  function readProjectlessThreadIds(home: string): Set<string> {
    const statePath = path.join(home, '.codex-global-state.json');
    try {
      if (!fs.existsSync(statePath)) return new Set();
      const raw = JSON.parse(fs.readFileSync(statePath, 'utf-8')) as unknown;
      if (!isRecord(raw)) return new Set();
      const ids = raw['projectless-thread-ids'];
      if (!Array.isArray(ids)) return new Set();
      return new Set(ids.filter((id): id is string => typeof id === 'string' && isLikelyThreadId(id)));
    } catch (err) {
      log.debug('failed to read Codex projectless thread ids', {
        home,
        error: err instanceof Error ? err.message : String(err),
      });
      return new Set();
    }
  }

  async function appendSessionIndexEntry(home: string, thread: CodexThreadSummary, assertCurrent?: () => void, bind = (file: string) => file): Promise<void> {
    const indexPath = bind(path.join(home, 'session_index.jsonl'));
    try {
      await fsp.mkdir(path.dirname(indexPath), { recursive: true });
      assertCurrent?.();
      await fsp.appendFile(
        indexPath,
        `${JSON.stringify({
          id: thread.threadId,
          thread_name: thread.title,
          updated_at: new Date(thread.updatedAt).toISOString(),
        })}\n`,
        'utf-8',
      );
    } catch (err) {
      assertCurrent?.();
      log.debug('failed to append Codex session_index.jsonl', {
        home,
        threadId: thread.threadId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  function isCindyRolloutArtifactFileName(name: string): boolean {
    return name.startsWith('rollout-cindy-')
      || name.startsWith('.cindy-state-less-recovery');
  }

  async function rolloutPaths(home: string, threadId?: string, includeArtifacts = false, requirePrivateDirectories = false): Promise<string[]> {
    const files: string[] = [];
    const visit = async (dir: string, depth: number): Promise<void> => {
      if (depth > 6) return;
      let entries: fs.Dirent[];
      try {
        if (requirePrivateDirectories && (!(await fsp.lstat(dir, { bigint: true })).isDirectory() || !isPathInside(home, dir))) {
          throw new Error('Unsafe indexed Codex history directory');
        }
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch (error) {
        if (requirePrivateDirectories && (depth !== 0 || (error as NodeJS.ErrnoException).code !== 'ENOENT')) throw error;
        return;
      }
      for (const entry of entries) {
        if (requirePrivateDirectories && entry.isSymbolicLink()) {
          throw new Error('Unsafe indexed Codex history entry');
        }
        if (entry.isDirectory()) await visit(path.join(dir, entry.name), depth + 1);
        else if (entry.isFile() && entry.name.includes('rollout-')
          && (entry.name.endsWith('.jsonl') || (!threadId && entry.name.endsWith('.jsonl.zst')))
          && (includeArtifacts || !isCindyRolloutArtifactFileName(entry.name))
          && (!threadId || threadIdFromRolloutPath(entry.name) === threadId)) {
          files.push(path.join(dir, entry.name));
        }
      }
    };
    await visit(path.join(home, 'sessions'), 0);
    await visit(path.join(home, 'archived_sessions'), 0);
    return files;
  }

  async function findRolloutAsync(home: string, threadId: string): Promise<CodexThreadSummary | null> {
    let newest: { file: string; mtime: number } | undefined;
    for (const file of await rolloutPaths(home, threadId)) {
      try {
        const mtime = (await fsp.stat(file)).mtimeMs;
        if (!newest || mtime > newest.mtime) newest = { file, mtime };
      } catch {}
    }
    return newest ? normalizeRolloutFile(home, newest.file, readSessionIndex(home)) : null;
  }

  async function findExternalThreadAsync(threadId: string, sourceHome?: string): Promise<CodexThreadSummary | null> {
    if (sourceHome) {
      return findThreadByIdInDatabase(sourceHome, threadId) ?? await findRolloutAsync(sourceHome, threadId);
    }
    let best: CodexThreadSummary | null = null;
    for (const home of discoverExternalCodexHomesSync()) {
      const found = findThreadByIdInDatabase(home, threadId) ?? await findRolloutAsync(home, threadId);
      if (found && (!best || best.updatedAt < found.updatedAt)) best = found;
    }
    return best;
  }

  function collectRolloutFiles(
    home: string,
    includeCindyArtifacts = false,
    includeCompressed = false,
    onlyThreadId?: string,
  ): string[] {
    const roots = [path.join(home, 'sessions'), path.join(home, 'archived_sessions')];
    const files: Array<{ file: string; mtime: number }> = [];
    const visit = (dir: string, depth: number) => {
      if (depth > 6) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          visit(full, depth + 1);
        } else if (
          entry.isFile()
          && (entry.name.endsWith('.jsonl') || (includeCompressed && entry.name.endsWith('.jsonl.zst')))
          && entry.name.includes('rollout-')
          && (includeCindyArtifacts || !isCindyRolloutArtifactFileName(entry.name))
          && (!onlyThreadId || threadIdFromRolloutPath(entry.name) === onlyThreadId)
        ) {
          try {
            files.push({ file: full, mtime: fs.statSync(full).mtimeMs });
          } catch {
          }
        }
      }
    };
    for (const root of roots) visit(root, 0);
    return files.sort((a, b) => b.mtime - a.mtime).map((x) => x.file);
  }


  function normalizeRolloutFile(
    home: string,
    file: string,
    index: Map<string, CodexSessionIndexEntry>,
    projectlessThreadIds: ReadonlySet<string> = readProjectlessThreadIds(home),
  ): CodexThreadSummary | null {
    const row = readRolloutThreadRow(file, index);
    if (!row || !isTopLevelThreadRow(row)) return null;
    return normalizeThreadRow(home, null, row, projectlessThreadIds, index);
  }

  function readRolloutThreadRow(
    file: string,
    index: Map<string, CodexSessionIndexEntry>,
  ): SqlRow | null {
    return rolloutThreadRowFromFirstLine(file, readFirstLineSync(file), index);
  }

  function rolloutThreadRowFromFirstLine(
    file: string,
    line: string | null,
    index: Map<string, CodexSessionIndexEntry>,
    fallbackMtime?: number,
  ): SqlRow | null {
    if (!line) return null;
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      return null;
    }
    if (!isRecord(obj) || obj.type !== 'session_meta' || !isRecord(obj.payload)) return null;
    const payload = obj.payload;
    const threadId = stringValue(payload.id) || threadIdFromRolloutPath(file);
    if (!isLikelyThreadId(threadId)) return null;
    return {
      id: threadId,
      rollout_path: file,
      created_at: stringValue(payload.timestamp) || stringValue(obj.timestamp),
      updated_at: index.get(threadId)?.updatedAt ?? fallbackMtime ?? safeStatMtime(file),
      source: stringValue(payload.source),
      originator: stringValue(payload.originator),
      thread_source: stringValue(payload.thread_source),
      cwd: stringValue(payload.cwd),
      title: index.get(threadId)?.title ?? '',
      model: stringValue(payload.model),
      reasoning_effort: stringValue(payload.reasoning_effort),
      approval_mode: stringValue(payload.approval_mode),
      archived: isArchivedRolloutPath(file) ? 1 : 0,
    };
  }

  function readFirstLineSync(file: string): string | null {
    let fd: number | null = null;
    try {
      fd = fs.openSync(file, 'r');
      const chunks: Buffer[] = [];
      const buf = Buffer.allocUnsafe(64 * 1024);
      let total = 0;
      while (total < 2 * 1024 * 1024) {
        const n = fs.readSync(fd, buf, 0, buf.length, null);
        if (n <= 0) break;
        const newline = buf.subarray(0, n).indexOf(10);
        if (newline >= 0) {
          chunks.push(Buffer.from(buf.subarray(0, newline)));
          return Buffer.concat(chunks).toString('utf-8');
        }
        chunks.push(Buffer.from(buf.subarray(0, n)));
        total += n;
      }
      return chunks.length > 0 ? Buffer.concat(chunks).toString('utf-8') : null;
    } catch {
      return null;
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
        }
      }
    }
  }

  async function readFirstLineAsync(file: string): Promise<string | null> {
    if (isZstdRollout(file)) {
      const stream = createRolloutReadStream(file);
      const chunks: Buffer[] = [];
      let total = 0;
      try {
        for await (const value of stream) {
          const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
          const newline = chunk.indexOf(10);
          if (newline >= 0) {
            chunks.push(Buffer.from(chunk.subarray(0, newline)));
            return Buffer.concat(chunks).toString('utf-8');
          }
          chunks.push(chunk);
          total += chunk.length;
          if (total >= 2 * 1024 * 1024) break;
        }
        return chunks.length > 0 ? Buffer.concat(chunks).toString('utf-8') : null;
      } catch {
        return null;
      } finally {
        stream.destroy();
      }
    }
    let fh: Awaited<ReturnType<typeof fsp.open>> | null = null;
    try {
      fh = await fsp.open(file, 'r');
      const chunks: Buffer[] = [];
      const buf = Buffer.allocUnsafe(64 * 1024);
      let total = 0;
      let position = 0;
      while (total < 2 * 1024 * 1024) {
        const { bytesRead } = await fh.read(buf, 0, buf.length, position);
        if (bytesRead <= 0) break;
        position += bytesRead;
        const newline = buf.subarray(0, bytesRead).indexOf(10);
        if (newline >= 0) {
          chunks.push(Buffer.from(buf.subarray(0, newline)));
          return Buffer.concat(chunks).toString('utf-8');
        }
        chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
        total += bytesRead;
      }
      return chunks.length > 0 ? Buffer.concat(chunks).toString('utf-8') : null;
    } catch {
      return null;
    } finally {
      await fh?.close().catch(() => undefined);
    }
  }

  function threadIdFromRolloutPath(file: string): string {
    const m = path.basename(file).match(/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.jsonl$/);
    return m?.[1] ?? '';
  }

  function isCanonicalCodexRolloutPath(file: string, threadId: string): boolean {
    return threadIdFromRolloutPath(file) === threadId
      && /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-[0-9a-fA-F-]{36}\.jsonl$/
        .test(path.basename(file));
  }

  interface InterruptedEmptyPreservation {
    preservedPath: string;
    canonicalPath: string;
  }

  function collectInterruptedEmptyPreservations(
    home: string,
    threadId: string,
  ): InterruptedEmptyPreservation[] {
    const roots = [path.join(home, 'sessions'), path.join(home, 'archived_sessions')];
    const found: InterruptedEmptyPreservation[] = [];
    const visit = (dir: string, depth: number): void => {
      if (depth > 6) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const candidate = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          visit(candidate, depth + 1);
          continue;
        }
        const match = entry.name.match(
          /^rollout-cindy-preserved-empty(?:-\d+)?-(rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-[0-9a-fA-F-]{36}\.jsonl)$/,
        );
        if (!match) continue;
        const canonicalPath = path.join(dir, match[1]);
        if (!isCanonicalCodexRolloutPath(canonicalPath, threadId)) continue;
        found.push({ preservedPath: candidate, canonicalPath });
      }
    };
    for (const root of roots) visit(root, 0);
    return found;
  }

  function observePendingInterruptedEmptyPreservations(
    targetHome: string,
    threadId: string,
  ): (() => void) | undefined {
    const pending: Array<{ path: string; snapshot: EmptyRolloutSnapshot }> = [];
    for (const preservation of collectInterruptedEmptyPreservations(targetHome, threadId)) {
      if (readPrivateRolloutPathState(targetHome, preservation.canonicalPath) !== 'missing') {
        continue;
      }
      const snapshot = readRegularEmptyRolloutSnapshot(preservation.preservedPath);
      if (!snapshot) {
        throw resumePreparationBlocked(
          threadId,
          'an interrupted preserved rollout changed before recovery planning',
        );
      }
      pending.push({ path: preservation.preservedPath, snapshot });
    }
    if (pending.length === 0) return undefined;
    return () => {
      for (const candidate of pending) {
        if (!regularEmptyRolloutStillMatches(candidate.path, candidate.snapshot)) {
          throw resumePreparationBlocked(
            threadId,
            'an interrupted preserved rollout changed before canonical handoff',
          );
        }
      }
    };
  }

  function collectInterruptedCanonicalRetirements(
    home: string,
    threadId: string,
  ): InterruptedEmptyPreservation[] {
    const roots = [path.join(home, 'sessions'), path.join(home, 'archived_sessions')];
    const found: InterruptedEmptyPreservation[] = [];
    const visit = (dir: string, depth: number): void => {
      if (depth > 6) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const candidate = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          visit(candidate, depth + 1);
          continue;
        }
        const match = entry.name.match(
          /^rollout-cindy-retired-empty(?:-\d+)?-(rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-[0-9a-fA-F-]{36}\.jsonl)$/,
        );
        if (!match) continue;
        const canonicalPath = path.join(dir, match[1]);
        if (!isCanonicalCodexRolloutPath(canonicalPath, threadId)) continue;
        found.push({ preservedPath: candidate, canonicalPath });
      }
    };
    for (const root of roots) visit(root, 0);
    return found;
  }

  function reconcileInterruptedCanonicalRetirements(
    targetHome: string,
    threadId: string,
    canonicalSet: { empties: CanonicalEmptyObservation[]; nonEmpty: string[] },
  ): { empties: CanonicalEmptyObservation[]; nonEmpty: string[] } {
    if (canonicalSet.nonEmpty.length <= 1) return canonicalSet;
    const retirements = collectInterruptedCanonicalRetirements(targetHome, threadId);
    const checkpointByCanonical = new Map<string, string>();
    for (const canonicalPath of canonicalSet.nonEmpty) {
      const checkpoint = retirements.find((candidate) => (
        samePath(candidate.canonicalPath, canonicalPath)
        && readPrivateRolloutPathState(targetHome, candidate.preservedPath) === 'non-empty-file'
        && sameRegularFileIdentity(candidate.preservedPath, canonicalPath)
      ));
      if (checkpoint) checkpointByCanonical.set(canonicalPath, checkpoint.preservedPath);
    }
    const establishedWinners = canonicalSet.nonEmpty.filter(
      (canonicalPath) => !checkpointByCanonical.has(canonicalPath),
    );
    if (establishedWinners.length !== 1) return canonicalSet;
    const establishedWinner = establishedWinners[0];

    for (const [canonicalPath, checkpointPath] of checkpointByCanonical) {
      if (
        readPrivateRolloutPathState(targetHome, canonicalPath) !== 'non-empty-file'
        || readPrivateRolloutPathState(targetHome, checkpointPath) !== 'non-empty-file'
        || !sameRegularFileIdentity(canonicalPath, checkpointPath)
      ) {
        throw resumePreparationBlocked(threadId, 'an interrupted canonical retirement changed');
      }
      try {
        fs.unlinkSync(canonicalPath);
      } catch (error) {
        throw resumePreparationBlocked(
          threadId,
          `an interrupted canonical could not be retired (${(error as NodeJS.ErrnoException).code ?? 'unknown'})`,
        );
      }
    }

    const converged = observeCurrentHomeCanonicalRollouts(targetHome, threadId);
    if (
      converged.nonEmpty.length !== 1
      || !samePath(converged.nonEmpty[0], establishedWinner)
    ) {
      throw resumePreparationBlocked(threadId, 'interrupted canonical retirement did not converge');
    }
    log.info('completed interrupted canonical rollout retirement', {
      threadId,
      retainedRolloutPath: establishedWinner,
      retiredRolloutPaths: [...checkpointByCanonical.keys()],
    });
    return converged;
  }

  function restoreInterruptedNativeCanonicalWithoutState(
    targetHome: string,
    threadId: string,
    opts: { requireAllNativePrecursorsConverged?: boolean } = {},
  ): string | null {
    let canonicalSet = observeCurrentHomeCanonicalRollouts(targetHome, threadId);
    canonicalSet = reconcileInterruptedCanonicalRetirements(targetHome, threadId, canonicalSet);
    if (canonicalSet.empties.some((candidate) => !isStableEmptyRollout(candidate.snapshot))) {
      throw resumePreparationBlocked(threadId, 'private rollout may still be materializing');
    }
    if (canonicalSet.nonEmpty.length > 1) {
      throw resumePreparationBlocked(threadId, 'multiple private canonical rollouts conflict');
    }
    if (canonicalSet.nonEmpty.length === 1) {
      const existingWinner = canonicalSet.nonEmpty[0];
      if (opts.requireAllNativePrecursorsConverged) {
        for (const preservation of collectInterruptedEmptyPreservations(targetHome, threadId)) {
          if (readPrivateRolloutPathState(targetHome, preservation.preservedPath) !== 'non-empty-file') {
            continue;
          }
          if (
            !samePath(preservation.canonicalPath, existingWinner)
            || !sameRegularFileIdentity(preservation.preservedPath, existingWinner)
          ) {
            throw resumePreparationBlocked(
              threadId,
              'multiple native private rollouts conflict before state handoff',
            );
          }
        }
      }
      preserveStableCanonicalEmptiesBesideWinner(
        threadId,
        targetHome,
        canonicalSet.empties,
      );
      const converged = observeCurrentHomeCanonicalRollouts(targetHome, threadId);
      if (
        converged.empties.length > 0
        || converged.nonEmpty.length !== 1
        || !samePath(converged.nonEmpty[0], existingWinner)
      ) {
        throw resumePreparationBlocked(threadId, 'the private canonical winner changed during handoff');
      }
      return existingWinner;
    }

    let nativeWinner: InterruptedEmptyPreservation | null = null;
    for (const preservation of collectInterruptedEmptyPreservations(targetHome, threadId)) {
      const canonicalState = readPrivateRolloutPathState(targetHome, preservation.canonicalPath);
      if (canonicalState === 'non-empty-file') continue;
      const preservedState = readPrivateRolloutPathState(targetHome, preservation.preservedPath);
      if (preservedState === 'empty-file') continue;
      if (preservedState !== 'non-empty-file') {
        throw resumePreparationBlocked(threadId, 'an interrupted preserved rollout became unsafe');
      }
      if (canonicalState !== 'missing') {
        throw resumePreparationBlocked(
          threadId,
          'an interrupted native rollout conflicts with the canonical path',
        );
      }
      if (nativeWinner) {
        if (
          !samePath(nativeWinner.canonicalPath, preservation.canonicalPath)
          || !sameRegularFileIdentity(nativeWinner.preservedPath, preservation.preservedPath)
        ) {
          throw resumePreparationBlocked(threadId, 'multiple interrupted native rollouts conflict');
        }
        continue;
      }
      nativeWinner = preservation;
    }
    if (!nativeWinner) return null;
    preserveStableCanonicalEmptiesBesideWinner(
      threadId,
      targetHome,
      canonicalSet.empties,
    );
    const restored = restorePreservedCanonical(
      threadId,
      targetHome,
      nativeWinner.preservedPath,
      nativeWinner.canonicalPath,
    );
    const restoredSet = observeCurrentHomeCanonicalRollouts(targetHome, threadId);
    if (
      restoredSet.empties.length > 0
      || restoredSet.nonEmpty.length !== 1
      || !samePath(restoredSet.nonEmpty[0], restored)
    ) {
      throw resumePreparationBlocked(threadId, 'interrupted native recovery did not converge');
    }
    log.info('restored native Codex rollout after interrupted state-less recovery', {
      threadId,
      preservedRolloutPath: nativeWinner.preservedPath,
      restoredRolloutPath: restored,
    });
    return restored;
  }

  interface CanonicalEmptyObservation {
    path: string;
    snapshot: EmptyRolloutSnapshot;
  }

  function observeCurrentHomeCanonicalRollouts(
    targetHome: string,
    threadId: string,
  ): { empties: CanonicalEmptyObservation[]; nonEmpty: string[] } {
    const empties: CanonicalEmptyObservation[] = [];
    const nonEmpty: string[] = [];
    const candidates = collectNamedRolloutPaths(targetHome, threadId)
      .filter((candidate) => isCanonicalCodexRolloutPath(candidate, threadId))
      .sort();
    for (const candidate of candidates) {
      const state = readPrivateRolloutPathState(targetHome, candidate);
      if (state === 'non-empty-file') {
        nonEmpty.push(candidate);
        continue;
      }
      if (state === 'empty-file') {
        const snapshot = readEmptyRolloutSnapshot(candidate);
        if (!snapshot) {
          throw resumePreparationBlocked(threadId, 'a private canonical rollout changed during discovery');
        }
        empties.push({ path: candidate, snapshot });
        continue;
      }
      throw resumePreparationBlocked(threadId, 'a private canonical rollout crossed its safe boundary');
    }
    return { empties, nonEmpty };
  }

  function createCanonicalNamespaceGuard(
    threadId: string,
    targetHome: string,
    retainedEmpties: readonly CanonicalEmptyObservation[],
  ): () => void {
    return () => {
      const current = observeCurrentHomeCanonicalRollouts(targetHome, threadId);
      const matchesPlan = current.nonEmpty.length === 0
        && current.empties.length === retainedEmpties.length
        && retainedEmpties.every((expected) => current.empties.some((candidate) => (
          samePath(candidate.path, expected.path)
          && emptyRolloutStillMatches(candidate.path, expected.snapshot)
        )));
      if (!matchesPlan) {
        throw resumePreparationBlocked(
          threadId,
          'the private canonical rollout namespace changed during recovery handoff',
        );
      }
    };
  }

  function assertNoUnexpectedCanonicalRollouts(
    threadId: string,
    targetHome: string,
    allowedPaths: readonly string[],
  ): void {
    const current = observeCurrentHomeCanonicalRollouts(targetHome, threadId);
    const unexpected = [
      ...current.empties.map((candidate) => candidate.path),
      ...current.nonEmpty,
    ].find((candidate) => !allowedPaths.some((allowed) => samePath(candidate, allowed)));
    if (unexpected) {
      throw resumePreparationBlocked(
        threadId,
        'the private canonical rollout namespace changed during recovery handoff',
      );
    }
  }

  function preserveStableCanonicalEmptiesBesideWinner(
    threadId: string,
    targetHome: string,
    empties: readonly CanonicalEmptyObservation[],
  ): void {
    for (const empty of empties) {
      const preservation = preserveStableEmptyCanonical(
        threadId,
        targetHome,
        empty.path,
        empty.snapshot,
        { preserveLateNativeAsArtifact: true },
      );
      if (preservation.kind === 'native-winner') {
        throw resumePreparationBlocked(
          threadId,
          'a private empty canonical materialized beside another winner',
        );
      }
    }
  }

  function preserveAdditionalCanonicalEmptiesBeforeHandoff(
    threadId: string,
    targetHome: string,
    empties: readonly CanonicalEmptyObservation[],
  ): (() => void) | undefined {
    if (empties.some((candidate) => !isStableEmptyRollout(candidate.snapshot))) {
      throw resumePreparationBlocked(threadId, 'private rollout may still be materializing');
    }
    const preserved: Array<{ path: string; snapshot: EmptyRolloutSnapshot }> = [];
    for (const empty of empties) {
      const preservation = preserveStableEmptyCanonical(
        threadId,
        targetHome,
        empty.path,
        empty.snapshot,
      );
      if (preservation.kind === 'native-winner') {
        throw resumePreparationBlocked(
          threadId,
          'an additional private empty canonical materialized before handoff',
        );
      }
      const snapshot = readRegularEmptyRolloutSnapshot(preservation.path);
      if (!snapshot) {
        throw resumePreparationBlocked(
          threadId,
          'an additional private empty canonical changed before handoff',
        );
      }
      preserved.push({ path: preservation.path, snapshot });
    }
    if (preserved.length === 0) return undefined;
    return () => {
      for (const candidate of preserved) {
        if (!regularEmptyRolloutStillMatches(candidate.path, candidate.snapshot)) {
          throw resumePreparationBlocked(
            threadId,
            'an additional private rollout changed before canonical handoff',
          );
        }
      }
    };
  }

  function combineHandoffGuards(
    ...guards: Array<(() => void) | undefined>
  ): (() => void) | undefined {
    const active = guards.filter((guard): guard is () => void => !!guard);
    if (active.length === 0) return undefined;
    return () => {
      for (const guard of active) guard();
    };
  }

  function isArchivedRolloutPath(file: string): boolean {
    return file.includes(`${path.sep}archived_sessions${path.sep}`);
  }

  function safeStatMtime(file: string): number {
    try {
      return fs.statSync(file).mtimeMs;
    } catch {
      return Date.now();
    }
  }

  function findExternalThreadById(threadId: string, sourceHome?: string): CodexThreadSummary | null {
    if (sourceHome) return findThreadByIdInHome(sourceHome, threadId);
    const homes = discoverExternalCodexHomesSync();
    let best: CodexThreadSummary | null = null;
    for (const home of homes) {
      const found = findThreadByIdInHome(home, threadId);
      if (found && (!best || best.updatedAt < found.updatedAt)) best = found;
    }
    return best;
  }

  interface ExternalEmptyObservation {
    path: string;
    snapshot: EmptyRolloutSnapshot;
  }

  function collectNamedRolloutPaths(home: string, threadId: string): string[] {
    const roots = [path.join(home, 'sessions'), path.join(home, 'archived_sessions')];
    const found: string[] = [];
    const visit = (dir: string, depth: number): void => {
      if (depth > 6) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const candidate = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          visit(candidate, depth + 1);
        } else if (
          entry.name.endsWith('.jsonl')
          && entry.name.includes('rollout-')
          && !isCindyRolloutArtifactFileName(entry.name)
          && threadIdFromRolloutPath(candidate) === threadId
        ) {
          found.push(candidate);
        }
      }
    };
    for (const root of roots) visit(root, 0);
    return found;
  }

  function observeUnindexedExternalEmptyRolloutsById(
    threadId: string,
  ): ExternalEmptyObservation[] {
    const observations: ExternalEmptyObservation[] = [];
    for (const home of discoverExternalCodexHomesSync()) {
      for (const candidate of collectNamedRolloutPaths(home, threadId)) {
        const snapshot = readRegularEmptyRolloutSnapshot(candidate);
        if (!snapshot) {
          throw resumePreparationBlocked(
            threadId,
            'an external rollout changed during recovery discovery',
          );
        }
        observations.push({ path: candidate, snapshot });
      }
    }
    return observations;
  }

  function assertExternalEmptyObservationsUnchanged(
    threadId: string,
    observations: readonly ExternalEmptyObservation[],
  ): void {
    for (const observation of observations) {
      if (!regularEmptyRolloutStillMatches(observation.path, observation.snapshot)) {
        throw resumePreparationBlocked(
          threadId,
          'an external rollout changed before private recovery handoff',
        );
      }
    }
  }

  function findThreadByIdInHome(home: string, threadId: string): CodexThreadSummary | null {
    return findThreadByIdInDatabase(home, threadId) ?? findExternalThreadByIdFromRollouts(home, threadId);
  }

  function findThreadByIdInDatabase(home: string, threadId: string): CodexThreadSummary | null {
    const dbPath = findLatestStateDb(home);
    const projectlessThreadIds = readProjectlessThreadIds(home);
    if (!dbPath) return null;
    let db: Database.Database | null = null;
    try {
      db = openReadonlyDb(dbPath);
      if (!tableExists(db, 'threads')) return null;
      const row = db.prepare('SELECT * FROM threads WHERE id = ? LIMIT 1').get(threadId) as SqlRow | undefined;
      if (!row || !isTopLevelThreadRow(row)) return null;
      return normalizeThreadRow(home, dbPath, row, projectlessThreadIds, readSessionIndex(home));
    } catch {
      return null;
    } finally {
      closeDbQuietly(db);
    }
  }

  function findExternalThreadByIdFromRollouts(home: string, threadId: string): CodexThreadSummary | null {
    const index = readSessionIndex(home);
    const projectlessThreadIds = readProjectlessThreadIds(home);
    const file = collectRolloutFiles(home, false, false, threadId)[0];
    if (!file) return null;
    return normalizeRolloutFile(home, file, index, projectlessThreadIds);
  }

  function discoverExternalCodexHomesSync(): string[] {
    const targetHome = getDesktopCodexHome();
    const candidates = externalCodexHomeCandidates(targetHome);

    const targetReal = safeRealpathSync(targetHome);
    const seen = new Set<string>();
    const out: string[] = [];
    for (const candidate of candidates) {
      const real = safeRealpathSync(candidate);
      if (!real || real === targetReal || seen.has(real) || !hasCodexSessionArtifactsSync(real)) continue;
      seen.add(real);
      out.push(real);
    }
    return out;
  }

  function externalCodexHomeCandidates(targetHome: string): Set<string> {
    const candidates = new Set<string>();
    const add = (p: string | undefined) => {
      if (p) candidates.add(path.resolve(p));
    };

    add(process.env.CODEX_HOME);
    add(path.join(os.homedir(), '.codex'));

    for (const legacyHome of legacyBrandedCodexHomes(targetHome)) add(legacyHome);

    if (process.platform === 'darwin') {
      const appSupport = path.join(os.homedir(), 'Library', 'Application Support');
      add(path.join(appSupport, 'Codex', 'codex-home'));
      add(path.join(appSupport, 'Codex'));
    } else if (process.platform === 'win32') {
      const appData = process.env.APPDATA;
      add(appData ? path.join(appData, 'Codex', 'codex-home') : undefined);
      add(appData ? path.join(appData, 'Codex') : undefined);
    } else {
      add(path.join(os.homedir(), '.config', 'codex'));
    }
    return candidates;
  }

  function safeRealpathSync(p: string): string | null {
    try {
      return fs.realpathSync(p);
    } catch {
      return null;
    }
  }

  function isTopLevelThreadRow(row: SqlRow): boolean {
    if (!stringValue(row.id)) return false;
    return threadRejectionReason(row) === null;
  }

  function threadRejectionReason(row: SqlRow): 'thread-source' | 'internal-source' | null {
    const threadSource = stringValue(row.thread_source).trim();
    if (threadSource && threadSource !== 'user') return 'thread-source';
    if (isInternalCodexSource(row)) return 'internal-source';
    return null;
  }


  function isInternalCodexSource(row: SqlRow): boolean {
    const source = stringValue(row.source).trim();
    const originator = stringValue(row.originator).trim();
    return isInternalSourceValue(source) || isInternalSourceValue(originator);
  }

  function isInternalSourceValue(value: string): boolean {
    if (!value) return false;
    const normalized = value.trim().toLowerCase();
    if (normalized === 'exec' || normalized === 'codex_exec' || normalized === 'subagent') return true;
    if (!normalized.startsWith('{') && !normalized.startsWith('[')) return false;
    return jsonContainsInternalSource(value);
  }

  function jsonContainsInternalSource(value: string): boolean {
    try {
      return unknownContainsInternalSource(JSON.parse(value));
    } catch {
      return value.includes('"subagent"') || value.includes('"codex_exec"') || value.includes('"exec"');
    }
  }

  function unknownContainsInternalSource(value: unknown): boolean {
    if (typeof value === 'string') return isInternalSourceValue(value);
    if (Array.isArray(value)) return value.some(unknownContainsInternalSource);
    if (!isRecord(value)) return false;
    return Object.entries(value).some(([key, nested]) => (
      isInternalSourceValue(key) || unknownContainsInternalSource(nested)
    ));
  }

  function normalizeThreadRow(
    home: string,
    dbPath: string | null,
    row: SqlRow,
    projectlessThreadIds: ReadonlySet<string>,
    index?: ReadonlyMap<string, CodexSessionIndexEntry>,
  ): CodexThreadSummary | null {
    const threadId = stringValue(row.id);
    if (!isLikelyThreadId(threadId)) return null;
    const indexEntry = index?.get(threadId);
    const archived = numberValue(row.archived) === 1;
    const baseUpdatedAt = timestampMs(row.updated_at_ms, row.updated_at) ?? Date.now();
    const archivedAt = timestampFromAny(row.archived_at);
    const rowUpdatedAt = archived && archivedAt ? Math.max(baseUpdatedAt, archivedAt) : baseUpdatedAt;
    const updatedAt = indexEntry?.updatedAt
      ? Math.max(rowUpdatedAt, indexEntry.updatedAt)
      : rowUpdatedAt;
    const createdAt = timestampMs(row.created_at_ms, row.created_at) ?? updatedAt;
    const cwd = stringValue(row.cwd) || os.homedir();
    const rolloutPath = stringValue(row.rollout_path);
    const title = firstNonEmpty(
      indexEntry?.customTitle ?? '',
      stringValue(row.title),
      stringValue(row.preview),
      stringValue(row.first_user_message).split(/\r?\n/)[0],
      'Codex Session',
    );
    return {
      threadId,
      sourceHome: home,
      sourceDbPath: dbPath,
      rolloutPath,
      title,
      cwd,
      workspaceKind: projectlessThreadIds.has(threadId) ? 'dialogue' : 'project',
      model: stringValue(row.model) || 'gpt-5.4-mini',
      effort: normalizeEffort(stringValue(row.reasoning_effort)),
      permissionMode: normalizeApprovalMode(stringValue(row.approval_mode)),
      tokensUsed: numberValue(row.tokens_used),
      createdAt,
      updatedAt,
      archived,
    };
  }


  interface CopyThreadStateOptions {
    replaceExisting?: boolean;
    rolloutPathOverride?: string;
    validateBeforeCopy?: () => boolean;
    validateAfterCopy?: () => boolean;
  }

  function copyThreadStateToTarget(
    thread: CodexThreadSummary,
    targetDbPath: string,
    opts: CopyThreadStateOptions = {},
  ): boolean {
    if (!thread.sourceDbPath || samePath(thread.sourceDbPath, targetDbPath)) return false;
    let source: Database.Database | null = null;
    let target: Database.Database | null = null;
    try {
      source = openReadonlyDb(thread.sourceDbPath);
      target = createBetterSqliteDatabase(targetDbPath);
      target.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
      if (!tableExists(source, 'threads') || !tableExists(target, 'threads')) return false;
      const sourceDb = source;
      const targetDb = target;
      const copy = targetDb.transaction(() => {
        const existing = targetDb
          .prepare('SELECT id FROM threads WHERE id = ? LIMIT 1')
          .get(thread.threadId);
        if (existing && !opts.replaceExisting) return false;
        if (opts.validateBeforeCopy && !opts.validateBeforeCopy()) {
          throw new Error('rollout handoff validation failed before state copy');
        }
        if (opts.replaceExisting) {
          upsertRowsByColumn(sourceDb, targetDb, 'threads', 'id', thread.threadId, {
            ...(opts.rolloutPathOverride ? { rollout_path: opts.rolloutPathOverride } : {}),
          });
          replaceRowsByColumn(sourceDb, targetDb, 'thread_dynamic_tools', 'thread_id', thread.threadId);
          replaceRowsByColumn(sourceDb, targetDb, 'thread_spawn_edges', 'parent_thread_id', thread.threadId);
        } else {
          copyRowsByColumn(sourceDb, targetDb, 'threads', 'id', thread.threadId, {
            ...(opts.rolloutPathOverride ? { rollout_path: opts.rolloutPathOverride } : {}),
          });
          copyRowsByColumn(sourceDb, targetDb, 'thread_dynamic_tools', 'thread_id', thread.threadId);
          copyRowsByColumn(sourceDb, targetDb, 'thread_spawn_edges', 'parent_thread_id', thread.threadId);
        }
        if (opts.validateAfterCopy && !opts.validateAfterCopy()) {
          throw new Error('rollout handoff validation failed after state copy');
        }
        return true;
      });
      return copy.immediate();
    } catch (err) {
      if (err instanceof CodexResumePreparationBlockedError) throw err;
      log.warn('failed to copy Codex thread state', {
        threadId: thread.threadId,
        targetDbPath,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    } finally {
      closeDbQuietly(source);
      closeDbQuietly(target);
    }
  }

  function copyRowsByColumn(
    source: Database.Database,
    target: Database.Database,
    table: string,
    whereColumn: string,
    whereValue: string,
    overrides: Record<string, SqlScalar> = {},
  ): void {
    if (!tableExists(source, table) || !tableExists(target, table)) return;
    const commonColumns = intersectColumns(getTableColumns(source, table), getTableColumns(target, table));
    if (commonColumns.length === 0 || !commonColumns.includes(whereColumn)) return;
    const colsSql = commonColumns.map(quoteIdent).join(', ');
    const rows = source.prepare(`SELECT ${colsSql} FROM ${quoteIdent(table)} WHERE ${quoteIdent(whereColumn)} = ?`).all(whereValue) as SqlRow[];
    if (rows.length === 0) return;
    const placeholders = commonColumns.map((c) => `@${c}`).join(', ');
    const insert = target.prepare(`INSERT OR IGNORE INTO ${quoteIdent(table)} (${colsSql}) VALUES (${placeholders})`);
    for (const row of rows) insert.run({ ...row, ...overrides });
  }

  function upsertRowsByColumn(
    source: Database.Database,
    target: Database.Database,
    table: string,
    whereColumn: string,
    whereValue: string,
    overrides: Record<string, SqlScalar> = {},
  ): void {
    if (!tableExists(source, table) || !tableExists(target, table)) return;
    const commonColumns = intersectColumns(getTableColumns(source, table), getTableColumns(target, table));
    if (commonColumns.length === 0 || !commonColumns.includes(whereColumn)) return;
    const colsSql = commonColumns.map(quoteIdent).join(', ');
    const rows = source.prepare(`SELECT ${colsSql} FROM ${quoteIdent(table)} WHERE ${quoteIdent(whereColumn)} = ?`).all(whereValue) as SqlRow[];
    if (rows.length === 0) return;
    const placeholders = commonColumns.map((c) => `@${c}`).join(', ');
    const assignments = commonColumns
      .filter((c) => c !== whereColumn)
      .map((c) => `${quoteIdent(c)} = excluded.${quoteIdent(c)}`)
      .join(', ');
    const insert = target.prepare(`
      INSERT INTO ${quoteIdent(table)} (${colsSql})
      VALUES (${placeholders})
      ON CONFLICT(${quoteIdent(whereColumn)}) DO UPDATE SET ${assignments}
    `);
    for (const row of rows) insert.run({ ...row, ...overrides });
  }

  function replaceRowsByColumn(
    source: Database.Database,
    target: Database.Database,
    table: string,
    whereColumn: string,
    whereValue: string,
  ): void {
    if (!tableExists(source, table) || !tableExists(target, table)) return;
    const commonColumns = intersectColumns(getTableColumns(source, table), getTableColumns(target, table));
    if (commonColumns.length === 0 || !commonColumns.includes(whereColumn)) return;
    const colsSql = commonColumns.map(quoteIdent).join(', ');
    const rows = source.prepare(`SELECT ${colsSql} FROM ${quoteIdent(table)} WHERE ${quoteIdent(whereColumn)} = ?`).all(whereValue) as SqlRow[];
    target.prepare(`DELETE FROM ${quoteIdent(table)} WHERE ${quoteIdent(whereColumn)} = ?`).run(whereValue);
    if (rows.length === 0) return;
    const placeholders = commonColumns.map((c) => `@${c}`).join(', ');
    const insert = target.prepare(`INSERT OR IGNORE INTO ${quoteIdent(table)} (${colsSql}) VALUES (${placeholders})`);
    for (const row of rows) insert.run(row);
  }

  function queryThreadRolloutPath(db: Database.Database, threadId: string): string | undefined {
    const row = db.prepare('SELECT rollout_path AS rolloutPath FROM threads WHERE id = ? LIMIT 1')
      .get(threadId) as { rolloutPath: string } | undefined;
    return row?.rolloutPath;
  }

  function readThreadRolloutPath(dbPath: string, threadId: string): string | null {
    let db: Database.Database | null = null;
    try {
      db = openReadonlyDb(dbPath);
      if (!tableExists(db, 'threads')) return null;
      return queryThreadRolloutPath(db, threadId) ?? null;
    } catch {
      return null;
    } finally {
      closeDbQuietly(db);
    }
  }

  function resolveRolloutPath(threadId: string): string | null {
    const targetDb = findLatestStateDb(getDesktopCodexHome());
    if (targetDb) {
      const targetPath = readThreadRolloutPath(targetDb, threadId);
      if (targetPath) return targetPath;
    }
    return findExternalThreadById(threadId)?.rolloutPath ?? null;
  }







  function openReadonlyDb(file: string): Database.Database {
    const db = createBetterSqliteDatabase(file, { readonly: true, fileMustExist: true });
    db.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
    return db;
  }

  function closeDbQuietly(db: Database.Database | null): void {
    if (!db) return;
    try {
      db.close();
    } catch {
    }
  }

  function tableExists(db: Database.Database, table: string): boolean {
    const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1").get(table);
    return !!row;
  }

  function getTableColumns(db: Database.Database, table: string): string[] {
    const rows = db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all() as Array<{ name: string }>;
    return rows.map((row) => row.name);
  }


  function intersectColumns(source: string[], target: string[]): string[] {
    const targetSet = new Set(target);
    return source.filter((col) => targetSet.has(col));
  }

  function quoteIdent(value: string): string {
    return `"${value.replace(/"/g, '""')}"`;
  }

  function samePath(a: string, b: string): boolean {
    const ar = safeRealpathSync(a);
    const br = safeRealpathSync(b);
    return !!ar && !!br && ar === br;
  }

  function isLikelyThreadId(id: string): boolean {
    return /^[0-9a-fA-F-]{20,}$/.test(id);
  }

  function normalizeEffort(raw: string): CodexThreadSummary['effort'] {
    if (raw === 'minimal' || raw === 'low' || raw === 'medium' || raw === 'high' || raw === 'xhigh' || raw === 'max' || raw === 'ultra' || raw === 'persistent') {
      return raw;
    }
    return 'high';
  }

  function normalizeApprovalMode(raw: string): CodexThreadSummary['permissionMode'] {
    if (raw === 'never') return 'bypassPermissions';
    if (raw === 'on-failure') return 'auto';
    return 'ask';
  }

  function timestampMs(msValue: SqlScalar | undefined, secValue: SqlScalar | undefined): number | null {
    const ms = numberValue(msValue);
    if (ms > 0) return Math.floor(ms);
    return timestampFromAny(secValue);
  }

  function timestampFromIso(raw: string): number {
    const ts = Date.parse(raw);
    return Number.isFinite(ts) ? ts : Date.now();
  }

  function timestampFromAny(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return value > 10_000_000_000 ? Math.floor(value) : Math.floor(value * 1000);
    }
    if (typeof value === 'bigint' && value > 0) {
      const n = Number(value);
      return n > 10_000_000_000 ? Math.floor(n) : Math.floor(n * 1000);
    }
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) return null;
      const numeric = Number(trimmed);
      if (Number.isFinite(numeric) && numeric > 0) {
        return numeric > 10_000_000_000 ? Math.floor(numeric) : Math.floor(numeric * 1000);
      }
      const parsed = Date.parse(trimmed);
      if (Number.isFinite(parsed)) return parsed;
    }
    return null;
  }

  function firstNonEmpty(...values: string[]): string {
    for (const value of values) {
      const trimmed = value.trim();
      if (trimmed) return trimmed;
    }
    return 'Codex Session';
  }

  function stringValue(value: unknown): string {
    return typeof value === 'string' ? value : '';
  }

  function numberValue(value: unknown): number {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'bigint') return Number(value);
    if (typeof value === 'string' && value.trim()) {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : 0;
    }
    return 0;
  }

  function isRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  return {
    readCodexThreadStorageForArchive,
    locateDamagedCodexIndex,
    readCodexThreadStorageForArchiveAsync,
    locateChildRollout,
    prepareExternalCodexSessionForResume,
    normalizeCodexWindowsPath,
    prepareCodexRolloutForResume,
    repairCodexRolloutPath,
    dumpCodexThreadStateRows,
    reserveCodexForkCleanup,
    importSharedCodexThread,
    removeSharedCodexThread,
    readRawThreadRow,
    classifyCodexHistoryOversized,
    findLatestStateDb,
    getDesktopCodexHome,
    readSessionIndex,
    readProjectlessThreadIds,
    discoverExternalCodexHomesSync,
    threadRejectionReason,
    normalizeThreadRow,
  };
}
