import {
  getSessionDeviceId,
  remoteProjectsStore,
} from '@/features/device-link/remoteProjectsStore';
import { invalidateLocalSessionReadFlight } from '@/lib/localSessionReadFlight';
import { isDataOwnerPushCurrent, isDataOwnerPushStampCurrent } from '@/contexts/dataOwnerGeneration';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import {
  accountCounterAtRequestStart,
  invalidationAtRequestStart,
  ownerTokenAtRequestStart,
  persistCachedMessages,
  sessionCacheInvalidationToken,
} from '@/features/device-link/mirrorCacheClient';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import type { Message, Session } from '@/lib/ccAgent.types';
import * as messageService from '@/lib/messageService';
import * as sessionService from '@/lib/sessionService';
import { extractIpcError } from '@/utils/ipcError';
import { createLogger } from '@/lib/logger';
import {
  foldNavFoldEvents,
  projectNavIndexDbRow,
  type NavFoldEvent,
  type NavIndexPageOptions,
  type NavIndexPageResult,
  type NavRailEntry,
} from '../../shared/messageNavIndex';
import type { TurnChangeSetUpdatedPayload } from '../../shared/turnChangeSet';
import type { LocalPluginOauthRequest, LocalPluginSecretRequest, LocalPluginConnectionRequest } from '../../shared/pluginOauth';
import { toRemoteInputInvokeArgs } from '../../shared/remoteInputWire';
import {
  INPUT_HANDOFF_ACTION_ID,
  INPUT_HANDOFF_GHOST_ID,
  isScopedPeer,
  isSharedTaskPeer,
  type InputHandoffPicture,
  type InputHandoffPresentation,
  type InputHandoffSubmission,
} from '@cindy/device-link';

type FullMaker = typeof window.electronAPI.maker;

export type RemoteCredentialSwitchOutcome =
  | { kind: 'applied'; sessionId: string }
  | { kind: 'failed'; sessionId: string; reason: 'apply-failed' | 'rollback-failed'; previousSettingsRetained?: boolean };

export function subscribeRemoteCredentialSwitchOutcome(
  sessionId: string,
  deviceId: string | undefined,
  callback: (outcome: RemoteCredentialSwitchOutcome) => void,
): () => void {
  if (!sessionId) return () => {};
  return window.electronAPI.deviceLink.onRemotePush((push, ownerStamp) => {
    const sourceDeviceId = deviceId ?? getStickySessionDeviceId(sessionId);
    if (!sourceDeviceId || push.deviceId !== sourceDeviceId || !isDeviceLinkRemotePushCurrent(push, ownerStamp)) return;
    const payload = push.payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
    const value = payload as Record<string, unknown>;
    if (value.sessionId !== sessionId) return;
    if (push.channel === 'maker:session-credential-switch-applied') {
      callback({ kind: 'applied', sessionId });
    } else if (push.channel === 'maker:session-credential-switch-failed' &&
      (value.reason === 'apply-failed' || value.reason === 'rollback-failed')) {
      callback({
        kind: 'failed', sessionId, reason: value.reason,
        ...(value.reason === 'apply-failed' && value.previousSettingsRetained === true ? { previousSettingsRetained: true } : {}),
      });
    }
  });
}

export function assistRemotePluginOauth(
  sessionId: string,
  request: Omit<LocalPluginOauthRequest, 'deviceId'>,
): Promise<{ accepted: boolean }> {
  const deviceId = getStickySessionDeviceId(sessionId);
  if (!deviceId) return Promise.reject(new Error('Remote authorization unavailable'));
  return window.electronAPI.maker.assistPluginOauth({ deviceId, ...request });
}

export function submitRemotePluginSecret(
  sessionId: string,
  request: Omit<LocalPluginSecretRequest, 'deviceId'>,
): Promise<{ accepted: boolean }> {
  const deviceId = getStickySessionDeviceId(sessionId);
  if (!deviceId) return Promise.reject(new Error('Remote authorization unavailable'));
  return window.electronAPI.maker.submitRemotePluginSecret({ deviceId, ...request });
}

export function submitRemotePluginConnection(sessionId: string, request: Omit<LocalPluginConnectionRequest, 'deviceId'>): Promise<{ accepted: boolean }> {
  const deviceId = getStickySessionDeviceId(sessionId);
  if (!deviceId) return Promise.reject(new Error('Remote authorization unavailable'));
  return window.electronAPI.maker.submitRemotePluginConnection({ deviceId, ...request });
}

export function submitInputHandoff(
  sessionId: string,
  request: { submission: InputHandoffSubmission; presentation: InputHandoffPresentation },
): Promise<{ accepted: boolean }> {
  const deviceId = getStickySessionDeviceId(sessionId);
  if (!deviceId)
    return window.electronAPI.maker.submitInputHandoff(request.presentation.requestId, request.submission);
  return window.electronAPI.maker.submitRemoteInputHandoff({
    deviceId,
    ghostId: INPUT_HANDOFF_GHOST_ID,
    requestId: request.presentation.requestId,
    actionId: INPUT_HANDOFF_ACTION_ID,
    expectedRevision: request.submission.expectedRevision,
    submission: request.submission,
    presentation: request.presentation,
  });
}

export interface InputHandoffPictureSession {
  picture: InputHandoffPicture;
  answer(submission: InputHandoffSubmission): Promise<{ accepted: boolean }>;
  close(): void;
}

export async function openInputHandoffPicture(
  sessionId: string,
  presentation: InputHandoffPresentation,
): Promise<InputHandoffPictureSession> {
  const deviceId = getStickySessionDeviceId(sessionId);
  if (!deviceId) {
    const picture = await window.electronAPI.maker.getInputHandoffPicture(presentation.requestId, presentation.revision);
    if (!picture) throw new Error('INPUT_HANDOFF_UNAVAILABLE');
    return {
      picture,
      answer: (submission) => window.electronAPI.maker.submitInputHandoff(presentation.requestId, submission),
      close: () => undefined,
    };
  }
  const opened = await window.electronAPI.maker.openRemoteInputHandoffPicture({
    deviceId,
    ghostId: INPUT_HANDOFF_GHOST_ID,
    requestId: presentation.requestId,
    actionId: INPUT_HANDOFF_ACTION_ID,
    expectedRevision: presentation.revision,
    presentation,
  });
  let open = true;
  return {
    picture: opened.picture,
    answer: (submission) => {
      open = false;
      return window.electronAPI.maker.answerRemoteInputHandoffPicture(opened.token, submission);
    },
    close: () => {
      if (!open) return;
      open = false;
      void window.electronAPI.maker.answerRemoteInputHandoffPicture(opened.token, null).catch(() => undefined);
    },
  };
}

