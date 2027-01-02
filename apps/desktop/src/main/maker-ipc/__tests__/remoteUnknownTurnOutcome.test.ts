import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DeviceLinkErrorCode } from '@cindy/device-link';
import { Maker, type Session } from '@cindy/maker-core';
import { TURN_OUTCOME_UNKNOWN_MESSAGE, TURN_OUTCOME_UNKNOWN_REASON } from '@cindy/maker-shared/error-redaction';
import { CONTINUE_AFTER_ERROR_PROMPT } from '@cindy/maker-shared/synthetic-trigger';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { createDisconnectingRemote, type RemoteAnswer, type RemoteCut, type RemoteRoute } from '../../remote-agent/__tests__/remoteDisconnect.fixture.js';
import { AgentInputCoordinator } from '../agent-input-coordinator.js';
import { createMakerSendTransaction, type MakerSendTransactionDeps } from '../makerSendTransaction.js';
import { createInputRetryHarness } from './inputEnqueueHarness.js';
import { NetworkRecoveryAutoResume } from '../networkRecoveryAutoResume.js';
import { readTerminalTurnErrorSignals } from '../terminalTurnErrorSignals.js';

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), getLocale: () => 'en', getVersion: () => '0.0.0', isPackaged: false, on: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

const SESSION_ID = 'remote-unknown-outcome';
const PEER = 'executor-device';
const ORIGINAL = 'ORIGINAL_REQUEST';
const cleanups: (() => unknown)[] = [];

const realSetTimeout = globalThis.setTimeout;
beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }); });

async function pass(ms: number) {
  for (let left = ms; left > 0; left -= 1_000) {
    await vi.advanceTimersByTimeAsync(Math.min(1_000, left));
    // real-wait: 远端起会话要做真实文件读写，假时钟每走一步都让它跟上
    await new Promise(resolve => realSetTimeout(resolve, 15));
  }
}
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
});

