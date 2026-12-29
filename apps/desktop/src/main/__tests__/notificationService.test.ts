import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { DOMParser } from '@xmldom/xmldom';
import type { Session } from '@cindy/maker-core';
import { MAKER_EVENT_BATCH_CHANNEL, SESSION_ACTIVITY_CHANNEL } from '@cindy/device-link';
import type { BrowserWindow } from 'electron';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DbClient } from '../localDb/client/DbClient';
import { extractRemoteTurnStartedSessionIds } from '../device-link/remoteSessionTurnStart';
import { botProfiles, botSessionLinks, messages, sessions } from '../localDb/schema';

const chatWindow = vi.hoisted(() => ({ url: 'file:///app/index.html#/bots/groups/group-1' }));
vi.mock('../deepLink', () => ({
  getDeepLinkMainWindow: () => ({ isFocused: () => true, isVisible: () => true, webContents: { getURL: () => chatWindow.url } }),
  openMainWindowChatMessage: vi.fn(),
  openMainWindowSession: vi.fn(),
  focusAppWindow: vi.fn(),
  sendWindowDeepLink: vi.fn(),
}));
vi.mock('../agent-island/companionIdentity', () => ({ companionAvatarThumbnail: async () => undefined }));

type IpcHandler = (event: unknown, payload: unknown) => Promise<void> | void;

const registeredHandlers = new Map<string, IpcHandler>();

const notificationCtor = vi.fn();
const notificationInstances: FakeNotification[] = [];
let keepNotificationsOpen = false;
let notificationSupported = true;

class FakeNotification extends EventEmitter {
  readonly id = 'toast-' + notificationInstances.length;
  toastXml = '';
  visible = false;
  readonly close = vi.fn(() => { this.visible = false; });
  constructor(readonly options: { body?: string }) {
    super();
    notificationInstances.push(this);
    notificationCtor(options);
  }
  show(): void {
    this.visible = true;
    this.emit('show');
    if (!keepNotificationsOpen) queueMicrotask(() => {
      this.visible = false;
      this.emit('close');
    });
  }
}

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
  },
  ipcMain: {
    handle: (channel: string, handler: IpcHandler) => {
      registeredHandlers.set(channel, handler);
    },
  },
  Notification: Object.assign(FakeNotification, {
    isSupported: () => notificationSupported,
  }),
  dialog: { showMessageBox: vi.fn(async () => ({ response: 0 })) },
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => true }),
    createFromBuffer: (bytes: Buffer) => ({ bytes, isEmpty: () => false }),
  },
}));

const warn = vi.fn();
vi.mock('../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn,
    error: vi.fn(),
  }),
}));

const markSessionNeedsAttention = vi.fn();
vi.mock('../appBadgeService', () => ({
  markSessionNeedsAttention,
}));

const assertTrustedAppRendererEvent = vi.fn((_event: unknown): void => {});
vi.mock('../security/trustedAppRenderer', () => ({
  assertTrustedAppRendererEvent: (event: unknown) => assertTrustedAppRendererEvent(event),
}));

const isSessionNotificationsMutedSync = vi.fn((_sessionId: string): boolean => false);
vi.mock('../localDb/sessionFlagRegistry', () => ({
  isSessionNotificationsMutedSync: (sessionId: string) => isSessionNotificationsMutedSync(sessionId),
}));

const sendMobileSessionNotify = vi.fn(() => true);
const getMobileNotifyGeneration = vi.fn(() => 7);
const remoteTurnStartedListeners = new Set<(deviceId: string, sessionId: string) => void>();
const onRemoteSessionTurnStarted = vi.fn((listener: (deviceId: string, sessionId: string) => void) => {
  remoteTurnStartedListeners.add(listener);
  return () => { remoteTurnStartedListeners.delete(listener); };
});
function emitRemotePush(deviceId: string, channel: string, payload: unknown): void {
  for (const sessionId of extractRemoteTurnStartedSessionIds(channel, payload)) {
    for (const listener of remoteTurnStartedListeners) listener(deviceId, sessionId);
  }
}
vi.mock('../device-link', () => ({
  sendMobileSessionNotify,
  getMobileNotifyGeneration,
  onRemoteSessionTurnStarted,
}));

const latestMessageText = vi.fn<
  (sessionId: string, role: string) => Promise<string>
>(async () => '');
vi.mock('../localDb/latestMessageText', () => ({
  latestMessageText: (sessionId: string, role: string) => latestMessageText(sessionId, role),
}));
const readSessionNotificationPreview = vi.fn(async (_sessionId: string, _includeReply = true): Promise<import('../localDb/sessionNotificationPreview').SessionNotificationPreview> => ({}));
vi.mock('../localDb/sessionNotificationPreview', () => ({ readSessionNotificationPreview }));
let ownerScopeCurrent = true;
let ownerScopeKey = 'account-a:1';
vi.mock('../device-link/broadcast-tap', () => ({
  captureDataOwnerBroadcastScope: () => ({ ownerScopeKey }),
  isDataOwnerBroadcastScopeCurrent: () => ownerScopeCurrent,
}));
const drainPersistQueue = vi.fn((): Promise<void> => Promise.resolve());
vi.mock('../messagePersistBroadcaster.desktop', () => ({
  drainPersistQueue: () => drainPersistQueue(),
}));
const drainSessionActiveTurnWrites = vi.fn((_sessionId: string): Promise<void> => Promise.resolve());
const getSessionNotificationTurnSignal = vi.fn<typeof import('../localDb/sessionActiveTurn').getSessionNotificationTurnSignal>();
const getSilentContinuationTiming = vi.fn<typeof import('../localDb/sessionActiveTurn').getSilentContinuationTiming>();
const startSilentMarker = vi.fn<typeof import('../localDb/sessionActiveTurn').markSessionSilentContinuationStarted>();
const forgetSilentProjection = vi.fn<typeof import('../localDb/sessionActiveTurn').forgetSilentContinuationProjection>();
const noteSilentSettlement = vi.fn<(sessionId: string, instanceId: string, generation: number) => void>();
vi.mock('../localDb/sessionActiveTurn', () => ({
  drainSessionActiveTurnWrites: (sessionId: string) => drainSessionActiveTurnWrites(sessionId),
  getSessionNotificationTurnSignal: (sessionId: string) => getSessionNotificationTurnSignal(sessionId),
  getSilentContinuationTiming: (...args: Parameters<typeof getSilentContinuationTiming>) => getSilentContinuationTiming(...args),
  markSessionSilentContinuationStarted: (...args: Parameters<typeof startSilentMarker>) => startSilentMarker(...args),
  forgetSilentContinuationProjection: (...args: Parameters<typeof forgetSilentProjection>) => forgetSilentProjection(...args),
  noteSilentContinuationSettled: (...args: Parameters<typeof noteSilentSettlement>) => noteSilentSettlement(...args),
}));

it.each(['parent', 'two continuations'] as const)('keeps the original mobile preview for %s', async (scenario) => {
  const { initNotificationService } = await freshService();
  const { clearCurrentDbClient, setCurrentDbClient } = await import('../localDb/client/current');
  const marker = await vi.importActual<typeof import('../localDb/sessionActiveTurn')>('../localDb/sessionActiveTurn');
  const preview = await vi.importActual<typeof import('../localDb/sessionNotificationPreview')>('../localDb/sessionNotificationPreview');
  const sqlite = new Database(':memory:');
  const db = drizzle(sqlite);
  const client = { drizzle: db } as unknown as DbClient;
  for (const table of [sessions, messages, botProfiles, botSessionLinks]) {
    const { name, columns } = getTableConfig(table);
    sqlite.exec(`CREATE TABLE "${name}" (${columns.map(column => `"${column.name}" ${column.getSQLType()}`).join(', ')})`);
  }
  const task = 'silent-notice';
  const time = vi.spyOn(Date, 'now').mockReturnValue(1000);
  const completion = { sessionId: task, title: 'Task', kind: 'done', channels: { desktop: true, mobile: true } };
  const event = (generation: number) => ({ sessionInstanceId: 'silent-notice-runtime', sessionTurnGeneration: generation });
  setCurrentDbClient(client, 'notification-fixture');
  try {
    initNotificationService(baseDeps(makeFeishuIm(null)));
    getSessionNotificationTurnSignal.mockImplementation(marker.getSessionNotificationTurnSignal);
    drainSessionActiveTurnWrites.mockImplementation(marker.drainSessionActiveTurnWrites);
    if (marker.getSilentContinuationTiming) getSilentContinuationTiming.mockImplementation(marker.getSilentContinuationTiming);
    readSessionNotificationPreview.mockImplementation(preview.readSessionNotificationPreview);

    db.insert(sessions).values({ id: task, source: 'desktop', clearedAt: 1030, createdAt: 0, updatedAt: 0 }).run();
    for (const [id, text, at] of [['cleared', 'Cleared text', 1020], ['visible', 'Original product reply', 1040]] as const) {
      db.insert(messages).values({
        id, clientId: id, sessionId: task, role: 'assistant', content: JSON.stringify(text), createdAt: at,
        agentMeta: JSON.stringify({ turnCompleted: true, assistantPhase: 'final_answer' }),
      }).run();
    }
    marker.markSessionTurnStarted(task);
    await marker.drainSessionActiveTurnWrites(task);
    time.mockReturnValue(1100);
    marker.markSessionTurnEnded(task);
    await marker.drainSessionActiveTurnWrites(task);
    const originalSignal = marker.getSessionNotificationTurnSignal(task);
    expect(originalSignal).toMatchObject({
      ended: true, persistedEventId: 'turn:1000:1100', fallbackEventId: expect.stringContaining('turn:1000:1100:'),
    });
    const warn = vi.fn();
    if (scenario === 'two continuations') {
      time.mockReturnValue(1200);
      await marker.markSessionSilentContinuationStarted(task, 'silent-notice-runtime', 2, () => client, () => true, warn);
      time.mockReturnValue(1300);
      marker.markSessionTurnEndedAfterBarrier(task, Promise.resolve(), event(2));
      await marker.drainSessionActiveTurnWrites(task);
      time.mockReturnValue(1400);
      await marker.markSessionSilentContinuationStarted(task, 'silent-notice-runtime', 3, () => client, () => true, warn);
      expect(warn).not.toHaveBeenCalled();
      expect(db.select().from(sessions).get()).toMatchObject({ activeTurnStartedAt: 1400, lastTurnEndedAt: 1300 });
      expect(await preview.readSessionNotificationPreview(task)).toMatchObject({
        eventId: 'turn:1000:1100', reply: { clientId: 'visible' },
      });
      db.update(sessions).set({ activeTurnStartedAt: 1450 }).run();
      expect(await preview.readSessionNotificationPreview(task)).toEqual({ suppress: true });
      db.update(sessions).set({ activeTurnStartedAt: 1400 }).run();
    }

    time.mockReturnValue(1500);
    const final = Promise.withResolvers<void>();
    marker.markSessionTurnEndedAfterBarrier(task, final.promise, event(3));
    drainPersistQueue.mockReturnValueOnce(final.promise);
    await invokeHandler(completion, windowEvent(1));
    expect(notificationCtor).not.toHaveBeenCalled();
    final.resolve();
    await flushAsync();
    await invokeHandler(completion, windowEvent(2));
    expect(marker.getSessionNotificationTurnSignal(task)).toEqual(originalSignal);
    expect(notificationCtor).toHaveBeenCalledTimes(1);
    expect(sendMobileSessionNotify).toHaveBeenCalledExactlyOnceWith({
      sessionId: task, title: 'Task', kind: 'done', generation: 7,
      detail: 'Original product reply', eventId: 'turn:1000:1100', reply: true,
    });
    expect(JSON.stringify(await preview.readSessionNotificationPreview(task))).toBe(JSON.stringify({
      reply: { clientId: 'visible', text: 'Original product reply' }, eventId: 'turn:1000:1100',
    }));
    db.update(sessions).set({ clearedAt: 1050 }).run();
    expect(await preview.readSessionNotificationPreview(task)).toHaveProperty('reply', undefined);

    time.mockReturnValue(2000);
    marker.markSessionTurnStarted(task);
    await marker.drainSessionActiveTurnWrites(task);
    expect(await preview.readSessionNotificationPreview(task)).toEqual({ suppress: true });
    await invokeHandler(completion);
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(1);
  } finally {
    getSilentContinuationTiming.mockReset();
    time.mockRestore();
    clearCurrentDbClient(client);
    marker._resetSessionActiveTurnStateForTests();
    sqlite.close();
  }
});

