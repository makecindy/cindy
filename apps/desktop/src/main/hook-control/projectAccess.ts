import fs from 'node:fs/promises';
import path from 'node:path';
import { invokeProjectQuery } from './projectQueryToolsCore.js';

export interface HookProjectAccess {
  root: string;
  scratch(): Promise<string>;
  assertCurrent(): void;
  prepare(): Promise<{ path: string; cleanup(): Promise<void> }>;
  activated(directory: string): void;
}

export async function isHookGitProject(directory: string): Promise<boolean> {
  let current = path.resolve(directory);
  for (;;) {
    try {
      await fs.lstat(path.join(current, '.git'));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return true;
    }
    const parent = path.dirname(current);
    if (current === parent) return false;
    current = parent;
  }
}

export function queryRoot(id: string, row: {
  workspaceKind: string | null; workingDir: string | null; projectDir?: string | null;
  worktreePath?: string | null; source?: string | null;
} | null): string | undefined {
  if (!row?.projectDir || row.source === 'bot' || row.workspaceKind === 'dialogue' ||
    row.worktreePath || !row.workingDir || path.basename(row.workingDir) !== id) return;
  if (/^\d{4}-\d{2}-\d{2}$/.test(path.basename(path.dirname(row.workingDir)))) return row.projectDir;
}

export function queryTurn(project: string) {
  return {
    note: 'Read the authorized project at ' + JSON.stringify(project) + ' in place. Answer questions with the available read-only tools. ' +
      'A lookup failure, a missing business tool, or a permission denial alone does not require a checkout. ' +
      'When the task needs project changes or a build, call cindy_request_worktree once and end this turn. ' +
      'The host will prepare an isolated checkout and continue the same request. Do not report completion yet.',
    requested: false,
    invoke: invokeProjectQuery,
  };
}