function createScenario(cut: RemoteCut, lossCode: DeviceLinkErrorCode, answer: RemoteAnswer = 'accept', agentKind: 'codex' | 'claude-code' = 'codex', route: RemoteRoute = 'direct') {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-remote-unknown-outcome-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
  const remote = createDisconnectingRemote({ root, peer: PEER, cut, lossCode, answer, route });
  cleanups.push(() => remote.dispose());

  const rows = new Map<string, Record<string, unknown>>();
  const maker = new Maker({
    agents: { [agentKind]: { kind: agentKind, capabilities: { rewind: { supported: false } }, dispose: async () => {} } },
    logger,
    startDeviceAgentSession: remote.startDeviceAgentSession,
    storage: {
      async create(row: { id: string }) { rows.set(row.id, { ...row }); return rows.get(row.id); },
      async get(id: string) { return rows.get(id) ?? null; },
      async list() { return [...rows.values()]; },
      async update(id: string, patch: object) { rows.set(id, { ...rows.get(id), ...patch }); return rows.get(id); },
      async compareAndClearSdkSessionId() { return false; },
      async delete(id: string) { rows.delete(id); },
    },
  } as unknown as ConstructorParameters<typeof Maker>[0]);
  const terminalErrors: unknown[] = [];
  const texts: unknown[] = [];
  const transaction = createMakerSendTransaction({
    planOrcaRosterNote: async () => null,
    getResolvedMainLocale: () => 'en',
    getMainClassicalStyle: () => undefined,
    readMcpAppModelContext: () => undefined,
    getSession: (id: string) => maker.getSession(id),
    closeSession: (id: string) => maker.closeSession(id),
    closeSessionIfCurrent: async () => {},
    preflightBotRuntimeResources: async () => {},
    getSessionMeta: async () => null,
    ensureRemoteReadyForSessionStart: async () => {},
    checkWorkDirExists: async () => true,
    statDirectory: async () => ({ isDirectory: () => true }),
    isOrcaMcpHydrated: () => true,
    buildCreateOptsWithStderr: (opts: unknown) => opts,
    synthesizeOrcaVendorOptionsFromDb: async () => false,
    readSessionExtraDirsFromDb: async () => [],
    readSessionWorkingDirFromDb: async () => root,
    readSessionWorkingDirState: async () => ({ exists: true, workingDir: root }),
    withRehydrateCloseSuppressed: async (_id: string, run: () => unknown) => run(),
    bootstrapSession: async (opts: object) => {
      const session = await maker.createSession({ ...opts, id: SESSION_ID } as Parameters<Maker['createSession']>[0]);
      wire(session);
      return { session, didInjectOrcaInstructions: false, didInjectProjectContext: false };
    },
    markOrcaRoleIfNeeded: async () => {},
    broadcastSessionCreated: () => {},
    prepareSendUserMessage: async (_id: string, message: unknown) => message,
    createDbMessage: async () => {},
    isSessionRunningError: () => false,
    log: { info: () => {}, warn: () => {} },
  } as unknown as MakerSendTransactionDeps);
  const persistTerminalSendError = vi.fn();
  let waits = 0;
  const coordinator: AgentInputCoordinator = new AgentInputCoordinator({
    closeSessionForRebuild: async () => {},
    sendToAgent: async (id, message, opts, sendOpts) =>
      (await transaction.sendToAgentAccepted(id, message, opts, sendOpts)).outcome,
    isTurnRunning: id => maker.getSession(id)?.isTurnRunning() === true,
    getTurnGeneration: id => maker.getSession(id)?.getTurnGeneration() ?? null,
    getTurnSessionIdentity: id => maker.getSession(id) ?? null,
    hasPendingInteraction: () => false,
    hasAssistantProgressAfter: async () => false,
    getAgentKind: () => agentKind,
    getSdkSessionId: async () => undefined,
    emitProjection: () => {},
    touchUserSend: async () => {},
    steerToAgent: vi.fn(),
    abortSession: id => maker.getSession(id)?.abort() ?? Promise.resolve(),
    createUserMessage: vi.fn(),
    persistTerminalSendError,
    onNetworkRecoverableError: (id, signals, _item, token, sleepHeld) => {
      void autoResume.onRecoverableError(id, signals, token, sleepHeld).then(armed => { if (armed) waits += 1; });
    },
  });
  const autoResume = new NetworkRecoveryAutoResume({
    now: () => Date.now(), random: () => 0,
    setTimer: (fn, delayMs) => setTimeout(fn, delayMs),
    clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
    isEligible: async () => true,
    getAgentDeviceId: async () => PEER,
    probeConnectivity: async () => remote.isOnline(),
    isRemoteDeviceReachable: () => remote.isOnline(),
    arm: (id, token, expiresAt, reason) => coordinator.armNetworkRecoveryWait(id, token, expiresAt, reason),
    isCurrent: (id, token) => coordinator.isNetworkRecoveryWaitCurrent(id, token),
    cancel: (id, token) => { coordinator.cancelNetworkRecoveryWait(id, token); },
    continueSession: (id, token, info) => coordinator.continueAfterNetworkRecovery(id, token, info),
    log: () => {},
  });
  cleanups.push(() => autoResume.dispose());
  function wire(session: Session) {
    session.onEvent(event => {
      const meta = { sessionTurnGeneration: event.sessionTurnGeneration, sessionInstanceId: event.sessionInstanceId };
      if (event.type === 'text') texts.push((event.data as { text?: unknown }).text);
      if (event.type === 'done') coordinator.onTurnEvent(session.id, 'done', undefined, undefined, meta);
      if (event.type !== 'error') return;
      const { message, signals } = readTerminalTurnErrorSignals(event, event, {});
      terminalErrors.push([message, signals?.reason]);
      coordinator.onTurnEvent(session.id, 'error', message, signals, meta);
    });
  }
  return {
    coordinator, root, remote, terminalErrors, texts, persistTerminalSendError,
    waits: () => waits,
    originals: () => remote.executed.filter(text => text.includes(ORIGINAL)).length,
    reconnect() { remote.reconnect(); autoResume.notifyRemoteDeviceOnline(PEER); },
    isTurnRunning: () => maker.getSession(SESSION_ID)?.isTurnRunning() === true,
    projection: () => coordinator.getProjection(SESSION_ID),
    start: () => coordinator.enqueue(SESSION_ID, input('original', ORIGINAL, root, agentKind)),
  };
}

