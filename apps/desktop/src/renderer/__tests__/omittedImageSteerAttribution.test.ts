import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AgentInputProjection,
  AgentInputQueuedMessage,
} from '../../shared/agentInputQueue';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { __resetStickySessionOriginForTest } from '@/features/device-link/stickySessionOrigin';

const aroundClientId = vi.fn(async () => [] as unknown[]);
const sessionGet = vi.fn(async () => null as unknown);

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => ({ items: [], hasMore: false, oldestId: null })),
  aroundClientId: (...args: unknown[]) => aroundClientId(...(args as [])),
  create: vi.fn(async () => ({}) as unknown),
  updateContent: vi.fn(async () => ({}) as unknown),
  dismissError: vi.fn(async () => true),
}));

vi.mock('@/lib/sessionService', () => ({
  touchUserSend: vi.fn(async () => {}),
  update: vi.fn(async () => ({})),
  get: (...args: unknown[]) => sessionGet(...(args as [])),
}));

vi.mock('@/lib/sessionsBus', () => ({
  emitPatch: vi.fn(),
}));

vi.mock('@/lib/userPromptStore', () => ({
  getUserPrompt: () => 'test user prompt',
  getUserPromptRevision: () => undefined,
}));

vi.mock('@/lib/memorySettingsStore', () => ({
  getMakerMemoryEnabled: () => true,
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

vi.mock('@/lib/imageRef', () => ({
  parseUserContent: vi.fn((c: string) => ({ text: c, images: [], files: [] })),
  stringifyUserContent: vi.fn((text: string, images = [], files = []) =>
    JSON.stringify({ text, images, files }),
  ),
}));

vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: vi.fn(),
  setRemoteOptimisticAttachmentUrls: vi.fn(),
  plainTextToTiptapDoc: (s: string) => ({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }],
  }),
}));

import { EMPTY_SESSION_STATE, handleStreamEvent, invalidateLiveIngressForDataOwnerBoundary, makerChatStore } from '@/lib/makerChatStore';
import type { AttachedFile } from '@/lib/fileTypes';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

const MODEL = 'claude-opus-4-7';
const HASH = 'f3a9c1d27b5e4086a1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4.png';
const OTHER = '0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c.png';
const notice = (name: string) => `Image ${JSON.stringify(name)} was omitted because its data is invalid. Send a replacement image if needed. Your text was retained.`;

function projection(sessionId: string, patch: Partial<AgentInputProjection> = {}): AgentInputProjection {
  return {
    sessionId, pendingQueue: [], steeringQueueClientIds: [], queuePaused: false, queueExpanded: false,
    queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false, error: null, recovery: null,
    errorRetryText: null, credentialSwitchWait: null, ...patch,
  };
}

const image = (hash: string, originalName: string) => ({
  url: `cindy-media://blobs/${hash}`, mimeType: 'image/png', originalName,
});

function row(clientId: string, images: ReturnType<typeof image>[], patch: Partial<AgentInputQueuedMessage> = {}): AgentInputQueuedMessage {
  return {
    clientId, text: clientId, persistedContent: clientId, model: MODEL, effort: 'medium', permissionMode: 'default', workingDir: '/repo',
    chatMessage: { clientId, role: 'user', content: clientId, isStreaming: false, createdAt: '2026-12-16T00:00:00.000Z', images },
    createOpts: {
      agentKind: 'claude-code', workingDir: '/repo', model: MODEL, effort: 'medium', permissionMode: 'default',
      userPrompt: '', makerMemoryEnabled: true, displayReasoning: 'summarized',
    },
    ...patch,
  } as AgentInputQueuedMessage;
}

