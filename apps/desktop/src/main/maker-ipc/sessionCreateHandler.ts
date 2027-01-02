import { assertSessionCreationCurrent, currentSessionCreationSignal, runSessionCreationAttempt } from '../localDb/sessionRuntimeCleanup.js';
import { LOCAL_AGENT_CLIENT, type EngineKind } from '@cindy/maker-core';
import { CREATE_SESSION_AND_ENQUEUE_CHANNEL, isScopedPeer } from '@cindy/device-link';

import { MAKER_INVOKE } from './channels.js';
import type { IpcHandlerRegistry } from './ipcHandlerRegistry.js';
import type { IpcErrorCode } from '../../shared/ipc-errors.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import { getDeviceLinkInvokeContext, readDeviceLinkModelSelectionOrigin } from '../device-link/invoke-context.js';
import {
  type MakerSessionCreateOpts,
  readCreateSessionOpts,
  withCreateSessionStderr,
} from './sessionRequest.js';
import { createLogger } from '../logger.js';
import { isCredentialModeSwitchBusyError } from '../maker-host/codex-credential-switch.js';
import { throwIpcError } from '../utils/ipcValidate.js';

const log = createLogger('maker-ipc:session-create');

function remoteRouteErrorCode(err: unknown): IpcErrorCode | null {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes('[REMOTE_PROVIDER_UPDATING]')) return 'REMOTE_PROVIDER_UPDATING';
  if (msg.includes('[REMOTE_PROVIDER_UNSUPPORTED]')) return 'REMOTE_PROVIDER_UNSUPPORTED';
  if (msg.includes('[REMOTE_NATIVE_OAUTH_UNAVAILABLE]')) return 'REMOTE_NATIVE_OAUTH_UNAVAILABLE';
  if (msg.includes('[CLAUDE_SUBSCRIPTION_WORKSPACE_OVERRIDE]')) return 'CLAUDE_SUBSCRIPTION_WORKSPACE_OVERRIDE';
  if (msg.includes('[REMOTE_GATEWAY_ENDPOINT_UNAVAILABLE]'))
    return 'REMOTE_GATEWAY_ENDPOINT_UNAVAILABLE';
  if (msg.includes('[REMOTE_LOCAL_ONLY_PROVIDER]')) return 'REMOTE_LOCAL_ONLY_PROVIDER';
  if (msg.includes('[LOCAL_OLLAMA_NOT_READY]')) return 'LOCAL_OLLAMA_NOT_READY';
  return null;
}

type CreateSessionLogRouteSource = 'model-group' | 'plugin-engine' | 'remote-agent-device' | 'direct';

