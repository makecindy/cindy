import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Session, TurnDispatchRejectedError, type AgentEvent } from '@cindy/maker-core';

const display = { id: 1, label: 'Display', bounds: { x: 0, y: 0, width: 1728, height: 1117 }, internal: false };
vi.mock('electron', () => ({
  app: { getPreferredSystemLanguages: () => ['en'], getLocale: () => 'en' },
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null },
  ipcMain: { handle: vi.fn() },
  screen: { on: vi.fn(), getAllDisplays: () => [display], getPrimaryDisplay: () => display },
}));
vi.mock('../../appSessionState', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../appSessionState')>()),
  activeOwnerScopeKey: () => 'owner',
}));
vi.mock('../archiveConfirmation.js', () => ({ confirmIslandArchive: vi.fn() }));
vi.mock('../companionIdentity.js', () => ({
  readAgentIslandCompanion: async () => null,
  companionAvatarThumbnail: async () => undefined,
}));
vi.mock('../layoutPreferenceStore.js', () => ({
  readAgentIslandDetachedLayoutPreferences: () => [],
  readAgentIslandLayoutPreferences: () => new Map(),
}));
vi.mock('../../localDb/ipc/sessions.js', () => ({
  getSessionRowSnapshot: async () => null,
  patchSessionMetaInDb: vi.fn(),
}));
vi.mock('../../localDb/sessionInboxFacts.js', () => ({ readSessionInboxFacts: async () => null }));
vi.mock('../../device-link/index.js', () => ({ remoteInvoke: vi.fn() }));
vi.mock('../../im/binding.js', () => ({ bindingStore: { findByTarget: () => undefined } }));
vi.mock('../../device-link/notificationDismissalHost.js', () => ({
  retireReadMobileNotifications: vi.fn(),
  retireAnsweredMobileNotifications: vi.fn(),
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../maker-host/model-route-guard-live.js', () => ({
  verdictForModelRoute: async () => ({ kind: 'pass' }),
}));
vi.mock('../../maker-host/session-provider-store.js', () => ({ getSessionProvider: () => null }));
vi.mock('../../local-model-runtime/preflight.js', () => ({ ensureManagedOllamaReadyForSession: vi.fn() }));
vi.mock('../../maker-ipc/botPermissionDispatch.js', () => ({
  prepareBotPermissionDispatch: async () => () => {},
}));

import { extractAgentIslandPromptText } from '../../maker-ipc/agentHandoff.js';
import { installSessionTurnObserver } from '../../maker-ipc/sessionTurnObserver.js';
import { AgentIslandService } from '../service.js';

const id = 'task';
const image = {
  type: 'user' as const,
  content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }],
};
let service: AgentIslandService;
let session: Session;
let providerSend: () => Promise<void>;
let closed: PromiseWithResolvers<void>;
let emit: (event: AgentEvent) => void;

const running = { type: 'status', data: { status: 'Working', isRunning: true } } as AgentEvent;
const cards = () => service.getLocalTaskOverview().map((card) => card.sessionId);
const canApprove = () => service.isInteractionCurrent(id, service.captureInteractionEpoch(id));
const stop = () => {
  service.handleSessionStopped(id);
  return session.abort();
};

function createSession(remoteHostId: string | null = null) {
  const events = new ReadableStream<AgentEvent>({
    start(controller) {
      emit = (event) => controller.enqueue(event);
      void closed.promise.then(() => controller.close());
    },
  });
  const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };
  session = new Session({
    id, agentKind: 'claude-code', workDir: '/work', remoteHostId, turnStallMs: 0,
    capabilities: {} as never, logger,
    handle: {
      send: () => providerSend(), abort: async () => {}, close: async () => closed.resolve(),
      setInteractionResolver() {}, isTurnRunning: () => false,
      events: () => events,
    } as never,
  });
  session.onEvent((event) => service.handleAgentEvent({ sessionId: id, agentKind: 'claude-code' }, event));
  installSessionTurnObserver({
    onTurnDispatching: (sessionId) => service.handleTurnDispatching(sessionId),
    onTurnUndispatchedAfterStop: (sessionId) => service.handleTurnUndispatchedAfterStop(sessionId),
    silentStopTurnLeaseGate: { supersede() {}, schedule: () => false, supersedeOwnedBy() {} } as never,
    sessionTurnLeaseTracker: { markTurnStarted: async () => {}, markTurnEnded: async () => {} } as never,
    providerTurnLeaseId: () => 'lease',
    log: { debug() {} } as never,
  }, session);
}