it.each(['skip', 'budget', 'second send failure'] as const)('matches the parent terminal presentation after %s', async (scenario) => {
  const { initNotificationService } = await freshService();
  const { clearCurrentDbClient, setCurrentDbClient } = await import('../localDb/client/current');
  const { commitVolatileAppSession, getActiveAppSession } = await import('../appSessionState');
  const marker = await vi.importActual<typeof import('../localDb/sessionActiveTurn')>('../localDb/sessionActiveTurn');
  const preview = await vi.importActual<typeof import('../localDb/sessionNotificationPreview')>('../localDb/sessionNotificationPreview');
  const { projectSessionDetail } = await import('../localDb/sessionQueries');
  const { handleDesktopSilentStopTurnEnd } = await import('../maker-ipc/silentStopTurnEnd.desktop');
  const { handleSilentStopTurnEndWithPorts } = await import('../maker-ipc/silentStopTurnEnd');
  const { SilentStopAutoResumeGuard } = await import('../maker-ipc/silentStopAutoResume');
  const { SilentStopTurnLeaseGate } = await import('../maker-ipc/sessionTurnLease');
  const { ProductTurnWallClockTracker } = await import('../maker-ipc/turnWallClock');
  const sqlite = new Database(':memory:');
  const db = drizzle(sqlite);
  const client = { drizzle: db } as unknown as DbClient;
  for (const table of [sessions, messages, botProfiles, botSessionLinks]) {
    const { name, columns } = getTableConfig(table);
    sqlite.exec(`CREATE TABLE "${name}" (${columns.map(column => `"${column.name}" ${column.getSQLType()}`).join(', ')})`);
  }
  const { configureUserDataDir } = await import('../userDataPath');
  const userData = mkdtempSync(join(tmpdir(), 'cindy-l341-notification-'));
  configureUserDataDir(userData);
  const priorOwner = getActiveAppSession();
  const owner = commitVolatileAppSession('cloud', 'settlement-fixture');
  setCurrentDbClient(client, 'settlement-fixture');
  const time = vi.spyOn(Date, 'now');
  try {
    initNotificationService(baseDeps(makeFeishuIm(null)));
    drainSessionActiveTurnWrites.mockImplementation(marker.drainSessionActiveTurnWrites);
    getSessionNotificationTurnSignal.mockImplementation(marker.getSessionNotificationTurnSignal);
    readSessionNotificationPreview.mockImplementation(preview.readSessionNotificationPreview);
    if (marker.getSilentContinuationTiming) getSilentContinuationTiming.mockImplementation(marker.getSilentContinuationTiming);
    if (marker.markSessionSilentContinuationStarted) startSilentMarker.mockImplementation(marker.markSessionSilentContinuationStarted);
    if (marker.forgetSilentContinuationProjection) forgetSilentProjection.mockImplementation(marker.forgetSilentContinuationProjection);
    if (marker.noteSilentContinuationSettled) noteSilentSettlement.mockImplementation(marker.noteSilentContinuationSettled);

    async function run(withRecovery: boolean) {
      marker._resetSessionActiveTurnStateForTests();
      const task = withRecovery ? 'desktop-settlement' : 'parent-settlement';
      db.insert(sessions).values({ id: task, source: 'desktop', clearedAt: 900, createdAt: 1, updatedAt: 1 }).run();
      db.insert(messages).values({
        id: task, clientId: 'visible', sessionId: task, role: 'assistant', createdAt: 1050,
        content: JSON.stringify('Product reply'), agentMeta: JSON.stringify({ turnCompleted: true, assistantPhase: 'final_answer' }),
      }).run();
      time.mockReturnValue(1000);
      marker.markSessionTurnStarted(task);
      await marker.drainSessionActiveTurnWrites(task);
      const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
      const gate = new SilentStopTurnLeaseGate();
      const guard = new SilentStopAutoResumeGuard({ isEnabled: () => true, log });
      const clock = new ProductTurnWallClockTracker();
      clock.start(task);
      guard.noteUserSend(task);
      let generation = 1;
      let attempts = 0;
      const instanceId = 'settlement-session';
      const session = {
        id: task, instanceId, getTurnGeneration: () => generation,
        async sendHostTurnContinuation(_input: unknown, opts: Parameters<Session['sendHostTurnContinuation']>[1]) {
          const prior = generation;
          opts?.onTurnReserved?.(++generation);
          await opts?.onAccepted?.();
          opts?.onDispatching?.();
          attempts++;
          if (scenario === 'second send failure' && attempts === 2) {
            generation = prior;
            throw new Error('fixture: second provider send failed');
          }
          return { accepted: true };
        },
      } as unknown as Session;
      const settle = vi.fn(async () => { clock.clear(task); });
      const banner = vi.fn(async () => {});
      const ports = {
        silentStopTurnLeaseGate: gate,
        agentInputCoordinatorHolder: null,
        silentStopAutoResumeGuard: guard,
        sessionListActivityTracker: { captureContinuation: () => () => {} },
        productTurnWallClockTracker: clock, advanceRuntimeRecoveryNotice: () => {},
        createDbMessage: async () => ({} as never),
        settleSilentStopDone: settle, surfaceSilentStopExhaustedBanner: banner, log,
      };
      const decisions = scenario === 'budget' ? 3 : 2;
      for (let index = 0; index < decisions; index++) {
        const doneAt = 1100 + index * 6000;
        time.mockReturnValue(doneAt);
        marker.markSessionTurnEndedAfterBarrier(task, Promise.resolve(), { sessionInstanceId: instanceId, sessionTurnGeneration: generation });
        await Promise.resolve();
        await marker.drainSessionActiveTurnWrites(task);
        const lease = `lease-${index}`;
        expect(gate.schedule(task, session, lease)).toBe(true);
        time.mockReturnValue(doneAt + 1500);
        if (scenario === 'skip' && index === 1) guard.noteSessionReset(task);
        if (withRecovery) {
          await handleDesktopSilentStopTurnEnd(session, doneAt, lease, undefined, { ...ports, owner, getBoundSession: () => session });
        } else {
          await handleSilentStopTurnEndWithPorts(session, doneAt, lease, undefined, ports);
        }
        await marker.drainSessionActiveTurnWrites(task);
        if (index + 1 < decisions) guard.noteTurnStarted(task);
      }
      expect(attempts).toBe(scenario === 'skip' ? 1 : 2);
      expect(settle).toHaveBeenCalledOnce();
      sendMobileSessionNotify.mockClear();
      notificationCtor.mockClear();
      const payload = { sessionId: task, title: 'Task', kind: 'done', channels: { desktop: true, mobile: true } };
      await invokeHandler(payload, windowEvent(1));
      await invokeHandler(payload, windowEvent(2));
      const notice = await preview.readSessionNotificationPreview(task);
      const row = db.select().from(sessions).all().find(entry => entry.id === task)!;
      const timing = marker.getSilentContinuationTiming?.(task, row.activeTurnStartedAt, client);
      const detail = projectSessionDetail({ ...row, messageCount: 1, latestMessageExtract: null, latestMessageRole: null },
        undefined, timing?.startedAt ?? undefined, timing?.settledEndAt);
      sqlite.prepare('UPDATE sessions SET cleared_at = 1060 WHERE id = ?').run(task);
      const cleared = await preview.readSessionNotificationPreview(task);
      const sends = sendMobileSessionNotify.mock.calls as unknown as Array<[{ sessionId: string; eventId: string; detail?: string }]>;
      expect(sends).toHaveLength(1);
      const [{ eventId, detail: reply }] = sends[0];
      return {
        eventId, reply, notice, cleared, signal: marker.getSessionNotificationTurnSignal(task),
        elapsed: detail.turnElapsedMs, desktopCount: notificationCtor.mock.calls.length,
        settlements: settle.mock.calls.length, failures: banner.mock.calls.length,
      };
    }

    const parent = await run(false);
    if (process.env.CINDY_L341_D3_REFERENCE_ONLY === '1') {
      console.info('L341 D3 parent', scenario, JSON.stringify(parent));
      return;
    }
    const desktop = await run(true);
    if (process.env.CINDY_L341_D3_CAPTURE === '1') console.info('L341 D3 desktop', scenario, JSON.stringify(desktop));
    expect(desktop).toEqual(parent);
  } finally {
    startSilentMarker.mockReset();
    forgetSilentProjection.mockReset();
    noteSilentSettlement.mockReset();
    getSilentContinuationTiming.mockReset();
    time.mockRestore();
    clearCurrentDbClient(client);
    marker._resetSessionActiveTurnStateForTests();
    sqlite.close();
    commitVolatileAppSession(priorOwner.mode, priorOwner.dataOwnerId);
    rmSync(userData, { recursive: true, force: true });
  }
});

interface FakeFeishuIM {
  getOwnerOpenId: ReturnType<typeof vi.fn>;
  sendText: ReturnType<typeof vi.fn>;
  sendMarkdownText: ReturnType<typeof vi.fn>;
}

function makeFeishuIm(ownerOpenId: string | null): FakeFeishuIM {
  return {
    getOwnerOpenId: vi.fn(() => ownerOpenId),
    sendText: vi.fn(async () => ({ messageId: 'msg-plain' })),
    sendMarkdownText: vi.fn(async () => ({ messageId: 'msg-1' })),
  };
}

async function freshService() {
  vi.resetModules();
  registeredHandlers.clear();
  notificationCtor.mockClear();
  notificationInstances.length = 0;
  warn.mockClear();
  notificationSupported = true;
  ownerScopeCurrent = true;
  ownerScopeKey = 'account-a:1';
  markSessionNeedsAttention.mockClear();
  assertTrustedAppRendererEvent.mockReset();
  isSessionNotificationsMutedSync.mockReset().mockReturnValue(false);
  sendMobileSessionNotify.mockReset().mockReturnValue(true);
  getMobileNotifyGeneration.mockClear();
  remoteTurnStartedListeners.clear();
  onRemoteSessionTurnStarted.mockClear();
  latestMessageText.mockReset().mockResolvedValue('');
  readSessionNotificationPreview.mockReset().mockImplementation(async (sessionId, includeReply = true) => {
    if (!includeReply) return {};
    const text = await latestMessageText(sessionId, 'assistant');
    return text ? { reply: { clientId: 'reply-id', text }, eventId: 'reply-id' } : {};
  });
  drainPersistQueue.mockClear();
  drainSessionActiveTurnWrites.mockReset().mockResolvedValue(undefined);
  getSessionNotificationTurnSignal.mockReset().mockReturnValue(undefined);
  const service = await import('../notificationService');
  const { setMainLocale } = await import('../i18n.desktop');
  setMainLocale('zh-CN');
  return service;
}

function windowEvent(senderId: number): { sender: { id: number } } {
  return { sender: { id: senderId } };
}

async function invokeHandler(payload: unknown, event: unknown = {}): Promise<void> {
  const handler = registeredHandlers.get('notification:show-session-event');
  if (!handler) throw new Error('handler not registered');
  await handler(event, payload);
  await flushAsync();
}

const flushAsync = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  vi.useRealTimers();
});

const baseDeps = (feishuIm: FakeFeishuIM) => ({
  getWindow: () => null,
  feishuIm: feishuIm as unknown as Parameters<
    Awaited<ReturnType<typeof freshService>>['initNotificationService']
  >[0]['feishuIm'],
});

