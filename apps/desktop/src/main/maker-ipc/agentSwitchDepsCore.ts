import { eq } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';
import type { MakerSessionCreateOpts as CreateOpts } from './sessionRequest.js';
import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { dbToMakerAgentKind, dbToMakerEngineKind, isPluginEngineKind } from '../../shared/agentKindConversion.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { setThinkingEnabledInMemory } from '../maker-host/newMakerDefaultsCache.js';
import { MAKER_PUSH } from './channels.js';
import { lookupVerifiedContextWindow } from './contextOverflowRollover.js';
import { describeErrorChain } from '../utils/errorChain.js';
import type { MakerSessionAgentSwitchHandlerDeps, NativeHistoryResume } from './sessionAgentSwitchHandler.js';

type SwitchDeps = MakerSessionAgentSwitchHandlerDeps;
type ResolveConfiguredContextWindow = typeof import('../maker-host/model-context-settings.js').resolveConfiguredContextWindow;

export const readAgentSwitchSessionRow: SwitchDeps['getSessionRow'] = async (sessionId) => {
    const db = getDbClient().drizzle;
    const [row] = await db
      .select({
        id: sessions.id,
        agentKind: sessions.agentKind,
        model: sessions.model,
        providerId: sessions.providerId,
        effort: sessions.effort,
        status: sessions.status,
        remoteHostId: sessions.remoteHostId,
        orcaRole: sessions.orcaRole,
        orcaRemoteLead: sessions.orcaRemoteLead,
        sdkSessionId: sessions.sdkSessionId,
        contextTokens: sessions.contextTokens,
        planModeEnabled: sessions.planModeEnabled,
        workingDir: sessions.workingDir,
        source: sessions.source,
        agentDeviceId: sessions.agentDeviceId,
        permissionMode: sessions.permissionMode,
        fastMode: sessions.fastMode,
        scheduledModelBaseline: sessions.scheduledModelBaseline,
      })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    return row ?? null;
};

export function withVerifiedContextWindow<Patch extends Parameters<SwitchDeps['applyAgentSwitchToDb']>[1]>(
  patch: Patch,
  resolveConfiguredContextWindow: ResolveConfiguredContextWindow,
): Patch & { contextWindow?: number } {
  const movingToOtherDevice = typeof patch.agentDeviceId === 'string';
  const verifiedWindow = movingToOtherDevice || isPluginEngineKind(patch.agentKind) ? undefined : lookupVerifiedContextWindow(
    (agentKind, modelId, pid) =>
      resolveConfiguredContextWindow(
        getActiveCatalog(),
        dbToMakerAgentKind(agentKind || patch.agentKind),
        pid,
        modelId,
      ),
    patch.model,
    patch.providerId ?? null,
    dbToMakerAgentKind(patch.agentKind),
  );
  return {
    ...patch,
    ...(verifiedWindow ? { contextWindow: verifiedWindow } : {}),
  };
}

export function createAgentSwitchDbApply(
  applyAgentSwitchToSessionRow: (
    sessionId: string,
    patch: Parameters<SwitchDeps['applyAgentSwitchToDb']>[1] & { contextWindow?: number | null },
    commit?: Parameters<SwitchDeps['applyAgentSwitchToDb']>[2],
    admission?: Parameters<SwitchDeps['applyAgentSwitchToDb']>[3],
  ) => Promise<void>,
  resolveConfiguredContextWindow: ResolveConfiguredContextWindow,
): SwitchDeps['applyAgentSwitchToDb'] {
  return async (sessionId, patch, modelChoiceCommit, admission) => {
      const nextPatch = withVerifiedContextWindow(patch, resolveConfiguredContextWindow);
      if (admission) await applyAgentSwitchToSessionRow(sessionId, nextPatch, modelChoiceCommit, admission);
      else if (modelChoiceCommit) await applyAgentSwitchToSessionRow(sessionId, nextPatch, modelChoiceCommit);
      else await applyAgentSwitchToSessionRow(sessionId, nextPatch);
  };
}

export function createAgentSwitchBoundaryInsert(
  createDbMessage: (
    sessionId: string,
    body: { clientId: string; role: 'agent_switch'; content: Parameters<SwitchDeps['insertBoundaryMessage']>[1] },
    publication?: Parameters<SwitchDeps['insertBoundaryMessage']>[2],
    admission?: Parameters<SwitchDeps['insertBoundaryMessage']>[3],
  ) => Promise<unknown>,
): SwitchDeps['insertBoundaryMessage'] {
  return async (sessionId, content, publication, admission) => {
    admission?.assertCurrent?.();
    const clientId = `agent-switch:${createId()}`;
    const body = { clientId, role: 'agent_switch' as const, content };
    if (admission) await createDbMessage(sessionId, body, publication, admission);
    else if (publication) await createDbMessage(sessionId, body, publication);
    else await createDbMessage(sessionId, body);
    return clientId;
  };
}

