import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { contentRef, taskCommitRef, taskContentRef, type ContentGit } from './sourceContent.js';
import { commitLocalFiles } from './localHistory.js';
import { makeTaskBranch, makeSourceCheckoutPath, makeTaskWorktreePath } from './sourcePaths.js';
import type { AgentEvent } from '@cindy/maker-core';
import { isTerminalAgentErrorEvent } from '@cindy/maker-core';
import { isTurnContinuationBoundaryEvent } from '@cindy/maker-shared/turn-continuation';
import { isSuccessfulAssistantReplyDoneData } from '../cindy-brain/assistantReplyHook.js';
import type { CindyMakeCompletionMeta } from '../../shared/cindyMakeSession.js';

export interface CindyMakeCompletionSession {
  onEvent(listener: (event: AgentEvent) => void): () => void;
  isTurnRunning(): boolean;
}

export interface CindyMakeCompletionTrackerDeps {
  getSession: (sessionId: string) => CindyMakeCompletionSession | undefined;
  collectFacts: (sessionId: string) => Promise<Omit<CindyMakeCompletionMeta, 'reportedAt'>>;
  persist: (sessionId: string, meta: CindyMakeCompletionMeta) => Promise<void>;
  logger: { warn: (msg: string, meta?: Record<string, unknown>) => void };
  now?: () => number;
}

export interface CindyMakeCompletionTracker {
  report: (sessionId: string) => Promise<void>;
  isPending: (sessionId: string) => boolean;
}

function isProductTurnEnd(event: AgentEvent): boolean {
  if (event.type === 'done') return !isTurnContinuationBoundaryEvent(event);
  return isTerminalAgentErrorEvent(event);
}

export function createCindyMakeCompletionTracker(
  deps: CindyMakeCompletionTrackerDeps,
): CindyMakeCompletionTracker {
  const now = deps.now ?? Date.now;
  const pending = new Map<string, () => void>();

  const finish = async (sessionId: string): Promise<void> => {
    pending.get(sessionId)?.();
    pending.delete(sessionId);
    let facts: Omit<CindyMakeCompletionMeta, 'reportedAt'> = {};
    try {
      facts = await deps.collectFacts(sessionId);
    } catch (error) {
      const details = error as { code?: unknown; exitCode?: unknown } | null;
      deps.logger.warn('cindy_make completion facts unavailable', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
        ...(typeof details?.code === 'string' ? { code: details.code } : {}),
        ...(typeof details?.exitCode === 'number' ? { exitCode: details.exitCode } : {}),
      });
    }
    await deps.persist(sessionId, { ...facts, reportedAt: now() });
  };

  return {
    isPending: (sessionId) => pending.has(sessionId),
    report: async (sessionId) => {
      if (pending.has(sessionId)) return;
      const session = deps.getSession(sessionId);
      if (!session || !session.isTurnRunning()) {
        await finish(sessionId);
        return;
      }
      const off = session.onEvent((event) => {
        if (!isProductTurnEnd(event) || !pending.has(sessionId)) return;
        if (event.type !== 'done' || !isSuccessfulAssistantReplyDoneData(event.data)) {
          pending.get(sessionId)?.();
          pending.delete(sessionId);
          return;
        }
        void finish(sessionId).catch((error) => {
          deps.logger.warn('cindy_make completion persist failed', {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      });
      pending.set(sessionId, off);
    },
  };
}

export async function collectCindyMakeChanges(
  git: ContentGit,
  userData: string,
  worktree: string,
): Promise<Omit<CindyMakeCompletionMeta, 'reportedAt'>> {
  const runId = path.basename(worktree);
  const branch = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], worktree)).trim();
  if (branch !== makeTaskBranch(runId)) throw new Error('Unexpected Cindy Make worktree');
  const samePath = (a: string, b: string) =>
    process.platform === 'win32'
      ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
      : path.resolve(a) === path.resolve(b);
  const root = await realpath(userData);
  if (
    !samePath(await realpath(worktree), makeTaskWorktreePath(root, runId)) ||
    !samePath(
      (await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], worktree)).trim(),
      await realpath(path.join(makeSourceCheckoutPath(root), '.git')),
    )
  )
    throw new Error('Unexpected Cindy Make worktree');
  const { commit, tree } = await commitLocalFiles(
    git,
    worktree,
    'Cindy Make: complete personal change',
  );
  await git(['update-ref', taskContentRef(runId, 'complete'), tree], worktree);
  await git(['update-ref', taskCommitRef(runId), commit], worktree);
  const base = await contentRef(git, worktree, taskContentRef(runId, 'base'));
  const changes = base
    ? await git(['diff', '--name-only', '-z', '--no-renames', base, tree, '--'], worktree)
    : await git(['status', '--porcelain', '-z', '--untracked-files=all'], worktree);
  return {
    branch,
    commit,
    tree,
    ...(base ? { baseTree: base } : {}),
    changedFiles: changes.split('\u0000').filter(Boolean).length,
  };
}