describe('notificationService — channels 分发', () => {
  it('applies the sound policy only where a Cindy sound can replace the system one', async () => {
    const { initNotificationService, showDesktopSessionEvent, showDesktopChatMessage } = await freshService();
    let silent = true;
    initNotificationService({ ...baseDeps(makeFeishuIm(null)), shouldSilenceTaskNotification: (kind) => silent && kind !== 'error' });
    showDesktopSessionEvent(() => null, { sessionId: 'sound-task', title: 'Task', kind: 'done' });
    expect(notificationCtor).toHaveBeenLastCalledWith(expect.objectContaining({ silent: true }));
    showDesktopSessionEvent(() => null, { sessionId: 'sound-task', title: 'Task', kind: 'error' });
    expect(notificationCtor).toHaveBeenLastCalledWith(expect.objectContaining({ silent: false }));
    showDesktopSessionEvent(() => null, { sessionId: '', title: 'Schedule', kind: 'done' });
    expect(notificationCtor).toHaveBeenLastCalledWith(expect.objectContaining({ silent: false }));
    const chat = { groupId: 'sound-chat', groupName: 'Chat', messageId: 'reply', senderName: 'Cindy', avatar: '', preview: 'Done' };
    await showDesktopChatMessage(chat, () => true);
    expect(notificationCtor).toHaveBeenLastCalledWith(expect.not.objectContaining({ silent: true }));
    silent = false;
    showDesktopSessionEvent(() => null, { sessionId: 'sound-task', title: 'Task', kind: 'done' });
    expect(notificationCtor).toHaveBeenLastCalledWith(expect.objectContaining({ silent: false }));
  });

  it('keeps the system notification sound muted when the event sound volume is zero', async () => {
    const { initNotificationService } = await freshService();
    const { DEFAULT_AGENT_ISLAND_SOUND_SETTINGS, hasAgentIslandNotificationSound } = await import('../../shared/agentIsland');
    const settings = { ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS, volume: 0 };
    initNotificationService({
      ...baseDeps(makeFeishuIm(null)),
      isTaskAlertShownElsewhere: (kind) => kind !== 'error',
      shouldSilenceTaskNotification: (kind) => hasAgentIslandNotificationSound(settings, kind),
    });
    await invokeHandler({
      sessionId: 'quiet-error', title: 'Task', kind: 'error', alertEventId: 'turn:1:error',
      channels: { desktop: true, feishu: false, mobile: false },
    });
    expect(notificationCtor).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ silent: true }));
  });

  it('arbitrates desktop toast suppression and disconnected-display fallback via isTaskAlertShownElsewhere', async () => {
    const { initNotificationService } = await freshService();
    let ownedElsewhere = true;
    initNotificationService({
      ...baseDeps(makeFeishuIm(null)),
      isTaskAlertShownElsewhere: () => ownedElsewhere,
    });

    await invokeHandler({
      sessionId: 'owned-1', title: 'Task', kind: 'done',
      channels: { desktop: true, feishu: false, mobile: false },
    });
    await invokeHandler({
      sessionId: 'owned-2', title: 'Task', kind: 'needs-reply', alertEventId: 'turn:1:ask',
      channels: { desktop: true, feishu: false, mobile: false },
    });
    await invokeHandler({
      sessionId: 'owned-3', title: 'Task', kind: 'error', alertEventId: 'turn:1:error',
      channels: { desktop: true, feishu: false, mobile: false },
    });
    expect(notificationCtor).not.toHaveBeenCalled();

    ownedElsewhere = false;
    await invokeHandler({
      sessionId: 'fallback-1', title: 'Task', kind: 'done',
      channels: { desktop: true, feishu: false, mobile: false },
    });
    await invokeHandler({
      sessionId: 'fallback-2', title: 'Task', kind: 'needs-reply', alertEventId: 'turn:2:ask',
      channels: { desktop: true, feishu: false, mobile: false },
    });
    await invokeHandler({
      sessionId: 'fallback-3', title: 'Task', kind: 'error', alertEventId: 'turn:2:error',
      channels: { desktop: true, feishu: false, mobile: false },
    });
    expect(notificationCtor).toHaveBeenCalledTimes(3);

    await invokeHandler({
      sessionId: 'pref-off', title: 'Task', kind: 'done',
      channels: { desktop: false, feishu: false, mobile: false },
    });
    expect(notificationCtor).toHaveBeenCalledTimes(3);
  });

  it('routes desktop notification clicks with their original host and message, fenced by owner', async () => {
    const { showDesktopSessionEvent, initNotificationService } = await freshService();
    const { openMainWindowSession } = await import('../deepLink');
    vi.mocked(openMainWindowSession).mockClear();
    showDesktopSessionEvent(() => null, {
      sessionId: 'remote-task', deviceId: 'studio', messageClientId: 'answer', title: 'Reply', kind: 'done',
    });
    notificationInstances[0]!.emit('click');
    expect(openMainWindowSession).toHaveBeenLastCalledWith('remote-task', { deviceId: 'studio', messageClientId: 'answer' });
    ownerScopeCurrent = false;
    notificationInstances[0]!.emit('click');
    expect(openMainWindowSession).toHaveBeenCalledTimes(1);
    ownerScopeCurrent = true;
    initNotificationService(baseDeps(makeFeishuIm(null)));
    readSessionNotificationPreview.mockResolvedValue({ reply: { clientId: 'reply-original', text: 'Answer' } });
    await invokeHandler({ sessionId: 'original', title: 'Reply', kind: 'done' });
    notificationInstances.at(-1)!.emit('click');
    expect(openMainWindowSession).toHaveBeenLastCalledWith('original', { messageClientId: 'reply-original' });
  });

  it('routes Windows toast activations by notification tag and handles a duplicate click only once', async () => {
    const { initNotificationService, showDesktopSessionEvent } = await freshService();
    const { openMainWindowSession } = await import('../deepLink');
    vi.mocked(openMainWindowSession).mockClear();
    initNotificationService({ ...baseDeps(makeFeishuIm(null)), shouldSilenceTaskNotification: kind => kind === 'done' });
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      keepNotificationsOpen = true;
      showDesktopSessionEvent(() => null, {
        sessionId: 'completed-task', deviceId: 'remote-pc', messageClientId: 'last-reply',
        title: 'A & <B> 🌲', body: 'Result <ok> & done', kind: 'done',
      });
      showDesktopSessionEvent(() => null, { sessionId: 'other-task', title: 'Other\u0000task', kind: 'error' });
      const [first, second] = notificationInstances;
      const parseToast = (notification: FakeNotification) => {
        expect(notification.toastXml).toBeTruthy();
        const doc = new DOMParser().parseFromString(notification.toastXml, 'application/xml');
        const args = new URLSearchParams(doc.documentElement!.getAttribute('launch')!);
        expect([...args]).toEqual([['type', 'click'], ['tag', notification.id]]);
        return { doc, tag: args.get('tag') };
      };
      const { doc, tag } = parseToast(first!);
      expect(doc.getElementsByTagName('text').item(0)?.textContent).toBe('Cindy · A & <B> 🌲');
      expect(doc.getElementsByTagName('text').item(1)?.textContent).toBe('Result <ok> & done');
      expect(doc.getElementsByTagName('audio').item(0)?.getAttribute('silent')).toBe('true');
      const other = parseToast(second!);
      expect(other.doc.getElementsByTagName('audio')).toHaveLength(0);
      expect(other.doc.getElementsByTagName('text').item(0)?.textContent).toBe('Cindy · Other task');
      const activated = notificationInstances.find(notification => notification.id === tag)!;
      activated.emit('click');
      activated.emit('click');
      expect(openMainWindowSession).toHaveBeenCalledExactlyOnceWith('completed-task', {
        deviceId: 'remote-pc', messageClientId: 'last-reply',
      });
      ownerScopeCurrent = false;
      second!.emit('click');
      expect(openMainWindowSession).toHaveBeenCalledTimes(1);
    } finally {
      keepNotificationsOpen = false;
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('does not suppress an unread thread merely because its group is focused', async () => {
    const { showDesktopChatMessage } = await freshService();
    const payload = { groupId: 'group-1', groupName: 'Group', messageId: 'message-1', senderName: 'Other', avatar: '', preview: 'Reply' };
    await showDesktopChatMessage(payload, () => true);
    expect(notificationCtor).not.toHaveBeenCalled();
    await showDesktopChatMessage({ ...payload, threadRootId: 'thread-2' }, () => true);
    expect(notificationCtor).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title: 'Group', body: 'Other: Reply' }));
  });
  it('uses request ownership after a handoff ends and rejects unknown or cross-session request IDs', async () => {
    const { initNotificationService } = await freshService();
    const { notifyInputHandoffOnce, forgetInputHandoffNotice, clearInputHandoffChannelNotices } =
      await import('../im/shared/inputHandoffChannelNotice');
    const feishuIm = makeFeishuIm('owner');
    initNotificationService(baseDeps(feishuIm));
    const notify = (sessionId: string, inputHandoffRequestId: string) => invokeHandler({
      sessionId, inputHandoffRequestId, title: 'Bot', kind: 'needs-reply',
      channels: { desktop: false, feishu: true, mobile: false },
    });
    try {
      await notifyInputHandoffOnce('im-bot', 'settled-request', async () => true);
      await notify('im-bot', 'settled-request');
      expect(feishuIm.sendMarkdownText).not.toHaveBeenCalled();
      await notify('other-bot', 'settled-request');
      forgetInputHandoffNotice('im-bot', 'settled-request');
      await notify('im-bot', 'settled-request');
      expect(feishuIm.sendMarkdownText).not.toHaveBeenCalled();
      await notifyInputHandoffOnce('desktop-bot', 'ordinary-request', async () => false);
      await notify('desktop-bot', 'ordinary-request');
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledOnce();
    } finally {
      clearInputHandoffChannelNotices();
    }
  });

  it.each(['owned', 'owner-changed', 'focused', 'muted'] as const)(
    'keeps desktop independent of delayed handoff ownership (%s)', async outcome => {
      const { initNotificationService } = await freshService();
      const { notifyInputHandoffOnce, forgetInputHandoffNotice, clearInputHandoffChannelNotices } =
        await import('../im/shared/inputHandoffChannelNotice');
      const feishuIm = makeFeishuIm('owner');
      let focused = false;
      initNotificationService({ ...baseDeps(feishuIm), getWindow: () => ({ isFocused: () => focused }) as unknown as BrowserWindow });
      let release!: (handled: boolean) => void;
      const decision = new Promise<boolean>(resolve => { release = resolve; });
      void notifyInputHandoffOnce('bot', 'request', () => decision);
      try {
        const pending = registeredHandlers.get('notification:show-session-event')!({}, {
          sessionId: 'bot', title: 'Bot', kind: 'needs-reply', inputHandoffRequestId: 'request',
          ...(outcome === 'muted' ? { markAttention: false } : {}),
          channels: { desktop: true, feishu: true, mobile: false },
        });
        await flushAsync();
        expect(notificationCtor).toHaveBeenCalledOnce();
        expect(feishuIm.sendMarkdownText).not.toHaveBeenCalled();
        forgetInputHandoffNotice('bot', 'request');
        if (outcome === 'owner-changed') ownerScopeCurrent = false;
        if (outcome === 'focused') focused = true;
        if (outcome === 'muted') isSessionNotificationsMutedSync.mockReturnValue(true);
        release(outcome === 'owned');
        await pending;
        expect(feishuIm.sendMarkdownText).not.toHaveBeenCalled();
      } finally {
        clearInputHandoffChannelNotices();
      }
    },
  );

  it('deduplicates channel-owned handoff steps while preserving desktop bot fallback and other notices', async () => {
    const { initNotificationService } = await freshService();
    const { bindInputHandoffChannelNotice, sendInputHandoffChannelNotice, notifyInputHandoffOnce, clearInputHandoffChannelNotices } =
      await import('../im/shared/inputHandoffChannelNotice');
    const feishuIm = makeFeishuIm('owner');
    initNotificationService(baseDeps(feishuIm));
    const statusListeners = new Set<(status: string) => void>();
    bindInputHandoffChannelNotice({
      id: 'im-bot',
      onStatusChange: (listener: (status: string) => void) => {
        statusListeners.add(listener);
        return () => statusListeners.delete(listener);
      },
    } as unknown as Session, async () => true);
    const notify = (sessionId: string, kind = 'needs-reply', requestId?: string) => invokeHandler({
      sessionId, title: 'Bot', kind, ...(requestId ? { inputHandoffRequestId: requestId } : {}),
      channels: { desktop: true, feishu: true, mobile: false },
    });
    const claim = (sessionId: string, requestId: string) => notifyInputHandoffOnce(sessionId, requestId,
      async () => sendInputHandoffChannelNotice(sessionId, 'pointer', { warn }));
    try {
      await claim('im-bot', 'request-1');
      await notify('im-bot', 'needs-reply', 'request-1');
      await notify('im-bot', 'needs-reply', 'request-1');
      expect(feishuIm.sendMarkdownText).not.toHaveBeenCalled();
      expect(notificationCtor).toHaveBeenCalledTimes(2);
      expect(markSessionNeedsAttention).toHaveBeenCalledWith('im-bot');
      expect(sendMobileSessionNotify).not.toHaveBeenCalled();

      await claim('desktop-bot', 'request-desktop');
      await notify('desktop-bot', 'needs-reply', 'request-desktop');
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledOnce();

      await notify('im-bot');
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(2);
      await claim('im-bot', 'request-2');
      await notify('im-bot', 'needs-reply', 'request-2');
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(2);
      await notify('im-bot', 'error');
      await notify('im-bot', 'done');
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(4);

      statusListeners.forEach(listener => listener('closed'));
      await claim('im-bot', 'request-3');
      await notify('im-bot', 'needs-reply', 'request-3');
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(5);
    } finally {
      clearInputHandoffChannelNotices();
    }
  });

  it('「消息免打扰」任务不发任何外向提醒，但未读照旧记账', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('owner');
    initNotificationService(baseDeps(feishuIm));
    isSessionNotificationsMutedSync.mockReturnValue(true);

    await invokeHandler({ sessionId: 'muted', title: 'Muted', kind: 'done', channels: { desktop: true, feishu: true, mobile: true } });
    await invokeHandler({ sessionId: 'muted', title: 'Muted', kind: 'needs-reply', channels: { desktop: true, feishu: true, mobile: true } });

    expect(isSessionNotificationsMutedSync).toHaveBeenCalledWith('muted');
    expect(markSessionNeedsAttention).toHaveBeenCalledTimes(2);
    expect(notificationCtor).not.toHaveBeenCalled();
    expect(sendMobileSessionNotify).not.toHaveBeenCalled();
    expect(feishuIm.sendMarkdownText).not.toHaveBeenCalled();
    expect(feishuIm.sendText).not.toHaveBeenCalled();
  });

  it('main 内直接调公共出口时同样受静音门禁，其它设备任务不受影响', async () => {
    const { initNotificationService, showDesktopSessionEvent } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm('owner')));
    isSessionNotificationsMutedSync.mockReturnValue(true);

    expect(showDesktopSessionEvent(() => null, { sessionId: 'muted', title: 'Muted', kind: 'needs-reply' })).toBe(false);
    expect(notificationCtor).not.toHaveBeenCalled();

    expect(showDesktopSessionEvent(() => null, { sessionId: 'muted', title: 'Remote', kind: 'needs-reply', markAttention: false })).toBe(true);
    expect(notificationCtor).toHaveBeenCalledOnce();
  });

  it('keeps remote-device notifications when a local task with the same id is muted', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('owner');
    initNotificationService(baseDeps(feishuIm));
    isSessionNotificationsMutedSync.mockReturnValue(true);

    await invokeHandler({
      sessionId: 'collision',
      title: 'Remote',
      kind: 'needs-reply',
      markAttention: false,
      channels: { desktop: true, feishu: true, mobile: true },
    });

    expect(notificationCtor).toHaveBeenCalledOnce();
    expect(feishuIm.sendMarkdownText).toHaveBeenCalledOnce();
    expect(sendMobileSessionNotify).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'collision', muteExempt: true }),
    );
  });

  it('keeps every channel for a task that is not muted', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('owner');
    initNotificationService(baseDeps(feishuIm));

    await invokeHandler({ sessionId: 'loud', title: 'Loud', kind: 'needs-reply', channels: { desktop: true, feishu: true, mobile: true } });

    expect(notificationCtor).toHaveBeenCalledOnce();
    expect(feishuIm.sendMarkdownText).toHaveBeenCalledOnce();
  });

  it('re-checks the mute after preview enrichment so muting during the wait still suppresses', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('owner');
    const preview = vi.fn(async () => {
      isSessionNotificationsMutedSync.mockReturnValue(true);
      return { eventId: 'turn:1:2' };
    });
    readSessionNotificationPreview.mockImplementation(preview);
    initNotificationService(baseDeps(feishuIm));
    getSessionNotificationTurnSignal.mockReturnValue({ id: 'turn:1:2', fallbackEventId: 'turn:1:2', ended: true });

    await invokeHandler({ sessionId: 's1', title: 'Mid-flight', kind: 'done', channels: { desktop: true, feishu: true, mobile: true } });

    expect(preview).toHaveBeenCalled();
    expect(notificationCtor).not.toHaveBeenCalled();
    expect(feishuIm.sendMarkdownText).not.toHaveBeenCalled();
  });

  it('同步并校验 renderer 持久化的桌面通知总开关', async () => {
    const { getDesktopNotificationsEnabled, initNotificationService, showPrivacyScreenNotification } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm('ou_owner')));
    const handler = registeredHandlers.get('notification:set-desktop-enabled');
    expect(handler).toBeDefined();

    const openSettings = vi.fn();
    showPrivacyScreenNotification('Privacy screen', 'Control permission required', openSettings);
    expect(notificationCtor).toHaveBeenCalledExactlyOnceWith({ title: 'Privacy screen', body: 'Control permission required' });
    expect(openSettings).not.toHaveBeenCalled();
    notificationInstances[0]!.emit('click');
    expect(openSettings).toHaveBeenCalledOnce();
    await handler?.({}, false);
    showPrivacyScreenNotification('Privacy screen', 'Cover failed', openSettings);
    expect(notificationCtor).toHaveBeenCalledTimes(1);
    expect(getDesktopNotificationsEnabled()).toBe(false);
    expect(() => handler?.({}, 'false')).toThrow(
      'notification desktop enabled must be a boolean',
    );
  });

  it('payload.channels 缺省 → 仅桌面 toast (默认契约,防御漏传)', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('ou_owner');
    initNotificationService(baseDeps(feishuIm));

    await invokeHandler({ sessionId: 's1', title: 'Hello', kind: 'done' });

    expect(notificationCtor).toHaveBeenCalledTimes(1);
    expect(markSessionNeedsAttention).toHaveBeenCalledWith('s1');
    expect(feishuIm.sendMarkdownText).not.toHaveBeenCalled();
    expect(sendMobileSessionNotify).not.toHaveBeenCalled();
  });

  it('payload 运行时校验:非法 kind / 超长 title / 空 sessionId 直接 reject,不进任何通道', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('ou_owner');
    initNotificationService(baseDeps(feishuIm));

    const invalids = [
      { sessionId: '', title: 'x', kind: 'done' },
      { sessionId: 's1', title: 'x', kind: 'pwned' },
      { sessionId: 's1', title: 'x'.repeat(1025), kind: 'done' },
      { sessionId: 's1', title: 'x', kind: 'done', channels: 'all' },
      null,
      ...['', 1, 'x'.repeat(257)].map(inputHandoffRequestId => ({ sessionId: 's1', title: 'x', kind: 'needs-reply', inputHandoffRequestId })),
      { sessionId: 's1', title: 'x', kind: 'done', inputHandoffRequestId: 'request' },
    ];
    for (const payload of invalids) {
      await expect(invokeHandler(payload)).rejects.toThrow('invalid session event payload');
    }
    expect(notificationCtor).not.toHaveBeenCalled();
    expect(sendMobileSessionNotify).not.toHaveBeenCalled();
    expect(markSessionNeedsAttention).not.toHaveBeenCalled();
  });

  it('does not reject a needs-reply whose alert id is longer than 256', async () => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm(null)));
    const channels = { desktop: true, feishu: false, mobile: false };
    const tooLong = 'plugin:' + 'k'.repeat(260);

    await expect(invokeHandler({
      sessionId: 's1', title: 'Ask', kind: 'needs-reply', alertEventId: tooLong, channels,
    })).resolves.toBeUndefined();
    expect(notificationCtor).toHaveBeenCalledTimes(1);

    await invokeHandler({
      sessionId: 's1', title: 'Ask', kind: 'needs-reply', alertEventId: tooLong, channels,
    });
    expect(notificationCtor).toHaveBeenCalledTimes(2);
  });

  it('mobile 通道同步抛错不 reject invoke,飞书分支照常执行', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('ou_owner');
    initNotificationService(baseDeps(feishuIm));
    sendMobileSessionNotify.mockImplementationOnce(() => {
      throw new Error('ws send failed');
    });

    await expect(
      invokeHandler({
        sessionId: 's1',
        title: 'Hello',
        kind: 'done',
        channels: { desktop: false, feishu: true, mobile: true },
      }),
    ).resolves.toBeUndefined();
    expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(1);
    await flushAsync();
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(1);
  });

  it('delivers a bounded fallback when persistence stalls, without a late or retried duplicate', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('ou_owner');
    initNotificationService(baseDeps(feishuIm));
    vi.useFakeTimers();
    let release!: () => void;
    drainPersistQueue.mockReturnValueOnce(new Promise<void>((resolve) => { release = resolve; }));
    readSessionNotificationPreview.mockImplementation(async (_id, includeReply = true, includeAvatar = includeReply) => ({
      teammateName: 'Cindy', teammateBotId: 'bot-1', eventId: 'turn:100:200',
      ...(includeAvatar ? { teammateAvatar: { kind: 'preset' as const, value: 'cindy' } } : {}),
      ...(includeReply ? { reply: { clientId: 'final-2', text: '**Finished**' } } : {}),
    }));
    const payload = { sessionId: 's1', title: 'Cindy', kind: 'done', channels: { desktop: true, feishu: true, mobile: true } };
    await registeredHandlers.get('notification:show-session-event')!({}, payload);
    expect(feishuIm.sendText).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(notificationCtor).toHaveBeenCalledWith(expect.objectContaining({ title: 'Cindy', body: '有新回复' }));
    expect(sendMobileSessionNotify).toHaveBeenCalledWith(expect.objectContaining({
      fallbackBody: '有新回复',
      teammateBotId: 'bot-1',
      teammateAvatar: { kind: 'preset', value: 'cindy' },
    }));
    expect(feishuIm.sendText).toHaveBeenCalledWith('ou_owner', 'Cindy\n有新回复');
    expect((sendMobileSessionNotify.mock.calls[0] as unknown as [Record<string, unknown>])[0]).not.toHaveProperty('eventId');
    release();
    await vi.advanceTimersByTimeAsync(0);
    await registeredHandlers.get('notification:show-session-event')!({}, payload);
    await vi.advanceTimersByTimeAsync(0);
    expect(notificationCtor).toHaveBeenCalledTimes(1);
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(1);
    expect(feishuIm.sendText).toHaveBeenCalledTimes(1);
  });

  it('skips the local badge mark for remote device tasks while keeping other channels', async () => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm('ou_owner')));
    markSessionNeedsAttention.mockClear();

    await invokeHandler({
      sessionId: 'remote-1',
      title: 'Fix login',
      kind: 'needs-reply',
      markAttention: false,
      remoteDeviceId: 'execution-host',
      channels: { desktop: false, feishu: false, mobile: true },
    });

    expect(markSessionNeedsAttention).not.toHaveBeenCalled();
    await flushAsync();
    expect(sendMobileSessionNotify).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'remote-1', remoteDeviceId: 'execution-host', muteExempt: true,
    }));
    await expect(invokeHandler({ sessionId: 'remote-1', title: 'x', kind: 'done', markAttention: 'no' }))
      .rejects.toThrow('invalid session event payload');
    for (const remoteDeviceId of ['', 42, 'x'.repeat(257)]) {
      await expect(invokeHandler({ sessionId: 'remote-1', title: 'x', kind: 'error', remoteDeviceId }))
        .rejects.toThrow('invalid session event payload');
    }
  });

  it('rejects a caller that is not the Cindy renderer before any channel or badge work', async () => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm('ou_owner')));
    assertTrustedAppRendererEvent.mockImplementationOnce(() => {
      throw new Error('PERMISSION_DENIED');
    });

    await expect(
      invokeHandler({
        sessionId: 's1',
        title: 'Fix login',
        kind: 'done',
        channels: { desktop: true, feishu: true, mobile: true },
      }),
    ).rejects.toThrow('PERMISSION_DENIED');

    expect(assertTrustedAppRendererEvent).toHaveBeenCalledTimes(1);
    expect(markSessionNeedsAttention).not.toHaveBeenCalled();
    expect(notificationCtor).not.toHaveBeenCalled();
    expect(sendMobileSessionNotify).not.toHaveBeenCalled();
  });

  it('does not treat a pre-drain running snapshot as a reason to lose the completion fallback', async () => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm('owner')));
    vi.useFakeTimers();
    let release!: () => void;
    drainPersistQueue.mockReturnValueOnce(new Promise<void>((resolve) => { release = resolve; }));
    readSessionNotificationPreview.mockResolvedValueOnce({ teammateName: 'Cindy', suppress: true });
    const payload = { sessionId: 'bot-main', title: 'Cindy', kind: 'done', channels: { desktop: true, mobile: true } };

    await registeredHandlers.get('notification:show-session-event')!({}, payload);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(notificationCtor).toHaveBeenCalledWith(expect.objectContaining({ title: 'Cindy', body: '有新回复' }));
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(notificationCtor).toHaveBeenCalledTimes(1);
  });

  it('sends the current turn fallback when its terminal marker write failed', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('owner');
    initNotificationService(baseDeps(feishuIm));
    getSessionNotificationTurnSignal.mockReturnValue({
      id: 'signal:ended', fallbackEventId: 'turn:100:200:signal-ended', ended: true,
    });
    readSessionNotificationPreview.mockResolvedValue({ teammateName: 'Cindy', suppress: true });
    const payload = {
      sessionId: 'bot-main', title: 'Cindy', kind: 'done',
      channels: { desktop: true, mobile: true, feishu: true },
    };

    await invokeHandler(payload);
    await invokeHandler(payload);

    expect(notificationCtor).toHaveBeenCalledTimes(1);
    expect(notificationCtor).toHaveBeenCalledWith(expect.objectContaining({ body: '有新回复' }));
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(1);
    expect(sendMobileSessionNotify).toHaveBeenCalledWith(expect.objectContaining({
      fallbackBody: '有新回复', eventId: 'turn:100:200:signal-ended',
    }));
    expect(feishuIm.sendText).toHaveBeenCalledTimes(1);
    expect(feishuIm.sendText).toHaveBeenCalledWith('owner', 'Cindy\n有新回复');
  });

  it('drops the bounded fallback after the data owner changes', async () => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm('owner')));
    vi.useFakeTimers();
    drainPersistQueue.mockReturnValueOnce(new Promise<void>(() => {}));
    await registeredHandlers.get('notification:show-session-event')!({}, {
      sessionId: 's1', title: 'Old account', kind: 'done', channels: { desktop: true, mobile: true },
    });
    ownerScopeCurrent = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(notificationCtor).not.toHaveBeenCalled();
    expect(sendMobileSessionNotify).not.toHaveBeenCalled();
  });

  it('device-link handoff does not resend accepted desktop or Feishu replies', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('owner');
    initNotificationService(baseDeps(feishuIm));
    getSessionNotificationTurnSignal.mockReturnValue({ id: 'turn:100:200', fallbackEventId: 'turn:100:200', ended: true });
    getMobileNotifyGeneration.mockReturnValueOnce(7).mockReturnValueOnce(8);
    const payload = {
      sessionId: 's1', title: 'Cindy', kind: 'done',
      channels: { desktop: true, mobile: true, feishu: true },
    };

    await invokeHandler(payload);
    await invokeHandler(payload);

    expect(notificationCtor).toHaveBeenCalledTimes(1);
    expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(1);
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(2);
    expect(sendMobileSessionNotify).toHaveBeenLastCalledWith(expect.objectContaining({ generation: 8 }));
  });

  it('a new data owner keeps its own desktop and Feishu dedupe scope', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('owner');
    initNotificationService(baseDeps(feishuIm));
    getSessionNotificationTurnSignal.mockReturnValue({ id: 'turn:100:200', fallbackEventId: 'turn:100:200', ended: true });
    const payload = { sessionId: 's1', title: 'Cindy', kind: 'done', channels: { desktop: true, feishu: true } };

    await invokeHandler(payload);
    ownerScopeKey = 'account-b:2';
    await invokeHandler(payload);

    expect(notificationCtor).toHaveBeenCalledTimes(2);
    expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(2);
  });

  it('late done cannot consume a newer running turn’s notification identity', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('owner');
    initNotificationService(baseDeps(feishuIm));
    const payload = {
      sessionId: 's1', title: 'Cindy', kind: 'done',
      channels: { desktop: true, mobile: true, feishu: true },
    };
    getSessionNotificationTurnSignal.mockReturnValue({
      id: 'signal:2', fallbackEventId: 'turn:300:300:signal-2', ended: false,
    });

    await invokeHandler(payload);
    expect(notificationCtor).not.toHaveBeenCalled();
    expect(sendMobileSessionNotify).not.toHaveBeenCalled();
    expect(feishuIm.sendMarkdownText).not.toHaveBeenCalled();

    getSessionNotificationTurnSignal.mockReturnValue({
      id: 'signal:2', fallbackEventId: 'turn:300:400:signal-2', ended: true,
    });
    await invokeHandler(payload, windowEvent(1));
    await invokeHandler(payload, windowEvent(2));
    expect(notificationCtor).toHaveBeenCalledTimes(1);
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(1);
    expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(1);
  });

  it.each(['error', 'needs-reply'])('%s desktop notice does not wait for the transcript', async (kind) => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm('owner')));
    vi.useFakeTimers();
    drainPersistQueue.mockReturnValueOnce(new Promise<void>(() => {}));
    await registeredHandlers.get('notification:show-session-event')!({}, {
      sessionId: 's1', title: 'Hello', kind, channels: { desktop: true, mobile: true },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(notificationCtor).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(1);
    drainPersistQueue.mockReset().mockResolvedValue();
  });

  it('keeps the teammate fallback when final preview lookup rejects', async () => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm('owner')));
    readSessionNotificationPreview.mockResolvedValueOnce({ teammateName: 'Cindy', eventId: 'turn:100:200' })
      .mockRejectedValueOnce(new Error('read unavailable'));
    await invokeHandler({ sessionId: 's1', title: 'Cindy', kind: 'done', channels: { desktop: true, mobile: true } });
    expect(notificationCtor).toHaveBeenCalledWith(expect.objectContaining({ title: 'Cindy', body: '有新回复' }));
    expect(sendMobileSessionNotify).toHaveBeenCalledWith(expect.objectContaining({ fallbackBody: '有新回复' }));
  });

  it('still delivers the base notice if even the initial lookup fails', async () => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm('owner')));
    readSessionNotificationPreview.mockRejectedValueOnce(new Error('read unavailable'));
    await invokeHandler({ sessionId: 's1', title: 'Task', kind: 'done' });
    expect(notificationCtor).toHaveBeenCalledTimes(1);
  });

  it('channels.mobile === true → 调用手机推送分发(标题兜底后的 safeTitle)', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('ou_owner');
    initNotificationService(baseDeps(feishuIm));

    await invokeHandler({
      sessionId: 's1',
      title: 'Hello',
      kind: 'needs-reply',
      channels: { desktop: false, feishu: false, mobile: true },
    });

    await flushAsync();
    expect(sendMobileSessionNotify).toHaveBeenCalledWith({
      sessionId: 's1',
      title: 'Hello',
      kind: 'needs-reply',
      generation: 7,
    });
    expect(notificationCtor).not.toHaveBeenCalled();
    expect(feishuIm.sendMarkdownText).not.toHaveBeenCalled();
    expect(markSessionNeedsAttention).toHaveBeenCalledWith('s1');
  });

  it('routes a teammate reply push to that teammate chat', async () => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm('ou_owner')));
    readSessionNotificationPreview.mockImplementation(async (_id, includeReply = true) => ({
      teammateName: 'Cindy', teammateBotId: 'bot-1', eventId: 'turn:100:200',
      teammateAvatar: { kind: 'preset', value: 'cindy' },
      ...(includeReply ? { reply: { clientId: 'final-2', text: 'Done' } } : {}),
    }));
    await invokeHandler({ sessionId: 's1', title: 'Cindy', kind: 'done', channels: { desktop: false, feishu: false, mobile: true } });
    await flushAsync();
    expect(sendMobileSessionNotify).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', teammateBotId: 'bot-1', teammateAvatar: { kind: 'preset', value: 'cindy' } }));
  });

  it.each(['done', 'needs-reply', 'error'] as const)('forwards the topic root of a topic %s to the phone', async (kind) => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm('ou_owner')));
    const threadRoot = { rootSessionId: 'main', rootClientId: 'root-1' };
    readSessionNotificationPreview.mockImplementation(async (_id, includeReply = true) => ({
      teammateName: 'Cindy', teammateBotId: 'bot-1', linkToTeammate: false, threadRoot, eventId: 'turn:100:200',
      ...(includeReply ? { reply: { clientId: 'final-2', text: 'Done' } } : {}),
    }));
    await invokeHandler({ sessionId: 'thread-1', title: 'Topic', kind, channels: { desktop: false, feishu: false, mobile: true } });
    await flushAsync();
    expect(sendMobileSessionNotify).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 'thread-1', linkToTeammate: false, threadRoot }));
  });

  it.each(['on time', 'late'] as const)('opens the topic, not one message in it, from a desktop notification (%s preview)', async (timing) => {
    const { initNotificationService } = await freshService();
    const { openMainWindowSession } = await import('../deepLink');
    vi.mocked(openMainWindowSession).mockClear();
    initNotificationService(baseDeps(makeFeishuIm('ou_owner')));
    getSessionNotificationTurnSignal.mockReturnValue({ id: 'signal:1', ended: true, persistedEventId: 'turn:100:200', fallbackEventId: 'turn:100:200:signal-1' });
    const barrier = Promise.withResolvers<void>();
    if (timing === 'on time') barrier.resolve();
    readSessionNotificationPreview.mockImplementation(async (_id, includeReply = true) => {
      if (includeReply) await barrier.promise;
      return { teammateName: 'Cindy', teammateBotId: 'bot-1', linkToTeammate: false, eventId: 'turn:100:200',
        threadRoot: { rootSessionId: 'main', rootClientId: 'root-1' },
        ...(includeReply ? { reply: { clientId: 'final-2', text: 'Done' } } : {}) };
    });
    vi.useFakeTimers();
    try {
      await registeredHandlers.get('notification:show-session-event')!({}, {
        sessionId: 'thread-1', title: 'Topic', kind: 'done', channels: { desktop: true, feishu: false, mobile: false },
      });
      await vi.advanceTimersByTimeAsync(1_000);
      barrier.resolve();
      await vi.advanceTimersByTimeAsync(0);
      notificationInstances.at(-1)!.emit('click');
      expect(openMainWindowSession).toHaveBeenCalledExactlyOnceWith('thread-1', {});
    } finally { vi.useRealTimers(); }
  });

  it('preserves noncanonical session routing when forwarding teammate identity and avatar', async () => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm('ou_owner')));
    readSessionNotificationPreview.mockImplementation(async (_id, includeReply = true) => ({
      teammateName: 'Cindy',
      teammateBotId: 'bot-1',
      teammateAvatar: { kind: 'preset', value: 'cindy' },
      linkToTeammate: false,
      eventId: 'turn:100:200',
      ...(includeReply ? { reply: { clientId: 'final-2', text: 'Done' } } : {}),
    }));
    await invokeHandler({ sessionId: 'thread-1', title: 'Topic', kind: 'done', channels: { desktop: false, feishu: false, mobile: true } });
    await flushAsync();
    expect(sendMobileSessionNotify).toHaveBeenLastCalledWith(expect.objectContaining({
      sessionId: 'thread-1',
      teammateBotId: 'bot-1',
      teammateAvatar: { kind: 'preset', value: 'cindy' },
      linkToTeammate: false,
    }));

    sendMobileSessionNotify.mockClear();
    await invokeHandler({ sessionId: 'thread-1', title: 'Topic', kind: 'needs-reply', channels: { desktop: false, feishu: false, mobile: true } });
    await flushAsync();
    expect(sendMobileSessionNotify).toHaveBeenLastCalledWith(expect.objectContaining({
      sessionId: 'thread-1',
      teammateBotId: 'bot-1',
      teammateAvatar: { kind: 'preset', value: 'cindy' },
      linkToTeammate: false,
    }));
  });

  it.each(['error', 'needs-reply'] as const)('routes teammate %s with its actual identity and state, never an older answer', async (kind) => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm('ou_owner')));
    readSessionNotificationPreview.mockResolvedValue({ teammateName: 'Cindy', teammateBotId: 'bot-1', teammateAvatar: { kind: 'jpeg', value: 'YQ==' } });
    await invokeHandler({ sessionId: 's1', title: 'Hello', kind, channels: { desktop: true, feishu: false, mobile: true } });
    await flushAsync();
    expect(sendMobileSessionNotify).toHaveBeenCalledWith({
      sessionId: 's1', title: 'Cindy', kind, generation: 7, teammateBotId: 'bot-1', teammateAvatar: { kind: 'jpeg', value: 'YQ==' },
    });
    expect(latestMessageText).not.toHaveBeenCalled();
    expect(notificationCtor).toHaveBeenCalledWith(expect.objectContaining({ title: 'Cindy', icon: expect.objectContaining({ bytes: Buffer.from('a') }) }));
    sendMobileSessionNotify.mockClear();
    readSessionNotificationPreview.mockRejectedValueOnce(new Error('read unavailable'));
    await invokeHandler({ sessionId: 's2', title: 'Hello', kind, channels: { desktop: false, feishu: false, mobile: true } });
    await flushAsync();
    expect(sendMobileSessionNotify).toHaveBeenCalledWith({ sessionId: 's2', title: 'Hello', kind, generation: 7 });
  });

  it('bounds a slow approval identity lookup without reusing the previous answer', async () => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm('ou_owner')));
    vi.useFakeTimers();
    readSessionNotificationPreview.mockReturnValueOnce(new Promise(() => {}));
    latestMessageText.mockResolvedValueOnce('上一轮已完成');
    await registeredHandlers.get('notification:show-session-event')!({}, {
      sessionId: 's1', title: 'Hello', kind: 'needs-reply', channels: { desktop: false, feishu: false, mobile: true },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(1);
    expect(sendMobileSessionNotify).toHaveBeenCalledWith({
      sessionId: 's1', title: 'Hello', kind: 'needs-reply', generation: 7,
    });
  });

  it('mobile 正文带最近 assistant 内容;error 终态不取(无可靠错误正文来源)', async () => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm('ou_owner')));

    latestMessageText.mockResolvedValueOnce('修好了,共改了 3 个文件。');
    await invokeHandler({
      sessionId: 's1',
      title: 'Hello',
      kind: 'done',
      channels: { desktop: false, feishu: false, mobile: true },
    });
    await flushAsync();
    expect(sendMobileSessionNotify).toHaveBeenCalledWith({
      sessionId: 's1',
      title: 'Hello',
      kind: 'done',
      generation: 7,
      detail: '修好了,共改了 3 个文件。',
      eventId: 'reply-id',
      reply: true,
    });

    sendMobileSessionNotify.mockClear();
    latestMessageText.mockClear();
    await invokeHandler({
      sessionId: 's1',
      title: 'Hello',
      kind: 'error',
      channels: { desktop: false, feishu: false, mobile: true },
    });
    await flushAsync();
    expect(latestMessageText).not.toHaveBeenCalled();
    expect(sendMobileSessionNotify).toHaveBeenCalledWith({
      sessionId: 's1',
      title: 'Hello',
      kind: 'error',
      generation: 7,
    });
  });

  it('等批准或等回答:手机通知带本机那一条请求并按请求去重;远程镜像任务不带', async () => {
    const { initNotificationService } = await freshService();
    const permission = { requestId: 'req-1', body: 'Allow?\npnpm test' };
    const question = { requestId: 'q-1', body: 'Which database?\n1. Postgres\n2. SQLite', options: ['Postgres', 'SQLite'] };
    const pendingPermissionAlert = vi.fn((): { permission?: typeof permission; question?: typeof question } => ({ permission }));
    initNotificationService({ ...baseDeps(makeFeishuIm('ou_owner')), pendingInteractionAlert: pendingPermissionAlert });
    const event = { sessionId: 's1', title: 'Hello', kind: 'needs-reply', channels: { desktop: false, feishu: false, mobile: true } };

    await invokeHandler(event);
    await flushAsync();
    expect(pendingPermissionAlert).toHaveBeenCalledWith('s1');
    expect(sendMobileSessionNotify).toHaveBeenLastCalledWith(expect.objectContaining({
      kind: 'needs-reply', permission, eventId: 'permission:req-1',
    }));

    await invokeHandler({ ...event, alertEventId: 'turn:1:permission:req-1' });
    await flushAsync();
    expect(sendMobileSessionNotify).toHaveBeenLastCalledWith(expect.objectContaining({
      permission, eventId: 'turn:1:permission:req-1',
    }));
    pendingPermissionAlert.mockClear();
    await invokeHandler({ ...event, alertEventId: 'turn:1:permission:req-1', remoteDeviceId: 'other-mac', markAttention: false });
    await flushAsync();
    expect(pendingPermissionAlert).not.toHaveBeenCalled();
    expect(sendMobileSessionNotify).toHaveBeenLastCalledWith(expect.objectContaining({ eventId: 'turn:1:permission:req-1' }));
    expect(sendMobileSessionNotify).toHaveBeenLastCalledWith(expect.not.objectContaining({ permission: expect.anything() }));

    pendingPermissionAlert.mockReturnValueOnce({ question });
    await invokeHandler({ ...event, alertEventId: 'turn:1:ask:q-1' });
    await flushAsync();
    expect(sendMobileSessionNotify).toHaveBeenLastCalledWith(expect.objectContaining({
      kind: 'needs-reply', question, eventId: 'turn:1:ask:q-1',
    }));
    expect(sendMobileSessionNotify).toHaveBeenLastCalledWith(expect.not.objectContaining({ permission: expect.anything() }));

    sendMobileSessionNotify.mockClear();
    pendingPermissionAlert.mockClear();
    await invokeHandler({ ...event, alertEventId: 'turn:1:ask:q-1', remoteDeviceId: 'other-mac', markAttention: false });
    await flushAsync();
    expect(pendingPermissionAlert).not.toHaveBeenCalled();
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(1);
    expect(sendMobileSessionNotify).toHaveBeenLastCalledWith(expect.objectContaining({ eventId: 'turn:1:ask:q-1' }));
    expect(sendMobileSessionNotify).toHaveBeenLastCalledWith(expect.not.objectContaining({ permission: expect.anything() }));
    expect(sendMobileSessionNotify).toHaveBeenLastCalledWith(expect.not.objectContaining({ question: expect.anything() }));
  });

  it('链路代次在 await 之前捕获:等待队列期间换号,透传的仍是发起时的代次', async () => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm('ou_owner')));
    getMobileNotifyGeneration.mockReturnValueOnce(1);

    await invokeHandler({
      sessionId: 's1',
      title: 'Hello',
      kind: 'done',
      channels: { desktop: false, feishu: false, mobile: true },
    });
    await flushAsync();
    expect(sendMobileSessionNotify).toHaveBeenCalledWith(
      expect.objectContaining({ generation: 1 }),
    );
  });

  it('{ desktop:true, feishu:false } → 仅桌面 toast', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('ou_owner');
    initNotificationService(baseDeps(feishuIm));

    await invokeHandler({
      sessionId: 's1',
      title: 'Hello',
      kind: 'done',
      channels: { desktop: true, feishu: false },
    });

    expect(notificationCtor).toHaveBeenCalledTimes(1);
    expect(notificationCtor).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Cindy · Hello',
        body: '已完成 ✓',
      }),
    );
    expect(feishuIm.sendMarkdownText).not.toHaveBeenCalled();
  });

  it('needs-reply kind → 桌面显示需要你回复并标识 Cindy', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('ou_owner');
    initNotificationService(baseDeps(feishuIm));

    await invokeHandler({
      sessionId: 's1',
      title: 'Needs input',
      kind: 'needs-reply',
      channels: { desktop: true, feishu: false },
    });

    expect(notificationCtor).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Cindy · Needs input',
        body: '需要你回复',
      }),
    );
  });

  it('{ desktop:false, feishu:true } → 仅飞书,不弹 toast', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('ou_owner');
    initNotificationService(baseDeps(feishuIm));

    await invokeHandler({
      sessionId: 's1',
      title: 'Hello',
      kind: 'needs-reply',
      channels: { desktop: false, feishu: true },
    });

    expect(notificationCtor).not.toHaveBeenCalled();
    expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(1);
    expect(feishuIm.sendMarkdownText).toHaveBeenCalledWith(
      'ou_owner',
      'Cindy · 任务「Hello」需要你回复',
    );
  });

  it('{ desktop:true, feishu:true } → 两条都走', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('ou_owner');
    initNotificationService(baseDeps(feishuIm));

    await invokeHandler({
      sessionId: 's1',
      title: 'Hello',
      kind: 'done',
      channels: { desktop: true, feishu: true },
    });

    expect(notificationCtor).toHaveBeenCalledTimes(1);
    expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(1);
    expect(feishuIm.sendMarkdownText).toHaveBeenCalledWith(
      'ou_owner',
      'Cindy · 任务「Hello」已完成 ✓',
    );
    expect(feishuIm.sendText).not.toHaveBeenCalled();
  });

  it('伙伴飞书通知使用本轮最终答复的纯文本摘要，重复终态不重发', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('ou_owner');
    initNotificationService(baseDeps(feishuIm));
    readSessionNotificationPreview.mockImplementation(async (_id, includeReply = true) => ({
      teammateName: 'Cindy', eventId: 'turn:100:200',
      ...(includeReply ? { reply: { clientId: 'final-1', text: '## **修好了**\n[结果](https://example.com)' } } : {}),
    }));
    const payload = { sessionId: 'bot-main', title: 'Cindy', kind: 'done', channels: { desktop: false, feishu: true } };

    await invokeHandler(payload);
    await invokeHandler(payload);

    expect(feishuIm.sendText).toHaveBeenCalledTimes(1);
    expect(feishuIm.sendText).toHaveBeenCalledWith('ou_owner', 'Cindy\n修好了 结果');
    expect(feishuIm.sendMarkdownText).not.toHaveBeenCalled();
  });

  it('伙伴纯图片回复使用本地化图片摘要而不是泛泛新回复', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('ou_owner');
    initNotificationService(baseDeps(feishuIm));
    readSessionNotificationPreview.mockImplementation(async (_id, includeReply = true) => ({
      teammateName: 'Mika', eventId: 'turn:300:400',
      ...(includeReply ? { reply: { clientId: 'final-2', text: '![](https://example.com/chart.png)' } } : {}),
    }));

    await invokeHandler({ sessionId: 'bot-main', title: 'Old title', kind: 'done', channels: { desktop: false, feishu: true } });

    expect(feishuIm.sendText).toHaveBeenCalledWith('ou_owner', 'Mika\n图片');
    expect(feishuIm.sendMarkdownText).not.toHaveBeenCalled();
  });

  it('飞书发送失败不消耗伙伴回复去重标记，恢复后重试一次', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('ou_owner');
    feishuIm.sendText.mockRejectedValueOnce(new Error('offline'));
    initNotificationService(baseDeps(feishuIm));
    readSessionNotificationPreview.mockImplementation(async (_id, includeReply = true) => ({
      teammateName: 'Cindy', eventId: 'turn:500:600',
      ...(includeReply ? { reply: { clientId: 'final-3', text: '继续处理' } } : {}),
    }));
    const payload = { sessionId: 'bot-main', title: 'Cindy', kind: 'done', channels: { desktop: false, feishu: true } };

    await invokeHandler(payload);
    await invokeHandler(payload);
    await invokeHandler(payload);

    expect(feishuIm.sendText).toHaveBeenCalledTimes(2);
    expect(feishuIm.sendText).toHaveBeenLastCalledWith('ou_owner', 'Cindy\n继续处理');
  });

  it('飞书发送尚未确认时，同一轮并发终态只发送一次', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('ou_owner');
    let accept!: () => void;
    feishuIm.sendText.mockImplementationOnce(() => new Promise((resolve) => {
      accept = () => resolve({ messageId: 'msg-pending' });
    }));
    initNotificationService(baseDeps(feishuIm));
    readSessionNotificationPreview.mockImplementation(async (_id, includeReply = true) => ({
      teammateName: 'Cindy', eventId: 'turn:700:800',
      ...(includeReply ? { reply: { clientId: 'final-4', text: '并发完成' } } : {}),
    }));
    const payload = { sessionId: 'bot-main', title: 'Cindy', kind: 'done', channels: { desktop: false, feishu: true } };

    await invokeHandler(payload);
    await invokeHandler(payload);
    expect(feishuIm.sendText).toHaveBeenCalledTimes(1);
    accept();
    await flushAsync();
    await invokeHandler(payload);
    expect(feishuIm.sendText).toHaveBeenCalledTimes(1);
  });

  it('error kind → 桌面与飞书都显示执行失败', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('ou_owner');
    initNotificationService(baseDeps(feishuIm));

    await invokeHandler({
      sessionId: 's1',
      title: 'Broken model',
      kind: 'error',
      channels: { desktop: true, feishu: true },
    });

    expect(notificationCtor).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Cindy · Broken model',
        body: '执行失败',
      }),
    );
    expect(feishuIm.sendMarkdownText).toHaveBeenCalledWith(
      'ou_owner',
      'Cindy · 任务「Broken model」执行失败',
    );
  });

  it('zh-TW → 桌面与飞书使用繁中，空标题兜底也跟随当前语言', async () => {
    const { initNotificationService, showDesktopSessionEvent } = await freshService();
    const { setMainLocale } = await import('../i18n.desktop');
    const feishuIm = makeFeishuIm('ou_owner');
    initNotificationService(baseDeps(feishuIm));
    setMainLocale('zh-TW');

    await invokeHandler({
      sessionId: 's1',
      title: '整理報告',
      kind: 'needs-reply',
      channels: { desktop: true, feishu: true },
    });

    expect(notificationCtor).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Cindy · 整理報告',
        body: '需要你回覆',
      }),
    );
    expect(feishuIm.sendMarkdownText).toHaveBeenCalledWith(
      'ou_owner',
      'Cindy · 任務「整理報告」需要你回覆',
    );

    notificationCtor.mockClear();
    showDesktopSessionEvent(() => null, { sessionId: '', title: '', kind: 'error' });
    expect(notificationCtor).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Cindy · 未命名任務',
        body: '執行失敗',
      }),
    );
  });

  it('feishu:true 但 ownerOpenId === null → 不调 sendMarkdownText,warn 一次', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm(null);
    initNotificationService(baseDeps(feishuIm));

    await invokeHandler({
      sessionId: 's1',
      title: 'Hello',
      kind: 'done',
      channels: { desktop: false, feishu: true },
    });

    expect(feishuIm.sendMarkdownText).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('no bot owner bound');
  });

  it('sendMarkdownText 抛错 → handler 不冒泡,桌面分支仍触发', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('ou_owner');
    feishuIm.sendMarkdownText.mockRejectedValueOnce(
      Object.assign(new Error('boom'), { response: { status: 400, data: { code: 1 } } }),
    );
    initNotificationService(baseDeps(feishuIm));

    await expect(
      invokeHandler({
        sessionId: 's1',
        title: 'Hello',
        kind: 'done',
        channels: { desktop: true, feishu: true },
      }),
    ).resolves.toBeUndefined();

    expect(notificationCtor).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('feishu send failed');
  });

  it('shows one desktop toast for a repeated needs-reply or error, and another for a new id', async () => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm(null)));
    const channels = { desktop: true, feishu: false, mobile: false };
    const ask = { sessionId: 's1', title: 'Ask', kind: 'needs-reply', alertEventId: 'ask-1', channels };
    await invokeHandler(ask);
    await invokeHandler(ask);
    expect(notificationCtor).toHaveBeenCalledTimes(1);
    await invokeHandler({ ...ask, alertEventId: 'ask-2' });
    expect(notificationCtor).toHaveBeenCalledTimes(2);
    const failed = { sessionId: 's1', title: 'Ask', kind: 'error', alertEventId: 'err-1', channels };
    await invokeHandler(failed);
    await invokeHandler(failed);
    expect(notificationCtor).toHaveBeenCalledTimes(3);
  });

  it('still delivers a needs-reply or error when its alert id is too long to keep', async () => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm(null)));
    const channels = { desktop: true, feishu: false, mobile: false };
    const tooLong = 'turn:100:' + 'k'.repeat(300);
    await invokeHandler({
      sessionId: 's1', title: 'Ask', kind: 'needs-reply', alertEventId: tooLong, channels,
    });
    await invokeHandler({
      sessionId: 's1', title: 'Ask', kind: 'error', alertEventId: '', channels,
    });
    expect(notificationCtor).toHaveBeenCalledTimes(2);
    await invokeHandler({
      sessionId: 's1', title: 'Ask', kind: 'error', alertEventId: 'turn:200:error', channels,
    });
    expect(notificationCtor).toHaveBeenCalledTimes(3);
  });

  it.each([
    {
      name: 'newer preview finishes first',
      first: { kind: 'needs-reply', alertEventId: 'turn:100:ask:1' },
      second: { kind: 'needs-reply', alertEventId: 'turn:200:ask:2' },
      finish: 'second-then-first' as const,
      repeat: 'turn:200:ask:2',
    },
    {
      name: 'older preview finishes first',
      first: { kind: 'needs-reply', alertEventId: 'turn:100:ask:1' },
      second: { kind: 'needs-reply', alertEventId: 'turn:200:ask:2' },
      finish: 'first-then-second' as const,
      repeat: 'turn:100:ask:1',
    },
    {
      name: 'two different alerts of one turn',
      first: { kind: 'needs-reply', alertEventId: 'turn:100:ask:1' },
      second: { kind: 'error', alertEventId: 'turn:100:error' },
      finish: 'second-then-first' as const,
      repeat: 'both' as const,
    },
  ])('toasts each concurrent alert once ($name)', async ({ first, second, finish, repeat }) => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm(null)));
    const channels = { desktop: true, feishu: false, mobile: false };
    const pending: Array<() => void> = [];
    readSessionNotificationPreview.mockImplementation(() => new Promise(resolve => {
      pending.push(() => resolve({}));
    }));
    const handler = registeredHandlers.get('notification:show-session-event')!;
    const started = [
      handler({}, { sessionId: 's1', title: 'Ask', ...first, channels }),
      handler({}, { sessionId: 's1', title: 'Ask', ...second, channels }),
    ];
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    const release = finish === 'second-then-first' ? [pending[1]!, pending[0]!] : [pending[0]!, pending[1]!];
    release[0]();
    await vi.waitFor(() => expect(notificationCtor).toHaveBeenCalledTimes(1));
    release[1]();
    await Promise.all(started);
    await vi.waitFor(() => expect(notificationCtor).toHaveBeenCalledTimes(2));
    readSessionNotificationPreview.mockImplementation(async () => ({}));
    for (const releaseLeft of pending.splice(0)) releaseLeft();
    await flushAsync();
    expect(notificationCtor).toHaveBeenCalledTimes(2);
    const deliver = async (alertEventId: string) => {
      const kind = alertEventId === second.alertEventId ? second.kind : first.kind;
      await invokeHandler({ sessionId: 's1', title: 'Ask', kind, alertEventId, channels });
    };
    const again = repeat === 'both' ? [first.alertEventId, second.alertEventId] : [repeat];
    for (const alertEventId of again) {
      await deliver(alertEventId);
      expect(notificationCtor).toHaveBeenCalledTimes(2);
    }
    for (const alertEventId of again) {
      await deliver(alertEventId);
      expect(notificationCtor).toHaveBeenCalledTimes(2);
    }
  });

  it('toasts once when two renderer clocks 2ms apart report the same alert', async () => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm(null)));
    const channels = { desktop: true, feishu: false, mobile: false };
    const pending: Array<() => void> = [];
    readSessionNotificationPreview.mockImplementation(() => new Promise(resolve => {
      pending.push(() => resolve({}));
    }));
    const handler = registeredHandlers.get('notification:show-session-event')!;
    let now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const started = [
        handler(windowEvent(1), {
          sessionId: 's1', title: 'Task', kind: 'error', alertEventId: 'turn:1000:error', channels,
        }),
      ];
      now += 2;
      started.push(handler(windowEvent(2), {
        sessionId: 's1', title: 'Task', kind: 'error', alertEventId: 'turn:1002:error', channels,
      }));
      await vi.waitFor(() => expect(pending).toHaveLength(2));
      pending[1]!();
      await vi.waitFor(() => expect(notificationCtor).toHaveBeenCalledTimes(1));
      pending[0]!();
      await Promise.all(started);
      await flushAsync();
      expect(notificationCtor).toHaveBeenCalledTimes(1);

      readSessionNotificationPreview.mockImplementation(async () => ({}));
      for (const releaseLeft of pending.splice(0)) releaseLeft();
      await flushAsync();
      expect(notificationCtor).toHaveBeenCalledTimes(1);

      await invokeHandler({
        sessionId: 's1', title: 'Task', kind: 'error', alertEventId: 'turn:1002:error', channels,
      });
      await invokeHandler({
        sessionId: 's1', title: 'Task', kind: 'error', alertEventId: 'turn:1000:error', channels,
      });
      expect(notificationCtor).toHaveBeenCalledTimes(1);

      now += 2;
      await invokeHandler({
        sessionId: 's1', title: 'Task', kind: 'needs-reply', alertEventId: 'turn:1004:ask:2', channels,
      });
      expect(notificationCtor).toHaveBeenCalledTimes(2);
      now += 2;
      await invokeHandler({
        sessionId: 's1', title: 'Task', kind: 'error', alertEventId: 'turn:1006:error:quota', channels,
      });
      expect(notificationCtor).toHaveBeenCalledTimes(3);
      now += 2;
      await invokeHandler({
        sessionId: 's2', title: 'Other', kind: 'error', alertEventId: 'turn:1008:error', channels,
      });
      expect(notificationCtor).toHaveBeenCalledTimes(4);

      now += 1000;
      await invokeHandler({
        sessionId: 's1', title: 'Task', kind: 'error', alertEventId: 'turn:9000:error', channels,
      });
      expect(notificationCtor).toHaveBeenCalledTimes(5);
      await invokeHandler({
        sessionId: 's1', title: 'Task', kind: 'error', alertEventId: 'turn:1002:error', channels,
      });
      expect(notificationCtor).toHaveBeenCalledTimes(5);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('toasts twice when the same window reports two failures 200ms apart', async () => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm(null)));
    const channels = { desktop: true, feishu: false, mobile: false };
    let now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      await invokeHandler({
        sessionId: 's1', title: 'Task', kind: 'error', alertEventId: 'turn:1000:error', channels,
      }, windowEvent(1));
      now += 200;
      await invokeHandler({
        sessionId: 's1', title: 'Task', kind: 'error', alertEventId: 'turn:1200:error', channels,
      }, windowEvent(1));
      expect(notificationCtor).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('toasts once when two windows 200ms apart report the same failure', async () => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm(null)));
    const channels = { desktop: true, feishu: false, mobile: false };
    let now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      await invokeHandler({
        sessionId: 's1', title: 'Task', kind: 'error', alertEventId: 'turn:1000:error', channels,
      }, windowEvent(1));
      now += 200;
      await invokeHandler({
        sessionId: 's1', title: 'Task', kind: 'error', alertEventId: 'turn:1002:error', channels,
      }, windowEvent(2));
      expect(notificationCtor).toHaveBeenCalledTimes(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('does not toast again when a collapsed window replays its payload after 2s', async () => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm(null)));
    const channels = { desktop: true, feishu: false, mobile: false };
    const collapsed = {
      sessionId: 's1', title: 'Task', kind: 'error', alertEventId: 'turn:1002:error', channels,
    };
    let now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      await invokeHandler({
        sessionId: 's1', title: 'Task', kind: 'error', alertEventId: 'turn:1000:error', channels,
      }, windowEvent(1));
      now += 200;
      await invokeHandler(collapsed, windowEvent(2));
      expect(notificationCtor).toHaveBeenCalledTimes(1);
      now += 2000;
      await invokeHandler(collapsed, windowEvent(2));
      expect(notificationCtor).toHaveBeenCalledTimes(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('toasts a later failure after the other window only recorded an alias', async () => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm(null)));
    const channels = { desktop: true, feishu: false, mobile: false };
    let now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      await invokeHandler({
        sessionId: 's1', title: 'Task', kind: 'error', alertEventId: 'turn:1000:error', channels,
      }, windowEvent(1));
      now += 200;
      await invokeHandler({
        sessionId: 's1', title: 'Task', kind: 'error', alertEventId: 'turn:1002:error', channels,
      }, windowEvent(2));
      expect(notificationCtor).toHaveBeenCalledTimes(1);
      now += 200;
      await invokeHandler({
        sessionId: 's1', title: 'Task', kind: 'error', alertEventId: 'turn:1200:error', channels,
      }, windowEvent(1));
      expect(notificationCtor).toHaveBeenCalledTimes(2);
      now += 2;
      await invokeHandler({
        sessionId: 's1', title: 'Task', kind: 'error', alertEventId: 'turn:1200:error', channels,
      }, windowEvent(2));
      expect(notificationCtor).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('toasts the next failure on both windows after both joined the first event', async () => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm(null)));
    const channels = { desktop: true, feishu: false, mobile: false };
    let now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const deliver = (alertEventId: string, senderId: number) => invokeHandler({
      sessionId: 's1', title: 'Task', kind: 'error', alertEventId, channels,
    }, windowEvent(senderId));
    try {
      await deliver('turn:1000:error', 1);
      expect(notificationCtor).toHaveBeenCalledTimes(1);
      now += 2;
      await deliver('turn:1002:error', 2);
      expect(notificationCtor).toHaveBeenCalledTimes(1);
      now += 198;
      await deliver('turn:1200:error', 2);
      expect(notificationCtor).toHaveBeenCalledTimes(2);
      now += 2;
      await deliver('turn:1200:error', 1);
      expect(notificationCtor).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  describe('cross-window failure dedupe on one module', () => {
    let initNotificationService: Awaited<ReturnType<typeof freshService>>['initNotificationService'];

    beforeAll(async () => {
      ({ initNotificationService } = await freshService());
    });

    beforeEach(() => {
      initNotificationService(baseDeps(makeFeishuIm(null)));
      notificationCtor.mockClear();
      readSessionNotificationPreview.mockReset().mockImplementation(async (sessionId, includeReply = true) => {
        if (!includeReply) return {};
        const text = await latestMessageText(sessionId, 'assistant');
        return text ? { reply: { clientId: 'reply-id', text }, eventId: 'reply-id' } : {};
      });
    });

    it('toasts the next failure when both windows share the first alert id', async () => {
      const channels = { desktop: true, feishu: false, mobile: false };
      const sessionId = 'shared-id-session';
      let now = 1_700_000_000_000;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
      const counts: number[] = [];
      const deliver = async (alertEventId: string, senderId: number) => {
        await invokeHandler({
          sessionId, title: 'Task', kind: 'error', alertEventId, channels,
        }, windowEvent(senderId));
        counts.push(notificationCtor.mock.calls.length);
      };
      try {
        await deliver('turn:1000:error', 1);
        now += 2;
        await deliver('turn:1000:error', 2);
        now += 198;
        await deliver('turn:1200:error', 2);
        now += 2;
        await deliver('turn:1200:error', 1);
        expect(counts).toEqual([1, 1, 2, 2]);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('toasts each turn once when a later failure preview finishes before the earlier one', async () => {
      const channels = { desktop: true, feishu: false, mobile: false };
      const sessionId = 'preview-order-session';
      const pending: Array<() => void> = [];
      readSessionNotificationPreview.mockImplementation(() => new Promise(resolve => {
        pending.push(() => resolve({}));
      }));
      const handler = registeredHandlers.get('notification:show-session-event')!;
      let now = 1_800_000_000_000;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
      const deliver = (alertEventId: string, senderId: number) => handler(windowEvent(senderId), {
        sessionId, title: 'Task', kind: 'error', alertEventId, channels,
      });
      try {
        const started = [deliver('turn:1000:error', 1)];
        now += 2;
        started.push(deliver('turn:1000:error', 2));
        now += 198;
        started.push(deliver('turn:1200:error', 2));
        now += 2;
        started.push(deliver('turn:1200:error', 1));
        await vi.waitFor(() => expect(pending).toHaveLength(4));
        const finish = [pending[2]!, pending[0]!, pending[1]!, pending[3]!];
        finish[0]!();
        await vi.waitFor(() => expect(notificationCtor).toHaveBeenCalledTimes(1));
        finish[1]!();
        await vi.waitFor(() => expect(notificationCtor).toHaveBeenCalledTimes(2));
        finish[2]!();
        finish[3]!();
        await Promise.all(started);
        await flushAsync();
        expect(notificationCtor).toHaveBeenCalledTimes(2);
        readSessionNotificationPreview.mockImplementation(async () => ({}));
        for (const releaseLeft of pending.splice(0)) releaseLeft();
        await flushAsync();
        await invokeHandler({
          sessionId, title: 'Task', kind: 'error', alertEventId: 'turn:1000:error', channels,
        }, windowEvent(1));
        await invokeHandler({
          sessionId, title: 'Task', kind: 'error', alertEventId: 'turn:1200:error', channels,
        }, windowEvent(2));
        expect(notificationCtor).toHaveBeenCalledTimes(2);
      } finally {
        nowSpy.mockRestore();
      }
    });
  });

  it('toasts twice when the same window reports two different requests', async () => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm(null)));
    const channels = { desktop: true, feishu: false, mobile: false };
    let now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      await invokeHandler({
        sessionId: 's1', title: 'Task', kind: 'needs-reply', alertEventId: 'turn:1000:ask:1', channels,
      }, windowEvent(1));
      now += 200;
      await invokeHandler({
        sessionId: 's1', title: 'Task', kind: 'needs-reply', alertEventId: 'turn:1200:ask:2', channels,
      }, windowEvent(1));
      expect(notificationCtor).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('still notifies an alert after a completion fell back to a send time', async () => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm(null)));
    getSessionNotificationTurnSignal.mockReturnValue(undefined);
    readSessionNotificationPreview.mockRejectedValue(new Error('read unavailable'));
    const channels = { desktop: true, feishu: false, mobile: false };
    await invokeHandler({ sessionId: 's1', title: 'Task', kind: 'done', channels });
    expect(notificationCtor).toHaveBeenCalledTimes(1);
    await invokeHandler({ sessionId: 's1', title: 'Task', kind: 'needs-reply', channels });
    await invokeHandler({ sessionId: 's1', title: 'Task', kind: 'error', channels });
    expect(notificationCtor).toHaveBeenCalledTimes(3);
  });
});