export interface SwitchedSessionBootstrapPorts {
  getActiveAppSession(): { generation: number };
  buildCreateOptsWithStderr(opts: CreateOpts): CreateOpts;
  resolveSwitchedSessionVendorOptions(sessionId: string): Record<string, unknown> | undefined;
  synthesizeOrcaVendorOptionsFromDb(sessionId: string, opts: CreateOpts): Promise<unknown>;
  readSessionExtraDirsFromDb(sessionId: string): Promise<string[]>;
  directoryGrantsForRuntime(dirs: readonly string[]): Partial<CreateOpts>;
  readSessionWritableDirsFromDb(sessionId: string): Promise<string[]>;
  prepareWorkingDirForStart(
    sessionId: string,
    workingDir: CreateOpts['workingDir'],
    agentKind: CreateOpts['agentKind'],
    remoteHostId: CreateOpts['remoteHostId'],
  ): Promise<boolean>;
  ensureRemoteReadyForSessionStart(params: { createOpts?: unknown }): Promise<unknown>;
  bootstrapSession(opts: CreateOpts, assertAccess?: () => void, nativeHistoryResume?: NativeHistoryResume): Promise<unknown>;
  broadcastSessionCreated(sessionId: string): void;
  log: { warn(message: string, meta?: Record<string, unknown>): void };
}

export function createSwitchedSessionBootstrap({
  getActiveAppSession, buildCreateOptsWithStderr, resolveSwitchedSessionVendorOptions,
  synthesizeOrcaVendorOptionsFromDb, readSessionExtraDirsFromDb, directoryGrantsForRuntime,
  readSessionWritableDirsFromDb, prepareWorkingDirForStart, ensureRemoteReadyForSessionStart, bootstrapSession,
  broadcastSessionCreated, log,
}: SwitchedSessionBootstrapPorts): SwitchDeps['bootstrapSwitchedSession'] {
  return async (sessionId, opts) => {
      const ownerGeneration = getActiveAppSession().generation;
      const assertOwner = () => {
        opts?.assertCurrent?.();
        if (getActiveAppSession().generation !== ownerGeneration) throw new Error('REMOTE_AGENT_ACCOUNT_CHANGED');
      };
      assertOwner();
      const db = getDbClient().drizzle;
      const [row] = await db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1);
      assertOwner();
      if (!row) throw new Error(`session ${sessionId} row missing after agent switch`);
      if (!row.workingDir) {
        throw new Error(`session ${sessionId} has no workingDir; cannot bootstrap switched engine`);
      }
      const co = buildCreateOptsWithStderr({
        id: sessionId,
        agentKind: dbToMakerEngineKind(row.agentKind),
        workingDir: row.workingDir,
        workspaceKind: row.workspaceKind,
        projectDir: row.projectDir,
        model: row.model ?? undefined,
        providerId: row.providerId,
        effort: (row.effort ?? undefined) as CreateOpts['effort'],
        fastMode: (row.fastMode ?? false),
        permissionMode: (row.permissionMode ?? 'ask') as CreateOpts['permissionMode'],
        planMode: row.agentKind !== 'acp' && Boolean(row.planModeEnabled),
        ...(opts?.thinkingEnabled !== undefined
          ? { thinkingEnabled: opts.thinkingEnabled }
          : {}),
        title: row.title ?? undefined,
        resumeSessionId: row.sdkSessionId ?? undefined,
        remoteHostId: row.remoteHostId ?? undefined,
        vendorOptions: resolveSwitchedSessionVendorOptions(sessionId),
      });
      if (row.orcaRole) await synthesizeOrcaVendorOptionsFromDb(sessionId, co);
      if (co.extraDirs === undefined) {
        try {
          const extraDirs = await readSessionExtraDirsFromDb(sessionId);
          if (extraDirs.length > 0) Object.assign(co, directoryGrantsForRuntime(extraDirs));
        } catch (err) {
          log.warn('agent-switch bootstrap: read extra_dirs from DB failed (non-fatal)', {
            sessionId,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (co.writableDirs === undefined) {
        const writableDirs = await readSessionWritableDirsFromDb(sessionId).catch(() => []);
        if (writableDirs.length > 0) co.writableDirs = writableDirs;
      }
      assertOwner();
      const workingDirReady = await prepareWorkingDirForStart(sessionId, co.workingDir, co.agentKind, co.remoteHostId)
        .catch((err: unknown) => {
          log.warn('agent-switch bootstrap: working directory check failed', { sessionId, err: describeErrorChain(err) });
          return null;
        });
      assertOwner();
      if (workingDirReady === false) {
        log.warn('agent-switch bootstrap: working directory not ready before engine start', { sessionId });
      }
      await ensureRemoteReadyForSessionStart({ createOpts: co });
      assertOwner();
      await bootstrapSession(co, assertOwner, opts?.nativeHistoryResume);
      assertOwner();
      broadcastSessionCreated(sessionId);
  };
}

export function createRememberThinkingIntent(ports: {
  broadcastToAllWindows: (channel: string, payload: unknown) => void;
}): NonNullable<SwitchDeps['rememberThinkingIntent']> {
  const { broadcastToAllWindows } = ports;
  return ({ agentKind, providerId, model, thinking }) => {
    setThinkingEnabledInMemory(agentKind, providerId, model, thinking);
    broadcastToAllWindows(MAKER_PUSH.DRAFT_PREF_APPLY, {
      agent: agentKind,
      providerId: providerId ?? '',
      modelId: model,
      active: false,
      thinking,
    });
  };
}
