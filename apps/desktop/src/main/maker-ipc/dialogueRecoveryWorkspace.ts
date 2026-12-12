import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { dialogueWorkspaceRoots } from '../dialogue-workspace-settings.js';
import type { ExternalWorktreeMarkerReadResult } from './externalWorktreeDetection.js';
import { dialogueConversationFallbackDir, worktreeConversationFallbackDir } from './workingDirectoryRecovery.js';

const EXTERNAL_WORKTREE_MARKER_TIMEOUT_MS = 1_500;
const markerMutationQueue = new Map<string, Promise<void>>();

function enqueueMarkerMutation<T>(targetPath: string, task: () => Promise<T>): Promise<T> {
  const prev = markerMutationQueue.get(targetPath) ?? Promise.resolve();
  const run = prev.then(task, task);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  markerMutationQueue.set(targetPath, tail);
  void tail.finally(() => {
    if (markerMutationQueue.get(targetPath) === tail) {
      markerMutationQueue.delete(targetPath);
    }
  });
  return run;
}

export function requiredDialogueRecoveryRoot(workingDir: string): string | undefined {
  const defaultRoot = ownerScopedUserDataPath('dialogues');
  return dialogueWorkspaceRoots()
    .filter((root) => {
      if (path.relative(defaultRoot, root) === '') return false;
      const relative = path.relative(root, workingDir);
      return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
    })
    .sort((a, b) => b.length - a.length)[0];
}

