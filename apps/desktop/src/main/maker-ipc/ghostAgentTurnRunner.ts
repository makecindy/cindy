import type { SessionMeta } from '@cindy/maker-core';
import { sanitizeSourceName } from '@cindy/maker-shared/message-source';
import type { ModelGroupSessionBinding } from '../model-groups/sessionBindings.js';
import type { GhostAgentTurnRunner, GhostAgentTurnRunResult } from '../cindy-brain/agentSlot.js';

type GhostAgentSendResult =
  | { ok: true; targetSessionId: string; wakeKind: 'created' | 'resumed' | 'already-active' | 'queued' | 'provisioning' | 'steered' }
  | Extract<GhostAgentTurnRunResult, { ok: false }>;

export interface GhostAgentTurnRunnerDeps {
  readSessionMeta(id: string): Promise<Pick<SessionMeta, 'remoteHostId' | 'agentDeviceId'> | null>;
  admitLocalSession(id: string): Promise<ModelGroupSessionBinding | void>;
  readPluginName(id: string): string | null | undefined;
  send(params: {
    sourcePlugin: { pluginId: string; name?: string };
    targetSessionId?: string;
    dispatcherSessionId?: string;
    message: string;
    persistedContent: string;
    inheritSourcePermissionMode?: boolean;
    resumeWithStoredPermissionMode?: boolean;
    title?: string;
  }): Promise<GhostAgentSendResult>;
  readLatestAssistant(id: string): Promise<{ clientId: string | null } | undefined>;
  forkSessionAtMessage(sessionId: string, messageId: string, fallbackBinding?: ModelGroupSessionBinding): Promise<{ id: string }>;
  broadcastSessionCreated(id: string): void;
}

export type LocalGhostSessionMeta = Pick<
  SessionMeta,
  'agentKind' | 'model' | 'providerId' | 'effort' | 'remoteHostId' | 'agentDeviceId'
>;

export function createLocalGhostSessionAdmission(deps: {
  captureOwner(): () => void;
  readSessionMeta(id: string): Promise<LocalGhostSessionMeta | null>;
  hasPendingAgentSwitch(id: string): boolean;
  admitBuiltinSession(id: string): Promise<unknown>;
  admitPluginEngineSession(source: LocalGhostSessionMeta): unknown;
  readSmartRouteFallback?(id: string): Promise<ModelGroupSessionBinding | null>;
}): GhostAgentTurnRunnerDeps['admitLocalSession'] {
  return async (sessionId) => {
    const assertOwner = deps.captureOwner();
    assertOwner();
    const meta = await deps.readSessionMeta(sessionId);
    assertOwner();
    try {
      if (meta?.agentKind === 'acp') {
        if (deps.hasPendingAgentSwitch(sessionId)) {
          throw new Error('发起任务正在切换模型，请稍后重试');
        }
        deps.admitPluginEngineSession(meta);
      } else {
        await deps.admitBuiltinSession(sessionId);
      }
    } catch (error) {
      assertOwner();
      if (meta && !deps.hasPendingAgentSwitch(sessionId)) {
        const fallbackBinding = await deps.readSmartRouteFallback?.(sessionId);
        assertOwner();
        if (fallbackBinding && !deps.hasPendingAgentSwitch(sessionId)) return fallbackBinding;
      }
      throw error;
    }
  };
}

export function createGhostAgentTurnRunner(deps: GhostAgentTurnRunnerDeps): GhostAgentTurnRunner {
  return async (request) => {
    const dispositionForWakeKind = (
      wakeKind: Extract<GhostAgentSendResult, { ok: true }>['wakeKind'],
    ): 'created' | 'resumed' | 'active' | 'queued' => {
      switch (wakeKind) {
        case 'created':
        case 'provisioning':
          return 'created';
        case 'resumed':
          return 'resumed';
        case 'already-active':
        case 'steered':
          return 'active';
        case 'queued':
          return 'queued';
      }
    };

    let fallbackBinding: ModelGroupSessionBinding | void = undefined;
    try {
      const source = await deps.readSessionMeta(request.sourceSessionId);
      if (!source?.remoteHostId && !source?.agentDeviceId) {
        fallbackBinding = await deps.admitLocalSession(request.sourceSessionId);
      }
    }
    catch (error) { return { ok: false, errorCode: 'MODEL_UNAVAILABLE',
      message: error instanceof Error ? error.message : '任务模型不可用，请在任务中重新选择' }; }

    const agentRunPluginName = sanitizeSourceName(deps.readPluginName(request.ghostId));
    const agentRunSourcePlugin = {
      pluginId: request.ghostId,
      ...(agentRunPluginName ? { name: agentRunPluginName } : {}),
    };

    if (request.mode === 'new') {
      const result = await deps.send({
        sourcePlugin: agentRunSourcePlugin,
        dispatcherSessionId: request.sourceSessionId,
        message: request.prompt,
        persistedContent: request.persistedContent,
        inheritSourcePermissionMode: true,
        ...(request.title ? { title: request.title } : {}),
      });
      if (!result.ok) return result;
      return {
        ok: true,
        sessionId: result.targetSessionId,
        disposition: dispositionForWakeKind(result.wakeKind),
      };
    }

    if (request.mode === 'continue') {
      const result = await deps.send({
        sourcePlugin: agentRunSourcePlugin,
        targetSessionId: request.sourceSessionId,
        message: request.prompt,
        persistedContent: request.persistedContent,
        resumeWithStoredPermissionMode: true,
      });
      if (!result.ok) return result;
      return {
        ok: true,
        sessionId: result.targetSessionId,
        disposition: dispositionForWakeKind(result.wakeKind),
      };
    }

    const latestAssistant = await deps.readLatestAssistant(request.sourceSessionId);
    if (!latestAssistant?.clientId) {
      return {
        ok: false,
        errorCode: 'NO_PRIOR_ASSISTANT',
        message: '原任务还没有可用于分叉的 Agent 回复',
      };
    }

    let forkedSessionId: string;
    try {
      const forked = await deps.forkSessionAtMessage(
        request.sourceSessionId, latestAssistant.clientId, fallbackBinding ?? undefined,
      );
      forkedSessionId = forked.id;
      deps.broadcastSessionCreated(forked.id);
    } catch (err) {
      const code = (err as { code?: string }).code;
      const message = err instanceof Error ? err.message : String(err);
      if (code === 'SOURCE_NOT_FOUND' || code === 'MESSAGE_NOT_FOUND') {
        return { ok: false, errorCode: 'NOT_FOUND', message };
      }
      if (code === 'SOURCE_NEVER_RAN' || code === 'NO_PRIOR_ASSISTANT') {
        return { ok: false, errorCode: code, message };
      }
      if (code === 'UNSUPPORTED_HISTORY') {
        return { ok: false, errorCode: 'FORK_UNSUPPORTED_HISTORY', message };
      }
      return { ok: false, errorCode: `FORK_${code ?? 'FAILED'}`, message };
    }

    const sent = await deps.send({
      sourcePlugin: agentRunSourcePlugin,
      targetSessionId: forkedSessionId,
      message: request.prompt,
      persistedContent: request.persistedContent,
      resumeWithStoredPermissionMode: true,
    });
    if (!sent.ok) return sent;
    return { ok: true, sessionId: forkedSessionId, disposition: 'forked' };
  };
}
