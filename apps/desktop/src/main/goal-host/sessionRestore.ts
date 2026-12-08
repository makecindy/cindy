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
import { readWindowUserPrompt } from '../maker-host/userPromptWindowRead.js';
import type { SessionLike } from './types.js';

type GoalRestoreLiveSession = SessionLike;

interface GoalSessionRestoreMaker {
  getSession(sessionId: string): GoalRestoreLiveSession | undefined;
  getSessionMeta(sessionId: string): Promise<SessionMeta | null>;
  createSession(opts: MakerSessionCreateOpts): Promise<Session>;
  readLatestStartupUserPrompt?(
    read: () => string | undefined | Promise<string | undefined>,
  ): Promise<
    | { status: 'ok'; userPrompt: string | undefined; generation: number }
    | { status: 'read-failed'; generation: number }
  >;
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
  readLatestStartupPrompt?: () => Promise<
    | { status: 'ok'; userPrompt: string | undefined; generation: number }
    | { status: 'read-failed'; generation: number }
  >;
  waitUserPromptInvalidationSettled?: () => Promise<void>;
}

export async function restoreSessionForGoal(
  sessionId: string,
  deps: RestoreGoalSessionDeps,
): Promise<SessionLike | undefined> {
  const live = deps.maker.getSession(sessionId);
  if (live && live.getStatus?.() !== 'error') {
    await (deps.waitUserPromptInvalidationSettled ?? whenUserPromptInvalidationSettled)();
    const closingNow = live.hasStartedClosing?.()
      ? true
      : live.hasPendingSoftRetirement?.()
        ? (await live.closeAfterCurrentTurn?.({ soft: true })) === 'closed'
        : false;
    if (!closingNow) return live;
  }

  const meta = await deps.maker.getSessionMeta(sessionId).catch(() => null);
  if (!meta) {
    deps.warn('[goal-host] cannot resume session (no meta)', { sessionId });
    return undefined;
  }
  const pluginEngine = isPluginEngineTask(meta);

  try {
    const row = await (deps.getSessionRow ?? getSessionRowSnapshot)(sessionId);
    const opts: MakerSessionCreateOpts = {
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

    await (deps.prepareOrcaStart ?? preparePersistedOrcaSessionStart)(sessionId, opts);
    (deps.hydrateProvider ?? hydrateSessionProvider)(sessionId, row?.providerId ?? null);

    const applyFreshStartupPrompt = async (): Promise<void> => {
      const readLatestStartupPrompt = deps.readLatestStartupPrompt
        ?? (deps.maker.readLatestStartupUserPrompt
          ? () => deps.maker.readLatestStartupUserPrompt!(readWindowUserPrompt)
          : undefined);
      if (!readLatestStartupPrompt) return;
      const fresh = await readLatestStartupPrompt();
      if (fresh.status === 'read-failed') {
        throw new Error(
          `GOAL_STARTUP_PROMPT_READ_FAILED: preference read rejected; deferring restore`,
        );
      }
      if (typeof fresh.userPrompt !== 'string') {
        // @preserve never-set preference: pin the read generation so a later save sweeps this runtime.
        (opts as { startupUserPromptGeneration?: number }).startupUserPromptGeneration = fresh.generation;
        return;
      }
      const mutable = opts as {
        userPrompt?: string;
        hostStartupPreferences?: { userPrompt?: string };
        startupUserPromptGeneration?: number;
      };
      mutable.userPrompt = fresh.userPrompt;
      mutable.hostStartupPreferences = {
        ...mutable.hostStartupPreferences,
        userPrompt: fresh.userPrompt,
      };
      mutable.startupUserPromptGeneration = fresh.generation;
    };
    const localTask = !pluginEngine && !opts.remoteHostId && !opts.agentDeviceId;
    if (localTask) {
      await whenColdCodexMarkerSweepSettled();
      await applyFreshStartupPrompt();
    }

    let session = await deps.maker.createSession(opts);
    if (localTask && session.hasStartedClosing()) {
      await applyFreshStartupPrompt();
      const rebuilt = await deps.maker.createSession(opts);
      if (!rebuilt.hasStartedClosing()) session = rebuilt;
    }
    (deps.markOrcaHydrated ?? markOrcaMcpHydratedIfNeeded)(session.id, opts);
    (deps.wireSession ?? wireSessionToIpc)(session);
    return session;
  } catch (err) {
    deps.warn('[goal-host] ensureSession createSession failed', {
      sessionId,
      error: String(err),
    });
    return undefined;
  }
}