export interface RoutableMaker {
  predictNextPrompt: FullMaker['predictNextPrompt'];
  listBotDelegations: FullMaker['listBotDelegations'];
  getBotDirectMessageThread: FullMaker['getBotDirectMessageThread'];
  send: FullMaker['send'];
  setModel: FullMaker['setModel'];
  switchSessionAgent: FullMaker['switchSessionAgent'];
  getSessionAgentSwitchIntent: FullMaker['getSessionAgentSwitchIntent'];
  setEffort: FullMaker['setEffort'];
  setPermissionMode: FullMaker['setPermissionMode'];
  setFastMode: FullMaker['setFastMode'];
  setThinkingEnabled: FullMaker['setThinkingEnabled'];
  setPlanMode: FullMaker['setPlanMode'];
  getSessionTree: FullMaker['getSessionTree'];
  navigateSessionTree: FullMaker['navigateSessionTree'];
  resolveInteraction: FullMaker['resolveInteraction'];
  getPendingInteractions: FullMaker['getPendingInteractions'];
  deleteMessage: FullMaker['deleteMessage'];
  fork: FullMaker['fork'];
  createSideChat: FullMaker['createSideChat'];
  listSideChats: FullMaker['listSideChats'];
  forkStripEncrypted: FullMaker['forkStripEncrypted'];
  rewindPreview: FullMaker['rewindPreview'];
  rewindCommit: FullMaker['rewindCommit'];
  applyTurnChangeSet: FullMaker['applyTurnChangeSet'];
  getContextUsage: FullMaker['getContextUsage'];
  getContextBreakdown: FullMaker['getContextBreakdown'];
  setExtraDirs: FullMaker['setExtraDirs'];
  setWritableDirs: FullMaker['setWritableDirs'];
  closeSession: FullMaker['closeSession'];
  compactSession: FullMaker['compactSession'];
  enableOrca: FullMaker['enableOrca'];
  dispatchOrcaUiAssignment: FullMaker['dispatchOrcaUiAssignment'];
  disableOrca: FullMaker['disableOrca'];
  input: Pick<
    FullMaker['input'],
    | 'enqueue'
    | 'compact'
    | 'steer'
    | 'stop'
    | 'getProjection'
    | 'setExpanded'
    | 'resume'
    | 'setInteractionLock'
    | 'setEditLock'
    | 'merge'
    | 'setHold'
    | 'move'
    | 'remove'
    | 'updateText'
    | 'updateContent'
    | 'clearError'
    | 'cancelUsageLimitWait'
    | 'retryImageDelivery'
    | 'retryLastError'
    | 'clearSession'
    | 'persistTurnErrorDeferred'
  >;
}

function invokeRemote(deviceId: string, channel: string, args: unknown[]): Promise<unknown> {
  return window.electronAPI.deviceLink.invoke(deviceId, channel, toRemoteInputInvokeArgs(channel, args));
}

type SetModelArgs = Parameters<FullMaker['setModel']>;

function buildRemoteSetModelArgs(args: SetModelArgs): unknown[] {
  const [sessionId, model, providerId, expectedAgentSwitchRevision, selection] = args;
  if (
    providerId === undefined &&
    (expectedAgentSwitchRevision !== undefined || selection !== undefined)
  ) {
    throw new Error(
      '[INVALID_PARAMS] providerId is required when expectedAgentSwitchRevision or selection is provided',
    );
  }
  const wireArgs: unknown[] = [sessionId, model];
  if (
    providerId !== undefined ||
    expectedAgentSwitchRevision !== undefined ||
    selection !== undefined
  ) {
    wireArgs.push(providerId === undefined ? null : providerId);
  }
  if (expectedAgentSwitchRevision !== undefined || selection !== undefined) {
    wireArgs.push(expectedAgentSwitchRevision === undefined ? null : expectedAgentSwitchRevision);
  }
  if (selection !== undefined) wireArgs.push(selection);
  return wireArgs;
}

function remoteMakerApi(deviceId: string): RoutableMaker {
  const t =
    (channel: string) =>
    (...args: unknown[]): Promise<unknown> =>
      invokeRemote(deviceId, channel, args);
  return {
    predictNextPrompt: (isSharedTaskPeer(deviceId)
      ? async () => ({ prompt: null })
      : t('maker:predict-prompt')) as FullMaker['predictNextPrompt'],
    listBotDelegations: t('maker:bot-delegations:list') as FullMaker['listBotDelegations'],
    getBotDirectMessageThread: t('maker:bot-direct-message-thread:get') as FullMaker['getBotDirectMessageThread'],
    applyTurnChangeSet: t('maker:turn-change-set:apply') as FullMaker['applyTurnChangeSet'],
    send: t('maker:send') as FullMaker['send'],
    setModel: (async (...args: SetModelArgs) =>
      invokeRemote(
        deviceId,
        'maker:set-model',
        buildRemoteSetModelArgs(args),
      )) as FullMaker['setModel'],
    switchSessionAgent: t('maker:switch-session-agent') as FullMaker['switchSessionAgent'],
    getSessionAgentSwitchIntent: t(
      'maker:get-session-agent-switch-intent',
    ) as FullMaker['getSessionAgentSwitchIntent'],
    setEffort: t('maker:set-effort') as FullMaker['setEffort'],
    setPermissionMode: t('maker:set-permission-mode') as FullMaker['setPermissionMode'],
    setFastMode: t('maker:set-fast-mode') as FullMaker['setFastMode'],
    setThinkingEnabled: t('maker:set-thinking-enabled') as FullMaker['setThinkingEnabled'],
    setPlanMode: t('maker:set-plan-mode') as FullMaker['setPlanMode'],
    getSessionTree: t('maker:get-session-tree') as FullMaker['getSessionTree'],
    navigateSessionTree: t('maker:navigate-session-tree') as FullMaker['navigateSessionTree'],
    resolveInteraction: t('maker:resolve-interaction') as FullMaker['resolveInteraction'],
    getPendingInteractions: t(
      'maker:get-pending-interactions',
    ) as FullMaker['getPendingInteractions'],
    deleteMessage: t('maker:message:delete') as FullMaker['deleteMessage'],
    fork: t('maker:fork') as FullMaker['fork'],
    createSideChat: t('maker:side-chat:v1') as FullMaker['createSideChat'],
    listSideChats: t('maker:side-chat:list:v1') as FullMaker['listSideChats'],
    forkStripEncrypted: t('maker:fork-strip-encrypted') as FullMaker['forkStripEncrypted'],
    rewindPreview: t('maker:rewind:preview') as FullMaker['rewindPreview'],
    rewindCommit: t('maker:rewind:commit') as FullMaker['rewindCommit'],
    getContextUsage: t('maker:get-context-usage') as FullMaker['getContextUsage'],
    getContextBreakdown: (async () => null) as unknown as FullMaker['getContextBreakdown'],
    setExtraDirs: t('maker:set-extra-dirs') as FullMaker['setExtraDirs'],
    setWritableDirs: t('maker:set-writable-dirs') as FullMaker['setWritableDirs'],
    closeSession: t('maker:close-session') as FullMaker['closeSession'],
    compactSession: ((sessionId, instructions) =>
      invokeRemote(
        deviceId,
        'maker:compact-session',
        instructions === undefined ? [sessionId] : [sessionId, instructions],
      )) as FullMaker['compactSession'],
    enableOrca: t('maker:session:enable-orca') as FullMaker['enableOrca'],
    dispatchOrcaUiAssignment: t(
      'maker:worker:dispatch-ui-assignment',
    ) as FullMaker['dispatchOrcaUiAssignment'],
    disableOrca: t('maker:session:disable-orca') as FullMaker['disableOrca'],
    input: {
      enqueue: t('maker:input:enqueue') as FullMaker['input']['enqueue'],
      compact: t('maker:input:compact') as FullMaker['input']['compact'],
      steer: t('maker:input:steer') as FullMaker['input']['steer'],
      stop: t('maker:input:stop') as FullMaker['input']['stop'],
      getProjection: t('maker:input:get-projection') as FullMaker['input']['getProjection'],
      setExpanded: t('maker:input:set-expanded') as FullMaker['input']['setExpanded'],
      resume: t('maker:input:resume') as FullMaker['input']['resume'],
      setInteractionLock: t(
        'maker:input:set-interaction-lock',
      ) as FullMaker['input']['setInteractionLock'],
      setEditLock: t('maker:input:set-edit-lock') as FullMaker['input']['setEditLock'],
      merge: () => Promise.reject(new Error('QUEUE_MANUAL_MERGE_UNAVAILABLE')),
      setHold: t('maker:input:set-hold') as FullMaker['input']['setHold'],
      move: t('maker:input:move') as FullMaker['input']['move'],
      remove: t('maker:input:remove') as FullMaker['input']['remove'],
      updateText: t('maker:input:update-text') as FullMaker['input']['updateText'],
      updateContent: t('maker:input:update-content') as FullMaker['input']['updateContent'],
      clearError: t('maker:input:clear-error') as FullMaker['input']['clearError'],
      cancelUsageLimitWait: t('maker:input:cancel-usage-limit-wait') as FullMaker['input']['cancelUsageLimitWait'],
      retryImageDelivery: t('maker:images:retry') as FullMaker['input']['retryImageDelivery'],
      retryLastError: t('maker:input:retry-last-error') as FullMaker['input']['retryLastError'],
      clearSession: t('maker:input:clear-session') as FullMaker['input']['clearSession'],
      persistTurnErrorDeferred: t(
        'maker:persist-turn-error-deferred',
      ) as FullMaker['input']['persistTurnErrorDeferred'],
    },
  };
}