function normalizeDiagnosticId(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function inferCreateSessionRouteSource(
  o: MakerSessionCreateOpts,
  agentDeviceId: string | null,
  modelGroupBound = false,
): CreateSessionLogRouteSource {
  if (modelGroupBound || (typeof o.modelGroup === 'string' && o.modelGroup.trim() !== '')) return 'model-group';
  if (o.agentKind === 'acp') return 'plugin-engine';
  if (agentDeviceId !== null) return 'remote-agent-device';
  return 'direct';
}

export function buildCreateSessionLogFields(
  o: MakerSessionCreateOpts,
  extra: {
    workDir: string;
    providedId: boolean;
    usedOrcaInstructions: boolean;
    usedProjectContext: boolean;
    deferredRuntimeStart?: boolean;
    modelGroupBound?: boolean;
  },
): Record<string, unknown> {
  const providerId = normalizeDiagnosticId(o.providerId);
  const agentDeviceId = normalizeDiagnosticId(o.agentDeviceId);
  return {
    agentKind: o.agentKind,
    model: o.model,
    providerId,
    agentDeviceId,
    routeSource: inferCreateSessionRouteSource(o, agentDeviceId, extra.modelGroupBound === true),
    fastMode: o.fastMode ?? 'default',
    workDir: extra.workDir,
    providedId: extra.providedId,
    usedOrcaInstructions: extra.usedOrcaInstructions,
    usedProjectContext: extra.usedProjectContext,
    extraDirsCount: o.extraDirs?.length ?? 0,
    ...(extra.deferredRuntimeStart ? { deferredRuntimeStart: true } : {}),
  };
}

export interface MakerSessionCreateResultSession {
  id: string;
  agentKind: EngineKind;
  workDir: string;
  capabilities: unknown;
}

export interface MakerSessionCreateHandlerDeps<
  TSession extends MakerSessionCreateResultSession = MakerSessionCreateResultSession,
> {
  creationOwner?: () => object;
  isUnpersistedTask?: (sessionId: string) => Promise<boolean>;
  closeCancelledSession?: (session: TSession) => Promise<void>;
  prepareSession?: (opts: MakerSessionCreateOpts) => Promise<{
    sessionId: string;
    agentKind: string;
    workDir: string;
    session: unknown;
  } | null>;
  bootstrapSession(opts: MakerSessionCreateOpts): Promise<{
    session: TSession;
    didCreateSessionRow: boolean;
    didInjectOrcaInstructions: boolean;
    didInjectProjectContext: boolean;
  }>;
  markOrcaRoleIfNeeded(
    sessionId: string,
    orcaRole: MakerSessionCreateOpts['orcaRole'],
  ): Promise<void>;
  markKnownNonOrcaIfApplicable(sessionId: string, opts: MakerSessionCreateOpts): void;
  allocateDialogueWorkspace?: (sessionId: string, nowMs: number) => string;
  createSessionId?: () => string;
  now?: () => number;
  withSessionLock?: <T>(sessionId: string, task: () => Promise<T>) => Promise<T>;
  sendWorkerReadyMessage(session: TSession): void;
  notifyPluginSessionCreated(input: { sessionId: string }): void;
  broadcastSessionCreated(sessionId: string): void;
  isModelGroupBound?: (sessionId: string) => boolean;
  logCreateSession(fields: Record<string, unknown>): void;
  warnStderr(agentKind: EngineKind, line: string): void;
}

export function registerMakerSessionCreateHandler<TSession extends MakerSessionCreateResultSession>(
  registry: IpcHandlerRegistry,
  deps: MakerSessionCreateHandlerDeps<TSession>,
): void {
  registry.handle(MAKER_INVOKE.CREATE_SESSION, async (_e, opts: unknown) => {
    const o = withCreateSessionStderr(
      readCreateSessionOpts(opts, {
        allocateDialogueWorkspace: deps.allocateDialogueWorkspace,
        createSessionId: deps.createSessionId,
        now: deps.now,
      }),
      deps.warnStderr,
    );

    const run = async () => {
      assertSessionCreationCurrent();
      const channel = getDeviceLinkInvokeContext()?.channel;
      const isUnpersistedTask = deps.isUnpersistedTask;
      if (owner && explicitSessionId && isUnpersistedTask && readDeviceLinkModelSelectionOrigin() === 'owner'
        && (channel === MAKER_INVOKE.CREATE_SESSION || channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL)) {
        o.isNewMakerTask = async () => {
          assertSessionCreationCurrent();
          if (o.id !== explicitSessionId || o.workspaceKind !== 'project' || !o.projectDir
            || !o.agentDeviceId || isProviderShareAgentDeviceId(o.agentDeviceId) || isScopedPeer(o.agentDeviceId)
            || o.resumeSessionId || o.remoteHostId || o.deviceHosted || o[LOCAL_AGENT_CLIENT]
            || o.orcaRole || o.vendorOptions?.orcaRole || o.reviewMode || o.readOnlyTools || o.botRuntimeProfile
            || o.makerMemoryEnabled !== undefined || o.makerMemoryIndexSnapshot !== undefined
            || o.makerMemoryScopeKey !== undefined || o.makerMemoryProjectDir !== undefined || o.makerMemorySwitchOwned) return false;
          const fresh = await isUnpersistedTask(explicitSessionId).catch(() => false);
          assertSessionCreationCurrent();
          return fresh;
        };
      }
      if (o.deferRuntimeStart === true && o.id && o.workspaceKind === 'dialogue'
        && !o.remoteHostId && !o.agentDeviceId && !o.orcaRole && !o.resumeSessionId
        && o.agentKind !== 'acp' && deps.prepareSession) {
        const prepared = await deps.prepareSession(o);
        assertSessionCreationCurrent();
        if (prepared) {
          deps.logCreateSession(
            buildCreateSessionLogFields(o, {
              workDir: prepared.workDir,
              providedId: true,
              usedOrcaInstructions: false,
              usedProjectContext: false,
              deferredRuntimeStart: true,
              modelGroupBound: deps.isModelGroupBound?.(prepared.sessionId) === true,
            }),
          );
          deps.markKnownNonOrcaIfApplicable(prepared.sessionId, o);
          deps.broadcastSessionCreated(prepared.sessionId);
          return prepared;
        }
      }
      let bootstrapped: Awaited<ReturnType<typeof deps.bootstrapSession>>;
      try {
        bootstrapped = await deps.bootstrapSession(o);
      } catch (err) {
        if (isCredentialModeSwitchBusyError(err)) {
          throwIpcError('CREDENTIAL_SWITCH_BUSY', err.message);
        }
        const remoteRouteCode = remoteRouteErrorCode(err);
        if (remoteRouteCode) {
          const msg = err instanceof Error ? err.message : String(err);
          if (remoteRouteCode !== 'REMOTE_PROVIDER_UPDATING' && !(err instanceof Error && err.name === 'AbortError')) {
            log.warn('session create route admission failed %j', { code: remoteRouteCode });
          }
          throwIpcError(remoteRouteCode, msg);
        }
        throw err;
      }
      const { session, didInjectOrcaInstructions, didInjectProjectContext } = bootstrapped;

      const signal = currentSessionCreationSignal(session.id);
      let closing = false;
      const closeCancelled = () => {
        if (closing) return;
        closing = true;
        void deps.closeCancelledSession?.(session).catch(error => {
          deps.warnStderr(session.agentKind, 'Cancelled creation cleanup failed: ' + String(error));
        });
      };
      signal?.addEventListener('abort', closeCancelled, { once: true });
      if (signal?.aborted) closeCancelled();
      try {
        assertSessionCreationCurrent();
        deps.logCreateSession(
          buildCreateSessionLogFields(o, {
            workDir: o.workingDir,
            providedId: !!o.id,
            usedOrcaInstructions: didInjectOrcaInstructions,
            usedProjectContext: didInjectProjectContext,
            modelGroupBound: deps.isModelGroupBound?.(session.id) === true,
          }),
        );

        if (o.orcaRole === 'lead') {
          await deps.markOrcaRoleIfNeeded(session.id, o.orcaRole);
        }
        assertSessionCreationCurrent();
        deps.markKnownNonOrcaIfApplicable(session.id, o);
        if (o.orcaRole === 'worker' && !o.resumeSessionId) {
          deps.sendWorkerReadyMessage(session);
        }
        if (bootstrapped.didCreateSessionRow && !o.orcaRole && !o.resumeSessionId) {
          deps.notifyPluginSessionCreated({ sessionId: session.id });
        }
        deps.broadcastSessionCreated(session.id);

        return {
          sessionId: session.id,
          agentKind: session.agentKind,
          workDir: session.workDir,
          capabilities: session.capabilities,
          usedProjectContext: didInjectProjectContext,
        };
      } finally { signal?.removeEventListener('abort', closeCancelled); }
    };

    const explicitSessionId = typeof o.id === 'string' && o.id ? o.id : null;
    const owner = deps.creationOwner?.();
    const create = () => {
      if (owner && deps.creationOwner?.() !== owner) {
        throw new Error('[REMOTE_AGENT_EXPIRED] The task owner has changed.');
      }
      return explicitSessionId && deps.creationOwner
        ? runSessionCreationAttempt(explicitSessionId, deps.creationOwner, run)
        : run();
    };
    return explicitSessionId && deps.withSessionLock
      ? deps.withSessionLock(explicitSessionId, create)
      : create();
  });
}