describe('macOS latest session reply notification', () => {
  let service: typeof import('../notificationService');
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const bodies = () => notificationInstances.filter(n => n.visible).map(n => n.options.body);
  const deliver = (body: string, extra: Partial<Parameters<typeof service.showDesktopSessionEvent>[1]> = {}) =>
    service.showDesktopSessionEvent(() => null, {
      sessionId: 'reply-session', title: 'Task', kind: 'done', body, ...extra,
    });

  beforeAll(async () => {
    service = await import('../notificationService');
  });

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { ...platformDescriptor, value: 'darwin' });
    keepNotificationsOpen = true;
    notificationInstances.length = 0;
    notificationSupported = true;
    ownerScopeKey = 'reply-account:1';
    ownerScopeCurrent = true;
    isSessionNotificationsMutedSync.mockReturnValue(false);
    getSessionNotificationTurnSignal.mockReturnValue(undefined);
    readSessionNotificationPreview.mockReset().mockResolvedValue({});
    service.initNotificationService(baseDeps(makeFeishuIm(null)));
  });

  afterEach(() => {
    for (const notification of notificationInstances) notification.emit('close');
    keepNotificationsOpen = false;
    Object.defineProperty(process, 'platform', platformDescriptor);
  });

  it('replaces the previous reply and ignores its delayed close and failed events', () => {
    deliver('First reply');
    const first = notificationInstances.at(-1)!;
    deliver('Second reply');
    const second = notificationInstances.at(-1)!;
    expect(bodies()).toEqual(['Second reply']);

    first.emit('close');
    first.emit('failed', {}, 'late failure');
    first.show();
    expect(bodies()).toEqual(['Second reply']);
    deliver('Third reply');
    expect(second.close).toHaveBeenCalledOnce();
    expect(bodies()).toEqual(['Third reply']);
  });

  it.each(['session', 'device', 'owner'] as const)('isolates replacement by %s', (scope) => {
    deliver('Original reply');
    if (scope === 'owner') ownerScopeKey = 'another-account:1';
    const extra = scope === 'session' ? { sessionId: 'another-session' }
      : scope === 'device' ? { deviceId: 'another-device', markAttention: false } : {};
    deliver('Other reply', extra);
    expect(bodies()).toEqual(['Original reply', 'Other reply']);

    ownerScopeKey = 'reply-account:1';
    deliver('Latest original reply');
    expect(bodies()).toEqual(['Other reply', 'Latest original reply']);
  });

  it.each([
    ['darwin', 'error', 'reply-session'],
    ['darwin', 'needs-reply', 'reply-session'],
    ['darwin', 'done', ''],
    ['win32', 'done', 'reply-session'],
    ['linux', 'done', 'reply-session'],
  ] as const)('preserves existing behavior for %s / %s / session=%s', (platform, kind, sessionId) => {
    Object.defineProperty(process, 'platform', { ...platformDescriptor, value: platform });
    deliver('First notice', { kind, sessionId });
    deliver('Second notice', { kind, sessionId });
    expect(bodies()).toEqual(['First notice', 'Second notice']);
  });

  it('keeps native avatar notifications on Windows', () => {
    Object.defineProperty(process, 'platform', { ...platformDescriptor, value: 'win32' });
    deliver('Reply', { teammate: true, avatarJpeg: 'YQ==' });
    expect(notificationInstances[0]!.toastXml).toBe('');
    expect(notificationCtor).toHaveBeenLastCalledWith(expect.objectContaining({
      icon: expect.objectContaining({ bytes: Buffer.from('a') }),
    }));
  });

  it('keeps the previous reply when the replacement is muted or unsupported', () => {
    deliver('Previous reply');
    isSessionNotificationsMutedSync.mockReturnValue(true);
    expect(deliver('Muted reply')).toBe(false);
    isSessionNotificationsMutedSync.mockReturnValue(false);
    notificationSupported = false;
    expect(deliver('Unsupported reply')).toBe(false);
    expect(bodies()).toEqual(['Previous reply']);
  });

  it.each(['throw', 'failed'] as const)('keeps the previous reply when replacement delivery reports %s', (failure) => {
    deliver('Previous reply');
    const previous = notificationInstances.at(-1)!;
    const show = vi.spyOn(FakeNotification.prototype, 'show').mockImplementationOnce(function (this: FakeNotification) {
      if (failure === 'throw') throw new Error('native delivery failed');
      this.emit('failed', {}, 'native delivery failed');
    });
    try {
      if (failure === 'throw') expect(() => deliver('Failed reply')).toThrow('native delivery failed');
      else deliver('Failed reply');
    } finally {
      show.mockRestore();
    }
    expect(previous.close).not.toHaveBeenCalled();
    expect(bodies()).toEqual(['Previous reply']);
    deliver('Next successful reply');
    expect(previous.close).toHaveBeenCalledOnce();
    expect(bodies()).toEqual(['Next successful reply']);
  });

  it('waits for native show confirmation before replacing a visible reply', () => {
    deliver('Previous reply');
    const previous = notificationInstances.at(-1)!;
    const show = vi.spyOn(FakeNotification.prototype, 'show').mockImplementationOnce(() => {});
    deliver('Pending reply');
    const pending = notificationInstances.at(-1)!;
    show.mockRestore();
    expect(previous.close).not.toHaveBeenCalled();
    expect(bodies()).toEqual(['Previous reply']);
    pending.show();
    expect(previous.close).toHaveBeenCalledOnce();
    expect(bodies()).toEqual(['Pending reply']);
  });

  it('does not resurrect an older pending reply after a newer shown reply closes', () => {
    deliver('Original reply');
    const show = vi.spyOn(FakeNotification.prototype, 'show').mockImplementation(() => {});
    deliver('Older pending reply');
    const older = notificationInstances.at(-1)!;
    deliver('Newer pending reply');
    const newer = notificationInstances.at(-1)!;
    show.mockRestore();
    newer.show();
    expect(bodies()).toEqual(['Newer pending reply']);
    newer.visible = false;
    newer.emit('close');
    older.show();
    expect(bodies()).toEqual([]);
    deliver('Latest reply');
    older.emit('close');
    expect(bodies()).toEqual(['Latest reply']);
  });

  it('dismisses only the current task interaction notices and permits the next request', () => {
    deliver('Reply');
    deliver('Error', { kind: 'error' });
    deliver('Question', { kind: 'needs-reply' });
    const question = notificationInstances.at(-1)!;
    deliver('Permission', { kind: 'needs-reply' });
    deliver('Other task', { kind: 'needs-reply', sessionId: 'other-task' });
    deliver('Other device', { kind: 'needs-reply', deviceId: 'other-device', markAttention: false });
    ownerScopeKey = 'other-owner:1';
    deliver('Other owner', { kind: 'needs-reply' });
    ownerScopeKey = 'reply-account:1';

    service.dismissSessionInteractionNotifications('reply-session');
    expect(bodies()).toEqual(['Reply', 'Error', 'Other task', 'Other device', 'Other owner']);
    question.show();
    expect(question.visible).toBe(false);
    service.dismissSessionInteractionNotifications('reply-session');
    expect(notificationInstances[3]!.close).toHaveBeenCalledOnce();
    deliver('Next question', { kind: 'needs-reply' });
    expect(bodies()).toContain('Next question');
  });

  it('cancels an interaction notice handled while its preview is pending', async () => {
    let finishPreview!: () => void;
    readSessionNotificationPreview.mockImplementationOnce(() => new Promise(resolve => { finishPreview = () => resolve({}); }));
    const payload = { sessionId: 'pending-question', title: 'Task', kind: 'needs-reply', channels: { desktop: true } };
    await invokeHandler(payload);
    service.dismissSessionInteractionNotifications('pending-question');
    finishPreview();
    await flushAsync();
    expect(notificationInstances).toHaveLength(0);

    await invokeHandler(payload);
    expect(notificationInstances).toHaveLength(1);
    expect(notificationInstances[0]!.visible).toBe(true);
  });

  it.each(['close', 'failed'])('does not close an interaction notification again after %s', (event) => {
    deliver('Question', { kind: 'needs-reply' });
    const question = notificationInstances.at(-1)!;
    question.visible = false;
    question.emit(event, {}, 'test failure');
    service.dismissSessionInteractionNotifications('reply-session');
    expect(question.close).not.toHaveBeenCalled();
  });

  it.each(['click', 'close', 'failed'])('releases a reply after %s without closing it again', (event) => {
    deliver('Finished reply');
    const previous = notificationInstances.at(-1)!;
    previous.visible = false;
    previous.emit(event, {}, 'test failure');
    deliver('Next reply');
    expect(previous.close).not.toHaveBeenCalled();
    expect(bodies()).toEqual(['Next reply']);
  });

  it.each([
    'persisted', 'slow preview', 'early click', 'missing reply', 'stale preview', 'failed preview',
    'new turn', 'new owner', 'remote', 'no signal',
  ] as const)('targets only the original reply after the desktop timeout (%s)', async scenario => {
    const { openMainWindowSession } = await import('../deepLink');
    vi.mocked(openMainWindowSession).mockClear();
    vi.useFakeTimers();
    const sessionId = `late-${scenario}`;
    const signal = { id: 'signal:1', ended: true, persistedEventId: 'turn:100:200', fallbackEventId: 'turn:100:200:signal-1' };
    if (scenario !== 'no signal') getSessionNotificationTurnSignal.mockReturnValue(signal);
    const barrier = Promise.withResolvers<void>();
    if (scenario !== 'slow preview' && scenario !== 'new turn') drainPersistQueue.mockReturnValueOnce(barrier.promise);
    readSessionNotificationPreview.mockImplementation(async (id, includeReply = true) => {
      if (!includeReply || id !== sessionId) return {};
      await barrier.promise;
      if (scenario === 'failed preview') throw new Error('Preview unavailable');
      return {
        eventId: scenario === 'stale preview' ? 'turn:10:20' : signal.persistedEventId,
        reply: scenario === 'missing reply' ? undefined : { clientId: 'original', text: 'Answer' },
      };
    });
    await registeredHandlers.get('notification:show-session-event')!({}, {
      sessionId, title: 'Task', kind: 'done',
      ...(scenario === 'remote' ? { remoteDeviceId: 'studio', markAttention: false } : {}),
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(notificationInstances).toHaveLength(1);
    const notification = notificationInstances[0]!;
    if (scenario === 'early click') {
      notification.emit('click');
      expect(openMainWindowSession).toHaveBeenCalledExactlyOnceWith(sessionId, {});
    }
    if (scenario === 'new turn') getSessionNotificationTurnSignal.mockReturnValue({ ...signal, id: 'signal:2' });
    if (scenario === 'new owner') ownerScopeCurrent = false;
    barrier.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(notificationInstances).toHaveLength(1);
    if (scenario !== 'early click') notification.emit('click');
    if (scenario === 'new owner') {
      expect(openMainWindowSession).not.toHaveBeenCalled();
    } else {
      const target = scenario === 'persisted' || scenario === 'slow preview' ? { messageClientId: 'original' }
        : scenario === 'remote' ? { deviceId: 'studio' } : {};
      expect(openMainWindowSession).toHaveBeenCalledExactlyOnceWith(sessionId, target);
    }
  });

  it.each(['same turn', 'changed during message read'] as const)('checks the Host turn around a late reply (%s)', async scenario => {
    const { openMainWindowSession } = await import('../deepLink');
    vi.mocked(openMainWindowSession).mockClear();
    const host = await vi.importActual<typeof import('../localDb/sessionNotificationPreview')>('../localDb/sessionNotificationPreview');
    vi.useFakeTimers();
    const sessionId = `host-late-${scenario}`;
    const barrier = Promise.withResolvers<void>();
    let start = 100;
    const listMessages = vi.fn(async () => {
      await barrier.promise;
      return [{
        clientId: 'host-reply', role: 'assistant', content: 'Answer', createdAt: start + 50, agentMeta: { turnCompleted: true },
      }];
    });
    host.configureSessionNotificationPreviewHostReader({
      readSession: async id => ({ id, activeTurnStartedAt: start, lastTurnEndedAt: start + 100 }),
      listBots: async () => [],
      listMessages,
    });
    try {
      readSessionNotificationPreview.mockImplementation(host.readSessionNotificationPreview);
      await registeredHandlers.get('notification:show-session-event')!({}, { sessionId, title: 'Task', kind: 'done' });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(notificationInstances).toHaveLength(1);
      expect(listMessages).toHaveBeenCalledExactlyOnceWith(sessionId, 100);
      if (scenario === 'changed during message read') start = 300;
      barrier.resolve();
      await vi.advanceTimersByTimeAsync(0);
      notificationInstances[0]!.emit('click');
      expect(openMainWindowSession).toHaveBeenCalledExactlyOnceWith(sessionId,
        scenario === 'same turn' ? { messageClientId: 'host-reply' } : {});
      expect(notificationInstances).toHaveLength(1);
      expect(listMessages).toHaveBeenCalledTimes(1);
    } finally {
      host.configureSessionNotificationPreviewHostReader(null);
    }
  });

  it('routes the latest IPC reply to its source device and does not replace another device', async () => {
    const { openMainWindowSession } = await import('../deepLink');
    const channels = { desktop: true, feishu: false, mobile: false };
    const payload = { sessionId: 'remote-reply', title: 'Remote task', kind: 'done', markAttention: false, channels };
    readSessionNotificationPreview.mockResolvedValue({ eventId: 'reply-a1', reply: { clientId: 'message-a1', text: 'A1' } });
    await invokeHandler({ ...payload, remoteDeviceId: 'device-a' });
    readSessionNotificationPreview.mockResolvedValue({ eventId: 'reply-b1', reply: { clientId: 'message-b1', text: 'B1' } });
    await invokeHandler({ ...payload, remoteDeviceId: 'device-b' });
    expect(notificationInstances[0]!.close).not.toHaveBeenCalled();

    readSessionNotificationPreview.mockResolvedValue({ eventId: 'reply-a2', reply: { clientId: 'message-a2', text: 'A2' } });
    await invokeHandler({ ...payload, remoteDeviceId: 'device-a' });
    expect(notificationInstances[0]!.close).toHaveBeenCalledOnce();
    expect(notificationInstances[1]!.close).not.toHaveBeenCalled();
    notificationInstances[2]!.emit('click');
    expect(openMainWindowSession).toHaveBeenLastCalledWith('remote-reply', {
      deviceId: 'device-a', messageClientId: 'message-a2',
    });
  });
});