export async function findDialogueRecoveryWorkspace(sessionId: string, workingDir: string): Promise<string | undefined> {
  const directory = dialogueConversationFallbackDir(ownerScopedUserDataPath('dialogues'), sessionId, workingDir);
  try {
    if (!(await fs.stat(directory)).isDirectory()) throw new Error('Dialogue recovery workspace is not a directory');
    return directory;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function findMissingDirectoryRecoveryWorkspace(
  sessionId: string,
  workingDir: string,
): Promise<string | undefined> {
  const directory = worktreeConversationFallbackDir(ownerScopedUserDataPath('dialogues'), sessionId, workingDir);
  try {
    if (!(await fs.stat(directory)).isDirectory()) throw new Error('Worktree recovery workspace is not a directory');
    return directory;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function allocateDialogueRecoveryWorkspace(
  sessionId: string,
  workingDir: string,
  mode: 'ordinary' | 'unrestored-worktree' | 'missing-directory',
  assertWritable?: () => void,
): Promise<string> {
  assertWritable?.();
  const root = ownerScopedUserDataPath('dialogues');
  const directory = mode === 'ordinary'
    ? dialogueConversationFallbackDir(root, sessionId, workingDir)
    : worktreeConversationFallbackDir(root, sessionId, workingDir);
  assertWritable?.();
  await fs.mkdir(directory, { recursive: true });
  return directory;
}

export function externalWorktreeMarkerPath(sessionId: string): string {
  const key = createHash('sha256').update(sessionId).digest('hex');
  return path.join(ownerScopedUserDataPath('dialogues'), 'worktree-markers', `${key}.json`);
}

export async function recordExternalWorktreeMarker(
  sessionId: string,
  worktreeRoot: string,
  observedWorkingDir: string,
  observedIsWorktreeRoot: boolean,
  assertWritable?: () => void,
  timeoutMs = EXTERNAL_WORKTREE_MARKER_TIMEOUT_MS,
): Promise<boolean> {
  if (!sessionId || !path.isAbsolute(worktreeRoot) || !observedWorkingDir || timeoutMs <= 0) return false;
  let timedOut = false;
  const deadline = Date.now() + timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = (async (): Promise<boolean> => {
    try {
      assertWritable?.();
      if (timedOut || Date.now() >= deadline) return false;
      const initialDialoguesRoot = ownerScopedUserDataPath('dialogues');
      const key = createHash('sha256').update(sessionId).digest('hex');
      const targetPath = path.join(initialDialoguesRoot, 'worktree-markers', `${key}.json`);
      const markerDir = path.dirname(targetPath);
      const assertOwnerAndWritable = (): void => {
        if (timedOut || Date.now() >= deadline) {
          throw new Error('Working directory recovery marker write timed out');
        }
        assertWritable?.();
        if (ownerScopedUserDataPath('dialogues') !== initialDialoguesRoot) {
          throw new Error('Working directory recovery owner changed');
        }
      };
      return await enqueueMarkerMutation(targetPath, async () => {
        let tempPath: string | null = null;
        try {
          assertOwnerAndWritable();
          await fs.mkdir(markerDir, { recursive: true });
          assertOwnerAndWritable();
          tempPath = path.join(markerDir, `.${path.basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`);
          const payload = JSON.stringify({
            version: 1,
            sessionId,
            worktreeRoot,
            observedWorkingDir: path.resolve(observedWorkingDir),
            observedIsWorktreeRoot,
          });
          await fs.writeFile(tempPath, `${payload}\n`, { encoding: 'utf8', mode: 0o600 });
          assertOwnerAndWritable();
          await fs.rename(tempPath, targetPath);
          tempPath = null;
          return !timedOut;
        } catch {
          if (tempPath) {
            await fs.unlink(tempPath).catch(() => undefined);
          }
          return false;
        }
      });
    } catch {
      return false;
    }
  })();
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve(false);
    }, timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function clearExternalWorktreeMarker(
  sessionId: string,
  assertWritable?: () => void,
  timeoutMs = EXTERNAL_WORKTREE_MARKER_TIMEOUT_MS,
): Promise<boolean> {
  if (!sessionId || timeoutMs <= 0) return false;
  let timedOut = false;
  const deadline = Date.now() + timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = (async (): Promise<boolean> => {
    try {
      assertWritable?.();
      if (timedOut || Date.now() >= deadline) return false;
      const initialDialoguesRoot = ownerScopedUserDataPath('dialogues');
      const key = createHash('sha256').update(sessionId).digest('hex');
      const targetPath = path.join(initialDialoguesRoot, 'worktree-markers', `${key}.json`);
      const assertOwnerAndWritable = (): void => {
        if (timedOut || Date.now() >= deadline) {
          throw new Error('Working directory recovery marker clear timed out');
        }
        assertWritable?.();
        if (ownerScopedUserDataPath('dialogues') !== initialDialoguesRoot) {
          throw new Error('Working directory recovery owner changed');
        }
      };
      return await enqueueMarkerMutation(targetPath, async () => {
        try {
          assertOwnerAndWritable();
          try {
            await fs.unlink(targetPath);
          } catch (error) {
            if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') return false;
          }
          return !timedOut;
        } catch {
          return false;
        }
      });
    } catch {
      return false;
    }
  })();
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve(false);
    }, timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function readExternalWorktreeMarker(
  sessionId: string,
): Promise<ExternalWorktreeMarkerReadResult> {
  if (!sessionId) return { status: 'missing' };
  const targetPath = externalWorktreeMarkerPath(sessionId);
  let raw: string;
  try {
    raw = await fs.readFile(targetPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return { status: 'missing' };
    }
    return { status: 'unavailable' };
  }
  try {
    const parsed = JSON.parse(raw) as {
      version?: unknown;
      sessionId?: unknown;
      worktreeRoot?: unknown;
      observedWorkingDir?: unknown;
      observedIsWorktreeRoot?: unknown;
    } | null;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.version !== 1 ||
      parsed.sessionId !== sessionId ||
      typeof parsed.worktreeRoot !== 'string' ||
      !path.isAbsolute(parsed.worktreeRoot) ||
      typeof parsed.observedWorkingDir !== 'string' ||
      !path.isAbsolute(parsed.observedWorkingDir) ||
      typeof parsed.observedIsWorktreeRoot !== 'boolean'
    ) {
      return { status: 'unavailable' };
    }
    return {
      status: 'ok',
      worktreeRoot: parsed.worktreeRoot,
      observedWorkingDir: parsed.observedWorkingDir,
      observedIsWorktreeRoot: parsed.observedIsWorktreeRoot,
    };
  } catch {
    return { status: 'unavailable' };
  }
}
