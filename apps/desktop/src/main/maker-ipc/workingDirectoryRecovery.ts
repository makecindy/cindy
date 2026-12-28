import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  workdirDiagnosticContext, workdirDiagnosticErrorCode, workdirDiagnosticId,
  type WorkdirDiagnosticLogger,
} from '../workdirDiagnostics';

export function isUnavailableFilesystemError(error: unknown): boolean {
  return ['EIO', 'ENOTCONN', 'ENODEV', 'ESTALE', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'WORKDIR_PROBE_TIMEOUT']
    .includes((error as NodeJS.ErrnoException | null)?.code ?? '');
}

export function worktreeConversationFallbackDir(dialoguesRoot: string, sessionId: string, workingDir: string): string {
  return path.join(dialoguesRoot, 'worktree-recovery', recoveryDirectoryKey(sessionId, workingDir));
}

export function dialogueConversationFallbackDir(dialoguesRoot: string, sessionId: string, workingDir: string): string {
  return path.join(dialoguesRoot, 'dialogue-recovery', recoveryDirectoryKey(sessionId, workingDir));
}

function recoveryDirectoryKey(sessionId: string, workingDir: string): string {
  return createHash('sha256').update(JSON.stringify([sessionId, path.resolve(workingDir)])).digest('hex');
}

export function worktreeFreshStartNote(notice: {
  worktreePath: string;
  branch: string;
  baseLabel: string;
  head: string;
  previousHead: string;
}): string {
  return [
    '[Task worktree started fresh]',
    `This task's worktree at ${JSON.stringify(notice.worktreePath)} had been cleaned up. Everything on its branch ${JSON.stringify(notice.branch)} was already included in ${notice.baseLabel} and there were no uncommitted changes, so Cindy recreated the worktree and moved the branch to ${notice.baseLabel} (${notice.head.slice(0, 12)}).`,
    `Earlier work on the task branch is already in ${notice.baseLabel}; treat new work on that branch as starting from this base and check the state of any earlier pull request before pushing to it. The previous branch tip was ${notice.previousHead.slice(0, 12)} and remains in the branch reflog.`,
  ].join('\n');
}

export function canRecreateOwnerWorkingDirectory(
  userDataRoot: string,
  activeOwnerRoot: string,
  workingDir: string,
  paths: Pick<typeof path, 'relative' | 'sep' | 'join' | 'isAbsolute'> = path,
): boolean {
  const contains = (root: string, dir: string) => {
    const relative = paths.relative(root, dir);
    return relative === '' || (relative !== '..' && !relative.startsWith('..' + paths.sep) && !paths.isAbsolute(relative));
  };
  const ownersRoot = paths.join(userDataRoot, 'owners');
  return !contains(ownersRoot, workingDir) || contains(activeOwnerRoot, workingDir);
}

export type WorkingDirectoryRecoveryMode = 'ordinary' | 'unrestored-worktree' | 'missing-directory';

