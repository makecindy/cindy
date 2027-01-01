import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  enqueue: vi.fn(),
  steer: vi.fn(),
  getProjection: vi.fn(),
  autoTitle: vi.fn(async () => ({ applied: true, done: true })),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
}));
vi.mock('@/lib/toast', () => ({ toast: { error: mocks.toastError, info: mocks.toastInfo } }));
vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => ({ items: [], hasMore: false, oldestId: null })),
  create: vi.fn(async () => ({})),
  updateContent: vi.fn(async () => ({})),
  dismissError: vi.fn(async () => true),
}));
vi.mock('@/lib/sessionService', () => ({
  touchUserSend: vi.fn(async () => {}),
  update: vi.fn(async () => ({})),
  get: vi.fn(async () => null),
}));
vi.mock('@/lib/sessionsBus', () => ({
  emitPatch: vi.fn(), emitAutoTitlePreview: vi.fn(), emitAutoTitlePreviewCleared: vi.fn(),
}));
vi.mock('@/lib/userPromptStore', () => ({ getUserPrompt: () => '', getUserPromptRevision: () => undefined }));
vi.mock('@/lib/memorySettingsStore', () => ({ getMakerMemoryEnabled: () => true }));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import type { AgentInputProjection, AgentInputQueuedMessage } from '../../shared/agentInputQueue';
import { createModelImageInputUnsupportedError } from '../../shared/inputError';
import { i18n } from '@/i18n';
import type { AttachedFile } from '@/lib/fileTypes';
import { makerChatStore } from '@/lib/makerChatStore';
import { getStartingInputClientId, resetSessionStartingStoreForTests } from '@/lib/sessionStartingStore';

const projection = (sessionId: string, item: AgentInputQueuedMessage, patch: Partial<AgentInputProjection> = {}) => ({
  sessionId, pendingQueue: [item], steeringQueueClientIds: [], queuePaused: false, queueExpanded: false,
  queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false, error: null, recovery: null,
  errorRetryText: null, credentialSwitchWait: null, ...patch,
}) as AgentInputProjection;
const image = (ext = '.png') => ({
  id: 'image', name: `screen${ext}`, path: `screen${ext}`, ext, size: 1, category: 'image', mimeType: 'image/png',
}) as AttachedFile;
const queuedImageItem = (clientId: string): AgentInputQueuedMessage => ({
  clientId, text: 'Look at this', persistedContent: JSON.stringify({ text: 'Look at this', images: [], files: [] }),
  model: 'text-model', effort: 'medium', permissionMode: 'default', workingDir: '/work', files: [image()],
  chatMessage: { clientId, role: 'user', content: 'Look at this', isStreaming: false, createdAt: '2026-12-25T00:00:00.000Z' },
  createOpts: {
    agentKind: 'codex', workingDir: '/work', model: 'text-model', effort: 'medium', permissionMode: 'default',
    userPrompt: '', makerMemoryEnabled: true, displayReasoning: 'summarized',
  },
}) as unknown as AgentInputQueuedMessage;
const flush = async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); };

function send(sessionId: string, files: AttachedFile[], onLocalInputRejected?: () => void) {
  makerChatStore.mirrorSessionFields(sessionId, { agentKind: 'codex' });
  return makerChatStore.sendMessage(
    sessionId, 'Look at this', 'text-model', 'medium', 'default', '/work', files, undefined, { onLocalInputRejected },
  );
}

