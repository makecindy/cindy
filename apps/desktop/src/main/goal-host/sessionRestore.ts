import type { Session, SessionMeta } from '@cindy/maker-core';

import { getSessionRowSnapshot } from '../localDb/ipc/sessions.js';
import { markOrcaMcpHydratedIfNeeded } from '../maker-ipc/orcaMcpHydrationCache.js';
import { preparePersistedOrcaSessionStart } from '../maker-ipc/orcaSessionStartOptions.js';
import type { MakerSessionCreateOpts } from '../maker-ipc/sessionRequest.js';
import { wireSessionToIpc } from '../maker-ipc/register.js';
import { isPluginEngineTask } from '../maker-host/engineKind.js';
import { hydrateSessionProvider } from '../maker-host/session-provider-store.js';
import {
  whenColdCodexMarkerSweepSettled,
  whenUserPromptInvalidationSettled,
} from '../maker-host/user-prompt-runtime-invalidation.js';
import { applyStartupUserPrompt, readStartupUserPrompt, type StartupUserPromptSnapshot } from '../maker-host/userPromptStartup.js';
import type { SessionLike } from './types.js';

type GoalRestoreLiveSession = SessionLike;

interface GoalSessionRestoreMaker {
  getSession(sessionId: string): GoalRestoreLiveSession | undefined;
  getSessionMeta(sessionId: string): Promise<SessionMeta | null>;
  createSession(opts: MakerSessionCreateOpts): Promise<Session>;
  readLatestStartupUserPrompt?(
    read: () => Promise<{ userPrompt: string; revision: string }> | { userPrompt: string; revision: string },
  ): Promise<StartupUserPromptSnapshot>;
}

interface GoalSessionRow {
  providerId: string | null;
}

export interface RestoreGoalSessionDeps {
  maker: GoalSessionRestoreMaker;
  warn(message: string, meta: Record<string, unknown>): void;
  getSessionRow?: (sessionId: string) => Promise<GoalSessionRow | null>;
  hydrateProvider?: (sessionId: string, providerId: string | null) => void;
  prepareOrcaStart?: (sessionId: string, opts: MakerSessionCreateOpts) => Promise<boolean>;
  markOrcaHydrated?: (sessionId: string, opts: MakerSessionCreateOpts) => void;
  wireSession?: (session: Session) => void;
  readLatestStartupPrompt?: () => Promise<StartupUserPromptSnapshot>;
  waitUserPromptInvalidationSettled?: () => Promise<void>;
}

export async function restoreSessionForGoal(
  sessionId: string,
  deps: RestoreGoalSessionDeps,
): Promise<SessionLike | undefined> {
  const retireIfStale = async (candidate: SessionLike): Promise<boolean> => {
    if (candidate.hasStartedClosing?.()) return true;
    if (!candidate.hasPendingSoftRetirement?.()) return false;
    return (await candidate.closeAfterCurrentTurn?.({ soft: true })) === 'closed';
  };
  const live = deps.maker.getSession(sessionId);
  if (live && live.getStatus?.() !== 'error') {
    await (deps.waitUserPromptInvalidationSettled ?? whenUserPromptInvalidationSettled)();
    if (!(await retireIfStale(live))) return live;
  }

  const meta = await deps.maker.getSessionMeta(sessionId).catch(() => null);
  if (!meta) {
    deps.warn('[goal-host] cannot resume session (no meta)', { sessionId });
    return undefined;
  }
  const pluginEngine = isPluginEngineTask(meta);

  try {
    const row = await (deps.getSessionRow ?? getSessionRowSnapshot)(sessionId);
    const baseOpts: MakerSessionCreateOpts = {
      id: sessionId,
      agentKind: meta.agentKind,
      workingDir: meta.workDir,
      model: meta.model,
      effort: meta.effort,
      permissionMode: meta.permissionMode,
      fastMode: meta.fastMode,
      resumeSessionId: meta.sdkSessionId,
      remoteHostId: meta.remoteHostId,
      ...(pluginEngine && meta.agentDeviceId ? { agentDeviceId: meta.agentDeviceId } : {}),
      ...(pluginEngine ? { fastMode: false } : {}),
      providerId: row?.providerId,
    };

    const localTask = !pluginEngine && !baseOpts.remoteHostId && !baseOpts.agentDeviceId;
    const readPrompt = deps.readLatestStartupPrompt
      ?? (deps.maker.readLatestStartupUserPrompt
        ? () => deps.maker.readLatestStartupUserPrompt!(readStartupUserPrompt)
        : undefined);
    (deps.hydrateProvider ?? hydrateSessionProvider)(sessionId, row?.providerId ?? null);
    const maxAttempts = 3;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const opts = { ...baseOpts };
      if (localTask) {
        if (baseOpts.agentKind === 'codex') {
          await whenColdCodexMarkerSweepSettled();
        }
        if (readPrompt) {
          const snapshot = await readPrompt();
          if (snapshot.status === 'read-failed') {
            throw new Error('GOAL_STARTUP_PROMPT_READ_FAILED: preference read rejected; deferring restore');
          }
          applyStartupUserPrompt(opts, snapshot);
        }
      }
      await (deps.prepareOrcaStart ?? preparePersistedOrcaSessionStart)(sessionId, opts);
      const session = await deps.maker.createSession(opts);
      if (localTask && await retireIfStale(session)) continue;
      (deps.markOrcaHydrated ?? markOrcaMcpHydratedIfNeeded)(session.id, opts);
      (deps.wireSession ?? wireSessionToIpc)(session);
      return session;
    }
    deps.warn('[goal-host] all restore attempts retired during startup', { sessionId });
    return undefined;
  } catch (err) {
    deps.warn('[goal-host] ensureSession createSession failed', {
      sessionId,
      error: String(err),
    });
    return undefined;
  }
}