export function createWorkingDirectoryRecovery(io: {
  stat(dir: string): Promise<{ isDirectory(): boolean; dev?: number }>;
  mkdir(dir: string, opts: { recursive: true }, isCurrent: () => boolean): Promise<unknown>;
  realpath?(dir: string): Promise<string>;
  requiredRoot?(dir: string): string | undefined;
  findFallback?(sessionId: string, workingDir: string): Promise<string | undefined>;
  findMissingFallback?(sessionId: string, workingDir: string): Promise<string | undefined>;
  isLinkedGitWorktree?(dir: string): Promise<boolean>;
  resolveLinkedGitWorktreeRoot?(dir: string): Promise<
    | { status: 'linked'; root: string; isRoot: boolean }
    | { status: 'ordinary' }
    | { status: 'unavailable' }
  >;
  recordExternalWorktreeMarker?(
    sessionId: string,
    worktreeRoot: string,
    observedWorkingDir: string,
    observedIsWorktreeRoot: boolean,
    assertWritable?: () => void,
  ): Promise<boolean>;
  clearExternalWorktreeMarker?(
    sessionId: string,
    assertWritable?: () => void,
  ): Promise<boolean>;
  probeExternalWorktree?(sessionId: string, workingDir: string): Promise<'worktree-missing' | 'ordinary' | 'unavailable'>;
  canRecreateDirectory?(dir: string): boolean;
} = fsp, allocateFallback?: (
  sessionId: string,
  workingDir: string,
  mode: WorkingDirectoryRecoveryMode,
  assertWritable?: () => void,
) => Promise<string>, log?: WorkdirDiagnosticLogger) {
  const pending = new Map<string, {
    workingDir: string;
    note: string | null;
    device?: number;
    fallback?: string;
    observationDeferred?: boolean;
    wasLinkedWorktree?: boolean;
    linkedWorktreeRoot?: string;
    linkedWorktreeIsRoot?: boolean;
    worktreeObservationStatus?: 'linked' | 'ordinary';
    worktreeProbeInFlight?: boolean;
    markerSyncDone?: boolean;
  }>();
  function entryFor(sessionId: string, dir: string) {
    const entry = pending.get(sessionId);
    if (entry && entry.workingDir !== path.resolve(dir) && entry.fallback !== path.resolve(dir)) {
      pending.delete(sessionId);
      return undefined;
    }
    return entry;
  }
  async function mountUnavailable(dir: string, entry: { device?: number }, report: (details: Record<string, unknown>) => void) {
    const requiredRoot = io.requiredRoot?.(dir);
    if (requiredRoot) {
      try {
        if (!(await io.stat(requiredRoot)).isDirectory()) {
          report({ reason: 'required-root-not-directory', probedDirectoryRef: workdirDiagnosticId(requiredRoot) });
          return true;
        }
      } catch (error) {
        if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '') || isUnavailableFilesystemError(error)) {
          report({ reason: 'required-root-unavailable', code: workdirDiagnosticErrorCode(error), probedDirectoryRef: workdirDiagnosticId(requiredRoot) });
          return true;
        }
        throw error;
      }
    }
    const canonical = path.resolve(dir);
    if (process.platform === 'darwin' && canonical.startsWith('/Volumes/')) {
      const volume = canonical.split('/').slice(0, 3).join('/');
      try {
        const [mounted, parent] = await Promise.all([io.stat(volume), io.stat('/Volumes')]);
        if (mounted.dev !== undefined && mounted.dev === parent.dev &&
          await io.realpath?.(volume).catch(() => null) === volume) {
          report({ reason: 'bare-mount-point', probedDirectoryRef: workdirDiagnosticId(volume) });
          return true;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' || isUnavailableFilesystemError(error)) {
          report({ reason: 'mount-probe-failed', code: workdirDiagnosticErrorCode(error), probedDirectoryRef: workdirDiagnosticId(volume) });
          return true;
        }
        throw error;
      }
    }
    let ancestor = path.resolve(dir);
    while (true) {
      try {
        const current = await io.stat(ancestor);
        const changed = entry.device !== undefined && current.dev !== undefined && current.dev !== entry.device;
        if (changed) report({
          reason: 'device-changed', expectedDevice: entry.device, actualDevice: current.dev,
          probedDirectoryRef: workdirDiagnosticId(ancestor),
        });
        return changed;
      } catch (error) {
        if (isUnavailableFilesystemError(error)) {
          report({ reason: 'ancestor-probe-failed', code: workdirDiagnosticErrorCode(error), probedDirectoryRef: workdirDiagnosticId(ancestor) });
          return true;
        }
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      const parent = path.dirname(ancestor);
      if (parent === ancestor) {
        report({ reason: 'root-missing', code: 'ENOENT', probedDirectoryRef: workdirDiagnosticId(ancestor) });
        return true;
      }
      ancestor = parent;
    }
  }
  return {
    deferObservationUntilNextProbe(sessionId: string, workingDir: string): void {
      const entry = entryFor(sessionId, workingDir) ?? { workingDir: path.resolve(workingDir), note: null };
      pending.set(sessionId, { ...entry, observationDeferred: true });
    },
    async observe(
      sessionId: string,
      workingDir: string,
      observedStat?: { isDirectory(): boolean; dev?: number },
    ): Promise<void> {
      const syncMarker = async (
        targetEntry: NonNullable<ReturnType<typeof pending.get>>,
      ): Promise<void> => {
        if (targetEntry.markerSyncDone || io.canRecreateDirectory?.(workingDir) === false) return;
        if (
          targetEntry.worktreeObservationStatus === 'linked' &&
          targetEntry.linkedWorktreeRoot &&
          io.recordExternalWorktreeMarker
        ) {
          const persisted = await io.recordExternalWorktreeMarker(
            sessionId,
            targetEntry.linkedWorktreeRoot,
            targetEntry.workingDir,
            targetEntry.linkedWorktreeIsRoot ?? true,
            () => {
              if (pending.get(sessionId) !== targetEntry || io.canRecreateDirectory?.(workingDir) === false) {
                throw new Error('Working directory recovery admission lost');
              }
            },
          ).catch(() => false);
          if (persisted && pending.get(sessionId) === targetEntry) {
            targetEntry.markerSyncDone = true;
          }
          return;
        }
        if (targetEntry.worktreeObservationStatus === 'ordinary' && io.clearExternalWorktreeMarker) {
          const cleared = await io.clearExternalWorktreeMarker(
            sessionId,
            () => {
              if (pending.get(sessionId) !== targetEntry || io.canRecreateDirectory?.(workingDir) === false) {
                throw new Error('Working directory recovery admission lost');
              }
            },
          ).catch(() => false);
          if (cleared && pending.get(sessionId) === targetEntry) {
            targetEntry.markerSyncDone = true;
          }
        }
      };

      const observeWorktree = async (
        targetEntry: NonNullable<ReturnType<typeof pending.get>>,
      ): Promise<void> => {
        if (targetEntry.worktreeObservationStatus !== undefined) {
          await syncMarker(targetEntry);
          return;
        }
        if (io.resolveLinkedGitWorktreeRoot) {
          if (targetEntry.worktreeProbeInFlight) return;
          targetEntry.worktreeProbeInFlight = true;
          let observation:
            | { status: 'linked'; root: string; isRoot: boolean }
            | { status: 'ordinary' }
            | { status: 'unavailable' };
          try {
            observation = await io.resolveLinkedGitWorktreeRoot(workingDir)
              .catch((): { status: 'unavailable' } => ({ status: 'unavailable' }));
          } finally {
            targetEntry.worktreeProbeInFlight = false;
          }
          if (pending.get(sessionId) !== targetEntry) return;
          if (observation.status === 'linked') {
            targetEntry.wasLinkedWorktree = true;
            targetEntry.linkedWorktreeRoot = observation.root;
            targetEntry.linkedWorktreeIsRoot = observation.isRoot;
            targetEntry.worktreeObservationStatus = 'linked';
            await syncMarker(targetEntry);
          } else if (observation.status === 'ordinary') {
            targetEntry.worktreeObservationStatus = 'ordinary';
            await syncMarker(targetEntry);
          }
        } else if (!targetEntry.wasLinkedWorktree && io.isLinkedGitWorktree) {
          const linked = await io.isLinkedGitWorktree(workingDir).catch(() => false);
          if (linked && pending.get(sessionId) === targetEntry) {
            targetEntry.wasLinkedWorktree = true;
            targetEntry.linkedWorktreeIsRoot = true;
          }
        }
      };

      const existing = entryFor(sessionId, workingDir);
      if (existing?.fallback) return;
      if (existing?.device !== undefined) {
        if (existing.worktreeObservationStatus !== undefined) {
          await syncMarker(existing);
        } else if (io.resolveLinkedGitWorktreeRoot && observedStat?.isDirectory() !== false) {
          await observeWorktree(existing);
        }
        return;
      }
      if (existing?.observationDeferred && !observedStat) return;
      const entry = existing ?? { workingDir: path.resolve(workingDir), note: null };
      pending.set(sessionId, entry);
      const stat = observedStat ?? await io.stat(workingDir);
      if (pending.get(sessionId) !== entry) return;
      entry.workingDir = path.resolve(workingDir);
      entry.device = stat.dev;
      entry.observationDeferred = false;
      if (stat.isDirectory()) {
        await observeWorktree(entry);
      }
    },
    resolve(sessionId: string, workingDir: string): string {
      return entryFor(sessionId, workingDir)?.fallback ?? workingDir;
    },
    isFallback(sessionId: string, workingDir: string): boolean {
      return !!entryFor(sessionId, workingDir)?.fallback;
    },
    async recover(
      sessionId: string,
      workingDir: string,
      similarPath?: string | null | (() => Promise<string | null>),
      candidates: { id: string; workingDir: string }[] = [],
      mode: WorkingDirectoryRecoveryMode = 'ordinary',
      options?: {
        existingFallbackOnly?: boolean;
        preferFallbackOnMissing?: boolean;
        assertWritable?: () => void;
      },
    ): Promise<boolean> {
      entryFor(sessionId, workingDir);
      const sessions = new Map(candidates.map((session) => [session.id, session.workingDir]));
      sessions.set(sessionId, workingDir);
      const entries = [...sessions].map(([id, dir]) => {
        const previous = pending.get(id);
        const entry = previous ?? { workingDir: path.resolve(dir), note: null };
        pending.set(id, entry);
        return { id, dir, entry };
      });
      const own = entryFor(sessionId, workingDir);
      const startedAt = Date.now();
      const context = workdirDiagnosticContext(sessionId, workingDir);
      let stage = 'mount-check';
      let admissionError: unknown;
      let hasAdmissionError = false;
      let boundaryRejected = false;
      const assertAdmitted = (): void => {
        if (!options?.assertWritable) return;
        try {
          options.assertWritable();
        } catch (error) {
          admissionError = error;
          hasAdmissionError = true;
          throw error;
        }
      };
      const canRecreate = (dir: string): boolean => {
        if (!own || pending.get(sessionId) !== own) return false;
        if (io.canRecreateDirectory?.(dir) === false) {
          log?.warn('workdir recovery rejected', { ...context, stage, reason: 'directory-recreation-disallowed' });
          return false;
        }
        return true;
      };
      const canCommitMkdir = (dir: string): boolean => {
        if (!canRecreate(dir)) return false;
        if (!options?.assertWritable) return true;
        try {
          options.assertWritable();
          return true;
        } catch (error) {
          admissionError = error;
          hasAdmissionError = true;
          return false;
        }
      };
      const reportFailure = (error: unknown) => log?.warn('workdir recovery attempt failed', {
        ...context, stage, code: workdirDiagnosticErrorCode(error),
        usingFallback: !!own?.fallback, elapsedMs: Date.now() - startedAt,
      });
      const useFallback = async (
        selectedFallback?: string,
        noteMode: WorkingDirectoryRecoveryMode = mode,
      ): Promise<boolean> => {
        stage = 'fallback-allocation';
        assertAdmitted();
        if (!own || (!selectedFallback && !allocateFallback) || pending.get(sessionId) !== own) {
          log?.warn('workdir recovery fallback skipped', {
            ...context, reason: !allocateFallback ? 'allocator-missing' : 'stale-recovery',
          });
          return false;
        }
        if (!canRecreate(workingDir)) return false;
        if (selectedFallback && !canRecreate(path.resolve(selectedFallback))) return false;
        const assertFallbackWritable = (): void => {
          assertAdmitted();
          if (!canRecreate(workingDir)) {
            boundaryRejected = true;
            throw new Error('Working directory recovery admission lost');
          }
        };
        const fallback = path.resolve(
          selectedFallback ?? await allocateFallback!(sessionId, workingDir, noteMode, assertFallbackWritable),
        );
        assertAdmitted();
        if (pending.get(sessionId) !== own || !canRecreate(workingDir) || !canRecreate(fallback)) return false;
        pending.set(sessionId, { ...own, fallback, note: [
          '[Working directory recovery]',
          ...(noteMode === 'unrestored-worktree' ? [
            `Cindy could not restore the task worktree at ${JSON.stringify(workingDir)}. Cindy is using ${JSON.stringify(fallback)} as a temporary conversation workspace; the task remains associated with its original project and worktree.`,
            'The original code, branch and uncommitted changes have not been restored or copied. Do not create an empty replacement at the original path or continue editing in the project root as if it were the original worktree. Investigate the original branch and snapshots before resuming project edits.',
            'Continue responding to the user and explain the unavailable worktree. Files created in this conversation workspace remain here; do not move them or switch workspaces without discussing it with the user. No folder-selection interface is required just to continue the conversation.',
          ] : noteMode === 'missing-directory' ? [
            `The original directory ${JSON.stringify(workingDir)} does not exist on disk and was not recreated at the original path. Cindy is using ${JSON.stringify(fallback)} as a temporary conversation workspace; the task remains associated with its original directory.`,
            'The original directory and files have not been restored or copied. Do not create an empty replacement directory at the original path so a removed git worktree or project directory can still be recreated cleanly at that location.',
            'Continue responding. If this task needs the original project files or worktree, inspect or recreate them before resuming project edits. Files created in this temporary workspace remain here; do not move them or switch workspaces without discussing it with the user. No folder-selection interface is required just to continue the conversation.',
          ] : [
            selectedFallback
              ? `Cindy is continuing to use the previously selected conversation workspace ${JSON.stringify(fallback)} for ${JSON.stringify(workingDir)}, even if the original filesystem is available again.`
              : `The filesystem for ${JSON.stringify(workingDir)} is unavailable or has changed. Cindy is using ${JSON.stringify(fallback)} as a temporary conversation workspace.`,
            'The original directory and files have not been restored or copied. Do not create a substitute directory at the original mount location. Files written here stay here when the disk reconnects; do not move them or switch back without discussing it with the user.',
            'Continue responding. If the task needs the original files, investigate the disconnected disk or network share, or ask the user in this conversation. No folder-selection interface is required.',
          ]),
        ].join('\n') });
        log?.info('workdir recovery completed', {
          ...context, action: 'fallback-selected', fallbackRef: workdirDiagnosticId(fallback),
          sameDirectory: path.resolve(workingDir) === fallback, elapsedMs: Date.now() - startedAt,
        });
        return true;
      };
      try {
        if (own?.fallback) {
          stage = 'fallback-stat';
          try {
            const valid = (await io.stat(own.fallback)).isDirectory();
            if (!valid) log?.warn('workdir recovery rejected', { ...context, stage, reason: 'not-directory' });
            return valid;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
              reportFailure(error);
              return false;
            }
          }
          stage = 'fallback-mkdir';
          assertAdmitted();
          if (!canRecreate(workingDir) || !canRecreate(own.fallback)) return false;
          await io.mkdir(own.fallback, { recursive: true }, () => canCommitMkdir(workingDir) && canCommitMkdir(own.fallback!));
          assertAdmitted();
          if (pending.get(sessionId) !== own || !canRecreate(workingDir) || !canRecreate(own.fallback)) return false;
          pending.set(sessionId, { ...own, note: [
            own.note ?? '[Working directory recovery]',
            `The temporary conversation directory ${JSON.stringify(own.fallback)} was also missing and has been recreated. Its previous files have not been recovered. The original workspace remains ${JSON.stringify(own.workingDir)}; do not create a substitute at that location.`,
          ].join('\n') });
          log?.info('workdir recovery completed', {
            ...context, action: 'fallback-recreated', code: 'ENOENT',
            fallbackRef: workdirDiagnosticId(own.fallback), elapsedMs: Date.now() - startedAt,
          });
          return true;
        }
        if (mode === 'unrestored-worktree') return await useFallback();
        stage = 'fallback-lookup';
        const selectedFallback = await io.findFallback?.(sessionId, workingDir);
        if (selectedFallback) return await useFallback(selectedFallback, 'ordinary');
        if (options?.existingFallbackOnly) return pending.get(sessionId) === own;
        if (mode === 'missing-directory') {
          assertAdmitted();
          if (!canRecreate(workingDir)) return false;
        }
        stage = 'mount-check';
        if (own && allocateFallback && await mountUnavailable(workingDir, own, (details) => {
          log?.warn('workdir recovery unavailable', { ...context, ...details });
        })) {
          return await useFallback(undefined, 'ordinary');
        }
        if (mode === 'missing-directory') {
          return await useFallback(undefined, 'missing-directory');
        }
        stage = 'original-stat';
        try {
          const stat = await io.stat(workingDir);
          const valid = stat.isDirectory();
          if (!valid) log?.warn('workdir recovery rejected', { ...context, stage, reason: 'not-directory' });
          return valid;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        stage = 'missing-fallback-lookup';
        const existingMissingFallback = await io.findMissingFallback?.(sessionId, workingDir);
        if (existingMissingFallback) {
          assertAdmitted();
          if (!canRecreate(workingDir)) return false;
          return await useFallback(existingMissingFallback, 'missing-directory');
        }
        if (options?.preferFallbackOnMissing) {
          stage = 'fallback-allocation';
          assertAdmitted();
          if (!canRecreate(workingDir)) return false;
          return await useFallback(undefined, 'missing-directory');
        }
        if (own?.wasLinkedWorktree) {
          let linkedRootSurvives = false;
          if (!own.linkedWorktreeIsRoot && own.linkedWorktreeRoot) {
            stage = 'linked-worktree-root-stat';
            try {
              linkedRootSurvives = (await io.stat(own.linkedWorktreeRoot)).isDirectory();
            } catch {
              linkedRootSurvives = false;
            }
          }
          if (!linkedRootSurvives) {
            stage = 'fallback-allocation';
            assertAdmitted();
            if (!canRecreate(workingDir)) return false;
            return await useFallback(undefined, 'missing-directory');
          }
        }
        if (io.probeExternalWorktree) {
          stage = 'external-worktree-probe';
          const probe = await io.probeExternalWorktree(sessionId, workingDir);
          if (probe === 'worktree-missing') {
            stage = 'fallback-allocation';
            assertAdmitted();
            if (!canRecreate(workingDir)) return false;
            return await useFallback(undefined, 'missing-directory');
          }
          if (probe === 'unavailable') {
            log?.warn('workdir recovery external worktree probe unavailable', { ...context, stage });
            if (!allocateFallback) return false;
            stage = 'fallback-allocation';
            assertAdmitted();
            if (!canRecreate(workingDir)) return false;
            return await useFallback(undefined, 'missing-directory');
          }
        }
        stage = 'similar-path';
        const similar = typeof similarPath === 'function' ? await similarPath() : similarPath;
        stage = 'original-mkdir';
        assertAdmitted();
        if (!canRecreate(workingDir)) return false;
        await io.mkdir(workingDir, { recursive: true }, () => canCommitMkdir(workingDir));
        assertAdmitted();
        log?.info('workdir recovery directory created', {
          ...context, action: 'directory-recreated', code: 'ENOENT',
          similarPathFound: !!similar, elapsedMs: Date.now() - startedAt,
        });
        stage = 'alias-resolution';
        const canonical = await io.realpath?.(workingDir).catch(() => null);
        const note = [
          '[Working directory recovery]',
          `The working directory was missing. Cindy recreated the directory at ${JSON.stringify(workingDir)} so this conversation can continue.`,
          'Only the directory was recreated; its previous files have not been recovered. Do not assume the original project contents are available.',
          ...(similar ? [
            `A similarly named filesystem entry exists at ${JSON.stringify(similar)} (possibly differing only in whitespace or case). Inspect this candidate before reading or creating project files in the recreated directory. It may contain the original project; verify its identity or ask the user before treating it as their workspace.`,
          ] : []),
          'Continue responding to the user. If their task needs the missing files, investigate the location or recovery options, or ask the user through the conversation. Do not require a folder-selection interface just to continue chatting.',
        ].join('\n');
        await Promise.all(entries.map(async ({ id, dir, entry }) => {
          const matches = path.resolve(dir) === path.resolve(workingDir) ||
            (canonical != null && await io.realpath?.(dir).catch(() => null) === canonical);
          if (matches && pending.get(id) === entry) {
            pending.set(id, { ...entry, workingDir: path.resolve(dir), note });
          }
        }));
        return true;
      } catch (error) {
        if (hasAdmissionError) throw admissionError;
        if (boundaryRejected) return false;
        reportFailure(error);
        if (
          mode !== 'unrestored-worktree' &&
          stage !== 'fallback-lookup' &&
          stage !== 'missing-fallback-lookup' &&
          stage !== 'fallback-allocation' &&
          !own?.fallback &&
          isUnavailableFilesystemError(error)
        ) {
          return useFallback(undefined, 'ordinary').catch((fallbackError) => {
            if (hasAdmissionError) throw admissionError;
            if (boundaryRejected) return false;
            reportFailure(fallbackError);
            return false;
          });
        }
        return false;
      }
    },
    attachNote(sessionId: string, workingDir: string, note: string): void {
      const entry = entryFor(sessionId, workingDir);
      const context = entry?.fallback
        ? `${note}\nThe branch update did not switch this conversation out of ${JSON.stringify(entry.fallback)}. Keep using that workspace and do not move its files without discussing it with the user.`
        : note;
      pending.set(sessionId, {
        ...(entry ?? { workingDir: path.resolve(workingDir) }),
        note: entry?.note ? `${entry.note}\n${context}` : context,
      });
    },
    peek(sessionId: string, workingDir?: string): string | null {
      const entry = workingDir === undefined ? pending.get(sessionId) : entryFor(sessionId, workingDir);
      return entry?.note ?? null;
    },
    consume(sessionId: string, expectedNote: string): void {
      const entry = pending.get(sessionId);
      if (entry?.note === expectedNote) pending.set(sessionId, { ...entry, note: null });
    },
    discard(sessionId: string): void {
      pending.delete(sessionId);
    },
    clear(): void {
      pending.clear();
    },
  };
}