const attachment = (hash: string, name: string): AttachedFile => ({
  id: `file-${name}`, name, path: `clipboard://${name}`, ext: '.png', size: 313, category: 'image', mimeType: 'image/png',
  url: `cindy-media://blobs/${hash}`, originalName: name,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const steer = vi.fn<(sessionId: string, item: AgentInputQueuedMessage, opts?: unknown) => Promise<boolean>>();
const enqueue = vi.fn(async (sessionId: string) => projection(sessionId));
const resolveInteraction = vi.fn(async () => ({ accepted: false }));
const getProjection = vi.fn(async (sessionId: string) => projection(sessionId));
const deviceInvoke = vi.fn<(deviceId: string, channel: string, args?: unknown[]) => Promise<unknown>>(async () => undefined);
let projectionHandler: ((projection: AgentInputProjection) => void) | null = null;
let interactionRequestHandler: ((data: unknown) => void) | null = null;

function installBridge(): void {
  projectionHandler = null;
  interactionRequestHandler = null;
  const w = globalThis as unknown as { window?: Record<string, unknown> };
  if (!w.window) w.window = {};
  w.window.electronAPI = {
    maker: {
      input: { steer, getProjection, enqueue },
      resolveInteraction,
      onInputProjection: vi.fn((cb: (projection: AgentInputProjection) => void) => { projectionHandler = cb; return vi.fn(); }),
      onEvent: vi.fn(() => vi.fn()),
      onStatusChanged: vi.fn(() => vi.fn()),
      onInteractionRequest: vi.fn((cb: (data: unknown) => void) => { interactionRequestHandler = cb; return vi.fn(); }),
      onInteractionDismissed: vi.fn(() => vi.fn()),
      autoTitle: vi.fn(async () => ({})),
      generateTitle: vi.fn(async () => ({ title: 't' })),
      listActive: vi.fn(async () => []),
    },
    localDb: { messages: { onCreated: vi.fn(() => vi.fn()) } },
    deviceLink: { invoke: deviceInvoke },
  };
}

const settle = async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve(); };
let counter = 0;
const newSession = () => `omit-steer-${++counter}`;
const omit = (sessionId: string, hash = HASH) => {
  makerChatStore.__applyStreamEventForTest(sessionId, {
    sessionId, type: 'error', source: 'claude-code', data: { message: notice(hash), isTerminal: false },
  } as never);
  const snapshot = makerChatStore.getSnapshot(sessionId);
  expect(snapshot.errorReason).toBe('claude-image-omitted');
  return snapshot.recoverableError;
};
const directSteer = (sessionId: string, files: AttachedFile[]) =>
  makerChatStore.steerMessage(sessionId, 'steer now', MODEL, 'medium', 'default', '/repo', files);
const sessions: string[] = [];
const track = (sessionId: string) => { sessions.push(sessionId); return sessionId; };

beforeEach(() => {
  vi.clearAllMocks();
  remoteProjectsStore.clear();
  __resetStickySessionOriginForTest();
  makerChatStore.__teardownGlobalListeners();
  installBridge();
  makerChatStore.initGlobalListeners();
});

afterEach(() => {
  for (const sessionId of sessions.splice(0)) makerChatStore.purgeSession(sessionId);
  makerChatStore.__teardownGlobalListeners();
});

describe('omitted image notice during a local steer', () => {
  it('names the attachment of a direct steer that is still being delivered, ignoring unsent queue rows', async () => {
    const sid = track(newSession());
    projectionHandler?.(projection(sid, { pendingQueue: [
      row('future-unsent', [image(HASH, 'future draft.png')]),
      row('held-row', [image(HASH, 'held draft.png')], { held: true } as never),
    ] }));
    const pending = deferred<boolean>();
    steer.mockReturnValueOnce(pending.promise);
    const sending = directSteer(sid, [attachment(OTHER, 'kept.png'), attachment(HASH, 'steer photo.png')]);
    await vi.waitFor(() => expect(steer).toHaveBeenCalledOnce());
    expect(steer.mock.calls[0]![1].chatMessage.images).toHaveLength(2);

    expect(omit(sid)).toBe(notice('steer photo.png'));

    pending.resolve(true);
    await expect(sending).resolves.toBe(true);
    expect(omit(sid)).toBe(notice('steer photo.png'));

    makerChatStore.__applyStreamEventForTest(sid, { sessionId: sid, type: 'done', source: 'claude-code', data: null } as never);
    expect(omit(sid)).toBe(notice(HASH));
  });

  it('forgets an in-flight steer when the turn ends with a terminal error', async () => {
    const sid = track(newSession());
    steer.mockReturnValue(new Promise<boolean>(() => {}));
    void directSteer(sid, [attachment(HASH, 'steer photo.png')]);
    await vi.waitFor(() => expect(steer).toHaveBeenCalledOnce());
    makerChatStore.__applyStreamEventForTest(sid, {
      sessionId: sid, type: 'error', source: 'claude-code', data: { message: 'synthetic terminal failure', isTerminal: true },
    } as never);
    expect(omit(sid)).toBe(notice(HASH));
  });

  it('never borrows a name from unsent, held or paused queue rows when no steer is in flight', () => {
    const sid = track(newSession());
    projectionHandler?.(projection(sid, { queuePaused: true, pendingQueue: [
      row('future-unsent', [image(HASH, 'future draft.png')]),
      row('held-row', [image(HASH, 'future draft.png')], { held: true } as never),
    ] }));
    expect(omit(sid)).toBe(notice(HASH));
  });

  it.each(['refused', 'failed'] as const)('forgets a direct steer that was %s before a late notice arrives', async (outcome) => {
    const sid = track(newSession());
    const pending = deferred<boolean>();
    steer.mockReturnValueOnce(pending.promise);
    const sending = directSteer(sid, [attachment(HASH, 'steer photo.png')]);
    await vi.waitFor(() => expect(steer).toHaveBeenCalledOnce());
    if (outcome === 'refused') pending.resolve(false);
    else pending.reject(new Error('synthetic steer failure'));
    await expect(sending).resolves.toBe(false);
    await settle();
    expect(omit(sid)).toBe(notice(HASH));
  });

  it('keeps the steer of one task out of another task and drops it when the task is purged or the account changes', async () => {
    const first = track(newSession());
    const second = track(newSession());
    steer.mockReturnValue(new Promise<boolean>(() => {}));
    void directSteer(first, [attachment(HASH, 'steer photo.png')]);
    await vi.waitFor(() => expect(steer).toHaveBeenCalledOnce());
    expect(omit(second)).toBe(notice(HASH));
    expect(omit(first)).toBe(notice('steer photo.png'));

    makerChatStore.purgeSession(first);
    expect(omit(first)).toBe(notice(HASH));

    const third = track(newSession());
    void directSteer(third, [attachment(HASH, 'steer photo.png')]);
    await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(2));
    expect(omit(third)).toBe(notice('steer photo.png'));
    const owner = getDataOwnerGeneration();
    try {
      setDataOwnerGeneration('other-account');
      expect(omit(third)).toBe(notice(HASH));
    } finally {
      setDataOwnerGeneration(owner.dataOwnerId, owner.generation);
    }
  });

  it('falls back to the reported name when the same image is in flight or on screen under different names', async () => {
    const sid = track(newSession());
    steer.mockReturnValue(new Promise<boolean>(() => {}));
    void directSteer(sid, [attachment(HASH, 'steer photo.png')]);
    await vi.waitFor(() => expect(steer).toHaveBeenCalledOnce());
    const event = { sessionId: sid, type: 'error', source: 'claude-code', data: { message: notice(HASH), isTerminal: false } } as const;
    const onScreen = (clientId: string, images: ReturnType<typeof image>[]) => ({
      clientId, role: 'user' as const, content: clientId, isStreaming: false, createdAt: '2026-12-16T00:00:00Z', images,
    });
    expect(handleStreamEvent({ ...EMPTY_SESSION_STATE, messages: [onScreen('latest', [image(HASH, 'another name.png')])] }, event).recoverableError)
      .toBe(notice(HASH));
    expect(handleStreamEvent({ ...EMPTY_SESSION_STATE, messages: [onScreen('latest', [image(HASH, 'steer photo.png')])] }, event).recoverableError)
      .toBe(notice('steer photo.png'));
    expect(handleStreamEvent({ ...EMPTY_SESSION_STATE, messages: [onScreen('latest', [image(OTHER, 'unrelated.png')])] }, event).recoverableError)
      .toBe(notice('steer photo.png'));

    void directSteer(sid, [attachment(HASH, 'second name.png')]);
    await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(2));
    expect(omit(sid)).toBe(notice(HASH));
  });

  it('stops using the remembered steer once its message is on screen and is no longer the latest user message', async () => {
    const sid = track(newSession());
    steer.mockReturnValue(new Promise<boolean>(() => {}));
    void directSteer(sid, [attachment(HASH, 'steer photo.png')]);
    await vi.waitFor(() => expect(steer).toHaveBeenCalledOnce());
    const clientId = steer.mock.calls[0]![1].clientId;
    const event = { sessionId: sid, type: 'error', source: 'claude-code', data: { message: notice(HASH), isTerminal: false } } as const;
    const onScreen = (id: string, images: ReturnType<typeof image>[]) => ({
      clientId: id, role: 'user' as const, content: id, isStreaming: false, createdAt: '2026-12-16T00:00:00Z', images,
    });
    expect(handleStreamEvent({ ...EMPTY_SESSION_STATE, messages: [
      onScreen(clientId, [image(HASH, 'steer photo.png')]), onScreen('newer', [image(OTHER, 'unrelated.png')]),
    ] }, event).recoverableError).toBe(notice(HASH));
    expect(omit(sid)).toBe(notice(HASH));
  });

  it('names the attachment of a row steered from the pending menu and forgets it when the steer is refused', async () => {
    const sid = track(newSession());
    projectionHandler?.(projection(sid, { pendingQueue: [
      row('menu', [image(HASH, 'menu photo.png')]),
      row('future-unsent', [image(HASH, 'future draft.png')]),
    ] }));
    const pending = deferred<boolean>();
    steer.mockReturnValueOnce(pending.promise);
    const steering = makerChatStore.steerQueuedMessage(sid, 'menu');
    await vi.waitFor(() => expect(steer).toHaveBeenCalledOnce());
    expect(omit(sid)).toBe(notice('menu photo.png'));
    pending.resolve(false);
    await expect(steering).resolves.toBe(false);
    expect(omit(sid)).toBe(notice(HASH));
  });

  it('keeps the reported name when the steered attachment has no original name or appears twice', async () => {
    const sid = track(newSession());
    const missing = image(HASH, 'unused.png');
    Reflect.deleteProperty(missing, 'originalName');
    projectionHandler?.(projection(sid, { pendingQueue: [row('menu', [missing])] }));
    steer.mockReturnValue(new Promise<boolean>(() => {}));
    void makerChatStore.steerQueuedMessage(sid, 'menu');
    await vi.waitFor(() => expect(steer).toHaveBeenCalledOnce());
    expect(omit(sid)).toBe(notice(HASH));

    const twice = track(newSession());
    void directSteer(twice, [attachment(HASH, 'steer photo.png'), attachment(HASH, 'steer photo.png')]);
    await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(2));
    expect(omit(twice)).toBe(notice(HASH));
  });

  it.each(['boundary', 'teardown'] as const)('discards names immediately on %s without waiting for another account event', async edge => {
    const sid = track(newSession());
    const pending = deferred<boolean>();
    steer.mockReturnValueOnce(pending.promise);
    const sending = directSteer(sid, [attachment(HASH, 'old image.png')]);
    await vi.waitFor(() => expect(steer).toHaveBeenCalledOnce());
    expect(omit(sid)).toBe(notice('old image.png'));
    if (edge === 'boundary') invalidateLiveIngressForDataOwnerBoundary();
    else makerChatStore.__teardownGlobalListeners();
    pending.resolve(true);
    await sending;
    expect(omit(sid)).toBe(notice(HASH));
  });

  it.each(['direct', 'queued'] as const)('forgets a %s steer if the bridge throws synchronously', async origin => {
    const sid = track(newSession());
    projectionHandler?.(projection(sid, { pendingQueue: [row('menu', [image(HASH, 'menu.png')])] }));
    steer.mockImplementationOnce(() => { throw new Error('synthetic bridge throw'); });
    const sending = origin === 'direct'
      ? directSteer(sid, [attachment(HASH, 'direct.png')])
      : makerChatStore.steerQueuedMessage(sid, 'menu');
    await expect(sending).rejects.toThrow('synthetic bridge throw');
    expect(omit(sid)).toBe(notice(HASH));
  });

  it('forgets a refused steer before the queue readback completes', async () => {
    const sid = track(newSession());
    const readback = deferred<AgentInputProjection>();
    const requested = deferred<void>();
    getProjection.mockImplementationOnce(() => {
      requested.resolve();
      return readback.promise;
    });
    steer.mockResolvedValueOnce(false);
    const sending = directSteer(sid, [attachment(HASH, 'refused.png')]);
    await requested.promise;
    try {
      expect(omit(sid)).toBe(notice(HASH));
    } finally {
      readback.resolve(projection(sid));
      await sending;
    }
  });

  it.each(['account', 'purge'] as const)('does not register a stale name when preflight outlives the %s', async edge => {
    const sid = track(newSession());
    const owner = getDataOwnerGeneration();
    const preflight = deferred<boolean>();
    const entered = deferred<void>();
    steer.mockResolvedValueOnce(true);
    const sending = makerChatStore.steerMessage(sid, 'steer now', MODEL, 'medium', 'default', '/repo',
      [attachment(HASH, 'prior.png')], undefined,
      { beforeEnqueue: () => { entered.resolve(); return preflight.promise; } });
    await entered.promise;
    try {
      if (edge === 'account') setDataOwnerGeneration('another');
      else makerChatStore.purgeSession(sid);
      preflight.resolve(true);
      await sending;
      expect(omit(sid)).toBe(notice(HASH));
    } finally { setDataOwnerGeneration(owner.dataOwnerId, owner.generation); }
  });

  it.each(['in-flight', 'accepted'] as const)('retains ambiguity after nine %s steers until the turn ends', async mode => {
    const sid = track(newSession());
    const first = deferred<boolean>();
    if (mode === 'accepted') steer.mockResolvedValue(true);
    else steer.mockReturnValue(first.promise);
    const sent: Promise<boolean>[] = [];
    for (let i = 0; i < 10; i++) {
      const hash = i === 0 || i === 8 ? HASH : OTHER;
      const filename = i === 0 ? 'first.png' : i === 8 ? 'last.png' : 'other.png';
      const op = directSteer(sid, [attachment(hash, filename)]);
      sent.push(op);
      if (mode === 'accepted') await op;
      else await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(i + 1));
      if (i === 7) expect(omit(sid)).toBe(notice('first.png'));
      if (i >= 8) expect.soft(omit(sid)).toBe(notice(HASH));
    }
    first.resolve(true);
    await Promise.all(sent);
    expect(steer).toHaveBeenCalledTimes(10);
    makerChatStore.__applyStreamEventForTest(sid, {
      sessionId: sid, type: 'done', source: 'claude-code', data: { status: 'completed' },
    } as never);
    steer.mockResolvedValueOnce(true);
    await directSteer(sid, [attachment(HASH, 'new-turn.png')]);
    expect(omit(sid)).toBe(notice('new-turn.png'));
  });

  it.each(['folder/photo.png', 'folder\\photo.png'])('shows only the base of %s before and after display', async path => {
    const sid = track(newSession());
    steer.mockResolvedValueOnce(true);
    await directSteer(sid, [attachment(HASH, path)]);
    expect(omit(sid)).toBe(notice('photo.png'));
    const event = { sessionId: sid, type: 'error', source: 'claude-code', data: { message: notice(HASH), isTerminal: false } } as const;
    const message = { clientId: steer.mock.calls[0]![1].clientId, role: 'user' as const, content: 'photo',
      isStreaming: false, createdAt: '2026-12-16T00:00:00Z', images: [image(HASH, path)] };
    expect(handleStreamEvent({ ...EMPTY_SESSION_STATE, messages: [message] }, event).recoverableError).toBe(notice('photo.png'));
  });

  it('names the attachment of a remote queued steer before the message sync arrives and forgets it when refused', async () => {
    const sid = track(newSession());
    projectionHandler?.(projection(sid, { pendingQueue: [
      row('remote-menu', [image(HASH, 'remote menu photo.png')]),
    ] }));
    remoteProjectsStore.pinSessionOrigin('mac-mini', sid);
    const pending = deferred<boolean>();
    deviceInvoke.mockImplementationOnce(async (_deviceId: string, channel: string) => {
      expect(channel).toBe('maker:input:steer');
      return pending.promise;
    });
    const steering = makerChatStore.steerQueuedMessage(sid, 'remote-menu');
    await vi.waitFor(() => expect(deviceInvoke).toHaveBeenCalledWith(
      'mac-mini', 'maker:input:steer', expect.any(Array),
    ));
    expect(omit(sid)).toBe(notice('remote menu photo.png'));

    pending.resolve(false);
    await expect(steering).resolves.toBe(false);
    expect(omit(sid)).toBe(notice(HASH));
  });

  it('names the attachment of an async question supplement steer before the message is persisted and forgets it when falling back to queue', async () => {
    const sid = track(newSession());
    makerChatStore.__applyStreamEventForTest(sid, {
      sessionId: sid, type: 'error', source: 'claude-code', data: { message: 'retrying', isTerminal: false },
    } as never);
    expect(makerChatStore.getSnapshot(sid).agentStatus.isRunning).toBe(true);
    interactionRequestHandler?.({
      sessionId: sid,
      request: {
        kind: 'ask_user_question',
        requestId: 'async-img-req',
        delivery: 'async',
        questions: [{ id: 'q1', question: 'Check this image?' }],
      },
      persistId: 'async-img-card',
    });
    makerChatStore.setAskUserDraft(sid, {
      requestId: 'async-img-req',
      currentIndex: 0,
      answers: { q1: 'See attached' },
      started: true,
    });
    resolveInteraction.mockResolvedValue({ accepted: false });
    aroundClientId.mockResolvedValue([{
      clientId: 'async-img-card',
      role: 'ask_user',
      content: JSON.stringify({ requestId: 'async-img-req', status: 'cancelled' }),
    }]);
    sessionGet.mockResolvedValue({
      id: sid,
      agentKind: 'cc',
      model: MODEL,
      effort: 'medium',
      permissionMode: 'default',
      workingDir: '/repo',
    });

    const acceptedPending = deferred<boolean>();
    steer.mockReturnValueOnce(acceptedPending.promise);
    makerChatStore.answerUserQuestion(
      sid,
      'async-img-req',
      { q1: 'See attached' },
      [attachment(HASH, 'question photo.png')],
    );
    await vi.waitFor(() => expect(steer).toHaveBeenCalledOnce());
    expect(omit(sid)).toBe(notice('question photo.png'));
    acceptedPending.resolve(true);
    await settle();
    expect(omit(sid)).toBe(notice('question photo.png'));

    const refusedSid = track(newSession());
    makerChatStore.__applyStreamEventForTest(refusedSid, {
      sessionId: refusedSid, type: 'error', source: 'claude-code', data: { message: 'retrying', isTerminal: false },
    } as never);
    expect(makerChatStore.getSnapshot(refusedSid).agentStatus.isRunning).toBe(true);
    interactionRequestHandler?.({
      sessionId: refusedSid,
      request: {
        kind: 'ask_user_question',
        requestId: 'async-img-refused',
        delivery: 'async',
        questions: [{ id: 'q1', question: 'Check this image?' }],
      },
      persistId: 'async-img-refused-card',
    });
    makerChatStore.setAskUserDraft(refusedSid, {
      requestId: 'async-img-refused',
      currentIndex: 0,
      answers: { q1: 'See attached' },
      started: true,
    });
    aroundClientId.mockResolvedValueOnce([{
      clientId: 'async-img-refused-card',
      role: 'ask_user',
      content: JSON.stringify({ requestId: 'async-img-refused', status: 'cancelled' }),
    }]);
    sessionGet.mockResolvedValueOnce({
      id: refusedSid,
      agentKind: 'cc',
      model: MODEL,
      effort: 'medium',
      permissionMode: 'default',
      workingDir: '/repo',
    });
    steer.mockResolvedValueOnce(false);
    makerChatStore.answerUserQuestion(
      refusedSid,
      'async-img-refused',
      { q1: 'See attached' },
      [attachment(HASH, 'queued fallback.png')],
    );
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledOnce());
    expect(omit(refusedSid)).toBe(notice(HASH));
  });

  it('names the attachment of a normal send auto-steered during background wait and drops it when steering ends', async () => {
    const sid = track(newSession());
    makerChatStore.__applyStreamEventForTest(sid, {
      sessionId: sid, type: 'error', source: 'claude-code', data: { message: 'awaiting background task', isTerminal: false },
    } as never);
    expect(makerChatStore.getSnapshot(sid).agentStatus.isRunning).toBe(true);

    const queuedRef: { current: AgentInputQueuedMessage | null } = { current: null };
    enqueue.mockImplementationOnce(async (sessionId: string, item?: AgentInputQueuedMessage) => {
      queuedRef.current = item ?? null;
      return projection(sessionId, { pendingQueue: item ? [item] : [] });
    });

    await makerChatStore.sendMessage(
      sid,
      'follow up',
      MODEL,
      'medium',
      'default',
      '/repo',
      [attachment(HASH, 'auto photo.png')],
    );
    const queued = queuedRef.current;
    expect(queued).not.toBeNull();
    expect(makerChatStore.getSnapshot(sid).messages.filter((m) => m.role === 'user')).toHaveLength(0);

    projectionHandler?.(projection(sid, {
      pendingQueue: [queued!],
      steeringQueueClientIds: [queued!.clientId],
    }));
    expect(omit(sid)).toBe(notice('auto photo.png'));

    projectionHandler?.(projection(sid, {
      pendingQueue: [],
      steeringQueueClientIds: [queued!.clientId],
    }));
    expect(makerChatStore.getSnapshot(sid).messages.filter((m) => m.role === 'user')).toHaveLength(0);
    expect(omit(sid)).toBe(notice('auto photo.png'));

    projectionHandler?.(projection(sid, {
      pendingQueue: [],
      steeringQueueClientIds: [],
    }));
    expect(omit(sid)).toBe(notice(HASH));
  });

  it('forgets a projected auto-steer if refused back into pendingQueue and keeps explicit steer names until displayed', async () => {
    const sid = track(newSession());
    const autoRow = row('auto-queued', [image(HASH, 'auto refused.png')]);
    const otherQueued = row('waiting-row', [image(HASH, 'waiting draft.png')]);
    projectionHandler?.(projection(sid, {
      pendingQueue: [autoRow, otherQueued],
      steeringQueueClientIds: ['auto-queued'],
    }));
    expect(omit(sid)).toBe(notice('auto refused.png'));

    projectionHandler?.(projection(sid, {
      pendingQueue: [autoRow, otherQueued],
      steeringQueueClientIds: [],
    }));
    expect(omit(sid)).toBe(notice(HASH));

    const explicitSid = track(newSession());
    const menuRow = row('menu-keep', [image(HASH, 'menu keep.png')]);
    projectionHandler?.(projection(explicitSid, { pendingQueue: [menuRow] }));
    steer.mockResolvedValueOnce(true);
    await expect(makerChatStore.steerQueuedMessage(explicitSid, 'menu-keep')).resolves.toBe(true);
    projectionHandler?.(projection(explicitSid, { pendingQueue: [], steeringQueueClientIds: ['menu-keep'] }));
    projectionHandler?.(projection(explicitSid, { pendingQueue: [], steeringQueueClientIds: [] }));
    expect(omit(explicitSid)).toBe(notice('menu keep.png'));
  });

  it('handles basename, missing names, ambiguity, and overflow for projected steering rows', async () => {
    const autoRow = (clientId: string, originalName?: string) => {
      const img = image(HASH, originalName ?? 'unused.png');
      if (originalName === undefined) Reflect.deleteProperty(img, 'originalName');
      return row(clientId, [img]);
    };

    const basenameSid = track(newSession());
    projectionHandler?.(projection(basenameSid, {
      pendingQueue: [autoRow('direct-auto', 'nested\\auto photo.png'), autoRow('unsent', 'other.png')],
      steeringQueueClientIds: ['direct-auto'],
    }));
    expect(omit(basenameSid)).toBe(notice('auto photo.png'));

    const unsentSid = track(newSession());
    projectionHandler?.(projection(unsentSid, {
      pendingQueue: [autoRow('direct-auto', 'auto photo.png')],
      steeringQueueClientIds: [],
    }));
    expect(omit(unsentSid)).toBe(notice(HASH));

    const missingSid = track(newSession());
    projectionHandler?.(projection(missingSid, {
      pendingQueue: [autoRow('missing-name')],
      steeringQueueClientIds: ['missing-name'],
    }));
    expect(omit(missingSid)).toBe(notice(HASH));

    const conflictSid = track(newSession());
    projectionHandler?.(projection(conflictSid, {
      pendingQueue: [autoRow('direct-auto', 'auto photo.png')],
      steeringQueueClientIds: ['direct-auto'],
    }));
    const conflictEvent = {
      sessionId: conflictSid, type: 'error', source: 'claude-code', data: { message: notice(HASH), isTerminal: false },
    } as const;
    expect(handleStreamEvent({
      ...EMPTY_SESSION_STATE,
      messages: [{ clientId: 'latest', role: 'user', content: 'latest', isStreaming: false, createdAt: '2026-12-16T00:00:00Z', images: [image(HASH, 'conflict.png')] }],
    }, conflictEvent).recoverableError).toBe(notice(HASH));

    const overflowSid = track(newSession());
    steer.mockResolvedValue(true);
    for (let i = 0; i < 9; i++) {
      await directSteer(overflowSid, [attachment(OTHER, `other-${i}.png`)]);
    }
    projectionHandler?.(projection(overflowSid, {
      pendingQueue: [autoRow('after-overflow', 'auto photo.png')],
      steeringQueueClientIds: ['after-overflow'],
    }));
    expect(omit(overflowSid)).toBe(notice(HASH));
  });

  it.each(['account', 'done', 'terminal-error', 'boundary', 'teardown'] as const)(
    'does not re-borrow a projected steering row name from stale pendingQueue after %s before the next projection arrives',
    async (edge) => {
      const sid = track(newSession());
      const owner = getDataOwnerGeneration();
      projectionHandler?.(projection(sid, {
        pendingQueue: [row('old', [image(HASH, 'private.png')])],
        steeringQueueClientIds: ['old'],
      }));
      expect(omit(sid)).toBe(notice('private.png'));

      try {
        if (edge === 'account') {
          setDataOwnerGeneration('other-account');
        } else if (edge === 'done') {
          makerChatStore.__applyStreamEventForTest(sid, {
            sessionId: sid, type: 'done', source: 'claude-code', data: null,
          } as never);
        } else if (edge === 'terminal-error') {
          makerChatStore.__applyStreamEventForTest(sid, {
            sessionId: sid, type: 'error', source: 'claude-code', data: { message: 'terminal failure', isTerminal: true },
          } as never);
        } else if (edge === 'boundary') {
          invalidateLiveIngressForDataOwnerBoundary();
        } else {
          makerChatStore.__teardownGlobalListeners();
        }
        expect(omit(sid)).toBe(notice(HASH));
      } finally {
        setDataOwnerGeneration(owner.dataOwnerId, owner.generation);
      }
    },
  );

  it('does not re-borrow a refused queued steer name from a stale steeringQueueClientIds projection before readback completes', async () => {
    const sid = track(newSession());
    projectionHandler?.(projection(sid, {
      pendingQueue: [row('old', [image(HASH, 'private.png')])],
      steeringQueueClientIds: [],
    }));
    const pending = deferred<boolean>();
    const readback = deferred<AgentInputProjection>();
    steer.mockReturnValueOnce(pending.promise);
    getProjection.mockImplementationOnce(() => readback.promise);

    const steering = makerChatStore.steerQueuedMessage(sid, 'old');
    await vi.waitFor(() => expect(steer).toHaveBeenCalledOnce());
    projectionHandler?.(projection(sid, {
      pendingQueue: [row('old', [image(HASH, 'private.png')])],
      steeringQueueClientIds: ['old'],
    }));
    expect(omit(sid)).toBe(notice('private.png'));

    pending.resolve(false);
    try {
      await expect(steering).resolves.toBe(false);
      expect(omit(sid)).toBe(notice(HASH));
    } finally {
      readback.resolve(projection(sid));
      await settle();
    }
  });
});
