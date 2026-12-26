import { lstat } from 'node:fs/promises';
import path from 'node:path';
import type { AgentKind, ContextUsageData, ScanAtResourcesOptions, ScanAtResourcesResult } from '@cindy/maker-core';
import { assertProjectRoot, scanProjectAtResources, type ProjectRootIdentity } from '@cindy/maker-core/at-resources';
import { throwIpcError } from '../utils/ipcValidate.js';
import { findAtResourceWorktree } from '../worktree/atResourceWorktreeCore.js';

type AtResourceRoot = ProjectRootIdentity & {
  managedWorktree?: true;
  prepareReply?: (check: () => void) => Promise<() => void>;
};
type AtResourceRoots = (requested: string, check: () => void) => Promise<AtResourceRoot[]>;
type AtResourceReply = { check: () => void; register: (prepare: () => Promise<() => void>) => void };

export function withManagedWorktreeAtResourceRoots(registeredRoots: AtResourceRoots, options: {
  profileDir: string;
  ownerId: string;
  readSession: Parameters<typeof findAtResourceWorktree>[3];
  check: () => void;
}): AtResourceRoots {
  return async (requested, check) => {
    const projects = await registeredRoots(requested, check);
    if (projects.length) return projects;
    const grant = await findAtResourceWorktree(options.profileDir, requested, options.ownerId, options.readSession, options.check);
    return grant ? [{ ...grant.root, managedWorktree: true, prepareReply: () => grant.prepareReply(options.check) }] : [];
  };
}

export async function scanAtResourceCatalog(kind: unknown, input: unknown, registeredRoots: AtResourceRoots,
  check: () => void, prepareSkillLinks?: (root: ProjectRootIdentity, check: () => void) => Promise<unknown>, reply?: AtResourceReply,
  signal?: AbortSignal) {
  check();
  let result: ScanAtResourcesResult;
  let prepareReply: AtResourceRoot['prepareReply'];
  try {
    if (kind !== 'claude-code' && kind !== 'pi' && kind !== 'codex') throw new Error('agentKind required');
    const { workingDir, cap = 2000, query } = (input ?? {}) as ScanAtResourcesOptions;
    if (typeof workingDir !== 'string' || !path.isAbsolute(workingDir) || workingDir.split(/[\\/]/).includes('..')
      || !Number.isSafeInteger(cap) || (query !== undefined && typeof query !== 'string')) throw new Error('Invalid resource scan');
    const roots = await registeredRoots(workingDir, check);
    check();
    const root = roots.find(candidate => path.relative(candidate.path, workingDir) === '');
    if (!root) throw new Error('Register this project directory to scan resources');
    await assertProjectRoot(root);
    if (!root.managedWorktree && prepareSkillLinks && await hasLocalSkillDirectories(root.canonical)) {
      await assertProjectRoot(root);
      check();
      await prepareSkillLinks(root, check);
    }
    result = await scanProjectAtResources(root, kind === 'claude-code', Math.min(2000, Math.max(0, cap)), query, check, signal);
    check();
    prepareReply = root.prepareReply;
  } catch (error) {
    check();
    return { success: false, error: error instanceof Error ? error.message : String(error), items: [], truncated: false };
  }
  if (prepareReply) {
    const recheck = () => prepareReply(reply?.check ?? check);
    if (reply) reply.register(recheck);
    else (await recheck())();
  }
  return { success: true, ...result };
}

async function hasLocalSkillDirectories(root: string): Promise<boolean> {
  if (!(await lstat(root)).isDirectory()) return false;
  for (const name of ['.claude', '.claude/skills', '.agents', '.agents/skills']) {
    try {
      if (!(await lstat(path.join(root, name))).isDirectory()) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
  }
  return true;
}

export interface AtContextSession {
  readonly id: string;
  readonly agentKind: AgentKind | 'acp';
  getContextUsage(): Promise<ContextUsageData>;
}

export async function readAtContextUsage(session: AtContextSession, assertCurrent: () => void) {
  assertCurrent();
  if (!['claude-code', 'pi', 'acp'].includes(session.agentKind)) {
    throwIpcError('UNSUPPORTED_CAPABILITY', `Agent ${session.agentKind} does not support context usage`);
  }
  let result: ContextUsageData;
  try {
    result = await session.getContextUsage();
  } catch (error) {
    assertCurrent();
    if (error instanceof Error && error.name === 'NotSupportedError') throwIpcError('UNSUPPORTED_CAPABILITY', error.message);
    throwIpcError('INTERNAL', error instanceof Error ? error.message : 'context usage query failed');
  }
  assertCurrent();
  return result;
}
