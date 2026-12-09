import fs from 'node:fs/promises';
import path from 'node:path';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { dialogueWorkspaceRoots } from '../dialogue-workspace-settings.js';
import { dialogueConversationFallbackDir, worktreeConversationFallbackDir } from './workingDirectoryRecovery.js';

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
