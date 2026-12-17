import type { AgentKind, Maker } from '@cindy/maker-core';
import path from 'node:path';
import { operationCheckpoint, operationWait } from '../utils/operationBudget';
import { getActiveAppSession, ownerScopedUserDataPath } from '../appSessionState';
import { SnapshotAttemptStore } from '../git-snapshot/snapshotAttemptStore';
import {
  isCindyMakeManagedWorktreePath,
  makeSourceCheckoutPath,
} from '../cindy-make/sourcePaths.js';
import { and, desc, eq, isNull } from 'drizzle-orm';

import { GitSnapshotCoordinator } from '../git-snapshot/gitSnapshotCoordinator.js';
import { ensureProjectGitInitialized } from '../git-snapshot/projectGitBootstrap.js';
import { createShadowMarker, createShadowSavepoint } from '../git-snapshot/gitSnapshotService.js';
import { getDbClient } from '../localDb/client/current.js';
import { messages } from '../localDb/schema.js';
import { createLogger } from '../logger.js';
import { getUserDataDir } from '../userDataPath.js';
import { deferWslTurn, isManagedWslPath, validatedWslRoot } from '../worktree/wslWorktree.js';
import { detectCwd } from '../worktree/detectCwd.js';
import { readGitSafetySettings } from './git-safety-settings-store.js';

const log = createLogger('git-snapshot');

interface LatestUserMessage {
  clientId: string;
}

export interface GitSnapshotCoordinatorHostDeps {
  recordTurnAttempt?: ConstructorParameters<typeof GitSnapshotCoordinator>[0]['recordTurnAttempt'];
  readAutoSnapshotEnabled?: () => boolean;
  readAutoInitProjectGit?: () => boolean;
  detectRepoRoot?: (workingDir: string) => Promise<string | null>;
  initializeProjectGit?: ConstructorParameters<
    typeof GitSnapshotCoordinator
  >[0]['initializeProjectGit'];
  getLatestUserMessage?: (sessionId: string) => Promise<LatestUserMessage | null>;
  createShadowSavepoint?: ConstructorParameters<
    typeof GitSnapshotCoordinator
  >[0]['createShadowSavepoint'];
  createShadowMarker?: ConstructorParameters<
    typeof GitSnapshotCoordinator
  >[0]['createShadowMarker'];
  logger?: ConstructorParameters<typeof GitSnapshotCoordinator>[0]['logger'];
}

export type MakerForGitSnapshot = Pick<Maker, 'getSessionMeta'> & {
  getSession?: (id: string) => { workDir: string; remoteHostId: string | null } | undefined;
};

function isIneligibleSnapshotTarget(
  workDir: string | null | undefined,
  remoteHostId: string | null | undefined,
): boolean {
  if (!workDir || remoteHostId) return true;
  const userData = getUserDataDir();
  const samePath = (a: string, b: string) =>
    process.platform === 'win32'
      ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
      : path.resolve(a) === path.resolve(b);
  return (
    isCindyMakeManagedWorktreePath(userData, workDir) ||
    samePath(workDir, makeSourceCheckoutPath(userData))
  );
}

async function defaultDetectRepoRoot(workingDir: string): Promise<string | null> {
  const info = await detectCwd(workingDir);
  if (!info.gitInstalled || !info.isGitRepo || !info.repoRoot || info.isInsideWorktree) {
    return null;
  }
  return info.repoRoot;
}

async function defaultGetLatestUserMessage(sessionId: string): Promise<LatestUserMessage | null> {
  const db = getDbClient().drizzle;
  const [row] = await db
    .select({ clientId: messages.clientId })
    .from(messages)
    .where(
      and(eq(messages.sessionId, sessionId), eq(messages.role, 'user'), isNull(messages.rewindAt)),
    )
    .orderBy(desc(messages.createdAt))
    .limit(1);

  if (!row) return null;
  return { clientId: row.clientId };
}