export function makerApiForDevice(deviceId: string): RoutableMaker {
  return remoteMakerApi(deviceId);
}

export function agentCapabilitiesForDevice(
  deviceId: string,
  agentKind: 'claude-code' | 'codex' | 'pi',
): Promise<{
  supportsOrcaWorkerPermissionMode?: boolean;
  supportsDeferredOrcaUiAssignment?: boolean;
  supportsOrcaWorkerUpdate?: boolean;
  supportsOrcaWorkerProject?: boolean;
  supportsOrcaWorkerDialogue?: boolean;
}> {
  return invokeRemote(deviceId, 'maker:get-capabilities', [agentKind]) as Promise<{
    supportsOrcaWorkerPermissionMode?: boolean;
    supportsDeferredOrcaUiAssignment?: boolean;
    supportsOrcaWorkerUpdate?: boolean;
    supportsOrcaWorkerProject?: boolean;
    supportsOrcaWorkerDialogue?: boolean;
  }>;
}

export function makerApiFor(sessionId: string): RoutableMaker {
  const deviceId = getSessionDeviceId(sessionId);
  return deviceId ? makerApiForDevice(deviceId) : window.electronAPI.maker;
}

export function prewarmSessionOnDevice(deviceId: string, sessionId: string, createOpts: unknown): Promise<unknown> {
  return invokeRemote(deviceId, 'maker:session:prewarm', [sessionId, createOpts]);
}

export function prewarmSessionFor(sessionId: string, createOpts: unknown): Promise<unknown> {
  const deviceId = getSessionDeviceId(sessionId);
  if (isSharedTaskPeer(deviceId)) return Promise.resolve(undefined);
  if (deviceId) return prewarmSessionOnDevice(deviceId, sessionId, createOpts);
  return window.electronAPI.maker.prewarmSession?.(sessionId, createOpts) ?? Promise.resolve(undefined);
}

export function makerApiForSticky(sessionId: string): RoutableMaker {
  const deviceId = getStickySessionDeviceId(sessionId);
  return deviceId ? makerApiForDevice(deviceId) : window.electronAPI.maker;
}

export function subscribeTurnChangeSetUpdated(
  sessionId: string,
  cb: (payload: TurnChangeSetUpdatedPayload) => void,
): () => void {
  const bind = (deviceId: string | undefined): (() => void) => {
    if (!deviceId) {
      return window.electronAPI.maker.onTurnChangeSetUpdated((raw, ownerStamp) => {
        if (!isDataOwnerPushCurrent(ownerStamp)) return;
        const payload = raw as Partial<TurnChangeSetUpdatedPayload> | null;
        if (payload?.sessionId !== sessionId || !payload.summary) return;
        cb(payload as TurnChangeSetUpdatedPayload);
      });
    }
    return window.electronAPI.deviceLink.onRemotePush((push, localOwnerStamp) => {
      if (push.deviceId !== deviceId || push.channel !== 'maker:turn-change-set:updated') return;
      if (!isDeviceLinkRemotePushCurrent(push, localOwnerStamp)) return;
      const payload = push.payload as Partial<TurnChangeSetUpdatedPayload> | null;
      if (payload?.sessionId !== sessionId || payload.summary?.sessionId !== sessionId) return;
      cb(payload as TurnChangeSetUpdatedPayload);
    });
  };

  let currentDeviceId = getStickySessionDeviceId(sessionId);
  let offInner = bind(currentDeviceId);
  const offStore = remoteProjectsStore.subscribe(() => {
    const nextDeviceId = getStickySessionDeviceId(sessionId);
    if (nextDeviceId === currentDeviceId) return;
    currentDeviceId = nextDeviceId;
    offInner();
    offInner = bind(nextDeviceId);
  });
  return () => {
    offStore();
    offInner();
  };
}

export function isRemoteSession(sessionId: string): boolean {
  return getSessionDeviceId(sessionId) !== undefined;
}

export function isRemoteSessionSticky(sessionId: string): boolean {
  return getStickySessionDeviceId(sessionId) !== undefined;
}