describe('teammate reply previews', () => {
  it('drops a completion whose preview wait spans a later completed turn', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('owner');
    initNotificationService(baseDeps(feishuIm));
    const payload = {
      sessionId: 'bot-main', title: 'Cindy', kind: 'done',
      channels: { desktop: true, mobile: true, feishu: true },
    };
    const turnA = { id: 'signal:A', fallbackEventId: 'turn:100:200:signal-A', ended: true };
    const turnB = { id: 'signal:B', fallbackEventId: 'turn:300:400:signal-B', ended: true };
    let currentSignal = turnA;
    getSessionNotificationTurnSignal.mockImplementation(() => currentSignal);
    let releaseFirstDrain!: () => void;
    drainPersistQueue.mockImplementationOnce(() => new Promise<void>(resolve => {
      releaseFirstDrain = resolve;
    }));
    readSessionNotificationPreview.mockImplementation(async (_id, includeReply = true) => ({
      teammateName: 'Cindy', eventId: 'turn:300:400',
      ...(includeReply ? { reply: { clientId: 'final-B', text: 'Turn B answer' } } : {}),
    }));

    await invokeHandler(payload);
    currentSignal = turnB;
    await invokeHandler(payload);
    releaseFirstDrain();
    await flushAsync();

    expect(notificationCtor).toHaveBeenCalledTimes(1);
    expect(notificationCtor).toHaveBeenCalledWith(expect.objectContaining({ body: 'Turn B answer' }));
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(1);
    expect(sendMobileSessionNotify).toHaveBeenCalledWith(expect.objectContaining({ detail: 'Turn B answer' }));
    expect(feishuIm.sendText).toHaveBeenCalledTimes(1);
    expect(feishuIm.sendText).toHaveBeenCalledWith('owner', 'Cindy\nTurn B answer');
  });

  it('delivers a later turn when its preview fails after the previous turn was identified', async () => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm('owner')));
    const payload = { sessionId: 'bot-main', title: 'Cindy', kind: 'done', channels: { desktop: true, mobile: true } };
    getSessionNotificationTurnSignal.mockReturnValue({ id: 'signal:1', fallbackEventId: 'turn:100:200:signal-1', ended: true });
    readSessionNotificationPreview.mockResolvedValue({ teammateName: 'Cindy', eventId: 'turn:100:200' });
    await invokeHandler(payload);

    getSessionNotificationTurnSignal.mockReturnValue({ id: 'signal:2', fallbackEventId: 'turn:300:400:signal-2', ended: true });
    readSessionNotificationPreview.mockRejectedValue(new Error('db busy'));
    await invokeHandler(payload);
    expect(notificationCtor).toHaveBeenCalledTimes(2);
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(2);
    expect(sendMobileSessionNotify).toHaveBeenLastCalledWith(expect.objectContaining({ eventId: 'turn:300:400:signal-2' }));

    readSessionNotificationPreview.mockResolvedValue({ teammateName: 'Cindy', eventId: 'turn:300:400' });
    await invokeHandler(payload);
    expect(notificationCtor).toHaveBeenCalledTimes(2);
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(2);
  });

  it('keeps a fallback Feishu send in flight under the same turn signal after preview recovery', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('owner');
    let accept!: () => void;
    feishuIm.sendText.mockImplementationOnce(() => new Promise((resolve) => {
      accept = () => resolve({ messageId: 'sent' });
    }));
    initNotificationService(baseDeps(feishuIm));
    getSessionNotificationTurnSignal.mockReturnValue({ id: 'signal:3', fallbackEventId: 'turn:500:600:signal-3', ended: true });
    readSessionNotificationPreview.mockImplementationOnce(async () => ({ teammateName: 'Cindy' }))
      .mockRejectedValueOnce(new Error('db busy'));
    const payload = { sessionId: 'bot-main', title: 'Cindy', kind: 'done', channels: { desktop: false, feishu: true } };
    await invokeHandler(payload);
    expect(feishuIm.sendText).toHaveBeenCalledTimes(1);

    readSessionNotificationPreview.mockResolvedValue({
      teammateName: 'Cindy', eventId: 'turn:500:600', reply: { clientId: 'final', text: 'Current answer' },
    });
    await invokeHandler(payload);
    expect(feishuIm.sendText).toHaveBeenCalledTimes(1);
    accept();
    await flushAsync();
    await invokeHandler(payload);
    expect(feishuIm.sendText).toHaveBeenCalledTimes(1);
  });

  it('reconciles an unidentified Feishu send still in flight when a durable turn ID appears', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('owner');
    let accept!: () => void;
    feishuIm.sendMarkdownText.mockImplementationOnce(() => new Promise((resolve) => {
      accept = () => resolve({ messageId: 'sent' });
    }));
    initNotificationService(baseDeps(feishuIm));
    readSessionNotificationPreview.mockRejectedValueOnce(new Error('db busy'));
    const payload = { sessionId: 'legacy', title: 'Task', kind: 'done', channels: { desktop: false, feishu: true } };
    await invokeHandler(payload);
    expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(1);

    readSessionNotificationPreview.mockResolvedValue({ eventId: 'turn:100:200' });
    await invokeHandler(payload);
    expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(1);
    accept();
    await flushAsync();
    await invokeHandler(payload);
    expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(1);
  });

  it('waits for the current turn marker before using a persisted reply identity', async () => {
    const { initNotificationService } = await freshService();
    const oldPreview = {
      teammateName: 'Cindy', eventId: 'turn:100:200',
      reply: { clientId: 'old-final', text: 'Previous answer' },
    };
    const newPreview = {
      teammateName: 'Cindy', eventId: 'turn:300:400',
      reply: { clientId: 'new-final', text: 'Current answer' },
    };
    readSessionNotificationPreview.mockResolvedValue(oldPreview);
    initNotificationService(baseDeps(makeFeishuIm('owner')));
    const payload = { sessionId: 'bot-main', title: 'Cindy', kind: 'done', channels: { desktop: true, mobile: true } };
    await invokeHandler(payload);
    expect(notificationCtor).toHaveBeenCalledTimes(1);

    let releaseMarker!: () => void;
    let markerPersisted = false;
    const markerBarrier = new Promise<void>((resolve) => {
      releaseMarker = () => { markerPersisted = true; resolve(); };
    });
    drainSessionActiveTurnWrites.mockReturnValueOnce(markerBarrier);
    readSessionNotificationPreview.mockImplementation(async () => markerPersisted ? newPreview : oldPreview);
    await invokeHandler(payload);
    expect(notificationCtor).toHaveBeenCalledTimes(1);
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(1);

    releaseMarker();
    await vi.waitFor(() => expect(notificationCtor).toHaveBeenCalledTimes(2));
    expect(notificationCtor).toHaveBeenLastCalledWith(expect.objectContaining({ body: 'Current answer' }));
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(2);
    expect(sendMobileSessionNotify).toHaveBeenLastCalledWith(expect.objectContaining({ eventId: 'turn:300:400' }));
  });

  it('reconciles an accepted fallback after preview recovery without hiding the next turn', async () => {
    const { initNotificationService } = await freshService();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      readSessionNotificationPreview.mockRejectedValueOnce(new Error('db busy'));
      initNotificationService(baseDeps(makeFeishuIm('owner')));
      const payload = { sessionId: 'bot-main', title: 'Cindy', kind: 'done', channels: { desktop: true, mobile: true } };

      await invokeHandler(payload);
      expect(notificationCtor).toHaveBeenCalledTimes(1);
      expect(sendMobileSessionNotify).toHaveBeenCalledTimes(1);
      await invokeHandler(payload);
      expect(notificationCtor).toHaveBeenCalledTimes(1);
      expect(sendMobileSessionNotify).toHaveBeenCalledTimes(1);

      readSessionNotificationPreview.mockResolvedValue({
        teammateName: 'Cindy', eventId: 'turn:900:950',
        reply: { clientId: 'old-final', text: 'Already delivered' },
      });
      await invokeHandler(payload);
      expect(notificationCtor).toHaveBeenCalledTimes(1);
      expect(sendMobileSessionNotify).toHaveBeenCalledTimes(1);

      readSessionNotificationPreview.mockResolvedValue({
        teammateName: 'Cindy', eventId: 'turn:1100:1200',
        reply: { clientId: 'new-final', text: 'New answer' },
      });
      await invokeHandler(payload);
      expect(notificationCtor).toHaveBeenCalledTimes(2);
      expect(sendMobileSessionNotify).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('does not consume fallback dedupe when no channel accepted it', async () => {
    const { initNotificationService } = await freshService();
    readSessionNotificationPreview.mockRejectedValueOnce(new Error('db busy'));
    sendMobileSessionNotify.mockReturnValueOnce(false);
    initNotificationService(baseDeps(makeFeishuIm('owner')));
    const payload = { sessionId: 'bot-main', title: 'Cindy', kind: 'done', channels: { desktop: false, mobile: true } };

    await invokeHandler(payload);
    readSessionNotificationPreview.mockResolvedValue({ teammateName: 'Cindy', eventId: 'turn:100:200' });
    await invokeHandler(payload);
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(2);
    await invokeHandler(payload);
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(2);
  });

  it('retries the same final reply after a mobile-only send was rejected, then dedupes the accepted send', async () => {
    const { initNotificationService } = await freshService();
    readSessionNotificationPreview.mockResolvedValue({
      teammateName: 'Cindy', eventId: 'turn:100:200',
      reply: { clientId: 'final-2', text: '**Ready**' },
    });
    sendMobileSessionNotify.mockReturnValueOnce(false);
    initNotificationService(baseDeps(makeFeishuIm('owner')));
    const payload = { sessionId: 'bot-main', title: 'Cindy', kind: 'done', channels: { desktop: false, mobile: true } };

    await invokeHandler(payload);
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(1);
    await invokeHandler(payload);
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(2);
    await invokeHandler(payload);
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(2);
    expect(notificationCtor).not.toHaveBeenCalled();
  });

  it('does not repeat an accepted desktop toast when the mobile channel rejects the same reply', async () => {
    const { initNotificationService } = await freshService();
    readSessionNotificationPreview.mockResolvedValue({ teammateName: 'Cindy', eventId: 'turn:100:200' });
    sendMobileSessionNotify.mockReturnValueOnce(false);
    initNotificationService(baseDeps(makeFeishuIm('owner')));
    const payload = { sessionId: 'bot-main', title: 'Cindy', kind: 'done', channels: { desktop: true, mobile: true } };

    await invokeHandler(payload);
    await invokeHandler(payload);
    expect(notificationCtor).toHaveBeenCalledTimes(1);
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(2);
    await invokeHandler(payload);
    expect(notificationCtor).toHaveBeenCalledTimes(1);
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(2);
  });

  it('retries only the missing channel after a fallback was delivered', async () => {
    const { initNotificationService } = await freshService();
    readSessionNotificationPreview.mockRejectedValueOnce(new Error('db busy'));
    sendMobileSessionNotify.mockReturnValueOnce(false);
    initNotificationService(baseDeps(makeFeishuIm('owner')));
    const payload = { sessionId: 'bot-main', title: 'Cindy', kind: 'done', channels: { desktop: true, mobile: true } };

    await invokeHandler(payload);
    readSessionNotificationPreview.mockResolvedValue({ teammateName: 'Cindy', eventId: 'turn:100:200' });
    await invokeHandler(payload);
    expect(notificationCtor).toHaveBeenCalledTimes(1);
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(2);
    await invokeHandler(payload);
    expect(notificationCtor).toHaveBeenCalledTimes(1);
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(2);
  });

  it('does not mark an unsupported desktop toast as delivered when mobile is also offline', async () => {
    const { initNotificationService } = await freshService();
    readSessionNotificationPreview.mockResolvedValue({ teammateName: 'Cindy', eventId: 'turn:100:200' });
    notificationSupported = false;
    sendMobileSessionNotify.mockReturnValueOnce(false);
    initNotificationService(baseDeps(makeFeishuIm('owner')));
    const payload = { sessionId: 'bot-main', title: 'Cindy', kind: 'done', channels: { desktop: true, mobile: true } };

    await invokeHandler(payload);
    expect(notificationCtor).not.toHaveBeenCalled();
    await invokeHandler(payload);
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(2);
  });

  it('shows current final Markdown as plain text on desktop and keeps mobile routing/fallback', async () => {
    const { initNotificationService } = await freshService();
    readSessionNotificationPreview.mockResolvedValue({ teammateName: 'Cindy', eventId: 'turn:100:200', reply: { clientId: 'final-2', text: '**完成**：[报告](https://example.com) `a_b * 2`' } });
    initNotificationService(baseDeps(makeFeishuIm('owner')));
    const payload = { sessionId: 'bot-main', title: 'Cindy · Old title', kind: 'done', channels: { desktop: true, mobile: true } };
    await invokeHandler(payload);
    expect(notificationCtor).toHaveBeenCalledWith(expect.objectContaining({ title: 'Cindy', body: '完成：报告 a_b * 2' }));
    expect(sendMobileSessionNotify).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'bot-main', title: 'Cindy', eventId: 'turn:100:200', fallbackBody: '有新回复' }));
    await invokeHandler(payload);
    expect(notificationCtor).toHaveBeenCalledTimes(1);
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(1);
  });
  it('uses localized reply fallback without inventing task completion when there is no body', async () => {
    const { initNotificationService } = await freshService();
    const { setMainLocale } = await import('../i18n.desktop');
    setMainLocale('en');
    readSessionNotificationPreview.mockResolvedValue({ teammateName: 'Mochi' });
    initNotificationService(baseDeps(makeFeishuIm('owner')));
    await invokeHandler({ sessionId: 'bot-main', title: 'Mochi', kind: 'done' });
    expect(notificationCtor).toHaveBeenCalledWith(expect.objectContaining({ title: 'Cindy · Mochi', body: 'New reply' }));
  });

  it('suppresses local desktop banners and dismisses active ones while privacy screen is active without blocking mobile or Feishu', async () => {
    keepNotificationsOpen = true;
    const { initNotificationService, showDesktopChatMessage } = await freshService();
    const { setLocalPrivacyScreenActive } = await import('../remote-desktop/privacyScreenPresence');
    const { confirmSetupTransfer } = await import('../setup-migration/transferPrompt');
    const feishuIm = makeFeishuIm('ou_owner');
    initNotificationService(baseDeps(feishuIm));

    await invokeHandler({
      sessionId: 's-before',
      title: 'Before Cover',
      kind: 'done',
      channels: { desktop: true, feishu: false, mobile: false },
    });
    expect(notificationCtor).toHaveBeenCalledTimes(1);
    const activeBanner = notificationInstances[0]!;
    const transfer = { requester: 'Other computer', code: '000000', secrets: [], ssh: null };
    await confirmSetupTransfer(transfer, 1000, null);
    expect(notificationCtor).toHaveBeenCalledTimes(2);
    const transferBanner = notificationInstances[1]!;
    expect(transferBanner.visible).toBe(true);

    const owner = {};
    setLocalPrivacyScreenActive(owner, true);
    try {
      expect(activeBanner.close).toHaveBeenCalledOnce();
      expect(transferBanner.close).toHaveBeenCalledOnce();
      expect(transferBanner.visible).toBe(false);

      await invokeHandler({
        sessionId: 's-during',
        title: 'During Cover',
        kind: 'done',
        channels: { desktop: true, feishu: true, mobile: true },
      });
      expect(notificationCtor).toHaveBeenCalledTimes(2);
      expect(sendMobileSessionNotify).toHaveBeenCalledTimes(1);
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(1);

      await showDesktopChatMessage(
        {
          conversationKind: 'direct',
          groupId: 'g1',
          groupName: 'Group',
          messageId: 'm1',
          senderName: 'Mochi',
          preview: 'Secret message',
          avatar: '',
        },
        () => true,
      );
      await confirmSetupTransfer(transfer, 1000, null);
      expect(notificationCtor).toHaveBeenCalledTimes(2);
    } finally {
      setLocalPrivacyScreenActive(owner, false);
      keepNotificationsOpen = false;
    }

    await invokeHandler({
      sessionId: 's-after',
      title: 'After Cover',
      kind: 'done',
      channels: { desktop: true, feishu: false, mobile: false },
    });
    expect(notificationCtor).toHaveBeenCalledTimes(3);
  });

  describe('remote session Feishu completion dedup across turns', () => {
    const remotePayload = (sessionId = 'remote-s1', remoteDeviceId = 'execution-host') => ({
      sessionId,
      title: 'Remote task',
      kind: 'done' as const,
      markAttention: false,
      remoteDeviceId,
      channels: { desktop: false, feishu: true, mobile: false },
    });

    it.each([
      ['activity running', SESSION_ACTIVITY_CHANNEL, { sessionId: 'remote-s1', phase: 'running', attention: false }],
      ['maker status running', 'maker:event', { sessionId: 'remote-s1', event: { type: 'status', data: { isRunning: true } } }],
      ['maker event batch running', MAKER_EVENT_BATCH_CHANNEL, {
        sessionId: 'remote-s1',
        events: [
          { sessionId: 'remote-s1', event: { type: 'text', data: { text: 'hi' } } },
          { sessionId: 'remote-s1', event: { type: 'status', data: { isRunning: true } } },
        ],
      }],
    ] as const)('sends turn 2 Feishu completion after remote turn starts via %s', async (_label, channel, pushPayload) => {
      const { initNotificationService } = await freshService();
      const feishuIm = makeFeishuIm('ou_owner');
      initNotificationService(baseDeps(feishuIm));
      const payload = remotePayload();

      await invokeHandler(payload);
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(1);

      emitRemotePush('execution-host', channel, pushPayload);
      await invokeHandler(payload);
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(2);

      await invokeHandler(payload);
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(2);
    });

    it('dedupes repeated same-turn statuses, background/continuation events, and concurrent calls', async () => {
      const { initNotificationService } = await freshService();
      const feishuIm = makeFeishuIm('ou_owner');
      const gate = Promise.withResolvers<void>();
      feishuIm.sendMarkdownText.mockImplementationOnce(() => gate.promise);
      initNotificationService(baseDeps(feishuIm));
      const payload = remotePayload();

      emitRemotePush('execution-host', 'local-db:sessions:activity', { sessionId: 'remote-s1', phase: 'running' });
      emitRemotePush('execution-host', 'maker:event', { sessionId: 'remote-s1', event: { type: 'status', data: { isRunning: true } } });

      const first = registeredHandlers.get('notification:show-session-event')!({}, payload);
      const concurrent = registeredHandlers.get('notification:show-session-event')!({}, payload);
      await flushAsync();
      gate.resolve();
      await Promise.all([first, concurrent]);
      await flushAsync();
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(1);

      emitRemotePush('execution-host', 'local-db:sessions:activity', { sessionId: 'remote-s1', phase: 'completed', attention: true });
      emitRemotePush('execution-host', 'maker:event', { sessionId: 'remote-s1', event: { type: 'status', data: { isRunning: false, status: 'Done' } } });
      emitRemotePush('execution-host', 'maker:event', { sessionId: 'remote-s1', event: { type: 'done' } });
      emitRemotePush('execution-host', 'maker:event', { sessionId: 'remote-s1', event: { type: 'status', turnScope: 'background', data: { isRunning: true } } });
      emitRemotePush('execution-host', 'maker:event', { sessionId: 'remote-s1', event: { type: 'status', turnContinuationId: 1, data: { isRunning: true } } });
      await invokeHandler(payload);
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(1);
    });

    it('does not resend after disconnect/reconnect replays completed or non-running status', async () => {
      const { initNotificationService } = await freshService();
      const feishuIm = makeFeishuIm('ou_owner');
      initNotificationService(baseDeps(feishuIm));
      const payload = remotePayload();

      await invokeHandler(payload);
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(1);

      emitRemotePush('execution-host', 'local-db:sessions:activity', {
        sessionId: 'remote-s1', phase: 'completed', attention: true, completionToken: 'tok-1',
      });
      emitRemotePush('execution-host', 'local-db:sessions:activity', {
        sessionId: 'remote-s1', phase: 'completed', attention: false,
      });
      emitRemotePush('execution-host', 'local-db:sessions:activity', {
        sessionId: 'remote-s1', phase: 'needs-interaction', attention: true,
      });
      emitRemotePush('execution-host', 'local-db:sessions:activity', {
        sessionId: 'remote-s1', phase: 'error', attention: true,
      });
      await invokeHandler(payload);
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(1);
    });

    it('does not let an in-flight turn 1 Feishu send suppress turn 2 after turn 2 starts', async () => {
      const { initNotificationService } = await freshService();
      const feishuIm = makeFeishuIm('ou_owner');
      const turn1Send = Promise.withResolvers<void>();
      feishuIm.sendMarkdownText.mockImplementationOnce(() => turn1Send.promise);
      initNotificationService(baseDeps(feishuIm));
      const payload = remotePayload();

      const pendingTurn1 = registeredHandlers.get('notification:show-session-event')!({}, payload);
      await flushAsync();
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(1);

      emitRemotePush('execution-host', 'local-db:sessions:activity', { sessionId: 'remote-s1', phase: 'running' });
      turn1Send.resolve();
      await pendingTurn1;
      await flushAsync();

      await invokeHandler(payload);
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(2);
      await invokeHandler(payload);
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(2);
    });

    it('still delivers turn 1 and turn 2 Feishu notifications when turn 2 starts before turn 1 sends', async () => {
      const { initNotificationService } = await freshService();
      const feishuIm = makeFeishuIm('ou_owner');
      initNotificationService(baseDeps(feishuIm));
      const payload = remotePayload();

      emitRemotePush('execution-host', 'local-db:sessions:activity', { sessionId: 'remote-s1', phase: 'running' });
      const pendingTurn1 = registeredHandlers.get('notification:show-session-event')!({}, payload);
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(0);

      emitRemotePush('execution-host', 'local-db:sessions:activity', { sessionId: 'remote-s1', phase: 'running' });
      await pendingTurn1;
      await flushAsync();
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(1);

      await invokeHandler(payload);
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(2);
      await invokeHandler(payload);
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(2);
    });

    const startRemoteTurn = (sessionId = 'remote-s1') =>
      emitRemotePush('execution-host', 'local-db:sessions:activity', { sessionId, phase: 'running' });

    async function startTwoCompletionCalls() {
      const { initNotificationService } = await freshService();
      const feishuIm = makeFeishuIm('ou_owner');
      const firstSend = Promise.withResolvers<void>();
      const slowWait = Promise.withResolvers<void>();
      feishuIm.sendMarkdownText.mockImplementationOnce(() => firstSend.promise);
      drainPersistQueue.mockResolvedValueOnce(undefined).mockReturnValueOnce(slowWait.promise);
      initNotificationService(baseDeps(feishuIm));
      await invokeHandler(remotePayload());
      await invokeHandler(remotePayload());
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(1);
      const resumeSlowCall = async () => {
        slowWait.resolve();
        await flushAsync();
      };
      return { feishuIm, firstSend, resumeSlowCall };
    }

    it.each(['during', 'after'])('sends once when the next turn starts %s the first send and a slower call resumes', async turnStarts => {
      const { feishuIm, firstSend, resumeSlowCall } = await startTwoCompletionCalls();
      if (turnStarts === 'during') startRemoteTurn();
      firstSend.resolve();
      await flushAsync();
      if (turnStarts === 'after') startRemoteTurn();
      await resumeSlowCall();
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(1);

      await invokeHandler(remotePayload());
      await invokeHandler(remotePayload());
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(2);
    });

    it('lets the slower call deliver the completion when the first send fails after the next turn started', async () => {
      const { feishuIm, firstSend, resumeSlowCall } = await startTwoCompletionCalls();
      startRemoteTurn();
      firstSend.reject(new Error('send failed'));
      await flushAsync();
      await resumeSlowCall();
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(2);

      await invokeHandler(remotePayload());
      await invokeHandler(remotePayload());
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(3);
    });

    it('does not reuse a turn record after the oldest turn counter is evicted', async () => {
      const { initNotificationService } = await freshService();
      const feishuIm = makeFeishuIm('ou_owner');
      initNotificationService(baseDeps(feishuIm));

      startRemoteTurn();
      await invokeHandler(remotePayload());
      for (let index = 0; index < 2048; index += 1) startRemoteTurn(`other-${index}`);
      startRemoteTurn();
      await invokeHandler(remotePayload());
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(2);
    });

    it('keeps the shared record and delivers the next turn after concurrent completions evict the counter', async () => {
      const { initNotificationService } = await freshService();
      const feishuIm = makeFeishuIm('ou_owner');
      initNotificationService(baseDeps(feishuIm));
      startRemoteTurn();
      await invokeHandler(remotePayload());

      const waiting = Promise.withResolvers<void>();
      drainSessionActiveTurnWrites.mockImplementation(id => id === 'remote-s1' ? Promise.resolve() : waiting.promise);
      const notify = registeredHandlers.get('notification:show-session-event')!;
      try {
        await Promise.all(Array.from({ length: 2048 }, (_, index) => notify({}, remotePayload(`other-${index}`))));
        await invokeHandler(remotePayload());
        expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(1);
        startRemoteTurn();
        await invokeHandler(remotePayload());
        expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(2);
      } finally {
        waiting.resolve();
        await flushAsync();
      }
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(2050);
    });

    it('keeps local session Feishu dedup unchanged and isolated from remote turn-start signals', async () => {
      const { initNotificationService } = await freshService();
      const feishuIm = makeFeishuIm('ou_owner');
      initNotificationService(baseDeps(feishuIm));
      const localPayload = {
        sessionId: 'shared-id',
        title: 'Local task',
        kind: 'done' as const,
        channels: { desktop: false, feishu: true, mobile: false },
      };

      await invokeHandler(localPayload);
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(1);

      emitRemotePush('execution-host', 'local-db:sessions:activity', { sessionId: 'shared-id', phase: 'running' });
      await invokeHandler(localPayload);
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(1);

      readSessionNotificationPreview.mockResolvedValue({ eventId: 'reply-2' });
      await invokeHandler(localPayload);
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(2);
      await invokeHandler(localPayload);
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(2);

      const hostAPayload = remotePayload('shared-id', 'host-a');
      await invokeHandler(hostAPayload);
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(3);
      emitRemotePush('host-b', 'local-db:sessions:activity', { sessionId: 'shared-id', phase: 'running' });
      await invokeHandler(hostAPayload);
      expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(3);
    });
  });
});