export function createGitSnapshotCoordinator(
  maker: MakerForGitSnapshot,
  deps: GitSnapshotCoordinatorHostDeps = {},
): GitSnapshotCoordinator {
  const getLatestUserMessage = deps.getLatestUserMessage ?? defaultGetLatestUserMessage;
  const logger = deps.logger ?? log;

  return new GitSnapshotCoordinator({
    deferWslTurn: (id, begin) => deferWslTurn(id, maker.getSession?.(id)?.workDir, begin),
    wslRoot: (id, cwd) => isManagedWslPath(cwd) ? validatedWslRoot(id, cwd) : undefined,
    shouldSkipDispatchIntent: (sessionId) => {
      const live = maker.getSession?.(sessionId);
      if (!live) return false;
      return isIneligibleSnapshotTarget(live.workDir, live.remoteHostId);
    },
    recordTurnAttempt: deps.recordTurnAttempt ?? (async (sessionId, options, trace) => {
      if (trace) trace.stage = 'owner-check';
      const owner = getActiveAppSession();
      if (!owner.dataOwnerId) throw new Error('Snapshot dispatch intent requires an active data owner');
      const store = new SnapshotAttemptStore(ownerScopedUserDataPath());
      const providedAnchor =
        typeof options?.anchor === 'string' && options.anchor.length > 0 ? options.anchor : undefined;
      let anchor = providedAnchor;
      if (providedAnchor !== undefined) {
        if (trace) trace.anchorSource = 'caller';
      } else {
        if (trace) {
          trace.anchorSource = 'db';
          trace.stage = 'anchor-lookup';
        }
        anchor = (await operationWait(getLatestUserMessage(sessionId)))?.clientId;
      }
      operationCheckpoint();
      const isCurrentOwner = () => {
        const current = getActiveAppSession();
        return current.dataOwnerId === owner.dataOwnerId && current.generation === owner.generation;
      };
      if (!isCurrentOwner()) throw new Error('Snapshot dispatch owner changed');
      if (trace) trace.stage = 'attempt-write';
      const attempt = await store.record(sessionId, anchor, (stage) => {
        if (trace) trace.stage = stage;
      });
      operationCheckpoint();
      if (!isCurrentOwner()) throw new Error('Snapshot dispatch owner changed');
      return { attemptId: attempt.id, anchor: attempt.anchor };
    }),
    readAutoSnapshotEnabled:
      deps.readAutoSnapshotEnabled ?? (() => readGitSafetySettings().autoSnapshotEnabled),
    readAutoInitProjectGit:
      deps.readAutoInitProjectGit ?? (() => readGitSafetySettings().autoInitProjectGit),
    detectRepoRoot: deps.detectRepoRoot ?? defaultDetectRepoRoot,
    initializeProjectGit:
      deps.initializeProjectGit ??
      ((sessionId, context, opts) =>
        ensureProjectGitInitialized({
          workingDir: context.workingDir,
          workspaceKind: context.workspaceKind,
          remoteHostId: context.remoteHostId,
          sessionId,
          autoSnapshotEnabled: opts.autoSnapshotEnabled,
          autoInitProjectGit: opts.autoInitProjectGit,
          source: 'git-snapshot:on-turn',
        })),
    getSessionContext: async (sessionId) => {
      const meta = await maker.getSessionMeta(sessionId);
      if (!meta || isIneligibleSnapshotTarget(meta.workDir, meta.remoteHostId)) return null;
      return {
        workingDir: meta.workDir,
        agentKind: meta.agentKind as AgentKind,
        workspaceKind: meta.workspaceKind,
        remoteHostId: meta.remoteHostId,
        ...(meta.agentDeviceId ? { savepointRewind: true } : {}),
      };
    },
    resolveAnchor: async (sessionId) => (await getLatestUserMessage(sessionId))?.clientId,
    createShadowSavepoint: deps.createShadowSavepoint ?? createShadowSavepoint,
    createShadowMarker: deps.createShadowMarker ?? createShadowMarker,
    logger,
  });
}