export function regenerateSessionTitleFor(sessionId: string): Promise<{ title: string | null }> {
  const deviceId = getStickySessionDeviceId(sessionId);
  if (!deviceId) return window.electronAPI.maker.regenerateSessionTitle(sessionId);
  return invokeRemote(deviceId, 'maker:regenerate-title', [{ sessionId }]) as Promise<{
    title: string | null;
  }>;
}

export function getSessionFor(sessionId: string): Promise<Session> {
  const deviceId = getStickySessionDeviceId(sessionId);
  if (!deviceId) return sessionService.get(sessionId);
  return getSessionOnDevice(sessionId, deviceId);
}

export function getSessionOnDevice(sessionId: string, deviceId: string): Promise<Session> {
  return invokeRemote(deviceId, 'local-db:sessions:get', [sessionId]) as Promise<Session>;
}

export async function getSessionTurnActiveOn(
  sessionId: string,
  deviceId: string | null | undefined,
): Promise<boolean> {
  if (!deviceId) {
    const result = await window.electronAPI.maker.getSessionTurnActive(sessionId);
    return result?.inTurn === true;
  }
  return (await invokeRemote(deviceId, 'maker:session-in-turn', [sessionId])) === true;
}

let nextLatestPageWriteSeq = 0;
const latestPageWriteSeq = new Map<string, number>();

export function listMessagesFor(
  sessionId: string,
  opts?: { limit?: number; before?: string; beforeTs?: number },
  shouldPersistCache?: () => boolean,
): Promise<Message[]> {
  const deviceId = getSessionDeviceId(sessionId);
  if (!deviceId) return messageService.list(sessionId, opts);
  const promise = invokeRemote(deviceId, 'local-db:messages:list', [sessionId, opts]) as Promise<
    Message[]
  >;
  if (!opts?.before && opts?.beforeTs == null) {
    const writeSeq = ++nextLatestPageWriteSeq;
    latestPageWriteSeq.set(sessionId, writeSeq);
    const invalidationAtStart = sessionCacheInvalidationToken(sessionId);
    const mainInvalidationAtStart = invalidationAtRequestStart(deviceId, sessionId);
    const ownerTokenAtStart = ownerTokenAtRequestStart(sessionId);
    const accountCounterAtStart = accountCounterAtRequestStart(sessionId);
    const canPersist = () =>
      latestPageWriteSeq.get(sessionId) === writeSeq
      && sessionCacheInvalidationToken(sessionId) === invalidationAtStart
      && getSessionDeviceId(sessionId) === deviceId
      && shouldPersistCache?.() !== false;
    void promise
      .then((rows) => {
        if (!Array.isArray(rows)) return;
        if (!canPersist()) return;
        return persistCachedMessages(
          deviceId,
          sessionId,
          rows,
          mainInvalidationAtStart,
          ownerTokenAtStart,
          accountCounterAtStart,
          undefined,
          undefined,
          canPersist,
        );
      })
      .catch(() => undefined)
      .finally(() => {
        if (latestPageWriteSeq.get(sessionId) === writeSeq) {
          latestPageWriteSeq.delete(sessionId);
        }
      });
  }
  return promise;
}

const BACKGROUND_TASK_OUTPUT_TAIL_UNSUPPORTED_TTL_MS = 10 * 60 * 1000;
const backgroundTaskOutputTailUnsupportedUntil = new Map<string, number>();

export function readBackgroundTaskOutputTailFor(
  sessionId: string,
  taskId: string,
): Promise<import('../../shared/backgroundTaskOutput').BackgroundTaskOutputTailResult> {
  const deviceId = getStickySessionDeviceId(sessionId);
  if (!deviceId) {
    return window.electronAPI.maker
      .readBackgroundTaskOutputTail(sessionId, taskId)
      .catch(() => ({ ok: false, reason: 'read_failed' }) as const);
  }
  const blockedUntil = backgroundTaskOutputTailUnsupportedUntil.get(deviceId);
  if (blockedUntil !== undefined && blockedUntil > Date.now()) {
    return Promise.resolve({ ok: false, reason: 'unavailable' });
  }
  return (
    invokeRemote(deviceId, 'maker:background-task:output-tail', [sessionId, taskId]) as Promise<
      import('../../shared/backgroundTaskOutput').BackgroundTaskOutputTailResult
    >
  ).catch((err) => {
    if (extractIpcError(err)?.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') {
      backgroundTaskOutputTailUnsupportedUntil.set(
        deviceId,
        Date.now() + BACKGROUND_TASK_OUTPUT_TAIL_UNSUPPORTED_TTL_MS,
      );
      return { ok: false, reason: 'unavailable' } as const;
    }
    return { ok: false, reason: 'read_failed' } as const;
  });
}

const WORKFLOW_PROGRESS_UNSUPPORTED_TTL_MS = 10 * 60 * 1000;
const workflowProgressUnsupportedUntil = new Map<string, number>();

export function getWorkflowProgressFor(
  sessionId: string,
  taskId: string,
): Promise<import('../../shared/workflow-progress').WorkflowProgress | null> {
  const deviceId = getStickySessionDeviceId(sessionId);
  if (!deviceId) return window.electronAPI.maker.getWorkflowProgress(sessionId, taskId);
  const blockedUntil = workflowProgressUnsupportedUntil.get(deviceId);
  if (blockedUntil !== undefined && blockedUntil > Date.now()) return Promise.resolve(null);
  return (
    invokeRemote(deviceId, 'maker:get-workflow-progress', [sessionId, taskId]) as Promise<
      import('../../shared/workflow-progress').WorkflowProgress | null
    >
  ).catch((err) => {
    if (extractIpcError(err)?.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') {
      workflowProgressUnsupportedUntil.set(
        deviceId,
        Date.now() + WORKFLOW_PROGRESS_UNSUPPORTED_TTL_MS,
      );
    }
    return null;
  });
}

export function listSessionBackgroundTasksFor(
  sessionId: string,
): ReturnType<typeof window.electronAPI.maker.listSessionBackgroundTasks> {
  const deviceId = getStickySessionDeviceId(sessionId);
  if (!deviceId) return window.electronAPI.maker.listSessionBackgroundTasks(sessionId);
  return (
    invokeRemote(deviceId, 'maker:session-background-tasks:list', [sessionId]) as ReturnType<
      typeof window.electronAPI.maker.listSessionBackgroundTasks
    >
  ).catch(() => ({ tasks: [] }));
}

export async function sessionBackgroundActivityFor(sessionId: string): Promise<{ active: boolean }> {
  const deviceId = getStickySessionDeviceId(sessionId);
  if (!deviceId) return window.electronAPI.maker.getSessionBackgroundActivity(sessionId);
  return (
    invokeRemote(deviceId, 'maker:session-background-activity', [sessionId]) as Promise<{
      active: boolean;
    }>
  ).catch(() => ({ active: false }));
}