describe('sending an image to a text-only local Codex task', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetSessionStartingStoreForTests();
    makerChatStore.__resetAutoNameStateForTest();
    vi.stubGlobal('window', {
      electronAPI: { maker: {
        autoTitle: mocks.autoTitle,
        input: { enqueue: mocks.enqueue, steer: mocks.steer, getProjection: mocks.getProjection },
      } },
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('rejects the send once without an error banner, a leftover message or a title', async () => {
    const reason = createModelImageInputUnsupportedError().message;
    mocks.enqueue.mockRejectedValueOnce(
      new Error(`Error invoking remote method 'maker:input:enqueue': Error: [PRECONDITION_FAILED] ${reason}`),
    );
    const onRejected = vi.fn();
    await expect(send('rejected', [image()], onRejected)).resolves.toBe(false);
    await flush();

    expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith(i18n.t('ipcError.MODEL_IMAGE_INPUT_UNSUPPORTED'));
    expect(makerChatStore.getSnapshot('rejected')).toMatchObject({ error: null, messages: [], pendingQueue: [] });
    expect(getStartingInputClientId('rejected')).toBeUndefined();
    expect(mocks.autoTitle).not.toHaveBeenCalled();
    expect(onRejected).toHaveBeenCalledOnce();
  });

  it('rejects a running-task image steer without an error banner, a leftover message or a title', async () => {
    const reason = createModelImageInputUnsupportedError().message;
    mocks.steer.mockRejectedValueOnce(
      new Error(`Error invoking remote method 'maker:input:steer': Error: [PRECONDITION_FAILED] ${reason}`),
    );
    makerChatStore.mirrorSessionFields('steer-rejected', { agentKind: 'codex' });
    let clientId: string | undefined;
    await expect(makerChatStore.steerMessage(
      'steer-rejected', 'Look at this', 'text-model', 'medium', 'default', '/work', [image()], undefined,
      { onInputCreated: id => { clientId = id; } },
    )).resolves.toBe(false);
    await flush();

    expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith(i18n.t('ipcError.MODEL_IMAGE_INPUT_UNSUPPORTED'));
    expect(makerChatStore.getSnapshot('steer-rejected')).toMatchObject({ error: null, messages: [], pendingQueue: [] });
    expect(getStartingInputClientId('steer-rejected')).toBeUndefined();
    expect(makerChatStore.isLocalSentUserMessage('steer-rejected', clientId!)).toBe(false);
    expect(mocks.autoTitle).not.toHaveBeenCalled();
  });

  it('rejects steering an already queued image without replacing recovery state with the raw IPC error', async () => {
    const sid = 'queued-steer-rejected';
    const item = queuedImageItem('queued-image');
    makerChatStore.mirrorSessionFields(sid, { agentKind: 'codex' });
    makerChatStore.__applyInputProjectionForTest(projection(sid, item, {
      error: 'existing failure',
      errorRetryText: 'retry text',
      recovery: { kind: 'queue-head', clientId: item.clientId },
    }));
    const reason = createModelImageInputUnsupportedError().message;
    mocks.steer.mockRejectedValueOnce(
      new Error(`Error invoking remote method 'maker:input:steer': Error: [PRECONDITION_FAILED] ${reason}`),
    );

    await expect(makerChatStore.steerQueuedMessage(sid, item.clientId)).resolves.toBe(false);
    await flush();

    expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith(i18n.t('ipcError.MODEL_IMAGE_INPUT_UNSUPPORTED'));
    expect(makerChatStore.getSnapshot(sid)).toMatchObject({
      error: 'existing failure',
      errorRetryText: 'retry text',
      inputRecovery: { kind: 'queue-head', clientId: item.clientId },
    });
    expect(makerChatStore.isLocalSentUserMessage(sid, item.clientId)).toBe(false);
  });

  it('tells the user that a refused queued steer is still waiting', async () => {
    const sid = `refused-steer-${Math.random()}`;
    const item = queuedImageItem('refused-steer');
    makerChatStore.__applyInputProjectionForTest(projection(sid, item));
    mocks.toastInfo.mockClear();
    mocks.steer.mockResolvedValueOnce(false);
    await expect(makerChatStore.steerQueuedMessage(sid, item.clientId)).resolves.toBe(false);
    expect(mocks.toastInfo).toHaveBeenCalledExactlyOnceWith(i18n.t('newChat.pendingQueue.steerQueued'));
    expect(makerChatStore.getSnapshot(sid).pendingQueue.map(row => row.clientId)).toEqual([item.clientId]);
  });

  it('keeps the error banner for other failures', async () => {
    mocks.enqueue.mockRejectedValueOnce(new Error('queue unavailable'));
    await expect(send('other-failure', [image()])).resolves.toBe(false);
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(makerChatStore.getSnapshot('other-failure').error).toBeTruthy();
  });

  it.each([['.png', 0], ['.gif', 1]])('names the task for a %s attachment only once it can be sent', async (ext, before) => {
    const accepted = Promise.withResolvers<AgentInputProjection>();
    mocks.enqueue.mockReturnValueOnce(accepted.promise);
    const sent = send(`accepted${ext}`, [image(ext)]);
    await flush();
    expect(mocks.autoTitle).toHaveBeenCalledTimes(before);
    accepted.resolve(projection(`accepted${ext}`, mocks.enqueue.mock.calls[0][1]));
    await expect(sent).resolves.toBe(true);
    await flush();
    expect(mocks.autoTitle).toHaveBeenCalledOnce();
  });

  it('names the task once when an attached Host reports the dispatch before its receipt', async () => {
    window.electronAPI.hostClientMode = true;
    const accepted = Promise.withResolvers<AgentInputProjection>();
    mocks.enqueue.mockReturnValueOnce(accepted.promise);
    const sent = send('push-first', [image()]);
    await flush();
    const receipt = {
      ...projection('push-first', mocks.enqueue.mock.calls[0][1]), queueSnapshot: { host: 'host', sequence: 1 },
    };
    makerChatStore.__applyInputProjectionForTest({
      ...receipt, pendingQueue: [], queueSnapshot: { host: 'host', sequence: 2 },
    });
    expect(mocks.autoTitle).not.toHaveBeenCalled();
    accepted.resolve(receipt);
    await expect(sent).resolves.toBe(true);
    await flush();
    expect(makerChatStore.getSnapshot('push-first').pendingQueue).toEqual([]);
    expect(mocks.autoTitle).toHaveBeenCalledOnce();
  });
});
