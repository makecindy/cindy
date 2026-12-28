import fs from 'node:fs';
import path from 'node:path';
import { dialogueWorkspaceRoots, readDialogueWorkspaceSettings } from '../dialogue-workspace-settings.js';
import { isManagedDialogueWorkspacePath } from './dialogueWorkdirSelfHeal.js';

export { dialogueWorkspaceRoots } from '../dialogue-workspace-settings.js';

export function dialogueWorkspaceDayKey(nowMs: number): string {
  const date = new Date(nowMs);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function dialogueWorkspaceRootDir(): string {
  return readDialogueWorkspaceSettings().directory;
}

export function isManagedDialogueWorkspace(workingDir: string): boolean {
  if (!workingDir) return false;
  return dialogueWorkspaceRoots().some(root => isManagedDialogueWorkspacePath(workingDir, root));
}

export function buildDialogueWorkspaceDir(sessionId: string, nowMs: number): string {
  return path.join(
    dialogueWorkspaceRootDir(),
    dialogueWorkspaceDayKey(nowMs),
    sessionId,
  );
}

export function ensureDialogueWorkspaceDir(sessionId: string, nowMs: number,
  onLeafCreated?: (dir: string, identity: fs.BigIntStats) => void): string {
  const { directory, isCustomized } = readDialogueWorkspaceSettings();
  const dayDir = path.join(directory, dialogueWorkspaceDayKey(nowMs));
  const dir = path.join(dayDir, sessionId);
  if (!isCustomized && !onLeafCreated) {
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
  for (const child of [dayDir, dir]) {
    try {
      fs.mkdirSync(child, { recursive: child === dayDir && !isCustomized });
      if (child === dir && onLeafCreated) onLeafCreated(child, fs.lstatSync(child, { bigint: true }));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !fs.statSync(child).isDirectory()) throw error;
    }
  }
  return dir;
}

export async function ensureDialogueWorkspaceDirAsync(
  sessionId: string,
  nowMs: number,
  onLeafCreated?: (dir: string, identity: fs.BigIntStats) => void,
  assertAuthorized?: () => void,
): Promise<string> {
  assertAuthorized?.();
  const { directory, isCustomized } = readDialogueWorkspaceSettings();
  if (!isCustomized) {
    assertAuthorized?.();
    await fs.promises.mkdir(directory, { recursive: true });
  }
  const dayDir = path.join(directory, dialogueWorkspaceDayKey(nowMs));
  const dir = path.join(dayDir, sessionId);
  for (const child of [dayDir, dir]) {
    assertAuthorized?.();
    try {
      await fs.promises.mkdir(child);
      if (child === dir && onLeafCreated) {
        onLeafCreated(child, await fs.promises.lstat(child, { bigint: true }));
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      assertAuthorized?.();
      const existing = await fs.promises.lstat(child);
      if (existing.isSymbolicLink() || !existing.isDirectory()) throw error;
    }
  }
  assertAuthorized?.();
  return dir;
}