function input(clientId: string, text: string, workingDir: string, agentKind: string): AgentInputQueuedMessage {
  const options = { model: 'gpt-5.4', effort: 'medium', permissionMode: 'default', workingDir } as const;
  return {
    clientId, text, persistedContent: text, ...options,
    chatMessage: { clientId, role: 'user', content: text, createdAt: new Date(0).toISOString() },
    createOpts: { agentKind, agentDeviceId: PEER, ...options },
  } as AgentInputQueuedMessage;
}

const LOSS_CODES = ['NOT_CONNECTED', 'DEVICE_OFFLINE'] as const;

it('delivers a message once after a disconnect that never wrote it', async () => {
  const s = createScenario('before-write', 'NOT_CONNECTED');
  s.start();
  await vi.waitFor(() => expect(s.projection().error).not.toBeNull(), { timeout: 20_000 });
  expect(s.projection().errorReason).not.toBe(TURN_OUTCOME_UNKNOWN_REASON);
  await pass(5_000);
  s.reconnect();
  await pass(60_000);
  expect([s.remote.received(), s.originals(), s.waits()]).toEqual([1, 1, 1]);
  expect(s.projection().error).toBeNull();
}, 60_000);

const expectUnknown = (s: ReturnType<typeof createScenario>) => expect(s.projection()).toMatchObject({
  error: TURN_OUTCOME_UNKNOWN_MESSAGE, errorReason: TURN_OUTCOME_UNKNOWN_REASON,
  errorRetryText: null, tailRecovery: { action: 'dismiss' },
});
const reports = (s: ReturnType<typeof createScenario>) => s.terminalErrors.length + s.persistTerminalSendError.mock.calls.length;

it('keeps a message that never got written manually retryable when the other computer is offline', async () => {
  const s = createScenario('before-write', 'DEVICE_OFFLINE');
  s.start();
  await vi.waitFor(() => expect(s.projection().error).not.toBeNull(), { timeout: 20_000 });
  expect(s.projection().errorReason).not.toBe(TURN_OUTCOME_UNKNOWN_REASON);
  s.reconnect();
  await createInputRetryHarness(s.coordinator)(SESSION_ID, undefined);
  await pass(5_000);
  expect([s.remote.received(), s.originals()]).toEqual([1, 1]);
}, 60_000);

it.each(LOSS_CODES.flatMap(code => [['codex', code], ['claude-code', code]] as const))(
  'keeps the remote run and shows its reply after a short disconnect: %s, %s', async (agentKind, code) => {
    const s = createScenario('after-write', code, 'accept', agentKind);
    s.start();
    await vi.waitFor(() => expect(s.projection().error).not.toBeNull(), { timeout: 20_000 });
    expectUnknown(s);
    await pass(5_000);
    s.reconnect();
    await pass(60_000);
    expect(s.isTurnRunning()).toBe(true);
    s.remote.say('REMOTE_REPLY');
    await pass(5_000);
    s.remote.finish();
    await pass(5_000);
    expect(s.texts).toEqual(['REMOTE_REPLY']);
    expect(s.remote.stops()).toBe(0);
    expect([s.remote.received(), s.originals(), s.waits(), reports(s)]).toEqual([1, 1, 0, 1]);
    expect(s.isTurnRunning()).toBe(false);
    expectUnknown(s);
    s.coordinator.enqueue(SESSION_ID, input('next', 'NEXT_REQUEST', s.root, agentKind));
    await pass(5_000);
    expect(s.remote.executed).toHaveLength(2);
    expect(s.originals()).toBe(1);
    expect(s.projection().error).toBeNull();
  }, 60_000);

it.each(['codex', 'claude-code'] as const)('runs the next message after the remote run that is still going: %s', async agentKind => {
  const s = createScenario('after-write', 'NOT_CONNECTED', 'accept', agentKind);
  s.start();
  await vi.waitFor(() => expect(s.projection().error).not.toBeNull(), { timeout: 20_000 });
  s.reconnect();
  await pass(10_000);
  s.coordinator.enqueue(SESSION_ID, input('next', 'NEXT_REQUEST', s.root, agentKind));
  await pass(5_000);
  expect(s.remote.executed).toHaveLength(1);
  s.remote.finish();
  await pass(10_000);
  expect(s.remote.executed).toHaveLength(2);
  expect([s.originals(), s.remote.stops()]).toEqual([1, 0]);
  expect(s.projection().error).toBeNull();
  expect(s.isTurnRunning()).toBe(false);
}, 60_000);