async function resolveStopOwner(sessionId: string): Promise<string | null> {
  const deviceId = getStickySessionDeviceId(sessionId);
  if (deviceId) return deviceId;
  try {
    await sessionService.get(sessionId);
  } catch {
    throw new Error('[DEVICE_LINK_NOT_CONNECTED] Background task ownership is unresolved');
  }
  return getStickySessionDeviceId(sessionId) ?? null;
}

export async function stopAgentTaskFor(sessionId: string, taskId: string): Promise<{ ok: true }> {
  const deviceId = await resolveStopOwner(sessionId);
  if (!deviceId) return window.electronAPI.maker.stopAgentTask(sessionId, taskId);
  return invokeRemote(deviceId, 'maker:agent-task:stop', [sessionId, taskId]) as Promise<{
    ok: true;
  }>;
}

export async function stopSessionBackgroundTasksFor(sessionId: string): Promise<{ ok: true }> {
  const deviceId = await resolveStopOwner(sessionId);
  if (!deviceId) return window.electronAPI.maker.stopSessionBackgroundTasks(sessionId);
  return invokeRemote(deviceId, 'maker:session-background-tasks:stop', [sessionId]) as Promise<{
    ok: true;
  }>;
}

export function estimatedSessionValueFor(sessionId: string, options?: { includeBreakdown?: boolean; clientId?: string }): Promise<{
  costBreakdown?: import('@cindy/maker-shared/usage-cost-details').UsageCostRow[];
  recordedTaskTokens?: number;
  totalValueMoney?: import('../../shared/regionalMoney').RegionalMoney | null;
  totalValueUsd?: number;
  entries: Array<{
    clientId: string;
    money?: import('../../shared/regionalMoney').RegionalMoney;
    additionalEstimates?: import('../../shared/regionalMoney').RegionalMoney[];
    costUsd?: number;
    turnUsageDetails?: unknown;
  }>;
}> {
  const deviceId = getStickySessionDeviceId(sessionId);
  if (!deviceId) return options ? messageService.estimatedSessionValue(sessionId, options)
    : messageService.estimatedSessionValue(sessionId);
  return invokeRemote(deviceId, 'local-db:messages:estimatedSessionValue', [
    sessionId,
    ...(options ? [options] : []),
  ]) as ReturnType<typeof estimatedSessionValueFor>;
}

const navIndexLog = createLogger('makerTransport');
const NAV_INDEX_UNSUPPORTED_TTL_MS = 10 * 60 * 1000;
const navIndexUnsupportedUntil = new Map<string, number>();
const navIndexLastDiagBySession = new Map<string, string>();

const LEGACY_REMOTE_NAV_INDEX_PAGE_SIZE = 200;
const LEGACY_REMOTE_NAV_INDEX_MAX_PAGES = 12;
const LEGACY_REMOTE_NAV_INDEX_MAX_BYTES = 2 * 1024 * 1024;
const LEGACY_REMOTE_NAV_INDEX_CONTENT_CHAR_LIMIT = 4000;

interface LegacyHistoryCursor {
  createdAt: number;
  id: string;
  rowid?: number;
}

interface LegacyHistoryPage {
  items?: Array<{
    id?: string;
    clientId?: string;
    sessionId?: string;
    role?: string;
    content?: unknown;
    agentMeta?: unknown;
    createdAt?: number;
  }>;
  nextCursor?: LegacyHistoryCursor | null;
  hasMore?: boolean;
}

export interface NavIndexPageFetchOptions extends NavIndexPageOptions {
  signal?: AbortSignal;
}

export interface NavIndexPageFetchResult extends NavIndexPageResult {
  source: 'native' | 'legacy' | 'aborted';
  budgetExhausted?: boolean;
}

function isAbortLikeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: unknown }).name;
  const code = (err as { code?: unknown }).code;
  return name === 'AbortError' || code === 'ABORT_ERR';
}

function controlledNavIndexDiagCode(err: unknown): string {
  const ipcError = extractIpcError(err);
  if (ipcError?.code === 'PRECONDITION_FAILED' && ipcError.message === 'REMOTE_NAV_INDEX_TOO_LARGE') {
    return 'REMOTE_NAV_INDEX_TOO_LARGE';
  }
  if (ipcError?.code) return ipcError.code;
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Z0-9_]+$/.test(code)) return code;
  }
  if (err instanceof Error && err.message === 'LEGACY_REMOTE_HISTORY_MISSING_CLIENT_ID') {
    return 'LEGACY_REMOTE_HISTORY_MISSING_CLIENT_ID';
  }
  return 'UNKNOWN';
}

function logNavIndexDegradeOnce(
  sessionId: string,
  stage: 'local' | 'remote' | 'legacy',
  code: string,
): void {
  const key = `${stage}:${code}`;
  if (navIndexLastDiagBySession.get(sessionId) === key) return;
  if (navIndexLastDiagBySession.size > 200) navIndexLastDiagBySession.clear();
  navIndexLastDiagBySession.set(sessionId, key);
  navIndexLog.warn(`[nav-index] degrade stage=${stage} code=${code}`);
}

function clearNavIndexDiag(sessionId: string): void {
  navIndexLastDiagBySession.delete(sessionId);
}

function legacyCursorKey(cursor: LegacyHistoryCursor | null | undefined): string {
  if (!cursor) return '';
  return `${cursor.createdAt}:${cursor.id}:${cursor.rowid ?? ''}`;
}

function normalizeNavIndexPageResult(
  raw: unknown,
  fallbackClearedAtMs: number | null,
): NavIndexPageResult | null {
  if (Array.isArray(raw)) {
    return {
      entries: raw as NavRailEntry[],
      hasMore: false,
      nextCursor: null,
      clearedAtMs: fallbackClearedAtMs,
    };
  }
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.entries)) return null;
  const nextCursor =
    record.nextCursor &&
    typeof record.nextCursor === 'object' &&
    typeof (record.nextCursor as { createdAt?: unknown }).createdAt === 'number' &&
    typeof (record.nextCursor as { rowid?: unknown }).rowid === 'number'
      ? {
          createdAt: (record.nextCursor as { createdAt: number }).createdAt,
          rowid: (record.nextCursor as { rowid: number }).rowid,
        }
      : null;
  const clearedAtMs =
    typeof record.clearedAtMs === 'number' && Number.isFinite(record.clearedAtMs)
      ? record.clearedAtMs
      : record.clearedAtMs === null
        ? null
        : fallbackClearedAtMs;
  return {
    entries: record.entries as NavRailEntry[],
    hasMore: record.hasMore === true && nextCursor !== null,
    nextCursor: record.hasMore === true ? nextCursor : null,
    clearedAtMs,
  };
}

