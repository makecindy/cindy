import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sendReviewMessage } from '@/features/right-sidebar/plugins/review/reviewSender';
import type { DesktopRemoteOutboxMessageRecord } from '../../main/maker-host/remoteOutboxStoreCore';
import { handleInvoke, type DeviceLinkIpcDeps } from '../../main/device-link/ipc';
import { persistedLocalAcpSessionId } from '../../main/maker-ipc/sessionBindingLifecycle';
import { describeToolUse } from '@cindy/maker-shared/tool-use-descriptor';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { extractIpcError } from '../../shared/ipcError';
import { GHOST_SETUP_MAX_INTERACTION_STEPS, GHOST_SETUP_MAX_STEPS } from '../../shared/ghost';
import type { AgentInputProjection, AgentInputQueuedMessage } from '../../shared/agentInputQueue';
import { isPlanTurnWorking } from '@/features/cc-agent/lib/planTurnActivity';
import type { Message, Session } from '@/lib/ccAgent.types';
import type { AttachedFile, MentionedResource } from '@/lib/fileTypes';
import { findErrorTailMessage, hasSavedPiInterruptedReply } from '@/lib/errorTailMessage';
import { latestSettledAssistantMs } from '@/features/bots/botConversationPresentation';
import { clearSessionStarting, hasStartingTerminal } from '@/lib/sessionStartingStore';

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []),
  aroundClientId: vi.fn(async () => []),
  create: vi.fn(async () => ({}) as unknown),
  updateContent: vi.fn(async () => ({}) as unknown),
  dismissError: vi.fn(async () => ({}) as unknown),
}));

vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => ({
    agentKind: 'codex',
    remoteHostId: null,
    sdkSessionId: null,
    fastMode: false,
    contextTokens: 0,
    contextWindow: 0,
    totalCostUsd: 0,
  })),
  update: vi.fn(async () => ({})),
  touchUserSend: vi.fn(async () => ({})),
}));

vi.mock('@/lib/sessionsBus', () => ({
  emitPatch: vi.fn(),
}));

vi.mock('@/lib/userPromptStore', () => ({
  getUserPrompt: () => '',
}));

vi.mock('@/lib/memorySettingsStore', () => ({
  getMakerMemoryEnabled: () => true,
}));

const errorBannerLog = vi.hoisted(() => vi.fn());
vi.mock('@/lib/logger', () => ({
  createLogger: (name: string) => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: name === 'maker/error-banner' ? errorBannerLog : vi.fn(),
  }),
}));

vi.mock('@/lib/imageRef', () => ({
  parseUserContent: vi.fn((content: unknown) => {
    let value = content;
    if (typeof content === 'string' && content.startsWith('{')) {
      try {
        value = JSON.parse(content);
      } catch {
      }
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      if (typeof record.text === 'string') {
        return {
          text: record.text,
          images: Array.isArray(record.images) ? record.images : [],
          files: Array.isArray(record.files) ? record.files : [],
          ...(Array.isArray(record.agentReferences)
            ? { agentReferences: record.agentReferences }
            : {}),
        };
      }
    }
    return { text: String(content), images: [], files: [] };
  }),
  stringifyUserContent: vi.fn((text: string, images = [], files = []) =>
    JSON.stringify({ text, images, files }),
  ),
}));

vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: vi.fn(),
  flushDraft: vi.fn(),
  restoreRemoteOptimisticDraft: vi.fn(),
  setRemoteOptimisticAttachmentUrls: vi.fn(),
  plainTextToTiptapDoc: (s: string) => ({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }],
  }),
}));

import {
  isRemoteOptimisticSessionPurgedError,
  makerChatStore,
  type ChatMessage,
} from '@/lib/makerChatStore';
import {
  __resetComposerTypingActivityForTest,
  isComposerTypingRecently,
  markComposerTypingActivity,
} from '@/lib/composerTypingActivity';
import * as messageService from '@/lib/messageService';
import * as sessionService from '@/lib/sessionService';
import * as sessionsBus from '@/lib/sessionsBus';
import { mergeDesktopRemoteOutboxMessage } from '../../shared/desktopRemoteOutboxContract';
import { restoreRemoteOptimisticDraft, setRemoteOptimisticAttachmentUrls } from '@/lib/composerDraftStore';
import {
  hasPersistedRemoteOutboxMessage,
  hydrateDesktopRemoteOutbox,
  clearDesktopRemoteOutboxRuntimeState,
  registerDesktopRemoteOutboxHandlers,
  updateRemoteOutboxMessageAttachments,
  resetDesktopRemoteOutboxForTest,
} from '@/lib/desktopRemoteOutbox';
import { getToastSnapshot, toast } from '@/lib/toast';
import i18n from '@/i18n';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import {
  __resetStickySessionOriginForTest,
  getStickySessionDeviceId,
} from '@/features/device-link/stickySessionOrigin';
import {
  __testing as dataOwnerGenerationTesting,
  getDataOwnerGeneration,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { CONTINUE_AFTER_APP_EXIT_PROMPT } from '../../shared/interruptedTurn';
import { piReplyText, piReplyThinking } from '../../test/fixtures/piSuccessfulReply';
import { createPiTranslateContext, disposePiTranslateContext, translatePiEvent } from '../../../../../packages/maker-core/src/agents/pi/translator';
import { createAsyncQueue } from '../../../../../packages/maker-core/src/agents/shared/async-queue';
import type { AgentEvent } from '../../../../../packages/maker-core/src/types/events';
import type { Logger } from '../../../../../packages/maker-core/src/interfaces/logger';

const SESSION_ID = 'text-delta-batching';
const MODEL = 'gpt-5';
const EFFORT = 'medium';
const PERMISSION_MODE = 'default';
const WORKING_DIR = 'C:\\workspace';
const LITELLM_INVALID_PROXY_TOKEN =
  'Invalid proxy server token passed; Unable to find token in cache or `LiteLLM_VerificationTokenTable`';

function serverMessage(
  patch: Omit<Message, 'toolUseId' | 'agentMeta'> &
    Partial<Pick<Message, 'toolUseId' | 'agentMeta'>>,
): Message {
  return {
    toolUseId: null,
    agentMeta: null,
    ...patch,
  };
}

let onEvent: ((data: unknown, ownerStamp?: unknown) => void) | undefined;
let onStatusChanged: ((data: unknown) => void) | undefined;
let onDeviceLinkStatusChanged: ((data: unknown) => void) | undefined;
let onPresenceChanged: ((data: unknown) => void) | undefined;
let onRemotePush: ((data: unknown, ownerStamp?: unknown) => void) | undefined;
let onDbMessageCreated: ((data: unknown) => void) | undefined;
let onDbMessageDeleted: ((data: unknown) => void) | undefined;
let onErrorPersisted: ((data: unknown, ownerStamp?: unknown) => void) | undefined;
let onInputProjection: ((data: unknown) => void) | undefined;
let onInteractionRequest: ((data: unknown) => void) | undefined;
let onInteractionDismissed: ((data: unknown) => void) | undefined;
let onGhostMessageBlocked: ((data: unknown, ownerStamp?: unknown) => void) | undefined;
let onGhostMessageRewritten: ((data: unknown, ownerStamp?: unknown) => void) | undefined;
let onGhostAssistantRewritten: ((data: unknown, ownerStamp?: unknown) => void) | undefined;
let onGhostAssistantPending: ((data: unknown, ownerStamp?: unknown) => void) | undefined;
let onGhostHookFused: ((data: unknown, ownerStamp?: unknown) => void) | undefined;
let onGhostNotify: ((data: unknown, ownerStamp?: unknown) => void) | undefined;
let onGhostPreviewOpen: ((data: unknown, ownerStamp?: unknown) => void) | undefined;
const getPendingInteractions = vi.fn<
  (sessionId: string) => Promise<
    Array<{
      request: { kind: string; requestId: string; [key: string]: unknown };
      persistId?: string;
    }>
  >
>(async () => []);
const deviceLinkInvoke =
  vi.fn<(deviceId: string, channel: string, args: unknown[], scheduling?: unknown) => Promise<unknown>>();

const input = {
  getProjection: vi.fn(async (sessionId: string) => projection(sessionId)),
  enqueue: vi.fn(async (sessionId: string, item: AgentInputQueuedMessage) =>
    projection(sessionId, { pendingQueue: [item] }),
  ),
  compact: vi.fn(async (sessionId: string) => projection(sessionId)),
  steer: vi.fn(async () => true),
  stop: vi.fn(async (sessionId: string) => projection(sessionId)),
  resume: vi.fn(async (sessionId: string) => projection(sessionId)),
  retryLastError: vi.fn(async (sessionId: string) => projection(sessionId)),
  clearError: vi.fn(async (sessionId: string) => projection(sessionId)),
  remove: vi.fn(async (sessionId: string) => projection(sessionId)),
  updateText: vi.fn(async (sessionId: string) => projection(sessionId)),
  move: vi.fn(async (sessionId: string) => projection(sessionId)),
  setExpanded: vi.fn(async (sessionId: string) => projection(sessionId)),
  setInteractionLock: vi.fn(async (sessionId: string) => projection(sessionId)),
  setEditLock: vi.fn(async (sessionId: string) => projection(sessionId)),
  clearSession: vi.fn(async (sessionId: string, clearedAt?: string) => {
    void clearedAt;
    return projection(sessionId);
  }),
  persistTurnErrorDeferred: vi.fn(async (): Promise<string | undefined> => undefined),
};

function projection(
  sessionId: string,
  patch: Partial<AgentInputProjection> = {},
): AgentInputProjection {
  return {
    sessionId,
    pendingQueue: [],
    steeringQueueClientIds: [],
    queuePaused: false,
    queueExpanded: false,
    queueInteractionLocks: [],
    queueEditLocks: [],
    queueAbortPending: false,
    error: null,
    recovery: null,
    errorRetryText: null,
    credentialSwitchWait: null,
    ...patch,
  };
}

function activeTurnRecoveryItem(
  text = 'hello gateway',
  clientId = 'user-client',
  providerId: string | null | undefined = 'xd',
): AgentInputQueuedMessage {
  return {
    clientId,
    text,
    persistedContent: text,
    model: MODEL,
    effort: EFFORT,
    permissionMode: PERMISSION_MODE,
    workingDir: WORKING_DIR,
    chatMessage: {
      clientId,
      role: 'user',
      content: text,
      createdAt: '2026-01-01T00:00:01.000Z',
    },
    createOpts: {
      agentKind: 'claude-code',
      workingDir: WORKING_DIR,
      model: MODEL,
      ...(providerId !== undefined ? { providerId } : {}),
      effort: EFFORT,
      permissionMode: PERMISSION_MODE,
    },
  };
}

function emitGatewayProxyTokenFailure(
  data: Record<string, unknown>,
  source: 'claude-code' | 'codex' = 'claude-code',
): void {
  onEvent?.({
    sessionId: SESSION_ID,
    event: { type: 'error', source, data },
  });
  onEvent?.({
    sessionId: SESSION_ID,
    event: { type: 'done', source, data: { is_error: true } },
  });
}

function installElectronBridge(): void {
  onEvent = undefined;
  onStatusChanged = undefined;
  onDeviceLinkStatusChanged = undefined;
  onPresenceChanged = undefined;
  onRemotePush = undefined;
  onDbMessageCreated = undefined;
  onDbMessageDeleted = undefined;
  onErrorPersisted = undefined;
  onInputProjection = undefined;
  onInteractionRequest = undefined;
  onInteractionDismissed = undefined;
  onGhostMessageBlocked = undefined;
  onGhostMessageRewritten = undefined;
  onGhostAssistantRewritten = undefined;
  onGhostAssistantPending = undefined;
  onGhostHookFused = undefined;
  onGhostNotify = undefined;
  onGhostPreviewOpen = undefined;
  for (const fn of Object.values(input) as Array<{ mockClear: () => void }>) {
    fn.mockClear();
  }
  deviceLinkInvoke.mockReset();

  const w = globalThis as unknown as { window: Record<string, unknown> };
  w.window = {
    electronAPI: {
      remoteOutbox: { list: vi.fn(async () => []), upsert: vi.fn(async () => {}), remove: vi.fn(async () => {}), removeSession: vi.fn(async () => {}) },
      maker: {
        input,
        onInputProjection: (cb: (data: unknown) => void) => {
          onInputProjection = cb;
          return vi.fn();
        },
        onEvent: (cb: (data: unknown, ownerStamp?: unknown) => void) => {
          onEvent = cb;
          return vi.fn();
        },
        onStatusChanged: (cb: (data: unknown) => void) => {
          onStatusChanged = cb;
          return vi.fn();
        },
        onInteractionRequest: (cb: (data: unknown) => void) => {
          onInteractionRequest = cb;
          return vi.fn();
        },
        onInteractionDismissed: (cb: (data: unknown) => void) => {
          onInteractionDismissed = cb;
          return vi.fn();
        },
        send: vi.fn(async () => ({ accepted: true })),
        resolveInteraction: vi.fn(async () => ({ accepted: true })),
        submitPluginSetupInline: vi.fn(async () => {}),
        assistPluginOauth: vi.fn(async () => ({ accepted: true })),
        submitRemotePluginSecret: vi.fn(async () => ({ accepted: true })),
        getPendingInteractions,
        steer: vi.fn(async () => true),
        generateTitle: vi.fn(async () => ({ title: 't' })),
        abortSession: vi.fn(async () => {}),
        closeSession: vi.fn(async () => {}),
        listActive: vi.fn(async () => []),
      },
      cacheMediaForSession: vi.fn(async ({ sessionId }: { sessionId: string }) => ({
        url: `xdt-image://${sessionId}/private.png`,
        name: 'private.png',
        ext: '.png',
        mimeType: 'image/png',
        size: 1,
      })),
      safeStorageRead: vi.fn(async () => 'local-key'),
      modelAccess: {
        retry: vi.fn(async () => ({ state: 'ok', source: 'server', endpoint: 'https://gw.test' })),
        rotate: vi.fn(),
        getStatus: vi.fn(),
        onStatusChange: vi.fn(),
      },
      localDb: {
        messages: {
          onDeleted: (cb: (data: unknown) => void) => {
            onDbMessageDeleted = cb;
            return vi.fn();
          },
          onCreated: (cb: (data: unknown) => void) => {
            onDbMessageCreated = cb;
            return vi.fn();
          },
          onErrorPersisted: (cb: (data: unknown, ownerStamp?: unknown) => void) => {
            onErrorPersisted = cb;
            return vi.fn();
          },
        },
        sessions: {
          ackInterrupted: vi.fn(async () => undefined),
        },
      },
      deviceLink: {
        invoke: deviceLinkInvoke,
        onStatusChanged: (cb: (data: unknown) => void) => {
          onDeviceLinkStatusChanged = cb;
          return vi.fn();
        },
        onPresenceChanged: (cb: (data: unknown) => void) => {
          onPresenceChanged = cb;
          return vi.fn();
        },
        onRemotePush: (cb: (data: unknown, ownerStamp?: unknown) => void) => {
          onRemotePush = cb;
          return vi.fn();
        },
      },
      ghosts: {
        onUserMessageBlocked: (cb: (data: unknown, ownerStamp?: unknown) => void) => {
          onGhostMessageBlocked = cb;
          return vi.fn();
        },
        onUserMessageRewritten: (cb: (data: unknown, ownerStamp?: unknown) => void) => {
          onGhostMessageRewritten = cb;
          return vi.fn();
        },
        onAssistantMessageRewritten: (cb: (data: unknown, ownerStamp?: unknown) => void) => {
          onGhostAssistantRewritten = cb;
          return vi.fn();
        },
        onAssistantMessagePending: (cb: (data: unknown, ownerStamp?: unknown) => void) => {
          onGhostAssistantPending = cb;
          return vi.fn();
        },
        onHookFused: (cb: (data: unknown, ownerStamp?: unknown) => void) => {
          onGhostHookFused = cb;
          return vi.fn();
        },
        onNotify: (cb: (data: unknown, ownerStamp?: unknown) => void) => {
          onGhostNotify = cb;
          return vi.fn();
        },
        onPreviewOpen: (cb: (data: unknown, ownerStamp?: unknown) => void) => {
          onGhostPreviewOpen = cb;
          return vi.fn();
        },
      },
    },
  };
}

function emitTextDelta(
  text: string,
  sessionId = SESSION_ID,
  persistId = 'assistant-1',
): void {
  onEvent?.({
    sessionId,
    event: {
      type: 'text',
      source: 'claude-code',
      data: { text, isFinal: false },
    },
    persistId,
  });
}

function emitDbMessageCreated(
  message: Pick<Message, 'clientId' | 'role' | 'content' | 'createdAt'> & Partial<Message>,
  sessionId = SESSION_ID,
): void {
  onDbMessageCreated?.({
    sessionId,
    message: {
      id: message.id ?? `row-${message.clientId}`,
      sessionId,
      toolUseId: message.toolUseId ?? null,
      agentMeta: message.agentMeta ?? null,
      ...message,
    },
  });
}

function emitStatus(
  data: {
    status: string;
    isRunning: boolean;
    tokenUsage?: number;
    costUsd?: number;
    contextTokens?: number;
    contextWindow?: number;
  },
  sessionId = SESSION_ID,
): void {
  onEvent?.({
    sessionId,
    event: {
      type: 'status',
      source: 'claude-code',
      data: {
        tokenUsage: 0,
        contextTokens: 0,
        contextWindow: 0,
        ...data,
      },
    },
  });
}

function emitInteractionRequest(
  request: { kind?: unknown; requestId?: unknown; [k: string]: unknown },
  persistId?: string,
  sessionId = SESSION_ID,
): void {
  onInteractionRequest?.({ sessionId, request, persistId });
}

function pluginSetupRequest(revision: number) {
  return {
    kind: 'plugin_setup',
    requestId: 'plugin-setup-1',
    revision,
    ghost: { id: 'filo-google', name: 'Filo Google' },
    intro: 'Connect your account',
    steps: [
      {
        id: 'google-account',
        title: 'Google account',
        description: 'Authorize access',
        phase: revision >= 2 ? 'action_running' : 'pending',
        action: { id: 'oauth:google-account', kind: 'oauth_connect' },
      },
    ],
  };
}

function inlinePluginSetupRequest(revision: number) {
  return {
    ...pluginSetupRequest(revision),
    ghost: { id: 'art', name: 'Art' },
    intro: 'Configure Art',
    steps: [
      {
        id: 'api-key',
        title: 'API Key',
        description: 'Stored securely on this desktop.',
        phase: 'pending',
        action: {
          id: 'inline:api-key',
          kind: 'inline_form',
          form: {
            fields: [
              {
                id: 'value',
                type: 'secret',
                label: 'API Key',
                externalLink: {
                  url: 'https://console.example.com/keys',
                },
                required: true,
                maxLength: 200,
              },
            ],
          },
        },
      },
    ],
  };
}

const flushPromises = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

describe('makerChatStore text delta batching', () => {
  it.each([
    { reason: undefined, errorStatus: 503 },
    { reason: 'turn-failed', errorStatus: undefined },
    { reason: 'empty-response', errorStatus: undefined },
  ])('retains the legacy Host error identity after presentation formatting ($reason, $errorStatus)', ({ reason, errorStatus }) => {
    const unsubscribe = makerChatStore.subscribeLight(SESSION_ID, vi.fn());
    try {
      onEvent?.({ sessionId: SESSION_ID, persistId: 'legacy-error-row', event: {
        type: 'error', source: 'claude-code',
        data: { isTerminal: true, message: 'failed', reason, errorStatus },
      } });
      expect(makerChatStore.getLightSnapshot(SESSION_ID)).toMatchObject({
        error: reason === 'turn-failed' ? i18n.t('logic.errors.turnFailed')
          : reason === 'empty-response' ? i18n.t('logic.errors.emptyResponse') : 'failed (HTTP 503)',
        errorPersistId: 'legacy-error-row',
      });
      onEvent?.({ sessionId: SESSION_ID, event: { type: 'done', source: 'claude-code', data: {} } });
      onInputProjection?.(projection(SESSION_ID, { error: 'failed', errorReason: reason }));
      expect(makerChatStore.getLightSnapshot(SESSION_ID).errorPersistId).toBe('legacy-error-row');
    } finally { unsubscribe(); }
  });

  it('preserves provider guidance when a terminal event has the generic turn-failed reason', () => {
    const unsubscribe = makerChatStore.subscribeLight(SESSION_ID, vi.fn());
    try {
      const message = JSON.stringify({ error: 'future_code', message: 'Choose a smaller file.' });
      onEvent?.({ sessionId: SESSION_ID, event: { type: 'error', source: 'claude-code',
        data: { isTerminal: true, message, reason: 'turn-failed' } } });
      expect(makerChatStore.getLightSnapshot(SESSION_ID).error).toBe(message);
    } finally { unsubscribe(); }
  });

  it('preserves raw diagnostic array payloads when a terminal event has the generic turn-failed reason', () => {
    const unsubscribe = makerChatStore.subscribeLight(SESSION_ID, vi.fn());
    try {
      const message = '[{"message":"internal diagnostic"}]';
      onEvent?.({ sessionId: SESSION_ID, event: { type: 'error', source: 'claude-code',
        data: { isTerminal: true, message, reason: 'turn-failed' } } });
      expect(makerChatStore.getLightSnapshot(SESSION_ID).error).toBe(message);
    } finally { unsubscribe(); }
  });

  it('restores the active error row ID from a snapshot without replaying its terminal event', () => {
    const notify = vi.fn();
    const unsubscribe = makerChatStore.subscribeLight(SESSION_ID, notify);
    onInputProjection?.({ ...projection(SESSION_ID, { error: 'failed' }), errorPersistId: 'error-current' });
    expect(makerChatStore.getLightSnapshot(SESSION_ID).errorPersistId).toBe('error-current');
    onInputProjection?.(projection(SESSION_ID, { error: 'failed' }));
    expect(makerChatStore.getLightSnapshot(SESSION_ID).errorPersistId).toBe('error-current');
    onInputProjection?.(projection(SESSION_ID, { error: 'replacement failure' }));
    expect(makerChatStore.getLightSnapshot(SESSION_ID).errorPersistId).toBeNull();
    onInputProjection?.({ ...projection(SESSION_ID, { error: 'failed' }), errorPersistId: 'error-next' });
    expect(makerChatStore.getLightSnapshot(SESSION_ID).errorPersistId).toBe('error-next');
    onInputProjection?.({ ...projection(SESSION_ID), errorPersistId: 'error-next' });
    expect(makerChatStore.getLightSnapshot(SESSION_ID).errorPersistId).toBeNull();
    unsubscribe();
  });

  it('projects host continuation eligibility to light subscribers and revokes missing eligibility', () => {
    const notify = vi.fn();
    const unsubscribe = makerChatStore.subscribeLight(SESSION_ID, notify);
    const failed = projection(SESSION_ID, { error: 'capacity', errorCanContinue: true });
    onInputProjection?.(failed);
    expect(makerChatStore.getLightSnapshot(SESSION_ID).errorCanContinue).toBe(true);
    const afterEligible = notify.mock.calls.length;
    onInputProjection?.(projection(SESSION_ID, { error: 'capacity' }));
    expect(makerChatStore.getLightSnapshot(SESSION_ID).errorCanContinue).toBe(false);
    expect(notify.mock.calls.length).toBeGreaterThan(afterEligible);
    unsubscribe();
  });

  it.each(['turn-start', 'replacement', 'recoverable', 'persisted', 'clear'] as const)(
    'revokes continuation eligibility at the %s boundary without a projection', async (boundary) => {
      onInputProjection?.(projection(SESSION_ID, { error: 'capacity', errorCanContinue: true }));
      const terminal = (message: string, persistId?: string, errorStatus?: number) => onEvent?.({
        sessionId: SESSION_ID, persistId,
        event: { type: 'error', source: 'claude-code', data: { isTerminal: true, message, errorStatus } },
      });
      terminal('capacity', 'eligible-error', 503);
      onEvent?.({ sessionId: SESSION_ID, event: { type: 'done', source: 'claude-code', data: {} } });
      expect(makerChatStore.getLightSnapshot(SESSION_ID).errorCanContinue).toBe(true);
      if (boundary === 'turn-start') {
        emitStatus({ status: 'Running', isRunning: true });
        terminal('capacity');
      } else if (boundary === 'replacement') {
        terminal('different error', 'different-id');
      } else if (boundary === 'recoverable') {
        onEvent?.({ sessionId: SESSION_ID,
          event: { type: 'error', source: 'claude-code', data: { isTerminal: false, message: 'retrying' } } });
      } else if (boundary === 'persisted') {
        onErrorPersisted?.({ sessionId: SESSION_ID, persistId: 'eligible-error' });
      } else {
        makerChatStore.clearError(SESSION_ID);
        await flushPromises();
      }
      expect(makerChatStore.getLightSnapshot(SESSION_ID).errorCanContinue).toBe(false);
    },
  );

  it.each(['local', 'remote'])('retains IM completion provenance through %s ingress and resets it for App turns', (source) => {
    if (source === 'remote') remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    const emit = (event: unknown) => {
      const payload = { sessionId: SESSION_ID, event };
      if (source === 'remote') onRemotePush?.({ deviceId: 'device-1', channel: 'maker:event', payload });
      else onEvent?.(payload);
    };
    const turnOrigin = { kind: 'user', surface: 'im' };
    emit({ type: 'status', data: { isRunning: true }, turnOrigin });
    emit({ type: 'status', data: { isRunning: false, status: 'Done' }, turnOrigin });
    expect(makerChatStore.wasLastStopQuietCompletion(SESSION_ID)).toBe(true);
    emit({ type: 'done', data: {}, turnOrigin });
    expect(makerChatStore.wasLastStopQuietCompletion(SESSION_ID)).toBe(true);
    emit({ type: 'done', data: {} });
    expect(makerChatStore.wasLastStopQuietCompletion(SESSION_ID)).toBe(true);
    emit({ type: 'status', data: { isRunning: false } });
    expect(makerChatStore.wasLastStopQuietCompletion(SESSION_ID)).toBe(true);
    emit({ type: 'status', data: { isRunning: true } });
    expect(makerChatStore.wasLastStopQuietCompletion(SESSION_ID)).toBe(false);
    emit({ type: 'done', data: {} });
    expect(makerChatStore.wasLastStopQuietCompletion(SESSION_ID)).toBe(false);
  });

  it('repairs remote text before new deltas and ignores a repair after durable takeover', () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    const send = (channel: string, payload: unknown, deviceId = 'device-1') => onRemotePush?.({ deviceId, channel, payload });
    const text = (value: string) => ({ sessionId: SESSION_ID, persistId: 'assistant-1',
      event: { type: 'text', data: { text: value, isFinal: false } } });
    const repair = { ...text('prefix suffix'), event: { type: 'text', data: {
      text: 'prefix suffix', isFinal: false, isFullText: true, createdAt: '2026-09-08T00:00:01Z',
    } } };
    send('maker:event', text(' suffix'));
    send('maker:session-sync', repair);
    send('maker:session-sync', repair);
    send('maker:event', text(' tail'));
    vi.advanceTimersByTime(32);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({ clientId: 'assistant-1', content: 'prefix suffix tail',
        createdAt: '2026-09-08T00:00:01.000Z', isStreaming: true }),
    ]);
    send('maker:session-sync', { ...repair, event: { type: 'text', data: { text: 'wrong owner', isFullText: true, isFinal: false } } }, 'device-2');
    expect(makerChatStore.getSnapshot(SESSION_ID).messages[0].content).toBe('prefix suffix tail');
    send('local-db:messages:created', { sessionId: SESSION_ID, message: {
      id: 'db-id', clientId: 'assistant-1', role: 'assistant', content: 'durable answer', createdAt: '2026-09-08T00:00:01Z',
    } });
    send('maker:session-sync', repair);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({ clientId: 'assistant-1', content: 'durable answer', isStreaming: false }),
    ]);
  });

  const MULTI_SESSION_IDS = Array.from({ length: 10 }, (_, i) => `${SESSION_ID}-multi-${i}`);
  const LRU_SESSION_IDS = Array.from({ length: 21 }, (_, i) => `${SESSION_ID}-lru-${i}`);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    makerChatStore.__teardownGlobalListeners();
    makerChatStore.purgeSession(SESSION_ID);
    makerChatStore.__resetRemoteTerminalTombstonesForTest();
    remoteProjectsStore.clear();
    remoteProjectsStore.__resetPinnedOriginsForTest();
    __resetStickySessionOriginForTest();
    dataOwnerGenerationTesting.reset();
    setDataOwnerGeneration('owner-a');
    for (const sessionId of MULTI_SESSION_IDS) makerChatStore.purgeSession(sessionId);
    for (const sessionId of LRU_SESSION_IDS) makerChatStore.purgeSession(sessionId);
    installElectronBridge();
    makerChatStore.initGlobalListeners();
  });

  afterEach(() => {
    __resetComposerTypingActivityForTest();
    makerChatStore.__teardownGlobalListeners();
    makerChatStore.purgeSession(SESSION_ID);
    makerChatStore.__resetRemoteTerminalTombstonesForTest();
    remoteProjectsStore.clear();
    remoteProjectsStore.__resetPinnedOriginsForTest();
    __resetStickySessionOriginForTest();
    dataOwnerGenerationTesting.reset();
    for (const sessionId of MULTI_SESSION_IDS) makerChatStore.purgeSession(sessionId);
    for (const sessionId of LRU_SESSION_IDS) makerChatStore.purgeSession(sessionId);
    vi.useRealTimers();
  });

  it.each(['none', 'update', 'large-update', 'file'] as const)('scopes a group task completion with task-only output=%s', extra => {
    const clientId = 'group-cindy:execution-1:1';
    emitDbMessageCreated({ clientId, role: 'user', content: 'Question', createdAt: '2026-10-01T00:00:01Z' });
    if (extra === 'file') emitDbMessageCreated({ clientId: 'write', role: 'tool_use', toolUseId: 'write-file',
      content: JSON.stringify({ toolName: 'Write', toolInput: { file_path: '/work/report.txt', content: 'Report' } }),
      createdAt: '2026-10-01T00:00:02Z' });
    if (extra === 'update' || extra === 'large-update') emitDbMessageCreated({ clientId: 'report', role: 'assistant',
      content: extra === 'large-update' ? 'x'.repeat(150_000) : 'Private report',
      createdAt: '2026-10-01T00:00:02Z' });
    emitDbMessageCreated({ clientId: 'result', role: 'assistant', content: 'Answer',
      createdAt: '2026-10-01T00:00:03Z', agentMeta: { replyToClientId: clientId, turnCompleted: true } });
    onEvent?.({ sessionId: SESSION_ID, event: { type: 'done', source: 'codex',
      agentMeta: { replyToClientId: clientId }, data: {} } });
    expect(makerChatStore.getLastGroupTaskReply(SESSION_ID)).toEqual(extra === 'none' ? { clientId, content: 'Answer', answerId: 'result' } : undefined);
  });

  it.each([
    ['claude-code', 'done', 'sendMessage'], ['pi', 'done', 'sendMessage'],
    ['codex', 'done', 'sendMessage'], ['pi', 'error', 'sendMessage'],
    ['pi', 'done', 'steerMessage'],
  ] as const)('records only the submitted input’s %s %s terminal after %s across view absence', async (source, type, method) => {
    const terminal = { type, source, data: type === 'error' ? { message: 'Remote turn failed' } : {} };
    const status = { type: 'status', source, data: { isRunning: false, status: 'Done', tokenUsage: 0 } };
    try {
      onEvent?.({ sessionId: SESSION_ID, event: terminal });
      await makerChatStore[method](SESSION_ID, 'next input', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR);
      const clientId = method === 'sendMessage'
        ? input.enqueue.mock.calls.at(-1)?.[1].clientId
        : vi.mocked(window.electronAPI.maker.input.steer).mock.calls.at(-1)?.[1].clientId;
      expect(clientId).toBeTruthy();
      const event = { ...terminal, agentMeta: { replyToClientId: clientId } };
      for (const replyToClientId of ['previous-input', undefined]) {
        onEvent?.({ sessionId: SESSION_ID, event: { ...terminal, agentMeta: { replyToClientId } } });
        expect(hasStartingTerminal(SESSION_ID)).toBe(false);
      }
      expect(hasStartingTerminal(SESSION_ID)).toBe(false);
      onEvent?.({ sessionId: SESSION_ID, event: { ...event, turnScope: 'background' } });
      if (type === 'done') onEvent?.({ sessionId: SESSION_ID, event: { ...event, turnContinuationId: 1 } });
      expect(hasStartingTerminal(SESSION_ID)).toBe(false);
      if (type === 'done') {
        onEvent?.({ sessionId: SESSION_ID, event: status });
        expect(hasStartingTerminal(SESSION_ID)).toBe(false);
        onEvent?.({ sessionId: SESSION_ID, event: { ...event, data: { silentStop: true } } });
        expect(hasStartingTerminal(SESSION_ID)).toBe(false);
        onEvent?.({ sessionId: SESSION_ID, event: status });
        expect(hasStartingTerminal(SESSION_ID)).toBe(false);
      } else {
        for (const recovery of [{ isTerminal: false }, { willRetry: true }]) {
          onEvent?.({ sessionId: SESSION_ID, event: { ...event, data: { ...event.data, ...recovery } } });
          expect(hasStartingTerminal(SESSION_ID)).toBe(false);
        }
      }
      onEvent?.({ sessionId: SESSION_ID, event });
      expect(hasStartingTerminal(SESSION_ID)).toBe(true);
    } finally {
      clearSessionStarting(SESSION_ID);
    }
  });

  const persistedAcpId = (sdkSessionId: string) => persistedLocalAcpSessionId({
    id: SESSION_ID, agentKind: 'acp', sdkSessionId, agentDeviceId: null, remoteHostId: null,
  });

  it('logs the bound ACP session on the first error without writing its persisted ID back', async () => {
    const row = { agentKind: 'acp', sdkSessionId: 'previous' } as unknown as Session;
    vi.mocked(sessionService.get).mockResolvedValueOnce(row);
    makerChatStore.ensureInitialMessages(SESSION_ID);
    await flushPromises();
    expect(makerChatStore.getSnapshot(SESSION_ID).sdkSessionId).toBe('previous');

    onEvent?.(persistedAcpId('acp-current'));
    onEvent?.({ sessionId: SESSION_ID, event: {
      type: 'error',
      data: { message: 'request inline media budget exceeded', reason: 'acp-request-failed', isTerminal: true },
    } });
    expect(errorBannerLog).toHaveBeenCalledWith('SDK error surfaced to user', expect.stringContaining('"sdkSessionId":"acp-current"'));
    expect(sessionService.update).not.toHaveBeenCalled();
  });

  it('keeps the bound ACP session when an older initial read settles later', async () => {
    const stale = Promise.withResolvers<Session>();
    vi.mocked(sessionService.get).mockReturnValueOnce(stale.promise);
    makerChatStore.ensureInitialMessages(SESSION_ID);
    onEvent?.(persistedAcpId('acp-current'));
    stale.resolve({ agentKind: 'acp', sdkSessionId: 'previous' } as unknown as Session);
    await flushPromises();
    expect(makerChatStore.getSnapshot(SESSION_ID).sdkSessionId).toBe('acp-current');
    expect(sessionService.update).not.toHaveBeenCalled();
  });

  it('ignores a persisted local ACP session for a different owner or a remote task', () => {
    onEvent?.(persistedAcpId('wrong-owner'), { dataOwnerId: 'owner-b', ownerGeneration: 1 });
    expect(makerChatStore.getSnapshot(SESSION_ID).sdkSessionId).toBeNull();
    remoteProjectsStore.setDeviceSessions('device-1', 'Test Mac', [
      { id: SESSION_ID, status: 'active', title: 'Remote task' } as Session,
    ]);
    expect(getStickySessionDeviceId(SESSION_ID)).toBe('device-1');
    onEvent?.(persistedAcpId('local-only'));
    expect(makerChatStore.getSnapshot(SESSION_ID).sdkSessionId).toBeNull();
    expect(sessionService.update).not.toHaveBeenCalled();
  });

  it.each(['push', 'sticky'])('mirrors a remote SDK id without a local write (%s)', (origin) => {
    const payload = { sessionId: SESSION_ID, event: { type: 'session_id', source: 'codex', data: 'remote-sdk' } };
    if (origin === 'push') {
      expect(getStickySessionDeviceId(SESSION_ID)).toBeUndefined();
      onRemotePush?.({ deviceId: 'device-1', channel: 'maker:event', payload });
    } else {
      remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
      expect(getStickySessionDeviceId(SESSION_ID)).toBe('device-1');
      remoteProjectsStore.__resetPinnedOriginsForTest();
      onEvent?.(payload);
    }
    expect(makerChatStore.getSnapshot(SESSION_ID).sdkSessionId).toBe('remote-sdk');
    expect(sessionService.update).not.toHaveBeenCalled();
  });

  it('persists the SDK id for a locally owned task running over SSH', () => {
    makerChatStore.setSessionRuntime(SESSION_ID, { remoteHostId: 'ssh-host' });
    onEvent?.({ sessionId: SESSION_ID, event: { type: 'session_id', source: 'codex', data: 'ssh-sdk' } });
    expect(makerChatStore.getSnapshot(SESSION_ID).sdkSessionId).toBe('ssh-sdk');
    expect(sessionService.update).toHaveBeenCalledWith(SESSION_ID, { sdkSessionId: 'ssh-sdk' });
  });

  it.each([false, true])('updates the SDK id mirror but persists only in the primary window (sidebar=%s)', async (sidebar) => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { search: sidebar ? '?sidebarWindow=1' : '' },
    });
    const event = { sessionId: SESSION_ID, event: { type: 'session_id', source: 'claude-code', data: 'sdk-live-1' } };
    onEvent?.(event);
    await flushPromises();
    expect(makerChatStore.getSnapshot(SESSION_ID).sdkSessionId).toBe('sdk-live-1');
    onEvent?.(event);
    await flushPromises();
    expect(sessionService.update).toHaveBeenCalledTimes(sidebar ? 0 : 1);
    if (!sidebar) expect(sessionService.update).toHaveBeenCalledWith(SESSION_ID, { sdkSessionId: 'sdk-live-1' });
  });

  it.each([
    { reason: 'manual', postTokens: 46_703 },
    { reason: 'manual', postTokens: 0 },
    { reason: 'threshold', postTokens: 46_703 },
    { reason: 'threshold', postTokens: 0 },
  ] as const)('keeps the Pi $reason compaction snapshot ($postTokens) when history arrives late', async ({ reason, postTokens }) => {
    const running = reason === 'threshold';
    const logger = { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() } as unknown as Logger;
    const ctx = createPiTranslateContext(logger);
    ctx.contextTokens = 579216;
    ctx.contextWindow = 1_000_000;
    ctx.workingContextWindow = 272000;
    const queue = createAsyncQueue<AgentEvent>();
    const deliver = async () => {
      const iterator = queue[Symbol.asyncIterator]();
      while (queue.pending) {
        const { value } = await iterator.next();
        onEvent?.({ sessionId: SESSION_ID, event: value });
      }
      await iterator.return?.();
    };
    try {
      if (running) {
        translatePiEvent({ type: 'agent_start' }, queue, ctx);
        await deliver();
        expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus.contextTokens).toBe(579216);
      }
      translatePiEvent({ type: 'compaction_start', reason }, queue, ctx);
      await deliver();
      expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus.contextTokens).toBe(579216);
      const stale = Promise.withResolvers<Session>();
      vi.mocked(sessionService.get).mockReturnValueOnce(stale.promise);
      makerChatStore.ensureInitialMessages(SESSION_ID);
      translatePiEvent({ type: 'compaction_end', reason, result: {
        tokensBefore: 579216, estimatedTokensAfter: postTokens,
      } }, queue, ctx);
      await deliver();
      const reading = { contextTokens: postTokens, contextWindow: 272000, isRunning: running };
      expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus).toMatchObject(reading);
      stale.resolve({ agentKind: 'pi', contextTokens: 579216, contextWindow: 1_000_000, totalCostUsd: 3 } as Session);
      await flushPromises();
      expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus).toMatchObject({
        ...reading, costUsd: 3,
      });
      if (!running) return;
      translatePiEvent({ type: 'tool_execution_start', toolCallId: 'after-compact', toolName: 'read', args: { path: 'README.md' } }, queue, ctx);
      await deliver();
      expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus.isRunning).toBe(true);
      expect(makerChatStore.getSnapshot(SESSION_ID).messages).toContainEqual(expect.objectContaining({ role: 'tool_use', toolUseId: 'after-compact' }));
    } finally {
      queue.end();
      disposePiTranslateContext(ctx);
    }
  });

  it.each([0, 272_000])('restores history after an unknown Pi startup reading of 0/%i', async (contextWindow) => {
    const pending = Promise.withResolvers<Session>();
    vi.mocked(sessionService.get).mockReturnValueOnce(pending.promise);
    makerChatStore.ensureInitialMessages(SESSION_ID);
    onEvent?.({ sessionId: SESSION_ID, event: { type: 'status', source: 'pi', data: {
      status: 'Working…', isRunning: true, tokenUsage: 0, contextTokens: 0, contextWindow,
    } } });
    pending.resolve({ agentKind: 'pi', contextTokens: 150_000, contextWindow: 272_000 } as Session);
    await flushPromises();
    expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus).toMatchObject({
      contextTokens: 150_000, contextWindow: 272_000, isRunning: true,
    });
  });

  it.each([false, true])('preserves restored usage through Pi startup statuses (already running=%s)', async (isRunning) => {
    onEvent?.({ sessionId: SESSION_ID, event: { type: 'status', source: 'pi', data: {
      status: 'Done', isRunning: false, tokenUsage: 0, contextTokens: 579216, contextWindow: 272000,
    } } });
    if (isRunning) onEvent?.({ sessionId: SESSION_ID, event: { type: 'status', source: 'pi', data: {
      status: 'Working…', isRunning: true, tokenUsage: 0, contextTokens: 579216, contextWindow: 272000,
    } } });
    const logger = { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() } as unknown as Logger;
    const ctx = createPiTranslateContext(logger);
    ctx.contextWindow = 272000;
    const queue = createAsyncQueue<AgentEvent>();
    try {
      for (const event of [{ type: 'agent_start' }, { type: 'message_start', message: { role: 'assistant' } }]) {
        translatePiEvent(event, queue, ctx);
        const iterator = queue[Symbol.asyncIterator]();
        while (queue.pending) {
          const { value } = await iterator.next();
          onEvent?.({ sessionId: SESSION_ID, event: value });
        }
        await iterator.return?.();
        expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus).toMatchObject({
          contextTokens: 579216, contextWindow: 272000, isRunning: true,
        });
      }
    } finally {
      queue.end();
      disposePiTranslateContext(ctx);
    }
  });

  it.each([true, false])('keeps the Pi reply through early persistence and history reload (DB first=%s)', async (dbFirst) => {
    const persisted = [
      serverMessage({
        id: 'pi-thinking-row', clientId: 'pi-thinking', sessionId: SESSION_ID, role: 'thinking',
        content: { kind: 'thinking', text: piReplyThinking, durationMs: 20_000, isRedacted: false },
        createdAt: '2026-08-31T12:34:19.000Z',
      }),
      serverMessage({
        id: 'pi-text-row', clientId: 'pi-text', sessionId: SESSION_ID, role: 'assistant', content: piReplyText,
        agentMeta: { model: 'z-ai/glm-5.3-flash', stopReason: 'stop' },
        createdAt: '2026-08-31T12:34:19.001Z',
      }),
    ];
    const echo = () => persisted.forEach((message) => onDbMessageCreated?.({ sessionId: SESSION_ID, message }));
    if (dbFirst) echo();
    onEvent?.({ sessionId: SESSION_ID, event: {
      type: 'thinking', source: 'pi', data: { stage: 'final', blockId: 'pi-thinking', text: piReplyThinking, durationMs: 20_000 },
    } });
    onEvent?.({ sessionId: SESSION_ID, persistId: 'pi-text', event: {
      type: 'text', source: 'pi', data: { text: piReplyText.slice(0, 5), isFinal: false },
    } });
    onEvent?.({ sessionId: SESSION_ID, persistId: 'pi-text', event: {
      type: 'text', source: 'pi', data: { text: piReplyText, isFinal: true, isFullText: true },
    } });
    if (!dbFirst) echo();
    vi.advanceTimersByTime(32);
    const assertReply = () => expect(makerChatStore.getSnapshot(SESSION_ID).messages.map(({ role, content }) => ({ role, content })))
      .toEqual([{ role: 'thinking', content: piReplyThinking }, { role: 'assistant', content: piReplyText }]);
    assertReply();
    onEvent?.({ sessionId: SESSION_ID, event: { type: 'done', source: 'pi', data: { status: 'completed', result: piReplyText } } });
    assertReply();
    makerChatStore.purgeSession(SESSION_ID);
    vi.mocked(messageService.list).mockResolvedValueOnce(persisted);
    makerChatStore.ensureInitialMessages(SESSION_ID);
    await flushPromises();
    assertReply();
  });

  it('keeps durable Pi notices separate before, during and after a streamed answer and history reload', async () => {
    const notice = (clientId: string, content: string, createdAt: string) => serverMessage({
      id: `${clientId}-row`, clientId, sessionId: SESSION_ID, role: 'assistant', content,
      agentMeta: null, createdAt,
    });
    const enabled = notice('plan-enabled', 'Plan mode enabled.', '2026-09-20T00:00:01Z');
    const user = serverMessage({
      id: 'user-row', clientId: 'user-input', sessionId: SESSION_ID, role: 'user',
      content: JSON.stringify({ text: 'Discuss the report' }), createdAt: '2026-09-20T00:00:02Z',
    });
    const during = notice('extension-warning', 'Extension warning', '2026-09-20T00:00:04Z');
    const after = notice('extension-finished', 'Extension finished', '2026-09-20T00:00:05Z');
    const reply = serverMessage({
      id: 'reply-row', clientId: 'reply', sessionId: SESSION_ID, role: 'assistant',
      content: 'Complete answer', createdAt: '2026-09-20T00:00:03Z',
      agentMeta: { model: 'test-model', stopReason: 'stop', turnCompleted: true },
    });
    for (const message of [enabled, user]) onDbMessageCreated?.({ sessionId: SESSION_ID, message });
    const sendText = (text: string, isFinal: boolean) => onEvent?.({
      sessionId: SESSION_ID, persistId: 'reply', event: {
        type: 'text', source: 'pi', data: { text, isFinal, ...(isFinal ? { isFullText: true } : {}) },
      },
    });
    sendText('Complete ', false);
    vi.advanceTimersByTime(32);
    onDbMessageCreated?.({ sessionId: SESSION_ID, message: during });
    sendText('answer', false);
    vi.advanceTimersByTime(32);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.find((row) => row.clientId === 'reply')?.content)
      .toBe('Complete answer');
    sendText('Complete answer', true);
    onDbMessageCreated?.({ sessionId: SESSION_ID, message: reply });
    onDbMessageCreated?.({ sessionId: SESSION_ID, message: after });
    onEvent?.({ sessionId: SESSION_ID, event: {
      type: 'done', source: 'pi', data: { status: 'completed', result: 'Complete answer' },
    } });
    const assertRows = () => {
      const rows = makerChatStore.getSnapshot(SESSION_ID).messages;
      expect(rows.map((row) => row.clientId)).toEqual(['plan-enabled', 'user-input', 'reply', 'extension-warning', 'extension-finished']);
      expect(rows.find((row) => row.clientId === 'reply')).toMatchObject({ content: 'Complete answer', isStreaming: false });
    };
    assertRows();
    makerChatStore.purgeSession(SESSION_ID);
    vi.mocked(messageService.list).mockResolvedValueOnce([enabled, user, reply, during, after]);
    makerChatStore.ensureInitialMessages(SESSION_ID);
    await flushPromises();
    assertRows();
  });

  it('keeps runtime recovery commentary hidden even when the provider marks it final', () => {
    onEvent?.({ sessionId: SESSION_ID, persistId: 'recovery-note', event: { type: 'text', source: 'codex',
      data: { text: 'Internal recovery', isFinal: false, phase: 'final_answer', runtimeRecovery: true } } });
    vi.advanceTimersByTime(32);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages[0]).toMatchObject({ assistantPhase: 'commentary' });
  });

  it('preserves provider final phase through text batching before a turn completes', () => {
    for (const text of ['First ', 'words']) onEvent?.({ sessionId: SESSION_ID, persistId: 'phase-answer',
      event: { type: 'text', source: 'codex', data: { text, isFinal: false, phase: 'final_answer' } } });
    vi.advanceTimersByTime(32);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toContainEqual(expect.objectContaining({
      content: 'First words', assistantPhase: 'final_answer', isStreaming: true,
    }));
  });

  it('coalesces consecutive text deltas into one store notification', () => {
    let notifyCount = 0;
    const unsubscribe = makerChatStore.subscribe(SESSION_ID, () => {
      notifyCount += 1;
    });

    emitTextDelta('a');
    emitTextDelta('b');
    emitTextDelta('c');

    expect(notifyCount).toBe(0);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(0);

    vi.advanceTimersByTime(32);

    expect(notifyCount).toBe(1);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({
        clientId: 'assistant-1',
        role: 'assistant',
        content: 'abc',
        isStreaming: true,
      }),
    ]);

    unsubscribe();
  });

  it('stretches the delta notification cadence while the composer is being typed in, then restores it', () => {
    let notifyCount = 0;
    const unsubscribe = makerChatStore.subscribe(SESSION_ID, () => {
      notifyCount += 1;
    });

    markComposerTypingActivity();
    expect(isComposerTypingRecently()).toBe(true);
    emitTextDelta('a');
    vi.advanceTimersByTime(32);
    expect(notifyCount).toBe(0);

    vi.advanceTimersByTime(218);
    expect(notifyCount).toBe(1);

    emitTextDelta('b');
    vi.advanceTimersByTime(32);
    expect(notifyCount).toBe(1);
    vi.advanceTimersByTime(218);
    expect(notifyCount).toBe(2);

    vi.advanceTimersByTime(1_000);
    expect(isComposerTypingRecently()).toBe(false);
    emitTextDelta('c');
    vi.advanceTimersByTime(32);
    expect(notifyCount).toBe(3);

    unsubscribe();
  });

  it('stretches the deferred high-frequency (non-text) notification cadence while the composer is being typed in', () => {
    let notifyCount = 0;
    const unsubscribe = makerChatStore.subscribe(SESSION_ID, () => {
      notifyCount += 1;
    });

    markComposerTypingActivity();
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'tool_use',
        source: 'claude-code',
        data: { toolUseId: 'tool-typing-1', toolName: 'Read', input: { file_path: 'a.ts' } },
      },
      persistId: 'tool-typing-1',
    });

    vi.advanceTimersByTime(32);
    expect(notifyCount).toBe(0);
    vi.advanceTimersByTime(218);
    expect(notifyCount).toBe(1);

    unsubscribe();
  });

  it('notifies permission interaction requests synchronously even inside the typing window', () => {
    let notifyCount = 0;
    const unsubscribe = makerChatStore.subscribe(SESSION_ID, () => {
      notifyCount += 1;
    });

    markComposerTypingActivity();
    emitTextDelta('need approval');
    emitInteractionRequest({
      kind: 'permission',
      requestId: 'perm-typing-1',
      toolName: 'Read',
      input: { file_path: 'a.ts' },
    });

    expect(notifyCount).toBeGreaterThanOrEqual(1);
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPermission?.requestId).toBe('perm-typing-1');

    unsubscribe();
  });

  it('keeps turn start and done status frames immediate inside the typing window', () => {
    let notifyCount = 0;
    const unsubscribe = makerChatStore.subscribe(SESSION_ID, () => {
      notifyCount += 1;
    });

    markComposerTypingActivity();
    emitStatus({ status: 'Generating...', isRunning: true });
    expect(notifyCount).toBe(1);
    emitStatus({ status: 'Done', isRunning: false });
    expect(notifyCount).toBe(2);

    unsubscribe();
  });

  it('defers pure running status refresh frames through the deferred queue', () => {
    let notifyCount = 0;
    const unsubscribe = makerChatStore.subscribe(SESSION_ID, () => {
      notifyCount += 1;
    });

    emitStatus({ status: 'Generating...', isRunning: true });
    expect(notifyCount).toBe(1);

    emitStatus({ status: 'Generating...', isRunning: true, tokenUsage: 5 });
    expect(notifyCount).toBe(1);
    vi.advanceTimersByTime(32);
    expect(notifyCount).toBe(2);

    unsubscribe();
  });

  it('carries queued text into the deferred queue when a running status refresh frame arrives while typing', () => {
    let notifyCount = 0;
    const unsubscribe = makerChatStore.subscribe(SESSION_ID, () => {
      notifyCount += 1;
    });

    emitStatus({ status: 'Generating...', isRunning: true });
    expect(notifyCount).toBe(1);

    markComposerTypingActivity();
    emitTextDelta('queued ');
    emitStatus({ status: 'Generating...', isRunning: true, tokenUsage: 3 });
    expect(notifyCount).toBe(1);

    vi.advanceTimersByTime(250);
    expect(notifyCount).toBe(2);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.map((m) => m.role)).toContain('assistant');

    unsubscribe();
  });

  it('defers running status refresh frames that carry a turnOrigin (scheduled-task turns)', () => {
    let notifyCount = 0;
    const unsubscribe = makerChatStore.subscribe(SESSION_ID, () => {
      notifyCount += 1;
    });

    const turnOrigin = { kind: 'scheduled', surface: 'im' };
    onEvent?.({
      sessionId: SESSION_ID,
      turnOrigin,
      event: { type: 'status', source: 'claude-code', data: { status: 'Generating...', isRunning: true } },
    });
    expect(notifyCount).toBe(1);

    onEvent?.({
      sessionId: SESSION_ID,
      turnOrigin,
      event: { type: 'status', source: 'claude-code', data: { status: 'Generating...', isRunning: true, tokenUsage: 7 } },
    });
    expect(notifyCount).toBe(1);
    vi.advanceTimersByTime(32);
    expect(notifyCount).toBe(2);

    unsubscribe();
  });

  it('drops stale ghost pushes before they mutate the current owner slice', () => {
    const staleOwnerStamp = { dataOwnerId: 'owner-b', ownerGeneration: 1 };
    const currentOwnerStamp = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
    const blockedPayload = {
      sessionId: SESSION_ID,
      clientId: 'ghost-client-1',
      ghostId: 'ghost-a',
      ghostName: 'Ghost A',
      reason: 'blocked',
      text: 'original text',
    };

    onGhostMessageBlocked?.(blockedPayload, staleOwnerStamp);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(0);

    onGhostMessageBlocked?.(blockedPayload, currentOwnerStamp);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({
        clientId: 'ghost-client-1',
        content: 'original text',
        blockedByGhost: expect.objectContaining({ ghostId: 'ghost-a' }),
      }),
    ]);

    onGhostMessageRewritten?.(
      { sessionId: SESSION_ID, clientId: 'ghost-client-1', text: 'stale rewrite' },
      staleOwnerStamp,
    );
    expect(makerChatStore.getSnapshot(SESSION_ID).messages[0]?.content).toBe('original text');

    onGhostMessageRewritten?.(
      { sessionId: SESSION_ID, clientId: 'ghost-client-1', text: 'current rewrite' },
      currentOwnerStamp,
    );
    expect(makerChatStore.getSnapshot(SESSION_ID).messages[0]?.content).toBe('current rewrite');

    onGhostAssistantPending?.(
      { sessionId: SESSION_ID, clientId: 'ghost-client-1', pending: true },
      staleOwnerStamp,
    );
    expect(makerChatStore.getSnapshot(SESSION_ID).messages[0]?.ghostReplyPending).toBeUndefined();

    onGhostAssistantPending?.(
      { sessionId: SESSION_ID, clientId: 'ghost-client-1', pending: true },
      currentOwnerStamp,
    );
    expect(makerChatStore.getSnapshot(SESSION_ID).messages[0]?.ghostReplyPending).toBe(true);
  });

  it('flushes pending text before the next non-delta event', () => {
    emitTextDelta('a');

    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'tool_use',
        source: 'claude-code',
        data: { toolUseId: 'tool-1', toolName: 'Read', input: { file_path: 'a.ts' } },
      },
      persistId: 'tool-message-1',
    });

    const messages = makerChatStore.getSnapshot(SESSION_ID).messages;
    expect(messages.map((m) => m.role)).toEqual(['assistant', 'tool_use']);
    expect(messages[0]?.content).toBe('a');
    expect(messages[0]?.clientId).toBe('assistant-1');
  });

  it('updates a repeated web_search tool_use row in place', () => {
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'tool_use',
        source: 'codex',
        data: {
          toolUseId: 'search-1',
          toolName: 'web_search',
          input: { query: 'early query' },
        },
      },
      persistId: 'search-message-1',
    });
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'tool_use',
        source: 'codex',
        data: {
          toolUseId: 'search-1',
          toolName: 'web_search',
          input: {
            query: 'https://example.com/final',
            action: { type: 'openPage', url: 'https://example.com/final' },
          },
        },
      },
      persistId: 'search-message-1',
    });

    const messages = makerChatStore.getSnapshot(SESSION_ID).messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      clientId: 'search-message-1',
      role: 'tool_use',
      toolUseId: 'search-1',
      toolName: 'web_search',
      toolInput: {
        query: 'https://example.com/final',
        action: { type: 'openPage', url: 'https://example.com/final' },
      },
    });
  });

  it('refreshes the plan update timestamp when update_plan completes in place', () => {
    const startedAt = 1_700_000_000_000;
    vi.setSystemTime(startedAt);
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'tool_use',
        source: 'codex',
        data: {
          toolUseId: 'plan-1',
          toolName: 'update_plan',
          input: { plan: [{ step: 'Finish work', status: 'in_progress' }] },
        },
      },
      persistId: 'plan-message-1',
    });

    vi.setSystemTime(startedAt + 5_000);
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'tool_use',
        source: 'codex',
        data: {
          toolUseId: 'plan-1',
          toolName: 'update_plan',
          input: { plan: [{ step: 'Finish work', status: 'completed' }] },
        },
      },
      persistId: 'plan-message-1',
    });

    const messages = makerChatStore.getSnapshot(SESSION_ID).messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      clientId: 'plan-message-1',
      createdAt: new Date(startedAt).toISOString(),
      planUpdatedAtMs: startedAt + 5_000,
      toolInput: { plan: [{ step: 'Finish work', status: 'completed' }] },
    });
  });

  it.each([
    ['done', { stopReason: 'end_turn' }, { terminalPlanSnapshot: true }],
    ['done', { stopReason: 'cancelled' }, { turnCompleted: false }],
    ['error', { isTerminal: true, message: 'interrupted' }, { turnCompleted: false }],
  ] as const)('settles only the ACP plan that owns the %s event', (type, data, stamp) => {
    const input = { plan: [{ step: 'Review', status: 'pending' }] };
    for (const id of ['old', 'current']) {
      onEvent?.({ sessionId: SESSION_ID, persistId: id, event: { type: 'tool_use',
        data: { toolUseId: `plan:${id}`, toolName: 'update_plan', runtimeActivity: 'snapshot', input } } });
    }
    onEvent?.({ sessionId: SESSION_ID, event: { type, data: { ...data, acpPlanTurnId: 'current' } } });
    onEvent?.({ sessionId: SESSION_ID, event: { type: 'done', data: { stopReason: 'end_turn', acpPlanTurnId: 'current' } } });
    onEvent?.({ sessionId: SESSION_ID, persistId: 'current', event: { type: 'tool_use',
      data: { toolUseId: 'plan:current', toolName: 'update_plan', runtimeActivity: 'snapshot', input: { plan: [] } } } });
    const plans = makerChatStore.getSnapshot(SESSION_ID).messages.filter(m => m.toolName === 'update_plan');
    expect(plans[1]?.terminalPlanSnapshot === true).toBe(type === 'done' && 'stopReason' in data && data.stopReason === 'end_turn');
    expect(plans[0]).not.toMatchObject(stamp);
    expect(plans[1]).toMatchObject({ ...stamp, toolInput: input });
  });

  it('accepts the terminal persisted plan when the renderer mounted with stale progress', () => {
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'tool_use',
        source: 'codex',
        data: {
          toolUseId: 'plan:turn-1',
          toolName: 'update_plan',
          input: {
            plan: [
              { step: 'Inspect', status: 'completed' },
              { step: 'Start dev', status: 'in_progress' },
            ],
          },
        },
      },
      persistId: 'plan-message-1',
    });

    onDbMessageCreated?.({
      sessionId: SESSION_ID,
      message: serverMessage({
        id: 'plan-row-1',
        clientId: 'plan-message-1',
        sessionId: SESSION_ID,
        role: 'tool_use',
        content: {
          toolUseId: 'plan:turn-1',
          toolName: 'update_plan',
          terminalPlanSnapshot: true,
          input: {
            plan: [
              { step: 'Inspect', status: 'completed' },
              { step: 'Start dev', status: 'completed' },
            ],
          },
        },
        createdAt: '2026-08-05T00:00:00.000Z',
      }),
    });

    expect(makerChatStore.getSnapshot(SESSION_ID).messages[0]).toMatchObject({
      clientId: 'plan-message-1',
      toolInput: {
        plan: [
          { step: 'Inspect', status: 'completed' },
          { step: 'Start dev', status: 'completed' },
        ],
      },
    });
  });

  it('accepts a terminal persisted empty plan instead of restoring stale progress', () => {
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'tool_use',
        source: 'codex',
        data: {
          toolUseId: 'plan:turn-clear',
          toolName: 'update_plan',
          input: { plan: [{ step: 'Wait for user', status: 'in_progress' }] },
        },
      },
      persistId: 'plan-message-clear',
    });

    onDbMessageCreated?.({
      sessionId: SESSION_ID,
      message: serverMessage({
        id: 'plan-row-clear',
        clientId: 'plan-message-clear',
        sessionId: SESSION_ID,
        role: 'tool_use',
        content: {
          toolUseId: 'plan:turn-clear',
          toolName: 'update_plan',
          terminalPlanSnapshot: true,
          input: { plan: [] },
        },
        createdAt: '2026-08-05T00:00:00.000Z',
      }),
    });

    expect(makerChatStore.getSnapshot(SESSION_ID).messages[0]).toMatchObject({
      clientId: 'plan-message-clear',
      toolInput: { plan: [] },
    });
  });

  it('restores a failed turn boundary from its persisted plan row', () => {
    const [mapped] = makerChatStore.__mapServerMessagesForTest([
      serverMessage({
        id: 'plan-row-interrupted',
        clientId: 'plan-message-interrupted',
        sessionId: SESSION_ID,
        role: 'tool_use',
        content: {
          toolUseId: 'plan:turn-interrupted',
          toolName: 'update_plan',
          turnCompleted: false,
          input: { plan: [{ step: 'Wait for user', status: 'in_progress' }] },
        },
        createdAt: '2026-08-05T00:00:00.000Z',
      }),
    ]);

    expect(mapped).toMatchObject({
      clientId: 'plan-message-interrupted',
      role: 'tool_use',
      toolName: 'update_plan',
      turnCompleted: false,
    });
  });

  it('does not let an unmarked completed-plan echo replace newer live work', () => {
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'tool_use',
        source: 'codex',
        data: {
          toolUseId: 'plan:turn-race',
          toolName: 'update_plan',
          input: { plan: [{ step: 'Initial work', status: 'completed' }] },
        },
      },
      persistId: 'plan-message-race',
    });
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'tool_use',
        source: 'codex',
        data: {
          toolUseId: 'plan:turn-race',
          toolName: 'update_plan',
          input: {
            plan: [
              { step: 'Initial work', status: 'completed' },
              { step: 'Follow-up work', status: 'in_progress' },
            ],
          },
        },
      },
      persistId: 'plan-message-race',
    });

    onDbMessageCreated?.({
      sessionId: SESSION_ID,
      message: serverMessage({
        id: 'plan-row-race',
        clientId: 'plan-message-race',
        sessionId: SESSION_ID,
        role: 'tool_use',
        content: {
          toolUseId: 'plan:turn-race',
          toolName: 'update_plan',
          input: { plan: [{ step: 'Initial work', status: 'completed' }] },
        },
        createdAt: '2026-08-05T00:00:00.000Z',
      }),
    });

    expect(makerChatStore.getSnapshot(SESSION_ID).messages[0]).toMatchObject({
      toolInput: {
        plan: [
          { step: 'Initial work', status: 'completed' },
          { step: 'Follow-up work', status: 'in_progress' },
        ],
      },
    });
  });

  it('does not let an unmarked empty-plan echo replace newer live work', () => {
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'tool_use',
        source: 'codex',
        data: {
          toolUseId: 'plan:turn-empty-race',
          toolName: 'update_plan',
          input: { plan: [] },
        },
      },
      persistId: 'plan-message-empty-race',
    });
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'tool_use',
        source: 'codex',
        data: {
          toolUseId: 'plan:turn-empty-race',
          toolName: 'update_plan',
          input: { plan: [{ step: 'New work', status: 'in_progress' }] },
        },
      },
      persistId: 'plan-message-empty-race',
    });

    onDbMessageCreated?.({
      sessionId: SESSION_ID,
      message: serverMessage({
        id: 'plan-row-empty-race',
        clientId: 'plan-message-empty-race',
        sessionId: SESSION_ID,
        role: 'tool_use',
        content: {
          toolUseId: 'plan:turn-empty-race',
          toolName: 'update_plan',
          input: { plan: [] },
        },
        createdAt: '2026-08-05T00:00:00.000Z',
      }),
    });

    expect(makerChatStore.getSnapshot(SESSION_ID).messages[0]).toMatchObject({
      toolInput: { plan: [{ step: 'New work', status: 'in_progress' }] },
    });
  });

  it('still ignores a stale open-plan DB echo after live progress moved forward', () => {
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'tool_use',
        source: 'codex',
        data: {
          toolUseId: 'plan:turn-1',
          toolName: 'update_plan',
          input: {
            plan: [
              { step: 'Inspect', status: 'completed' },
              { step: 'Start dev', status: 'completed' },
            ],
          },
        },
      },
      persistId: 'plan-message-1',
    });

    onDbMessageCreated?.({
      sessionId: SESSION_ID,
      message: serverMessage({
        id: 'plan-row-1',
        clientId: 'plan-message-1',
        sessionId: SESSION_ID,
        role: 'tool_use',
        content: {
          toolUseId: 'plan:turn-1',
          toolName: 'update_plan',
          input: {
            plan: [
              { step: 'Inspect', status: 'completed' },
              { step: 'Start dev', status: 'in_progress' },
            ],
          },
        },
        createdAt: '2026-08-05T00:00:00.000Z',
      }),
    });

    expect(makerChatStore.getSnapshot(SESSION_ID).messages[0]).toMatchObject({
      toolInput: {
        plan: [
          { step: 'Inspect', status: 'completed' },
          { step: 'Start dev', status: 'completed' },
        ],
      },
    });
  });

  it('flushes pending text before a permission interaction request on the separate IPC channel', () => {
    const snapshots: Array<{ roles: string[]; pendingPermission: string | null }> = [];
    const unsubscribe = makerChatStore.subscribe(SESSION_ID, () => {
      const snap = makerChatStore.getSnapshot(SESSION_ID);
      snapshots.push({
        roles: snap.messages.map((m) => m.role),
        pendingPermission: snap.pendingPermission?.requestId ?? null,
      });
    });

    emitTextDelta('need approval');

    emitInteractionRequest({
      kind: 'permission',
      requestId: 'perm-1',
      toolName: 'Read',
      input: { file_path: 'a.ts' },
    });

    const snap = makerChatStore.getSnapshot(SESSION_ID);
    expect(snap.messages).toEqual([
      expect.objectContaining({
        clientId: 'assistant-1',
        role: 'assistant',
        content: 'need approval',
      }),
    ]);
    expect(snap.pendingPermission?.requestId).toBe('perm-1');
    expect(snapshots[0]).toEqual({ roles: ['assistant'], pendingPermission: null });
    expect(snapshots[1]).toEqual({ roles: ['assistant'], pendingPermission: 'perm-1' });

    vi.advanceTimersByTime(32);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(1);

    unsubscribe();
  });

  it('flushes pending text before an ask_user_question interaction request on the separate IPC channel', () => {
    emitTextDelta('question lead-in');

    emitInteractionRequest(
      {
        kind: 'ask_user_question',
        requestId: 'ask-1',
        questions: [{ question: 'Continue?', options: [{ label: 'Yes' }] }],
      },
      'ask-message-1',
    );

    const messages = makerChatStore.getSnapshot(SESSION_ID).messages;
    expect(messages.map((m) => m.role)).toEqual(['assistant', 'ask_user']);
    expect(messages[0]).toEqual(
      expect.objectContaining({
        clientId: 'assistant-1',
        content: 'question lead-in',
      }),
    );
    expect(messages[1]).toEqual(
      expect.objectContaining({
        clientId: 'ask-message-1',
        askUserRequestId: 'ask-1',
        content: 'Continue?',
      }),
    );

    vi.advanceTimersByTime(32);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.map((m) => m.role)).toEqual([
      'assistant',
      'ask_user',
    ]);
  });

  it('flushes pending text before a plan_review interaction request on the separate IPC channel', () => {
    emitTextDelta('plan lead-in');

    emitInteractionRequest(
      {
        kind: 'plan_review',
        requestId: 'plan-1',
        plan: '1. Do the thing',
        planFilePath: 'C:\\workspace\\plan.md',
      },
      'plan-message-1',
    );

    const messages = makerChatStore.getSnapshot(SESSION_ID).messages;
    expect(messages.map((m) => m.role)).toEqual(['assistant', 'plan_review']);
    expect(messages[0]).toEqual(
      expect.objectContaining({
        clientId: 'assistant-1',
        content: 'plan lead-in',
      }),
    );
    expect(messages[1]).toEqual(
      expect.objectContaining({
        clientId: 'plan-message-1',
        planReviewRequestId: 'plan-1',
        planReviewPlan: '1. Do the thing',
      }),
    );

    vi.advanceTimersByTime(32);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.map((m) => m.role)).toEqual([
      'assistant',
      'plan_review',
    ]);
  });

  it('accepts plugin_setup snapshots and ignores a lower revision for the same request', () => {
    emitInteractionRequest(pluginSetupRequest(2));
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPluginSetup).toEqual(
      expect.objectContaining({
        requestId: 'plugin-setup-1',
        revision: 2,
      }),
    );
    expect(makerChatStore.getRunningSnapshot().get(SESSION_ID)?.hasPendingPluginSetup).toBe(true);

    emitInteractionRequest(pluginSetupRequest(1));
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPluginSetup?.revision).toBe(2);
  });

  it('keeps terminal setup feedback mounted without reporting a pending interaction', () => {
    emitInteractionRequest(pluginSetupRequest(1));
    emitInteractionRequest({
      ...pluginSetupRequest(2),
      terminal: true,
      steps: pluginSetupRequest(2).steps.map((step) => ({
        ...step,
        phase: 'satisfied',
      })),
    });

    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPluginSetup).toMatchObject({
      requestId: 'plugin-setup-1',
      revision: 2,
      terminal: true,
    });
    expect(
      makerChatStore.getRunningSnapshot().get(SESSION_ID)?.hasPendingPluginSetup ?? false,
    ).toBe(false);

    onEvent?.({
      sessionId: SESSION_ID,
      event: { type: 'done', source: 'claude-code', data: {} },
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPluginSetup).not.toBeNull();
    expect(
      makerChatStore.getRunningSnapshot().get(SESSION_ID)?.hasPendingPluginSetup ?? false,
    ).toBe(false);
  });

  it('resumes todo motion during plugin setup feedback, but not while another setup still needs input', () => {
    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID, status: 'Working', isRunning: true,
      tokenUsage: 0, costUsd: 0, contextTokens: 0, contextWindow: 0,
    });
    const snapshot = () => makerChatStore.getLightSnapshot(SESSION_ID);
    emitInteractionRequest(pluginSetupRequest(1));
    expect(isPlanTurnWorking(snapshot())).toBe(false);

    const terminalSetup = {
      ...pluginSetupRequest(2),
      terminal: true,
      steps: pluginSetupRequest(1).steps.map((step) => ({ ...step, phase: 'satisfied' })),
    };
    emitInteractionRequest(terminalSetup);
    expect(snapshot().pendingPluginSetup?.terminal).toBe(true);
    expect(isPlanTurnWorking(snapshot())).toBe(true);

    emitInteractionRequest({ ...pluginSetupRequest(1), requestId: 'next-setup' });
    expect(isPlanTurnWorking(snapshot())).toBe(false);
    emitInteractionRequest({ ...terminalSetup, requestId: 'next-setup' });
    expect(isPlanTurnWorking(snapshot())).toBe(true);
  });

  it('resumes todo motion while input handoff still shows terminal feedback', () => {
    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID, status: 'Working', isRunning: true,
      tokenUsage: 0, costUsd: 0, contextTokens: 0, contextWindow: 0,
    });
    const snapshot = () => makerChatStore.getLightSnapshot(SESSION_ID);
    const handoff = {
      kind: 'input_handoff', requestId: 'handoff', revision: 1, stepNumber: 1,
      phase: 'ready', purpose: 'Enter the report reference', source: { app: 'Browser' }, controls: [],
    };
    emitInteractionRequest(handoff);
    expect(isPlanTurnWorking(snapshot())).toBe(false);

    emitInteractionRequest({ ...handoff, revision: 2, phase: 'succeeded', terminal: true });
    expect(snapshot().pendingInputHandoff?.terminal).toBe(true);
    expect(isPlanTurnWorking(snapshot())).toBe(true);
  });

  it('keeps plugin_setup mounted across done and clears only on matching dismissal', () => {
    emitInteractionRequest(pluginSetupRequest(1));

    onEvent?.({
      sessionId: SESSION_ID,
      event: { type: 'done', source: 'claude-code', data: {} },
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPluginSetup?.requestId).toBe(
      'plugin-setup-1',
    );

    onInteractionDismissed?.({
      sessionId: SESSION_ID,
      requestId: 'another-request',
      reason: 'resolved',
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPluginSetup).not.toBeNull();

    onInteractionDismissed?.({
      sessionId: SESSION_ID,
      requestId: 'plugin-setup-1',
      reason: 'resolved',
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPluginSetup).toBeNull();
    expect(makerChatStore.getSnapshot(SESSION_ID).pluginSetupViewerState).toBe('expanded');
  });

  it('queues concurrent plugin_setup requests and promotes them in first-seen order', () => {
    emitInteractionRequest(pluginSetupRequest(1));
    emitInteractionRequest({
      ...pluginSetupRequest(1),
      requestId: 'plugin-setup-2',
      ghost: {
        id: 'second-plugin',
        name: 'Second Plugin',
      },
    });

    let snapshot = makerChatStore.getSnapshot(SESSION_ID);
    expect(snapshot.pendingPluginSetup?.requestId).toBe('plugin-setup-1');
    expect(snapshot.pendingPluginSetupQueue.map((setup) => setup.requestId)).toEqual([
      'plugin-setup-2',
    ]);

    emitInteractionRequest({
      ...pluginSetupRequest(3),
      requestId: 'plugin-setup-2',
      ghost: {
        id: 'second-plugin',
        name: 'Second Plugin',
      },
    });
    snapshot = makerChatStore.getSnapshot(SESSION_ID);
    expect(snapshot.pendingPluginSetup?.requestId).toBe('plugin-setup-1');
    expect(snapshot.pendingPluginSetupQueue[0]).toEqual(
      expect.objectContaining({
        requestId: 'plugin-setup-2',
        revision: 3,
      }),
    );

    onInteractionDismissed?.({
      sessionId: SESSION_ID,
      requestId: 'plugin-setup-1',
      reason: 'ready',
    });
    snapshot = makerChatStore.getSnapshot(SESSION_ID);
    expect(snapshot.pendingPluginSetup).toEqual(
      expect.objectContaining({
        requestId: 'plugin-setup-2',
        revision: 3,
      }),
    );
    expect(snapshot.pendingPluginSetupQueue).toEqual([]);

    makerChatStore.respondToPluginSetup(
      SESSION_ID,
      'plugin-setup-2',
      'run_action',
      'oauth:google-account',
    );
    expect(window.electronAPI.maker.resolveInteraction).toHaveBeenCalledWith(
      'plugin-setup-2',
      expect.objectContaining({
        kind: 'plugin_setup',
        action: 'run_action',
        expectedRevision: 3,
      }),
    );
  });

  it('clears stale plugin_setup cards and in-flight state from an authoritative empty snapshot', async () => {
    emitInteractionRequest(pluginSetupRequest(1));
    emitInteractionRequest({
      ...pluginSetupRequest(1),
      requestId: 'plugin-setup-2',
      ghost: {
        id: 'second-plugin',
        name: 'Second Plugin',
      },
    });
    makerChatStore.setPluginSetupViewerState(SESSION_ID, 'minimized');
    makerChatStore.respondToPluginSetup(
      SESSION_ID,
      'plugin-setup-1',
      'run_action',
      'oauth:google-account',
    );
    expect(makerChatStore.getSnapshot(SESSION_ID).pluginSetupCommandInFlight).not.toBeNull();

    getPendingInteractions.mockResolvedValueOnce([]);
    await makerChatStore.reconcilePendingInteractions(SESSION_ID);

    const snapshot = makerChatStore.getSnapshot(SESSION_ID);
    expect(snapshot.pendingPluginSetup).toBeNull();
    expect(snapshot.pendingPluginSetupQueue).toEqual([]);
    expect(snapshot.pluginSetupCommandInFlight).toBeNull();
    expect(snapshot.pluginSetupViewerState).toBe('expanded');
  });

  it('promotes the surviving queued plugin_setup from an authoritative snapshot', async () => {
    emitInteractionRequest(pluginSetupRequest(1));
    emitInteractionRequest({
      ...pluginSetupRequest(1),
      requestId: 'plugin-setup-2',
      ghost: {
        id: 'second-plugin',
        name: 'Second Plugin',
      },
    });
    makerChatStore.setPluginSetupViewerState(SESSION_ID, 'minimized');

    getPendingInteractions.mockResolvedValueOnce([
      {
        request: {
          ...pluginSetupRequest(3),
          requestId: 'plugin-setup-2',
          ghost: {
            id: 'second-plugin',
            name: 'Second Plugin',
          },
        },
      },
    ]);
    await makerChatStore.reconcilePendingInteractions(SESSION_ID);

    const snapshot = makerChatStore.getSnapshot(SESSION_ID);
    expect(snapshot.pendingPluginSetup).toEqual(
      expect.objectContaining({
        requestId: 'plugin-setup-2',
        revision: 3,
      }),
    );
    expect(snapshot.pendingPluginSetupQueue).toEqual([]);
    expect(snapshot.pluginSetupViewerState).toBe('expanded');
  });

  it('preserves plugin_setup state when the authoritative snapshot fetch fails', async () => {
    emitInteractionRequest(pluginSetupRequest(1));
    emitInteractionRequest({
      ...pluginSetupRequest(1),
      requestId: 'plugin-setup-2',
      ghost: {
        id: 'second-plugin',
        name: 'Second Plugin',
      },
    });
    makerChatStore.setPluginSetupViewerState(SESSION_ID, 'minimized');
    makerChatStore.respondToPluginSetup(
      SESSION_ID,
      'plugin-setup-1',
      'run_action',
      'oauth:google-account',
    );
    const before = makerChatStore.getSnapshot(SESSION_ID);

    getPendingInteractions.mockRejectedValueOnce(new Error('device link disconnected'));
    await expect(makerChatStore.reconcilePendingInteractions(SESSION_ID)).rejects.toThrow(
      'device link disconnected',
    );

    const after = makerChatStore.getSnapshot(SESSION_ID);
    expect(after.pendingPluginSetup).toBe(before.pendingPluginSetup);
    expect(after.pendingPluginSetupQueue).toBe(before.pendingPluginSetupQueue);
    expect(after.pluginSetupCommandInFlight).toBe(before.pluginSetupCommandInFlight);
    expect(after.pluginSetupViewerState).toBe('minimized');
  });

  it('pins interaction snapshots to the last known remote device while the origin map is rebuilding', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    expect(getStickySessionDeviceId(SESSION_ID)).toBe('device-1');
    remoteProjectsStore.__resetPinnedOriginsForTest();
    getPendingInteractions.mockClear();
    deviceLinkInvoke.mockImplementation(async (deviceId, channel, args) => {
      expect(deviceId).toBe('device-1');
      expect(channel).toBe('maker:get-pending-interactions');
      expect(args).toEqual([SESSION_ID]);
      return [
        {
          request: {
            kind: 'plan_review',
            requestId: 'remote-plan-review',
            plan: '# Remote plan',
          },
          persistId: 'persist-remote-plan-review',
        },
      ];
    });

    await expect(makerChatStore.reconcilePendingInteractions(SESSION_ID)).resolves.toBe(1);

    expect(getPendingInteractions).not.toHaveBeenCalled();
    expect(deviceLinkInvoke).toHaveBeenCalledTimes(1);
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPlanReview?.requestId).toBe(
      'remote-plan-review',
    );
  });

  it('does not replay an interaction snapshot that became stale after dismissal', async () => {
    let resolveSnapshot!: (items: Awaited<ReturnType<typeof getPendingInteractions>>) => void;
    getPendingInteractions.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSnapshot = resolve;
      }),
    );

    const reconcile = makerChatStore.reconcilePendingInteractions(SESSION_ID);
    onInteractionDismissed?.({
      sessionId: SESSION_ID,
      requestId: 'permission-late',
      reason: 'session_closed',
    });
    resolveSnapshot([
      {
        request: {
          kind: 'permission',
          requestId: 'permission-late',
          toolName: 'Read',
          input: { file_path: 'late.ts' },
        },
      },
    ]);

    await expect(reconcile).resolves.toBe(0);
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPermission).toBeNull();
  });

  it('does not replay an interaction snapshot across a data-owner boundary', async () => {
    let resolveSnapshot!: (items: Awaited<ReturnType<typeof getPendingInteractions>>) => void;
    getPendingInteractions.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSnapshot = resolve;
      }),
    );

    const reconcile = makerChatStore.reconcilePendingInteractions(SESSION_ID);
    setDataOwnerGeneration('owner-b');
    resolveSnapshot([
      {
        request: {
          kind: 'permission',
          requestId: 'permission-old-owner',
          toolName: 'Read',
          input: { file_path: 'old-owner.ts' },
        },
      },
    ]);

    await expect(reconcile).resolves.toBe(0);
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPermission).toBeNull();
  });

  it('lets the newest concurrent interaction reconcile win', async () => {
    let resolveFirst!: (items: Awaited<ReturnType<typeof getPendingInteractions>>) => void;
    getPendingInteractions
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
      )
      .mockResolvedValueOnce([
        {
          request: {
            ...pluginSetupRequest(2),
          },
        },
      ]);

    const first = makerChatStore.reconcilePendingInteractions(SESSION_ID);
    const second = makerChatStore.reconcilePendingInteractions(SESSION_ID);
    await flushPromises();
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPluginSetup?.revision).toBe(2);

    resolveFirst([
      {
        request: {
          ...pluginSetupRequest(1),
        },
      },
    ]);
    await expect(Promise.all([first, second])).resolves.toEqual([0, 1]);
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPluginSetup?.revision).toBe(2);
  });

  it('sends the independent plugin_setup decision and waits for a newer snapshot', async () => {
    emitInteractionRequest(pluginSetupRequest(1));

    makerChatStore.respondToPluginSetup(
      SESSION_ID,
      'plugin-setup-1',
      'run_action',
      'oauth:google-account',
    );

    expect(window.electronAPI.maker.resolveInteraction).toHaveBeenCalledWith('plugin-setup-1', {
      kind: 'plugin_setup',
      action: 'run_action',
      actionId: 'oauth:google-account',
      expectedRevision: 1,
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPluginSetup).not.toBeNull();
    expect(makerChatStore.getSnapshot(SESSION_ID).pluginSetupCommandInFlight).toEqual(
      expect.objectContaining({ action: 'run_action' }),
    );

    emitInteractionRequest(pluginSetupRequest(2));
    expect(makerChatStore.getSnapshot(SESSION_ID).pluginSetupCommandInFlight).toBeNull();
    await flushPromises();
  });

  it('tells the user when a local card click fails and lets them click again', async () => {
    emitInteractionRequest(pluginSetupRequest(1));
    vi.mocked(window.electronAPI.maker.resolveInteraction).mockRejectedValueOnce(new Error('AUTH_CHANGED'));
    makerChatStore.respondToPluginSetup(SESSION_ID, 'plugin-setup-1', 'run_action', 'oauth:google-account');
    await flushPromises();
    expect(getToastSnapshot()).toContainEqual(expect.objectContaining({
      variant: 'warning',
      message: i18n.t('newChat.pluginSetup.error.ACTION_FAILED'),
    }));
    expect(makerChatStore.getSnapshot(SESSION_ID).pluginSetupCommandInFlight).toBeNull();
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPluginSetup).not.toBeNull();
  });

  it.each([
    ['UNSUPPORTED_CAPABILITY', 'REMOTE_UNSUPPORTED'],
    ['PRECONDITION_FAILED', 'REMOTE_FAILED'],
  ])('keeps %s visible on the current remote card without retaining private error details', async (code, expected) => {
    deviceLinkInvoke.mockResolvedValue(null);
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    emitInteractionRequest({ ...pluginSetupRequest(1), remoteOauth: true });
    const api = vi.mocked(window.electronAPI.maker.assistPluginOauth);
    api.mockRejectedValueOnce(new Error(`Error invoking remote method: Error: [${code}] private-provider-payload`));
    makerChatStore.respondToPluginSetup(SESSION_ID, 'plugin-setup-1', 'run_action', 'oauth:google-account');
    await flushPromises();
    let state = makerChatStore.getSnapshot(SESSION_ID);
    expect(api).toHaveBeenCalledOnce();
    expect(state.pluginSetupCommandInFlight).toBeNull();
    expect(state.pluginSetupCommandError).toEqual({ requestId: 'plugin-setup-1', revision: 1, code: expected });
    expect(state.pendingPluginSetup?.steps[0].phase).toBe('pending');
    expect(JSON.stringify(state)).not.toContain('private-provider-payload');
    let finish!: (result: { accepted: boolean }) => void;
    api.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    makerChatStore.respondToPluginSetup(SESSION_ID, 'plugin-setup-1', 'run_action', 'oauth:google-account');
    makerChatStore.respondToPluginSetup(SESSION_ID, 'plugin-setup-1', 'run_action', 'oauth:google-account');
    state = makerChatStore.getSnapshot(SESSION_ID);
    expect(api).toHaveBeenCalledTimes(2);
    expect(state.pluginSetupCommandError).toBeNull();
    expect(state.pluginSetupCommandInFlight?.action).toBe('run_action');
    finish({ accepted: true });
    await flushPromises();
  });

  it.each(['cancel', 'revision', 'owner'])('discards a remote authorization failure after %s changes', async (change) => {
    deviceLinkInvoke.mockResolvedValue(null);
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    emitInteractionRequest({ ...pluginSetupRequest(1), remoteOauth: true });
    let reject!: (error: Error) => void;
    vi.mocked(window.electronAPI.maker.assistPluginOauth).mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    makerChatStore.respondToPluginSetup(SESSION_ID, 'plugin-setup-1', 'run_action', 'oauth:google-account');
    if (change === 'cancel') makerChatStore.respondToPluginSetup(SESSION_ID, 'plugin-setup-1', 'cancel');
    if (change === 'revision') emitInteractionRequest({ ...pluginSetupRequest(2), remoteOauth: true });
    if (change === 'owner') setDataOwnerGeneration('owner-b');
    const before = makerChatStore.getSnapshot(SESSION_ID).pluginSetupCommandInFlight;
    reject(new Error('[UNSUPPORTED_CAPABILITY] private-provider-payload'));
    await flushPromises();
    const state = makerChatStore.getSnapshot(SESSION_ID);
    expect(state.pluginSetupCommandError).toBeNull();
    expect(state.pluginSetupCommandInFlight).toBe(before);
  });

  it('reports remote secret submission failure without retaining the input or provider payload', async () => {
    deviceLinkInvoke.mockResolvedValue(null);
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    emitInteractionRequest({ ...inlinePluginSetupRequest(1), remoteSecret: true });
    const api = vi.mocked(window.electronAPI.maker.submitRemotePluginSecret);
    api.mockRejectedValueOnce(new Error('[UNSUPPORTED_CAPABILITY] synthetic-private-token'));
    makerChatStore.respondToPluginSetup(SESSION_ID, 'plugin-setup-1', 'submit_form', 'inline:api-key', { value: 'synthetic-private-token' });
    await flushPromises();
    const state = makerChatStore.getSnapshot(SESSION_ID);
    expect(api).toHaveBeenCalledOnce();
    expect(state.pluginSetupCommandError?.code).toBe('REMOTE_UNSUPPORTED');
    expect(state.pluginSetupCommandInFlight).toBeNull();
    expect(JSON.stringify(state)).not.toContain('synthetic-private-token');
  });

  it('submits an inline Secret only through the local narrow API without retaining it', async () => {
    emitInteractionRequest(inlinePluginSetupRequest(1));

    makerChatStore.respondToPluginSetup(
      SESSION_ID,
      'plugin-setup-1',
      'submit_form',
      'inline:api-key',
      { value: '  secret-value  ' },
    );

    expect(window.electronAPI.maker.submitPluginSetupInline).toHaveBeenCalledWith({
      requestId: 'plugin-setup-1',
      actionId: 'inline:api-key',
      expectedRevision: 1,
      value: 'secret-value',
    });
    expect(window.electronAPI.maker.resolveInteraction).not.toHaveBeenCalled();
    const snapshot = makerChatStore.getSnapshot(SESSION_ID);
    expect(snapshot.pluginSetupCommandInFlight).toEqual({
      requestId: 'plugin-setup-1',
      action: 'submit_form',
      actionId: 'inline:api-key',
    });
    expect(JSON.stringify(snapshot)).not.toContain('secret-value');
    await flushPromises();
  });

  it('rejects oversized or malformed plugin_setup snapshots at the Renderer boundary', () => {
    emitInteractionRequest({
      ...pluginSetupRequest(1),
      intro: 'x'.repeat(501),
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPluginSetup).toBeNull();

    emitInteractionRequest({
      ...pluginSetupRequest(1),
      steps: [],
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPluginSetup).toBeNull();

    const unsafeLink = inlinePluginSetupRequest(1);
    unsafeLink.steps[0].action.form.fields[0].externalLink.url = 'http://unsafe.example.com';
    emitInteractionRequest(unsafeLink);
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPluginSetup).toBeNull();
  });

  it('accepts manifest-max and host-reserve step counts, rejects past the transport cap', () => {
    const step = pluginSetupRequest(1).steps[0];
    const buildSteps = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        ...step,
        id: `setup-${index}`,
        action: { ...step.action, id: `oauth:${index}` },
      }));

    emitInteractionRequest({
      ...pluginSetupRequest(1),
      steps: buildSteps(GHOST_SETUP_MAX_STEPS),
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPluginSetup?.steps).toHaveLength(
      GHOST_SETUP_MAX_STEPS,
    );

    makerChatStore.purgeSession(SESSION_ID);
    emitInteractionRequest({
      ...pluginSetupRequest(1),
      requestId: 'plugin-setup-transport-cap',
      steps: buildSteps(GHOST_SETUP_MAX_INTERACTION_STEPS),
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPluginSetup?.steps).toHaveLength(
      GHOST_SETUP_MAX_INTERACTION_STEPS,
    );

    makerChatStore.purgeSession(SESSION_ID);
    emitInteractionRequest({
      ...pluginSetupRequest(1),
      requestId: 'plugin-setup-oversized',
      steps: buildSteps(GHOST_SETUP_MAX_INTERACTION_STEPS + 1),
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPluginSetup).toBeNull();
  });

  it('does not flush pending text for unknown or malformed interaction requests', () => {
    emitTextDelta('still pending');

    emitInteractionRequest({
      kind: 'future_interaction',
      requestId: 'future-1',
    });

    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(0);

    emitInteractionRequest({
      kind: 'permission',
      toolName: 'Read',
      input: { file_path: 'a.ts' },
    });

    const snapBeforeTimer = makerChatStore.getSnapshot(SESSION_ID);
    expect(snapBeforeTimer.messages).toHaveLength(0);
    expect(snapBeforeTimer.pendingPermission).toBeNull();

    vi.advanceTimersByTime(32);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({
        clientId: 'assistant-1',
        role: 'assistant',
        content: 'still pending',
      }),
    ]);
  });

  it('flushes pending text before an isFinal text confirmation without duplicating content', () => {
    emitTextDelta('a');

    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'text',
        source: 'claude-code',
        data: { text: 'a', isFinal: true },
      },
      persistId: 'assistant-1',
    });

    vi.advanceTimersByTime(32);

    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({
        clientId: 'assistant-1',
        role: 'assistant',
        content: 'a',
      }),
    ]);
  });

  it('does not append a second bubble when a DB snapshot arrives before the first batched delta', () => {
    emitTextDelta('draft');
    onDbMessageCreated?.({
      sessionId: SESSION_ID,
      message: {
        clientId: 'assistant-1', role: 'assistant', content: 'complete answer',
        createdAt: '2026-06-15T00:00:05.000Z',
      },
    });
    vi.advanceTimersByTime(32);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({ clientId: 'assistant-1', content: 'complete answer', isStreaming: false }),
    ]);
  });

  it.each(['local', 'remote'] as const)('removes a reconciled Codex import copy through %s ingress', (source) => {
    if (source === 'remote') remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    const send = (channel: string, payload: unknown) => {
      if (source === 'remote') onRemotePush?.({ deviceId: 'device-1', channel, payload });
      else if (channel === 'local-db:messages:created') onDbMessageCreated?.(payload);
      else onDbMessageDeleted?.(payload);
    };
    for (const [clientId, createdAt] of [
      ['codex-import:thread:1', '2026-06-15T00:00:06.000Z'],
      ['live-answer', '2026-06-15T00:00:05.000Z'],
    ]) send('local-db:messages:created', { sessionId: SESSION_ID, message: {
      id: clientId, clientId, role: 'assistant', content: 'Same answer', createdAt,
    } });
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(2);
    send('local-db:messages:deleted', { sessionId: SESSION_ID,
      clientId: 'codex-import:thread:1', clientIds: ['codex-import:thread:1'],
    });
    const enriched = 'Same answer\n<oai-mem-citation><citation_entries>MEMORY.md:1[note]</citation_entries></oai-mem-citation>';
    send('local-db:messages:created', { sessionId: SESSION_ID, message: {
      id: 'live-answer', clientId: 'live-answer', role: 'assistant', content: enriched,
      createdAt: '2026-06-15T00:00:05.000Z', agentMeta: { assistantPhase: 'final_answer', totalCostUsd: 1 },
    } });
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({ clientId: 'live-answer', content: enriched,
        assistantPhase: 'final_answer' }),
    ]);
  });

  it.each(['local', 'remote'] as const)('preserves newer queued text when an older item is retracted through %s ingress', (source) => {
    if (source === 'remote') remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    const send = (channel: string, payload: unknown) => {
      if (source === 'remote') onRemotePush?.({ deviceId: 'device-1', channel, payload });
      else if (channel === 'maker:event') onEvent?.(payload);
      else onDbMessageDeleted?.(payload);
    };
    const text = (persistId: string, value: string) => send('maker:event', {
      sessionId: SESSION_ID, persistId,
      event: { type: 'text', source: 'codex', data: { text: value, isFinal: false } },
    });
    text('old-a', 'Withdrawn');
    vi.advanceTimersByTime(32);
    text('new-b', 'Next');
    vi.advanceTimersByTime(32);
    text('new-b', ' pending');
    send('local-db:messages:deleted', { sessionId: SESSION_ID, clientId: 'old-a', clientIds: ['old-a'] });
    vi.advanceTimersByTime(32);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({ clientId: 'new-b', content: 'Next pending', isStreaming: true }),
    ]);
    text('new-b', ' tail');
    vi.advanceTimersByTime(32);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages[0].content).toBe('Next pending tail');
    send('maker:event', { sessionId: SESSION_ID,
      event: { type: 'text', data: { text: ' anonymous', isFinal: false } } });
    send('local-db:messages:deleted', { sessionId: SESSION_ID, clientId: 'old-a' });
    vi.advanceTimersByTime(32);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages[0].content).toBe('Next pending tail anonymous');
    send('maker:event', { sessionId: SESSION_ID,
      event: { type: 'text', data: { text: ' discarded', isFinal: false } } });
    send('local-db:messages:deleted', { sessionId: SESSION_ID, clientId: 'new-b' });
    vi.advanceTimersByTime(32);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(0);
  });

  it('calibrates an earlier finalized item in place without sealing a newer stream', () => {
    onEvent?.({
      sessionId: SESSION_ID,
      event: { type: 'text', source: 'pi', data: { text: 'draft', isFinal: true, isFullText: true } },
      persistId: 'assistant-1',
    });
    emitTextDelta('new answer', SESSION_ID, 'assistant-2');
    vi.advanceTimersByTime(32);
    const previousMeta = makerChatStore.getSnapshot(SESSION_ID).lastAgentMeta;
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'text', source: 'pi',
        data: { text: 'corrected', isFinal: true, isFullText: true },
        agentMeta: { model: 'earlier-model' },
      },
      persistId: 'assistant-1',
    });
    emitTextDelta(' tail', SESSION_ID, 'assistant-2');
    vi.advanceTimersByTime(32);
    const snapshot = makerChatStore.getSnapshot(SESSION_ID);
    expect(snapshot.streamingClientId).toBe('assistant-2');
    expect(snapshot.lastAgentMeta).toBe(previousMeta);
    expect(snapshot.messages).toEqual([
      expect.objectContaining({ clientId: 'assistant-1', content: 'corrected', isStreaming: false, model: 'earlier-model' }),
      expect.objectContaining({ clientId: 'assistant-2', content: 'new answer tail', isStreaming: true }),
    ]);
  });

  it('ignores late deltas and partial final blocks for an already finalized item', () => {
    onDbMessageCreated?.({
      sessionId: SESSION_ID,
      message: { clientId: 'assistant-1', role: 'assistant', content: 'full answer', createdAt: new Date().toISOString() },
    });
    emitTextDelta('stale', SESSION_ID, 'assistant-1');
    onEvent?.({
      sessionId: SESSION_ID,
      event: { type: 'text', source: 'claude-code', data: { text: 'answer', isFinal: true } },
      persistId: 'assistant-1',
    });
    vi.advanceTimersByTime(32);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({ clientId: 'assistant-1', content: 'full answer', isStreaming: false }),
    ]);
  });

  it('replaces an in-flight prefix but preserves a durable item against a non-final snapshot', () => {
    emitTextDelta('prefix', SESSION_ID, 'assistant-1');
    vi.advanceTimersByTime(32);
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'text', source: 'codex',
        data: { text: 'complete snapshot', isFinal: false, isFullText: true },
      },
      persistId: 'assistant-1',
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({ clientId: 'assistant-1', content: 'complete snapshot', isStreaming: true }),
    ]);

    onDbMessageCreated?.({
      sessionId: SESSION_ID,
      message: { clientId: 'assistant-2', role: 'assistant', content: 'durable text', createdAt: new Date().toISOString() },
    });
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'text', source: 'codex',
        data: { text: 'late streaming snapshot', isFinal: false, isFullText: true },
      },
      persistId: 'assistant-2',
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ clientId: 'assistant-2', content: 'durable text', isStreaming: false }),
    ]));
  });

  it('merges current stream metadata from a remote full-text snapshot and preserves it when absent', () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    const pushText = (channel: string, text: string, agentMeta?: Record<string, unknown>) => {
      onRemotePush?.({
        deviceId: 'device-1', channel,
        payload: {
          sessionId: SESSION_ID, persistId: 'assistant-1',
          event: {
            type: 'text', source: 'codex', agentMeta,
            data: { text, isFinal: false, isFullText: channel === 'maker:session-sync' },
          },
        },
      });
    };
    pushText('maker:event', 'prefix');
    vi.advanceTimersByTime(32);
    pushText('maker:event', ' queued');
    pushText('maker:session-sync', 'complete snapshot', { model: 'old-model', botPrivateReply: true });
    const agentMeta = {
      model: 'updated-model', parentUuid: 'parent-tool', turnCompleted: true, botPrivateReply: false,
    };
    pushText('maker:session-sync', 'complete snapshot', agentMeta);
    expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({
      streamingClientId: 'assistant-1', streamingText: 'complete snapshot', lastAgentMeta: agentMeta,
      messages: [expect.objectContaining({
        clientId: 'assistant-1', content: 'complete snapshot', isStreaming: true,
        model: 'updated-model', parentToolUseId: 'parent-tool', turnCompleted: true, botPrivateReply: false,
      })],
    });

    pushText('maker:session-sync', 'complete snapshot without metadata');
    pushText('maker:event', ' tail');
    vi.advanceTimersByTime(32);
    expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({
      streamingText: 'complete snapshot without metadata tail', lastAgentMeta: agentMeta,
      messages: [expect.objectContaining({
        content: 'complete snapshot without metadata tail', model: 'updated-model',
        parentToolUseId: 'parent-tool', turnCompleted: true, botPrivateReply: false,
      })],
    });
  });

  it('preserves durable text and newer stream metadata when an older snapshot arrives', () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    const pushText = (persistId: string, text: string, agentMeta: Record<string, unknown>, isFinal: boolean) => {
      onRemotePush?.({
        deviceId: 'device-1', channel: isFinal ? 'maker:event' : 'maker:session-sync',
        payload: {
          sessionId: SESSION_ID, persistId,
          event: {
            type: 'text', source: 'codex', agentMeta,
            data: { text, isFinal, isFullText: true },
          },
        },
      });
    };
    pushText('assistant-1', 'old answer', { model: 'old-model' }, true);
    const currentMeta = { model: 'current-model', parentUuid: 'current-parent', botPrivateReply: false };
    pushText('assistant-2', 'new answer', currentMeta, false);
    pushText('assistant-2', 'new answer complete', currentMeta, false);
    pushText('assistant-1', 'repaired old answer', {
      model: 'repaired-model', parentUuid: 'old-parent', turnCompleted: true, botPrivateReply: true,
    }, false);

    expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({
      streamingClientId: 'assistant-2', streamingText: 'new answer complete', lastAgentMeta: currentMeta,
      messages: [
        expect.objectContaining({
          clientId: 'assistant-1', content: 'old answer', isStreaming: false,
          model: 'old-model',
        }),
        expect.objectContaining({
          clientId: 'assistant-2', content: 'new answer complete', isStreaming: true,
          model: 'current-model', parentToolUseId: 'current-parent', botPrivateReply: false,
        }),
      ],
    });
  });

  it('does not reset or duplicate thinking on a repeated start, including after its DB echo', () => {
    const start = {
      sessionId: SESSION_ID,
      event: { type: 'thinking', source: 'pi', data: { stage: 'start', blockId: 'thinking-replayed', startedAt: Date.now() } },
    };
    onEvent?.(start);
    onEvent?.({
      sessionId: SESSION_ID,
      event: { type: 'thinking', source: 'pi', data: { stage: 'delta', blockId: 'thinking-replayed', text: 'reasoning' } },
    });
    onEvent?.(start);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({ clientId: 'thinking-replayed', content: 'reasoning', isStreaming: true }),
    ]);
    onDbMessageCreated?.({
      sessionId: SESSION_ID,
      message: {
        clientId: 'thinking-replayed', role: 'thinking',
        content: { kind: 'thinking', text: 'finished reasoning', durationMs: 5000, isRedacted: false },
        createdAt: new Date().toISOString(),
      },
    });
    onEvent?.(start);
    onEvent?.({
      sessionId: SESSION_ID,
      event: { type: 'thinking', source: 'pi', data: { stage: 'delta', blockId: 'thinking-replayed', text: 'late delta' } },
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({ clientId: 'thinking-replayed', content: 'finished reasoning', isStreaming: false }),
    ]);
  });

  it('calibrates an in-flight bubble to a shorter authoritative final text', () => {
    emitTextDelta('Hello worxderful');

    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'text',
        source: 'codex',
        data: { text: 'Hello wonderful', isFinal: true, isFullText: true },
      },
      persistId: 'assistant-1',
    });

    vi.advanceTimersByTime(32);

    const snapshot = makerChatStore.getSnapshot(SESSION_ID);
    expect(snapshot.streamingText).toBe('Hello wonderful');
    expect(snapshot.messages).toEqual([
      expect.objectContaining({
        clientId: 'assistant-1',
        role: 'assistant',
        content: 'Hello wonderful',
      }),
    ]);
  });

  it('keeps commentary when a distinct Codex final_answer item follows it', () => {
    emitTextDelta('Execution preview');

    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'text',
        source: 'codex',
        data: {
          text: 'Please confirm.',
          isFinal: true,
          isFullText: true,
          agentMessageId: 'msg-final',
          phase: 'final_answer',
        },
      },
      persistId: 'assistant-2',
    });

    vi.advanceTimersByTime(32);

    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({
        clientId: 'assistant-1',
        content: 'Execution preview',
        isStreaming: false,
      }),
      expect.objectContaining({
        clientId: 'assistant-2',
        content: 'Please confirm.',
        isStreaming: false,
      }),
    ]);
  });

  it('flushes batched deltas when the assistant persist id changes', () => {
    emitTextDelta('Execution preview', SESSION_ID, 'assistant-1');
    emitTextDelta('Please confirm.', SESSION_ID, 'assistant-2');

    vi.advanceTimersByTime(32);

    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({
        clientId: 'assistant-1',
        content: 'Execution preview',
        isStreaming: false,
      }),
      expect.objectContaining({
        clientId: 'assistant-2',
        content: 'Please confirm.',
        isStreaming: true,
      }),
    ]);
  });

  it('keeps accumulated text when an unmarked isFinal event is only a tail block', () => {
    emitTextDelta('Hello ');

    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'text',
        source: 'claude-code',
        data: { text: 'world', isFinal: true },
      },
      persistId: 'assistant-1',
    });

    vi.advanceTimersByTime(32);

    const snapshot = makerChatStore.getSnapshot(SESSION_ID);
    expect(snapshot.streamingText).toBe('Hello ');
    expect(snapshot.messages).toEqual([
      expect.objectContaining({ content: 'Hello ' }),
    ]);
  });

  it('keeps 1000 ordinary text deltas batched to at most two store commits after the 16ms timer', () => {
    let notifyCount = 0;
    const unsubscribe = makerChatStore.subscribe(SESSION_ID, () => {
      notifyCount += 1;
    });

    for (let i = 0; i < 1000; i++) {
      emitTextDelta('x');
    }

    vi.advanceTimersByTime(15);
    expect(notifyCount).toBe(0);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(0);

    vi.advanceTimersByTime(1);
    expect(notifyCount).toBeLessThanOrEqual(2);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({
        clientId: 'assistant-1',
        role: 'assistant',
        content: 'x'.repeat(1000),
      }),
    ]);

    unsubscribe();
  });

  it('does not wake global subscribeAll listeners on pure streaming text continuation deltas', () => {
    onEvent?.({
      sessionId: SESSION_ID,
      event: { type: 'status', source: 'codex', data: { isRunning: true } },
    });
    emitTextDelta('Hello');
    vi.advanceTimersByTime(16);

    let globalNotifies = 0;
    let sessionNotifies = 0;
    const unsubGlobal = makerChatStore.subscribeAll(() => {
      globalNotifies += 1;
    });
    const unsubSession = makerChatStore.subscribe(SESSION_ID, () => {
      sessionNotifies += 1;
    });

    emitTextDelta(' world');
    vi.advanceTimersByTime(16);
    emitTextDelta('!');
    vi.advanceTimersByTime(16);

    expect(sessionNotifies).toBe(2);
    expect(globalNotifies).toBe(0);
    expect(makerChatStore.getSnapshot(SESSION_ID).streamingText).toBe('Hello world!');

    onEvent?.({
      sessionId: SESSION_ID,
      event: { type: 'done', source: 'codex', data: {} },
    });
    expect(globalNotifies).toBeGreaterThanOrEqual(1);

    unsubGlobal();
    unsubSession();
  });

  it('coalesces 1000 high-frequency thinking updates into one subscriber notification', () => {
    let notifyCount = 0;
    const unsubscribe = makerChatStore.subscribe(SESSION_ID, () => {
      notifyCount += 1;
    });

    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'thinking',
        source: 'codex',
        data: { stage: 'start', blockId: 'thinking-flood', startedAt: Date.now() },
      },
    });
    for (let i = 0; i < 999; i++) {
      onEvent?.({
        sessionId: SESSION_ID,
        event: {
          type: 'thinking',
          source: 'codex',
          data: { stage: 'delta', blockId: 'thinking-flood', text: 'x' },
        },
      });
    }

    expect(notifyCount).toBe(0);

    vi.advanceTimersByTime(32);
    expect(notifyCount).toBe(1);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages[0]).toMatchObject({
      clientId: 'thinking-flood',
      content: 'x'.repeat(999),
    });
    unsubscribe();
  });

  it('keeps coalescing live tool DB echoes after Stop has optimistically gone idle', () => {
    emitStatus({ status: 'Running', isRunning: true });
    makerChatStore.stopSession(SESSION_ID);
    expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus.isRunning).toBe(false);
    const eventCount = 800;
    let notifyCount = 0;
    const unsubscribe = makerChatStore.subscribe(SESSION_ID, () => {
      notifyCount += 1;
    });
    vi.mocked(sessionsBus.emitPatch).mockClear();

    for (let i = 0; i < eventCount; i++) {
      onEvent?.({
        sessionId: SESSION_ID,
        event: {
          type: 'tool_use',
          source: 'codex',
          data: {
            toolUseId: `tool-use-${i}`,
            toolName: 'Read',
            input: { file_path: `file-${i}.ts` },
          },
        },
        persistId: `tool-row-${i}`,
      });
      emitDbMessageCreated({
        clientId: `tool-row-${i}`,
        role: 'tool_use',
        content: {
          toolUseId: `tool-use-${i}`,
          toolName: 'Read',
          input: { file_path: `file-${i}.ts` },
        },
        toolUseId: `tool-use-${i}`,
        createdAt: new Date(Date.UTC(2026, 5, 15) + i).toISOString(),
      });
    }

    expect(notifyCount).toBe(0);
    expect(sessionsBus.emitPatch).not.toHaveBeenCalled();
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(eventCount);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages[eventCount - 1]).toMatchObject({
      clientId: 'tool-row-799',
      role: 'tool_use',
      toolUseId: 'tool-use-799',
      toolName: 'Read',
    });

    vi.advanceTimersByTime(32);
    expect(notifyCount).toBe(1);
    expect(sessionsBus.emitPatch).not.toHaveBeenCalled();
    unsubscribe();
  });

  describe('background session message cap', () => {
    const backgroundSessions: string[] = [];

    afterEach(() => {
      for (const sessionId of backgroundSessions) makerChatStore.purgeSession(sessionId);
      backgroundSessions.length = 0;
      remoteProjectsStore.clear();
      remoteProjectsStore.__resetPinnedOriginsForTest();
    });

    const backgroundSession = (label: string): string => {
      const sessionId = `${SESSION_ID}-${label}-${Math.random().toString(36).slice(2, 8)}`;
      backgroundSessions.push(sessionId);
      return sessionId;
    };

    const broadcastRow = (
      sessionId: string,
      clientId: string,
      content: string,
      index: number,
      createdAt?: string,
    ) =>
      emitDbMessageCreated({
        clientId,
        role: 'assistant',
        content,
        createdAt: createdAt ?? new Date(Date.UTC(2026, 10, 12, 0, 0, index)).toISOString(),
      }, sessionId);

    it('keeps only a short tail for a session this window never opened', () => {
      const sessionId = backgroundSession('background');

      for (let index = 0; index < 30; index += 1) {
        broadcastRow(sessionId, `bg-row-${index}`, `row-${index}`, index);
      }

      const rows = makerChatStore.getSnapshot(sessionId).messages;
      expect(rows.length).toBeLessThanOrEqual(10);
      expect(rows[rows.length - 1]?.content).toBe('row-29');
    });

    it('drops an oversized broadcast row of a session this window never opened', () => {
      const sessionId = backgroundSession('background-big');

      broadcastRow(sessionId, 'bg-huge', 'x'.repeat(300 * 1024), 1);
      broadcastRow(sessionId, 'bg-small', 'small', 2);

      const rows = makerChatStore.getSnapshot(sessionId).messages;
      expect(rows.some((row) => typeof row.content === 'string' && row.content.length > 100 * 1024)).toBe(false);
      expect(rows[rows.length - 1]?.content).toBe('small');
    });

    it('keeps every row of a session the user is looking at', () => {
      const sessionId = backgroundSession('active');
      const dispose = makerChatStore.enterView(sessionId);

      try {
        for (let index = 0; index < 30; index += 1) {
          broadcastRow(sessionId, `bg-row-${index}`, `row-${index}`, index);
        }
        expect(makerChatStore.getSnapshot(sessionId).messages).toHaveLength(30);
      } finally {
        dispose();
      }
    });

    it('keeps the reply that is still streaming for a session this window never opened', () => {
      const sessionId = backgroundSession('background-streaming');
      emitTextDelta('partial-reply', sessionId, 'stream-row');
      vi.advanceTimersByTime(32);

      const after = Date.now() + 60_000;
      for (let index = 0; index < 30; index += 1) {
        broadcastRow(sessionId, `bg-row-${index}`, `row-${index}`, index,
          new Date(after + index).toISOString());
      }

      const rows = makerChatStore.getSnapshot(sessionId).messages;
      expect(rows.some((row) => row.clientId === 'stream-row')).toBe(true);
    });

    it('keeps the rows of a remote session whose device is disconnected', () => {
      const sessionId = backgroundSession('background-remote-offline');
      remoteProjectsStore.pinSessionOrigin('device-1', sessionId);
      remoteProjectsStore.markDeviceDisconnected('device-1');

      for (let index = 0; index < 30; index += 1) {
        broadcastRow(sessionId, `bg-row-${index}`, `row-${index}`, index);
      }

      expect(makerChatStore.getSnapshot(sessionId).messages).toHaveLength(30);
    });

    it('caps the rows of an unopened remote session while its device is online', () => {
      const sessionId = backgroundSession('background-remote-online');
      remoteProjectsStore.setDeviceSessions('device-1', 'Test Mac', [
        { id: sessionId, status: 'active', title: 'Online remote task' } as Session,
      ]);

      broadcastRow(sessionId, 'bg-remote-huge', 'x'.repeat(300 * 1024), 0);
      for (let index = 1; index <= 30; index += 1) {
        broadcastRow(sessionId, `bg-row-${index}`, `row-${index}`, index);
      }

      const rows = makerChatStore.getSnapshot(sessionId).messages;
      expect(rows.length).toBeLessThanOrEqual(10);
      expect(rows.some((row) => typeof row.content === 'string' && row.content.length > 100 * 1024)).toBe(false);
      expect(rows[rows.length - 1]?.content).toBe('row-30');
    });

    it('retires durable Read tool pairs for an unopened online remote session during maintenance', () => {
      const onlineSessionId = backgroundSession('background-remote-retire-online');
      const offlineSessionId = backgroundSession('background-remote-retire-offline');
      const anchorSessionId = backgroundSession('maintenance-anchor');
      remoteProjectsStore.setDeviceSessions('device-1', 'Online Mac', [
        { id: onlineSessionId, status: 'active', title: 'Online remote task' } as Session,
      ]);
      remoteProjectsStore.setDeviceSessions('device-offline', 'Offline Mac', [
        { id: offlineSessionId, status: 'active', title: 'Offline remote task' } as Session,
      ]);
      remoteProjectsStore.markDeviceDisconnected('device-offline');

      const seedStreamingWithReadPair = (sessionId: string) => {
        emitTextDelta('streaming reply', sessionId, 'stream-row');
        vi.advanceTimersByTime(32);
        emitDbMessageCreated({
          id: `${sessionId}-use`,
          clientId: `${sessionId}-use`,
          role: 'tool_use',
          content: { toolUseId: 'tu-read-1', toolName: 'Read', input: { file_path: '/tmp/a.ts' } },
          toolUseId: 'tu-read-1',
          createdAt: '2026-11-12T00:00:01.000Z',
        }, sessionId);
        emitDbMessageCreated({
          id: `${sessionId}-res`,
          clientId: `${sessionId}-res`,
          role: 'tool_result',
          content: 'line 1\nline 2',
          toolUseId: 'tu-read-1',
          createdAt: '2026-11-12T00:00:02.000Z',
        }, sessionId);
      };

      seedStreamingWithReadPair(onlineSessionId);
      seedStreamingWithReadPair(offlineSessionId);
      const leaveAnchor = makerChatStore.enterView(anchorSessionId);
      try {
        vi.advanceTimersByTime(31_000);
      } finally {
        leaveAnchor();
      }

      expect(makerChatStore.getSnapshot(onlineSessionId).messages.some((m) => m.toolUseId === 'tu-read-1')).toBe(false);
      expect(makerChatStore.getSnapshot(offlineSessionId).messages.filter((m) => m.toolUseId === 'tu-read-1')).toHaveLength(2);
    });

    it('does not materialize an unopened remote session slice on remote sessions:patched', () => {
      const sessionId = backgroundSession('background-remote-patched');
      remoteProjectsStore.setDeviceSessions('device-1', 'Test Mac', [
        { id: sessionId, status: 'active', title: 'Remote task', fastMode: false } as Session,
      ]);

      onRemotePush?.({
        deviceId: 'device-1',
        channel: 'local-db:sessions:patched',
        payload: {
          sessionId,
          patch: { fastMode: true, agentKind: 'codex', providerId: 'openai', planModeEnabled: true },
        },
      });

      expect(makerChatStore.__hasSessionForTest(sessionId)).toBe(false);
      expect(remoteProjectsStore.getDeviceSessions('device-1')[0]).toMatchObject({
        id: sessionId,
        fastMode: true,
        agentKind: 'codex',
      });
    });

    it('keeps the rows of a session a visible surface is consuming', () => {
      const sessionId = backgroundSession('background-pinned');
      const unpin = makerChatStore.pinVisibleSurfaceSession(sessionId);

      try {
        for (let index = 0; index < 30; index += 1) {
          broadcastRow(sessionId, `bg-row-${index}`, `row-${index}`, index);
        }
        expect(makerChatStore.getSnapshot(sessionId).messages).toHaveLength(30);
      } finally {
        unpin();
      }

      broadcastRow(sessionId, 'bg-row-30', 'row-30', 31);
      expect(makerChatStore.getSnapshot(sessionId).messages.length).toBeLessThanOrEqual(10);
    });

    it('still caps unopened online remote sessions that receive listMessage pushes', () => {
      const sessionId = backgroundSession('background-remote-list-msg');
      remoteProjectsStore.setDeviceSessions('device-1', 'Online Mac', [
        { id: sessionId, status: 'active', title: 'Remote list task' } as Session,
      ]);

      onRemotePush?.({
        deviceId: 'device-1',
        channel: 'local-db:messages:created',
        payload: {
          sessionId,
          listMessage: true,
          message: serverMessage({
            id: 'list-huge',
            clientId: 'list-huge',
            sessionId,
            role: 'assistant',
            content: 'x'.repeat(300 * 1024),
            createdAt: new Date(Date.UTC(2026, 10, 12, 0, 0, 0)).toISOString(),
          }),
        },
      });
      for (let index = 1; index <= 30; index += 1) {
        onRemotePush?.({
          deviceId: 'device-1',
          channel: 'local-db:messages:created',
          payload: {
            sessionId,
            listMessage: true,
            message: serverMessage({
              id: `list-row-${index}`,
              clientId: `list-row-${index}`,
              sessionId,
              role: 'assistant',
              content: `list-${index}`,
              createdAt: new Date(Date.UTC(2026, 10, 12, 0, 0, index)).toISOString(),
            }),
          },
        });
      }

      const rows = makerChatStore.getSnapshot(sessionId).messages;
      expect(makerChatStore.__activeViewTest.getLastViewedAt(sessionId)).toBeDefined();
      expect(rows.length).toBeLessThanOrEqual(10);
      expect(rows.some((row) => typeof row.content === 'string' && row.content.length > 100 * 1024)).toBe(false);
      expect(rows[rows.length - 1]?.content).toBe('list-30');
    });

    it('caps older completed rows while preserving the active streaming row on an unopened session', () => {
      const sessionId = backgroundSession('background-streaming-cap');
      emitTextDelta('partial-reply', sessionId, 'stream-row');
      vi.advanceTimersByTime(32);

      const after = Date.now() + 60_000;
      broadcastRow(sessionId, 'bg-huge-while-streaming', 'x'.repeat(300 * 1024), 0, new Date(after).toISOString());
      for (let index = 1; index <= 30; index += 1) {
        broadcastRow(sessionId, `bg-row-${index}`, `row-${index}`, index, new Date(after + index).toISOString());
      }

      const rows = makerChatStore.getSnapshot(sessionId).messages;
      expect(rows.some((row) => row.clientId === 'stream-row')).toBe(true);
      expect(rows.length).toBeLessThanOrEqual(11);
      expect(rows.some((row) => typeof row.content === 'string' && row.content.length > 100 * 1024)).toBe(false);
      expect(rows[rows.length - 1]?.content).toBe('row-30');
    });

    it('caps live maker:event tool bursts on an unopened background session', () => {
      const sessionId = backgroundSession('background-live-tools');

      for (let index = 0; index < 25; index += 1) {
        onEvent?.({
          sessionId,
          persistId: `live-tool-${index}`,
          event: {
            type: 'tool_use',
            source: 'codex',
            data: {
              toolUseId: `tu-${index}`,
              toolName: 'Write',
              input: { file_path: `/tmp/f-${index}.ts`, content: index === 0 ? 'y'.repeat(300 * 1024) : `body-${index}` },
            },
          },
        });
      }

      const rows = makerChatStore.getSnapshot(sessionId).messages;
      expect(rows.length).toBeLessThanOrEqual(10);
      expect(rows.some((row) => row.clientId === 'live-tool-0')).toBe(false);
      expect(rows[rows.length - 1]?.clientId).toBe('live-tool-24');
    });
  });

  it('flushes a pending high-frequency batch immediately when terminal done arrives', () => {
    let notifyCount = 0;
    const unsubscribe = makerChatStore.subscribe(SESSION_ID, () => {
      notifyCount += 1;
    });

    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'tool_use',
        source: 'codex',
        data: { toolUseId: 'tool-flood', toolName: 'exec', input: {} },
      },
      persistId: 'tool-flood-row',
    });
    expect(notifyCount).toBe(0);

    onEvent?.({
      sessionId: SESSION_ID,
      event: { type: 'done', source: 'codex', data: {} },
    });
    expect(notifyCount).toBe(1);

    vi.advanceTimersByTime(32);
    expect(notifyCount).toBe(1);
    unsubscribe();
  });

  it('flushes at most 8 streaming sessions per timer tick', () => {
    for (const [index, sessionId] of MULTI_SESSION_IDS.entries()) {
      emitTextDelta(`s${index}`, sessionId);
    }

    vi.advanceTimersByTime(16);

    const flushedAfterFirstTick = MULTI_SESSION_IDS.filter(
      (sessionId) => makerChatStore.getSnapshot(sessionId).messages.length > 0,
    );
    expect(flushedAfterFirstTick).toEqual(MULTI_SESSION_IDS.slice(0, 8));
    for (const sessionId of MULTI_SESSION_IDS.slice(8)) {
      expect(makerChatStore.getSnapshot(sessionId).messages).toHaveLength(0);
    }

    vi.advanceTimersByTime(16);
    for (const [index, sessionId] of MULTI_SESSION_IDS.entries()) {
      expect(makerChatStore.getSnapshot(sessionId).messages).toEqual([
        expect.objectContaining({
          clientId: 'assistant-1',
          role: 'assistant',
          content: `s${index}`,
        }),
      ]);
    }
  });

  it.each(['user', 'assistant'] as const)(
    'does not invent a sorting timestamp for a persisted %s message',
    (role) => {
      vi.mocked(sessionsBus.emitPatch).mockClear();
      emitDbMessageCreated({
        clientId: 'goal-round-message',
        role,
        content: 'goal intermediate round',
        createdAt: '2026-10-24T12:00:00.000Z',
      });
      vi.runOnlyPendingTimers();
      expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
        expect.objectContaining({ clientId: 'goal-round-message', role }),
      ]);
      expect(sessionsBus.emitPatch).not.toHaveBeenCalled();
    },
  );

  it('does not advance sidebar activity for repeated tool DB echoes during streaming', () => {
    const patchOnlySessionId = MULTI_SESSION_IDS[8];
    onEvent?.({
      sessionId: patchOnlySessionId,
      event: {
        type: 'tool_use',
        source: 'codex',
        data: { toolUseId: 'fair-tool', toolName: 'Read', input: { file_path: 'fair.ts' } },
      },
      persistId: 'fair-tool-row',
    });
    const persistedTool = {
      clientId: 'fair-tool-row',
      role: 'tool_use' as const,
      content: {
        toolUseId: 'fair-tool',
        toolName: 'Read',
        input: { file_path: 'fair.ts' },
      },
      toolUseId: 'fair-tool',
      createdAt: '2026-06-15T00:00:00.000Z',
    };
    emitDbMessageCreated(persistedTool, patchOnlySessionId);
    vi.advanceTimersByTime(32);
    vi.mocked(sessionsBus.emitPatch).mockClear();

    for (const sessionId of MULTI_SESSION_IDS.slice(0, 8)) {
      onEvent?.({
        sessionId,
        event: {
          type: 'thinking',
          source: 'codex',
          data: { stage: 'delta', blockId: 'fairness', text: 'a' },
        },
      });
    }
    emitDbMessageCreated(persistedTool, patchOnlySessionId);

    vi.advanceTimersByTime(32);
    expect(sessionsBus.emitPatch).not.toHaveBeenCalled();

    for (const sessionId of MULTI_SESSION_IDS.slice(0, 8)) {
      onEvent?.({
        sessionId,
        event: {
          type: 'thinking',
          source: 'codex',
          data: { stage: 'delta', blockId: 'fairness', text: 'b' },
        },
      });
    }
    vi.advanceTimersByTime(32);

    expect(sessionsBus.emitPatch).not.toHaveBeenCalled();
    expect(makerChatStore.getSnapshot(patchOnlySessionId).messages).toEqual([
      expect.objectContaining({ clientId: 'fair-tool-row', role: 'tool_use' }),
    ]);
  });

  it.each([
    ['the task closes', () => onStatusChanged?.({ sessionId: SESSION_ID, status: 'closed' })],
    ['the user stops it', () => makerChatStore.stopSession(SESSION_ID)],
    ['the turn is cancelled', () => onEvent?.({ sessionId: SESSION_ID, event: { type: 'done', source: 'claude-code', data: { cancelled: true } } })],
    ['the turn fails', () => onEvent?.({ sessionId: SESSION_ID, event: { type: 'error', source: 'claude-code', data: { message: 'failed' } } })],
    ['the app reloads saved messages', () => {
      makerChatStore.purgeSession(SESSION_ID);
      emitDbMessageCreated({ clientId: 'assistant-1', role: 'assistant', content: 'half', createdAt: new Date().toISOString() });
    }],
  ])('lets an unfinished companion reply be read once %s', (_name, interrupt) => {
    emitStatus({ status: 'Running', isRunning: true });
    emitTextDelta('half');
    vi.advanceTimersByTime(32);
    const readAt = () => latestSettledAssistantMs(makerChatStore.getSnapshot(SESSION_ID).messages
      .map(message => ({ type: 'message' as const, key: message.clientId, message })));
    expect(readAt()).toBe(0);

    interrupt();
    vi.advanceTimersByTime(32);

    const reply = makerChatStore.getSnapshot(SESSION_ID).messages.find(message => message.clientId === 'assistant-1');
    expect(reply?.isStreaming).toBe(false);
    expect(readAt()).toBe(Date.parse(reply!.createdAt!));
  });

  it('does not count a reply stopped halfway as saved until the row of the home computer arrives', () => {
    const savedAt = () => latestSettledAssistantMs(makerChatStore.getSnapshot(SESSION_ID).messages
      .map(message => ({ type: 'message' as const, key: message.clientId, message })), 'saved');
    emitDbMessageCreated({ clientId: 'earlier', role: 'assistant', content: 'earlier', createdAt: '2026-06-15T00:00:00.000Z' });
    emitStatus({ status: 'Running', isRunning: true });
    emitTextDelta('half');
    vi.advanceTimersByTime(32);
    makerChatStore.stopSession(SESSION_ID);
    vi.advanceTimersByTime(32);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.at(-1)).toMatchObject({ content: 'half', isStreaming: false });
    expect(savedAt()).toBe(Date.parse('2026-06-15T00:00:00.000Z'));

    const finishedAt = new Date(Date.now() + 5_000).toISOString();
    emitDbMessageCreated({ clientId: 'assistant-1', role: 'assistant', content: 'half and the rest', createdAt: finishedAt });
    vi.advanceTimersByTime(32);
    expect(savedAt()).toBe(Date.parse(finishedAt));
  });

  it('flushes pending text before a closed status finalizes the session', () => {
    emitTextDelta('a');

    onStatusChanged?.({ sessionId: SESSION_ID, status: 'closed' });

    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({
        clientId: 'assistant-1',
        role: 'assistant',
        content: 'a',
        isStreaming: false,
      }),
    ]);
  });

  it('flushes pending text before stop resets streaming state', () => {
    emitTextDelta('a');

    makerChatStore.stopSession(SESSION_ID);
    vi.advanceTimersByTime(32);

    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({
        clientId: 'assistant-1',
        role: 'assistant',
        content: 'a',
        isStreaming: false,
      }),
    ]);
  });

  it('sends Stop IPC before flushing pending renderer work', () => {
    emitStatus({ status: 'Running', isRunning: true });
    const order: string[] = [];
    input.stop.mockImplementationOnce(async (sessionId: string) => {
      order.push('ipc');
      return projection(sessionId);
    });
    const unsubscribe = makerChatStore.subscribe(SESSION_ID, () => {
      order.push('notify');
    });
    emitTextDelta('pending');

    makerChatStore.stopSession(SESSION_ID);

    expect(input.stop).toHaveBeenCalledWith(SESSION_ID, { stopRequestId: expect.stringMatching(/^[a-f0-9]{8}$/) });
    expect(order[0]).toBe('ipc');
    expect(order).toContain('notify');
    expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus.isRunning).toBe(false);
    unsubscribe();
  });

  it('ignores placeholder 0/0 context snapshots on Done status', () => {
    emitStatus({
      status: 'Done',
      isRunning: false,
      tokenUsage: 1200,
      contextTokens: 433_000,
      contextWindow: 1_000_000,
    });

    emitStatus({
      status: 'Done',
      isRunning: false,
      tokenUsage: 1200,
      contextTokens: 0,
      contextWindow: 0,
    });

    expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus).toEqual(
      expect.objectContaining({
        contextTokens: 433_000,
        contextWindow: 1_000_000,
      }),
    );
  });

  it('restores a plugin engine reading of zero over the cached usage when reopening a task', async () => {
    emitStatus({ status: 'Done', isRunning: false, contextTokens: 400, contextWindow: 800 });
    vi.mocked(sessionService.get).mockResolvedValue({
      agentKind: 'acp', contextTokens: 0, contextWindow: 500,
    } as unknown as Awaited<ReturnType<typeof sessionService.get>>);
    makerChatStore.ensureInitialMessages(SESSION_ID);
    await flushPromises();
    expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus).toMatchObject({ contextTokens: 0, contextWindow: 500 });
  });

  it('keeps the newer live plugin reading when the reopen request finishes late', async () => {
    let resolve!: (row: Awaited<ReturnType<typeof sessionService.get>>) => void;
    vi.mocked(sessionService.get).mockReturnValueOnce(new Promise(done => { resolve = done; }));
    makerChatStore.ensureInitialMessages(SESSION_ID);
    emitStatus({ status: 'running', isRunning: true, contextTokens: 123, contextWindow: 800 });
    resolve({ agentKind: 'acp', contextTokens: 0, contextWindow: 500 } as unknown as Awaited<ReturnType<typeof sessionService.get>>);
    await flushPromises();
    expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus).toMatchObject({ contextTokens: 123, contextWindow: 800 });
  });

  it('refreshes idle context once after automatic compaction, even if older history arrives late', async () => {
    const previous = { contextTokens: 486_723, contextWindow: 1_048_576 };
    emitStatus({ status: 'Done', isRunning: false, tokenUsage: 250, ...previous });
    const stale = Promise.withResolvers<Session>();
    vi.mocked(sessionService.get).mockReturnValueOnce(stale.promise);
    makerChatStore.ensureInitialMessages(SESSION_ID);
    const boundary = {
      sessionId: SESSION_ID,
      event: {
        type: 'compact_boundary', turnScope: 'background',
        data: {
          trigger: 'auto', boundaryId: 'between-turns', preTokens: previous.contextTokens,
          postTokens: 45_177, contextWindow: 524_288,
        },
      },
    };
    onEvent?.(boundary);
    onEvent?.(boundary);
    const idle = makerChatStore.getSnapshot(SESSION_ID);
    expect(idle.messages.filter(message => message.systemCardType === 'compact')).toHaveLength(1);
    expect(idle.isStreaming).toBe(false);
    expect(idle.agentStatus).toMatchObject({
      status: 'Done', isRunning: false, tokenUsage: 250,
      contextTokens: 45_177, contextWindow: 524_288, contextWindowFromRuntime: true,
    });
    stale.resolve({ agentKind: 'acp', ...previous } as unknown as Session);
    await flushPromises();
    expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus.contextTokens).toBe(45_177);
    emitStatus({ status: 'running', isRunning: true, contextTokens: 47_902, contextWindow: 524_288 });
    expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus).toMatchObject({ isRunning: true, contextTokens: 47_902 });
  });

  it.each([
    { name: 'no post reading', data: { postTokens: undefined } },
    { name: 'unknown window', data: { contextWindow: undefined } },
    { name: 'invalid window', data: { contextWindow: Infinity } },
    { name: 'non-integral reading', data: { postTokens: 42.5 } },
    { name: 'no decrease', data: { postTokens: 486_723 } },
    { name: 'zero placeholder', data: { postTokens: 0 } },
    { name: 'newer idle reading', data: { preTokens: 480_000 } },
    { name: 'manual compaction', data: { trigger: 'manual' } },
    { name: 'foreground divider', data: {}, foreground: true },
    { name: 'new turn', data: {}, running: true },
  ])('preserves the existing context for $name', ({ data, foreground, running }) => {
    emitStatus({
      status: running ? 'running' : 'Done', isRunning: !!running, contextTokens: 486_723, contextWindow: 1_048_576,
    });
    const before = makerChatStore.getSnapshot(SESSION_ID);
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'compact_boundary', turnScope: foreground ? 'turn' : 'background',
        data: { trigger: 'auto', preTokens: 486_723, postTokens: 45_177, contextWindow: 524_288, ...data },
      },
    });
    const after = makerChatStore.getSnapshot(SESSION_ID);
    expect(after.messages.at(-1)?.systemCardType).toBe('compact');
    expect(after.agentStatus).toEqual(before.agentStatus);
    expect(after.contextReadingRevision).toBe(before.contextReadingRevision);
  });

  it('accepts valid lower context snapshots on Done status', () => {
    emitStatus({
      status: 'Done',
      isRunning: false,
      tokenUsage: 1200,
      contextTokens: 860_000,
      contextWindow: 1_000_000,
    });

    emitStatus({
      status: 'Done',
      isRunning: false,
      tokenUsage: 1300,
      contextTokens: 120_000,
      contextWindow: 1_000_000,
    });

    expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus).toEqual(
      expect.objectContaining({
        contextTokens: 120_000,
        contextWindow: 1_000_000,
      }),
    );
  });

  it('discards pending text when clearing or reloading the session', async () => {
    emitTextDelta('a');

    makerChatStore.clearSession(SESSION_ID);
    await flushPromises();
    vi.advanceTimersByTime(32);

    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([]);

    emitTextDelta('b');
    makerChatStore.reloadMessages(SESSION_ID);
    vi.advanceTimersByTime(32);

    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([]);
  });

  it('waits for the clear guard before wiping local messages when it completes promptly', async () => {
    let resolveClear: ((value: AgentInputProjection) => void) | undefined;
    input.clearSession.mockReturnValueOnce(
      new Promise<AgentInputProjection>((resolve) => {
        resolveClear = resolve;
      }),
    );

    emitTextDelta('a');
    vi.advanceTimersByTime(32);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(1);

    makerChatStore.clearSession(SESSION_ID);
    await flushPromises();

    expect(input.clearSession).toHaveBeenCalledWith(SESSION_ID, expect.any(String));
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(1);

    expect(resolveClear).toBeDefined();
    resolveClear?.(projection(SESSION_ID));
    await flushPromises();

    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([]);
  });

  it('continues clearing local state when the clear guard hangs', async () => {
    input.clearSession.mockReturnValueOnce(new Promise<AgentInputProjection>(() => {}));

    emitTextDelta('a');
    vi.advanceTimersByTime(32);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(1);

    makerChatStore.clearSession(SESSION_ID);
    await flushPromises();

    expect(input.clearSession).toHaveBeenCalledWith(SESSION_ID, expect.any(String));
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(1);

    vi.advanceTimersByTime(500);
    await flushPromises();

    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([]);
    expect(sessionService.update).toHaveBeenCalledWith(SESSION_ID, {
      sdkSessionId: null,
      clearedAt: expect.any(String),
    });
  });

  it('does not reinsert pre-clear DB messages when the clear guard times out', async () => {
    input.clearSession.mockReturnValueOnce(new Promise<AgentInputProjection>(() => {}));

    emitTextDelta('a');
    vi.advanceTimersByTime(32);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(1);

    makerChatStore.clearSession(SESSION_ID);
    await flushPromises();

    const clearedAt = input.clearSession.mock.calls[0]?.[1];
    expect(typeof clearedAt).toBe('string');

    vi.advanceTimersByTime(500);
    await flushPromises();
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([]);

    const boundaryMs = new Date(clearedAt as string).getTime();
    emitDbMessageCreated({
      clientId: 'old-assistant-row',
      role: 'assistant',
      content: 'old',
      createdAt: new Date(boundaryMs).toISOString(),
    });

    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([]);

    emitDbMessageCreated({
      clientId: 'new-assistant-row',
      role: 'assistant',
      content: 'new',
      createdAt: new Date(boundaryMs + 1).toISOString(),
    });

    expect(makerChatStore.getSnapshot(SESSION_ID).messages.map((m) => m.content)).toEqual(['new']);
  });

  it('continues clearing local state when the clear guard fails', async () => {
    input.clearSession.mockRejectedValueOnce(new Error('ipc failed'));

    emitTextDelta('a');
    vi.advanceTimersByTime(32);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(1);

    makerChatStore.clearSession(SESSION_ID);
    await flushPromises();

    expect(input.clearSession).toHaveBeenCalledWith(SESSION_ID, expect.any(String));
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([]);
    expect(sessionService.update).toHaveBeenCalledWith(SESSION_ID, {
      sdkSessionId: null,
      clearedAt: expect.any(String),
    });
  });

  it('keeps recoverable errors busy without treating them as terminal failures', async () => {
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'status',
        source: 'codex',
        data: { status: 'Running', isRunning: true },
      },
    });
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'codex',
        data: { message: '401 retry-loop', isTerminal: false, willRetry: true },
      },
    });

    makerChatStore.sendMessage(SESSION_ID, 'next', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR);
    await flushPromises();

    const snap = makerChatStore.getSnapshot(SESSION_ID);
    expect(snap.error).toBeNull();
    expect(snap.recoverableError).toBe('401 retry-loop');
    expect(snap.agentStatus.isRunning).toBe(true);
    expect(snap.pendingQueue).toHaveLength(1);
    expect(snap.pendingQueue[0]?.text).toBe('next');
    expect(snap.messages.some((m) => m.role === 'user' && m.content === 'next')).toBe(false);
    expect(makerChatStore.getRunningSnapshot().get(SESSION_ID)?.hasError).toBe(false);
  });

  it('treats a recoverable error as busy even before a running status arrives', async () => {
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'codex',
        data: { message: 'transient retry', willRetry: true },
      },
    });

    makerChatStore.sendMessage(SESSION_ID, 'next', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR);
    await flushPromises();

    const snap = makerChatStore.getSnapshot(SESSION_ID);
    expect(snap.error).toBeNull();
    expect(snap.recoverableError).toBeNull();
    expect(snap.messages).toContainEqual(expect.objectContaining({
      systemCardType: 'auto-resume-pending',
      systemCardData: expect.objectContaining({ recoveryAction: 'retry' }),
    }));
    expect(snap.agentStatus.isRunning).toBe(true);
    expect(snap.pendingQueue).toHaveLength(1);
    expect(snap.messages.some((m) => m.role === 'user' && m.content === 'next')).toBe(false);
  });

  it('projects an active Codex manual compaction until its foreground status ends', () => {
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'status',
        source: 'codex',
        data: {
          status: 'Compacting context…', isRunning: true, manualCompact: true,
          tokenUsage: 0, contextTokens: 415010, contextWindow: 500000,
        },
      },
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus.manualCompact).toBe(true);

    emitStatus({ status: 'Done', isRunning: false });
    expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus.manualCompact).toBeUndefined();
  });

  it.each([
    { source: 'pi', compactFields: { tokenUsage: 0 } },
    { source: 'acp', compactFields: { manualCompact: true } },
  ])('keeps $source background compaction out of the foreground turn state', ({ source, compactFields }) => {
    emitStatus({ status: 'Done', isRunning: false });
    expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus.isRunning).toBe(false);

    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'status',
        source,
        turnScope: 'background',
        data: {
          status: 'Compacting context…',
          isRunning: true,
          ...compactFields,
          contextTokens: 415010,
          contextWindow: 500000,
        },
      },
    });

    const snap = makerChatStore.getSnapshot(SESSION_ID);
    expect(snap.agentStatus.isRunning).toBe(false);
    expect(snap.agentStatus.manualCompact).toBeUndefined();
    expect(snap.agentStatus.status).toBe('Compacting context…');
    expect(snap.agentStatus.contextTokens).toBe(415010);
    expect(snap.agentStatus.contextWindow).toBe(500000);
  });

  it('does not paint a live turn as Done when a late background compact status arrives', () => {
    emitStatus({ status: 'Thinking…', isRunning: true });
    expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus.isRunning).toBe(true);

    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'status',
        source: 'pi',
        turnScope: 'background',
        data: {
          status: 'Done',
          isRunning: false,
          tokenUsage: 0,
          contextTokens: 20000,
          contextWindow: 500000,
        },
      },
    });

    const snap = makerChatStore.getSnapshot(SESSION_ID);
    expect(snap.agentStatus.isRunning).toBe(true);
    expect(snap.agentStatus.status).toBe('Thinking…');
    expect(snap.agentStatus.contextTokens).toBe(20000);
  });

  it('keeps structured auth status visible to the error banner after redaction', () => {
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'codex',
        data: {
          errorStatus: 401,
          message: 'Authorization: [REDACTED]',
          isTerminal: true,
        },
      },
    });

    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBe(
      'Authorization: [REDACTED] (HTTP 401)',
    );
  });

  it('re-fetches Cindy credentials and resends on LiteLLM invalid proxy token', async () => {
    vi.mocked(sessionService.get).mockResolvedValue({
      agentKind: 'claude-code',
      remoteHostId: null,
      sdkSessionId: null,
      fastMode: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
      workingDir: WORKING_DIR,
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERMISSION_MODE,
    } as unknown as Awaited<ReturnType<typeof sessionService.get>>);
    makerChatStore.ensureInitialMessages(SESSION_ID);
    await flushPromises();
    emitDbMessageCreated({
      id: 'user-row',
      clientId: 'user-client',
      role: 'user',
      content: 'hello gateway',
      createdAt: '2026-01-01T00:00:01.000Z',
    });
    onInputProjection?.(
      projection(SESSION_ID, {
        error: LITELLM_INVALID_PROXY_TOKEN,
        recovery: { kind: 'active-turn', item: activeTurnRecoveryItem() },
        errorRetryText: 'retry:user-client',
      }),
    );

    emitGatewayProxyTokenFailure({
      isTerminal: true,
      reason: 'gateway-proxy-token-invalid',
      message: LITELLM_INVALID_PROXY_TOKEN,
    });
    await flushPromises();

    expect(window.electronAPI.modelAccess.retry).toHaveBeenCalledOnce();
    expect(window.electronAPI.modelAccess.rotate).not.toHaveBeenCalled();
    expect(window.electronAPI.maker.closeSession).toHaveBeenCalledWith(SESSION_ID, {
      preserveWorkspace: true,
    });
    expect(input.retryLastError).toHaveBeenCalledOnce();
    expect(input.retryLastError).toHaveBeenCalledWith(SESSION_ID);
    expect(input.enqueue).not.toHaveBeenCalled();
    expect(input.persistTurnErrorDeferred).not.toHaveBeenCalled();
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBeNull();
  });

  it('does not retry the same gateway failure root after the failed turn done tail', async () => {
    onInputProjection?.(
      projection(SESSION_ID, {
        error: LITELLM_INVALID_PROXY_TOKEN,
        recovery: { kind: 'active-turn', item: activeTurnRecoveryItem() },
        errorRetryText: 'retry:user-client',
      }),
    );
    emitGatewayProxyTokenFailure({
      isTerminal: true,
      reason: 'gateway-proxy-token-invalid',
      message: LITELLM_INVALID_PROXY_TOKEN,
    });
    await flushPromises();
    await flushPromises();
    expect(window.electronAPI.modelAccess.retry).toHaveBeenCalledOnce();

    const retriedItem = activeTurnRecoveryItem('hello gateway', 'retry-client');
    retriedItem.supersedesUserClientId = 'user-client';
    onInputProjection?.(
      projection(SESSION_ID, {
        error: LITELLM_INVALID_PROXY_TOKEN,
        recovery: { kind: 'active-turn', item: retriedItem },
        errorRetryText: 'retry:retry-client',
      }),
    );
    emitGatewayProxyTokenFailure({
      isTerminal: true,
      reason: 'gateway-proxy-token-invalid',
      message: LITELLM_INVALID_PROXY_TOKEN,
    });
    await flushPromises();

    expect(window.electronAPI.modelAccess.retry).toHaveBeenCalledOnce();
    expect(input.retryLastError).toHaveBeenCalledOnce();
    expect(input.persistTurnErrorDeferred).toHaveBeenCalledOnce();
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toContain('LiteLLM_VerificationTokenTable');
  });

  it('persists the deferred error when Cindy credential re-fetch fails', async () => {
    vi.mocked(window.electronAPI.modelAccess.retry).mockResolvedValueOnce({
      state: 'failed',
      source: null,
      endpoint: null,
      errorCode: 'NETWORK_ERROR',
      accountTier: null,
    });
    onInputProjection?.(
      projection(SESSION_ID, {
        error: LITELLM_INVALID_PROXY_TOKEN,
        recovery: { kind: 'active-turn', item: activeTurnRecoveryItem() },
        errorRetryText: 'retry:user-client',
      }),
    );

    emitGatewayProxyTokenFailure({
      isTerminal: true,
      reason: 'gateway-proxy-token-invalid',
      message: LITELLM_INVALID_PROXY_TOKEN,
    });
    await flushPromises();

    expect(window.electronAPI.modelAccess.retry).toHaveBeenCalledOnce();
    expect(input.retryLastError).not.toHaveBeenCalled();
    expect(input.persistTurnErrorDeferred).toHaveBeenCalledOnce();
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toContain('LiteLLM_VerificationTokenTable');
    expect(errorBannerLog).toHaveBeenCalledWith(
      'SDK error surfaced to user',
      expect.stringContaining('LiteLLM_VerificationTokenTable'),
    );
  });

  it('deferred persist IPC 回执只绑定 persistId，写失败时离开视图也不清 live error', async () => {
    vi.mocked(window.electronAPI.modelAccess.retry).mockResolvedValueOnce({
      state: 'failed',
      source: null,
      endpoint: null,
      errorCode: 'NETWORK_ERROR',
      accountTier: null,
    });
    input.persistTurnErrorDeferred.mockResolvedValueOnce('err-persist-deferred');
    makerChatStore.enterView(SESSION_ID);
    onInputProjection?.(
      projection(SESSION_ID, {
        error: LITELLM_INVALID_PROXY_TOKEN,
        recovery: { kind: 'active-turn', item: activeTurnRecoveryItem() },
        errorRetryText: 'retry:user-client',
      }),
    );

    emitGatewayProxyTokenFailure({
      isTerminal: true,
      reason: 'gateway-proxy-token-invalid',
      message: LITELLM_INVALID_PROXY_TOKEN,
    });
    await flushPromises();
    await flushPromises();

    expect(input.persistTurnErrorDeferred).toHaveBeenCalledOnce();
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toContain('LiteLLM_VerificationTokenTable');
    expect(makerChatStore.getSnapshot(SESSION_ID).errorPersistId).toBe('err-persist-deferred');

    makerChatStore.leaveView(SESSION_ID);
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toContain('LiteLLM_VerificationTokenTable');
    expect(makerChatStore.getSnapshot(SESSION_ID).errorPersistId).toBe('err-persist-deferred');

    onErrorPersisted?.({ sessionId: SESSION_ID, persistId: 'err-persist-deferred' });
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBeNull();
    expect(makerChatStore.getSnapshot(SESSION_ID).errorPersistId).toBeNull();
  });

  it('迟到的 deferred persist IPC 不得把 A 的 persistId 绑到下一轮 live error B', async () => {
    vi.mocked(window.electronAPI.modelAccess.retry).mockResolvedValueOnce({
      state: 'failed',
      source: null,
      endpoint: null,
      errorCode: 'NETWORK_ERROR',
      accountTier: null,
    });
    let resolvePersist: ((id: string | undefined) => void) | undefined;
    input.persistTurnErrorDeferred.mockImplementationOnce(
      () =>
        new Promise<string | undefined>((resolve) => {
          resolvePersist = resolve;
        }),
    );
    onInputProjection?.(
      projection(SESSION_ID, {
        error: LITELLM_INVALID_PROXY_TOKEN,
        recovery: { kind: 'active-turn', item: activeTurnRecoveryItem() },
        errorRetryText: 'retry:user-client',
      }),
    );

    emitGatewayProxyTokenFailure({
      isTerminal: true,
      reason: 'gateway-proxy-token-invalid',
      message: LITELLM_INVALID_PROXY_TOKEN,
    });
    await flushPromises();
    await flushPromises();

    expect(input.persistTurnErrorDeferred).toHaveBeenCalledOnce();
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toContain('LiteLLM_VerificationTokenTable');
    expect(makerChatStore.getSnapshot(SESSION_ID).errorPersistId).toBeNull();

    emitStatus({ status: 'Thinking…', isRunning: true });
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBeNull();

    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: { isTerminal: true, message: 'later error B' },
      },
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBe('later error B');
    expect(makerChatStore.getSnapshot(SESSION_ID).errorPersistId).toBeNull();

    resolvePersist?.('err-persist-A');
    await flushPromises();
    await flushPromises();

    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBe('later error B');
    expect(makerChatStore.getSnapshot(SESSION_ID).errorPersistId).toBeNull();
  });

  it('迟到的落库脏信号不得清掉下一轮 live error B', async () => {
    vi.mocked(window.electronAPI.modelAccess.retry).mockResolvedValueOnce({
      state: 'failed',
      source: null,
      endpoint: null,
      errorCode: 'NETWORK_ERROR',
      accountTier: null,
    });
    let resolvePersist: ((id: string | undefined) => void) | undefined;
    input.persistTurnErrorDeferred.mockImplementationOnce(
      () =>
        new Promise<string | undefined>((resolve) => {
          resolvePersist = resolve;
        }),
    );
    onInputProjection?.(
      projection(SESSION_ID, {
        error: LITELLM_INVALID_PROXY_TOKEN,
        recovery: { kind: 'active-turn', item: activeTurnRecoveryItem() },
        errorRetryText: 'retry:user-client',
      }),
    );

    emitGatewayProxyTokenFailure({
      isTerminal: true,
      reason: 'gateway-proxy-token-invalid',
      message: LITELLM_INVALID_PROXY_TOKEN,
    });
    await flushPromises();
    await flushPromises();

    emitStatus({ status: 'Thinking…', isRunning: true });
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: { isTerminal: true, message: 'later error B' },
      },
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBe('later error B');

    resolvePersist?.('err-persist-A');
    await flushPromises();
    await flushPromises();

    onErrorPersisted?.({ sessionId: SESSION_ID, persistId: 'err-persist-A' });
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBe('later error B');
    expect(makerChatStore.getSnapshot(SESSION_ID).errorPersistId).toBeNull();
  });

  it('deferred persist IPC 回执不清后台 live error，要等真实脏信号', async () => {
    vi.mocked(window.electronAPI.modelAccess.retry).mockResolvedValueOnce({
      state: 'failed',
      source: null,
      endpoint: null,
      errorCode: 'NETWORK_ERROR',
      accountTier: null,
    });
    input.persistTurnErrorDeferred.mockResolvedValueOnce('err-persist-bg');
    onInputProjection?.(
      projection(SESSION_ID, {
        error: LITELLM_INVALID_PROXY_TOKEN,
        recovery: { kind: 'active-turn', item: activeTurnRecoveryItem() },
        errorRetryText: 'retry:user-client',
      }),
    );

    emitGatewayProxyTokenFailure({
      isTerminal: true,
      reason: 'gateway-proxy-token-invalid',
      message: LITELLM_INVALID_PROXY_TOKEN,
    });
    await flushPromises();
    await flushPromises();

    expect(makerChatStore.getSnapshot(SESSION_ID).error).toContain('LiteLLM_VerificationTokenTable');
    expect(makerChatStore.getSnapshot(SESSION_ID).errorPersistId).toBe('err-persist-bg');

    onErrorPersisted?.({ sessionId: SESSION_ID, persistId: 'err-persist-bg' });
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBeNull();
    expect(makerChatStore.getSnapshot(SESSION_ID).errorPersistId).toBeNull();
  });

  const errorTailUserRow = serverMessage({
    id: 'tail-user-row',
    clientId: 'tail-user',
    sessionId: SESSION_ID,
    role: 'user',
    content: JSON.stringify({ text: 'hi' }),
    createdAt: '2026-10-16T00:00:01.000Z',
  });
  const errorTailLocationRow = serverMessage({
    id: 'location-row', clientId: 'location', sessionId: SESSION_ID, role: 'agent_switch',
    content: { fromAgentKind: 'codex', toAgentKind: 'codex', nativeHistory: 'restored' },
    createdAt: '2026-10-16T00:00:03.000Z',
  });
  function persistedErrorRow(
    clientId: string,
    message: string,
    extra: Record<string, unknown> = {},
    createdAt = '2026-10-16T00:00:02.000Z',
  ): Message {
    return serverMessage({
      id: `${clientId}-row`,
      clientId,
      sessionId: SESSION_ID,
      role: 'error',
      content: { message, ...extra },
      createdAt,
    });
  }
  async function reloadHistory(rows: Message[]): Promise<void> {
    vi.mocked(messageService.list).mockResolvedValueOnce(rows);
    makerChatStore.ensureInitialMessages(SESSION_ID);
    await flushPromises();
    await flushPromises();
    expect(makerChatStore.getSnapshot(SESSION_ID).historyLoaded).toBe(true);
  }

  it.each(['acp', 'cc', 'codex', 'pi'] as const)('binds the local %s recovery stop only to the matching visible error', async agentKind => {
    vi.mocked(sessionService.get).mockResolvedValueOnce({
      agentKind, remoteHostId: null, sdkSessionId: null,
      fastMode: false, contextTokens: 0, contextWindow: 0, totalCostUsd: 0,
    } as unknown as Session);
    await reloadHistory([errorTailUserRow]);
    const source = agentKind === 'cc' ? 'claude-code' : agentKind;
    expect(makerChatStore.getSnapshot(SESSION_ID).agentKind).toBe(source);
    const leave = makerChatStore.enterView(SESSION_ID);
    const message = agentKind === 'acp' ? 'ACP session/prompt failed (-32603): Internal error' : 'Temporary upstream failure';
    const reason = agentKind === 'acp' ? 'acp-request-failed' : 'turn-failed';
    const modelGroupRecoveryStop = { stop: 'candidates-exhausted', candidates: [{ modelName: 'Model', reason: 'retryLimit' }] };
    vi.mocked(messageService.aroundClientId).mockResolvedValueOnce([
      persistedErrorRow('group-error', message, { reason, modelGroupRecoveryStop }),
    ]);
    const fail = (persistId: string) => onEvent?.({ sessionId: SESSION_ID, persistId, event: {
      type: 'error', source, data: { isTerminal: true, message, reason },
    } });
    fail('group-error');
    onErrorPersisted?.({ sessionId: SESSION_ID, persistId: 'stale' });
    onErrorPersisted?.({ sessionId: SESSION_ID, persistId: 'group-error' });
    await flushPromises();
    expect(makerChatStore.getShellLightSnapshot(SESSION_ID).liveErrorPersistedRow).toMatchObject({
      clientId: 'group-error', content: message, modelGroupRecoveryStop,
    });
    expect(messageService.aroundClientId).toHaveBeenCalledExactlyOnceWith(SESSION_ID, 'group-error', { radius: 0 });
    fail('new');
    expect(makerChatStore.getShellLightSnapshot(SESSION_ID).liveErrorPersistedRow).toBeNull();
    leave();
    onErrorPersisted?.({ sessionId: SESSION_ID, persistId: 'new' });
    expect(messageService.aroundClientId).toHaveBeenCalledOnce();
  });

  it.each([false, true])('shares the active error read across projection and persistence (early miss %s)', async miss => {
    vi.mocked(sessionService.get).mockResolvedValueOnce({ agentKind: 'acp', remoteHostId: null } as unknown as Session);
    await reloadHistory([errorTailUserRow]);
    const error = 'Temporary upstream failure';
    const persistId = 'group-stop';
    const update = projection(SESSION_ID, { error, errorPersistId: persistId });
    const modelGroupRecoveryStop = { stop: 'recovery-budget-exhausted', budget: 'episode' };
    const row = persistedErrorRow(persistId, error, { modelGroupRecoveryStop });
    const read = Promise.withResolvers<Message[]>();
    vi.mocked(messageService.aroundClientId).mockReturnValueOnce(read.promise);
    if (miss) vi.mocked(messageService.aroundClientId).mockResolvedValueOnce([row]);
    onInputProjection?.(update);
    const leave = makerChatStore.enterView(SESSION_ID);
    onInputProjection?.(update);
    onErrorPersisted?.({ sessionId: SESSION_ID, persistId });
    expect(messageService.aroundClientId).toHaveBeenCalledOnce();
    read.resolve(miss ? [] : [row]);
    await flushPromises();
    expect(makerChatStore.getShellLightSnapshot(SESSION_ID).liveErrorPersistedRow).toMatchObject({ clientId: persistId, modelGroupRecoveryStop });
    expect(messageService.aroundClientId).toHaveBeenCalledTimes(miss ? 2 : 1);
    leave();
  });

  it.each([false, true])('identifies a saved Pi reply after persistence (host %s)', async hostClientMode => {
    Object.assign(window.electronAPI, { hostClientMode });
    vi.mocked(sessionService.get).mockResolvedValueOnce({
      agentKind: 'pi', remoteHostId: null, sdkSessionId: null,
      fastMode: false, contextTokens: 0, contextWindow: 0, totalCostUsd: 0,
    } as Session);
    await reloadHistory([errorTailUserRow]);
    expect(makerChatStore.getSnapshot(SESSION_ID).agentKind).toBe('pi');
    makerChatStore.enterView(SESSION_ID);
    onDbMessageCreated?.({ sessionId: SESSION_ID, message: serverMessage({
      id: 'partial-row', clientId: 'partial', sessionId: SESSION_ID, role: 'assistant', agentKind: 'pi',
      content: 'The saved part', createdAt: '2026-10-16T00:00:02.000Z',
      agentMeta: { replyToClientId: 'tail-user', turnCompleted: false },
    }) });
    const error = { ...persistedErrorRow('pi-error', 'Stream ended without finish_reason',
      { reason: 'upstream-stream-interrupted' }, '2026-10-16T00:00:03.000Z'),
      agentKind: 'pi' as const, agentMeta: { replyToClientId: 'tail-user' } };
    vi.mocked(messageService.aroundClientId).mockResolvedValueOnce([error]);
    const errorInstanceId = hostClientMode ? 'current' : undefined;
    onEvent?.({ sessionId: SESSION_ID, persistId: hostClientMode ? undefined : 'pi-error', event: {
      type: 'error', source: 'pi', data: { isTerminal: true, errorInstanceId,
        message: 'Stream ended without finish_reason', reason: 'upstream-stream-interrupted' },
    } });
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.some(row => row.clientId === 'pi-error')).toBe(false);
    if (hostClientMode) {
      onErrorPersisted?.({ sessionId: SESSION_ID, persistId: 'pi-error', errorInstanceId: 'stale' });
      expect(messageService.aroundClientId).not.toHaveBeenCalled();
    }
    expect(makerChatStore.getShellLightSnapshot(SESSION_ID).liveErrorPersistedRow).toBeNull();
    onErrorPersisted?.({ sessionId: SESSION_ID, persistId: 'pi-error', errorInstanceId });
    await flushPromises();
    const state = makerChatStore.getSnapshot(SESSION_ID);
    expect(messageService.aroundClientId).toHaveBeenCalledWith(SESSION_ID, 'pi-error', { radius: 0 });
    expect(state.liveErrorPersistedRow?.clientId).toBe('pi-error');
    expect(hasSavedPiInterruptedReply(state.messages, state.liveErrorPersistedRow ?? undefined)).toBe(true);
    expect(makerChatStore.getShellLightSnapshot(SESSION_ID).liveErrorPersistedRow?.clientId).toBe('pi-error');
    makerChatStore.leaveView(SESSION_ID);
  });

  it.each(['replacement', 'leave', 'owner'] as const)(
    'ignores a persisted Pi error read after %s', async boundary => {
      vi.mocked(sessionService.get).mockResolvedValueOnce({
        agentKind: 'pi', remoteHostId: null, sdkSessionId: null,
        fastMode: false, contextTokens: 0, contextWindow: 0, totalCostUsd: 0,
      } as Session);
      await reloadHistory([errorTailUserRow]);
      makerChatStore.enterView(SESSION_ID);
      let resolveRead!: (rows: Message[]) => void;
      vi.mocked(messageService.aroundClientId).mockReturnValueOnce(new Promise(resolve => { resolveRead = resolve; }));
      onEvent?.({ sessionId: SESSION_ID, persistId: 'old-error', event: {
        type: 'error', source: 'pi', data: { isTerminal: true, message: 'old failure' },
      } });
      onErrorPersisted?.({ sessionId: SESSION_ID, persistId: 'old-error' });
      expect(messageService.aroundClientId).toHaveBeenCalledOnce();
      if (boundary === 'replacement') {
        onEvent?.({ sessionId: SESSION_ID, persistId: 'new-error', event: {
          type: 'error', source: 'pi', data: { isTerminal: true, message: 'new failure' },
        } });
      } else if (boundary === 'leave') makerChatStore.leaveView(SESSION_ID);
      else setDataOwnerGeneration('owner-b');
      resolveRead([persistedErrorRow('old-error', 'old failure')]);
      await flushPromises();
      expect(makerChatStore.getLightSnapshot(SESSION_ID).liveErrorPersistedRow).toBeNull();
      if (boundary !== 'leave') makerChatStore.leaveView(SESSION_ID);
    },
  );

  it('loads the persisted Pi interrupted reply when returning to a task that failed in the background', async () => {
    Object.assign(window.electronAPI, { hostClientMode: true });
    vi.mocked(sessionService.get).mockResolvedValueOnce({
      agentKind: 'pi', remoteHostId: null, sdkSessionId: null,
      fastMode: false, contextTokens: 0, contextWindow: 0, totalCostUsd: 0,
    } as Session);
    await reloadHistory([errorTailUserRow]);
    onDbMessageCreated?.({ sessionId: SESSION_ID, message: serverMessage({
      id: 'partial-row', clientId: 'partial', sessionId: SESSION_ID, role: 'assistant', agentKind: 'pi',
      content: 'The saved part', createdAt: '2026-10-16T00:00:02.000Z',
      agentMeta: { turnCompleted: false },
    }) });
    const error = { ...persistedErrorRow('pi-error', 'Stream ended without finish_reason',
      { reason: 'upstream-stream-interrupted' }, '2026-10-16T00:00:03.000Z'),
      agentKind: 'pi' as const, agentMeta: null };
    vi.mocked(messageService.aroundClientId).mockResolvedValueOnce([error]);
    onEvent?.({ sessionId: SESSION_ID, event: {
      type: 'error', source: 'pi', data: { isTerminal: true, errorInstanceId: 'current',
        message: 'Stream ended without finish_reason', reason: 'upstream-stream-interrupted' },
    } });
    onErrorPersisted?.({ sessionId: SESSION_ID, persistId: 'pi-error', errorInstanceId: 'current' });
    await flushPromises();
    expect(makerChatStore.getSnapshot(SESSION_ID).errorPersistId).toBe('pi-error');
    expect(makerChatStore.getSnapshot(SESSION_ID).liveErrorPersistedRow).toBeNull();

    const dispose = makerChatStore.enterView(SESSION_ID);
    await flushPromises();
    const state = makerChatStore.getSnapshot(SESSION_ID);
    expect(state.error).toBeTruthy();
    expect(state.liveErrorPersistedRow?.clientId).toBe('pi-error');
    expect(hasSavedPiInterruptedReply(state.messages, state.liveErrorPersistedRow ?? undefined)).toBe(true);
    dispose();
  });

  it('durably dismisses a restored legacy live error before a location record', async () => {
    const error = persistedErrorRow('legacy-timeout', 'upstream timed out');
    await reloadHistory([errorTailUserRow, error, errorTailLocationRow]);
    onInputProjection?.(projection(SESSION_ID, { error: 'upstream timed out' }));
    expect(makerChatStore.getSnapshot(SESSION_ID).errorPersistId).toBeNull();

    makerChatStore.clearError(SESSION_ID);
    await flushPromises();
    expect(messageService.dismissError).toHaveBeenCalledWith(SESSION_ID, 'legacy-timeout');
    expect(findErrorTailMessage(makerChatStore.getSnapshot(SESSION_ID).messages)).toBeNull();

    makerChatStore.purgeSession(SESSION_ID);
    await reloadHistory([errorTailUserRow, persistedErrorRow('legacy-timeout', 'upstream timed out', { dismissed: true }), errorTailLocationRow]);
    expect(findErrorTailMessage(makerChatStore.getSnapshot(SESSION_ID).messages)).toBeNull();
  });

  it('disposes a matching persisted tail error when history finishes loading after an unbound live dismiss', async () => {
    const error = persistedErrorRow('already-persisted-overload', 'Selected model is at capacity.');
    onInputProjection?.(projection(SESSION_ID, { error: 'Selected model is at capacity.' }));
    expect(makerChatStore.getSnapshot(SESSION_ID).historyLoaded).toBe(false);
    expect(makerChatStore.getSnapshot(SESSION_ID).errorPersistId).toBeNull();

    makerChatStore.clearError(SESSION_ID);
    await reloadHistory([errorTailUserRow, error]);

    const state = makerChatStore.getSnapshot(SESSION_ID);
    expect(messageService.dismissError).toHaveBeenCalledWith(SESSION_ID, 'already-persisted-overload');
    expect(findErrorTailMessage(state.messages, state.disposedErrorPersistId)).toBeNull();
  });

  it('keeps a newer same-text failure while an exact-ID dismissal is pending across a location record', async () => {
    const text = 'upstream timed out';
    const original = persistedErrorRow('error-original', text);
    await reloadHistory([errorTailUserRow, original, errorTailLocationRow]);
    onInputProjection?.({ ...projection(SESSION_ID, { error: text }), errorPersistId: 'error-original' });
    const dismissal = Promise.withResolvers<Message>();
    vi.mocked(messageService.dismissError).mockReturnValueOnce(dismissal.promise);
    makerChatStore.clearError(SESSION_ID);
    await flushPromises();

    const newer = persistedErrorRow('error-newer', text, {}, '2026-10-16T00:00:04.000Z');
    onDbMessageCreated?.({ sessionId: SESSION_ID, message: newer });
    onDbMessageCreated?.({ sessionId: SESSION_ID, message: { ...errorTailLocationRow,
      id: 'new-location-row', clientId: 'new-location', createdAt: '2026-10-16T00:00:05.000Z',
    } });
    onInputProjection?.({ ...projection(SESSION_ID, { error: text }), errorPersistId: 'error-newer' });
    dismissal.resolve({ ...original, content: { message: text, dismissed: true } });
    await flushPromises();

    const state = makerChatStore.getSnapshot(SESSION_ID);
    expect(messageService.dismissError).toHaveBeenCalledExactlyOnceWith(SESSION_ID, 'error-original');
    expect(state.errorPersistId).toBe('error-newer');
    expect(state.messages.find(message => message.clientId === 'error-original')?.errorDismissed).toBe(true);
    expect(findErrorTailMessage(state.messages, state.disposedErrorPersistId)?.clientId).toBe('error-newer');
  });

  it.each([
    ['main 落库的普通错误', 'main'],
    ['界面补写的 Key 失效错误', 'deferred'],
  ] as const)('后台落库后被投影重新点亮的%s，点关闭标记尾部同一行', async (_label, writer) => {
    const message = LITELLM_INVALID_PROXY_TOKEN;
    if (writer === 'main') {
      onInputProjection?.(projection(SESSION_ID, { error: message }));
      onEvent?.({
        sessionId: SESSION_ID,
        persistId: 'err-persist-worker',
        event: {
          type: 'error',
          source: 'claude-code',
          data: { isTerminal: true, message, errorStatus: 401 },
        },
      });
    } else {
      vi.mocked(window.electronAPI.modelAccess.retry).mockResolvedValueOnce({
        state: 'failed',
        source: null,
        endpoint: null,
        errorCode: 'NETWORK_ERROR',
        accountTier: null,
      });
      input.persistTurnErrorDeferred.mockResolvedValueOnce('err-persist-worker');
      onInputProjection?.(
        projection(SESSION_ID, {
          error: message,
          recovery: { kind: 'active-turn', item: activeTurnRecoveryItem() },
          errorRetryText: 'retry:user-client',
        }),
      );
      emitGatewayProxyTokenFailure({
        isTerminal: true,
        reason: 'gateway-proxy-token-invalid',
        message,
      });
    }
    await flushPromises();
    await flushPromises();
    onErrorPersisted?.({ sessionId: SESSION_ID, persistId: 'err-persist-worker' });
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBeNull();
    expect(makerChatStore.getSnapshot(SESSION_ID).errorPersistId).toBeNull();

    await reloadHistory([
      errorTailUserRow,
      persistedErrorRow(
        'err-persist-worker',
        message,
        writer === 'deferred' ? { reason: 'gateway-proxy-token-invalid' } : {},
      ),
    ]);
    onInputProjection?.(projection(SESSION_ID, { error: message }));
    makerChatStore.enterView(SESSION_ID);
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBe(message);

    makerChatStore.clearError(SESSION_ID);
    await flushPromises();
    expect(messageService.dismissError).toHaveBeenCalledWith(SESSION_ID, 'err-persist-worker');
    expect(makerChatStore.getSnapshot(SESSION_ID).disposedErrorPersistId).toBe('err-persist-worker');
    makerChatStore.leaveView(SESSION_ID);
  });

  it('看过后离开视图、再被投影点亮的错误，点关闭标记尾部同一行', async () => {
    const message = 'worker turn failed';
    makerChatStore.enterView(SESSION_ID);
    onInputProjection?.(projection(SESSION_ID, { error: message }));
    onEvent?.({
      sessionId: SESSION_ID,
      persistId: 'err-persist-viewed',
      event: { type: 'error', source: 'claude-code', data: { isTerminal: true, message } },
    });
    onErrorPersisted?.({ sessionId: SESSION_ID, persistId: 'err-persist-viewed' });
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBe(message);

    makerChatStore.leaveView(SESSION_ID);
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBeNull();
    expect(makerChatStore.getSnapshot(SESSION_ID).errorPersistId).toBeNull();

    await reloadHistory([errorTailUserRow, persistedErrorRow('err-persist-viewed', message)]);
    onInputProjection?.(projection(SESSION_ID, { error: message }));
    makerChatStore.enterView(SESSION_ID);
    makerChatStore.clearError(SESSION_ID);
    await flushPromises();
    expect(messageService.dismissError).toHaveBeenCalledWith(SESSION_ID, 'err-persist-viewed');
    makerChatStore.leaveView(SESSION_ID);
  });

  it('error 事件带出的 HTTP 状态后缀不影响认领尾部同一行', async () => {
    await reloadHistory([errorTailUserRow, persistedErrorRow('err-persist-status', 'upstream failed'), errorTailLocationRow]);
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: { isTerminal: true, message: 'upstream failed', errorStatus: 500 },
      },
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBe('upstream failed (HTTP 500)');
    expect(makerChatStore.getSnapshot(SESSION_ID).errorPersistId).toBeNull();

    makerChatStore.clearError(SESSION_ID);
    await flushPromises();
    expect(messageService.dismissError).toHaveBeenCalledWith(SESSION_ID, 'err-persist-status');
  });

  it('认领到的行落库标记失败时撤掉跳过标记，尾部错误提示重新出现', async () => {
    await reloadHistory([errorTailUserRow, persistedErrorRow('err-persist-fail', 'worker turn failed')]);
    onInputProjection?.(projection(SESSION_ID, { error: 'worker turn failed' }));
    vi.mocked(messageService.dismissError).mockRejectedValueOnce(new Error('db busy'));

    makerChatStore.clearError(SESSION_ID);
    await flushPromises();
    await flushPromises();

    expect(messageService.dismissError).toHaveBeenCalledWith(SESSION_ID, 'err-persist-fail');
    const snapshot = makerChatStore.getSnapshot(SESSION_ID);
    expect(snapshot.error).toBeNull();
    expect(snapshot.messages.at(-1)).toEqual(
      expect.objectContaining({ clientId: 'err-persist-fail', role: 'error' }),
    );
    expect(snapshot.messages.at(-1)?.errorDismissed).toBeFalsy();
    expect(snapshot.disposedErrorPersistId).toBeNull();
  });

  it('发送前失败直接换成新错误 B：关闭时 B 未落库则不标 A，B 落库后只补标 B', async () => {
    onInputProjection?.(projection(SESSION_ID, { error: 'error A' }));
    onEvent?.({
      sessionId: SESSION_ID,
      persistId: 'err-persist-A',
      event: { type: 'error', source: 'claude-code', data: { isTerminal: true, message: 'error A' } },
    });
    onErrorPersisted?.({ sessionId: SESSION_ID, persistId: 'err-persist-A' });
    expect(makerChatStore.getSnapshot(SESSION_ID).errorPersistId).toBeNull();
    await reloadHistory([errorTailUserRow, persistedErrorRow('err-persist-A', 'error A'), errorTailLocationRow]);

    onInputProjection?.(projection(SESSION_ID, { error: 'error B' }));
    makerChatStore.clearError(SESSION_ID);
    await flushPromises();
    expect(messageService.dismissError).not.toHaveBeenCalled();

    const rowsWithB = [
      errorTailUserRow,
      persistedErrorRow('err-persist-A', 'error A'),
      persistedErrorRow('err-persist-B', 'error B', {}, '2026-10-16T00:00:03.000Z'),
    ];
    onInputProjection?.(projection(SESSION_ID, { error: 'error B' }));
    vi.mocked(messageService.list).mockResolvedValueOnce(rowsWithB);
    onErrorPersisted?.({ sessionId: SESSION_ID, persistId: 'err-persist-B' });
    await flushPromises();
    await flushPromises();
    expect(makerChatStore.getSnapshot(SESSION_ID).errorPersistId).toBeNull();
    expect(messageService.dismissError).toHaveBeenCalledTimes(1);
    expect(messageService.dismissError).toHaveBeenCalledWith(SESSION_ID, 'err-persist-B');

    onInputProjection?.(projection(SESSION_ID));
    await reloadHistory(rowsWithB);
    onInputProjection?.(projection(SESSION_ID, { error: 'error B' }));
    makerChatStore.clearError(SESSION_ID);
    await flushPromises();
    expect(messageService.dismissError).toHaveBeenCalledTimes(1);
  });

  it('历史未加载或尾部不是未处置的 error 行时不标记任何行', async () => {
    onInputProjection?.(projection(SESSION_ID, { error: 'error A' }));
    makerChatStore.clearError(SESSION_ID);
    await flushPromises();

    await reloadHistory([persistedErrorRow('err-persist-old', 'error A'), {
      ...errorTailUserRow,
      createdAt: '2026-10-16T00:00:05.000Z',
    }]);
    onInputProjection?.(projection(SESSION_ID, { error: 'error A' }));
    makerChatStore.clearError(SESSION_ID);
    await flushPromises();

    expect(makerChatStore.getSnapshot(SESSION_ID).messages.at(-1)?.role).toBe('user');

    makerChatStore.purgeSession(SESSION_ID);
    await reloadHistory([
      errorTailUserRow,
      persistedErrorRow('err-persist-done', 'error A', { dismissed: true }),
    ]);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.at(-1)).toEqual(
      expect.objectContaining({ clientId: 'err-persist-done', errorDismissed: true }),
    );
    onInputProjection?.(projection(SESSION_ID, { error: 'error A' }));
    makerChatStore.clearError(SESSION_ID);
    await flushPromises();

    expect(messageService.dismissError).not.toHaveBeenCalled();
  });

  it('Host error receipts cannot attach an old projection or dirty row to a newer equal-text error', () => {
    Object.assign(window.electronAPI, { hostClientMode: true });
    const error = 'worker turn failed';
    const emit = (errorInstanceId: string) => onEvent?.({
      sessionId: SESSION_ID, event: { type: 'error', source: 'claude-code', data: { isTerminal: true, message: error, errorInstanceId } },
    });
    emit('first');
    emit('second');
    onInputProjection?.({ ...projection(SESSION_ID, { error }), errorInstanceId: 'first', errorPersistId: 'row-a' });
    for (const detail of [{ errorInstanceId: 'first' }, {}]) {
      onErrorPersisted?.({ sessionId: SESSION_ID, persistId: 'row-a', ...detail });
      expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({ errorInstanceId: 'second', errorPersistId: null });
    }
    onErrorPersisted?.({ sessionId: SESSION_ID, persistId: 'row-b', errorInstanceId: 'second' });
    expect(makerChatStore.getSnapshot(SESSION_ID).errorPersistId).toBe('row-b');
  });

  it.each(['committed', 'write failed'] as const)('dismisses only the receipt row for a synthetic Host error (%s)', async (outcome) => {
    Object.assign(window.electronAPI, { hostClientMode: true });
    const receipt = Promise.withResolvers<string>();
    const message = '检测到空响应，自动续跑已暂停。';
    if (outcome === 'committed') input.persistTurnErrorDeferred.mockReturnValueOnce(receipt.promise);
    onEvent?.({ sessionId: SESSION_ID, event: { type: 'error', source: 'claude-code', data: {
      isTerminal: true, message, reason: 'silent-stop-exhausted',
      ...(outcome === 'committed' ? { errorInstanceId: 'first' } : {}),
    } } });
    const dismissed = makerChatStore.clearError(SESSION_ID);
    onEvent?.({ sessionId: SESSION_ID, event: { type: 'error', source: 'claude-code', data: {
      isTerminal: true, message, errorInstanceId: 'second',
    } } });
    receipt.resolve('first-row');
    await expect(dismissed).resolves.toBe(outcome === 'committed');
    expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({ errorInstanceId: 'second', errorPersistId: null });
    if (outcome === 'committed') expect(messageService.dismissError).toHaveBeenCalledExactlyOnceWith(SESSION_ID, 'first-row');
    else {
      expect(input.persistTurnErrorDeferred).not.toHaveBeenCalled();
      expect(messageService.dismissError).not.toHaveBeenCalled();
    }
  });

  it.each(['native', 'coordinator'] as const)('dismisses an unbound %s error through its Host recovery ID', async (source) => {
    Object.assign(window.electronAPI, { hostClientMode: true });
    const message = 'ordinary terminal error';
    const emit = (errorInstanceId: string) => onEvent?.({ sessionId: SESSION_ID,
      event: { type: 'error', source: 'claude-code', data: { isTerminal: true, message, errorInstanceId } } });
    onInputProjection?.({ ...projection(SESSION_ID, { error: message }),
      errorInstanceId: source === 'native' ? 'first' : undefined,
      tailRecovery: { id: 'first-recovery', action: 'dismiss' },
    });
    if (source === 'native') emit('first');
    expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({ error: message, errorPersistId: null });
    expect(input.persistTurnErrorDeferred).not.toHaveBeenCalled();
    const dismissal = makerChatStore.clearError(SESSION_ID);
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBeNull();
    await dismissal;
    expect(input.clearError).toHaveBeenCalledExactlyOnceWith(SESSION_ID, { expectedTailRecoveryId: 'first-recovery' });
    emit('second');
    onErrorPersisted?.({ sessionId: SESSION_ID, persistId: 'row-a', errorInstanceId: 'first' });
    await flushPromises();
    expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({ error: message, errorInstanceId: 'second', errorPersistId: null });
    expect(messageService.dismissError).not.toHaveBeenCalled();
  });

  it.each(['same session', 'new owner generation', 'reopened session'] as const)(
    'keeps a late Host receipt for the clicked error only in the %s',
    async (boundary) => {
      Object.assign(window.electronAPI, { hostClientMode: true });
      let resolveReceipt = (_id: string): void => {};
      input.persistTurnErrorDeferred.mockImplementationOnce(() => new Promise((resolve) => {
        resolveReceipt = resolve;
      }));
      emitGatewayProxyTokenFailure({
        isTerminal: true, reason: 'gateway-proxy-token-invalid',
        message: LITELLM_INVALID_PROXY_TOKEN, errorInstanceId: 'first',
      });
      expect(input.persistTurnErrorDeferred).toHaveBeenCalledTimes(1);
      expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({ errorInstanceId: 'first', errorPersistId: null });

      const dismissed = makerChatStore.clearError(SESSION_ID);
      expect(makerChatStore.getSnapshot(SESSION_ID).error).toBeNull();
      await flushPromises();
      if (boundary === 'new owner generation') setDataOwnerGeneration('owner-a', 2);
      if (boundary === 'reopened session') makerChatStore.purgeSession(SESSION_ID);
      onInputProjection?.({ ...projection(SESSION_ID, { error: LITELLM_INVALID_PROXY_TOKEN }), errorInstanceId: 'second' });

      resolveReceipt('row-a');
      await expect(dismissed).resolves.toBe(boundary === 'same session');
      expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({ errorInstanceId: 'second', errorPersistId: null });
      if (boundary === 'same session') {
        expect(messageService.dismissError).toHaveBeenCalledExactlyOnceWith(SESSION_ID, 'row-a');
      } else {
        expect(messageService.dismissError).not.toHaveBeenCalled();
      }
    },
  );

  it.each(['replacement', 'replacement without recovery', 'accepted', 'same recovery', 'owner changed', 'session reopened'] as const)(
    'settles the in-flight receipt exactly once when a guarded Host dismissal is %s',
    async (outcome) => {
      Object.assign(window.electronAPI, { hostClientMode: true });
      const receipt = Promise.withResolvers<string>();
      input.persistTurnErrorDeferred.mockReturnValueOnce(receipt.promise);
      const error = LITELLM_INVALID_PROXY_TOKEN;
      emitGatewayProxyTokenFailure({
        isTerminal: true, reason: 'gateway-proxy-token-invalid', message: error, errorInstanceId: 'first',
      });
      const first = projection(SESSION_ID, { error, errorInstanceId: 'first',
        tailRecovery: { id: 'first-recovery', action: 'dismiss' } });
      const second = projection(SESSION_ID, { error, errorInstanceId: 'second',
        tailRecovery: { id: 'second-recovery', action: 'dismiss' } });
      onInputProjection?.(first);
      expect(input.persistTurnErrorDeferred).toHaveBeenCalledTimes(1);
      expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({
        errorInstanceId: 'first', errorPersistId: null, hostErrorTailRecoveryId: 'first-recovery',
      });
      const reply = outcome === 'accepted' ? projection(SESSION_ID) : outcome === 'same recovery' ? first :
        outcome === 'replacement without recovery' ? { ...second, tailRecovery: undefined } : second;
      input.clearError.mockResolvedValueOnce(reply);
      const dismissed = makerChatStore.clearError(SESSION_ID);
      await flushPromises();
      expect(input.clearError).toHaveBeenCalledExactlyOnceWith(SESSION_ID, { expectedTailRecoveryId: 'first-recovery' });
      expect(messageService.dismissError).not.toHaveBeenCalled();
      if (outcome === 'owner changed') setDataOwnerGeneration('owner-a', 2);
      if (outcome === 'session reopened') makerChatStore.purgeSession(SESSION_ID);
      if (outcome === 'owner changed' || outcome === 'session reopened') onInputProjection?.(second);

      receipt.resolve('row-a');
      const disposesOriginal = outcome === 'replacement' || outcome === 'replacement without recovery';
      await expect(dismissed).resolves.toBe(disposesOriginal);
      if (disposesOriginal) {
        expect(messageService.dismissError).toHaveBeenCalledExactlyOnceWith(SESSION_ID, 'row-a');
      } else {
        expect(messageService.dismissError).not.toHaveBeenCalled();
      }
      expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({
        errorInstanceId: reply.errorInstanceId, errorPersistId: null,
      });
    },
  );

  it('Host snapshots repair missed terminal events and keep the newest complete projection', () => {
    Object.assign(window.electronAPI, { hostClientMode: true });
    const version = (sequence: number) => ({ host: 'fixture', sequence });
    onEvent?.({ sessionId: SESSION_ID, event: { type: 'error', source: 'claude-code',
      data: { isTerminal: true, message: 'previous error', errorInstanceId: 'first', hostProjectionVersion: version(1) } } });
    const show = (sequence: number, instance: string, error: string, persistId: string) =>
      onInputProjection?.({ ...projection(SESSION_ID, { error }), errorInstanceId: instance,
        errorPersistId: persistId, hostProjectionVersion: version(sequence) });
    show(3, 'second', 'current error', 'row-b');
    show(2, 'first', 'previous error', 'row-a');
    expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({
      error: 'current error', errorInstanceId: 'second', errorPersistId: 'row-b',
    });
  });

  it('Host snapshots publish a queue pause without an error instance', () => {
    Object.assign(window.electronAPI, { hostClientMode: true });
    onInputProjection?.({ ...projection(SESSION_ID, { error: 'provider failed' }), errorInstanceId: 'first',
      errorPersistId: 'row-a', hostProjectionVersion: { host: 'fixture', sequence: 4 } });
    onInputProjection?.({ ...projection(SESSION_ID, { error: 'write failed', queuePaused: true }),
      hostProjectionVersion: { host: 'fixture', sequence: 5 } });
    expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({
      error: 'write failed', queuePaused: true, errorPersistId: null, errorInstanceId: undefined,
    });
  });

  it('keeps ACP quota attribution only for the matching Host error instance', () => {
    Object.assign(window.electronAPI, { hostClientMode: true });
    const message = 'Individual quota reached.';
    const providerId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const usageResetAt = 1_900_000_000_000;
    const version = (sequence: number) => ({ host: 'fixture', sequence });
    onEvent?.({ sessionId: SESSION_ID, event: { type: 'error',
      data: { isTerminal: true, message, reason: 'acp-usage-limit', providerId, usageResetAt,
        errorInstanceId: 'first', hostProjectionVersion: version(1) } } });
    onInputProjection?.({ ...projection(SESSION_ID, { error: message }), errorInstanceId: 'first',
      errorPersistId: 'row-a', hostProjectionVersion: version(2) });
    expect(makerChatStore.getLightSnapshot(SESSION_ID)).toMatchObject({
      errorReason: 'acp-usage-limit', errorSourceProviderId: providerId, usageLimitRecovery: { resetAtMs: usageResetAt },
    });
    onInputProjection?.({ ...projection(SESSION_ID, { error: message }), errorInstanceId: 'second',
      errorReason: 'acp-usage-limit', errorPersistId: 'row-b', hostProjectionVersion: version(3) });
    expect(makerChatStore.getLightSnapshot(SESSION_ID)).toMatchObject({
      errorSourceProviderId: undefined, usageLimitRecovery: { resetAtMs: null },
    });
  });

  it.each(['structured', 'relative'] as const)('retains the original %s ACP quota hint after a Device Link projection', (reset) => {
    Object.assign(window.electronAPI, { hostClientMode: true });
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    vi.setSystemTime(Date.UTC(2026, 11, 10, 12));
    const message = 'Individual quota reached. Try again in 1h';
    const reason = 'acp-usage-limit';
    const providerId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const errorInstanceId = 'remote-error';
    const resetAtMs = Date.now() + (reset === 'structured' ? 2 : 1) * 3_600_000;
    const expected = { errorSourceProviderId: providerId, usageLimitRecovery: { resetAtMs } };
    const send = (channel: string, payload: unknown) => onRemotePush?.({ deviceId: 'device-1', channel, payload });
    send('maker:event', { sessionId: SESSION_ID, event: { type: 'error', data: {
      isTerminal: true, message, reason, providerId, errorInstanceId,
      ...(reset === 'structured' ? { usageResetAt: resetAtMs } : {}),
    } } });
    expect(makerChatStore.getSnapshot(SESSION_ID).errorInstanceId).toBeUndefined();
    expect(makerChatStore.getLightSnapshot(SESSION_ID)).toMatchObject(expected);

    vi.setSystemTime(Date.now() + 15 * 60_000);
    send('maker:input:projection', { ...projection(SESSION_ID, { error: message, errorReason: reason }), errorInstanceId });
    expect(makerChatStore.getLightSnapshot(SESSION_ID)).toMatchObject(expected);
  });

  async function closeSameTextErrorBeforeItPersists(
    message: string,
    extra: Partial<AgentInputProjection> = {},
  ): Promise<void> {
    onInputProjection?.(projection(SESSION_ID, { ...extra, error: message }));
    onEvent?.({
      sessionId: SESSION_ID,
      persistId: 'err-persist-A',
      event: { type: 'error', source: 'claude-code', data: { isTerminal: true, message } },
    });
    onErrorPersisted?.({ sessionId: SESSION_ID, persistId: 'err-persist-A' });
    await reloadHistory([errorTailUserRow, persistedErrorRow('err-persist-A', message)]);

    onInputProjection?.(projection(SESSION_ID, { ...extra, error: message }));
    input.clearError.mockResolvedValueOnce(projection(SESSION_ID, extra));
    makerChatStore.clearError(SESSION_ID);
    await flushPromises();
    expect(messageService.dismissError).toHaveBeenCalledTimes(1);
    expect(messageService.dismissError).toHaveBeenCalledWith(SESSION_ID, 'err-persist-A');
  }
  function persistedRowsWithB(message: string, bExtra: Record<string, unknown> = {}): Message[] {
    return [
      errorTailUserRow,
      persistedErrorRow('err-persist-A', message, { dismissed: true }),
      persistedErrorRow('err-persist-B', message, bExtra, '2026-10-16T00:00:03.000Z'),
    ];
  }

  it('同文案的新错误落库前被关闭：落库信号到达后补标那一行，刷新后不再出现', async () => {
    const message = 'worker turn failed';
    await closeSameTextErrorBeforeItPersists(message);

    vi.mocked(messageService.list).mockResolvedValueOnce(persistedRowsWithB(message));
    onErrorPersisted?.({ sessionId: SESSION_ID, persistId: 'err-persist-B' });
    await flushPromises();
    await flushPromises();
    expect(messageService.dismissError).toHaveBeenCalledTimes(2);
    expect(messageService.dismissError).toHaveBeenLastCalledWith(SESSION_ID, 'err-persist-B');
    expect(makerChatStore.getSnapshot(SESSION_ID).disposedErrorPersistId).toBe('err-persist-B');

    await reloadHistory(persistedRowsWithB(message));
    const snapshot = makerChatStore.getSnapshot(SESSION_ID);
    expect(snapshot.error).toBeNull();
    expect(snapshot.messages.at(-1)?.clientId).toBe('err-persist-B');
    expect(snapshot.disposedErrorPersistId).toBe('err-persist-B');

    const listCalls = vi.mocked(messageService.list).mock.calls.length;
    onErrorPersisted?.({ sessionId: SESSION_ID, persistId: 'err-persist-C' });
    await flushPromises();
    expect(vi.mocked(messageService.list).mock.calls.length).toBe(listCalls);
    expect(messageService.dismissError).toHaveBeenCalledTimes(2);
  });

  it('关闭后同文案横幅被在途投影重新点亮：落库信号不绑定横幅，仍补标那一行', async () => {
    const message = 'worker turn failed';
    await closeSameTextErrorBeforeItPersists(message);
    onInputProjection?.(projection(SESSION_ID, { error: message }));
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBe(message);

    vi.mocked(messageService.list).mockResolvedValueOnce(persistedRowsWithB(message));
    onErrorPersisted?.({ sessionId: SESSION_ID, persistId: 'err-persist-B' });
    await flushPromises();
    await flushPromises();
    expect(makerChatStore.getSnapshot(SESSION_ID).errorPersistId).toBeNull();
    expect(messageService.dismissError).toHaveBeenCalledTimes(2);
    expect(messageService.dismissError).toHaveBeenLastCalledWith(SESSION_ID, 'err-persist-B');

    onInputProjection?.(projection(SESSION_ID));
    await reloadHistory(persistedRowsWithB(message));
    const snapshot = makerChatStore.getSnapshot(SESSION_ID);
    expect(snapshot.error).toBeNull();
    expect(snapshot.messages.at(-1)?.clientId).toBe('err-persist-B');
    expect(snapshot.disposedErrorPersistId).toBe('err-persist-B');
  });

  it.each([
    ['新一轮启动', () => emitStatus({ status: 'Running', isRunning: true })],
    [
      '投影带来文案不同的新错误',
      () => {
        onInputProjection?.(projection(SESSION_ID, { error: 'another failure' }));
        onInputProjection?.(projection(SESSION_ID));
      },
    ],
    [
      '队列出现新消息',
      () =>
        onInputProjection?.(
          projection(SESSION_ID, { pendingQueue: [activeTurnRecoveryItem('next', 'next-client')] }),
        ),
    ],
  ] as const)('关闭后%s，之后同文案的行落库不再补标', async (_label, invalidate) => {
    const message = 'worker turn failed';
    await closeSameTextErrorBeforeItPersists(message);

    invalidate();
    const listCalls = vi.mocked(messageService.list).mock.calls.length;
    onErrorPersisted?.({ sessionId: SESSION_ID, persistId: 'err-persist-B' });
    await flushPromises();
    await flushPromises();
    expect(vi.mocked(messageService.list).mock.calls.length).toBe(listCalls);
    expect(messageService.dismissError).toHaveBeenCalledTimes(1);
  });

  const heldQueue: Partial<AgentInputProjection> = {
    pendingQueue: [activeTurnRecoveryItem('held', 'held-client')],
    queuePaused: true,
  };
  it.each([
    [
      'sendMessage 被 beforeEnqueue 拒绝',
      {},
      () =>
        makerChatStore.sendMessage(
          SESSION_ID,
          'next',
          MODEL,
          EFFORT,
          PERMISSION_MODE,
          WORKING_DIR,
          undefined,
          undefined,
          { beforeEnqueue: async () => false },
        ),
    ],
    [
      'sendMessage 在已有暂停队列时被 beforeEnqueue 拒绝',
      heldQueue,
      () =>
        makerChatStore.sendMessage(
          SESSION_ID,
          'next',
          MODEL,
          EFFORT,
          PERMISSION_MODE,
          WORKING_DIR,
          undefined,
          undefined,
          { beforeEnqueue: async () => false },
        ),
    ],
    [
      'steerMessage 被在飞插话拒绝',
      {},
      () => {
        onInputProjection?.(projection(SESSION_ID, { steeringQueueClientIds: ['steer-in-flight'] }));
        return makerChatStore.steerMessage(
          SESSION_ID,
          'next',
          MODEL,
          EFFORT,
          PERMISSION_MODE,
          WORKING_DIR,
        );
      },
    ],
    [
      'steerMessage 被 beforeEnqueue 拒绝',
      {},
      () =>
        makerChatStore.steerMessage(
          SESSION_ID,
          'next',
          MODEL,
          EFFORT,
          PERMISSION_MODE,
          WORKING_DIR,
          undefined,
          undefined,
          { beforeEnqueue: async () => false },
        ),
    ],
    [
      'steerMessage 被主进程拒绝且未物化进队列',
      {},
      () => {
        input.steer.mockResolvedValueOnce(false);
        return makerChatStore.steerMessage(
          SESSION_ID,
          'next',
          MODEL,
          EFFORT,
          PERMISSION_MODE,
          WORKING_DIR,
        );
      },
    ],
  ] as const)('关闭后%s：意图保留，同文案的行落库后仍补标', async (_label, extra, send) => {
    const message = 'worker turn failed';
    await closeSameTextErrorBeforeItPersists(message, extra);

    await expect(send()).resolves.toBe(false);
    vi.mocked(messageService.list).mockResolvedValueOnce(persistedRowsWithB(message));
    onErrorPersisted?.({ sessionId: SESSION_ID, persistId: 'err-persist-B' });
    await flushPromises();
    await flushPromises();
    expect(messageService.dismissError).toHaveBeenCalledTimes(2);
    expect(messageService.dismissError).toHaveBeenLastCalledWith(SESSION_ID, 'err-persist-B');
  });

  it.each([
    [
      '发送被接受(直接派发、队列不增长)',
      () => {
        input.enqueue.mockResolvedValueOnce(projection(SESSION_ID));
        return makerChatStore.sendMessage(
          SESSION_ID,
          'next',
          MODEL,
          EFFORT,
          PERMISSION_MODE,
          WORKING_DIR,
        );
      },
    ],
    [
      '插话被主进程受理',
      () =>
        makerChatStore.steerMessage(SESSION_ID, 'next', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR),
    ],
  ] as const)('关闭后%s：意图作废，同文案的行落库不再补标', async (_label, send) => {
    const message = 'worker turn failed';
    await closeSameTextErrorBeforeItPersists(message);

    await expect(send()).resolves.toBe(true);
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue).toHaveLength(0);

    const listCalls = vi.mocked(messageService.list).mock.calls.length;
    onErrorPersisted?.({ sessionId: SESSION_ID, persistId: 'err-persist-B' });
    await flushPromises();
    await flushPromises();
    expect(vi.mocked(messageService.list).mock.calls.length).toBe(listCalls);
    expect(messageService.dismissError).toHaveBeenCalledTimes(1);
  });

  it('does not treat a custom LiteLLM provider token error as Cindy credentials', async () => {
    onInputProjection?.(
      projection(SESSION_ID, {
        error: LITELLM_INVALID_PROXY_TOKEN,
        recovery: {
          kind: 'active-turn',
          item: activeTurnRecoveryItem('hello custom gateway', 'custom-client', 'custom-litellm'),
        },
        errorRetryText: 'retry:custom-client',
      }),
    );

    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: { isTerminal: true, message: LITELLM_INVALID_PROXY_TOKEN },
      },
    });
    await flushPromises();

    expect(window.electronAPI.modelAccess.retry).not.toHaveBeenCalled();
    expect(input.retryLastError).not.toHaveBeenCalled();
    expect(input.persistTurnErrorDeferred).not.toHaveBeenCalled();
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toContain('LiteLLM_VerificationTokenTable');
  });

  it('does not guess Cindy credentials when queued createOpts omitted providerId', async () => {
    vi.mocked(sessionService.get).mockResolvedValue({
      agentKind: 'claude-code',
      remoteHostId: null,
      providerId: 'custom-litellm',
      sdkSessionId: null,
      fastMode: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
      workingDir: WORKING_DIR,
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERMISSION_MODE,
    } as unknown as Awaited<ReturnType<typeof sessionService.get>>);
    const omittedProviderItem = activeTurnRecoveryItem('hello omitted provider', 'omit-client');
    delete omittedProviderItem.createOpts.providerId;
    onInputProjection?.(
      projection(SESSION_ID, {
        error: LITELLM_INVALID_PROXY_TOKEN,
        recovery: {
          kind: 'active-turn',
          item: omittedProviderItem,
        },
        errorRetryText: 'retry:omit-client',
      }),
    );

    emitGatewayProxyTokenFailure({
      isTerminal: true,
      message: LITELLM_INVALID_PROXY_TOKEN,
    });
    await flushPromises();

    expect(window.electronAPI.modelAccess.retry).not.toHaveBeenCalled();
    expect(input.retryLastError).not.toHaveBeenCalled();
    expect(input.persistTurnErrorDeferred).toHaveBeenCalledOnce();
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toContain('LiteLLM_VerificationTokenTable');
  });

  it('waits for the failed turn done before refreshing Cindy credentials', async () => {
    onInputProjection?.(
      projection(SESSION_ID, {
        error: LITELLM_INVALID_PROXY_TOKEN,
        recovery: { kind: 'active-turn', item: activeTurnRecoveryItem() },
        errorRetryText: 'retry:user-client',
      }),
    );

    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'codex',
        data: {
          isTerminal: true,
          reason: 'gateway-proxy-token-invalid',
          message: LITELLM_INVALID_PROXY_TOKEN,
        },
      },
    });
    await flushPromises();
    expect(window.electronAPI.modelAccess.retry).not.toHaveBeenCalled();

    onEvent?.({
      sessionId: SESSION_ID,
      event: { type: 'done', source: 'codex', data: { is_error: true } },
    });
    await flushPromises();

    expect(window.electronAPI.modelAccess.retry).toHaveBeenCalledOnce();
    expect(input.retryLastError).toHaveBeenCalledOnce();
  });

  it('fails closed instead of guessing a retry target when active-turn recovery is missing', async () => {
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: {
          isTerminal: true,
          reason: 'gateway-proxy-token-invalid',
          message: LITELLM_INVALID_PROXY_TOKEN,
        },
      },
    });
    await flushPromises();

    expect(window.electronAPI.modelAccess.retry).not.toHaveBeenCalled();
    expect(input.retryLastError).not.toHaveBeenCalled();
    expect(input.persistTurnErrorDeferred).toHaveBeenCalledWith(
      SESSION_ID,
      expect.objectContaining({ reason: 'gateway-proxy-token-invalid' }),
      null,
    );
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toContain('LiteLLM_VerificationTokenTable');
  });

  it('does not refresh local credentials for a device-link forwarded gateway error', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    onRemotePush?.({
      deviceId: 'device-1',
      channel: 'maker:input:projection',
      payload: projection(SESSION_ID, {
        error: LITELLM_INVALID_PROXY_TOKEN,
        recovery: { kind: 'active-turn', item: activeTurnRecoveryItem() },
        errorRetryText: 'retry:user-client',
      }),
    });
    onRemotePush?.({
      deviceId: 'device-1',
      channel: 'maker:event',
      payload: {
        sessionId: SESSION_ID,
        event: {
          type: 'error',
          source: 'claude-code',
          data: {
            isTerminal: true,
            reason: 'gateway-proxy-token-invalid',
            message: LITELLM_INVALID_PROXY_TOKEN,
          },
        },
      },
    });
    await flushPromises();

    expect(window.electronAPI.modelAccess.retry).not.toHaveBeenCalled();
    expect(input.retryLastError).not.toHaveBeenCalled();
    expect(input.persistTurnErrorDeferred).not.toHaveBeenCalled();
  });

  it('does not re-fetch credentials for a generic 401', async () => {
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: { isTerminal: true, errorStatus: 401, message: 'Authorization: [REDACTED]' },
      },
    });
    await flushPromises();

    expect(window.electronAPI.modelAccess.retry).not.toHaveBeenCalled();
    expect(window.electronAPI.modelAccess.rotate).not.toHaveBeenCalled();
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBe(
      'Authorization: [REDACTED] (HTTP 401)',
    );
  });

  it('does not run the legacy remote auth retry path for Codex auth errors', async () => {
    vi.mocked(sessionService.get).mockResolvedValue({
      agentKind: 'codex',
      remoteHostId: 'remote-host',
      sdkSessionId: null,
      fastMode: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
      workingDir: WORKING_DIR,
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERMISSION_MODE,
    } as unknown as Awaited<ReturnType<typeof sessionService.get>>);
    makerChatStore.ensureInitialMessages(SESSION_ID);
    await flushPromises();
    emitDbMessageCreated({
      id: 'user-row',
      clientId: 'user-client',
      role: 'user',
      content: 'show sync auth',
      createdAt: '2026-01-01T00:00:01.000Z',
    });

    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'codex',
        data: { errorStatus: 401, message: 'Authorization: [REDACTED]' },
        agentMeta: null,
      },
    });
    await flushPromises();

    expect(window.electronAPI.safeStorageRead).not.toHaveBeenCalled();
    expect(window.electronAPI.maker.closeSession).not.toHaveBeenCalled();
    expect(input.enqueue).not.toHaveBeenCalled();
    expect(input.persistTurnErrorDeferred).not.toHaveBeenCalled();
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBe(
      'Authorization: [REDACTED] (HTTP 401)',
    );
  });

  it('logs the Claude exit diagnostic without logging the preceding user message', async () => {
    makerChatStore.ensureInitialMessages(SESSION_ID);
    await flushPromises();
    emitDbMessageCreated({
      id: 'private-user-row', clientId: 'private-user-client', role: 'user',
      content: 'private prompt sentinel', createdAt: '2026-01-01T00:00:01.000Z',
    });
    const message = 'Claude Code process exited (exit code: 1, last event: message_delta). Cause unknown.';
    onEvent?.({ sessionId: SESSION_ID, event: {
      type: 'error', source: 'claude-code',
      data: { reason: 'sdk_stream_crashed', sdkError: 'unknown', message, isTerminal: true },
    } });
    await flushPromises();
    expect(errorBannerLog).toHaveBeenCalledWith('SDK error surfaced to user', expect.stringContaining(message));
    expect(JSON.stringify(errorBannerLog.mock.lastCall)).not.toContain('private prompt sentinel');
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBe(message);
  });

  it.each([
    { ownsRemoteAuthRetry: false, data: { sdkError: 'authentication_failed', message: '401 expired' } },
    { ownsRemoteAuthRetry: true, data: {
      sdkError: 'unknown', message: 'Claude Code process exited (pid: 14012, last request ID: req_401). Cause unknown.',
      processExit: { pid: 14012, lastRequestId: 'req_401', exitCode: 1 },
    } },
  ])('avoids remote auth retry for $data.message with retry ownership $ownsRemoteAuthRetry', async ({ ownsRemoteAuthRetry, data }) => {
    makerChatStore.__teardownGlobalListeners();
    makerChatStore.initGlobalListeners({ ownsRemoteAuthRetry });
    vi.mocked(sessionService.get).mockResolvedValue({
      agentKind: 'cc',
      remoteHostId: 'remote-host',
      sdkSessionId: null,
      fastMode: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
      workingDir: WORKING_DIR,
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERMISSION_MODE,
    } as unknown as Awaited<ReturnType<typeof sessionService.get>>);
    makerChatStore.ensureInitialMessages(SESSION_ID);
    await flushPromises();
    emitDbMessageCreated({
      id: 'user-row',
      clientId: 'user-client',
      role: 'user',
      content: 'retry only in primary renderer',
      createdAt: '2026-01-01T00:00:01.000Z',
    });

    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data,
        agentMeta: { sdkSessionId: 'sdk-1' },
      },
    });
    await flushPromises();

    expect(window.electronAPI.safeStorageRead).not.toHaveBeenCalled();
    expect(window.electronAPI.maker.closeSession).not.toHaveBeenCalled();
    expect(input.enqueue).not.toHaveBeenCalled();
    expect(input.persistTurnErrorDeferred).not.toHaveBeenCalled();
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBe(data.message);
  });

  it('persists the original remote auth error when retry enqueue rejects asynchronously', async () => {
    vi.mocked(sessionService.get).mockResolvedValue({
      agentKind: 'cc',
      remoteHostId: 'remote-host',
      sdkSessionId: null,
      fastMode: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
      workingDir: WORKING_DIR,
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERMISSION_MODE,
    } as unknown as Awaited<ReturnType<typeof sessionService.get>>);
    makerChatStore.ensureInitialMessages(SESSION_ID);
    await flushPromises();
    emitDbMessageCreated({
      id: 'user-row',
      clientId: 'user-client',
      role: 'user',
      content: 'retry me',
      createdAt: '2026-01-01T00:00:01.000Z',
    });
    input.enqueue.mockRejectedValueOnce(new Error('remote went offline'));

    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: { errorStatus: 401, message: 'Authorization: [REDACTED]' },
        agentMeta: { sdkSessionId: 'sdk-1' },
      },
    });
    await flushPromises();
    await vi.advanceTimersByTimeAsync(1500);
    await flushPromises();

    expect(input.persistTurnErrorDeferred).toHaveBeenCalledWith(
      SESSION_ID,
      { errorStatus: 401, message: 'Authorization: [REDACTED]' },
      { sdkSessionId: 'sdk-1' },
    );
  });

  it('persists the original remote auth error when an accepted retry returns a projection error', async () => {
    vi.mocked(sessionService.get).mockResolvedValue({
      agentKind: 'cc',
      remoteHostId: 'remote-host',
      sdkSessionId: null,
      fastMode: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
      workingDir: WORKING_DIR,
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERMISSION_MODE,
    } as unknown as Awaited<ReturnType<typeof sessionService.get>>);
    makerChatStore.ensureInitialMessages(SESSION_ID);
    await flushPromises();
    emitDbMessageCreated({
      id: 'user-row',
      clientId: 'user-client',
      role: 'user',
      content: 'retry me',
      createdAt: '2026-01-01T00:00:01.000Z',
    });
    input.enqueue.mockImplementationOnce(async (sessionId: string, item: AgentInputQueuedMessage) =>
      projection(sessionId, {
        pendingQueue: [item],
        error: 'remote went offline',
        errorRetryText: 'retry me',
      }),
    );

    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: { sdkError: 'authentication_failed', message: '401 expired' },
        agentMeta: { sdkSessionId: 'sdk-1' },
      },
    });
    await flushPromises();
    await vi.advanceTimersByTimeAsync(1500);
    await flushPromises();

    expect(input.persistTurnErrorDeferred).toHaveBeenCalledWith(
      SESSION_ID,
      { sdkError: 'authentication_failed', message: '401 expired' },
      { sdkSessionId: 'sdk-1' },
    );
  });

  it('preserves semantic references, paste and slash metadata when retrying remote authentication', async () => {
    const agentReferences = [
      {
        kind: 'session' as const,
        start: 0,
        end: 5,
        href: 'cindy://session/source',
        sessionId: 'source',
      },
    ];
    vi.mocked(sessionService.get).mockResolvedValue({
      agentKind: 'cc',
      remoteHostId: 'remote-host',
      sdkSessionId: null,
      fastMode: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
      workingDir: WORKING_DIR,
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERMISSION_MODE,
    } as unknown as Awaited<ReturnType<typeof sessionService.get>>);
    makerChatStore.ensureInitialMessages(SESSION_ID);
    await flushPromises();
    input.enqueue.mockImplementationOnce(async (sessionId: string) => projection(sessionId));
    await makerChatStore.sendMessage(
      SESSION_ID,
      'retry metadata',
      MODEL,
      EFFORT,
      PERMISSION_MODE,
      WORKING_DIR,
      undefined,
      undefined,
      {
        agentReferences,
        pastedTextRanges: [{ start: 0, end: 5, display: 'retry' }],
        slashCommandRanges: [],
      },
    );
    input.enqueue.mockClear();

    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'error',
        source: 'claude-code',
        data: { sdkError: 'authentication_failed', message: '401 expired' },
      },
    });
    await flushPromises();
    await vi.advanceTimersByTimeAsync(1500);
    await flushPromises();

    const retried = input.enqueue.mock.calls[0]?.[1];
    expect(retried?.chatMessage.agentReferences).toEqual(agentReferences);
    expect(retried?.chatMessage.pastedTextRanges).toEqual([{ start: 0, end: 5, display: 'retry' }]);
    expect(retried?.chatMessage.slashCommandRanges).toEqual([]);
  });

  it('restores semantic reference metadata from persisted user messages', () => {
    const agentReferences = [
      {
        kind: 'message' as const,
        start: 4,
        end: 44,
        href: 'cindy://session/source?message=message-1',
        sessionId: 'source',
        messageClientId: 'message-1',
        text: 'referenced body',
      },
    ];
    const [mapped] = makerChatStore.__mapServerMessagesForTest([
      {
        id: 'row-user-reference',
        clientId: 'user-reference',
        sessionId: SESSION_ID,
        role: 'user',
        content: JSON.stringify({
          text: 'see cindy://session/source?message=message-1',
          agentReferences,
        }),
        toolUseId: null,
        agentMeta: null,
        createdAt: '2026-07-24T00:00:00.000Z',
      } satisfies Message,
    ]);

    expect(mapped).toEqual(
      expect.objectContaining({
        content: 'see cindy://session/source?message=message-1',
        agentReferences,
      }),
    );
  });

  it('uses the main projection to preserve a pre-dispatch message in the queue', async () => {
    makerChatStore.sendMessage(SESSION_ID, 'queued', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR);
    await flushPromises();

    const snap = makerChatStore.getSnapshot(SESSION_ID);
    expect(input.enqueue).toHaveBeenCalledTimes(1);
    expect(snap.pendingQueue).toHaveLength(1);
    expect(snap.pendingQueue[0]?.text).toBe('queued');
    expect(snap.messages.some((m) => m.role === 'user' && m.content === 'queued')).toBe(false);
  });

  it.each(['sendMessage', 'steerMessage'] as const)('correlates voice input through %s without serializing the renderer callback', async (method) => {
    const created = vi.fn<(id: string) => void>();
    await expect(makerChatStore[method](SESSION_ID, 'spoken sentence', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR,
      undefined, undefined, { onInputCreated: created, beforeEnqueue: async () => true, slashCommandRanges: [] })).resolves.toBe(true);
    expect(created).toHaveBeenCalledOnce();
    const transport = method === 'sendMessage' ? input.enqueue : input.steer;
    expect(transport).toHaveBeenCalledWith(SESSION_ID, expect.objectContaining({
      clientId: created.mock.calls[0][0],
      chatMessage: expect.objectContaining({ clientId: created.mock.calls[0][0], content: 'spoken sentence', slashCommandRanges: [] }),
    }), expect.any(Object));
    expect(JSON.stringify(transport.mock.calls)).not.toContain('onInputCreated');
  });

  it.each(['sendMessage', 'steerMessage'] as const)('cancels a retired voice call before %s reaches the main queue', async (method) => {
    await expect(makerChatStore[method](SESSION_ID, 'cancelled speech', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR,
      undefined, undefined, { beforeEnqueue: async () => false })).resolves.toBe(false);
    expect(input.enqueue).not.toHaveBeenCalled(); expect(input.steer).not.toHaveBeenCalled();
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.some(m => m.content === 'cancelled speech')).toBe(false);
  });

  it('shows a local busy send before the enqueue projection settles', async () => {
    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID,
      status: 'running',
      tokenUsage: 0,
      contextTokens: 0,
      contextWindow: 0,
      isRunning: true,
    });
    let queued: AgentInputQueuedMessage | undefined;
    let resolveEnqueue!: (value: AgentInputProjection) => void;
    input.enqueue.mockImplementationOnce(
      async (_sessionId: string, item: AgentInputQueuedMessage) => {
        queued = item;
        return new Promise<AgentInputProjection>((resolve) => {
          resolveEnqueue = resolve;
        });
      },
    );

    const send = makerChatStore.sendMessage(
      SESSION_ID,
      'local busy message',
      MODEL,
      EFFORT,
      PERMISSION_MODE,
      WORKING_DIR,
    );
    await flushPromises();

    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue).toEqual([
      expect.objectContaining({ text: 'local busy message', isPendingEnqueue: true }),
    ]);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([]);

    resolveEnqueue(projection(SESSION_ID, { pendingQueue: queued ? [queued] : [] }));
    await expect(send).resolves.toBe(true);
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue).toEqual([
      expect.objectContaining({ text: 'local busy message' }),
    ]);
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue[0]?.isPendingEnqueue).toBeUndefined();
  });

  it('keeps a busy send visible when enqueue immediately dispatches and projects an empty queue', async () => {
    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID,
      status: 'running',
      tokenUsage: 0,
      contextTokens: 0,
      contextWindow: 0,
      isRunning: true,
    });
    let resolveEnqueue!: (value: AgentInputProjection) => void;
    input.enqueue.mockImplementationOnce(async () => new Promise<AgentInputProjection>((resolve) => {
      resolveEnqueue = resolve;
    }));

    const send = makerChatStore.sendMessage(
      SESSION_ID,
      'immediately dispatched message',
      MODEL,
      EFFORT,
      PERMISSION_MODE,
      WORKING_DIR,
    );
    await flushPromises();
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue).toHaveLength(1);

    resolveEnqueue(projection(SESSION_ID, { pendingQueue: [] }));
    await expect(send).resolves.toBe(true);
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue).toEqual([]);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({
        role: 'user',
        content: 'immediately dispatched message',
        isPendingPersist: true,
      }),
    ]);
  });

  it('removes a locally optimistic busy send when enqueue fails before acceptance', async () => {
    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID,
      status: 'running',
      tokenUsage: 0,
      contextTokens: 0,
      contextWindow: 0,
      isRunning: true,
    });
    input.enqueue.mockRejectedValueOnce(new Error('transport unavailable'));

    const send = makerChatStore.sendMessage(
      SESSION_ID,
      'failed busy message',
      MODEL,
      EFFORT,
      PERMISSION_MODE,
      WORKING_DIR,
    );
    await expect(send).resolves.toBe(false);
    const snapshot = makerChatStore.getSnapshot(SESSION_ID);
    expect(snapshot.pendingQueue.some((item) => item.text === 'failed busy message')).toBe(false);
    expect(snapshot.messages.some((item) => item.content === 'failed busy message')).toBe(false);
  });

  it('dedupes the main DB-created ack for optimistic user bubbles', async () => {
    input.enqueue.mockImplementationOnce(async (sessionId: string) => projection(sessionId));

    makerChatStore.sendMessage(SESSION_ID, 'accepted', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR);
    await flushPromises();

    const optimistic = makerChatStore
      .getSnapshot(SESSION_ID)
      .messages.find((m) => m.role === 'user' && m.content === 'accepted');
    expect(optimistic).toEqual(expect.objectContaining({ isPendingPersist: true }));

    onDbMessageCreated?.({
      sessionId: SESSION_ID,
      message: {
        clientId: optimistic?.clientId,
        role: 'user',
        content: 'accepted',
        createdAt: new Date().toISOString(),
      },
    });

    const messages = makerChatStore.getSnapshot(SESSION_ID).messages;
    expect(messages.filter((m) => m.role === 'user' && m.content === 'accepted')).toHaveLength(1);
  });

  it('soft eviction skips a left window that still holds an unconfirmed local bubble', async () => {
    input.enqueue.mockImplementationOnce(async (sessionId: string) => projection(sessionId));
    makerChatStore.sendMessage(SESSION_ID, 'unconfirmed', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR);
    await flushPromises();
    makerChatStore.enterView(SESSION_ID)();
    try {
      makerChatStore.__activeViewTest.setSoftEvictionBudget({ messages: 0, characters: 0 });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
        expect.objectContaining({ content: 'unconfirmed', isPendingPersist: true }),
      ]);
    } finally {
      makerChatStore.__activeViewTest.setSoftEvictionBudget(null);
    }
  });

  it('shows a device-link busy send before remote preflight and enqueue settle', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID,
      status: 'running',
      tokenUsage: 0,
      contextTokens: 0,
      contextWindow: 0,
      isRunning: true,
    });
    let resolvePreflight!: (value: boolean) => void;
    const preflight = new Promise<boolean>((resolve) => {
      resolvePreflight = resolve;
    });
    let resolveEnqueue!: (value: AgentInputProjection) => void;
    let queued: AgentInputQueuedMessage | undefined;
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:enqueue') {
        queued = args[1] as AgentInputQueuedMessage;
        return new Promise<AgentInputProjection>((resolve) => {
          resolveEnqueue = resolve;
        });
      }
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    const send = makerChatStore.sendMessage(
      SESSION_ID,
      'remote queued',
      MODEL,
      EFFORT,
      PERMISSION_MODE,
      WORKING_DIR,
      undefined,
      undefined,
      { beforeEnqueue: () => preflight },
    );
    await expect(send).resolves.toBe(true);

    expect(
      deviceLinkInvoke.mock.calls.some(([, channel]) => channel === 'maker:input:enqueue'),
    ).toBe(false);
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue).toEqual([
      expect.objectContaining({ text: 'remote queued', isPendingEnqueue: true }),
    ]);
    await expect(send).resolves.toBe(true);

    resolvePreflight(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(deviceLinkInvoke).toHaveBeenCalledWith(
      'device-1',
      'maker:input:enqueue',
      expect.any(Array),
    );
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue[0]).toEqual(
      expect.objectContaining({ isPendingEnqueue: true }),
    );

    resolveEnqueue(projection(SESSION_ID, { pendingQueue: queued ? [queued] : [] }));
    await flushPromises();
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue[0]).toEqual(
      expect.objectContaining({ text: 'remote queued' }),
    );
    expect(
      makerChatStore.getSnapshot(SESSION_ID).pendingQueue[0]?.isPendingEnqueue,
    ).toBeUndefined();
  });

  it('reuses a hydrated remote clear token for the first optimistic dispatch', async () => {
    const clearBoundaryMs = Date.parse('2026-08-03T00:00:00.000Z');
    let projectionProbes = 0;
    let enqueueOpts: unknown;
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:get-projection') {
        projectionProbes += 1;
        return projection(SESSION_ID, { clearBoundaryMs });
      }
      if (channel === 'maker:input:enqueue') {
        enqueueOpts = args[2];
        const item = args[1] as AgentInputQueuedMessage;
        return projection(SESSION_ID, { clearBoundaryMs, pendingQueue: [item] });
      }
      throw new Error(`unexpected remote channel: ${channel}`);
    });
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    onInputProjection?.(projection(SESSION_ID, { clearBoundaryMs }));
    projectionProbes = 0;
    deviceLinkInvoke.mockClear();

    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'probe before dispatch',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
      ),
    ).resolves.toBe(true);
    await flushPromises();

    expect(projectionProbes).toBe(0);
    expect(enqueueOpts).toEqual(
      expect.objectContaining({ expectedClearBoundaryMs: clearBoundaryMs }),
    );
  });

  it('keeps a probe alive when the remote clear is sealing, then retries it', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    let projectionProbes = 0;
    let enqueueCalls = 0;
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:get-projection') {
        projectionProbes += 1;
        if (projectionProbes === 1) {
          throw new Error('REMOTE_OPTIMISTIC_INPUT_CLEARED: session clear is still sealing');
        }
        return projection(SESSION_ID);
      }
      if (channel === 'maker:input:enqueue') {
        enqueueCalls += 1;
        return projection(SESSION_ID, { pendingQueue: [args[1] as AgentInputQueuedMessage] });
      }
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'retry after sealing',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
      ),
    ).resolves.toBe(true);
    await flushPromises();
    expect(enqueueCalls).toBe(0);

    onDeviceLinkStatusChanged?.({ status: 'online' });
    await vi.advanceTimersByTimeAsync(0);
    expect(projectionProbes).toBe(2);
    expect(enqueueCalls).toBe(1);
  });

  it('rejects a stale modern projection before it can overwrite the new clear epoch', () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    const clearBoundaryMs = Date.parse('2026-08-03T00:00:00.000Z');
    onInputProjection?.(
      projection(SESSION_ID, {
        clearBoundaryMs,
        error: 'current epoch error',
        queueInteractionLocks: ['current-lock'],
      }),
    );
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBe('current epoch error');

    onInputProjection?.(
      projection(SESSION_ID, {
        clearBoundaryMs: null,
        error: 'stale epoch error',
        queueInteractionLocks: ['stale-lock'],
      }),
    );

    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBe('current epoch error');
    expect(makerChatStore.getSnapshot(SESSION_ID).queueInteractionLocks).toEqual(['current-lock']);
  });

  it('accepts a source-tagged projection from the sticky origin after the mirror cache is cleared', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    let resolveProbe!: (value: AgentInputProjection) => void;
    const restore = vi.fn();
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel) => {
      if (channel === 'maker:input:get-projection') {
        return new Promise<AgentInputProjection>((resolve) => {
          resolveProbe = resolve;
        });
      }
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'sticky projection boundary',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
        undefined,
        undefined,
        { onRemoteOptimisticFailure: restore },
      ),
    ).resolves.toBe(true);
    await flushPromises();
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({ content: 'sticky projection boundary', isPendingPersist: true }),
    ]);

    remoteProjectsStore.clear();
    onRemotePush?.({
      deviceId: 'device-1',
      channel: 'maker:input:projection',
      payload: projection(SESSION_ID, { clearBoundaryMs: Date.parse('2026-08-03T00:01:00.000Z') }),
    });

    expect(restore).toHaveBeenCalledWith(expect.any(String), undefined);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(0);

    resolveProbe(projection(SESSION_ID));
    await flushPromises();
  });

  it('uses the displayed first message identity in both the timeline and the remote enqueue', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    const identity = { clientId: 'creation-preview-input', createdAt: '2026-11-18T00:00:00.000Z' };
    let received: AgentInputQueuedMessage | undefined;
    deviceLinkInvoke.mockImplementation(async (_device, channel, args) => {
      if (channel === 'maker:input:enqueue') received = args[1] as AgentInputQueuedMessage;
      return projection(SESSION_ID);
    });
    expect(await makerChatStore.sendMessage(SESSION_ID, 'first message', MODEL, EFFORT, PERMISSION_MODE,
      WORKING_DIR, undefined, undefined, { firstMessageIdentity: identity })).toBe(true);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.filter(row => row.role === 'user'))
      .toMatchObject([{ ...identity, content: 'first message' }]);
    await flushPromises();
    expect(received).toMatchObject({ clientId: identity.clientId, chatMessage: identity });
  });

  it('accepts a second remote send while the first enqueue invoke is still unresolved', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID,
      status: 'running',
      tokenUsage: 0,
      contextTokens: 0,
      contextWindow: 0,
      isRunning: true,
    });
    const sentTexts: string[] = [];
    let resolveFirst!: (value: AgentInputProjection) => void;
    let firstQueued: AgentInputQueuedMessage | undefined;
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:enqueue') {
        const item = args[1] as AgentInputQueuedMessage;
        sentTexts.push(item.text);
        if (sentTexts.length === 1) {
          firstQueued = item;
          return new Promise<AgentInputProjection>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return projection(SESSION_ID, { pendingQueue: [item] });
      }
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'first pending',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
      ),
    ).resolves.toBe(true);
    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'second pending',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
      ),
    ).resolves.toBe(true);

    expect(sentTexts).toEqual(['first pending']);
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue).toEqual([
      expect.objectContaining({ text: 'first pending' }),
      expect.objectContaining({ text: 'second pending', isPendingEnqueue: true }),
    ]);

    resolveFirst(projection(SESSION_ID, { pendingQueue: firstQueued ? [firstQueued] : [] }));
    await vi.advanceTimersByTimeAsync(0);

    expect(sentTexts).toEqual(['first pending', 'second pending']);
  });

  it('continues the remote FIFO when a DB ack beats the first enqueue response', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID,
      status: 'running',
      tokenUsage: 0,
      contextTokens: 0,
      contextWindow: 0,
      isRunning: true,
    });
    const sentTexts: string[] = [];
    let resolveFirst!: (value: AgentInputProjection) => void;
    let firstQueued: AgentInputQueuedMessage | undefined;
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:enqueue') {
        const item = args[1] as AgentInputQueuedMessage;
        sentTexts.push(item.text);
        if (sentTexts.length === 1) {
          firstQueued = item;
          return new Promise<AgentInputProjection>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return projection(SESSION_ID, { pendingQueue: [item] });
      }
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'first pending',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
      ),
    ).resolves.toBe(true);
    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'second pending',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
      ),
    ).resolves.toBe(true);

    expect(sentTexts).toEqual(['first pending']);
    onDbMessageCreated?.({
      sessionId: SESSION_ID,
      message: {
        clientId: firstQueued?.clientId,
        role: 'user',
        content: 'first pending',
        createdAt: new Date().toISOString(),
      },
    });
    resolveFirst(projection(SESSION_ID));
    await vi.advanceTimersByTimeAsync(0);

    expect(sentTexts).toEqual(['first pending', 'second pending']);
  });

  it('does not let a detached pre-clear pump race a new optimistic send', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    let resolveFirst!: (value: AgentInputProjection) => void;
    let resolveSecondPreflight!: (value: boolean) => void;
    const secondPreflight = new Promise<boolean>((resolve) => {
      resolveSecondPreflight = resolve;
    });
    let secondPreflightCalls = 0;
    const sentTexts: string[] = [];
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:clear-session') return projection(SESSION_ID);
      if (channel === 'maker:close-session') return undefined;
      if (channel === 'maker:input:enqueue') {
        const item = args[1] as AgentInputQueuedMessage;
        sentTexts.push(item.text);
        if (item.text === 'before clear') {
          return new Promise<AgentInputProjection>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return projection(SESSION_ID, { pendingQueue: [item] });
      }
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'before clear',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
      ),
    ).resolves.toBe(true);
    await makerChatStore.clearSession(SESSION_ID);
    await flushPromises();

    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'after clear',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
        undefined,
        undefined,
        {
          beforeEnqueue: () => {
            secondPreflightCalls += 1;
            return secondPreflight;
          },
        },
      ),
    ).resolves.toBe(true);
    await flushPromises();
    expect(secondPreflightCalls).toBe(1);

    resolveFirst(projection(SESSION_ID));
    await flushPromises();
    expect(secondPreflightCalls).toBe(1);

    resolveSecondPreflight(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(sentTexts).toEqual(['before clear', 'after clear']);
  });

  it.each(['dispatch', 'withdraw', 'late withdrawal', 'missed withdrawal', 'Host history miss'] as const)('reconciles a remote queue head after %s', async (outcome) => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID,
      status: 'running',
      tokenUsage: 0,
      contextTokens: 0,
      contextWindow: 0,
      isRunning: true,
    });
    let queued: AgentInputQueuedMessage | undefined;
    let historyError: ReturnType<typeof extractIpcError> = null;
    const missedWithdrawal = outcome === 'missed withdrawal' || outcome === 'Host history miss';
    deviceLinkInvoke.mockImplementation(async (deviceId, channel, args) => {
      if (channel === 'maker:input:enqueue') {
        queued = args[1] as AgentInputQueuedMessage;
        return projection(SESSION_ID, { pendingQueue: [queued] });
      }
      if (channel === 'local-db:messages:around-client-id') {
        const deps = {
          getState: () => ({ disabledControlDeviceIds: [] }),
          invoke: async () => ({
            ok: false,
            error: {
              code: outcome === 'Host history miss' ? 'NOT_FOUND' : 'IPC_ERROR',
              message: '[NOT_FOUND] Message 不存在',
            },
          }),
        } as unknown as DeviceLinkIpcDeps;
        try {
          return await handleInvoke(deps, deviceId, channel, args);
        } catch (error) {
          const received = new Error(`Error invoking remote method: ${String(error)}`);
          historyError = extractIpcError(received);
          throw received;
        }
      }
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'settling remote',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
      ),
    ).resolves.toBe(true);
    const clientId = queued?.clientId;
    expect(clientId).toBeTruthy();

    if (outcome === 'late withdrawal') onInputProjection?.(projection(SESSION_ID));
    onInputProjection?.(projection(SESSION_ID, missedWithdrawal ? {
      queueSnapshot: { host: 'restarted', sequence: 1, dispatchClientId: null },
    } : outcome === 'dispatch' ? {} : {
      withdrawnQueueClientIds: [clientId!],
    }));
    if (missedWithdrawal) {
      vi.advanceTimersByTime(10_000);
      await flushPromises();
      expect(historyError).toEqual({ code: 'NOT_FOUND', message: 'Message 不存在' });
    }
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue).toHaveLength(0);
    if (outcome !== 'dispatch') {
      expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([]);
      return;
    }
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({ clientId, content: 'settling remote', isPendingPersist: true }),
    ]);

    emitDbMessageCreated({
      clientId: clientId!,
      role: 'user',
      content: 'settling remote',
      createdAt: '2026-08-02T00:00:00.000Z',
    });
    const messages = makerChatStore.getSnapshot(SESSION_ID).messages;
    expect(messages.filter((message) => message.clientId === clientId)).toHaveLength(1);
    expect(messages[0]?.isPendingPersist).toBeUndefined();
  });

  it.each(['echo', 'discard', 'clear'])('settles remote review after %s', async scenario => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    let clientId = '';
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    deviceLinkInvoke.mockImplementation(async (_, channel, args) => {
      if (channel === 'maker:input:clear-session') return projection(SESSION_ID);
      if (channel === 'maker:close-session') return undefined;
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      if (channel === 'maker:input:enqueue') {
        clientId = (args[1] as AgentInputQueuedMessage).clientId;
        if (scenario !== 'discard') {
          await pending;
          return projection(SESSION_ID);
        }
      }
      throw new Error('[DEVICE_LINK_INVOKE_TIMEOUT] reply lost');
    });
    const settled = vi.fn();
    let dispatch!: Promise<boolean>;
    void sendReviewMessage(true, receipt => {
      dispatch = makerChatStore.sendMessage(
        SESSION_ID, 'review', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR, undefined, undefined, receipt,
      );
      return dispatch;
    }).then(settled);
    expect(await dispatch).toBe(true);
    await flushPromises();
    expect(clientId).toBeTruthy();
    expect(settled).not.toHaveBeenCalled();
    if (scenario === 'echo') {
      emitDbMessageCreated({ clientId, role: 'user', content: 'review', createdAt: '2026-10-01T00:00:01Z' });
    } else if (scenario === 'discard') {
      const delivery = makerChatStore.getSnapshot(SESSION_ID).pendingQueue[0]?.remoteDelivery;
      expect(delivery?.state).toBe('unconfirmed');
      if (delivery?.state === 'unconfirmed') makerChatStore.discardRemotePendingMessage(SESSION_ID, clientId, delivery);
    } else {
      await makerChatStore.clearSession(SESSION_ID);
    }
    release();
    await flushPromises();
    expect(settled).toHaveBeenCalledWith(scenario === 'echo');
  });

  it('keeps a remote queued message visible when it dispatches behind a paused head', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID,
      status: 'running',
      tokenUsage: 0,
      contextTokens: 0,
      contextWindow: 0,
      isRunning: true,
    });
    const paused = { ...activeTurnRecoveryItem('paused first', 'paused-1'), held: true as const };
    onInputProjection?.(projection(SESSION_ID, {
      pendingQueue: [paused],
      queueHoldPerMessage: true,
    }));
    let queued: AgentInputQueuedMessage | undefined;
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:enqueue') {
        queued = args[1] as AgentInputQueuedMessage;
        return projection(SESSION_ID, {
          pendingQueue: [paused, queued],
          queueHoldPerMessage: true,
        });
      }
      if (channel === 'maker:input:get-projection') {
        return projection(SESSION_ID, {
          pendingQueue: [paused],
          queueHoldPerMessage: true,
        });
      }
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'dispatched behind paused',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
      ),
    ).resolves.toBe(true);
    const clientId = queued?.clientId;
    expect(clientId).toBeTruthy();

    onInputProjection?.(projection(SESSION_ID, {
      pendingQueue: [paused],
      queueHoldPerMessage: true,
    }));

    const snapshot = makerChatStore.getSnapshot(SESSION_ID);
    expect(snapshot.pendingQueue.map((item) => item.clientId)).toEqual(['paused-1']);
    expect(snapshot.messages).toEqual([
      expect.objectContaining({ clientId, content: 'dispatched behind paused', isPendingPersist: true }),
    ]);
  });

  it.each(['delete', 'structured miss', 'occupied projection', 'legacy miss', 'v1 retry', 'legacy history'] as const)(
    'keeps remote outbox FIFO and the original client ID on %s', async (scenario) => {
      remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
      const enqueued: AgentInputQueuedMessage[] = [];
      let wireMiss = false;
      let legacyEnvelope = false;
      const legacyRead = vi.fn();
      const makeProjection = () => projection(SESSION_ID, {
        ...(scenario === 'v1 retry' ? { inputDeliveryVersion: 1 } : {}),
        ...(scenario === 'occupied projection' && wireMiss && enqueued[0] ? {
          queueSnapshot: { host: 'host', sequence: 1, dispatchClientId: enqueued[0].clientId },
        } : {}),
      });
      deviceLinkInvoke.mockImplementation(async (device, channel, args, scheduling) => {
        if (channel === 'maker:input:get-projection') return makeProjection();
        if (channel === 'maker:input:enqueue') {
          enqueued.push(args[1] as AgentInputQueuedMessage);
          if (enqueued.length === 1) throw new Error('[DEVICE_LINK_INVOKE_TIMEOUT] enqueue reply lost');
          return makeProjection();
        }
        if (channel === 'local-db:messages:around-client-id') {
          if (!wireMiss) throw new Error('[DEVICE_LINK_INVOKE_TIMEOUT] lookup reply lost');
          const deps = {
            getState: () => ({ disabledControlDeviceIds: [] }),
            invoke: async () => ({ ok: false, error: {
              code: scenario === 'legacy history' ? 'CHANNEL_NOT_ALLOWED' : legacyEnvelope ? 'IPC_ERROR' : 'NOT_FOUND',
              message: scenario === 'legacy history' ? "channel 'local-db:messages:around-client-id' not allowed remotely" : '[NOT_FOUND] Message 不存在',
            } }),
          } as unknown as DeviceLinkIpcDeps;
          return handleInvoke(deps, device, channel, args, scheduling);
        }
        if (channel === 'local-db:messages:view') {
          legacyRead();
          if (scenario !== 'legacy history' || !wireMiss || !enqueued[0]) return null;
          const row = { id: 'stored-row', sessionId: SESSION_ID, clientId: enqueued[0].clientId,
            role: 'user', rowid: 1, content: 'first', createdAt: '2026-10-01T00:00:01.000Z' };
          return { version: 1, hasMore: true, nextCursor: 'older', items: [
            { type: 'messages', messages: [{ ...row, sessionId: 'other-task' }, row] },
          ] };
        }
        throw new Error(`unexpected remote channel: ${channel}`);
      });
      const send = (text: string) => makerChatStore.sendMessage(SESSION_ID, text, MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR);
      await send('first');
      await flushPromises();
      await send('second');
      await flushPromises();
      const id = enqueued[0]!.clientId;
      const draft = () => makerChatStore.getSnapshot(SESSION_ID).pendingQueue;
      if (scenario === 'v1 retry') {
        expect(enqueued.map(item => item.text)).toEqual(['first', 'first', 'second']);
        expect(enqueued[1]?.clientId).toBe(id);
        expect(enqueued[1]?.durableDelivery).toBe(true);
        expect(draft().some(row => row.clientId === id && row.remoteDelivery?.state === 'unconfirmed')).toBe(false);
        return;
      }
      expect(enqueued.map(item => item.text)).toEqual(['first']);
      expect(draft().map(row => row.remoteDelivery?.state)).toEqual(['unconfirmed', 'waiting']);

      if (scenario === 'delete') {
        makerChatStore.discardRemotePendingMessage(SESSION_ID, id, { state: 'unconfirmed' });
        expect(enqueued.map(item => item.text)).toEqual(['first']);
        const delivery = draft()[0]!.remoteDelivery!;
        expect(delivery.state).toBe('unconfirmed');
        if (delivery.state === 'unconfirmed') makerChatStore.discardRemotePendingMessage(SESSION_ID, id, delivery);
        await flushPromises();
        expect(enqueued.map(item => item.text)).toEqual(['first', 'second']);
        expect(draft().some(row => row.clientId === id)).toBe(false);
        emitDbMessageCreated({ clientId: id, role: 'user', content: 'first', createdAt: '2026-10-01T00:00:01.000Z' });
        expect(makerChatStore.getSnapshot(SESSION_ID).messages.filter(row => row.clientId === id)).toHaveLength(1);
        return;
      }

      const legacyReadsBeforeRecheck = legacyRead.mock.calls.length;
      wireMiss = true;
      legacyEnvelope = scenario === 'legacy miss';
      await makerChatStore.retryRemotePendingMessage(SESSION_ID, id);
      if (scenario === 'legacy history') {
        await flushPromises();
        expect(enqueued.map(item => item.text)).toEqual(['first', 'second']);
        expect(draft().some(row => row.clientId === id)).toBe(false);
        expect(makerChatStore.getSnapshot(SESSION_ID).messages.filter(row => row.clientId === id)).toHaveLength(1);
        return;
      }
      if (scenario === 'occupied projection' || scenario === 'legacy miss') {
        expect(draft()[0]?.remoteDelivery?.state).toBe('unconfirmed');
        expect(enqueued.map(item => item.text)).toEqual(['first']);
        expect(legacyRead).toHaveBeenCalledTimes(legacyReadsBeforeRecheck);
        return;
      }
      expect(draft().some(row => row.remoteDelivery?.state === 'failed')).toBe(false);
      await flushPromises();
      expect(enqueued.map(item => item.text)).toEqual(['first', 'first', 'second']);
      expect(enqueued[1]?.clientId).toBe(id);
      expect(legacyRead).toHaveBeenCalledTimes(legacyReadsBeforeRecheck);
    },
  );

  it('keeps an attached window composer pending until a definitive maintenance refusal', async () => {
    const reply = Promise.withResolvers<AgentInputProjection>();
    input.enqueue.mockReturnValueOnce(reply.promise);
    const send = makerChatStore.sendMessage(SESSION_ID, 'draft', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR);
    await flushPromises();
    expect(input.enqueue).toHaveBeenCalledTimes(1);
    reply.reject(new Error('Error invoking remote method: Error: [PRECONDITION_FAILED] MAINTENANCE_RETRY: retry later'));
    await expect(send).resolves.toBe(false);
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBe(i18n.t('newChat.remoteOutbox.maintenanceRetry'));
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue).toHaveLength(0);
  });

  it('restores a maintenance-refused composer beside later typing and only retries on another click', async () => {
    const drafts = await vi.importActual<typeof import('@/lib/composerDraftStore')>('@/lib/composerDraftStore');
    const result = Promise.withResolvers<void>();
    const refusal = new Error('[PRECONDITION_FAILED] MAINTENANCE_RETRY: retry later');
    const sent: string[] = [];
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    deviceLinkInvoke.mockImplementation(async (_device, channel, args) => {
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      if (channel !== 'maker:input:enqueue') throw new Error('unexpected channel ' + channel);
      const item = args[1] as AgentInputQueuedMessage;
      sent.push(item.text);
      if (sent.length === 1) { await result.promise; throw refusal; }
      return projection(SESSION_ID, { pendingQueue: [item] });
    });
    const file: AttachedFile = { id: 'kept', name: 'draft.txt', category: 'text', path: '', ext: '.txt', size: 5, mimeType: 'text/plain' };
    let later = '';
    const restored = vi.fn((clientId: string) => drafts.restoreRemoteOptimisticDraft(SESSION_ID,
      { clientId, text: drafts.plainTextToTiptapDoc('first'), attachments: [file], browserComments: [] },
      { text: drafts.plainTextToTiptapDoc(later), attachments: [], browserComments: [] }));
    await makerChatStore.sendMessage(SESSION_ID, 'first', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR,
      [file], undefined, { onRemoteOptimisticFailure: restored });
    later = 'still typing';
    result.resolve();
    await flushPromises();
    expect(restored).toHaveBeenCalledTimes(1);
    const draft = restored.mock.results[0]!.value;
    expect(JSON.stringify(draft.text)).toContain('first');
    expect(JSON.stringify(draft.text)).toContain('still typing');
    expect(draft.attachments).toEqual([file]);
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBe(i18n.t('newChat.remoteOutbox.maintenanceRetry'));
    expect(sent).toEqual(['first']);
    await makerChatStore.sendMessage(SESSION_ID, 'manual retry', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR);
    await flushPromises();
    expect(sent).toEqual(['first', 'manual retry']);
  });

  it.each([
    ['session is not active', { state: 'failed', refusal: 'taskInactive' }],
    ['[PERMISSION_DENIED] Plugin engine input requires the Worker Lead computer', { state: 'failed', refusal: 'pluginEngineLeadOnly' }],
    ['[PERMISSION_DENIED] The Host refused this window', { state: 'unconfirmed' }],
  ] as const)('keeps the next remote message waiting after %s', async (reason, expected) => {
    const sent: string[] = [];
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    deviceLinkInvoke.mockImplementation(async (_device, channel, args) => {
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      if (channel === 'maker:input:enqueue') {
        const text = (args[1] as AgentInputQueuedMessage).text;
        sent.push(text);
        if (text === 'first') throw new Error(`Error invoking remote method 'device-link:invoke': Error: ${reason}`);
        return projection(SESSION_ID);
      }
      throw new Error(`unexpected remote channel: ${channel}`);
    });
    const send = (text: string) => makerChatStore.sendMessage(SESSION_ID, text, MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR);
    await send('first');
    await flushPromises();
    await send('second');
    const [head, tail] = makerChatStore.getSnapshot(SESSION_ID).pendingQueue;
    expect(head?.remoteDelivery).toEqual(expected);
    expect(tail?.remoteDelivery).toEqual({ state: 'waiting' });
    expect(sent).toEqual(['first']);
  });

  it('sends a plugin engine message to another computer as claude-code and keeps acp for this computer', async () => {
    const sent: AgentInputQueuedMessage[] = [];
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    makerChatStore.mirrorSessionFields(SESSION_ID, { agentKind: 'acp' });
    deviceLinkInvoke.mockImplementation(async (_device, channel, args) => {
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      if (channel !== 'maker:input:enqueue') throw new Error(`unexpected remote channel: ${channel}`);
      const item = args[1] as AgentInputQueuedMessage;
      sent.push(item);
      return projection(SESSION_ID, { pendingQueue: [item] });
    });
    await makerChatStore.sendMessage(SESSION_ID, 'remote plugin', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR);
    await flushPromises();
    expect(sent.map(item => item.createOpts.agentKind)).toEqual(['claude-code']);
    expect(makerChatStore.getSnapshot(SESSION_ID).agentKind).toBe('acp');

    const localSessionId = 'local-plugin-engine-task';
    try {
      makerChatStore.mirrorSessionFields(localSessionId, { agentKind: 'acp' });
      await makerChatStore.sendMessage(localSessionId, 'local plugin', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR);
      await flushPromises();
      expect(input.enqueue.mock.calls.filter(([sessionId]) => sessionId === localSessionId)
        .map(([, item]) => item.createOpts.agentKind)).toEqual(['acp']);
    } finally {
      makerChatStore.purgeSession(localSessionId);
    }
  });

  describe('a plugin engine message refused before the other computer accepts it', () => {
    const PLUGIN_REFUSAL = "Error invoking remote method 'device-link:invoke': Error: [PERMISSION_DENIED] Plugin engine input requires the Worker Lead computer";
    let refuse = true;
    let attempts: string[] = [];
    let accepted: string[] = [];
    const send = (text: string) => makerChatStore.sendMessage(SESSION_ID, text, MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR);
    const pending = () => makerChatStore.getSnapshot(SESSION_ID).pendingQueue;
    const proofReads = () => deviceLinkInvoke.mock.calls.filter(([, channel, args]) =>
      channel === 'local-db:messages:around-client-id' || channel === 'local-db:messages:view'
      || (channel === 'maker:input:get-projection' && JSON.stringify(args).includes('deliveryClientIds')));
    const savedRecord = (clientId: string) => vi.mocked(window.electronAPI!.remoteOutbox!.upsert).mock.calls
      .map(([record]) => record as DesktopRemoteOutboxMessageRecord)
      .filter(record => record.kind === 'message' && record.clientId === clientId).at(-1);

    beforeEach(() => {
      refuse = true;
      attempts = [];
      accepted = [];
      remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
      deviceLinkInvoke.mockImplementation(async (_device, channel, args) => {
        if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
        if (channel !== 'maker:input:enqueue') throw new Error(`unexpected remote channel: ${channel}`);
        const item = args[1] as AgentInputQueuedMessage;
        attempts.push(item.text);
        if (refuse && item.text === 'first') throw new Error(PLUGIN_REFUSAL);
        if (!accepted.includes(item.clientId)) accepted.push(item.clientId);
        return projection(SESSION_ID);
      });
    });

    it('shows the reason at once without waiting for a delivery receipt and keeps it unsent on disk', async () => {
      await send('first');
      await flushPromises();
      await send('second');
      await flushPromises();
      const [head, tail] = pending();
      expect(head?.remoteDelivery).toEqual({ state: 'failed', refusal: 'pluginEngineLeadOnly' });
      expect(tail?.remoteDelivery).toEqual({ state: 'waiting' });
      expect(attempts).toEqual(['first']);
      expect(proofReads()).toEqual([]);
      expect(savedRecord(head!.clientId)).toMatchObject({ state: 'queued', needsDeliveryProof: false });
    });

    it.each(['retry', 'delete'] as const)('lets the later message go after the user chooses %s, delivering each message once', async action => {
      await send('first');
      await flushPromises();
      await send('second');
      await flushPromises();
      const [head, tail] = pending();
      refuse = false;
      if (action === 'retry') await makerChatStore.retryRemotePendingMessage(SESSION_ID, head!.clientId);
      else makerChatStore.discardRemotePendingMessage(SESSION_ID, head!.clientId, head!.remoteDelivery as { state: 'failed' });
      await flushPromises();
      expect(attempts).toEqual(action === 'retry' ? ['first', 'first', 'second'] : ['first', 'second']);
      expect(accepted).toEqual(action === 'retry' ? [head!.clientId, tail!.clientId] : [tail!.clientId]);
      expect(pending().some(row => row.remoteDelivery)).toBe(false);
      expect(proofReads()).toEqual([]);
    });

    it('sends the refused message once more after a restart instead of asking to confirm delivery', async () => {
      await send('first');
      await flushPromises();
      const [head] = pending();
      const saved = savedRecord(head!.clientId)!;
      refuse = false;
      makerChatStore.purgeSession(SESSION_ID);
      makerChatStore.rehydratePersistedRemoteOptimisticSend(saved);
      onDeviceLinkStatusChanged?.({ status: 'online' });
      await vi.advanceTimersByTimeAsync(0);
      expect(attempts).toEqual(['first', 'first']);
      expect(accepted).toEqual([head!.clientId]);
      expect(pending().some(row => row.remoteDelivery?.state === 'unconfirmed')).toBe(false);
      expect(proofReads()).toEqual([]);
    });

    it('still asks for a receipt after another permission error', async () => {
      deviceLinkInvoke.mockImplementation(async (_device, channel) => {
        if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
        if (channel === 'maker:input:enqueue') throw new Error("Error invoking remote method 'device-link:invoke': Error: [PERMISSION_DENIED] Access revoked");
        throw new Error(`unexpected remote channel: ${channel}`);
      });
      await send('first');
      await flushPromises();
      expect(pending()[0]?.remoteDelivery).toEqual({ state: 'unconfirmed' });
      expect(savedRecord(pending()[0]!.clientId)).toMatchObject({ state: 'confirming', needsDeliveryProof: true });
    });
  });

  it('shows the existing localized explanation for another pre-accept refusal', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    deviceLinkInvoke.mockImplementation(async (_device, channel) => {
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      if (channel === 'maker:input:enqueue') throw new Error('[REMOTE_DISABLED] control is closed');
      throw new Error(`unexpected remote channel: ${channel}`);
    });
    await makerChatStore.sendMessage(SESSION_ID, 'first', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR);
    await flushPromises();
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue[0]?.remoteDelivery)
      .toEqual({ state: 'failed', refusal: 'other' });
  });

  it('refreshes the queue after a restart even with a pre-restart read in flight', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    const item = activeTurnRecoveryItem('queued', 'q');
    const old = projection(SESSION_ID, { pendingQueue: [item], queueSnapshot: { host: 'old', sequence: 1 } });
    const current = projection(SESSION_ID, { queueSnapshot: { host: 'new', sequence: 1 } });
    const reads: Array<(value: AgentInputProjection) => void> = [];
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel) => {
      if (channel === 'maker:input:get-projection') return new Promise<AgentInputProjection>(resolve => reads.push(resolve));
      return [];
    });
    onInputProjection?.(old);
    makerChatStore.ensureInitialMessages(SESSION_ID);
    await flushPromises();
    expect(reads).toHaveLength(1);
    onInputProjection?.(current);
    onInputProjection?.(current);
    await flushPromises();
    expect(reads).toHaveLength(2);
    reads[1](current);
    await flushPromises();
    reads[0]({ ...old, queueSnapshot: { host: 'old', sequence: 2 } });
    await flushPromises();
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue).toEqual([]);
  });

  it.each(['retry', 'withdraw'] as const)('routes a Worker queue-head %s to its execution device', async action => {
    remoteProjectsStore.pinSessionOrigin('windows-worker', SESSION_ID);
    const head = activeTurnRecoveryItem('A', 'a');
    const next = activeTurnRecoveryItem('B', 'b');
    onInputProjection?.(projection(SESSION_ID, {
      pendingQueue: [head, next], recovery: { kind: 'queue-head', clientId: head.clientId },
    }));
    deviceLinkInvoke.mockResolvedValue(projection(SESSION_ID, { pendingQueue: [next] }));
    if (action === 'retry') await makerChatStore.retryLastError(SESSION_ID);
    else await makerChatStore.removeFromQueue(SESSION_ID, head.clientId);
    const channel = action === 'retry' ? 'maker:input:retry-last-error' : 'maker:input:remove';
    expect(deviceLinkInvoke.mock.calls.filter(([, name]) => name === channel)).toMatchObject([
      ['windows-worker', channel, expect.arrayContaining(action === 'retry' ? [SESSION_ID] : [SESSION_ID, head.clientId])],
    ]);
  });

  it('ignores an older remove response after a newer withdrawal push', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    const a = activeTurnRecoveryItem('A', 'a');
    const b = activeTurnRecoveryItem('B', 'b');
    const snapshot = (sequence: number, pendingQueue: AgentInputQueuedMessage[]) =>
      projection(SESSION_ID, { pendingQueue, queueSnapshot: { host: 'host', sequence, dispatchClientId: null } });
    let reply!: (value: AgentInputProjection) => void;
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel) => {
      if (channel === 'maker:input:remove') return new Promise<AgentInputProjection>(resolve => { reply = resolve; });
      return snapshot(3, []);
    });
    onInputProjection?.(snapshot(1, [a, b]));
    makerChatStore.removeFromQueue(SESSION_ID, b.clientId);
    await flushPromises();
    onInputProjection?.({ ...snapshot(3, []), withdrawnQueueClientIds: [a.clientId, b.clientId] });
    reply(snapshot(2, [a]));
    await flushPromises();
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue).toEqual([]);
  });

  it('keeps pending remote attachment URLs live until the DB ack retires the send', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    const sentUrl = 'cindy-media://blobs/annotated.png';
    const sourceUrl = 'cindy-media://blobs/original.png';
    let queued: AgentInputQueuedMessage | undefined;
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:enqueue') {
        queued = args[1] as AgentInputQueuedMessage;
        return projection(SESSION_ID, { pendingQueue: [queued] });
      }
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      throw new Error(`unexpected remote channel: ${channel}`);
    });
    const attachment: AttachedFile = {
      id: 'remote-live-media',
      name: 'annotated.png',
      path: '',
      ext: '.png',
      size: 1,
      category: 'image',
      mimeType: 'image/png',
      url: sentUrl,
      annotationSourceUrl: sourceUrl,
    };

    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'media pending',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
        [attachment],
      ),
    ).resolves.toBe(true);
    await flushPromises();

    const liveUrls = vi.mocked(setRemoteOptimisticAttachmentUrls).mock.lastCall?.[0] ?? [];
    expect(liveUrls).toHaveLength(2);
    expect(liveUrls).toEqual(expect.arrayContaining([sentUrl, sourceUrl]));

    emitDbMessageCreated({
      clientId: queued!.clientId,
      role: 'user',
      content: 'media pending',
      createdAt: '2026-08-03T00:00:00.000Z',
    });

    expect(setRemoteOptimisticAttachmentUrls).toHaveBeenLastCalledWith([]);
  });

  it('bridges composer media into the remote outbox without a live-reference gap', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    const sentUrl = 'cindy-media://blobs/transition-annotated.png';
    const sourceUrl = 'cindy-media://blobs/transition-source.png';
    const attachment: AttachedFile = {
      id: 'remote-transition-media',
      name: 'transition.png',
      path: '',
      ext: '.png',
      size: 1,
      category: 'image',
      mimeType: 'image/png',
      url: sentUrl,
      annotationSourceUrl: sourceUrl,
    };
    const restore = vi.fn();
    let queued: AgentInputQueuedMessage | undefined;
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:enqueue') {
        queued = args[1] as AgentInputQueuedMessage;
        return projection(SESSION_ID, { pendingQueue: [queued] });
      }
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    const firstTransitionReport = vi.mocked(setRemoteOptimisticAttachmentUrls).mock.calls.length;
    const release = makerChatStore.beginRemoteOptimisticComposerTransition(
      SESSION_ID,
      [attachment],
      restore,
    );
    expect(setRemoteOptimisticAttachmentUrls).toHaveBeenLastCalledWith(
      expect.arrayContaining([sentUrl, sourceUrl]),
    );

    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'transition media',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
        [attachment],
        undefined,
        { onRemoteOptimisticFailure: restore },
      ),
    ).resolves.toBe(true);
    release();

    const reportsBeforeAck = vi
      .mocked(setRemoteOptimisticAttachmentUrls)
      .mock.calls.slice(firstTransitionReport);
    expect(reportsBeforeAck.length).toBeGreaterThan(0);
    expect(
      reportsBeforeAck.every(([urls]) => urls.includes(sentUrl) && urls.includes(sourceUrl)),
    ).toBe(true);

    emitDbMessageCreated({
      clientId: queued!.clientId,
      role: 'user',
      content: 'transition media',
      createdAt: '2026-08-03T00:00:00.000Z',
    });
    expect(setRemoteOptimisticAttachmentUrls).toHaveBeenLastCalledWith([]);
    expect(restore).not.toHaveBeenCalled();
  });

  describe.each([
    ['sendMessage', 'maker:input:enqueue'],
    ['steerMessage', 'maker:input:steer'],
  ] as const)('%s companion image history', (send, channel) => {
    it.each([
      'local rebind', 'remote migration', 'reconnect', 'cached PNG', 'unknown clear boundary', 'scoped peer',
    ] as const)('uses the expected image reference and delivery guard for %s', async (scenario) => {
      const deviceId = scenario === 'scoped peer'
        ? sharedTaskHostPeer('test-share', 'companion-host')
        : 'companion-host';
      const session = {
        id: SESSION_ID,
        title: 'Companion chat',
        status: 'active',
        source: 'bot',
        agentKind: 'acp',
        ...(scenario === 'unknown clear boundary' ? {} : { clearedAt: null }),
      } as unknown as Session;
      remoteProjectsStore.setDeviceSessions(deviceId, 'Companion host', [session]);
      remoteProjectsStore.markCompanionSessionOrigin(deviceId, SESSION_ID);
      if (send === 'steerMessage') {
        makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
          sessionId: SESSION_ID,
          status: 'running',
          tokenUsage: 0,
          contextTokens: 0,
          contextWindow: 0,
          isRunning: true,
        });
      }
      const cachedUrl = 'cindy-media://blobs/cached.png';
      const stagedUrl = 'cindy-media://blobs/staged.png';
      const png: AttachedFile = {
        id: 'pasted-companion-image',
        name: 'clipboard.png',
        path: 'clipboard://paste-123',
        ext: '.png',
        size: 67,
        category: 'image',
        mimeType: 'image/png',
        ...(scenario === 'remote migration' ? {
          url: cachedUrl, remoteTargetDeviceId: deviceId, remoteMediaUrl: stagedUrl,
        } : scenario === 'cached PNG' ? {
          url: cachedUrl,
        } : {
          base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNIAAAAYgBhsZh58gAAAABJRU5ErkJggg==',
        }),
      };
      let queued: AgentInputQueuedMessage | undefined;
      deviceLinkInvoke.mockImplementation(async (_, name, args) => {
        if (name === channel) {
          queued = args[1] as AgentInputQueuedMessage;
          return name === 'maker:input:steer' || projection(SESSION_ID, { pendingQueue: [queued] });
        }
        if (name === 'maker:input:get-projection') return projection(SESSION_ID);
        throw new Error(`unexpected remote channel: ${name}`);
      });

      const onRemoteOptimisticFailure = vi.fn();
      const release = makerChatStore.beginRemoteOptimisticComposerTransition(
        SESSION_ID, [png], onRemoteOptimisticFailure,
      );
      let online = true;
      try {
        if (scenario === 'remote migration') {
          expect(remoteProjectsStore.rebindCompanionSessionOrigin('new-host', 'New host', session)).toBe(true);
          expect(remoteProjectsStore.getSessionDeviceId(SESSION_ID)).toBe('new-host');
        } else if (scenario === 'reconnect') {
          online = false;
          remoteProjectsStore.markDeviceDisconnected(deviceId);
          remoteProjectsStore.claimLocalCompanionSessionOrigin(SESSION_ID);
        } else {
          remoteProjectsStore.claimLocalCompanionSessionOrigin(SESSION_ID);
          expect(remoteProjectsStore.getSessionDeviceId(SESSION_ID)).toBeUndefined();
        }

        const beforeEnqueue = async () => {
          if (!online) throw new Error('[DEVICE_LINK_NOT_CONNECTED] preflight deferred');
          return true;
        };
        await expect(makerChatStore[send](
          SESSION_ID, 'Pasted PNG', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR,
          [png], undefined, { onRemoteOptimisticFailure, beforeEnqueue },
        )).resolves.toBe(true);
        await flushPromises();

        if (scenario === 'unknown clear boundary') {
          expect(deviceLinkInvoke).toHaveBeenCalledWith(deviceId, 'maker:input:get-projection', [SESSION_ID]);
          expect(deviceLinkInvoke.mock.calls.some(([, name]) => name === channel)).toBe(false);
          return;
        }
        if (scenario === 'reconnect') {
          expect(queued).toBeUndefined();
          online = true;
          onPresenceChanged?.({ deviceId, online: true });
          await flushPromises();
        }
        expect(deviceLinkInvoke.mock.calls.filter(([, name]) => name === channel)).toEqual([
          [deviceId, channel, expect.arrayContaining([SESSION_ID, expect.any(Object)])],
        ]);
        const expectedRef = scenario === 'remote migration' ? stagedUrl : png.url ?? `clipboard://${png.id}`;
        expect(queued?.files).toMatchObject([{
          id: png.id,
          ...(png.url ? { url: expectedRef } : {
            base64: png.base64,
            path: scenario === 'scoped peer' ? png.path : expectedRef,
          }),
        }]);
        expect(JSON.parse(queued!.persistedContent).images).toEqual(
          scenario === 'scoped peer' ? [] : [{ url: expectedRef, mimeType: png.mimeType, originalName: png.name }],
        );
      } finally {
        release();
      }
    });
  });

  it.each(['send', 'steer'] as const)(
    'restores a pre-registration %s transition before owner-boundary refs retire and rejects its late continuation',
    async (deliveryMode) => {
      remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
      const attachment: AttachedFile = {
        id: 'owner-transition-media',
        name: 'owner-transition.png',
        path: '',
        ext: '.png',
        size: 1,
        category: 'image',
        mimeType: 'image/png',
        url: 'cindy-media://blobs/owner-transition.png',
      };
      const restore = vi.fn();
      const release = makerChatStore.beginRemoteOptimisticComposerTransition(
        SESSION_ID,
        [attachment],
        restore,
      );

      makerChatStore.cancelRemoteOptimisticSendsForDataOwnerBoundary();

      expect(restore).toHaveBeenCalledWith(expect.any(String), expect.any(Error));
      expect(restore.mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(setRemoteOptimisticAttachmentUrls).mock.invocationCallOrder.at(-1)!,
      );
      expect(setRemoteOptimisticAttachmentUrls).toHaveBeenLastCalledWith([]);

      setDataOwnerGeneration('owner-b');
      const accepted = await (deliveryMode === 'steer'
        ? makerChatStore.steerMessage(
            SESSION_ID,
            'late owner transition',
            MODEL,
            EFFORT,
            PERMISSION_MODE,
            WORKING_DIR,
            [attachment],
            undefined,
            { onRemoteOptimisticFailure: restore },
          )
        : makerChatStore.sendMessage(
            SESSION_ID,
            'late owner transition',
            MODEL,
            EFFORT,
            PERMISSION_MODE,
            WORKING_DIR,
            [attachment],
            undefined,
            { onRemoteOptimisticFailure: restore },
          ));

      expect(accepted).toBe(false);
      expect(deviceLinkInvoke).not.toHaveBeenCalled();
      release();
      expect(restore).toHaveBeenCalledTimes(1);
    },
  );

  it('shows a device-link steer bubble before preflight settles and dedupes its DB ack', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID,
      status: 'running',
      tokenUsage: 0,
      contextTokens: 0,
      contextWindow: 0,
      isRunning: true,
    });
    let resolvePreflight!: (value: boolean) => void;
    const preflight = new Promise<boolean>((resolve) => {
      resolvePreflight = resolve;
    });
    let queued: AgentInputQueuedMessage | undefined;
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:steer') {
        queued = args[1] as AgentInputQueuedMessage;
        return true;
      }
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    const steer = makerChatStore.steerMessage(
      SESSION_ID,
      'remote steer',
      MODEL,
      EFFORT,
      PERMISSION_MODE,
      WORKING_DIR,
      undefined,
      undefined,
      { beforeEnqueue: () => preflight },
    );
    await expect(steer).resolves.toBe(true);

    expect(deviceLinkInvoke.mock.calls.some(([, channel]) => channel === 'maker:input:steer')).toBe(
      false,
    );
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({ content: 'remote steer', isPendingPersist: true }),
    ]);

    resolvePreflight(true);
    await expect(steer).resolves.toBe(true);
    const clientId = queued?.clientId;
    expect(clientId).toBeTruthy();

    emitDbMessageCreated({
      clientId: clientId!,
      role: 'user',
      content: 'remote steer',
      createdAt: '2026-08-02T00:00:00.000Z',
    });
    const messages = makerChatStore.getSnapshot(SESSION_ID).messages;
    expect(messages.filter((message) => message.clientId === clientId)).toHaveLength(1);
    expect(messages[0]?.isPendingPersist).toBeUndefined();
  });

  it('keeps an accepted device-link steer until a delayed DB ack is reconciled', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID,
      status: 'running',
      tokenUsage: 0,
      contextTokens: 0,
      contextWindow: 0,
      isRunning: true,
    });
    let queued: AgentInputQueuedMessage | undefined;
    let persisted = false;
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:steer') {
        queued = args[1] as AgentInputQueuedMessage;
        return false;
      }
      if (channel === 'maker:input:get-projection') {
        return projection(SESSION_ID, { pendingQueue: queued ? [queued] : [] });
      }
      if (channel === 'local-db:messages:around-client-id') {
        if (!persisted) throw new Error('[NOT_FOUND] message not persisted yet');
        return [
          serverMessage({
            id: `row-${queued?.clientId}`,
            sessionId: SESSION_ID,
            clientId: queued?.clientId ?? 'missing',
            role: 'user',
            content: 'materialized steer',
            createdAt: '2026-08-02T00:00:00.000Z',
          }),
        ];
      }
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await expect(
      makerChatStore.steerMessage(
        SESSION_ID,
        'materialized steer',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
      ),
    ).resolves.toBe(true);
    const clientId = queued?.clientId;
    expect(clientId).toBeTruthy();
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(0);
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue).toEqual([
      expect.objectContaining({ clientId, text: 'materialized steer' }),
    ]);

    onInputProjection?.(projection(SESSION_ID, {
      queueSnapshot: { host: 'host', sequence: 1, dispatchClientId: null, pendingSteerClientIds: [clientId!] },
    }));
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({ clientId, content: 'materialized steer', isPendingPersist: true }),
    ]);

    vi.advanceTimersByTime(10_000);
    await flushPromises();
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({ clientId, content: 'materialized steer', isPendingPersist: true }),
    ]);

    persisted = true;
    vi.advanceTimersByTime(10_000);
    await flushPromises();
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({ clientId, content: 'materialized steer' }),
    ]);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages[0]?.isPendingPersist).toBeUndefined();
  });

  it.each(['history-first', 'queue-first'])('keeps a paused batch actionable until host removal (%s)', order => {
    const item = { ...activeTurnRecoveryItem(), pendingBatchDispatch: true as const };
    const publishQueue = () => onInputProjection?.(projection(SESSION_ID, { pendingQueue: [item], queuePaused: true }));
    const publishHistory = () => emitDbMessageCreated({
      clientId: item.clientId, role: 'user', content: item.text, createdAt: '2026-08-02T00:00:00.000Z',
    });
    if (order === 'history-first') { publishHistory(); publishQueue(); }
    else { publishQueue(); publishHistory(); }
    const state = makerChatStore.getSnapshot(SESSION_ID);
    expect(state.pendingQueue.map(row => row.clientId)).toEqual([item.clientId]);
    expect(state.queuePaused).toBe(true);
    expect(state.messages.filter(row => row.clientId === item.clientId)).toHaveLength(1);
    onInputProjection?.(projection(SESSION_ID));
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue).toEqual([]);
  });

  it('ignores a stale device-link queue projection after the DB message persists', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID,
      status: 'running',
      tokenUsage: 0,
      contextTokens: 0,
      contextWindow: 0,
      isRunning: true,
    });
    let queued: AgentInputQueuedMessage | undefined;
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:enqueue') {
        queued = args[1] as AgentInputQueuedMessage;
        return projection(SESSION_ID, { pendingQueue: [queued] });
      }
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'persisted before projection',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
      ),
    ).resolves.toBe(true);
    const clientId = queued?.clientId;
    expect(clientId).toBeTruthy();

    emitDbMessageCreated({
      clientId: clientId!,
      role: 'user',
      content: 'persisted before projection',
      createdAt: '2026-08-02T00:00:00.000Z',
    });
    onInputProjection?.(projection(SESSION_ID, { pendingQueue: queued ? [queued] : [] }));

    const snapshot = makerChatStore.getSnapshot(SESSION_ID);
    expect(snapshot.pendingQueue).toHaveLength(0);
    expect(snapshot.messages.filter((message) => message.clientId === clientId)).toHaveLength(1);
    expect(snapshot.messages[0]?.isPendingPersist).toBeUndefined();
  });

  it('treats an enqueue reject as delivered when reconciliation finds the same clientId', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    let queued: AgentInputQueuedMessage | undefined;
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:enqueue') {
        queued = args[1] as AgentInputQueuedMessage;
        throw new Error('device-link timeout');
      }
      if (channel === 'maker:input:get-projection') {
        return projection(SESSION_ID, { pendingQueue: queued ? [queued] : [] });
      }
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'maybe delivered',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
      ),
    ).resolves.toBe(true);
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue).toEqual([
      expect.objectContaining({ clientId: queued?.clientId, text: 'maybe delivered' }),
    ]);
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBeNull();
  });

  it('treats an uncertain remote steer as accepted while its steering marker is present', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID,
      status: 'running',
      tokenUsage: 0,
      contextTokens: 0,
      contextWindow: 0,
      isRunning: true,
    });
    let queued: AgentInputQueuedMessage | undefined;
    let steerCalls = 0;
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:steer') {
        steerCalls += 1;
        queued = args[1] as AgentInputQueuedMessage;
        throw new Error('[DEVICE_LINK_TIMEOUT] no result within 30000ms');
      }
      if (channel === 'maker:input:get-projection') {
        return projection(SESSION_ID, {
          steeringQueueClientIds: queued ? [queued.clientId] : [],
        });
      }
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await expect(
      makerChatStore.steerMessage(
        SESSION_ID,
        'maybe accepted steer',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
      ),
    ).resolves.toBe(true);
    expect(steerCalls).toBe(1);
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBeNull();
  });

  it('falls an ambiguous remote steer back to enqueue with the same clientId', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID,
      status: 'running',
      tokenUsage: 0,
      contextTokens: 0,
      contextWindow: 0,
      isRunning: true,
    });
    let steerCalls = 0;
    let enqueueCalls = 0;
    let queued: AgentInputQueuedMessage | undefined;
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:steer') {
        steerCalls += 1;
        queued = args[1] as AgentInputQueuedMessage;
        throw new Error('[DEVICE_LINK_TIMEOUT] no result within 30000ms');
      }
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      if (channel === 'local-db:messages:around-client-id') {
        throw new Error('[NOT_FOUND] Message 不存在');
      }
      if (channel === 'maker:input:enqueue') {
        enqueueCalls += 1;
        const fallback = args[1] as AgentInputQueuedMessage;
        expect(fallback.clientId).toBe(queued?.clientId);
        return projection(SESSION_ID, { pendingQueue: [fallback] });
      }
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await expect(
      makerChatStore.steerMessage(
        SESSION_ID,
        'ambiguous steer',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
      ),
    ).resolves.toBe(true);

    await flushPromises();

    expect(steerCalls).toBe(1);
    expect(enqueueCalls).toBe(1);
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue).toEqual([
      expect.objectContaining({ clientId: queued?.clientId, text: 'ambiguous steer' }),
    ]);
  });

  it('reconciles an ambiguous steer after reconnect without invoking steer twice', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID,
      status: 'running',
      tokenUsage: 0,
      contextTokens: 0,
      contextWindow: 0,
      isRunning: true,
    });
    let online = false;
    let steerCalls = 0;
    let enqueueCalls = 0;
    let queued: AgentInputQueuedMessage | undefined;
    const onRemoteOptimisticFailure = vi.fn();
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:steer') {
        steerCalls += 1;
        queued = args[1] as AgentInputQueuedMessage;
        throw new Error('[DEVICE_LINK_TIMEOUT] no result within 30000ms');
      }
      if (channel === 'maker:input:get-projection') {
        if (!online) throw new Error('[DEVICE_LINK_NOT_CONNECTED] relay offline');
        return projection(SESSION_ID);
      }
      if (channel === 'local-db:messages:around-client-id') {
        if (!online) throw new Error('[DEVICE_LINK_NOT_CONNECTED] relay offline');
        throw new Error('[NOT_FOUND] Message 不存在');
      }
      if (channel === 'maker:input:enqueue') {
        enqueueCalls += 1;
        const fallback = args[1] as AgentInputQueuedMessage;
        expect(fallback.clientId).toBe(queued?.clientId);
        return projection(SESSION_ID, { pendingQueue: [fallback] });
      }
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await expect(
      makerChatStore.steerMessage(
        SESSION_ID,
        'reconcile after reconnect',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
        undefined,
        undefined,
        { onRemoteOptimisticFailure },
      ),
    ).resolves.toBe(true);
    await flushPromises();

    expect(steerCalls).toBe(0);
    expect(enqueueCalls).toBe(0);
    expect(onRemoteOptimisticFailure).not.toHaveBeenCalled();

    online = true;
    onDeviceLinkStatusChanged?.({ status: 'online' });
    await flushPromises();
    await flushPromises();
    await flushPromises();

    expect(steerCalls).toBe(1);
    expect(enqueueCalls).toBe(1);
    expect(onRemoteOptimisticFailure).not.toHaveBeenCalled();
  });

  it('lets a late DB ack retire an ambiguous steer without fallback or composer restore', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID,
      status: 'running',
      tokenUsage: 0,
      contextTokens: 0,
      contextWindow: 0,
      isRunning: true,
    });
    let queued: AgentInputQueuedMessage | undefined;
    let projectionCalls = 0;
    let resolveProjection!: (value: AgentInputProjection) => void;
    let resolvePersisted!: (value: Message[]) => void;
    let enqueueCalls = 0;
    const onRemoteOptimisticFailure = vi.fn();
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:steer') {
        queued = args[1] as AgentInputQueuedMessage;
        throw new Error('[DEVICE_LINK_NOT_CONNECTED] relay connection lost');
      }
      if (channel === 'maker:input:get-projection') {
        projectionCalls += 1;
        if (projectionCalls === 1) return projection(SESSION_ID);
        return new Promise<AgentInputProjection>((resolve) => {
          resolveProjection = resolve;
        });
      }
      if (channel === 'local-db:messages:around-client-id') {
        return new Promise<Message[]>((resolve) => {
          resolvePersisted = resolve;
        });
      }
      if (channel === 'maker:input:enqueue') {
        enqueueCalls += 1;
        return projection(SESSION_ID);
      }
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await expect(
      makerChatStore.steerMessage(
        SESSION_ID,
        'late persisted steer',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
        undefined,
        undefined,
        { onRemoteOptimisticFailure },
      ),
    ).resolves.toBe(true);
    await flushPromises();

    expect(queued).toBeDefined();
    emitDbMessageCreated({
      clientId: queued!.clientId,
      role: 'user',
      content: 'late persisted steer',
      createdAt: '2026-08-03T00:00:00.000Z',
    });
    resolveProjection(projection(SESSION_ID));
    resolvePersisted([]);
    await flushPromises();

    expect(enqueueCalls).toBe(0);
    expect(onRemoteOptimisticFailure).not.toHaveBeenCalled();
    const persisted = makerChatStore.getSnapshot(SESSION_ID).messages;
    expect(persisted).toEqual([expect.objectContaining({ clientId: queued?.clientId })]);
    expect(persisted[0]).not.toHaveProperty('isPendingPersist');
  });

  it('retires an unfenced steer when first numeric clear hydration races its dispatch', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID,
      status: 'running',
      tokenUsage: 0,
      contextTokens: 0,
      contextWindow: 0,
      isRunning: true,
    });
    const clearBoundaryMs = Date.now() - 5_000;
    vi.setSystemTime(clearBoundaryMs + 10_000);
    let queued: AgentInputQueuedMessage | undefined;
    let resolveSteer!: (accepted: boolean) => void;
    const onRemoteOptimisticFailure = vi.fn();
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      if (channel === 'maker:input:steer') {
        queued = args[1] as AgentInputQueuedMessage;
        return new Promise<boolean>((resolve) => {
          resolveSteer = resolve;
        });
      }
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await expect(
      makerChatStore.steerMessage(
        SESSION_ID,
        'pre-clear steer',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
        undefined,
        undefined,
        { onRemoteOptimisticFailure },
      ),
    ).resolves.toBe(true);
    await flushPromises();
    expect(queued).toBeDefined();
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({ clientId: queued?.clientId, isPendingPersist: true }),
    ]);

    onInputProjection?.(projection(SESSION_ID, { clearBoundaryMs }));
    expect(onRemoteOptimisticFailure).toHaveBeenCalledWith(queued?.clientId, undefined);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(0);

    resolveSteer(true);
    await flushPromises();
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(0);
  });

  it('retires an unknown-token steer even while the first clear probe is in flight', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID,
      status: 'running',
      tokenUsage: 0,
      contextTokens: 0,
      contextWindow: 0,
      isRunning: true,
    });
    const clearBoundaryMs = Date.parse('2026-08-03T00:00:00.000Z');
    let resolveProjection!: (value: AgentInputProjection) => void;
    let steerCalls = 0;
    let queued: AgentInputQueuedMessage | undefined;
    const onRemoteOptimisticFailure = vi.fn();
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:get-projection') {
        return new Promise<AgentInputProjection>((resolve) => {
          resolveProjection = resolve;
        });
      }
      if (channel === 'maker:input:steer') {
        steerCalls += 1;
        queued = args[1] as AgentInputQueuedMessage;
        return true;
      }
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await expect(
      makerChatStore.steerMessage(
        SESSION_ID,
        'probe still pending',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
        undefined,
        undefined,
        { onRemoteOptimisticFailure },
      ),
    ).resolves.toBe(true);
    await flushPromises();

    expect(steerCalls).toBe(0);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({ isPendingPersist: true }),
    ]);

    onInputProjection?.(projection(SESSION_ID, { clearBoundaryMs }));
    expect(onRemoteOptimisticFailure).toHaveBeenCalledWith(expect.any(String), undefined);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(0);

    resolveProjection(projection(SESSION_ID, { clearBoundaryMs }));
    await flushPromises();
    expect(steerCalls).toBe(0);
    expect(queued).toBeUndefined();
  });

  it.each(['manual verification', 'live history', 'assistant history'])('restores an unconfirmed remote enqueue without replay before %s', async (proof) => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    const enqueue = vi.fn(() => { throw new Error('[DEVICE_LINK_INVOKE_TIMEOUT] reply lost'); });
    let readable = false;
    deviceLinkInvoke.mockImplementation(async (_device, channel, args) => {
      if (channel === 'maker:input:enqueue') {
        if (!readable) return enqueue();
        return projection(SESSION_ID, { pendingQueue: [args[1] as AgentInputQueuedMessage] });
      }
      if (channel === 'local-db:messages:view' && readable) {
        const row = serverMessage({
          id: 'stored', sessionId: SESSION_ID, clientId: saved.clientId,
          role: proof === 'assistant history' ? 'assistant' : 'user',
          content: 'check receipt', createdAt: '2026-10-01T00:00:01Z',
        });
        return { version: 1, hasMore: false, items: [{ type: 'messages', messages: [row] }] };
      }
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      if (channel === 'local-db:messages:around-client-id' && readable) {
        return [serverMessage({
          id: 'stored', sessionId: SESSION_ID, clientId: String(args[1]), role: 'user',
          content: 'check receipt', createdAt: '2026-10-01T00:00:01Z',
        })];
      }
      throw new Error('[DEVICE_LINK_INVOKE_TIMEOUT] unavailable');
    });
    await makerChatStore.sendMessage(SESSION_ID, 'check receipt', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR);
    await flushPromises();
    const pending = () => makerChatStore.getSnapshot(SESSION_ID).pendingQueue;
    expect(pending()[0]?.remoteDelivery?.state).toBe('unconfirmed');
    const saved = vi.mocked(window.electronAPI!.remoteOutbox!.upsert).mock.lastCall![0] as DesktopRemoteOutboxMessageRecord;
    makerChatStore.purgeSession(SESSION_ID);
    makerChatStore.rehydratePersistedRemoteOptimisticSend(saved);
    onDeviceLinkStatusChanged?.({ status: 'online' });
    await flushPromises();
    expect(enqueue).toHaveBeenCalledOnce();
    expect(pending()[0]).toMatchObject({ clientId: saved.clientId, remoteDelivery: { state: 'unconfirmed' } });
    readable = true;
    if (proof !== 'manual verification') {
      makerChatStore.reloadMessages(SESSION_ID);
      await vi.advanceTimersByTimeAsync(0);
      expect(makerChatStore.getSnapshot(SESSION_ID).messages).toContainEqual(expect.objectContaining({ clientId: saved.clientId }));
      onRemotePush?.({ deviceId: 'device-1', channel: 'maker:input:projection', payload: projection(SESSION_ID) });
      if (proof === 'assistant history') {
        expect(pending()[0]).toMatchObject({ clientId: saved.clientId, remoteDelivery: { state: 'unconfirmed' } });
        expect(enqueue).toHaveBeenCalledOnce();
        return;
      }
    } else {
      await makerChatStore.retryRemotePendingMessage(SESSION_ID, saved.clientId);
    }
    expect(enqueue).toHaveBeenCalledOnce();
    expect(pending()).toHaveLength(0);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.filter(row => row.clientId === saved.clientId)).toHaveLength(1);
    await makerChatStore.sendMessage(SESSION_ID, 'next', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR);
    await flushPromises();
    expect(deviceLinkInvoke.mock.calls.filter(([, channel]) => channel === 'maker:input:enqueue')
      .map(([, , args]) => (args[1] as AgentInputQueuedMessage).text)).toEqual(['check receipt', 'next']);
  });

  it('keeps a failed remote dispatch intent retryable without sending until persisted', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    let full = true;
    const sent: string[] = [];
    vi.mocked(window.electronAPI!.remoteOutbox!.upsert).mockImplementation(async (record) => {
      if (full && record.kind === 'message' && record.needsDeliveryProof) throw new Error('ENOSPC');
      return record;
    });
    deviceLinkInvoke.mockImplementation(async (_device, channel, args) => {
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      if (channel !== 'maker:input:enqueue') throw new Error(channel);
      const item = args[1] as AgentInputQueuedMessage;
      sent.push(item.clientId);
      return projection(SESSION_ID, { pendingQueue: [item] });
    });
    await makerChatStore.sendMessage(SESSION_ID, 'keep me', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([]);
    const [pending] = makerChatStore.getSnapshot(SESSION_ID).pendingQueue;
    expect(pending).toMatchObject({ text: 'keep me', remoteDelivery: { state: 'failed' } });
    full = false;
    await makerChatStore.retryRemotePendingMessage(SESSION_ID, pending.clientId);
    expect(sent).toEqual([pending.clientId]);
  });

  it('does not dispatch across an owner change while persisting the remote dispatch intent', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let writing = false;
    vi.mocked(window.electronAPI!.remoteOutbox!.upsert).mockImplementation(async record => {
      if (record.kind === 'message' && record.needsDeliveryProof) {
        writing = true;
        await blocked;
      }
      return record;
    });
    deviceLinkInvoke.mockImplementation(async () => projection(SESSION_ID));
    await makerChatStore.sendMessage(SESSION_ID, 'first account', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR);
    await vi.advanceTimersByTimeAsync(0);
    expect(writing).toBe(true);
    setDataOwnerGeneration('owner-b');
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(deviceLinkInvoke.mock.calls.some(([, channel]) => channel === 'maker:input:enqueue')).toBe(false);
  });

  it.each([0, 1])('restores remote delivery proof after restart with clear boundary offset %i', async offset => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    const clearBoundaryMs = Date.now();
    let cleared = false;
    let resolveClear!: (value: AgentInputProjection) => void;
    let saved: DesktopRemoteOutboxMessageRecord | undefined;
    const sent: string[] = [];
    deviceLinkInvoke.mockImplementation(async (_device, channel, args) => {
      if (channel === 'maker:input:clear-session') return new Promise<AgentInputProjection>(resolve => { resolveClear = resolve; });
      if (channel === 'maker:close-session') return undefined;
      if (channel === 'maker:input:get-projection' && cleared) return projection(SESSION_ID, { clearBoundaryMs });
      if (channel === 'local-db:messages:around-client-id') throw new Error('[NOT_FOUND] missing');
      if (channel !== 'maker:input:enqueue') throw new Error(channel);
      const item = args[1] as AgentInputQueuedMessage;
      sent.push(item.clientId);
      if (sent.length === 1) {
        saved = vi.mocked(window.electronAPI!.remoteOutbox!.upsert).mock.lastCall![0] as DesktopRemoteOutboxMessageRecord;
        throw new Error('[DEVICE_LINK_INVOKE_TIMEOUT] reply lost');
      }
      return projection(SESSION_ID, { clearBoundaryMs, pendingQueue: [item] });
    });
    makerChatStore.clearSession(SESSION_ID);
    await makerChatStore.sendMessage(SESSION_ID, 'check first', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR);
    expect(sent).toEqual([]);
    cleared = true;
    resolveClear(projection(SESSION_ID, { clearBoundaryMs }));
    await vi.advanceTimersByTimeAsync(0);
    expect(saved).toMatchObject({ state: 'confirming', needsDeliveryProof: true, expectedClearBoundaryMs: clearBoundaryMs });
    makerChatStore.purgeSession(SESSION_ID);
    makerChatStore.__teardownGlobalListeners();
    makerChatStore.initGlobalListeners();
    makerChatStore.rehydratePersistedRemoteOptimisticSend(saved!);
    onInputProjection?.(projection(SESSION_ID, { clearBoundaryMs: clearBoundaryMs + offset }));
    if (offset > 0) {
      expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue).toHaveLength(0);
      expect(sent).toEqual([saved!.clientId]);
      return;
    }
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue[0]?.remoteDelivery?.state).toBe('unconfirmed');
    await makerChatStore.retryRemotePendingMessage(SESSION_ID, saved!.clientId);
    expect(sent).toEqual([saved!.clientId, saved!.clientId]);
  });

  describe('returning a companion home with an unconfirmed outbox message', () => {
    beforeEach(() => resetDesktopRemoteOutboxForTest());
    afterEach(() => resetDesktopRemoteOutboxForTest());

    const restore = async (companionId?: string) => {
      const saved: DesktopRemoteOutboxMessageRecord = {
        kind: 'message', id: 'saved', sessionId: SESSION_ID, deviceId: 'device-1', clientId: 'receipt',
        localSeq: 1, createdAt: 1, updatedAt: 1, deliveryMode: 'queue', state: 'confirming',
        needsDeliveryProof: true, companionId,
        queued: { clientId: 'receipt', content: 'check receipt', createdAt: new Date(1).toISOString() },
      };
      vi.mocked(window.electronAPI!.remoteOutbox!.list).mockResolvedValueOnce([saved]);
      registerDesktopRemoteOutboxHandlers({ onRehydrateMessage: makerChatStore.rehydratePersistedRemoteOptimisticSend });
      await hydrateDesktopRemoteOutbox('owner-a');
    };
    const claim = (owner = getDataOwnerGeneration()) =>
      remoteProjectsStore.claimLocalCompanionSessionOrigin(SESSION_ID, { companionId: 'writer', owner });
    const pending = () => makerChatStore.getSnapshot(SESSION_ID).pendingQueue;

    it('carries the verified remote companion through the queued and confirming writes', async () => {
      remoteProjectsStore.markCompanionSessionOrigin('device-1', SESSION_ID, 'writer');
      deviceLinkInvoke.mockImplementation(async (_device, channel) => {
        if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
        throw new Error('[DEVICE_LINK_INVOKE_TIMEOUT] reply lost');
      });
      await makerChatStore.sendMessage(SESSION_ID, 'check receipt', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR);
      await flushPromises();
      const records = vi.mocked(window.electronAPI!.remoteOutbox!.upsert).mock.calls.map(([record]) => record);
      expect(records).toMatchObject([
        { companionId: 'writer', deviceId: 'device-1', state: 'queued' },
        { companionId: 'writer', deviceId: 'device-1', state: 'confirming', needsDeliveryProof: true },
      ]);
    });

    it.each(['outbox', 'home'])('keeps the original receipt without resending when %s loads first', async first => {
      if (first === 'home') claim();
      await restore('writer');
      if (first === 'outbox') expect(getStickySessionDeviceId(SESSION_ID)).toBe('device-1');
      claim();
      claim();
      expect(getStickySessionDeviceId(SESSION_ID)).toBeUndefined();
      expect(remoteProjectsStore.hasLocalCompanionSessionOrigin(SESSION_ID)).toBe(true);
      onDbMessageCreated?.({ sessionId: SESSION_ID, message: serverMessage({
        id: 'history', clientId: 'history', sessionId: SESSION_ID, role: 'user', content: 'earlier message',
        createdAt: '2026-10-01T00:00:01Z',
      }) });
      onDeviceLinkStatusChanged?.({ status: 'online' });
      remoteProjectsStore.setDeviceSessions('device-1', 'Old', [
        { id: SESSION_ID, source: 'bot', status: 'active', title: 'Writer' } as Session,
      ]);
      makerChatStore.resumeRemoteOptimisticSends(SESSION_ID);
      await makerChatStore.retryRemotePendingMessage(SESSION_ID, 'receipt');
      await flushPromises();
      expect(getStickySessionDeviceId(SESSION_ID)).toBeUndefined();
      expect(makerChatStore.getSnapshot(SESSION_ID).messages).toContainEqual(expect.objectContaining({ clientId: 'history' }));
      expect(pending()).toMatchObject([{ clientId: 'receipt', remoteDelivery: { state: 'unconfirmed' } }]);
      expect(deviceLinkInvoke).not.toHaveBeenCalled();
      expect(window.electronAPI!.remoteOutbox!.remove).not.toHaveBeenCalled();
    });

    it('unblocks the verified home when the former computer confirms a legacy message without a cached session', async () => {
      await restore();
      claim();
      expect(getStickySessionDeviceId(SESSION_ID)).toBe('device-1');
      expect(remoteProjectsStore.getCompanionOutboxConflict(SESSION_ID, 'writer')).toBe('device-1');
      onRemotePush?.({
        deviceId: 'device-1', channel: 'local-db:messages:created',
        payload: { sessionId: SESSION_ID, message: serverMessage({
          id: 'stored', clientId: 'receipt', sessionId: SESSION_ID, role: 'user', content: 'check receipt',
          createdAt: '2026-10-01T00:00:01Z',
        }) },
      });
      await flushPromises();
      expect(pending()).toHaveLength(0);
      expect(remoteProjectsStore.getCompanionOutboxConflict(SESSION_ID, 'writer')).toBeUndefined();
      claim();
      expect(getStickySessionDeviceId(SESSION_ID)).toBeUndefined();
      expect(deviceLinkInvoke).not.toHaveBeenCalled();
    });

    it.each(['archived', 'deleted'])('releases the legacy conflict when the former computer reports the session as %s', async status => {
      await restore();
      claim();
      expect(getStickySessionDeviceId(SESSION_ID)).toBe('device-1');
      onRemotePush?.({
        deviceId: 'device-1', channel: 'local-db:sessions:patched',
        payload: { sessionId: SESSION_ID, patch: { status } },
      });
      await flushPromises();
      if (status === 'deleted') {
        expect(window.electronAPI!.remoteOutbox!.removeSession).toHaveBeenCalledWith(SESSION_ID);
        expect(pending()).toHaveLength(0);
      } else {
        expect(window.electronAPI!.remoteOutbox!.removeSession).not.toHaveBeenCalled();
        expect(pending()).toMatchObject([{ clientId: 'receipt', remoteDelivery: { state: 'unconfirmed' } }]);
      }
      expect(remoteProjectsStore.getCompanionOutboxConflict(SESSION_ID, 'writer')).toBeUndefined();
      claim();
      expect(getStickySessionDeviceId(SESSION_ID)).toBeUndefined();
      expect(deviceLinkInvoke).not.toHaveBeenCalled();
    });

    it.each(['wrong companion', 'ordinary pin', 'later pin', 'ordinary row', 'changed owner', 'legacy'])('protects an unverified origin with %s', async conflict => {
      if (conflict === 'ordinary pin') remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
      if (conflict === 'ordinary row') remoteProjectsStore.setDeviceSessions('device-1', 'Old', [
        { id: SESSION_ID, status: 'active', title: 'Ordinary' } as Session,
      ]);
      await restore(conflict === 'wrong companion' ? 'other' : conflict === 'legacy' ? undefined : 'writer');
      const owner = getDataOwnerGeneration();
      if (conflict === 'later pin') remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
      if (conflict === 'changed owner') setDataOwnerGeneration('owner-b');
      claim(owner);
      expect(remoteProjectsStore.hasLocalCompanionSessionOrigin(SESSION_ID)).toBe(false);
      expect(window.electronAPI!.remoteOutbox!.remove).not.toHaveBeenCalled();
      expect(deviceLinkInvoke).not.toHaveBeenCalled();
    });
  });

  describe('cold start after a remote clear', () => {
    const clearBoundaryMs = Date.parse('2026-12-01T00:00:00Z');
    const clientId = 'after-clear';
    const pending = () => makerChatStore.getSnapshot(SESSION_ID).pendingQueue;
    const snapshot = (boundary: number, deviceId = 'device-1') => remoteProjectsStore.setDeviceSessions(deviceId, 'Mac', [
      { id: SESSION_ID, status: 'active', title: 'Remote', clearedAt: new Date(boundary).toISOString() } as Session,
    ]);
    const push = (boundary: number) => onRemotePush?.({
      deviceId: 'device-1', channel: 'maker:input:projection',
      payload: projection(SESSION_ID, { clearBoundaryMs: boundary }),
    });
    const restore = async () => {
      const saved: DesktopRemoteOutboxMessageRecord = {
        kind: 'message', id: 'saved', sessionId: SESSION_ID, deviceId: 'device-1', clientId,
        localSeq: 1, createdAt: clearBoundaryMs, updatedAt: clearBoundaryMs,
        deliveryMode: 'queue', state: 'confirming', needsDeliveryProof: true,
        expectedClearBoundaryMs: clearBoundaryMs,
        queued: { clientId, content: 'check receipt', createdAt: new Date(clearBoundaryMs).toISOString() },
      };
      vi.mocked(window.electronAPI!.remoteOutbox!.list).mockResolvedValueOnce([saved]);
      registerDesktopRemoteOutboxHandlers({ onRehydrateMessage: makerChatStore.rehydratePersistedRemoteOptimisticSend });
      await hydrateDesktopRemoteOutbox('owner-a');
    };

    beforeEach(() => resetDesktopRemoteOutboxForTest());
    afterEach(() => resetDesktopRemoteOutboxForTest());

    it('ignores clears from a different device with the same session id', async () => {
      snapshot(clearBoundaryMs + 1, 'device-2');
      await restore();
      push(clearBoundaryMs);
      snapshot(clearBoundaryMs + 2, 'device-2');
      onRemotePush?.({
        deviceId: 'device-2', channel: 'local-db:sessions:patched',
        payload: { sessionId: SESSION_ID, patch: { clearedAt: new Date(clearBoundaryMs + 3).toISOString() } },
      });
      await flushPromises();
      expect(pending()).toMatchObject([{ clientId, remoteDelivery: { state: 'unconfirmed' } }]);
      expect(restoreRemoteOptimisticDraft).not.toHaveBeenCalled();
      expect(window.electronAPI!.remoteOutbox!.remove).not.toHaveBeenCalled();
      push(clearBoundaryMs + 1);
      expect(pending()).toHaveLength(0);
      expect(restoreRemoteOptimisticDraft).toHaveBeenCalledOnce();
    });

    it.each(['projection', 'snapshot', 'snapshot first'])('keeps the original receipt through %s', async source => {
      const sent: string[] = [];
      let proof: 'unknown' | 'stored' | 'missing' = 'unknown';
      deviceLinkInvoke.mockImplementation(async (_device, channel, args) => {
        if (channel === 'maker:input:get-projection') return projection(SESSION_ID, { clearBoundaryMs });
        if (channel === 'local-db:messages:around-client-id') {
          if (proof === 'unknown') throw new Error('[DEVICE_LINK_INVOKE_TIMEOUT] unavailable');
          if (proof === 'missing') throw new Error('[NOT_FOUND] missing');
          return [serverMessage({ id: 'stored', sessionId: SESSION_ID, clientId, role: 'user',
            content: 'check receipt', createdAt: new Date(clearBoundaryMs).toISOString() })];
        }
        if (channel !== 'maker:input:enqueue') throw new Error(channel);
        const item = args[1] as AgentInputQueuedMessage;
        sent.push(item.clientId);
        return projection(SESSION_ID, { clearBoundaryMs, pendingQueue: [item] });
      });
      if (source === 'snapshot first') snapshot(clearBoundaryMs);
      await restore();
      if (source === 'snapshot') snapshot(clearBoundaryMs);
      push(clearBoundaryMs);
      await flushPromises();
      const unconfirmed = { clientId, remoteDelivery: { state: 'unconfirmed' } };
      expect(pending()).toMatchObject([unconfirmed]);
      expect(hasPersistedRemoteOutboxMessage(SESSION_ID, clientId)).toBe(true);
      expect(window.electronAPI!.remoteOutbox!.remove).not.toHaveBeenCalled();
      expect(window.electronAPI!.remoteOutbox!.upsert).not.toHaveBeenCalled();
      expect(restoreRemoteOptimisticDraft).not.toHaveBeenCalled();
      expect(sent).toEqual([]);
      await makerChatStore.retryRemotePendingMessage(SESSION_ID, clientId);
      expect(pending()).toMatchObject([unconfirmed]);
      proof = source === 'projection' ? 'missing' : 'stored';
      await makerChatStore.retryRemotePendingMessage(SESSION_ID, clientId);
      if (proof === 'stored') {
        expect(sent).toEqual([]);
        expect(pending()).toHaveLength(0);
        expect(makerChatStore.getSnapshot(SESSION_ID).messages).toMatchObject([{ clientId, id: 'stored' }]);
        expect(window.electronAPI!.remoteOutbox!.remove).toHaveBeenCalledOnce();
      } else {
        expect(sent).toEqual([clientId]);
        expect(deviceLinkInvoke).toHaveBeenCalledWith('device-1', 'maker:input:enqueue', [
          SESSION_ID, expect.objectContaining({ clientId }), expect.objectContaining({ expectedClearBoundaryMs: clearBoundaryMs }),
        ]);
      }
      expect(restoreRemoteOptimisticDraft).not.toHaveBeenCalled();
    });

    it.each(['before restore', 'after restore', 'after matching history'])('retires the old message on a newer clear %s', async order => {
      if (order === 'before restore') snapshot(clearBoundaryMs + 1);
      await restore();
      if (order === 'after matching history') {
        push(clearBoundaryMs);
        expect(pending()).toMatchObject([{ clientId, remoteDelivery: { state: 'unconfirmed' } }]);
      }
      push(clearBoundaryMs + 1);
      await flushPromises();
      expect(pending()).toHaveLength(0);
      expect(restoreRemoteOptimisticDraft).toHaveBeenCalledOnce();
      expect(hasPersistedRemoteOutboxMessage(SESSION_ID, clientId)).toBe(false);
      expect(window.electronAPI!.remoteOutbox!.remove).toHaveBeenCalledOnce();
      expect(deviceLinkInvoke.mock.calls.some(([, channel]) => channel === 'maker:input:enqueue')).toBe(false);
    });
  });

  it.each(['relay', 'presence', 'route'])('reopens remote delivery verification across a %s change before a stale receipt returns', async change => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    const stale = Promise.withResolvers<Message[]>();
    const fresh = Promise.withResolvers<Message[]>();
    const attempts: AgentInputQueuedMessage[] = [];
    const attachment: AttachedFile = { id: 'kept', name: 'draft.png', category: 'image', path: '', ext: '.png',
      size: 1, mimeType: 'image/png', url: 'cindy-media://blobs/draft.png' };
    let reads = 0;
    deviceLinkInvoke.mockImplementation(async (_device, channel, args) => {
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      if (channel === 'maker:input:enqueue') {
        attempts.push(args[1] as AgentInputQueuedMessage);
        if (attempts.length === 1) throw new Error('[DEVICE_LINK_INVOKE_TIMEOUT] reply lost');
        return projection(SESSION_ID, { pendingQueue: [attempts[1]!] });
      }
      if (channel === 'local-db:messages:around-client-id') {
        reads++;
        if (reads === 1) throw new Error('[DEVICE_LINK_NOT_CONNECTED] disconnected');
        if (reads === 2) return stale.promise;
        if (reads === 3) return fresh.promise;
        throw new Error('[NOT_FOUND] missing');
      }
      throw new Error(channel);
    });
    await makerChatStore.sendMessage(SESSION_ID, 'draft', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR, [attachment]);
    await vi.advanceTimersByTimeAsync(0);
    const clientId = attempts[0]!.clientId;
    const check = () => makerChatStore.retryRemotePendingMessage(SESSION_ID, clientId);
    const pending = () => makerChatStore.getSnapshot(SESSION_ID).pendingQueue[0];
    const first = check();
    await flushPromises();
    onDeviceLinkStatusChanged?.({ status: 'online', dataPathChangedDeviceId: 'device-2' });
    expect(pending()?.remoteDelivery).toEqual({ state: 'unconfirmed', checking: true });
    if (change === 'relay') onDeviceLinkStatusChanged?.({ status: 'connecting' });
    if (change === 'presence') {
      onPresenceChanged?.({ deviceId: 'device-1', online: false });
      onPresenceChanged?.({ deviceId: 'device-1', online: true });
    }
    onDeviceLinkStatusChanged?.({ status: 'online', dataPathChangedDeviceId: change === 'route' ? 'device-1' : undefined });
    await vi.advanceTimersByTimeAsync(0);
    expect(pending()?.remoteDelivery).toEqual({ state: 'unconfirmed' });
    const second = check();
    await flushPromises();
    expect(reads).toBe(3);
    stale.resolve([serverMessage({ id: 'old', sessionId: SESSION_ID, clientId, role: 'user', content: 'draft', createdAt: '2026-10-01T00:00:01Z' })]);
    await first;
    expect(pending()?.remoteDelivery).toEqual({ state: 'unconfirmed', checking: true });
    expect(attempts).toHaveLength(1);
    const repeated = check();
    fresh.reject(new Error('[NOT_FOUND] missing'));
    await Promise.all([second, repeated]);
    expect(reads).toBe(3);
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toMatchObject({ clientId, text: 'draft', files: [{ id: attachment.id, url: attachment.url }] });
  });

  it.each(['timer', 'reconnect', 'relay', 'legacy', 'removed', 'queued', 'accepted', 'expired', 'lost again'] as const)(
    'recovers a lost receipt without a second action or duplicate delivery (%s)', async scenario => {
      remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
      const sent: AgentInputQueuedMessage[] = [];
      let available = false;
      let checks = 0;
      deviceLinkInvoke.mockImplementation(async (_device, channel, args) => {
        if (channel === 'maker:input:get-projection') {
          if (!sent.length || scenario === 'legacy') return projection(SESSION_ID);
          return projection(SESSION_ID, {
            inputDeliveryVersion: 1,
            ...(scenario === 'accepted' ? { queueSnapshot: { host: 'host', sequence: 1 } } : {}),
            deliveryReceipts: [{ clientId: sent[0]!.clientId, state: scenario === 'removed' ? 'removed'
              : scenario === 'queued' ? 'pending' : scenario === 'accepted' ? 'accepted' : 'unknown' }],
            pendingQueue: scenario === 'queued' ? [sent[0]!] : [],
          });
        }
        if (channel === 'local-db:messages:around-client-id') {
          checks++;
          if (!available || scenario === 'accepted') throw new Error('[DEVICE_LINK_INVOKE_TIMEOUT] lookup unavailable');
          throw new Error('[NOT_FOUND] missing');
        }
        if (channel !== 'maker:input:enqueue') throw new Error(channel);
        const item = args[1] as AgentInputQueuedMessage;
        sent.push(item);
        if (sent.length === 1 || scenario === 'lost again') throw new Error('[DEVICE_LINK_INVOKE_TIMEOUT] reply lost');
        return projection(SESSION_ID, { pendingQueue: [item] });
      });
      await makerChatStore.sendMessage(SESSION_ID, 'first', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR);
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toHaveLength(1);
      const clientId = sent[0]!.clientId;
      if (scenario === 'accepted') onInputProjection?.(projection(SESSION_ID, { queueSnapshot: { host: 'host', sequence: 1 } }));
      if (scenario === 'reconnect' || scenario === 'expired' || scenario === 'relay') {
        if (scenario === 'relay') onDeviceLinkStatusChanged?.({ status: 'connecting' });
        else onPresenceChanged?.({ deviceId: 'device-1', online: false });
        await vi.advanceTimersByTimeAsync(scenario === 'expired' ? 360_000 : 2_000);
        expect(checks).toBe(1);
      }
      available = true;
      if (scenario === 'relay') onDeviceLinkStatusChanged?.({ status: 'online' });
      if (scenario === 'reconnect' || scenario === 'expired') onPresenceChanged?.({ deviceId: 'device-1', online: true });
      await vi.advanceTimersByTimeAsync(2_000);
      const pending = () => makerChatStore.getSnapshot(SESSION_ID).pendingQueue[0];
      if (scenario === 'legacy' || scenario === 'removed' || scenario === 'expired') {
        expect(sent).toHaveLength(1);
        expect(pending()?.remoteDelivery).toBeDefined();
        return;
      }
      if (scenario === 'accepted') {
        expect(sent).toHaveLength(1);
        expect(pending()).toBeUndefined();
        expect(makerChatStore.getSnapshot(SESSION_ID).messages).toMatchObject([{ clientId, content: 'first' }]);
        return;
      }
      if (scenario === 'queued') {
        expect(sent).toHaveLength(1);
        expect(pending()?.clientId).toBe(clientId);
        expect(pending()?.remoteDelivery).toBeUndefined();
        return;
      }
      onDeviceLinkStatusChanged?.({ status: 'online' });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sent.map(item => item.clientId)).toEqual([clientId, clientId]);
      expect(sent[1]?.durableDelivery).toBe(true);
      expect(checks).toBe(scenario === 'lost again' ? 3 : 2);
      if (scenario === 'lost again') expect(pending()?.remoteDelivery).toBeDefined();
      else expect(pending()?.remoteDelivery).toBeUndefined();
    },
  );

  it.each(['timeout', 'interrupted', 'discard after timeout', 'discard during check', 'discard after disconnect'] as const)(
    'handles remote auto-recovery before the host recovers (%s)', async mode => {
      remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
      const sent: AgentInputQueuedMessage[] = [];
      let available = false;
      let projectionAttempts = 0;
      let interruptCheck: (() => void) | undefined;
      deviceLinkInvoke.mockImplementation(async (_device, channel, args) => {
        if (channel === 'maker:input:get-projection') {
          projectionAttempts++;
          if (!sent.length) return projection(SESSION_ID, { inputDeliveryVersion: 1 });
          if ((mode === 'interrupted' && projectionAttempts === 3) || (mode.startsWith('discard') && projectionAttempts === 4)) {
            await new Promise<void>(resolve => { interruptCheck = resolve; });
          }
          if (!available) throw new Error('[DEVICE_LINK_INVOKE_TIMEOUT] projection unavailable');
          return projection(SESSION_ID, {
            inputDeliveryVersion: 1,
            deliveryReceipts: [{ clientId: sent[0]!.clientId, state: 'unknown' }],
            pendingQueue: [],
          });
        }
        if (channel === 'local-db:messages:around-client-id') {
          if (!available) throw new Error('[DEVICE_LINK_INVOKE_TIMEOUT] lookup unavailable');
          throw new Error('[NOT_FOUND] missing');
        }
        if (channel !== 'maker:input:enqueue') throw new Error(channel);
        const item = args[1] as AgentInputQueuedMessage;
        sent.push(item);
        if (sent.length === 1) throw new Error('[DEVICE_LINK_INVOKE_TIMEOUT] reply lost');
        return projection(SESSION_ID, { pendingQueue: [item] });
      });
      await makerChatStore.sendMessage(SESSION_ID, 'first', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR);
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toHaveLength(1);
      const clientId = sent[0]!.clientId;
      expect(projectionAttempts).toBe(2);

      if (mode.startsWith('discard')) {
        await vi.advanceTimersByTimeAsync(2_000);
        const queue = () => makerChatStore.getSnapshot(SESSION_ID).pendingQueue;
        const delivery = queue()[0]!.remoteDelivery!;
        expect(delivery).toEqual({ state: 'unconfirmed' });
        await vi.advanceTimersByTimeAsync(5_000);
        expect(interruptCheck).toBeDefined();
        if (mode === 'discard after timeout') {
          interruptCheck!();
          await vi.advanceTimersByTimeAsync(0);
        }
        if (mode === 'discard after disconnect') onPresenceChanged?.({ deviceId: 'device-1', online: false });
        if (delivery.state === 'unconfirmed') makerChatStore.discardRemotePendingMessage(SESSION_ID, clientId, delivery);
        expect(queue()).toHaveLength(0);
        available = true;
        interruptCheck!();
        onPresenceChanged?.({ deviceId: 'device-1', online: true });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(sent).toHaveLength(1);
        expect(queue()).toHaveLength(0);
        return;
      }
      if (mode === 'timeout') {
        await vi.advanceTimersByTimeAsync(1_500);
        expect(projectionAttempts).toBe(3);
        expect(sent).toHaveLength(1);
        available = true;
        await vi.advanceTimersByTimeAsync(3_000);
      } else {
        await vi.advanceTimersByTimeAsync(1_500);
        expect(interruptCheck).toBeDefined();
        onPresenceChanged?.({ deviceId: 'device-1', online: false });
        interruptCheck!();
        await flushPromises();
        available = true;
        onPresenceChanged?.({ deviceId: 'device-1', online: true });
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(sent.map(item => item.clientId)).toEqual([clientId, clientId]);
      expect(sent[1]?.durableDelivery).toBe(true);
      expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue[0]?.remoteDelivery).toBeUndefined();
    },
  );

  it('keeps an ambiguous input without repeating the write after reconnect', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    const enqueue = vi.fn(() => { throw new Error('[DEVICE_LINK_NOT_CONNECTED] reply lost'); });
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel) => {
      if (channel === 'maker:input:enqueue') return enqueue();
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'failed remote',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
      ),
    ).resolves.toBe(true);
    await flushPromises();
    onDeviceLinkStatusChanged?.({ status: 'online' });
    await flushPromises();
    expect(enqueue).toHaveBeenCalledOnce();
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue[0]?.remoteDelivery)
      .toEqual({ state: 'unconfirmed' });
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(0);
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBeNull();
  });

  it.each(['offline', 'prior timeout', 'write failure'])('restores remote delivery after %s', async scenario => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    let saved!: DesktopRemoteOutboxMessageRecord;
    let resetAttempts = 0;
    let online = false;
    const attempts: string[] = [];
    const delivered: string[] = [];
    vi.mocked(window.electronAPI!.remoteOutbox!.upsert).mockImplementation(async record => {
      if (record.kind === 'message') {
        if (attempts.length && record.state === 'queued') {
          resetAttempts += 1;
          if (scenario === 'write failure') throw new Error('ENOSPC');
        }
        saved = record;
      }
      return record;
    });
    deviceLinkInvoke.mockImplementation(async (_device, channel, args) => {
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      if (channel === 'local-db:messages:around-client-id') throw new Error('[NOT_FOUND] missing');
      if (channel !== 'maker:input:enqueue') throw new Error(channel);
      const item = args[1] as AgentInputQueuedMessage;
      attempts.push(item.clientId);
      if (scenario === 'prior timeout' && attempts.length === 1) throw new Error('[DEVICE_LINK_INVOKE_TIMEOUT] lost');
      if (!online) throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline');
      delivered.push(item.text);
      return projection(SESSION_ID, { pendingQueue: [item] });
    });
    const send = (text: string) => makerChatStore.sendMessage(SESSION_ID, text, MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR);
    await send('first');
    await vi.advanceTimersByTimeAsync(0);
    const clientId = saved.clientId;
    if (scenario === 'prior timeout') {
      await makerChatStore.retryRemotePendingMessage(SESSION_ID, clientId);
      expect(attempts).toEqual([clientId, clientId]);
      expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue[0]?.remoteDelivery?.state).toBe('unconfirmed');
    }
    expect(resetAttempts).toBe(scenario === 'prior timeout' ? 0 : 1);
    const restart = saved;
    makerChatStore.purgeSession(SESSION_ID);
    online = true;
    makerChatStore.rehydratePersistedRemoteOptimisticSend(restart);
    onDeviceLinkStatusChanged?.({ status: 'online' });
    await vi.advanceTimersByTimeAsync(0);
    if (scenario !== 'offline') {
      expect(restart).toMatchObject({ state: 'confirming', needsDeliveryProof: true });
      expect(delivered).toEqual([]);
      expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue[0]?.remoteDelivery?.state).toBe('unconfirmed');
      return;
    }
    expect(restart.state).toBe('queued');
    expect(restart.needsDeliveryProof).toBeFalsy();
    expect(attempts).toEqual([clientId, clientId]);
    await send('next');
    await vi.advanceTimersByTimeAsync(0);
    expect(delivered).toEqual(['first', 'next']);
  });

  it('backs off offline enqueue retries, then immediately delivers the same message on presence recovery', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    const attempts: string[] = [];
    let online = false;
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      if (channel === 'maker:input:enqueue') {
        const queued = args[1] as AgentInputQueuedMessage;
        attempts.push(queued.clientId);
        if (!online) throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] target offline');
        return projection(SESSION_ID, { pendingQueue: [queued] });
      }
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await makerChatStore.sendMessage(SESSION_ID, 'retry offline', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR);
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toHaveLength(1);
    remoteProjectsStore.setDeviceSessions('device-2', 'Unrelated Mac', []);
    for (const delay of [1500, 3000, 6000, 12000, 24000, 30000, 30000]) {
      const before = attempts.length;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(attempts).toHaveLength(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(attempts).toHaveLength(before + 1);
    }

    online = true;
    onPresenceChanged?.({ deviceId: 'device-1', online: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toHaveLength(9);
    expect(new Set(attempts).size).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(attempts).toHaveLength(9);
  });

  it('keeps a remote message locally when known offline and pumps it after relay recovery', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID,
      status: 'running',
      tokenUsage: 0,
      contextTokens: 0,
      contextWindow: 0,
      isRunning: true,
    });
    let online = false;
    let enqueueCount = 0;
    let queued: AgentInputQueuedMessage | undefined;
    deviceLinkInvoke.mockImplementation(async (deviceId, channel, args) => {
      expect(deviceId).toBe('device-1');
      if (channel === 'maker:input:enqueue') {
        enqueueCount += 1;
        queued = args[1] as AgentInputQueuedMessage;
        if (!online) throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] target offline');
        return projection(SESSION_ID, { pendingQueue: [queued] });
      }
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'offline message',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
      ),
    ).resolves.toBe(true);
    expect(enqueueCount).toBe(1);
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBeNull();
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue).toEqual([
      expect.objectContaining({ text: 'offline message', isPendingEnqueue: true }),
    ]);

    online = true;
    onDeviceLinkStatusChanged?.({ status: 'online' });
    await flushPromises();

    expect(enqueueCount).toBe(2);
    expect(deviceLinkInvoke).toHaveBeenLastCalledWith(
      'device-1',
      'maker:input:enqueue',
      expect.arrayContaining([SESSION_ID, expect.objectContaining({ clientId: queued?.clientId })]),
    );
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue[0]).toEqual(
      expect.objectContaining({ text: 'offline message' }),
    );
    expect(
      makerChatStore.getSnapshot(SESSION_ID).pendingQueue[0]?.isPendingEnqueue,
    ).toBeUndefined();
  });

  it.each([
    ['[DEVICE_LINK_MEDIA_ACCESS_DENIED] Cannot read the source attachment.', false],
    ['[DEVICE_LINK_MEDIA_ACCESS_DENIED] Cannot read the source attachment.', true],
  ] as const)(
    'calls the composer recovery callback after permanent failure: %s (offline=%s)', async (failure, offline) => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    const recoveryUrl = 'cindy-media://blobs/recover-me.png';
    let enqueueAttempts = 0;
    let queued: AgentInputQueuedMessage | undefined;
    const onRemoteOptimisticFailure = vi.fn();
    const recoveryAttachment: AttachedFile = {
      id: 'recover-me-media',
      name: 'recover-me.png',
      path: '',
      ext: '.png',
      size: 1,
      category: 'image',
      mimeType: 'image/png',
      url: recoveryUrl,
    };
    deviceLinkInvoke.mockImplementation(async (deviceId, channel, args) => {
      expect(deviceId).toBe('device-1');
      if (channel === 'maker:input:enqueue') {
        enqueueAttempts += 1;
        queued = args[1] as AgentInputQueuedMessage;
        if (enqueueAttempts === 1) throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] target offline');
        throw new Error(failure);
      }
      if (channel === 'maker:input:get-projection') {
        if (offline && enqueueAttempts >= 2) throw new Error('[NOT_CONNECTED] target offline');
        return projection(SESSION_ID);
      }
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'recover me',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
        [recoveryAttachment],
        undefined,
        { onRemoteOptimisticFailure },
      ),
    ).resolves.toBe(true);
    expect(queued?.text).toBe('recover me');
    expect(onRemoteOptimisticFailure).not.toHaveBeenCalled();
    expect(setRemoteOptimisticAttachmentUrls).toHaveBeenLastCalledWith([recoveryUrl]);
    const reportCallCountBeforeFailure = vi.mocked(setRemoteOptimisticAttachmentUrls).mock.calls
      .length;

    onDeviceLinkStatusChanged?.({ status: 'online' });
    await vi.advanceTimersByTimeAsync(0);

    expect(enqueueAttempts).toBe(2);
    if (failure.includes('DEVICE_LINK_MEDIA_ACCESS_DENIED')) {
      expect(makerChatStore.getSnapshot(SESSION_ID).error).toContain('[DEVICE_LINK_MEDIA_ACCESS_DENIED]');
    }
    expect(onRemoteOptimisticFailure).toHaveBeenCalledWith(queued?.clientId, expect.any(Error));
    expect(onRemoteOptimisticFailure.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(setRemoteOptimisticAttachmentUrls).mock.invocationCallOrder[
        reportCallCountBeforeFailure
      ]!,
    );
    expect(setRemoteOptimisticAttachmentUrls).toHaveBeenLastCalledWith([]);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(0);
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue).toHaveLength(0);
  });

  it('restores a remote composer without an error when clear supersedes input preparation', async () => {
    let enqueueAttempts = 0;
    let projectionRequests = 0;
    let queued: AgentInputQueuedMessage | undefined;
    const onRemoteOptimisticFailure = vi.fn();
    deviceLinkInvoke.mockImplementation(async (deviceId, channel, args) => {
      expect(deviceId).toBe('device-1');
      if (channel === 'maker:input:enqueue') {
        enqueueAttempts += 1;
        queued = args[1] as AgentInputQueuedMessage;
        throw new Error(
          'Error invoking remote method: Error: [PRECONDITION_FAILED] REMOTE_OPTIMISTIC_INPUT_SUPERSEDED: input preparation was superseded',
        );
      }
      if (channel === 'maker:input:get-projection') {
        projectionRequests += 1;
        return projection(SESSION_ID);
      }
      throw new Error(`unexpected remote channel: ${channel}`);
    });
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);

    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'superseded remote send',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
        undefined,
        undefined,
        { onRemoteOptimisticFailure },
      ),
    ).resolves.toBe(true);
    await flushPromises();

    expect(enqueueAttempts).toBe(1);
    expect(projectionRequests).toBe(1);
    expect(onRemoteOptimisticFailure).toHaveBeenCalledWith(queued?.clientId, undefined);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(0);
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue).toHaveLength(0);
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBeNull();

    onDeviceLinkStatusChanged?.({ status: 'online' });
    await flushPromises();
    expect(enqueueAttempts).toBe(1);
    expect(projectionRequests).toBe(1);
  });

  it('does not re-enqueue a steer when clear supersedes its preparation', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID,
      status: 'running',
      tokenUsage: 0,
      contextTokens: 0,
      contextWindow: 0,
      isRunning: true,
    });
    let steerAttempts = 0;
    let enqueueAttempts = 0;
    let queued: AgentInputQueuedMessage | undefined;
    const channels: string[] = [];
    const onRemoteOptimisticFailure = vi.fn();
    deviceLinkInvoke.mockImplementation(async (deviceId, channel, args) => {
      expect(deviceId).toBe('device-1');
      channels.push(channel);
      if (channel === 'maker:input:steer') {
        steerAttempts += 1;
        queued = args[1] as AgentInputQueuedMessage;
        throw new Error(
          'Error invoking remote method: Error: [PRECONDITION_FAILED] REMOTE_OPTIMISTIC_INPUT_SUPERSEDED: input preparation was superseded',
        );
      }
      if (channel === 'maker:input:enqueue') {
        enqueueAttempts += 1;
        return projection(SESSION_ID);
      }
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await expect(
      makerChatStore.steerMessage(
        SESSION_ID,
        'superseded remote steer',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
        undefined,
        undefined,
        { onRemoteOptimisticFailure },
      ),
    ).resolves.toBe(true);
    await flushPromises();

    expect(steerAttempts).toBe(1);
    expect(enqueueAttempts).toBe(0);
    expect(channels).not.toContain('local-db:messages:around-client-id');
    expect(onRemoteOptimisticFailure).toHaveBeenCalledWith(queued?.clientId, undefined);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(0);
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue).toHaveLength(0);
    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBeNull();

    onDeviceLinkStatusChanged?.({ status: 'online' });
    await flushPromises();
    expect(steerAttempts).toBe(1);
    expect(enqueueAttempts).toBe(0);
  });

  it('cancels an old-owner outbox before publishing the next data owner', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    const ownerAttachmentUrl = 'cindy-media://blobs/owner-a-pending.png';
    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID,
      status: 'running',
      tokenUsage: 0,
      contextTokens: 0,
      contextWindow: 0,
      isRunning: true,
    });
    let resolvePreflight!: (value: boolean) => void;
    const preflight = new Promise<boolean>((resolve) => {
      resolvePreflight = resolve;
    });
    const restore = vi.fn();
    const ownerAttachment: AttachedFile = {
      id: 'owner-a-pending-media',
      name: 'owner-a-pending.png',
      path: '',
      ext: '.png',
      size: 1,
      category: 'image',
      mimeType: 'image/png',
      url: ownerAttachmentUrl,
    };
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel) => {
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'owner-a pending',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
        [ownerAttachment],
        undefined,
        { beforeEnqueue: () => preflight, onRemoteOptimisticFailure: restore },
      ),
    ).resolves.toBe(true);
    const clientId = makerChatStore.getSnapshot(SESSION_ID).pendingQueue[0]?.clientId;
    expect(clientId).toBeTruthy();
    expect(setRemoteOptimisticAttachmentUrls).toHaveBeenLastCalledWith([ownerAttachmentUrl]);
    const reportCallCountBeforeBoundary = vi.mocked(setRemoteOptimisticAttachmentUrls).mock.calls
      .length;

    makerChatStore.cancelRemoteOptimisticSendsForDataOwnerBoundary();
    setDataOwnerGeneration('owner-b');

    expect(restore).toHaveBeenCalledWith(clientId, expect.any(Error));
    expect(restore.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(setRemoteOptimisticAttachmentUrls).mock.invocationCallOrder[
        reportCallCountBeforeBoundary
      ]!,
    );
    expect(setRemoteOptimisticAttachmentUrls).toHaveBeenLastCalledWith([]);
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue).toHaveLength(0);

    resolvePreflight(true);
    await flushPromises();
    onDeviceLinkStatusChanged?.({ status: 'online' });
    await flushPromises();
    expect(
      deviceLinkInvoke.mock.calls.some(([, channel]) => channel === 'maker:input:enqueue'),
    ).toBe(false);
    expect(restore).toHaveBeenCalledTimes(1);
  });

  it.each([
    { steeringQueueClientIds: ['steer-in-flight'] },
    { queueAbortPending: true },
  ])('immediately reports an unsent composer steer without dispatching: %j', async (guard) => {
    onInputProjection?.(projection(SESSION_ID, guard));
    let resolveProjection!: (value: AgentInputProjection) => void;
    input.getProjection.mockReturnValueOnce(new Promise<AgentInputProjection>((resolve) => {
      resolveProjection = resolve;
    }));
    const before = makerChatStore.getSnapshot(SESSION_ID);
    const onInputCreated = vi.fn();
    const beforeEnqueue = vi.fn(async () => true);
    const file: AttachedFile = {
      id: 'draft-image', name: 'draft.png', path: 'draft.png', ext: '.png',
      size: 10, category: 'image', mimeType: 'image/png',
      annotationStrokes: [{ points: [{ x: 0.1, y: 0.2 }, { x: 0.3, y: 0.4 }] }],
    };
    try {
      const result = makerChatStore.steerMessage(
        SESSION_ID, 'keep my draft', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR,
        [file], undefined, { onInputCreated, beforeEnqueue },
      );
      expect(getToastSnapshot()).toContainEqual(expect.objectContaining({
        variant: 'warning', message: i18n.t('newChat.chatInput.steerNotSent'),
      }));
      await expect(result).resolves.toBe(false);
      expect(makerChatStore.getSnapshot(SESSION_ID)).toBe(before);
      expect(input.getProjection).toHaveBeenCalledWith(SESSION_ID);
      resolveProjection(projection(SESSION_ID));
      await flushPromises();
      expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual(before.messages);
      expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue).toEqual(before.pendingQueue);
      expect(input.steer).not.toHaveBeenCalled();
      expect(input.enqueue).not.toHaveBeenCalled();
      expect(onInputCreated).not.toHaveBeenCalled();
      expect(beforeEnqueue).not.toHaveBeenCalled();
      expect(messageService.create).not.toHaveBeenCalled();
      expect(sessionService.touchUserSend).not.toHaveBeenCalled();
      expect(window.electronAPI.cacheMediaForSession).not.toHaveBeenCalled();
    } finally {
      toast.dismissAll();
      vi.advanceTimersByTime(300);
    }
  });

  it('drops a standalone late projection when the data owner changes', async () => {
    remoteProjectsStore.setDeviceSessions('device-1', 'Test Mac', [
      { id: SESSION_ID, status: 'active', title: 'Remote task' } as Session,
    ]);
    expect(getStickySessionDeviceId(SESSION_ID)).toBe('device-1');
    remoteProjectsStore.clear();

    onInputProjection?.(
      projection(SESSION_ID, {
        error: 'new-owner-state',
        queueInteractionLocks: ['new-owner-lock'],
        steeringQueueClientIds: ['already-steering'],
      }),
    );

    let resolveProjection!: (value: AgentInputProjection) => void;
    deviceLinkInvoke.mockImplementation(async (deviceId, channel) => {
      expect(deviceId).toBe('device-1');
      if (channel === 'maker:input:get-projection') {
        return new Promise<AgentInputProjection>((resolve) => {
          resolveProjection = resolve;
        });
      }
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await expect(
      makerChatStore.steerMessage(
        SESSION_ID,
        'late projection probe',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
      ),
    ).resolves.toBe(false);
    await flushPromises();
    expect(deviceLinkInvoke).toHaveBeenCalledWith('device-1', 'maker:input:get-projection', [
      SESSION_ID,
    ]);

    makerChatStore.cancelRemoteOptimisticSendsForDataOwnerBoundary();
    setDataOwnerGeneration('owner-b');
    resolveProjection(
      projection(SESSION_ID, {
        error: 'old-owner-state',
        queueInteractionLocks: ['old-owner-lock'],
        steeringQueueClientIds: [],
      }),
    );
    await flushPromises();

    expect(makerChatStore.getSnapshot(SESSION_ID).error).toBe('new-owner-state');
    expect(makerChatStore.getSnapshot(SESSION_ID).queueInteractionLocks).toEqual([
      'new-owner-lock',
    ]);
    expect(makerChatStore.getSnapshot(SESSION_ID).steeringQueueClientIds).toEqual([
      'already-steering',
    ]);
    expect(input.getProjection).not.toHaveBeenCalled();
  });

  it('retries a deferred remote steer through steer instead of degrading it to enqueue', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    let online = false;
    const channels: string[] = [];
    deviceLinkInvoke.mockImplementation(async (deviceId, channel) => {
      expect(deviceId).toBe('device-1');
      channels.push(channel);
      if (channel === 'maker:input:steer') {
        if (!online) throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] target offline');
        return true;
      }
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await expect(
      makerChatStore.steerMessage(
        SESSION_ID,
        'steer me',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
      ),
    ).resolves.toBe(true);
    expect(channels).toContain('maker:input:steer');
    expect(channels).not.toContain('maker:input:enqueue');

    online = true;
    onDeviceLinkStatusChanged?.({ status: 'online' });
    await flushPromises();

    expect(channels.filter((channel) => channel === 'maker:input:steer')).toHaveLength(2);
    expect(channels).not.toContain('maker:input:enqueue');
  });

  it('keeps an ambiguous disconnected steer accepted when the same clientId is already persisted', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID,
      status: 'running',
      tokenUsage: 0,
      contextTokens: 0,
      contextWindow: 0,
      isRunning: true,
    });
    let queued: AgentInputQueuedMessage | undefined;
    let steerCalls = 0;
    let enqueueCalls = 0;
    const onRemoteOptimisticFailure = vi.fn();
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:steer') {
        steerCalls += 1;
        queued = args[1] as AgentInputQueuedMessage;
        throw new Error('[DEVICE_LINK_NOT_CONNECTED] relay connection lost');
      }
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      if (channel === 'local-db:messages:around-client-id') {
        return [
          serverMessage({
            id: 'persisted-ambiguous-steer',
            sessionId: SESSION_ID,
            clientId: queued!.clientId,
            role: 'user',
            content: 'ambiguous disconnect',
            createdAt: '2026-08-02T00:00:00.000Z',
          }),
        ];
      }
      if (channel === 'maker:input:enqueue') {
        enqueueCalls += 1;
        return projection(SESSION_ID);
      }
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await expect(
      makerChatStore.steerMessage(
        SESSION_ID,
        'ambiguous disconnect',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
        undefined,
        undefined,
        { onRemoteOptimisticFailure },
      ),
    ).resolves.toBe(true);
    await flushPromises();

    expect(steerCalls).toBe(1);
    expect(enqueueCalls).toBe(0);
    expect(onRemoteOptimisticFailure).not.toHaveBeenCalled();
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({ clientId: queued?.clientId, isPendingPersist: true }),
    ]);
  });

  it('settles multiple attachment preparation failures through composer callbacks in FIFO order', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    let enqueueAttempts = 0;
    const permanentlyFailedClientIds: string[] = [];
    const onRemoteOptimisticFailure = vi.fn();
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:enqueue') {
        enqueueAttempts += 1;
        if (enqueueAttempts === 1) throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] target offline');
        permanentlyFailedClientIds.push((args[1] as AgentInputQueuedMessage).clientId);
        throw new Error('[DEVICE_LINK_MEDIA_ACCESS_DENIED] Cannot read the source attachment.');
      }
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'first failed message',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
        undefined,
        undefined,
        { onRemoteOptimisticFailure },
      ),
    ).resolves.toBe(true);
    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'second failed message',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
        undefined,
        undefined,
        { onRemoteOptimisticFailure },
      ),
    ).resolves.toBe(true);
    onDeviceLinkStatusChanged?.({ status: 'online' });
    await flushPromises();

    expect(permanentlyFailedClientIds).toHaveLength(2);
    expect(onRemoteOptimisticFailure.mock.calls.map(([clientId]) => clientId)).toEqual(
      permanentlyFailedClientIds,
    );
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(0);
  });

  it('does not LRU-evict a remote optimistic message while its preflight is pending', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    let resolvePreflight!: (value: boolean) => void;
    const preflight = new Promise<boolean>((resolve) => {
      resolvePreflight = resolve;
    });
    let enqueueCalls = 0;
    deviceLinkInvoke.mockImplementation(async (deviceId, channel, args) => {
      expect(deviceId).toBe('device-1');
      if (channel === 'maker:input:enqueue') {
        enqueueCalls += 1;
        const item = args[1] as AgentInputQueuedMessage;
        return projection(SESSION_ID, { pendingQueue: [item] });
      }
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    const send = makerChatStore.sendMessage(
      SESSION_ID,
      'must survive cache pressure',
      MODEL,
      EFFORT,
      PERMISSION_MODE,
      WORKING_DIR,
      undefined,
      undefined,
      { beforeEnqueue: () => preflight },
    );
    await expect(send).resolves.toBe(true);
    const optimisticSnapshot = makerChatStore.getSnapshot(SESSION_ID);
    expect([
      ...optimisticSnapshot.messages,
      ...optimisticSnapshot.pendingQueue.map((item) => item.chatMessage),
    ]).toEqual([
      expect.objectContaining({ content: 'must survive cache pressure', isPendingPersist: true }),
    ]);

    for (const sessionId of LRU_SESSION_IDS) makerChatStore.getSnapshot(sessionId);
    resolvePreflight(true);

    await expect(send).resolves.toBe(true);
    await vi.waitFor(() => expect(enqueueCalls).toBe(1));
  });

  it('does not LRU-evict a remote optimistic message while its annotation is materializing', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    let resolveMaterialize!: (value: {
      url: string;
      name: string;
      ext: string;
      mimeType: string;
      size: number;
    }) => void;
    vi.mocked(window.electronAPI.cacheMediaForSession).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveMaterialize = resolve;
        }),
    );
    let enqueueCalls = 0;
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:enqueue') {
        enqueueCalls += 1;
        const item = args[1] as AgentInputQueuedMessage;
        return projection(SESSION_ID, { pendingQueue: [item] });
      }
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      throw new Error(`unexpected remote channel: ${channel}`);
    });
    const attachment: AttachedFile = {
      id: 'lru-materializing-source',
      name: 'lru-materializing.png',
      path: '',
      ext: '.png',
      size: 1,
      category: 'image',
      mimeType: 'image/png',
      url: 'xdt-image://source/lru-materializing.png',
      cacheUrlShared: true,
    };

    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'must survive materialization pressure',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
        [attachment],
      ),
    ).resolves.toBe(true);
    await flushPromises();
    for (const sessionId of LRU_SESSION_IDS) makerChatStore.getSnapshot(sessionId);

    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({
        content: 'must survive materialization pressure',
        isPendingPersist: true,
      }),
    ]);

    resolveMaterialize({
      url: 'xdt-image://text-delta-batching/lru-private.png',
      name: 'lru-private.png',
      ext: '.png',
      mimeType: 'image/png',
      size: 1,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(enqueueCalls).toBe(1);
  });

  it('does not revive or dispatch a materializing remote message after purge', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    let resolveMaterialize!: (value: {
      url: string;
      name: string;
      ext: string;
      mimeType: string;
      size: number;
    }) => void;
    vi.mocked(window.electronAPI.cacheMediaForSession).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveMaterialize = resolve;
        }),
    );
    let enqueueCalls = 0;
    const restore = vi.fn();
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:enqueue') {
        enqueueCalls += 1;
        return projection(SESSION_ID, {
          pendingQueue: [args[1] as AgentInputQueuedMessage],
        });
      }
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      throw new Error(`unexpected remote channel: ${channel}`);
    });
    const attachment: AttachedFile = {
      id: 'purged-materializing-source',
      name: 'purged-materializing.png',
      path: '',
      ext: '.png',
      size: 1,
      category: 'image',
      mimeType: 'image/png',
      url: 'xdt-image://source/purged-materializing.png',
      cacheUrlShared: true,
    };

    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'must stay purged',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
        [attachment],
        undefined,
        { onRemoteOptimisticFailure: restore },
      ),
    ).resolves.toBe(true);
    await flushPromises();
    makerChatStore.purgeSession(SESSION_ID);

    resolveMaterialize({
      url: 'xdt-image://text-delta-batching/purged-private.png',
      name: 'purged-private.png',
      ext: '.png',
      mimeType: 'image/png',
      size: 1,
    });
    await flushPromises();

    expect(enqueueCalls).toBe(0);
    expect(restore).toHaveBeenCalledTimes(1);
    expect(isRemoteOptimisticSessionPurgedError(restore.mock.calls[0]?.[1])).toBe(true);
    expect(makerChatStore.__hasSessionForTest(SESSION_ID)).toBe(false);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(0);
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue).toHaveLength(0);
  });

  it.each(['archived', 'deleted'] as const)(
    'never sends a background offline outbox after the controlled task is %s',
    async (status) => {
      remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
      let resolvePreflight!: (value: boolean) => void;
      const preflight = new Promise<boolean>((resolve) => {
        resolvePreflight = resolve;
      });
      const restore = vi.fn();
      let enqueueCalls = 0;
      deviceLinkInvoke.mockImplementation(async (_deviceId, channel) => {
        if (channel === 'maker:input:enqueue') enqueueCalls += 1;
        if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
        throw new Error(`unexpected remote channel: ${channel}`);
      });

      await expect(
        makerChatStore.sendMessage(
          SESSION_ID,
          'must not outlive remote task',
          MODEL,
          EFFORT,
          PERMISSION_MODE,
          WORKING_DIR,
          undefined,
          undefined,
          {
            beforeEnqueue: () => preflight,
            onRemoteOptimisticFailure: restore,
          },
        ),
      ).resolves.toBe(true);

      onRemotePush?.({
        deviceId: 'device-1',
        channel: 'local-db:sessions:patched',
        payload: { sessionId: SESSION_ID, patch: { status } },
      });
      resolvePreflight(true);
      await flushPromises();

      expect(enqueueCalls).toBe(0);
      if (status === 'archived') {
        expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(0);
        expect(restore).not.toHaveBeenCalled();
        expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue).toMatchObject([
          { text: 'must not outlive remote task', remoteDelivery: { state: 'failed' } },
        ]);
        return;
      }
      expect(restore).toHaveBeenCalledTimes(1);
      expect(isRemoteOptimisticSessionPurgedError(restore.mock.calls[0]?.[1])).toBe(true);
      expect(makerChatStore.__hasSessionForTest(SESSION_ID)).toBe(false);
      expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(0);
      expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue).toHaveLength(0);
    },
  );

  describe('messages that have not reached a task when its computer archives it', () => {
    const attachment: AttachedFile = {
      id: 'draft-notes', name: 'notes.txt', path: '/tmp/notes.txt', ext: '.txt',
      size: 5, category: 'text', mimeType: 'text/plain',
    };
    let enqueue: (item: AgentInputQueuedMessage) => Promise<AgentInputProjection>;
    let lookup: () => Promise<Message[]>;
    const sent: string[] = [];
    const pending = () => makerChatStore.getSnapshot(SESSION_ID).pendingQueue;
    const send = (text: string, opts?: Parameters<typeof makerChatStore.sendMessage>[8]) =>
      makerChatStore.sendMessage(SESSION_ID, text, MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR, [attachment], undefined, opts);
    const patchStatus = (patch: Record<string, unknown>) => onRemotePush?.({
      deviceId: 'device-1', channel: 'local-db:sessions:patched', payload: { sessionId: SESSION_ID, patch },
    });
    const archive = () => patchStatus({
      status: 'archived', archivedAt: '2026-08-02T00:00:00.000Z', snoozedUntil: null, snoozedAt: null,
    });
    const unarchive = async () => {
      patchStatus({ status: 'active', archivedAt: null, snoozedUntil: null, snoozedAt: null });
      remoteProjectsStore.setDeviceSessions('device-1', 'Test Mac', [
        { id: SESSION_ID, status: 'active', title: 'Restored task' } as Session,
      ]);
      onDeviceLinkStatusChanged?.({ status: 'online' });
      makerChatStore.resumeRemoteOptimisticSends(SESSION_ID);
      await vi.advanceTimersByTimeAsync(120_000);
    };
    const disk = new Map<string, DesktopRemoteOutboxMessageRecord>();
    const restart = async (beforeLoading?: () => void) => {
      const saved = [...disk.values()];
      makerChatStore.purgeSession(SESSION_ID);
      makerChatStore.__teardownGlobalListeners();
      makerChatStore.__resetRemoteTerminalTombstonesForTest();
      resetDesktopRemoteOutboxForTest();
      disk.clear();
      for (const record of saved) disk.set(record.clientId, record);
      makerChatStore.initGlobalListeners();
      registerDesktopRemoteOutboxHandlers({
        onRehydrateMessage: makerChatStore.rehydratePersistedRemoteOptimisticSend,
        onMessageMaybeDelivered: makerChatStore.markRemoteMessageMaybeDelivered,
      });
      beforeLoading?.();
      await vi.advanceTimersByTimeAsync(0);
      await hydrateDesktopRemoteOutbox('owner-a');
      await vi.advanceTimersByTimeAsync(0);
    };
    const expectKept = (text: string, state: 'failed' | 'unconfirmed') => {
      expect(pending()).toMatchObject([{ text, remoteDelivery: { state } }]);
      expect(pending()[0]!.chatMessage.content).toBe(text);
      expect(pending()[0]!.files).toMatchObject([{ name: 'notes.txt', path: '/tmp/notes.txt' }]);
      expect(disk.get(pending()[0]!.clientId)?.queued).toMatchObject({
        content: text, attachments: [{ name: 'notes.txt', path: '/tmp/notes.txt' }],
      });
    };

    beforeEach(() => {
      resetDesktopRemoteOutboxForTest();
      registerDesktopRemoteOutboxHandlers({ onMessageMaybeDelivered: makerChatStore.markRemoteMessageMaybeDelivered });
      disk.clear();
      sent.length = 0;
      const outbox = window.electronAPI!.remoteOutbox!;
      vi.mocked(outbox.list).mockImplementation(async () => [...disk.values()]);
      vi.mocked(outbox.upsert).mockImplementation(async record => {
        if (record.kind !== 'message') return record;
        const existing = disk.get(record.clientId);
        if (!existing && record.state === 'failed') throw new Error('[NOT_FOUND] missing');
        const stored = existing ? mergeDesktopRemoteOutboxMessage(existing, record) : record;
        if (stored === existing) return structuredClone(existing);
        const saved = { ...stored, updatedAt: existing ? existing.updatedAt + 1 : 1 };
        disk.set(record.clientId, saved);
        return structuredClone(saved);
      });
      vi.mocked(outbox.remove).mockImplementation(async ({ clientId }) => disk.delete(clientId));
      vi.mocked(outbox.removeSession).mockImplementation(async () => {
        const count = disk.size;
        disk.clear();
        return count;
      });
      enqueue = async item => projection(SESSION_ID, { pendingQueue: [item] });
      lookup = async () => { throw new Error('[NOT_FOUND] missing'); };
      remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
      deviceLinkInvoke.mockImplementation(async (_device, channel, args) => {
        if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
        if (channel === 'local-db:messages:around-client-id') return lookup();
        if (channel !== 'maker:input:enqueue') throw new Error(`unexpected remote channel: ${channel}`);
        const item = args[1] as AgentInputQueuedMessage;
        sent.push(item.clientId);
        return enqueue(item);
      });
    });
    afterEach(() => resetDesktopRemoteOutboxForTest());

    it('keeps a message that was still queued, marked as not sent, until the user retries it', async () => {
      const restore = vi.fn();
      let release!: (ready: boolean) => void;
      const ready = new Promise<boolean>(resolve => { release = resolve; });
      await expect(send('still queued', { beforeEnqueue: () => ready, onRemoteOptimisticFailure: restore })).resolves.toBe(true);
      archive();
      release(true);
      await vi.advanceTimersByTimeAsync(0);
      expectKept('still queued', 'failed');
      expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(0);
      expect(restore).not.toHaveBeenCalled();
      const { clientId } = pending()[0]!;
      await unarchive();
      expect(sent).toEqual([]);
      expectKept('still queued', 'failed');
      await makerChatStore.retryRemotePendingMessage(SESSION_ID, clientId);
      expect(deviceLinkInvoke.mock.calls.map(([, channel]) => channel)).toContain('local-db:messages:around-client-id');
      expect(sent).toEqual([clientId]);
      expect(disk.size).toBe(0);
    });

    it('keeps a message that was being sent as unconfirmed and never sends it twice', async () => {
      let reply!: (value: AgentInputProjection) => void;
      enqueue = () => new Promise(resolve => { reply = resolve; });
      await send('on its way');
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toHaveLength(1);
      archive();
      await vi.advanceTimersByTimeAsync(0);
      expectKept('on its way', 'unconfirmed');
      const { clientId } = pending()[0]!;
      reply(projection(SESSION_ID));
      await unarchive();
      expect(sent).toEqual([clientId]);
      lookup = async () => [serverMessage({
        id: 'stored', sessionId: SESSION_ID, clientId, role: 'user', content: 'on its way', createdAt: '2026-08-02T00:00:01.000Z',
      })];
      await makerChatStore.retryRemotePendingMessage(SESSION_ID, clientId);
      expect(sent).toEqual([clientId]);
      expect(pending()).toHaveLength(0);
      expect(makerChatStore.getSnapshot(SESSION_ID).messages).toMatchObject([{ clientId, id: 'stored' }]);
    });

    it('keeps a message that was waiting for its receipt as unconfirmed without checking or resending on its own', async () => {
      enqueue = async () => { throw new Error('[DEVICE_LINK_INVOKE_TIMEOUT] reply lost'); };
      lookup = async () => { throw new Error('[DEVICE_LINK_INVOKE_TIMEOUT] unavailable'); };
      await send('receipt pending');
      await vi.advanceTimersByTimeAsync(0);
      expect(pending()[0]?.remoteDelivery?.state).toBe('unconfirmed');
      archive();
      lookup = async () => { throw new Error('[NOT_FOUND] missing'); };
      await vi.advanceTimersByTimeAsync(0);
      expectKept('receipt pending', 'unconfirmed');
      await unarchive();
      expect(sent).toHaveLength(1);
      expectKept('receipt pending', 'unconfirmed');
    });

    it.each(['before the archive', 'after the archive'])('keeps a message restored by a restart %s without sending it', async order => {
      const ready = new Promise<boolean>(() => {});
      await send('from last run', { beforeEnqueue: () => ready });
      if (order === 'before the archive') {
        enqueue = async () => { throw new Error('[DEVICE_LINK_NOT_CONNECTED] offline'); };
        await restart();
        sent.length = 0;
        archive();
      } else {
        archive();
        await vi.advanceTimersByTimeAsync(0);
        await restart();
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(pending()).toHaveLength(1);
      expect(pending()[0]!.remoteDelivery?.state).toMatch(/^(failed|unconfirmed)$/);
      expectKept('from last run', pending()[0]!.remoteDelivery!.state as 'failed' | 'unconfirmed');
      enqueue = async item => projection(SESSION_ID, { pendingQueue: [item] });
      await unarchive();
      expect(sent).toEqual([]);
      expect(pending()).toHaveLength(1);
    });

    it('lets the user delete a kept message for good', async () => {
      await send('not needed', { beforeEnqueue: () => new Promise<boolean>(() => {}) });
      archive();
      await vi.advanceTimersByTimeAsync(0);
      const [entry] = pending();
      makerChatStore.discardRemotePendingMessage(SESSION_ID, entry!.clientId, entry!.remoteDelivery as { state: 'failed' });
      await vi.advanceTimersByTimeAsync(0);
      expect(pending()).toHaveLength(0);
      expect(disk.size).toBe(0);
    });

    it('keeps every message in order and stays the same when the archive is reported again', async () => {
      await send('first', { beforeEnqueue: () => new Promise<boolean>(() => {}) });
      await send('second');
      archive();
      await vi.advanceTimersByTimeAsync(0);
      const writes = vi.mocked(window.electronAPI!.remoteOutbox!.upsert).mock.calls.length;
      archive();
      await vi.advanceTimersByTimeAsync(0);
      expect(pending()).toMatchObject([
        { text: 'first', remoteDelivery: { state: 'failed' } },
        { text: 'second', remoteDelivery: { state: 'failed' } },
      ]);
      expect(vi.mocked(window.electronAPI!.remoteOutbox!.upsert).mock.calls).toHaveLength(writes);
      const [first, second] = pending();
      await makerChatStore.retryRemotePendingMessage(SESSION_ID, second!.clientId);
      expect(sent).toEqual([]);
      expect(pending()[1]?.remoteDelivery).toEqual({ state: 'waiting' });
      makerChatStore.discardRemotePendingMessage(SESSION_ID, first!.clientId, first!.remoteDelivery as { state: 'failed' });
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toEqual([second!.clientId]);
    });

    it('does not send a saved message when the archive arrives while saved messages are still loading', async () => {
      await send('loading', { beforeEnqueue: () => new Promise<boolean>(() => {}) });
      const saved = [...disk.values()];
      makerChatStore.purgeSession(SESSION_ID);
      makerChatStore.__teardownGlobalListeners();
      resetDesktopRemoteOutboxForTest();
      for (const record of saved) disk.set(record.clientId, record);
      let loaded!: (records: DesktopRemoteOutboxMessageRecord[]) => void;
      vi.mocked(window.electronAPI!.remoteOutbox!.list).mockImplementationOnce(() => new Promise(resolve => { loaded = resolve; }));
      makerChatStore.initGlobalListeners();
      registerDesktopRemoteOutboxHandlers({
        onRehydrateMessage: makerChatStore.rehydratePersistedRemoteOptimisticSend,
        onMessageMaybeDelivered: makerChatStore.markRemoteMessageMaybeDelivered,
      });
      const hydration = hydrateDesktopRemoteOutbox('owner-a');
      archive();
      await unarchive();
      loaded(saved);
      await hydration;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(sent).toEqual([]);
      expectKept('loading', 'failed');
      expect(disk.get(pending()[0]!.clientId)?.state).toBe('failed');
    });

    it('saves the stop for other windows when the archive arrives while saved messages are still loading', async () => {
      await send('from last run', { beforeEnqueue: () => new Promise<boolean>(() => {}) });
      const list = vi.mocked(window.electronAPI!.remoteOutbox!.list);
      let loaded!: () => void;
      const other = { ...[...disk.values()][0]!, clientId: 'other', sessionId: 'other-task' };
      await restart(() => {
        disk.set('other', other);
        const before = structuredClone([...disk.values()]);
        list.mockImplementationOnce(() => new Promise(resolve => { loaded = () => resolve(before); }));
        void hydrateDesktopRemoteOutbox('owner-a');
        archive();
      });
      expect([...disk.values()].find(row => row.sessionId === SESSION_ID)).toMatchObject({ state: 'failed' });
      expect(disk.get('other')).toEqual(other);
      loaded();
      await vi.advanceTimersByTimeAsync(0);
      expect(pending()).toMatchObject([{ text: 'from last run', remoteDelivery: { state: 'failed' } }]);
      disk.delete('other');
    });

    it('remembers an archive that arrived while saved messages were loading when the account is switched away and back', async () => {
      await send('from last run', { beforeEnqueue: () => new Promise<boolean>(() => {}) });
      const list = vi.mocked(window.electronAPI!.remoteOutbox!.list);
      await restart(() => {
        list.mockImplementationOnce(() => new Promise(() => {}));
        void hydrateDesktopRemoteOutbox('owner-a');
        archive();
        clearDesktopRemoteOutboxRuntimeState();
        list.mockImplementationOnce(async () => []);
        void hydrateDesktopRemoteOutbox('owner-b');
        patchStatus({ status: 'active', archivedAt: null });
        listTask('active', 'Restored');
      });
      await unarchive();
      expect(sent).toEqual([]);
      expectKept('from last run', 'failed');
      expect([...disk.values()]).toMatchObject([{ state: 'failed' }]);
    });

    it('keeps a steered message from the last run as unconfirmed because it may have arrived', async () => {
      await send('steered', { beforeEnqueue: () => new Promise<boolean>(() => {}) });
      for (const record of disk.values()) disk.set(record.clientId, { ...record, deliveryMode: 'steer' });
      await restart(archive);
      await unarchive();
      expect(sent).toEqual([]);
      expectKept('steered', 'unconfirmed');
    });

    it('marks a steered message restored before the archive as unconfirmed', async () => {
      await send('steered earlier', { beforeEnqueue: () => new Promise<boolean>(() => {}) });
      for (const record of disk.values()) disk.set(record.clientId, { ...record, deliveryMode: 'steer' });
      deviceLinkInvoke.mockImplementation(() => new Promise(() => {}));
      await restart();
      archive();
      await vi.advanceTimersByTimeAsync(0);
      expectKept('steered earlier', 'unconfirmed');
    });

    it('shows unconfirmed when another window already started sending the message', async () => {
      await send('sent elsewhere', { beforeEnqueue: () => new Promise<boolean>(() => {}) });
      for (const record of disk.values()) disk.set(record.clientId, { ...record, state: 'confirming', needsDeliveryProof: true, updatedAt: record.updatedAt + 1 });
      archive();
      await vi.advanceTimersByTimeAsync(0);
      expectKept('sent elsewhere', 'unconfirmed');
      expect([...disk.values()][0]?.state).toBe('confirming');
    });

    it('does not send after a restart when the archive lands while a refused send is being saved as queued', async () => {
      enqueue = async () => { throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline'); };
      const outbox = window.electronAPI!.remoteOutbox!;
      const save = vi.mocked(outbox.upsert).getMockImplementation()!;
      let finishQueuedWrite: (() => void) | undefined;
      let tail: Promise<unknown> = Promise.resolve();
      vi.mocked(outbox.upsert).mockImplementation(record => {
        const wait = record.state === 'queued' && [...disk.values()].some(row => row.state === 'confirming')
          ? new Promise<void>(resolve => { finishQueuedWrite = resolve; }) : undefined;
        const write = tail.then(() => wait).then(() => save(record));
        tail = write;
        return write;
      });
      await send('refused');
      await vi.advanceTimersByTimeAsync(0);
      expect(finishQueuedWrite).toBeDefined();
      archive();
      finishQueuedWrite!();
      await vi.advanceTimersByTimeAsync(0);
      vi.mocked(outbox.upsert).mockImplementation(save);
      sent.length = 0;
      await restart();
      await unarchive();
      expect(sent).toEqual([]);
      expect(pending()).toMatchObject([{ text: 'refused' }]);
    });

    it('stops the message when only the refreshed task list shows the archive', async () => {
      let release!: (ready: boolean) => void;
      const ready = new Promise<boolean>(resolve => { release = resolve; });
      await send('missed the archive', { beforeEnqueue: () => ready });
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toEqual([]);
      remoteProjectsStore.setDeviceSessions('device-1', 'Test Mac', [
        { id: SESSION_ID, status: 'archived', title: 'Archived task' } as Session,
      ], 'archived');
      release(true);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(sent).toEqual([]);
      expectKept('missed the archive', 'failed');
    });

    it('waits for this computer\'s own archive to be accepted before stopping the message', async () => {
      remoteProjectsStore.setDeviceSessions('device-1', 'Test Mac', [
        { id: SESSION_ID, status: 'active', title: 'Task' } as Session,
      ]);
      await send('archived from the list', { beforeEnqueue: () => new Promise<boolean>(() => {}) });
      const cancelled = remoteProjectsStore.beginPendingStatus('device-1', SESSION_ID, 'archived');
      expect(pending().some(entry => entry.remoteDelivery)).toBe(false);
      remoteProjectsStore.rollbackPendingStatus(cancelled);
      expect(pending().some(entry => entry.remoteDelivery)).toBe(false);
      remoteProjectsStore.completePendingStatus(remoteProjectsStore.beginPendingStatus('device-1', SESSION_ID, 'archived'));
      await vi.advanceTimersByTimeAsync(0);
      expectKept('archived from the list', 'failed');
    });

    it('still sends a new message to a task that is already archived', async () => {
      remoteProjectsStore.setDeviceSessions('device-1', 'Test Mac', [
        { id: SESSION_ID, status: 'archived', title: 'Archived task' } as Session,
      ], 'archived');
      await send('pick this up again');
      remoteProjectsStore.setDeviceSessions('device-1', 'Test Mac', [
        { id: SESSION_ID, status: 'archived', title: 'Archived task, renamed' } as Session,
      ], 'archived');
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toHaveLength(1);
    });

    it('keeps an annotated image in place when preparing it fails after the archive', async () => {
      const restore = vi.fn();
      await makerChatStore.sendMessage(SESSION_ID, 'see marks', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR, [{
        id: 'shot', name: 'shot.png', path: '', url: 'cindy-media://blobs/missing.png', ext: '.png', size: 5, category: 'image',
        mimeType: 'image/png', annotationStrokes: [{ points: [{ x: 0.1, y: 0.2 }, { x: 0.3, y: 0.4 }] }],
      }], undefined, { annotationBurnFailure: 'abort', onRemoteOptimisticFailure: restore });
      archive();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(pending()).toMatchObject([{ text: 'see marks', remoteDelivery: { state: 'failed' } }]);
      expect(disk.size).toBe(1);
      expect(restore).not.toHaveBeenCalled();
      await makerChatStore.retryRemotePendingMessage(SESSION_ID, pending()[0]!.clientId);
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toEqual([]);
      expect(restoreRemoteOptimisticDraft).toHaveBeenLastCalledWith(SESSION_ID, expect.objectContaining({
        attachments: [expect.objectContaining({ name: 'shot.png' })],
      }));
    });

    it('saves the stopped state again after one failed write', async () => {
      await send('disk hiccup', { beforeEnqueue: () => new Promise<boolean>(() => {}) });
      vi.mocked(window.electronAPI!.remoteOutbox!.upsert).mockRejectedValueOnce(new Error('disk busy'));
      archive();
      await vi.advanceTimersByTimeAsync(0);
      expect([...disk.values()]).toMatchObject([{ state: 'failed', needsDeliveryProof: true }]);
    });

    it('keeps the message in place when the archive arrives before it is saved', async () => {
      let saved!: () => void;
      vi.mocked(window.electronAPI!.remoteOutbox!.upsert).mockImplementationOnce(record => new Promise(resolve => {
        saved = () => {
          if (record.kind === 'message') disk.set(record.clientId, record);
          resolve(record);
        };
      }));
      const result = send('not saved yet');
      archive();
      saved();
      await expect(result).resolves.toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expectKept('not saved yet', 'failed');
      expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(0);
      expect(sent).toEqual([]);
    });

    it('drops kept messages once the archived task is deleted', async () => {
      await send('archived first', { beforeEnqueue: () => new Promise<boolean>(() => {}) });
      archive();
      await vi.advanceTimersByTimeAsync(0);
      expect(pending()).toHaveLength(1);
      patchStatus({ status: 'deleted' });
      await vi.advanceTimersByTimeAsync(0);
      expect(pending()).toHaveLength(0);
      expect(disk.size).toBe(0);
    });

    it('keeps the message when this computer archives the task itself', async () => {
      await send('archived here', { beforeEnqueue: () => new Promise<boolean>(() => {}) });
      const changed = vi.fn();
      const unsubscribe = makerChatStore.subscribe(SESSION_ID, changed);
      makerChatStore.purgeSession(SESSION_ID, { archived: true });
      await vi.advanceTimersByTimeAsync(0);
      expectKept('archived here', 'failed');
      expect(changed).toHaveBeenCalled();
      unsubscribe();
    });

    const listTask = (status: 'active' | 'archived', title = 'Task') => remoteProjectsStore.setDeviceSessions('device-1', 'Test Mac', [
      { id: SESSION_ID, status, title } as Session,
    ], status);

    it.each(['online', 'offline'])('does not send a restored message when the list already shows the archive (%s)', async network => {
      await send('from last run', { beforeEnqueue: () => new Promise<boolean>(() => {}) });
      await restart(() => {
        listTask('archived');
        if (network === 'offline') onDeviceLinkStatusChanged?.({ status: 'offline' });
      });
      onDeviceLinkStatusChanged?.({ status: 'online' });
      makerChatStore.resumeRemoteOptimisticSends(SESSION_ID);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(sent).toEqual([]);
      expectKept('from last run', 'failed');
    });

    it('stops a message the user retried while the task was still active', async () => {
      listTask('active');
      let ready!: (value: boolean) => void;
      await send('retried early', { beforeEnqueue: () => new Promise<boolean>(resolve => { ready = resolve; }) });
      archive();
      await vi.advanceTimersByTimeAsync(0);
      const { clientId } = pending()[0]!;
      patchStatus({ status: 'active', archivedAt: null });
      listTask('active', 'Restored');
      ready(true);
      let release!: () => void;
      const outbox = window.electronAPI!.remoteOutbox!;
      const save = vi.mocked(outbox.upsert).getMockImplementation()!;
      vi.mocked(outbox.upsert).mockImplementationOnce(async record => {
        await new Promise<void>(resolve => { release = resolve; });
        return save(record);
      });
      const retry = makerChatStore.retryRemotePendingMessage(SESSION_ID, clientId);
      await vi.advanceTimersByTimeAsync(0);
      listTask('archived');
      release();
      await retry;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(sent).toEqual([]);
      expectKept('retried early', 'failed');
    });

    it.each(['sent', 'steered'] as const)('stops a %s message when the list shows the archive while it is being saved', async mode => {
      const outbox = window.electronAPI!.remoteOutbox!;
      const save = vi.mocked(outbox.upsert).getMockImplementation()!;
      let saved!: () => void;
      vi.mocked(outbox.upsert).mockImplementationOnce(async record => {
        await new Promise<void>(resolve => { saved = resolve; });
        return save(record);
      });
      const steered = vi.fn();
      const invoke = deviceLinkInvoke.getMockImplementation()!;
      deviceLinkInvoke.mockImplementation(async (...args) => {
        if (args[1] === 'maker:input:steer') { steered(); return true; }
        return invoke(...args);
      });
      listTask('active');
      const result = mode === 'sent' ? send('being saved')
        : makerChatStore.steerMessage(SESSION_ID, 'being saved', MODEL, EFFORT, PERMISSION_MODE, WORKING_DIR, [attachment]);
      listTask('archived');
      saved();
      await result;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(steered).not.toHaveBeenCalled();
      expect(sent).toEqual([]);
      expect(pending()).toMatchObject([{ text: 'being saved', remoteDelivery: { state: expect.stringMatching(/^(failed|unconfirmed)$/) } }]);
      if (mode === 'sent') expectKept('being saved', 'failed');
    });

    it.each(['push', 'list'] as const)('keeps the loaded conversation on screen when the archive arrives by %s', async source => {
      const history = [
        serverMessage({ id: 'h1', sessionId: SESSION_ID, clientId: 'h1', role: 'user', content: 'earlier question', createdAt: '2026-08-01T00:00:00.000Z' }),
        serverMessage({ id: 'h2', sessionId: SESSION_ID, clientId: 'h2', role: 'assistant', content: 'earlier answer', createdAt: '2026-08-01T00:00:01.000Z' }),
      ];
      const invoke = deviceLinkInvoke.getMockImplementation()!;
      deviceLinkInvoke.mockImplementation(async (...args) => {
        if (args[1] === 'local-db:messages:view') return { version: 1, hasMore: false, items: [{ type: 'messages', messages: history }] };
        if (args[1] === 'local-db:messages:list') return history;
        return invoke(...args);
      });
      listTask('active');
      const shown = () => makerChatStore.getSnapshot(SESSION_ID).messages.map(message => message.clientId);
      const changed = vi.fn();
      const unsubscribe = makerChatStore.subscribe(SESSION_ID, changed);
      const leave = makerChatStore.enterView(SESSION_ID);
      makerChatStore.ensureInitialMessages(SESSION_ID);
      await vi.advanceTimersByTimeAsync(0);
      expect(shown()).toEqual(['h1', 'h2']);
      await send('left behind', { beforeEnqueue: () => new Promise<boolean>(() => {}) });
      const seen: number[] = [];
      const stopWatching = makerChatStore.subscribe(SESSION_ID, () => seen.push(shown().filter(id => id.startsWith('h')).length));
      if (source === 'push') archive();
      else listTask('archived');
      await vi.advanceTimersByTimeAsync(0);
      expect(seen.length).toBeGreaterThan(0);
      expect(new Set(seen)).toEqual(new Set([2]));
      expect(shown()).toEqual(['h1', 'h2']);
      expectKept('left behind', 'failed');
      expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus.isRunning).toBe(false);
      stopWatching();
      leave();
      const leaveAgain = makerChatStore.enterView(SESSION_ID);
      makerChatStore.ensureInitialMessages(SESSION_ID);
      await vi.advanceTimersByTimeAsync(0);
      expect(shown()).toEqual(['h1', 'h2']);
      expectKept('left behind', 'failed');
      leaveAgain();
      unsubscribe();
    });

    it('stops again when a restored task is archived a second time', async () => {
      listTask('archived');
      await send('sent on purpose', { beforeEnqueue: () => new Promise<boolean>(() => {}) });
      expect(pending().some(entry => entry.remoteDelivery)).toBe(false);
      patchStatus({ status: 'active', archivedAt: null });
      listTask('active', 'Restored');
      listTask('archived', 'Archived again');
      await vi.advanceTimersByTimeAsync(0);
      expectKept('sent on purpose', 'failed');
      expect(sent).toEqual([]);
    });

    it('writes a stopped message once however often the archive is reported', async () => {
      enqueue = async () => { throw new Error('[DEVICE_LINK_INVOKE_TIMEOUT] reply lost'); };
      lookup = async () => { throw new Error('[DEVICE_LINK_INVOKE_TIMEOUT] unavailable'); };
      await send('maybe arrived');
      await vi.advanceTimersByTimeAsync(0);
      const upsert = vi.mocked(window.electronAPI!.remoteOutbox!.upsert);
      const before = upsert.mock.calls.length;
      archive();
      archive();
      await vi.advanceTimersByTimeAsync(0);
      archive();
      await vi.advanceTimersByTimeAsync(0);
      expect(upsert.mock.calls).toHaveLength(before + 1);
      expectKept('maybe arrived', 'unconfirmed');
    });

    it.each(['this window only', 'another window started sending'])('keeps an unsent message honest after an offline retry (%s)', async owner => {
      await send('never left', { beforeEnqueue: () => new Promise<boolean>(() => {}) });
      archive();
      await vi.advanceTimersByTimeAsync(0);
      if (owner !== 'this window only') {
        for (const record of disk.values()) disk.set(record.clientId, { ...record, state: 'confirming', needsDeliveryProof: true, updatedAt: record.updatedAt + 1 });
      }
      deviceLinkInvoke.mockImplementation(async () => { throw new Error('[DEVICE_LINK_NOT_CONNECTED] offline'); });
      await makerChatStore.retryRemotePendingMessage(SESSION_ID, pending()[0]!.clientId);
      await vi.advanceTimersByTimeAsync(0);
      expectKept('never left', owner === 'this window only' ? 'failed' : 'unconfirmed');
      expect(sent).toEqual([]);
    });

    it('stops a waiting message even when the task is restored before the save finishes', async () => {
      const outbox = window.electronAPI!.remoteOutbox!;
      const save = vi.mocked(outbox.upsert).getMockImplementation()!;
      let saved!: () => void;
      vi.mocked(outbox.upsert).mockImplementationOnce(async record => {
        await new Promise<void>(resolve => { saved = resolve; });
        return save(record);
      });
      listTask('active');
      const result = send('archived and restored');
      listTask('archived');
      listTask('active', 'Restored');
      saved();
      await result;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(sent).toEqual([]);
      expectKept('archived and restored', 'failed');
    });

    it('stops a message archived between claiming it and sending it, and a restart does not send it', async () => {
      const outbox = window.electronAPI!.remoteOutbox!;
      const save = vi.mocked(outbox.upsert).getMockImplementation()!;
      let claimed!: () => void;
      const states: string[] = [];
      vi.mocked(outbox.upsert).mockImplementation(async record => {
        if (record.kind === 'message') states.push(record.state);
        if (record.state === 'confirming') await new Promise<void>(resolve => { claimed = resolve; });
        return save(record);
      });
      listTask('active');
      await send('claimed only');
      await vi.advanceTimersByTimeAsync(0);
      archive();
      await unarchive();
      claimed();
      await vi.advanceTimersByTimeAsync(0);
      expect(states).toEqual(['queued', 'confirming', 'failed']);
      expect(sent).toEqual([]);
      expectKept('claimed only', 'failed');
      expect([...disk.values()]).toMatchObject([{ state: 'failed' }]);
      await restart();
      await unarchive();
      expect(sent).toEqual([]);
      expectKept('claimed only', 'failed');
    });

    it('keeps a message the user sent to the archived task when an older list still shows it active', async () => {
      const listAt = (status: 'active' | 'archived', title: string, archivedAt: string | null) =>
        remoteProjectsStore.setDeviceSessions('device-1', 'Test Mac', [{ id: SESSION_ID, status, title, archivedAt } as Session], status);
      listAt('archived', 'Task', '2026-08-02T00:00:00.000Z');
      let release!: (ready: boolean) => void;
      await send('on purpose', { beforeEnqueue: () => new Promise<boolean>(resolve => { release = resolve; }) });
      listAt('active', 'Stale', null);
      listAt('archived', 'Again', '2026-08-02T00:00:00.000Z');
      archive();
      expect(pending().some(entry => entry.remoteDelivery)).toBe(false);
      release(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toHaveLength(1);
    });

    it('sends a new message without waiting for the ones that were stopped earlier', async () => {
      await send('left behind', { beforeEnqueue: () => new Promise<boolean>(() => {}) });
      archive();
      await vi.advanceTimersByTimeAsync(0);
      await send('new one');
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toHaveLength(1);
      expect(pending().find(entry => entry.text === 'left behind')?.remoteDelivery).toEqual({ state: 'failed' });
    });

    it('does not skip the check that was still running when the user retries', async () => {
      let release!: (ready: boolean) => void;
      await send('needs approval', { beforeEnqueue: () => new Promise<boolean>(resolve => { release = resolve; }) });
      archive();
      await vi.advanceTimersByTimeAsync(0);
      void makerChatStore.retryRemotePendingMessage(SESSION_ID, pending()[0]!.clientId);
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toEqual([]);
      release(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toEqual([]);
      expect(restoreRemoteOptimisticDraft).toHaveBeenLastCalledWith(SESSION_ID, expect.objectContaining({
        attachments: [expect.objectContaining({ name: 'notes.txt' })],
      }));
    });

    it.each(['queued', 'confirming'] as const)('sends a new message while the stopped one was still saving as %s', async state => {
      const outbox = window.electronAPI!.remoteOutbox!;
      const save = vi.mocked(outbox.upsert).getMockImplementation()!;
      let saved: (() => void) | undefined;
      vi.mocked(outbox.upsert).mockImplementation(async record => {
        if (!saved && record.state === state) await new Promise<void>(resolve => { saved = resolve; });
        return save(record);
      });
      const first = send('left behind');
      await vi.advanceTimersByTimeAsync(0);
      archive();
      const second = send('new one');
      await vi.advanceTimersByTimeAsync(0);
      saved!();
      await Promise.all([first, second]);
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toHaveLength(1);
      expect(pending().find(entry => entry.text === 'left behind')?.remoteDelivery).toEqual({ state: 'failed' });
      expect(pending().find(entry => entry.text === 'new one')?.remoteDelivery).toBeUndefined();
    });

    it.each(['push', 'list'] as const)('stops a message still being prepared when the archive arrives by %s and is undone', async source => {
      listTask('active');
      await send('left behind', { beforeEnqueue: () => new Promise<boolean>(() => {}) });
      const restore = vi.fn();
      const release = makerChatStore.beginRemoteOptimisticComposerTransition(SESSION_ID, undefined, restore);
      if (source === 'push') archive();
      else listTask('archived');
      patchStatus({ status: 'active', archivedAt: null });
      listTask('active', 'Restored');
      await send('being prepared', { onRemoteOptimisticFailure: restore });
      release();
      await vi.advanceTimersByTimeAsync(0);
      const [first] = pending();
      makerChatStore.discardRemotePendingMessage(SESSION_ID, first!.clientId, first!.remoteDelivery as { state: 'failed' });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(sent).toEqual([]);
      expectKept('being prepared', 'failed');
    });

    it('stops a message prepared during an earlier archive when the task is archived again', async () => {
      await send('left behind', { beforeEnqueue: () => new Promise<boolean>(() => {}) });
      listTask('archived');
      await vi.advanceTimersByTimeAsync(0);
      const restore = vi.fn();
      const release = makerChatStore.beginRemoteOptimisticComposerTransition(SESSION_ID, undefined, restore);
      listTask('active', 'Restored');
      archive();
      await send('being prepared', { onRemoteOptimisticFailure: restore });
      release();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(sent).toEqual([]);
      expect(pending().find(entry => entry.text === 'being prepared')?.remoteDelivery).toEqual({ state: 'failed' });
    });

    it('saves the stop at once when the archive arrives before the first save returns', async () => {
      const outbox = window.electronAPI!.remoteOutbox!;
      const save = vi.mocked(outbox.upsert).getMockImplementation()!;
      let reply!: () => void;
      vi.mocked(outbox.upsert).mockImplementationOnce(async record => {
        const stored = await save(record);
        await new Promise<void>(resolve => { reply = resolve; });
        return stored;
      });
      const result = send('saved but not confirmed');
      await vi.advanceTimersByTimeAsync(0);
      expect([...disk.values()]).toMatchObject([{ state: 'queued' }]);
      archive();
      await vi.advanceTimersByTimeAsync(0);
      expect([...disk.values()]).toMatchObject([{ state: 'failed' }]);
      reply();
      await result;
      await vi.advanceTimersByTimeAsync(0);
      expectKept('saved but not confirmed', 'failed');
      expect(sent).toEqual([]);
      await makerChatStore.retryRemotePendingMessage(SESSION_ID, pending()[0]!.clientId);
      expect(sent).toHaveLength(1);
    });

    it.each(['was still being prepared', 'is going back to the queue'])('saves the stop at once when the archive arrives while the message %s', async moment => {
      const outbox = window.electronAPI!.remoteOutbox!;
      const save = vi.mocked(outbox.upsert).getMockImplementation()!;
      const goingBack = moment === 'is going back to the queue';
      let reply: (() => void) | undefined;
      const holdReply = () => vi.mocked(outbox.upsert).mockImplementation(async record => {
        const stored = await save(record);
        const hold = !reply && record.kind === 'message' && record.queued.content === 'in between'
          && record.state === 'queued' && (!goingBack || sent.length > 0);
        if (hold) await new Promise<void>(resolve => { reply = resolve; });
        return stored;
      });
      let result: Promise<boolean>;
      if (goingBack) {
        enqueue = async () => { throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline'); };
        holdReply();
        result = send('in between');
        await vi.advanceTimersByTimeAsync(0);
        archive();
      } else {
        await send('left behind', { beforeEnqueue: () => new Promise<boolean>(() => {}) });
        const restore = vi.fn();
        const release = makerChatStore.beginRemoteOptimisticComposerTransition(SESSION_ID, undefined, restore);
        archive();
        holdReply();
        result = send('in between', { onRemoteOptimisticFailure: restore });
        release();
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(reply).toBeDefined();
      expect([...disk.values()].find(row => row.queued.content === 'in between')).toMatchObject({ state: 'failed' });
      reply!();
      await result;
      const attempts = sent.length;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(sent).toHaveLength(attempts);
      expect(pending().find(entry => entry.text === 'in between')?.remoteDelivery).toEqual({ state: 'failed' });
    });

    it('saves the stopped state on the next archive notice after both writes failed', async () => {
      await send('disk full', { beforeEnqueue: () => new Promise<boolean>(() => {}) });
      const upsert = vi.mocked(window.electronAPI!.remoteOutbox!.upsert);
      upsert.mockRejectedValueOnce(new Error('disk full')).mockRejectedValueOnce(new Error('disk full'));
      archive();
      await vi.advanceTimersByTimeAsync(0);
      expect([...disk.values()]).toMatchObject([{ state: 'queued' }]);
      archive();
      await vi.advanceTimersByTimeAsync(0);
      expect([...disk.values()]).toMatchObject([{ state: 'failed' }]);
      const writes = upsert.mock.calls.length;
      archive();
      await vi.advanceTimersByTimeAsync(0);
      expect(upsert.mock.calls).toHaveLength(writes);
    });

    it('does not send a message another window already stopped', async () => {
      await send('stopped elsewhere', { beforeEnqueue: async () => {
        for (const record of disk.values()) disk.set(record.clientId, { ...record, state: 'failed', needsDeliveryProof: true, updatedAt: record.updatedAt + 1 });
        return true;
      } });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(sent).toEqual([]);
      expectKept('stopped elsewhere', 'failed');
      await makerChatStore.retryRemotePendingMessage(SESSION_ID, pending()[0]!.clientId);
      expect(sent).toHaveLength(1);
    });

    it.each(['loading', 'updating attachments'])('shows unconfirmed when saving while %s finds the message was being sent elsewhere', async moment => {
      await send('sent elsewhere', { beforeEnqueue: () => new Promise<boolean>(() => {}) });
      const claimElsewhere = () => {
        for (const record of disk.values()) disk.set(record.clientId, { ...record, state: 'confirming', needsDeliveryProof: true, updatedAt: record.updatedAt + 1 });
      };
      if (moment === 'loading') {
        const outbox = window.electronAPI!.remoteOutbox!;
        await restart(() => {
          vi.mocked(outbox.list).mockImplementationOnce(async () => {
            const loaded = structuredClone([...disk.values()]);
            claimElsewhere();
            return loaded;
          });
          archive();
        });
      } else {
        archive();
        await vi.advanceTimersByTimeAsync(0);
        claimElsewhere();
        updateRemoteOutboxMessageAttachments(SESSION_ID, pending()[0]!.clientId, [attachment]);
      }
      await vi.advanceTimersByTimeAsync(0);
      expectKept('sent elsewhere', 'unconfirmed');
      expect(sent).toEqual([]);
    });

    it('still drops the message when the task is deleted instead', async () => {
      await send('goes with the task', { beforeEnqueue: () => new Promise<boolean>(() => {}) });
      patchStatus({ status: 'deleted' });
      await vi.advanceTimersByTimeAsync(0);
      expect(pending()).toHaveLength(0);
      expect(disk.size).toBe(0);
    });
  });

  it.each(['archived', 'deleted'] as const)(
    'keeps a remotely %s task purged when late session frames arrive',
    (status) => {
      remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
      makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
        sessionId: SESSION_ID,
        status: 'running',
        tokenUsage: 0,
        contextTokens: 0,
        contextWindow: 0,
        isRunning: true,
      });

      onRemotePush?.({
        deviceId: 'device-1',
        channel: 'local-db:sessions:patched',
        payload: { sessionId: SESSION_ID, patch: { status } },
      });
      expect(makerChatStore.__hasSessionForTest(SESSION_ID)).toBe(false);

      onRemotePush?.({
        deviceId: 'device-1',
        channel: 'local-db:messages:created',
        payload: {
          sessionId: SESSION_ID,
          message: serverMessage({
            id: 'late-row',
            sessionId: SESSION_ID,
            clientId: 'late-user',
            role: 'user',
            content: 'late message',
            createdAt: '2026-08-02T00:00:00.000Z',
          }),
        },
      });
      onRemotePush?.({
        deviceId: 'device-1',
        channel: 'maker:event',
        payload: {
          sessionId: SESSION_ID,
          event: {
            type: 'status',
            data: {
              status: 'running',
              isRunning: true,
              tokenUsage: 0,
              contextTokens: 0,
              contextWindow: 0,
            },
          },
        },
      });
      onRemotePush?.({
        deviceId: 'device-1',
        channel: 'maker:input:projection',
        payload: projection(SESSION_ID),
      });
      expect(makerChatStore.__hasSessionForTest(SESSION_ID)).toBe(false);

      if (status === 'archived') {
        remoteProjectsStore.setDeviceSessions('device-1', 'Test Mac', [
          {
            id: SESSION_ID,
            status: 'active',
            title: 'Restored task',
          } as Session,
        ]);
        onRemotePush?.({
          deviceId: 'device-1',
          channel: 'local-db:messages:created',
          payload: {
            sessionId: SESSION_ID,
            message: serverMessage({
              id: 'restored-row',
              sessionId: SESSION_ID,
              clientId: 'restored-user',
              role: 'user',
              content: 'after unarchive',
              createdAt: '2026-08-02T00:01:00.000Z',
            }),
          },
        });
        expect(makerChatStore.__hasSessionForTest(SESSION_ID)).toBe(true);
      }
    },
  );

  it('keeps the archived tombstone through an optimistic unarchive until the write confirms', () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    remoteProjectsStore.setDeviceSessions(
      'device-1',
      'Test Mac',
      [{ id: SESSION_ID, status: 'archived', title: 'Archived task' } as Session],
      'archived',
    );
    onRemotePush?.({
      deviceId: 'device-1',
      channel: 'local-db:sessions:patched',
      payload: { sessionId: SESSION_ID, patch: { status: 'archived' } },
    });
    const lateMessage = (id: string) => ({
      deviceId: 'device-1',
      channel: 'local-db:messages:created',
      payload: {
        sessionId: SESSION_ID,
        message: serverMessage({
          id,
          sessionId: SESSION_ID,
          clientId: `${id}-client`,
          role: 'user',
          content: id,
          createdAt: '2026-08-02T00:00:00.000Z',
        }),
      },
    });

    const token = remoteProjectsStore.beginPendingStatus('device-1', SESSION_ID, 'active');
    expect(
      remoteProjectsStore.getMergedRemoteSessions().find((s) => s.id === SESSION_ID)?.status,
    ).toBe('active');
    onRemotePush?.(lateMessage('during-write'));
    expect(makerChatStore.__hasSessionForTest(SESSION_ID)).toBe(false);

    remoteProjectsStore.rollbackPendingStatus(token);
    onRemotePush?.(lateMessage('after-rollback'));
    expect(makerChatStore.__hasSessionForTest(SESSION_ID)).toBe(false);

    makerChatStore.releaseRemoteArchivedTombstone(SESSION_ID, 'device-1');
    onRemotePush?.(lateMessage('after-restore'));
    expect(makerChatStore.__hasSessionForTest(SESSION_ID)).toBe(true);
  });

  it('cancels a remote optimistic send that is still in preflight when the session is cleared', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    let resolvePreflight!: (value: boolean) => void;
    const preflight = new Promise<boolean>((resolve) => {
      resolvePreflight = resolve;
    });
    let enqueueCalls = 0;
    deviceLinkInvoke.mockImplementation(async (deviceId, channel, args) => {
      expect(deviceId).toBe('device-1');
      if (channel === 'maker:input:clear-session') return projection(SESSION_ID);
      if (channel === 'maker:close-session') return undefined;
      if (channel === 'maker:input:enqueue') {
        enqueueCalls += 1;
        const item = args[1] as AgentInputQueuedMessage;
        return projection(SESSION_ID, { pendingQueue: [item] });
      }
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    const send = makerChatStore.sendMessage(
      SESSION_ID,
      'must be cancelled by clear',
      MODEL,
      EFFORT,
      PERMISSION_MODE,
      WORKING_DIR,
      undefined,
      undefined,
      { beforeEnqueue: () => preflight },
    );
    await expect(send).resolves.toBe(true);
    makerChatStore.clearSession(SESSION_ID);
    await flushPromises();
    resolvePreflight(true);

    await expect(send).resolves.toBe(true);
    await flushPromises();
    expect(enqueueCalls).toBe(0);
  });

  it.each(['send', 'steer'] as const)(
    'rejects a pre-registration %s continuation after clear and leaves one caller-owned restore',
    async (deliveryMode) => {
      remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
      const restore = vi.fn();
      const release = makerChatStore.beginRemoteOptimisticComposerTransition(
        SESSION_ID,
        undefined,
        restore,
      );
      const dispatchedChannels: string[] = [];
      deviceLinkInvoke.mockImplementation(async (_deviceId, channel) => {
        dispatchedChannels.push(channel);
        if (channel === 'maker:input:clear-session') return projection(SESSION_ID);
        if (channel === 'maker:close-session') return undefined;
        throw new Error(`unexpected remote channel: ${channel}`);
      });

      makerChatStore.clearSession(SESSION_ID);
      await flushPromises();

      const accepted = await (deliveryMode === 'steer'
        ? makerChatStore.steerMessage(
            SESSION_ID,
            'late clear transition',
            MODEL,
            EFFORT,
            PERMISSION_MODE,
            WORKING_DIR,
            undefined,
            undefined,
            { onRemoteOptimisticFailure: restore },
          )
        : makerChatStore.sendMessage(
            SESSION_ID,
            'late clear transition',
            MODEL,
            EFFORT,
            PERMISSION_MODE,
            WORKING_DIR,
            undefined,
            undefined,
            { onRemoteOptimisticFailure: restore },
          ));

      expect(accepted).toBe(false);
      expect(dispatchedChannels).not.toContain('maker:input:enqueue');
      expect(dispatchedChannels).not.toContain('maker:input:steer');
      if (!accepted) restore('caller-owned-restore');
      release();
      expect(restore).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps a send local while clear is waiting for its remote guard', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    let resolveClear!: (value: AgentInputProjection) => void;
    let enqueueCalls = 0;
    deviceLinkInvoke.mockImplementation(async (deviceId, channel, args) => {
      expect(deviceId).toBe('device-1');
      if (channel === 'maker:input:clear-session') {
        return new Promise<AgentInputProjection>((resolve) => {
          resolveClear = resolve;
        });
      }
      if (channel === 'maker:close-session') return undefined;
      if (channel === 'maker:input:enqueue') {
        enqueueCalls += 1;
        return projection(SESSION_ID, { pendingQueue: [args[1] as AgentInputQueuedMessage] });
      }
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    makerChatStore.clearSession(SESSION_ID);
    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'blocked during clear',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
      ),
    ).resolves.toBe(true);
    expect(enqueueCalls).toBe(0);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({ content: 'blocked during clear', isPendingPersist: true }),
    ]);

    resolveClear(projection(SESSION_ID));
    await vi.advanceTimersByTimeAsync(0);
    expect(enqueueCalls).toBe(1);
  });

  it('keeps a clear-fenced send local after invoke rejection and dispatches it on reconnect ACK', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    let clearAttempts = 0;
    let online = false;
    let clearedAt: string | undefined;
    let enqueueCalls = 0;
    let enqueueOpts: unknown;
    deviceLinkInvoke.mockImplementation(async (deviceId, channel, args) => {
      expect(deviceId).toBe('device-1');
      if (channel === 'maker:input:clear-session') {
        clearAttempts += 1;
        clearedAt = args[1] as string;
        if (clearAttempts === 1) throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline');
        if (!online) throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline');
        return projection(SESSION_ID, { clearBoundaryMs: Date.parse(clearedAt) - 10_000 });
      }
      if (channel === 'maker:close-session') return undefined;
      if (channel === 'maker:input:enqueue') {
        enqueueCalls += 1;
        enqueueOpts = args[2];
        return projection(SESSION_ID, {
          clearBoundaryMs: Date.parse(clearedAt!) - 10_000,
          pendingQueue: [args[1] as AgentInputQueuedMessage],
        });
      }
      if (channel === 'maker:input:get-projection') {
        return projection(SESSION_ID, { clearBoundaryMs: Date.parse(clearedAt!) - 10_000 });
      }
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await makerChatStore.clearSession(SESSION_ID);
    expect(clearAttempts).toBe(1);

    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'send after offline clear',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
      ),
    ).resolves.toBe(true);
    await flushPromises();

    expect(enqueueCalls).toBe(0);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({ content: 'send after offline clear', isPendingPersist: true }),
    ]);

    online = true;
    onPresenceChanged?.({ deviceId: 'device-1', online: true });
    await flushPromises();
    await flushPromises();

    expect(clearAttempts).toBeGreaterThanOrEqual(2);
    expect(enqueueCalls).toBe(1);
    expect(enqueueOpts).toEqual({
      sendAtMs: expect.any(Number),
      expectedClearBoundaryMs: Date.parse(clearedAt!) - 10_000,
    });
  });

  it('reconciles an ambiguous clear response loss before retrying the destructive clear', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    const baselineBoundary = Date.parse('2026-08-03T00:00:00.000Z');
    const appliedBoundary = baselineBoundary + 1_000;
    onInputProjection?.(projection(SESSION_ID, { clearBoundaryMs: baselineBoundary }));
    let online = false;
    let clearAttempts = 0;
    let projectionProbes = 0;
    let enqueueCalls = 0;
    let enqueueOpts: unknown;
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:clear-session') {
        clearAttempts += 1;
        if (clearAttempts === 1) {
          throw new Error('[DEVICE_LINK_NOT_CONNECTED] response lost after host clear');
        }
        return projection(SESSION_ID, { clearBoundaryMs: appliedBoundary + clearAttempts });
      }
      if (channel === 'maker:input:get-projection') {
        projectionProbes += 1;
        if (!online) throw new Error('[DEVICE_LINK_NOT_CONNECTED] host still offline');
        return projection(SESSION_ID, { clearBoundaryMs: appliedBoundary });
      }
      if (channel === 'maker:close-session') return undefined;
      if (channel === 'maker:input:enqueue') {
        enqueueCalls += 1;
        enqueueOpts = args[2];
        return projection(SESSION_ID, {
          clearBoundaryMs: appliedBoundary,
          pendingQueue: [args[1] as AgentInputQueuedMessage],
        });
      }
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await makerChatStore.clearSession(SESSION_ID);
    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'send after lost clear ACK',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
      ),
    ).resolves.toBe(true);
    expect(enqueueCalls).toBe(0);

    await flushPromises();
    projectionProbes = 0;
    online = true;
    onPresenceChanged?.({ deviceId: 'device-1', online: true });
    await flushPromises();
    await flushPromises();

    expect(projectionProbes).toBe(1);
    expect(clearAttempts).toBe(1);
    expect(enqueueCalls).toBe(1);
    expect(enqueueOpts).toEqual({
      sendAtMs: expect.any(Number),
      expectedClearBoundaryMs: baselineBoundary,
    });
  });

  it('does not acknowledge a pending clear from an equal stale boundary replay', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    const baselineBoundary = Date.parse('2026-08-03T00:00:00.000Z');
    onInputProjection?.(projection(SESSION_ID, { clearBoundaryMs: baselineBoundary }));
    let clearAttempts = 0;
    let enqueueCalls = 0;
    let online = false;
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:clear-session') {
        clearAttempts += 1;
        throw new Error('[DEVICE_LINK_NOT_CONNECTED] response lost after host clear');
      }
      if (channel === 'maker:close-session') return undefined;
      if (channel === 'maker:input:enqueue') {
        enqueueCalls += 1;
        return projection(SESSION_ID, {
          clearBoundaryMs: baselineBoundary,
          pendingQueue: [args[1] as AgentInputQueuedMessage],
        });
      }
      if (channel === 'maker:input:get-projection') {
        if (!online) throw new Error('[DEVICE_LINK_NOT_CONNECTED] host still offline');
        return projection(SESSION_ID, { clearBoundaryMs: baselineBoundary });
      }
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await makerChatStore.clearSession(SESSION_ID);
    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'still fenced after stale replay',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
      ),
    ).resolves.toBe(true);

    onInputProjection?.(projection(SESSION_ID, { clearBoundaryMs: baselineBoundary }));
    await flushPromises();

    expect(clearAttempts).toBe(1);
    expect(enqueueCalls).toBe(0);
  });

  it('retries clear only after a projection proves the first attempt was not applied', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    const baselineBoundary = Date.parse('2026-08-03T00:00:00.000Z');
    const appliedBoundary = baselineBoundary + 1_000;
    onInputProjection?.(projection(SESSION_ID, { clearBoundaryMs: baselineBoundary }));
    let clearAttempts = 0;
    let projectionProbes = 0;
    let enqueueCalls = 0;
    let online = false;
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:clear-session') {
        clearAttempts += 1;
        if (clearAttempts === 1) {
          throw new Error('[DEVICE_LINK_NOT_CONNECTED] request delivery uncertain');
        }
        return projection(SESSION_ID, { clearBoundaryMs: appliedBoundary });
      }
      if (channel === 'maker:input:get-projection') {
        projectionProbes += 1;
        if (!online) throw new Error('[DEVICE_LINK_NOT_CONNECTED] host still offline');
        return projection(SESSION_ID, { clearBoundaryMs: baselineBoundary });
      }
      if (channel === 'maker:close-session') return undefined;
      if (channel === 'maker:input:enqueue') {
        enqueueCalls += 1;
        return projection(SESSION_ID, {
          clearBoundaryMs: appliedBoundary,
          pendingQueue: [args[1] as AgentInputQueuedMessage],
        });
      }
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await makerChatStore.clearSession(SESSION_ID);
    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'send after proved retry',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
      ),
    ).resolves.toBe(true);

    await flushPromises();
    projectionProbes = 0;
    online = true;
    onPresenceChanged?.({ deviceId: 'device-1', online: true });
    await flushPromises();
    await flushPromises();
    await flushPromises();

    expect(projectionProbes).toBe(1);
    expect(clearAttempts).toBe(2);
    expect(enqueueCalls).toBe(1);
  });

  it('keeps an ambiguous clear fenced when the reconciliation projection also fails', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    const baselineBoundary = Date.parse('2026-08-03T00:00:00.000Z');
    onInputProjection?.(projection(SESSION_ID, { clearBoundaryMs: baselineBoundary }));
    let clearAttempts = 0;
    let projectionProbes = 0;
    let enqueueCalls = 0;
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:clear-session') {
        clearAttempts += 1;
        if (clearAttempts === 1) {
          throw new Error('[DEVICE_LINK_NOT_CONNECTED] request delivery uncertain');
        }
        return projection(SESSION_ID, { clearBoundaryMs: baselineBoundary + 1_000 });
      }
      if (channel === 'maker:input:get-projection') {
        projectionProbes += 1;
        throw new Error('[DEVICE_LINK_NOT_CONNECTED] projection unavailable');
      }
      if (channel === 'maker:close-session') return undefined;
      if (channel === 'maker:input:enqueue') {
        enqueueCalls += 1;
        return projection(SESSION_ID, {
          pendingQueue: [args[1] as AgentInputQueuedMessage],
        });
      }
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await makerChatStore.clearSession(SESSION_ID);
    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'still fenced after failed probe',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
      ),
    ).resolves.toBe(true);

    onPresenceChanged?.({ deviceId: 'device-1', online: true });
    await flushPromises();
    await flushPromises();

    expect(projectionProbes).toBeGreaterThanOrEqual(1);
    expect(clearAttempts).toBe(1);
    expect(enqueueCalls).toBe(0);
  });

  it('accepts a direct clear response even when the host boundary equals the baseline', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    const baselineBoundary = Date.parse('2026-08-03T00:00:00.000Z');
    onInputProjection?.(projection(SESSION_ID, { clearBoundaryMs: baselineBoundary }));
    let enqueueCalls = 0;
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:clear-session') {
        return projection(SESSION_ID, { clearBoundaryMs: baselineBoundary });
      }
      if (channel === 'maker:close-session') return undefined;
      if (channel === 'maker:input:enqueue') {
        enqueueCalls += 1;
        return projection(SESSION_ID, {
          clearBoundaryMs: baselineBoundary,
          pendingQueue: [args[1] as AgentInputQueuedMessage],
        });
      }
      if (channel === 'maker:input:get-projection') {
        return projection(SESSION_ID, { clearBoundaryMs: baselineBoundary });
      }
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await makerChatStore.clearSession(SESSION_ID);
    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'send after same-millisecond clear',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
      ),
    ).resolves.toBe(true);
    await flushPromises();

    expect(enqueueCalls).toBe(1);
  });

  it('does not reset a remote owner fence for repeated online presence updates', () => {
    const deviceId = 'device-1';
    remoteProjectsStore.setDeviceSessions(deviceId, 'Test Mac', [
      { id: SESSION_ID, status: 'active', title: 'initial' } as Session,
    ]);

    onPresenceChanged?.({ deviceId, online: true });
    onRemotePush?.({
      deviceId,
      channel: 'local-db:sessions:patched',
      payload: { sessionId: SESSION_ID, patch: { title: 'generation-5' } },
      ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 5 },
    });
    expect(remoteProjectsStore.getDeviceSessions(deviceId)[0]?.title).toBe('generation-5');

    onPresenceChanged?.({ deviceId, online: true });
    onRemotePush?.({
      deviceId,
      channel: 'local-db:sessions:patched',
      payload: { sessionId: SESSION_ID, patch: { title: 'stale-generation-4' } },
      ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 4 },
    });
    expect(remoteProjectsStore.getDeviceSessions(deviceId)[0]?.title).toBe('generation-5');

    onPresenceChanged?.({ deviceId, online: false });
    onPresenceChanged?.({ deviceId, online: true });
    onRemotePush?.({
      deviceId,
      channel: 'local-db:sessions:patched',
      payload: { sessionId: SESSION_ID, patch: { title: 'generation-1-after-restart' } },
      ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
    });
    expect(remoteProjectsStore.getDeviceSessions(deviceId)[0]?.title).toBe(
      'generation-1-after-restart',
    );
  });

  it('rejects stale local-owner frames before they can advance the remote fence', () => {
    const deviceId = 'device-1';
    remoteProjectsStore.setDeviceSessions(deviceId, 'Test Mac', [
      { id: SESSION_ID, status: 'active', title: 'initial' } as Session,
    ]);
    setDataOwnerGeneration('owner-a', 2);

    const stalePush = {
      deviceId,
      channel: 'local-db:sessions:patched',
      payload: { sessionId: SESSION_ID, patch: { title: 'stale' } },
      ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 5 },
    };
    onRemotePush?.(stalePush, { dataOwnerId: 'owner-a', ownerGeneration: 1 });
    expect(remoteProjectsStore.getDeviceSessions(deviceId)[0]?.title).toBe('initial');

    onRemotePush?.(
      {
        ...stalePush,
        payload: { sessionId: SESSION_ID, patch: { title: 'updated' } },
        ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
      },
      { dataOwnerId: 'owner-a', ownerGeneration: 2 },
    );
    expect(remoteProjectsStore.getDeviceSessions(deviceId)[0]?.title).toBe('updated');
  });

  it.each(['send', 'steer'] as const)(
    'discards an already-accepted annotated %s when clear wins before materialization',
    async (deliveryMode) => {
      remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
      if (deliveryMode === 'steer') {
        makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
          sessionId: SESSION_ID,
          status: 'running',
          tokenUsage: 0,
          contextTokens: 0,
          contextWindow: 0,
          isRunning: true,
        });
      }
      let resolveMaterialize!: (value: {
        url: string;
        name: string;
        ext: string;
        mimeType: string;
        size: number;
      }) => void;
      vi.mocked(window.electronAPI.cacheMediaForSession).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveMaterialize = resolve;
          }),
      );
      const dispatchedChannels: string[] = [];
      deviceLinkInvoke.mockImplementation(async (_deviceId, channel) => {
        dispatchedChannels.push(channel);
        if (channel === 'maker:input:clear-session') return projection(SESSION_ID);
        if (channel === 'maker:close-session') return undefined;
        if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
        throw new Error(`unexpected remote channel: ${channel}`);
      });
      const sharedAttachment: AttachedFile = {
        id: 'shared-annotation-source',
        name: 'shared.png',
        path: '',
        ext: '.png',
        size: 1,
        category: 'image',
        mimeType: 'image/png',
        url: 'xdt-image://source/shared.png',
        cacheUrlShared: true,
      };
      const restore = vi.fn();

      const pending =
        deliveryMode === 'steer'
          ? makerChatStore.steerMessage(
              SESSION_ID,
              'late steer',
              MODEL,
              EFFORT,
              PERMISSION_MODE,
              WORKING_DIR,
              [sharedAttachment],
              undefined,
              { onRemoteOptimisticFailure: restore },
            )
          : makerChatStore.sendMessage(
              SESSION_ID,
              'late send',
              MODEL,
              EFFORT,
              PERMISSION_MODE,
              WORKING_DIR,
              [sharedAttachment],
              undefined,
              { onRemoteOptimisticFailure: restore },
            );
      await flushPromises();
      expect(window.electronAPI.cacheMediaForSession).toHaveBeenCalledTimes(1);
      expect(setRemoteOptimisticAttachmentUrls).toHaveBeenLastCalledWith([sharedAttachment.url]);
      await expect(pending).resolves.toBe(true);

      makerChatStore.clearSession(SESSION_ID);
      await flushPromises();
      resolveMaterialize({
        url: 'xdt-image://text-delta-batching/private.png',
        name: 'private.png',
        ext: '.png',
        mimeType: 'image/png',
        size: 1,
      });

      await flushPromises();
      expect(restore).not.toHaveBeenCalled();
      expect(setRemoteOptimisticAttachmentUrls).toHaveBeenLastCalledWith([]);
      expect(dispatchedChannels).not.toContain('maker:input:enqueue');
      expect(dispatchedChannels).not.toContain('maker:input:steer');
    },
  );

  it.each(['send', 'steer'] as const)(
    'restores an old-owner annotated %s before its late materialization can dispatch',
    async (deliveryMode) => {
      remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
      if (deliveryMode === 'steer') {
        makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
          sessionId: SESSION_ID,
          status: 'running',
          tokenUsage: 0,
          contextTokens: 0,
          contextWindow: 0,
          isRunning: true,
        });
      }
      let resolveMaterialize!: (value: {
        url: string;
        name: string;
        ext: string;
        mimeType: string;
        size: number;
      }) => void;
      vi.mocked(window.electronAPI.cacheMediaForSession).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveMaterialize = resolve;
          }),
      );
      const sharedAttachment: AttachedFile = {
        id: 'old-owner-annotation-source',
        name: 'old-owner.png',
        path: '',
        ext: '.png',
        size: 1,
        category: 'image',
        mimeType: 'image/png',
        url: 'xdt-image://source/old-owner.png',
        cacheUrlShared: true,
      };
      const restore = vi.fn();

      const pending =
        deliveryMode === 'steer'
          ? makerChatStore.steerMessage(
              SESSION_ID,
              'old-owner steer',
              MODEL,
              EFFORT,
              PERMISSION_MODE,
              WORKING_DIR,
              [sharedAttachment],
              undefined,
              { onRemoteOptimisticFailure: restore },
            )
          : makerChatStore.sendMessage(
              SESSION_ID,
              'old-owner send',
              MODEL,
              EFFORT,
              PERMISSION_MODE,
              WORKING_DIR,
              [sharedAttachment],
              undefined,
              { onRemoteOptimisticFailure: restore },
            );
      await flushPromises();
      expect(window.electronAPI.cacheMediaForSession).toHaveBeenCalledTimes(1);
      await expect(pending).resolves.toBe(true);

      makerChatStore.cancelRemoteOptimisticSendsForDataOwnerBoundary();
      expect(restore).toHaveBeenCalledWith(expect.any(String), expect.any(Error));
      setDataOwnerGeneration('owner-b');
      resolveMaterialize({
        url: 'xdt-image://text-delta-batching/private.png',
        name: 'private.png',
        ext: '.png',
        mimeType: 'image/png',
        size: 1,
      });

      await flushPromises();
      expect(restore).toHaveBeenCalledTimes(1);
      expect(deviceLinkInvoke).not.toHaveBeenCalled();
      expect(makerChatStore.getSnapshot(SESSION_ID).messages).toHaveLength(0);
      expect(makerChatStore.getSnapshot(SESSION_ID).pendingQueue).toHaveLength(0);
    },
  );

  it('drains multiple remote messages in FIFO order and keeps the pinned route after mirror clear', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID,
      status: 'running',
      tokenUsage: 0,
      contextTokens: 0,
      contextWindow: 0,
      isRunning: true,
    });
    let online = false;
    const sentTexts: string[] = [];
    deviceLinkInvoke.mockImplementation(async (deviceId, channel, args) => {
      expect(deviceId).toBe('device-1');
      if (channel === 'maker:input:enqueue') {
        const item = args[1] as AgentInputQueuedMessage;
        if (!online) throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] target offline');
        sentTexts.push(item.text);
        return projection(SESSION_ID, { pendingQueue: [item] });
      }
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'first offline',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
      ),
    ).resolves.toBe(true);
    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'second offline',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
      ),
    ).resolves.toBe(true);
    expect(sentTexts).toEqual([]);

    online = true;
    remoteProjectsStore.clear();
    onPresenceChanged?.({ deviceId: 'device-1', online: true });
    await vi.advanceTimersByTimeAsync(0);

    expect(sentTexts).toEqual(['first offline', 'second offline']);
    expect(
      deviceLinkInvoke.mock.calls
        .filter(([, channel]) => channel === 'maker:input:enqueue')
        .every(([deviceId]) => deviceId === 'device-1'),
    ).toBe(true);
  });

  it('keeps click FIFO when an annotated message materializes after a later plain message', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID,
      status: 'running',
      tokenUsage: 0,
      contextTokens: 0,
      contextWindow: 0,
      isRunning: true,
    });
    let resolveMaterialize!: (value: {
      url: string;
      name: string;
      ext: string;
      mimeType: string;
      size: number;
    }) => void;
    vi.mocked(window.electronAPI.cacheMediaForSession).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveMaterialize = resolve;
        }),
    );
    const sentTexts: string[] = [];
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:enqueue') {
        const item = args[1] as AgentInputQueuedMessage;
        sentTexts.push(item.text);
        return projection(SESSION_ID, { pendingQueue: [item] });
      }
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      throw new Error(`unexpected remote channel: ${channel}`);
    });
    const attachment: AttachedFile = {
      id: 'fifo-materializing-source',
      name: 'fifo-materializing.png',
      path: '',
      ext: '.png',
      size: 1,
      category: 'image',
      mimeType: 'image/png',
      url: 'xdt-image://source/fifo-materializing.png',
      cacheUrlShared: true,
    };

    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'first annotated',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
        [attachment],
      ),
    ).resolves.toBe(true);
    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'second plain',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
      ),
    ).resolves.toBe(true);
    await flushPromises();
    expect(sentTexts).toEqual([]);

    resolveMaterialize({
      url: 'xdt-image://text-delta-batching/fifo-private.png',
      name: 'fifo-private.png',
      ext: '.png',
      mimeType: 'image/png',
      size: 1,
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(sentTexts).toEqual(['first annotated', 'second plain']);
  });

  it('reruns a deferred remote preflight after the connection recovers', async () => {
    remoteProjectsStore.pinSessionOrigin('device-1', SESSION_ID);
    let online = false;
    let preflightCalls = 0;
    const beforeEnqueue = vi.fn(async () => {
      preflightCalls += 1;
      if (!online) throw new Error('[DEVICE_LINK_NOT_CONNECTED] remote preflight deferred');
      return true;
    });
    const sentTexts: string[] = [];
    deviceLinkInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:enqueue') {
        const item = args[1] as AgentInputQueuedMessage;
        sentTexts.push(item.text);
        return projection(SESSION_ID, { pendingQueue: [item] });
      }
      if (channel === 'maker:input:get-projection') return projection(SESSION_ID);
      throw new Error(`unexpected remote channel: ${channel}`);
    });

    await expect(
      makerChatStore.sendMessage(
        SESSION_ID,
        'wait for preflight',
        MODEL,
        EFFORT,
        PERMISSION_MODE,
        WORKING_DIR,
        undefined,
        undefined,
        { beforeEnqueue },
      ),
    ).resolves.toBe(true);
    expect(preflightCalls).toBe(1);
    expect(sentTexts).toEqual([]);

    online = true;
    onPresenceChanged?.({ deviceId: 'device-1', online: true });
    await vi.advanceTimersByTimeAsync(0);

    expect(preflightCalls).toBe(2);
    expect(sentTexts).toEqual(['wait for preflight']);
  });

  it('projects failed sampling metadata into live text and reloaded history', async () => {
    emitTextDelta('Opening from a failed attempt');
    vi.advanceTimersByTime(32);
    const persisted = serverMessage({
      id: 'failed-row', clientId: 'assistant-1', sessionId: SESSION_ID, role: 'assistant',
      content: 'Opening from a failed attempt', createdAt: new Date().toISOString(),
      agentMeta: { failedSamplingAttempt: { threadId: 'thread', turnId: 'turn', attempt: 1, itemId: 'item' },
        turnCompleted: false, turnCostUsd: 0.1 },
    });
    emitDbMessageCreated(persisted);
    const assertFailure = () => {
      const replies = makerChatStore.getSnapshot(SESSION_ID).messages.filter(message => message.role === 'assistant');
      expect(replies).toHaveLength(1);
      expect(replies[0]).toMatchObject({ content: persisted.content, failedSamplingAttempt: true, turnCompleted: false });
    };
    assertFailure();
    makerChatStore.purgeSession(SESSION_ID);
    vi.mocked(messageService.list).mockResolvedValueOnce([persisted]);
    makerChatStore.ensureInitialMessages(SESSION_ID);
    await flushPromises();
    assertFailure();
  });

  it('hydrates existing runtime messages with authoritative DB-created timestamps', () => {
    vi.setSystemTime(new Date('2026-06-15T00:00:30.000Z'));
    emitTextDelta('draft');
    vi.advanceTimersByTime(16);

    const runtime = makerChatStore.getSnapshot(SESSION_ID).messages[0];
    expect(runtime).toEqual(
      expect.objectContaining({
        clientId: 'assistant-1',
        role: 'assistant',
        content: 'draft',
        createdAt: '2026-06-15T00:00:30.016Z',
      }),
    );

    onDbMessageCreated?.({
      sessionId: SESSION_ID,
      message: {
        clientId: 'assistant-1',
        role: 'assistant',
        content: 'persisted',
        createdAt: '2026-06-15T00:00:05.000Z',
      },
    });

    const messages = makerChatStore.getSnapshot(SESSION_ID).messages;
    expect(messages.filter((m) => m.clientId === 'assistant-1')).toHaveLength(1);
    expect(messages[0]).toEqual(
      expect.objectContaining({
        clientId: 'assistant-1',
        role: 'assistant',
        content: 'persisted',
        isStreaming: false,
        createdAt: '2026-06-15T00:00:05.000Z',
      }),
    );
  });

  it('hydrates persisted thinking rows back to their start timestamp', () => {
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'thinking',
        source: 'claude-code',
        data: {
          stage: 'start',
          blockId: 'thinking-1',
          startedAt: Date.parse('2026-06-15T00:00:00.000Z'),
        },
      },
    });

    const runtime = makerChatStore.getSnapshot(SESSION_ID).messages[0];
    expect(runtime).toEqual(
      expect.objectContaining({
        clientId: 'thinking-1',
        role: 'thinking',
        isStreaming: true,
        createdAt: '2026-06-15T00:00:00.000Z',
      }),
    );

    onDbMessageCreated?.({
      sessionId: SESSION_ID,
      message: {
        clientId: 'thinking-1',
        role: 'thinking',
        content: {
          kind: 'thinking',
          text: 'done',
          durationMs: 5000,
          finishedAt: '2026-06-15T00:00:05.000Z',
          isRedacted: false,
        },
        createdAt: '2026-06-15T00:00:09.000Z',
      },
    });

    const messages = makerChatStore.getSnapshot(SESSION_ID).messages;
    expect(messages.filter((m) => m.clientId === 'thinking-1')).toHaveLength(1);
    expect(messages[0]).toEqual(
      expect.objectContaining({
        clientId: 'thinking-1',
        role: 'thinking',
        content: 'done',
        isStreaming: false,
        thinkingDurationMs: 5000,
        createdAt: '2026-06-15T00:00:00.000Z',
      }),
    );
  });

  it('preserves live pending interaction state on DB-created echoes', () => {
    emitInteractionRequest(
      {
        kind: 'ask_user_question',
        requestId: 'ask-live',
        questions: [{ question: 'Continue?', options: [{ label: 'Yes' }] }],
      },
      'ask-live-message',
    );
    emitInteractionRequest(
      {
        kind: 'plan_review',
        requestId: 'plan-live',
        plan: '# Plan',
        planFilePath: 'C:\\workspace\\plan.md',
      },
      'plan-live-message',
    );

    onDbMessageCreated?.({
      sessionId: SESSION_ID,
      message: {
        clientId: 'ask-live-message',
        role: 'ask_user',
        content: {
          status: 'pending',
          requestId: 'ask-live',
          questions: [{ question: 'Continue?', options: [{ label: 'Yes' }] }],
        },
        createdAt: '2026-06-15T00:00:01.000Z',
      },
    });
    onDbMessageCreated?.({
      sessionId: SESSION_ID,
      message: {
        clientId: 'plan-live-message',
        role: 'plan_review',
        content: {
          status: 'pending',
          requestId: 'plan-live',
          plan: '# Plan',
          planFilePath: 'C:\\workspace\\plan.md',
        },
        createdAt: '2026-06-15T00:00:02.000Z',
      },
    });

    const messages = makerChatStore.getSnapshot(SESSION_ID).messages;
    expect(messages.find((m) => m.clientId === 'ask-live-message')).toEqual(
      expect.objectContaining({
        role: 'ask_user',
        askUserStatus: 'pending',
        askUserRequestId: 'ask-live',
        createdAt: '2026-06-15T00:00:01.000Z',
      }),
    );
    expect(messages.find((m) => m.clientId === 'plan-live-message')).toEqual(
      expect.objectContaining({
        role: 'plan_review',
        planReviewStatus: 'pending',
        planReviewRequestId: 'plan-live',
        createdAt: '2026-06-15T00:00:02.000Z',
      }),
    );
  });

  it('preserves terminal interaction state on late initial DB-created echoes', async () => {
    emitInteractionRequest(
      {
        kind: 'ask_user_question',
        requestId: 'ask-terminal',
        questions: [{ question: 'Continue?', options: [{ label: 'Yes' }] }],
      },
      'ask-terminal-message',
    );
    emitInteractionRequest(
      {
        kind: 'plan_review',
        requestId: 'plan-terminal',
        plan: '# Plan',
        planFilePath: 'C:\\workspace\\plan.md',
      },
      'plan-terminal-message',
    );

    makerChatStore.answerUserQuestion(SESSION_ID, 'ask-terminal', { 'Continue?': 'Yes' });
    makerChatStore.respondToPlanReview(SESSION_ID, 'plan-terminal', false, 'Needs more detail');
    await flushPromises();

    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          clientId: 'ask-terminal-message',
          askUserStatus: 'answered',
          askUserReply: 'Continue?: Yes',
          askUserAnswers: { 'Continue?': 'Yes' },
        }),
        expect.objectContaining({
          clientId: 'plan-terminal-message',
          planReviewStatus: 'revised',
          planReviewFeedback: 'Needs more detail',
        }),
      ]),
    );

    onDbMessageCreated?.({
      sessionId: SESSION_ID,
      message: {
        clientId: 'ask-terminal-message',
        role: 'ask_user',
        content: {
          status: 'pending',
          requestId: 'ask-terminal',
          questions: [{ question: 'Continue?', options: [{ label: 'Yes' }] }],
        },
        createdAt: '2026-06-15T00:00:03.000Z',
      },
    });
    onDbMessageCreated?.({
      sessionId: SESSION_ID,
      message: {
        clientId: 'plan-terminal-message',
        role: 'plan_review',
        content: {
          status: 'pending',
          requestId: 'plan-terminal',
          plan: '# Plan',
          planFilePath: 'C:\\workspace\\plan.md',
        },
        createdAt: '2026-06-15T00:00:04.000Z',
      },
    });

    const messages = makerChatStore.getSnapshot(SESSION_ID).messages;
    expect(messages.find((m) => m.clientId === 'ask-terminal-message')).toEqual(
      expect.objectContaining({
        askUserStatus: 'answered',
        askUserReply: 'Continue?: Yes',
        askUserAnswers: { 'Continue?': 'Yes' },
        createdAt: '2026-06-15T00:00:03.000Z',
      }),
    );
    expect(messages.find((m) => m.clientId === 'plan-terminal-message')).toEqual(
      expect.objectContaining({
        planReviewStatus: 'revised',
        planReviewFeedback: 'Needs more detail',
        createdAt: '2026-06-15T00:00:04.000Z',
      }),
    );
  });

  it('preserves dismissed interaction state on stale pending hydration', () => {
    const ask = makerChatStore.__hydratePersistedMessageForTest(
      {
        clientId: 'ask-dismissed-message',
        role: 'ask_user',
        content: 'Continue?',
        isStreaming: false,
        askUserStatus: 'expired',
        askUserRequestId: 'ask-dismissed',
        createdAt: '2026-06-15T00:00:00.000Z',
      },
      {
        clientId: 'ask-dismissed-message',
        role: 'ask_user',
        content: 'Continue?',
        isStreaming: false,
        askUserStatus: 'pending',
        askUserRequestId: 'ask-dismissed',
        createdAt: '2026-06-15T00:00:03.000Z',
      },
    );
    const plan = makerChatStore.__hydratePersistedMessageForTest(
      {
        clientId: 'plan-dismissed-message',
        role: 'plan_review',
        content: '',
        isStreaming: false,
        planReviewStatus: 'expired',
        planReviewRequestId: 'plan-dismissed',
        planReviewPlan: '# Plan',
        planReviewFilePath: 'C:\\workspace\\plan.md',
        createdAt: '2026-06-15T00:00:01.000Z',
      },
      {
        clientId: 'plan-dismissed-message',
        role: 'plan_review',
        content: '',
        isStreaming: false,
        planReviewStatus: 'pending',
        planReviewRequestId: 'plan-dismissed',
        planReviewPlan: '# Plan',
        planReviewFilePath: 'C:\\workspace\\plan.md',
        createdAt: '2026-06-15T00:00:04.000Z',
      },
    );

    expect(ask).toEqual(
      expect.objectContaining({
        askUserStatus: 'expired',
        createdAt: '2026-06-15T00:00:03.000Z',
      }),
    );
    expect(plan).toEqual(
      expect.objectContaining({
        planReviewStatus: 'expired',
        createdAt: '2026-06-15T00:00:04.000Z',
      }),
    );
  });

  it('preserves edited plan review content on stale pending hydration', () => {
    const plan = makerChatStore.__hydratePersistedMessageForTest(
      {
        clientId: 'plan-edited-message',
        role: 'plan_review',
        content: '',
        isStreaming: false,
        planReviewStatus: 'pending',
        planReviewRequestId: 'plan-edited',
        planReviewPlan: '# Edited plan',
        planReviewFilePath: 'C:\\workspace\\edited-plan.md',
        createdAt: '2026-06-15T00:00:01.000Z',
      },
      {
        clientId: 'plan-edited-message',
        role: 'plan_review',
        content: '',
        isStreaming: false,
        planReviewStatus: 'expired',
        planReviewRequestId: 'plan-edited',
        planReviewPlan: '# Original plan',
        planReviewFilePath: 'C:\\workspace\\original-plan.md',
        createdAt: '2026-06-15T00:00:04.000Z',
      },
    );

    expect(plan).toEqual(
      expect.objectContaining({
        planReviewStatus: 'pending',
        planReviewPlan: '# Edited plan',
        planReviewFilePath: 'C:\\workspace\\edited-plan.md',
        createdAt: '2026-06-15T00:00:04.000Z',
      }),
    );
  });

  it('maps device-link truncated marker and preserves existing full content during hydration', () => {
    const [mapped] = makerChatStore.__mapServerMessagesForTest([
      {
        id: 'row-1',
        clientId: 'tool-result-1',
        sessionId: SESSION_ID,
        role: 'tool_result',
        content: '[remote content truncated: payload too large]',
        toolUseId: 'toolu-1',
        agentMeta: { remoteContentTruncated: true },
        createdAt: '2026-06-15T00:00:03.000Z',
      } satisfies Message,
    ]);

    expect(mapped).toEqual(
      expect.objectContaining({
        clientId: 'tool-result-1',
        role: 'tool_result',
        remoteContentTruncated: true,
      }),
    );

    const hydrated = makerChatStore.__hydratePersistedMessageForTest(
      {
        clientId: 'tool-result-1',
        role: 'tool_result',
        content: '完整实时 tool 输出',
        isStreaming: false,
        toolUseId: 'toolu-1',
        createdAt: '2026-06-15T00:00:01.000Z',
      },
      mapped,
    );

    expect(hydrated).toEqual(
      expect.objectContaining({
        content: '完整实时 tool 输出',
        createdAt: '2026-06-15T00:00:03.000Z',
      }),
    );
    expect(hydrated.remoteContentTruncated).toBeUndefined();
  });

  it('preserves empty live content over compact history rows', () => {
    const [mapped] = makerChatStore.__mapServerMessagesForTest([
      {
        id: 'row-empty',
        clientId: 'tool-result-empty',
        sessionId: SESSION_ID,
        role: 'tool_result',
        content: '[remote content truncated: payload too large]',
        toolUseId: 'toolu-empty',
        agentMeta: { remoteContentTruncated: true },
        createdAt: '2026-06-15T00:00:03.000Z',
      } satisfies Message,
    ]);

    const hydrated = makerChatStore.__hydratePersistedMessageForTest(
      {
        clientId: 'tool-result-empty',
        role: 'tool_result',
        content: '',
        isStreaming: false,
        toolUseId: 'toolu-empty',
        createdAt: '2026-06-15T00:00:01.000Z',
      },
      mapped,
    );

    expect(hydrated).toEqual(
      expect.objectContaining({
        content: '',
        createdAt: '2026-06-15T00:00:03.000Z',
      }),
    );
    expect(hydrated.remoteContentTruncated).toBeUndefined();
  });

  it('allows richer truncated history to replace a previous remote placeholder', () => {
    const [mapped] = makerChatStore.__mapServerMessagesForTest([
      {
        id: 'row-1',
        clientId: 'tool-result-1',
        sessionId: SESSION_ID,
        role: 'tool_result',
        content: '部分可读 tool 输出\n\n[remote content truncated: payload too large]',
        toolUseId: 'toolu-1',
        agentMeta: { remoteContentTruncated: true },
        createdAt: '2026-06-15T00:00:03.000Z',
      } satisfies Message,
    ]);

    const hydrated = makerChatStore.__hydratePersistedMessageForTest(
      {
        clientId: 'tool-result-1',
        role: 'tool_result',
        content: '[remote content truncated: payload too large]',
        remoteContentTruncated: true,
        isStreaming: false,
        toolUseId: 'toolu-1',
        createdAt: '2026-06-15T00:00:01.000Z',
      },
      mapped,
    );

    expect(hydrated).toEqual(
      expect.objectContaining({
        content: '部分可读 tool 输出\n\n[remote content truncated: payload too large]',
        createdAt: '2026-06-15T00:00:03.000Z',
        remoteContentTruncated: true,
      }),
    );
  });

  it('allows richer truncated tool_result history to replace a short live summary', () => {
    const [mapped] = makerChatStore.__mapServerMessagesForTest([
      {
        id: 'row-richer-tool-result',
        rowid: 2,
        clientId: 'tool-result-richer',
        sessionId: SESSION_ID,
        role: 'tool_result',
        content:
          '第一段可读输出\n第二段可读输出\n第三段可读输出\n[remote content truncated: payload too large]',
        toolUseId: 'toolu-richer',
        agentMeta: { remoteContentTruncated: true },
        createdAt: '2026-06-15T00:00:03.000Z',
      } satisfies Message,
    ]);

    const hydrated = makerChatStore.__hydratePersistedMessageForTest(
      {
        clientId: 'tool-result-richer',
        role: 'tool_result',
        content: 'tool result summary',
        remoteContentTruncated: true,
        isStreaming: false,
        toolUseId: 'toolu-richer',
        createdAt: '2026-06-15T00:00:01.000Z',
      },
      mapped,
    );

    expect(hydrated).toEqual(
      expect.objectContaining({
        content:
          '第一段可读输出\n第二段可读输出\n第三段可读输出\n[remote content truncated: payload too large]',
        createdAt: '2026-06-15T00:00:03.000Z',
        remoteContentTruncated: true,
        rowid: 2,
      }),
    );
  });

  it('clears remote truncation markers after full hydration', () => {
    const fullHydrated = makerChatStore.__hydratePersistedMessageForTest(
      {
        clientId: 'tool-result-1',
        role: 'tool_result',
        content: '[remote content truncated: payload too large]',
        remoteContentTruncated: true,
        remoteRowsTrimmed: true,
        isStreaming: false,
        toolUseId: 'toolu-1',
        createdAt: '2026-06-15T00:00:01.000Z',
      },
      {
        clientId: 'tool-result-1',
        role: 'tool_result',
        content: 'ok',
        isStreaming: false,
        toolUseId: 'toolu-1',
        createdAt: '2026-06-15T00:00:03.000Z',
      },
    );

    expect(fullHydrated).toEqual(
      expect.objectContaining({
        content: 'ok',
        createdAt: '2026-06-15T00:00:03.000Z',
      }),
    );
    expect(fullHydrated.remoteContentTruncated).toBeUndefined();
    expect(fullHydrated.remoteRowsTrimmed).toBeUndefined();

    const laterCompact = makerChatStore.__hydratePersistedMessageForTest(fullHydrated, {
      clientId: 'tool-result-1',
      role: 'tool_result',
      content: 'larger truncated placeholder prefix',
      remoteContentTruncated: true,
      isStreaming: false,
      toolUseId: 'toolu-1',
      createdAt: '2026-06-15T00:00:04.000Z',
    });

    expect(laterCompact).toEqual(
      expect.objectContaining({
        content: 'ok',
        createdAt: '2026-06-15T00:00:04.000Z',
      }),
    );
    expect(laterCompact.remoteContentTruncated).toBeUndefined();
  });

  it('preserves live tool_use input when compact history hydrates after reconnect', () => {
    const fullInput = {
      command: 'x'.repeat(32 * 1024),
      timeout: 1,
    };
    const [mapped] = makerChatStore.__mapServerMessagesForTest([
      {
        id: 'row-tool-use',
        clientId: 'tool-use-1',
        sessionId: SESSION_ID,
        role: 'tool_use',
        content: {
          toolUseId: 'toolu-1',
          toolName: 'Bash',
          input: {
            command: '[remote content truncated: payload too large]',
            timeout: 1,
          },
        },
        toolUseId: 'toolu-1',
        agentMeta: { remoteContentTruncated: true },
        createdAt: '2026-06-15T00:00:03.000Z',
      } satisfies Message,
    ]);

    const hydrated = makerChatStore.__hydratePersistedMessageForTest(
      {
        clientId: 'tool-use-1',
        role: 'tool_use',
        content: 'Bash: xxxxx',
        isStreaming: false,
        toolUseId: 'toolu-1',
        toolName: 'Bash',
        toolInput: fullInput,
        createdAt: '2026-06-15T00:00:01.000Z',
      },
      mapped,
    );

    expect(hydrated).toEqual(
      expect.objectContaining({
        content: 'Bash: xxxxx',
        createdAt: '2026-06-15T00:00:03.000Z',
        toolInput: fullInput,
        toolName: 'Bash',
        toolUseId: 'toolu-1',
      }),
    );
    expect(hydrated.remoteContentTruncated).toBeUndefined();
  });

  it('keeps ACP locations with retained full input and accepts later full corrections', () => {
    const map = (path: string | null | undefined, truncated: boolean, kind: string | null = 'read') => makerChatStore.__mapServerMessagesForTest([{
      id: 'm', clientId: 'c', sessionId: SESSION_ID, role: 'tool_use', toolUseId: 'r',
      content: { toolName: 'File', ...(kind ? { acpKind: kind } : {}), ...(path === undefined ? {} : { acpLocations: path === null ? [] : [{ path }] }),
        input: { path: '/repo/wrong.js' } },
      agentMeta: truncated ? { remoteContentTruncated: true } : null, createdAt: '2026-06-15T00:00:00Z',
    }])[0];
    const merge = makerChatStore.__hydratePersistedMessageForTest;
    const oldPage = map(undefined, true);
    const exact = '/repo/' + 'a'.repeat(1032) + '.js';
    const withLateKind = merge(map(exact, false, null), oldPage);
    const withLatePath = merge(map(undefined, false), map('/late.js', true, null));
    for (const [merged, path] of [[withLateKind, exact], [withLatePath, '/late.js']] as const) {
      expect(describeToolUse('File', merged.toolInput, merged)).toMatchObject({ kind: 'file', filePath: path });
    }
    expect(merge(map(null, false, null), map('/stale.js', true)).acp).toEqual({ kind: 'read', path: null });
    let row = map('/repo/first.js', false);
    for (const incoming of [oldPage, oldPage]) {
      row = merge(row, incoming);
      expect(row.acp?.path).toBe('/repo/first.js');
    }
    const late = map('/repo/late.js', true);
    for (const cached of [{ ...row, acp: undefined }, map(undefined, false)]) {
      const filled = merge(cached, late);
      expect(filled.acp).toEqual(late.acp);
      expect(filled.toolInput).toBe(cached.toolInput);
      expect(merge(filled, late).acp).toEqual(late.acp);
    }
    const edit = { ...row, acp: { kind: 'edit' } };
    expect(merge(edit, late).acp).toEqual(edit.acp);
    const mcp = { ...row, acp: undefined, mcpToolName: 'mcp:server:original' };
    expect(merge(mcp, late).acp).toBeUndefined();
    expect(merge(mcp, { ...late, mcpToolName: 'mcp:server:stale' }).mcpToolName).toBe(mcp.mcpToolName);
    const excerpt = { ...late, toolInput: { argument: 'x'.repeat(4096) } };
    const updated = { ...excerpt, acp: { kind: 'edit', path: '/current.js' } };
    for (const prior of [oldPage, late]) {
      const accepted = merge(prior, updated);
      expect(accepted.toolInput).toBe(updated.toolInput);
      expect(accepted.acp).toEqual(updated.acp);
      expect(merge(accepted, late).acp).toEqual(updated.acp);
    }
    expect(merge(late, { ...excerpt, acp: { kind: 'read', path: null } }).acp?.path).toBeNull();
    const detail = merge({ ...mcp, payloadCompacted: true }, excerpt, { explicitDetail: true });
    expect(detail.mcpToolName).toBe(mcp.mcpToolName);
    expect(detail.toolInput).toBe(excerpt.toolInput);
    expect(detail.payloadCompacted).toBeUndefined();
    expect(merge(mcp, map(undefined, false)).mcpToolName).toBeUndefined();
    const slim = merge({ ...row, payloadCompacted: true }, oldPage);
    expect(slim.payloadCompacted).toBe(true);
    expect(slim.acp?.path).toBe('/repo/first.js');
    row = merge(slim, map('/repo/new.js', false));
    expect(row.payloadCompacted).toBeUndefined();
    expect(merge(row, map('/repo/first.js', true)).acp?.path).toBe('/repo/new.js');
    expect(merge(row, map(undefined, false)).acp?.path).toBeUndefined();
    row = merge(row, map(null, false));
    for (const incoming of [late, late]) {
      row = merge(row, incoming);
      expect(describeToolUse('File', row.toolInput, { acp: row.acp })).toMatchObject({ filePath: '/repo/wrong.js' });
      expect(describeToolUse('File', {}, { acp: row.acp })).toMatchObject({ filePath: '' });
    }
    expect(merge(row, map('/repo/replacement.js', false)).acp?.path).toBe('/repo/replacement.js');
  });

  it('allows richer truncated tool_use input to replace forced compact history', () => {
    const richerInput = {
      command: 'x'.repeat(4096),
      timeout: 1,
    };
    const [mapped] = makerChatStore.__mapServerMessagesForTest([
      {
        id: 'row-tool-use',
        clientId: 'tool-use-1',
        sessionId: SESSION_ID,
        role: 'tool_use',
        content: {
          toolUseId: 'toolu-1',
          toolName: 'Bash',
          input: richerInput,
        },
        toolUseId: 'toolu-1',
        agentMeta: { remoteContentTruncated: true },
        createdAt: '2026-06-15T00:00:03.000Z',
      } satisfies Message,
    ]);

    const hydrated = makerChatStore.__hydratePersistedMessageForTest(
      {
        clientId: 'tool-use-1',
        role: 'tool_use',
        content: 'Bash: xxxxx',
        isStreaming: false,
        remoteContentTruncated: true,
        toolUseId: 'toolu-1',
        toolName: 'Bash',
        toolInput: {
          command: 'x'.repeat(512),
          timeout: 1,
        },
        createdAt: '2026-06-15T00:00:01.000Z',
      },
      mapped,
    );

    expect(hydrated).toEqual(
      expect.objectContaining({
        content: mapped.content,
        createdAt: '2026-06-15T00:00:03.000Z',
        remoteContentTruncated: true,
        toolInput: richerInput,
        toolName: 'Bash',
        toolUseId: 'toolu-1',
      }),
    );
  });

  it('keeps pagination open for device-link row-trimmed short pages', () => {
    const trimmedRows = [
      serverMessage({
        id: 'row-1',
        clientId: 'assistant-1',
        sessionId: SESSION_ID,
        role: 'assistant',
        content: '裁剪后保留的消息',
        agentMeta: { remoteRowsTrimmed: true, remoteOriginalRowCount: 50 },
        createdAt: '2026-06-15T00:00:03.000Z',
      }),
    ];

    expect(makerChatStore.__serverMessagePageHasMoreForTest(trimmedRows, 50)).toBe(true);
    expect(
      makerChatStore.__serverMessagePageHasMoreForTest(
        trimmedRows.map((row) => ({ ...row, agentMeta: {} })),
        50,
      ),
    ).toBe(false);

    const [mapped] = makerChatStore.__mapServerMessagesForTest(trimmedRows);
    expect(mapped).toEqual(
      expect.objectContaining({
        clientId: 'assistant-1',
        remoteRowsTrimmed: true,
      }),
    );
  });

  it('chooses row-order aware oldest cursors for same-timestamp remote pages', () => {
    const rows = [
      serverMessage({
        id: 'row-m',
        clientId: 'assistant-m',
        sessionId: SESSION_ID,
        role: 'assistant',
        content: 'same timestamp newest row',
        agentMeta: { remoteRowsTrimmed: true, remoteOriginalRowCount: 50 },
        createdAt: '2026-06-15T00:00:03.000Z',
      }),
      serverMessage({
        id: 'row-a',
        clientId: 'assistant-a',
        sessionId: SESSION_ID,
        role: 'assistant',
        content: 'same timestamp middle row',
        agentMeta: { remoteRowsTrimmed: true, remoteOriginalRowCount: 50 },
        createdAt: '2026-06-15T00:00:03.000Z',
      }),
      serverMessage({
        id: 'row-z',
        clientId: 'assistant-z',
        sessionId: SESSION_ID,
        role: 'assistant',
        content: 'same timestamp oldest row',
        agentMeta: { remoteRowsTrimmed: true, remoteOriginalRowCount: 50 },
        createdAt: '2026-06-15T00:00:03.000Z',
      }),
    ];

    expect(makerChatStore.__oldestMessageRowForTest(rows, 'newest-first')?.id).toBe('row-z');
    expect(makerChatStore.__oldestMessageRowForTest([...rows].reverse(), 'oldest-first')?.id).toBe(
      'row-z',
    );
  });

  it('keeps same-ms remote pages ordered across existing page boundaries', () => {
    const createdAt = '2026-06-15T00:00:03.000Z';
    const existing = [
      {
        clientId: 'existing-row-3',
        rowid: 3,
        role: 'assistant',
        content: 'existing boundary row',
        isStreaming: false,
        createdAt,
      },
    ] satisfies ChatMessage[];
    const fetchedNewestFirst = [
      {
        clientId: 'newer-row-5',
        rowid: 5,
        role: 'assistant',
        content: 'newer fetched row',
        isStreaming: false,
        createdAt,
      },
      {
        clientId: 'older-row-2',
        rowid: 2,
        role: 'assistant',
        content: 'older fetched row',
        isStreaming: false,
        createdAt,
      },
    ] satisfies ChatMessage[];

    const merged = makerChatStore.__mergeMessagesForTest(
      fetchedNewestFirst,
      existing,
      {},
      'newest-first',
    );

    expect(merged.map((message) => message.clientId)).toEqual([
      'older-row-2',
      'existing-row-3',
      'newer-row-5',
    ]);
  });

  it('deduplicates history batches and previously duplicated runtime rows by message identity', () => {
    const old: ChatMessage = {
      clientId: 'assistant-1', role: 'assistant', content: 'old', isStreaming: false,
      createdAt: '2026-06-15T00:00:03.000Z',
    };
    const latest = { ...old, content: 'latest' };
    const persisted = { ...latest, id: 'db-1', rowid: 1 };
    const other = { ...old, clientId: 'assistant-2', content: 'other' };
    expect(makerChatStore.__mergeMessagesForTest([old, persisted, other], [])).toEqual([persisted, other]);
    expect(makerChatStore.__mergeMessagesForTest([persisted, persisted, other], [old, latest])).toEqual([persisted, other]);
    expect(makerChatStore.__mergeMessagesForTest([old], [latest, latest], { addOnly: true })).toEqual([latest]);
    const stable = [persisted, other];
    expect(makerChatStore.__mergeMessagesForTest([persisted], stable)).toBe(stable);
  });

  it('does not stop remote reconciliation on row-trimmed overlaps', () => {
    const row = serverMessage({
      id: 'row-1',
      clientId: 'assistant-1',
      sessionId: SESSION_ID,
      role: 'assistant',
      content: '裁剪后保留的重叠消息',
      createdAt: '2026-06-15T00:00:03.000Z',
    });

    expect(makerChatStore.__shouldStopRemoteReconciliationAtOverlapForTest([row], true)).toBe(true);
    expect(
      makerChatStore.__shouldStopRemoteReconciliationAtOverlapForTest(
        [{ ...row, agentMeta: { remoteRowsTrimmed: true, remoteOriginalRowCount: 50 } }],
        true,
      ),
    ).toBe(false);
    expect(
      makerChatStore.__shouldStopRemoteReconciliationAtOverlapForTest(
        [{ ...row, agentMeta: { remoteRowsTrimmed: true, remoteOriginalRowCount: 50 } }],
        false,
      ),
    ).toBe(false);
    expect(
      makerChatStore.__getRemoteReconciliationOverlapDecisionForTest(
        [{ ...row, agentMeta: { remoteRowsTrimmed: true, remoteOriginalRowCount: 50 } }],
        true,
      ),
    ).toEqual({ reachedKnownWindow: true, shouldStop: false });
  });

  it('preserves local retry payloads on user DB-created echoes', async () => {
    input.enqueue.mockImplementationOnce(async (sessionId: string) => projection(sessionId));
    const files: AttachedFile[] = [
      {
        id: 'file-1',
        name: 'a.txt',
        path: 'C:\\workspace\\a.txt',
        ext: '.txt',
        size: 1,
        category: 'text',
        mimeType: 'text/plain',
      },
    ];
    const mentions: MentionedResource[] = [
      { type: 'file', name: 'a.txt', path: 'C:\\workspace\\a.txt' },
    ];

    makerChatStore.sendMessage(
      SESSION_ID,
      'accepted',
      MODEL,
      EFFORT,
      PERMISSION_MODE,
      WORKING_DIR,
      files,
      mentions,
    );
    await flushPromises();

    const optimistic = makerChatStore
      .getSnapshot(SESSION_ID)
      .messages.find((m) => m.role === 'user' && m.content === 'accepted');
    expect(optimistic).toEqual(
      expect.objectContaining({ retryFiles: files, retryMentions: mentions }),
    );

    onDbMessageCreated?.({
      sessionId: SESSION_ID,
      message: {
        clientId: optimistic?.clientId,
        role: 'user',
        content: 'accepted',
        createdAt: '2026-06-15T00:00:03.000Z',
      },
    });

    const hydrated = makerChatStore
      .getSnapshot(SESSION_ID)
      .messages.find((m) => m.clientId === optimistic?.clientId);
    expect(hydrated?.isPendingPersist).toBeUndefined();
    expect(hydrated).toEqual(
      expect.objectContaining({
        retryFiles: files,
        retryMentions: mentions,
        createdAt: '2026-06-15T00:00:03.000Z',
      }),
    );
  });

  it('does not overwrite newer live tool_result content with stale DB-created echoes', () => {
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'tool_result',
        source: 'claude-code',
        data: { toolUseIds: ['tool-1'] },
      },
      persistId: 'tool-result-1',
      resolvedContent: 'summary',
    });
    onEvent?.({
      sessionId: SESSION_ID,
      event: {
        type: 'tool_result_full',
        source: 'claude-code',
        data: { toolUseId: 'tool-1' },
      },
      persistId: 'tool-result-1',
      resolvedContent: 'full output',
    });

    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({
        clientId: 'tool-result-1',
        role: 'tool_result',
        content: 'full output',
      }),
    ]);

    onDbMessageCreated?.({
      sessionId: SESSION_ID,
      message: {
        clientId: 'tool-result-1',
        role: 'tool_result',
        content: 'summary',
        toolUseId: 'tool-1',
        createdAt: '2026-06-15T00:00:04.000Z',
      },
    });

    expect(makerChatStore.getSnapshot(SESSION_ID).messages).toEqual([
      expect.objectContaining({
        clientId: 'tool-result-1',
        role: 'tool_result',
        content: 'full output',
        toolUseId: 'tool-1',
        createdAt: '2026-06-15T00:00:04.000Z',
      }),
    ]);
  });

  it('rejects fallback direct UI trigger sends when maker.send returns accepted:false', async () => {
    const api = window.electronAPI.maker;
    vi.mocked(sessionService.get).mockResolvedValueOnce(
      null as unknown as Awaited<ReturnType<typeof sessionService.get>>,
    );
    vi.mocked(api.send).mockResolvedValueOnce({ accepted: false, reason: 'workdir-missing' });

    await expect(
      makerChatStore.sendUiTrigger(SESSION_ID, '[UI_ACTION_TRIGGER] retry'),
    ).rejects.toThrow(/workdir-missing/);
  });

  it('requests executor-side interrupted-turn ack for a direct-send continue fallback', async () => {
    const api = window.electronAPI.maker;
    const ackInterrupted = window.electronAPI.localDb.sessions.ackInterrupted;
    vi.mocked(sessionService.get).mockResolvedValueOnce(
      null as unknown as Awaited<ReturnType<typeof sessionService.get>>,
    );
    vi.mocked(api.send).mockResolvedValueOnce({ accepted: true });

    await makerChatStore.sendUiTrigger(SESSION_ID, CONTINUE_AFTER_APP_EXIT_PROMPT);

    expect(api.send).toHaveBeenCalledWith(
      SESSION_ID,
      { type: 'user', content: CONTINUE_AFTER_APP_EXIT_PROMPT },
      undefined,
      expect.objectContaining({ ackInterruptedTurnOnDispatch: true }),
    );
    expect(ackInterrupted).not.toHaveBeenCalled();
  });

  it('keeps executor-side interrupted-turn ack requested when direct dispatch is rejected', async () => {
    const api = window.electronAPI.maker;
    const ackInterrupted = window.electronAPI.localDb.sessions.ackInterrupted;
    vi.mocked(sessionService.get).mockResolvedValueOnce(
      null as unknown as Awaited<ReturnType<typeof sessionService.get>>,
    );
    vi.mocked(api.send).mockResolvedValueOnce({ accepted: false, reason: 'session-busy' });

    await expect(
      makerChatStore.sendUiTrigger(SESSION_ID, CONTINUE_AFTER_APP_EXIT_PROMPT),
    ).rejects.toThrow(/session-busy/);

    expect(api.send).toHaveBeenCalledWith(
      SESSION_ID,
      { type: 'user', content: CONTINUE_AFTER_APP_EXIT_PROMPT },
      undefined,
      expect.objectContaining({ ackInterruptedTurnOnDispatch: true }),
    );
    expect(ackInterrupted).not.toHaveBeenCalled();
  });

  it('does not durable-dismiss the error tail while a continue trigger is only enqueued', async () => {
    vi.mocked(sessionService.get).mockResolvedValueOnce({
      agentKind: 'codex',
      remoteHostId: null,
      sdkSessionId: null,
      fastMode: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
      workingDir: WORKING_DIR,
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERMISSION_MODE,
    } as unknown as Awaited<ReturnType<typeof sessionService.get>>);
    input.enqueue.mockImplementationOnce(async (sessionId: string) => projection(sessionId));
    emitDbMessageCreated({
      clientId: 'persisted-error-tail',
      role: 'error',
      content: 'interrupted',
      createdAt: '2026-07-23T00:00:00.000Z',
    });

    await makerChatStore.sendUiTrigger(SESSION_ID, CONTINUE_AFTER_APP_EXIT_PROMPT);

    expect(makerChatStore.getSnapshot(SESSION_ID).messages.at(-1)).toEqual(
      expect.objectContaining({
        clientId: 'persisted-error-tail',
        role: 'error',
      }),
    );
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.at(-1)?.errorDismissed).not.toBe(true);
    expect(messageService.dismissError).not.toHaveBeenCalled();
  });

  it.each([false, true])('dismisses the error tail after a direct-send continue fallback is accepted (location boundary: %s)', async trailingLocation => {
    const api = window.electronAPI.maker;
    const ackInterrupted = window.electronAPI.localDb.sessions.ackInterrupted;
    vi.mocked(sessionService.get).mockResolvedValueOnce(
      null as unknown as Awaited<ReturnType<typeof sessionService.get>>,
    );
    vi.mocked(api.send).mockResolvedValueOnce({ accepted: true });
    emitDbMessageCreated({
      clientId: 'persisted-error-tail-direct',
      role: 'error',
      content: 'interrupted',
      createdAt: '2026-07-23T00:00:00.000Z',
    });
    if (trailingLocation) emitDbMessageCreated({
      clientId: 'location-after-error',
      role: 'agent_switch',
      content: { fromAgentKind: 'codex', toAgentKind: 'codex', nativeHistory: 'restored' },
      createdAt: '2026-07-23T00:00:00.500Z',
    });

    await makerChatStore.sendUiTrigger(SESSION_ID, CONTINUE_AFTER_APP_EXIT_PROMPT);

    expect(api.send).toHaveBeenCalledWith(
      SESSION_ID,
      { type: 'user', content: CONTINUE_AFTER_APP_EXIT_PROMPT },
      undefined,
      expect.objectContaining({ ackInterruptedTurnOnDispatch: true }),
    );
    expect(ackInterrupted).not.toHaveBeenCalled();
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.find(message => message.clientId === 'persisted-error-tail-direct')).toEqual(
      expect.objectContaining({
        clientId: 'persisted-error-tail-direct',
        errorDismissed: true,
      }),
    );
    expect(messageService.dismissError).toHaveBeenCalledWith(
      SESSION_ID,
      'persisted-error-tail-direct',
    );
  });

  it.each([false, true])('keeps a new direct-send continuation failure visible while dismissing the original error (location boundary: %s)', async trailingLocation => {
    const api = window.electronAPI.maker;
    vi.mocked(sessionService.get).mockResolvedValueOnce(
      null as unknown as Awaited<ReturnType<typeof sessionService.get>>,
    );
    emitDbMessageCreated({
      clientId: 'original-error-tail-direct',
      role: 'error',
      content: 'interrupted',
      createdAt: '2026-07-23T00:00:00.000Z',
    });
    if (trailingLocation) emitDbMessageCreated({
      clientId: 'location-after-error',
      role: 'agent_switch',
      content: { fromAgentKind: 'codex', toAgentKind: 'codex', nativeHistory: 'restored' },
      createdAt: '2026-07-23T00:00:00.500Z',
    });
    vi.mocked(api.send).mockImplementationOnce(async () => {
      emitDbMessageCreated({
        clientId: 'new-continuation-error',
        role: 'error',
        content: 'continuation failed',
        createdAt: '2026-07-23T00:00:01.000Z',
      });
      return { accepted: true };
    });

    await makerChatStore.sendUiTrigger(SESSION_ID, CONTINUE_AFTER_APP_EXIT_PROMPT);

    expect(messageService.dismissError).toHaveBeenCalledWith(
      SESSION_ID,
      'original-error-tail-direct',
    );
    expect(messageService.dismissError).not.toHaveBeenCalledWith(
      SESSION_ID,
      'new-continuation-error',
    );
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.filter(message => message.role === 'error')).toEqual([
      expect.objectContaining({
        clientId: 'original-error-tail-direct',
        errorDismissed: true,
      }),
      expect.objectContaining({
        clientId: 'new-continuation-error',
      }),
    ]);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.at(-1)?.errorDismissed).not.toBe(true);
  });

  it('keeps DB-hydrated SSH UI triggers on the controller-global Maker Memory setting', async () => {
    vi.mocked(sessionService.get).mockResolvedValueOnce({
      agentKind: 'codex',
      remoteHostId: 'remote-host',
      sdkSessionId: null,
      fastMode: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
      workingDir: WORKING_DIR,
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERMISSION_MODE,
    } as unknown as Awaited<ReturnType<typeof sessionService.get>>);
    input.enqueue.mockImplementationOnce(async (sessionId: string) => projection(sessionId));

    await makerChatStore.sendUiTrigger(SESSION_ID, '[UI_ACTION_TRIGGER] retry');

    expect(input.enqueue).toHaveBeenCalledWith(
      SESSION_ID,
      expect.objectContaining({
        createOpts: expect.objectContaining({
          remoteHostId: 'remote-host',
          makerMemoryEnabled: true,
        }),
      }),
      expect.any(Object),
    );
  });
});