it.each(['codex', 'claude-code'] as const)('keeps the task usable when a refusal arrives after the disconnect: %s', async agentKind => {
  const s = createScenario('after-write', 'NOT_CONNECTED', 'reject', agentKind);
  s.start();
  await vi.waitFor(() => expect(s.projection().error).not.toBeNull(), { timeout: 20_000 });
  expectUnknown(s);
  s.reconnect();
  await pass(10_000);
  expectUnknown(s);
  s.coordinator.enqueue(SESSION_ID, input('next', 'NEXT_REQUEST', s.root, agentKind));
  await pass(5_000);
  expect(s.remote.executed).toHaveLength(2);
  expect(s.projection().error).toBeNull();
  expect(s.isTurnRunning()).toBe(false);
}, 60_000);

it('keeps the note when the connection is lost for good after the reply started', async () => {
  const s = createScenario('after-write', 'NOT_CONNECTED', 'accept');
  s.start();
  await vi.waitFor(() => expect(s.projection().error).not.toBeNull(), { timeout: 20_000 });
  s.reconnect();
  await pass(10_000);
  s.remote.say('REMOTE_REPLY');
  await pass(5_000);
  s.remote.disconnect();
  await pass(180_000);
  s.reconnect();
  await createInputRetryHarness(s.coordinator)(SESSION_ID, undefined);
  await pass(60_000);
  expect([s.remote.received(), s.originals(), s.waits()]).toEqual([1, 1, 0]);
  expect(s.terminalErrors).toEqual([1, 2].map(() => [TURN_OUTCOME_UNKNOWN_MESSAGE, TURN_OUTCOME_UNKNOWN_REASON]));
  expectUnknown(s);
}, 60_000);

it.each(LOSS_CODES.flatMap(code => (['shared', 'daemon-maybe-written'] as const).flatMap(route =>
  (['retry', 'continue'] as const).map(action => [code, route, action] as const))))(
  'keeps a written message at one execution on every route: %s, %s, %s', async (code, route, action) => {
    const s = createScenario('after-write', code, 'silent', 'codex', route);
    s.start();
    await vi.waitFor(() => expect(s.projection().error).not.toBeNull(), { timeout: 20_000 });
    expectUnknown(s);
    s.reconnect();
    if (action === 'retry') await createInputRetryHarness(s.coordinator)(SESSION_ID, undefined);
    else s.coordinator.enqueue(SESSION_ID, input('continue', CONTINUE_AFTER_ERROR_PROMPT, s.root, 'codex'));
    await pass(60_000);
    expect([s.remote.received(), s.originals(), s.waits()]).toEqual([1, 1, 0]);
    expectUnknown(s);
  }, 60_000);

it('treats a forwarded message without any sign of being written as before', async () => {
  const s = createScenario('after-write', 'NOT_CONNECTED', 'silent', 'codex', 'daemon-no-evidence');
  s.start();
  await vi.waitFor(() => expect(s.projection().error).not.toBeNull(), { timeout: 20_000 });
  expect(s.projection().errorReason).not.toBe(TURN_OUTCOME_UNKNOWN_REASON);
  s.reconnect();
  await pass(60_000);
  expect([s.remote.received(), s.waits()]).toEqual([2, 1]);
}, 60_000);

it.each(['retry', 'continue'] as const)('does not resend after shared access ends and comes back: %s', async action => {
  const s = createScenario('manual', 'NOT_CONNECTED', 'silent');
  s.start();
  await vi.waitFor(() => expect(s.originals()).toBe(1), { timeout: 20_000 });
  await s.remote.revoke();
  await vi.waitFor(() => expect(s.projection().error).not.toBeNull(), { timeout: 20_000 });
  expectUnknown(s);
  if (action === 'retry') await createInputRetryHarness(s.coordinator)(SESSION_ID, undefined);
  else s.coordinator.enqueue(SESSION_ID, input('continue', CONTINUE_AFTER_ERROR_PROMPT, s.root, 'codex'));
  await pass(10_000);
  expect([s.originals(), reports(s)]).toEqual([1, 1]);
  expectUnknown(s);
  s.coordinator.enqueue(SESSION_ID, input('next', 'NEXT_REQUEST', s.root, 'codex'));
  await pass(10_000);
  expect(s.remote.executed.filter(text => text.includes('NEXT_REQUEST'))).toHaveLength(1);
  expect(s.originals()).toBe(1);
}, 60_000);