async function readLegacyRemoteNavIndexBounded(
  deviceId: string,
  sessionId: string,
  clearedAtMs: number | null,
  signal?: AbortSignal,
): Promise<NavIndexPageFetchResult> {
  if (isSharedTaskPeer(deviceId)) {
    return {
      entries: [],
      hasMore: false,
      nextCursor: null,
      clearedAtMs,
      source: 'legacy',
      budgetExhausted: true,
    };
  }
  const eventsRev: NavFoldEvent[] = [];
  let cursor: LegacyHistoryCursor | null = null;
  let totalBytes = 0;
  let rawUserCount = 0;
  let validUserCount = 0;
  let budgetExhausted = false;

  try {
    for (let pageIndex = 0; pageIndex < LEGACY_REMOTE_NAV_INDEX_MAX_PAGES; pageIndex++) {
      if (signal?.aborted) {
        return {
          entries: [],
          hasMore: false,
          nextCursor: null,
          clearedAtMs,
          source: 'aborted',
        };
      }
      const page = (await invokeRemote(deviceId, 'local-db:history:messages', [
        {
          sessionId,
          workdir: null,
          fromMs: clearedAtMs !== null && Number.isFinite(clearedAtMs) ? clearedAtMs + 1 : null,
          toMs: null,
          agentKind: null,
          roles: ['user', 'assistant', 'ask_user'],
          includeRewound: false,
          limit: LEGACY_REMOTE_NAV_INDEX_PAGE_SIZE,
          cursor,
          order: 'desc',
          contentCharLimit: LEGACY_REMOTE_NAV_INDEX_CONTENT_CHAR_LIMIT,
        },
      ])) as LegacyHistoryPage | null;
      if (signal?.aborted) {
        return {
          entries: [],
          hasMore: false,
          nextCursor: null,
          clearedAtMs,
          source: 'aborted',
        };
      }
      const items = Array.isArray(page?.items) ? page.items : [];
      for (const item of items) {
        if (item.role !== 'user' && item.role !== 'assistant' && item.role !== 'ask_user') continue;
        const contentStr = JSON.stringify(item.content ?? '');
        const metaStr = item.agentMeta == null ? null : JSON.stringify(item.agentMeta);
        totalBytes += contentStr.length + (metaStr?.length ?? 0);
        if (item.role === 'user') rawUserCount += 1;
        if (typeof item.clientId !== 'string' || !item.clientId) continue;
        if (item.role === 'user') validUserCount += 1;
        const event = projectNavIndexDbRow({
          clientId: item.clientId,
          role: item.role,
          content: contentStr,
          agentMeta: metaStr,
          sessionId: typeof item.sessionId === 'string' && item.sessionId ? item.sessionId : sessionId,
          createdAt: typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : 0,
        });
        if (event) eventsRev.push(event);
      }
      if (!page?.hasMore || !page.nextCursor) {
        break;
      }
      if (
        legacyCursorKey(page.nextCursor) === legacyCursorKey(cursor) ||
        totalBytes >= LEGACY_REMOTE_NAV_INDEX_MAX_BYTES ||
        pageIndex + 1 >= LEGACY_REMOTE_NAV_INDEX_MAX_PAGES
      ) {
        budgetExhausted = true;
        break;
      }
      cursor = page.nextCursor;
    }
  } catch (err) {
    if (signal?.aborted || isAbortLikeError(err)) {
      return {
        entries: [],
        hasMore: false,
        nextCursor: null,
        clearedAtMs,
        source: 'aborted',
      };
    }
    const code = controlledNavIndexDiagCode(err);
    if (
      code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' ||
      code === 'PERMISSION_DENIED' ||
      code === 'ACCESS_REVOKED'
    ) {
      return {
        entries: [],
        hasMore: false,
        nextCursor: null,
        clearedAtMs,
        source: 'legacy',
        budgetExhausted: true,
      };
    }
    logNavIndexDegradeOnce(sessionId, 'legacy', code);
    throw err;
  }

  if (rawUserCount > 0 && validUserCount === 0) {
    logNavIndexDegradeOnce(sessionId, 'legacy', 'LEGACY_REMOTE_HISTORY_MISSING_CLIENT_ID');
    throw new Error('LEGACY_REMOTE_HISTORY_MISSING_CLIENT_ID');
  }

  eventsRev.reverse();
  clearNavIndexDiag(sessionId);
  return {
    entries: foldNavFoldEvents(eventsRev),
    hasMore: false,
    nextCursor: null,
    clearedAtMs,
    source: 'legacy',
    ...(budgetExhausted ? { budgetExhausted: true } : {}),
  };
}

export async function navIndexPageFor(
  sessionId: string,
  options?: NavIndexPageFetchOptions,
): Promise<NavIndexPageFetchResult> {
  const signal = options?.signal;
  const clearedAtMs = options?.clearedAtMs ?? null;
  if (signal?.aborted) {
    return {
      entries: [],
      hasMore: false,
      nextCursor: null,
      clearedAtMs,
      source: 'aborted',
    };
  }
  const pageOpts: NavIndexPageOptions = {
    ...(options?.limit !== undefined ? { limit: options.limit } : {}),
    ...(options?.before !== undefined ? { before: options.before } : {}),
    ...(options?.clearedAtMs !== undefined ? { clearedAtMs: options.clearedAtMs } : {}),
  };
  const hasPageOpts = Object.keys(pageOpts).length > 0;
  const deviceId = getStickySessionDeviceId(sessionId);
  if (!deviceId) {
    try {
      const raw = await messageService.navIndex(sessionId, hasPageOpts ? pageOpts : undefined);
      const normalized = normalizeNavIndexPageResult(raw, clearedAtMs);
      if (!normalized) {
        logNavIndexDegradeOnce(sessionId, 'local', 'INVALID_PAYLOAD');
        throw new Error('INVALID_NAV_INDEX_PAYLOAD');
      }
      clearNavIndexDiag(sessionId);
      return { ...normalized, source: 'native' };
    } catch (err) {
      if (signal?.aborted || isAbortLikeError(err)) {
        return {
          entries: [],
          hasMore: false,
          nextCursor: null,
          clearedAtMs,
          source: 'aborted',
        };
      }
      logNavIndexDegradeOnce(sessionId, 'local', controlledNavIndexDiagCode(err));
      throw err;
    }
  }
  const blockedUntil = navIndexUnsupportedUntil.get(deviceId);
  if (blockedUntil !== undefined && blockedUntil > Date.now()) {
    if (options?.before) {
      return {
        entries: [],
        hasMore: false,
        nextCursor: null,
        clearedAtMs,
        source: 'legacy',
        budgetExhausted: true,
      };
    }
    return readLegacyRemoteNavIndexBounded(deviceId, sessionId, clearedAtMs, signal);
  }
  try {
    const raw = await invokeRemote(deviceId, 'local-db:messages:nav-index', [
      sessionId,
      ...(hasPageOpts ? [pageOpts] : []),
    ]);
    const normalized = normalizeNavIndexPageResult(raw, clearedAtMs);
    if (!normalized) {
      logNavIndexDegradeOnce(sessionId, 'remote', 'INVALID_PAYLOAD');
      throw new Error('INVALID_NAV_INDEX_PAYLOAD');
    }
    clearNavIndexDiag(sessionId);
    return { ...normalized, source: 'native' };
  } catch (err) {
    if (signal?.aborted || isAbortLikeError(err)) {
      return {
        entries: [],
        hasMore: false,
        nextCursor: null,
        clearedAtMs,
        source: 'aborted',
      };
    }
    const ipcError = extractIpcError(err);
    const code = ipcError?.code;
    if (code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') {
      navIndexUnsupportedUntil.set(deviceId, Date.now() + NAV_INDEX_UNSUPPORTED_TTL_MS);
      if (options?.before) {
        return {
          entries: [],
          hasMore: false,
          nextCursor: null,
          clearedAtMs,
          source: 'legacy',
          budgetExhausted: true,
        };
      }
      return readLegacyRemoteNavIndexBounded(deviceId, sessionId, clearedAtMs, signal);
    }
    logNavIndexDegradeOnce(sessionId, 'remote', controlledNavIndexDiagCode(err));
    throw err;
  }
}