beforeEach(() => {
  closed = Promise.withResolvers<void>();
  providerSend = async () => {};
  service = new AgentIslandService({
    getMainWindow: () => null,
    nativeHost: { failed: false, publish: () => true },
  });
  service.handleUserPrompt({ sessionId: id, agentKind: 'claude-code' }, 'first turn');
  createSession();
});

afterEach(async () => {
  await session.close();
  service.resetRuntimeState();
});

describe('approvals after stopping a task', () => {
  it('accepts approvals from an attachment-only turn but not from the stopped one', async () => {
    expect(extractAgentIslandPromptText({ text: '', images: ['a.png'], files: [] })).toBeNull();
    const oldEpoch = service.captureInteractionEpoch(id);
    await stop();
    expect(canApprove()).toBe(false);
    let duringTurn = false;
    providerSend = async () => { duringTurn = canApprove(); };
    await session.send(image as never, { onAccepted: async () => { expect(canApprove()).toBe(false); } });
    expect(duringTurn).toBe(true);
    expect(canApprove()).toBe(true);
    expect(service.isInteractionCurrent(id, oldEpoch)).toBe(false);
  });

  it('stays stopped when Stop arrives before the message is dispatched', async () => {
    await stop();
    const send = vi.fn(async () => {});
    providerSend = send;
    let aborting: Promise<unknown> | undefined;
    await session.send(image as never, { onAccepted: async () => { aborting = stop(); } });
    await aborting;
    expect(send).not.toHaveBeenCalled();
    expect(canApprove()).toBe(false);
  });

  it('stays stopped when Stop arrives right after dispatch', async () => {
    await stop();
    let aborting: Promise<unknown> | undefined;
    providerSend = async () => { aborting = stop(); };
    await session.send(image as never).catch(() => undefined);
    await aborting;
    expect(canApprove()).toBe(false);
  });

  it.each([null, 'box'])('restores the stop when the engine refuses the message (host %s)', async (host) => {
    await session.close();
    closed = Promise.withResolvers<void>();
    createSession(host);
    await stop();
    providerSend = async () => { throw new TurnDispatchRejectedError('refused'); };
    expect(await session.send(image as never)).toMatchObject({ accepted: false });
    expect(canApprove()).toBe(false);
    providerSend = async () => {};
    await session.send(image as never);
    expect(canApprove()).toBe(true);
  });

  it.each([
    { type: 'done', data: {} },
    { type: 'status', data: { status: 'Done', isRunning: false } },
  ] as AgentEvent[])('removes the running card when the engine refuses after starting ($type)', async (end) => {
    await stop();
    providerSend = async () => {
      emit(running);
      await vi.waitFor(() => expect(cards()).toEqual([id]));
      emit(end);
      throw new TurnDispatchRejectedError('refused');
    };
    const seen = vi.fn();
    session.onEvent(seen);
    expect(await session.send(image as never)).toMatchObject({ accepted: false });
    await vi.waitFor(() => expect(seen).toHaveBeenCalledTimes(2));
    expect(cards()).toEqual([]);
    expect(canApprove()).toBe(false);
  });

  it('leaves the text preview rollback unchanged', async () => {
    await stop();
    const meta = { sessionId: id, agentKind: 'claude-code' as const };
    service.handleUserPrompt(meta, 'next', { clientId: 'c1' });
    providerSend = async () => { throw new TurnDispatchRejectedError('refused'); };
    await session.send('next', { onDispatching: () => service.handleUserPromptDispatching(id) });
    service.rollbackUserPrompt(id, 'c1');
    expect(canApprove()).toBe(false);
  });
});
