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

export function queryTurn(
  project: string,
  options?: { allowGroupHistory?: boolean; imLazyWorktree?: boolean; supportsRemoteCustomMcp?: boolean },
) {
  const remoteCapabilities = options?.supportsRemoteCustomMcp === false
    ? 'the available read-only tools and approved remote plugins'
    : 'the available read-only tools, approved remote plugins, and remote custom MCP servers';
  const localCapabilities = options?.supportsRemoteCustomMcp === false
    ? 'local commands/scripts, local plugins, or MCP servers unavailable in read-only mode'
    : 'local commands/scripts, local plugins, or local MCP servers unavailable in read-only mode';
  return {
    note: 'Read the authorized project at ' + JSON.stringify(project) + ' in place. Answer questions with ' + remoteCapabilities + ' first. ' +
      'cindy_request_worktree prepares an isolated Git checkout for project code edits, builds, local tests, or user-requested tasks that require ' + localCapabilities + '; ' +
      'never call it merely because an available remote lookup returned empty or an action was denied by the user. ' +
      'When the task genuinely needs an isolated checkout, call cindy_request_worktree once and end this turn immediately without writing a reply. ' +
      'The host will prepare an isolated checkout and continue the same request.',
    requested: false,
    allowGroupHistory: options?.allowGroupHistory ?? true,
    imLazyWorktree: options?.imLazyWorktree ?? true,
    invoke: invokeProjectQuery,
  };
}