export async function navIndexFor(
  sessionId: string,
  options?: NavIndexPageFetchOptions,
): Promise<NavRailEntry[]> {
  const page = await navIndexPageFor(sessionId, options);
  return page.entries;
}

export function pluginEnableStateFor(
  deviceId: string | null | undefined,
  pluginId: string,
  workingDir?: string,
  workspaceKind?: string | null,
): ReturnType<typeof window.electronAPI.maker.plugins.getState> {
  if (!deviceId) {
    return workspaceKind === undefined
      ? window.electronAPI.maker.plugins.getState(pluginId, workingDir)
      : window.electronAPI.maker.plugins.getState(pluginId, workingDir, workspaceKind);
  }
  const args =
    workspaceKind === undefined ? [pluginId, workingDir] : [pluginId, workingDir, workspaceKind];
  return invokeRemote(deviceId, 'maker:plugins:get-state', args) as ReturnType<
    typeof window.electronAPI.maker.plugins.getState
  >;
}

export function aroundMessagesFor(
  sessionId: string,
  messageId: string,
  opts?: { radius?: number },
): Promise<Message[]> {
  const deviceId = getSessionDeviceId(sessionId);
  if (!deviceId) return messageService.around(sessionId, messageId, opts);
  return invokeRemote(deviceId, 'local-db:messages:around', [
    sessionId,
    messageId,
    opts,
  ]) as Promise<Message[]>;
}

export function dismissErrorMessageFor(sessionId: string, clientId: string): Promise<unknown> {
  const deviceId = getSessionDeviceId(sessionId);
  if (!deviceId) return messageService.dismissError(sessionId, clientId);
  return invokeRemote(deviceId, 'local-db:messages:dismiss-error', [sessionId, clientId]);
}

export interface MessageDeletionResult {
  sessionId: string;
  clientId: string;
  clientIds?: string[];
}

export function deleteMessageFor(
  sessionId: string,
  clientId: string,
): Promise<MessageDeletionResult> {
  const deviceId = getSessionDeviceId(sessionId);
  if (!deviceId) return window.electronAPI.maker.deleteMessage(sessionId, clientId);
  return invokeRemote(deviceId, 'maker:message:delete', [
    sessionId,
    clientId,
  ]) as Promise<MessageDeletionResult>;
}

export async function ackInterruptedTurnFor(sessionId: string): Promise<unknown> {
  const deviceId = getSessionDeviceId(sessionId);
  if (!deviceId) {
    invalidateLocalSessionReadFlight(sessionId);
    try {
      return await window.electronAPI.localDb.sessions.ackInterrupted(sessionId);
    } finally {
      invalidateLocalSessionReadFlight(sessionId);
    }
  }
  return invokeRemote(deviceId, 'local-db:sessions:ack-interrupted', [sessionId]);
}

export function aroundMessagesByClientIdFor(
  sessionId: string,
  clientId: string,
  opts?: { radius?: number },
): Promise<Message[]> {
  const deviceId = getSessionDeviceId(sessionId);
  if (!deviceId) return messageService.aroundClientId(sessionId, clientId, opts);
  return invokeRemote(deviceId, 'local-db:messages:around-client-id', [
    sessionId,
    clientId,
    opts,
  ]) as Promise<Message[]>;
}

export function aroundMessagesByClientIdForDevice(
  deviceId: string,
  sessionId: string,
  clientId: string,
  opts?: { radius?: number },
  requireStructuredHistoryMiss = false,
): Promise<Message[]> {
  const args = [sessionId, clientId, opts];
  const channel = 'local-db:messages:around-client-id';
  return (requireStructuredHistoryMiss
    ? window.electronAPI.deviceLink.invoke(deviceId, channel, args, { requireStructuredHistoryMiss: true })
    : invokeRemote(deviceId, channel, args)) as Promise<Message[]>;
}

type FullGoalMaker = Pick<
  FullMaker,
  'setGoal' | 'clearGoal' | 'pauseGoal' | 'resumeGoal' | 'updateGoal' | 'getGoalStatus'
>;

export type RoutableGoal = FullGoalMaker;

export function goalApiFor(sessionId: string): RoutableGoal {
  const resolve = () => getStickySessionDeviceId(sessionId);
  const t =
    (channel: string, local: (...args: never[]) => unknown) =>
    (...args: unknown[]): Promise<unknown> => {
      const deviceId = resolve();
      if (!deviceId) return Promise.resolve(local(...(args as never[])));
      return invokeRemote(deviceId, channel, args);
    };
  const localApi = window.electronAPI.maker;
  return {
    setGoal: t('maker:goal:set', localApi.setGoal) as FullMaker['setGoal'],
    clearGoal: t('maker:goal:clear', localApi.clearGoal) as FullMaker['clearGoal'],
    pauseGoal: t('maker:goal:pause', localApi.pauseGoal) as FullMaker['pauseGoal'],
    resumeGoal: t('maker:goal:resume', localApi.resumeGoal) as FullMaker['resumeGoal'],
    updateGoal: ((sid: string, patch: unknown) => {
      const deviceId = resolve();
      if (!deviceId)
        return localApi.updateGoal(sid, patch as Parameters<FullMaker['updateGoal']>[1]);
      return invokeRemote(deviceId, 'maker:goal:update', [{ sessionId: sid, patch }]);
    }) as FullMaker['updateGoal'],
    getGoalStatus: t('maker:goal:get-status', localApi.getGoalStatus) as FullMaker['getGoalStatus'],
  };
}