it('keeps the shared access message when access ends after the answer', async () => {
  const s = createScenario('manual', 'NOT_CONNECTED', 'accept');
  s.start();
  await vi.waitFor(() => expect(s.originals()).toBe(1), { timeout: 20_000 });
  await pass(2_000);
  await s.remote.revoke();
  await vi.waitFor(() => expect(s.projection().error).not.toBeNull(), { timeout: 20_000 });
  expect(s.projection().error).toContain('Shared task access changed');
  expect(s.projection().errorReason).not.toBe(TURN_OUTCOME_UNKNOWN_REASON);
}, 60_000);

it.each(LOSS_CODES.flatMap(code => [
  [code, 'no answer', 'none'], [code, 'no answer', 'retry'], [code, 'no answer', 'continue'],
  [code, 'remote restart', 'none'], [code, 'remote restart', 'retry'], [code, 'remote restart', 'continue'],
  [code, 'long disconnect', 'none'],
] as const))('keeps an unanswered message at one execution: %s, %s, %s', async (code, kind, action) => {
  const s = createScenario('after-write', code, kind === 'long disconnect' ? 'accept' : 'silent');
  s.start();
  await vi.waitFor(() => expect(s.originals()).toBe(1), { timeout: 20_000 });
  await pass(kind === 'long disconnect' ? 180_000 : 5_000);
  if (kind === 'remote restart') s.remote.restart();
  s.reconnect();
  await pass(90_000);

  expectUnknown(s);
  expect(reports(s)).toBe(1);
  if (action === 'retry') await createInputRetryHarness(s.coordinator)(SESSION_ID, undefined);
  if (action === 'continue') s.coordinator.enqueue(SESSION_ID, input('continue', CONTINUE_AFTER_ERROR_PROMPT, s.root, 'codex'));
  await pass(60_000);
  expect([s.remote.received(), s.originals(), s.waits()]).toEqual([1, 1, 0]);
  expectUnknown(s);
}, 60_000);

it.each(LOSS_CODES.flatMap(code => [[code, 5_000, false], [code, 180_000, false], [code, 5_000, true]] as const))(
  'leaves a disconnect after the answer unchanged: %s, %s ms, restart %s', async (code, offlineMs, restart) => {
    const s = createScenario('manual', code);
    s.start();
    await vi.waitFor(() => expect(s.originals()).toBe(1), { timeout: 20_000 });
    await pass(2_000);
    s.remote.disconnect();
    await pass(offlineMs);
    if (restart) s.remote.restart();
    s.reconnect();
    await pass(60_000);
    expect([s.remote.received(), s.originals()]).toEqual([1, 1]);
    expect(s.projection().errorReason ?? null).toBe(restart ? 'remote_agent_restarted' : offlineMs > 60_000 ? 'remote_agent_lost' : null);
  }, 60_000);

it('keeps an explicit refusal retryable', async () => {
  const s = createScenario('manual', 'NOT_CONNECTED', 'reject');
  s.start();
  await vi.waitFor(() => expect(s.projection().error).not.toBeNull(), { timeout: 20_000 });
  expect(s.projection().error).toContain('invalid request: fixture');
  expect(s.projection().errorReason).not.toBe(TURN_OUTCOME_UNKNOWN_REASON);
  await createInputRetryHarness(s.coordinator)(SESSION_ID, undefined);
  await pass(5_000);
  expect(s.originals()).toBe(2);
}, 60_000);

it.each(LOSS_CODES)('leaves a user stop unchanged while the answer is missing: %s', async code => {
  const s = createScenario('manual', code, 'silent');
  s.start();
  await vi.waitFor(() => expect(s.originals()).toBe(1), { timeout: 20_000 });
  await pass(2_000);
  s.coordinator.stop(SESSION_ID);
  await pass(2_000);
  s.remote.disconnect();
  expect(s.isTurnRunning()).toBe(false);
  s.reconnect();
  await pass(90_000);
  expect(s.projection().errorReason).not.toBe(TURN_OUTCOME_UNKNOWN_REASON);
  expect([s.remote.received(), s.originals()]).toEqual([1, 1]);
}, 60_000);