export function subscribeGoalStatusChanged(
  sessionId: string,
  cb: (payload: { sessionId: string; goal: GoalStatusPayload | null }) => void,
): () => void {
  const resolve = () => getStickySessionDeviceId(sessionId);

  const bind = (deviceId: string | undefined): (() => void) => {
    if (!deviceId) {
      return window.electronAPI.maker.onGoalStatusChanged((payload) => {
        if (payload.sessionId !== sessionId) return;
        cb(payload);
      });
    }
    return (
      window.electronAPI.deviceLink?.onRemotePush?.((push, localOwnerStamp) => {
        if (push.deviceId !== deviceId || push.channel !== 'maker:goal:status-changed') return;
        if (!isDeviceLinkRemotePushCurrent(push, localOwnerStamp)) return;
        const payload = push.payload as { sessionId?: string; goal?: GoalStatusPayload | null };
        if (payload?.sessionId !== sessionId) return;
        cb(payload as { sessionId: string; goal: GoalStatusPayload | null });
      }) ?? (() => {})
    );
  };

  let current = resolve();
  let offInner = bind(current);
  const offStore = remoteProjectsStore.subscribe(() => {
    const next = resolve();
    if (next === current) return;
    current = next;
    offInner();
    offInner = bind(next);
  });
  return () => {
    offStore();
    offInner();
  };
}

type FullOrca = typeof window.electronAPI.localDb.orcaWorkflows;

export interface RoutableOrcaWorkflows {
  getByLeadSession: FullOrca['getByLeadSession'];
  getByWorkerSession: FullOrca['getByWorkerSession'];
  listWorkersByLead: FullOrca['listWorkersByLead'];
  createWorker: FullOrca['createWorker'];
  switchFocus: FullOrca['switchFocus'];
  idleWorker: FullOrca['idleWorker'];
  archiveWorker: FullOrca['archiveWorker'];
  updateWorker: FullOrca['updateWorker'];
  endTeam: FullOrca['endTeam'];
  getCollaborationSettings: FullOrca['getCollaborationSettings'];
  listExecutionDevices: FullOrca['listExecutionDevices'];
  projectContext: FullOrca['projectContext'];
}

function remoteOrcaWorkflows(deviceId: string): RoutableOrcaWorkflows {
  const t =
    (channel: string) =>
    (...args: unknown[]): Promise<unknown> =>
      invokeRemote(deviceId, channel, args);
  return {
    getByLeadSession: t('local-db:orca-workflows:get-by-lead') as FullOrca['getByLeadSession'],
    getByWorkerSession: t(
      'local-db:orca-workflows:get-by-worker-session',
    ) as FullOrca['getByWorkerSession'],
    listWorkersByLead: t(
      'local-db:orca-workflows:list-workers-by-lead',
    ) as FullOrca['listWorkersByLead'],
    createWorker: t('maker:worker:create') as FullOrca['createWorker'],
    switchFocus: t('maker:worker:switch-focus') as FullOrca['switchFocus'],
    idleWorker: ((leadSessionId: string, workerId: string, expectedStatus?: 'done') => {
      if (expectedStatus === 'done') {
        return invokeRemote(deviceId, 'maker:worker:acknowledge-done', [
          { leadSessionId, workerId },
        ]);
      }
      return invokeRemote(deviceId, 'maker:worker:idle', [
        {
          leadSessionId,
          workerId,
          ...(expectedStatus ? { expectedStatus } : {}),
        },
      ]);
    }) as FullOrca['idleWorker'],
    archiveWorker: ((leadSessionId: string, workerId: string) =>
      invokeRemote(deviceId, 'maker:worker:archive', [
        { leadSessionId, workerId },
      ])) as FullOrca['archiveWorker'],
    updateWorker: ((input: {
      leadSessionId: string;
      workerId: string;
      role?: string;
      label?: string;
    }) => invokeRemote(deviceId, 'maker:worker:update', [input])) as FullOrca['updateWorker'],
    endTeam: t('maker:team:end') as FullOrca['endTeam'],
    getCollaborationSettings: (isScopedPeer(deviceId)
      ? async () => null
      : t('maker:collaboration-settings:get')) as FullOrca['getCollaborationSettings'],
    listExecutionDevices: t('maker:orca:execution-devices') as FullOrca['listExecutionDevices'],
    projectContext: t('maker:worker:project-context') as FullOrca['projectContext'],
  };
}

export function orcaWorkflowsFor(contextSessionId: string): RoutableOrcaWorkflows {
  const deviceId = getSessionDeviceId(contextSessionId);
  return deviceId ? remoteOrcaWorkflows(deviceId) : window.electronAPI.localDb.orcaWorkflows;
}

export function orcaWorkflowsForDevice(deviceId: string): RoutableOrcaWorkflows {
  return remoteOrcaWorkflows(deviceId);
}

export function subscribeOrcaWorkerChanged(
  leadSessionId: string,
  cb: (stillCurrent?: () => boolean) => void,
  isWorkerSession?: (sessionId: string) => boolean,
): () => void {
  const deviceId = getStickySessionDeviceId(leadSessionId);
  const matchesRuntimePatch = (payload: unknown) => {
    const value = payload as { sessionId?: string; patch?: Record<string, unknown> } | undefined;
    return !!value?.sessionId && !!value.patch && !!isWorkerSession?.(value.sessionId)
      && ['modelGroupBinding', 'providerId', 'model', 'agentKind', 'agentDeviceId', 'effort'].some(key => key in value.patch!);
  };
  if (!deviceId) {
    const workflows = window.electronAPI.localDb.orcaWorkflows;
    const offWorkers = !workflows.onHostMembersChanged ? workflows.onOrcaWorkerChanged?.((payload: unknown) => {
      if ((payload as { leadSessionId?: string })?.leadSessionId === leadSessionId) cb();
    }) : undefined;
    const offHost = workflows.onHostMembersChanged?.((leads, owner) => {
      const current = () => isDataOwnerPushStampCurrent(owner) && !getStickySessionDeviceId(leadSessionId);
      if (current() && (leads === null || leads.includes(leadSessionId))) cb(current);
    });
    const offSessions = isWorkerSession && window.electronAPI.localDb.sessionsPush?.onPatched?.((payload, stamp) => {
      if (isDataOwnerPushCurrent(stamp) && matchesRuntimePatch(payload)) cb();
    });
    return () => { offWorkers?.(); offHost?.(); offSessions?.(); };
  }
  return window.electronAPI.deviceLink?.onRemotePush?.((push, localOwnerStamp) => {
    if (push.deviceId !== deviceId || !isDeviceLinkRemotePushCurrent(push, localOwnerStamp)) return;
    if (
      (push.channel === 'maker:orca:worker-changed' &&
        (push.payload as { leadSessionId?: string })?.leadSessionId === leadSessionId)
      || (push.channel === 'local-db:sessions:patched' && matchesRuntimePatch(push.payload))
    ) cb();
  }) ?? (() => {});
}
