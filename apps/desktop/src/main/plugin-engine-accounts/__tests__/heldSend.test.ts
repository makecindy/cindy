import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AcpAgent, Maker, type Logger, type Session, type SessionMeta, type SessionStorage } from '@cindy/maker-core';
import type { GhostHarnessUsage } from '@cindy/plugin-protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => ({ root: '', left: 90 as number | null, pooled: true, reading: undefined as (() => Promise<void>) | undefined }));

vi.mock('electron', () => ({
  app: { getPath: () => env.root, getAppPath: () => env.root, isPackaged: false, on: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn(), on: vi.fn() },
  net: { fetch: vi.fn() },
  powerMonitor: { on: vi.fn(), off: vi.fn(), getSystemIdleState: () => 'active' },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock(import('../../appSessionState.js'), async original => ({
  ...await original(),
  activeOwnerScopeKey: () => 'owner',
  getActiveAppSession: () => ({ dataOwnerId: 'owner', generation: 1 }) as never,
  isAppSessionBoundaryPending: () => false,
  ownerScopedUserDataPath: (...parts: string[]) => path.join(env.root, ...parts),
}));
vi.mock(import('../../ownerContext.js'), async original => ({
  ...await original(), ownerScopedPath: (...parts: string[]) => path.join(env.root, ...parts),
}));
vi.mock(import('../../cindy-brain/pluginHarnesses.js'), async original => ({
  ...await original(),
  getPluginHarnessRegistry: () => ({ list: () => [{ key: ENGINE, ghostId: 'acme', harnessId: 'engine', name: 'Acme', protocol: 'acp',
    availability: { state: 'available' }, reportsUsage: true,
    ...(env.pooled ? { accounts: { methods: [{ id: 'api-key', label: 'API Key', kind: 'secret' }] } } : {}) }],
  onChange: () => () => {} }) as never,
  readPluginHarnessAccountStatus: async () => ({ state: 'signed-in' }) as never,
  readPluginHarnessUsage: async (_key, _dir, options) => {
    await env.reading?.();
    if (env.left === null) { options?.onWorkerFailure?.(); return null; }
    const usage = { updatedAt: Date.now(), windows: [{ label: '5h', remainingPercent: env.left, windowMinutes: 300, resetsAt: Date.now() + 86_400_000 }] } as GhostHarnessUsage;
    options?.onProbeResult?.(usage, Date.now());
    return usage;
  },
}));

const ENGINE = 'acme:engine';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { AgentInputCoordinator } from '../../maker-ipc/agent-input-coordinator.js';
import { createMakerSendTransaction, type MakerSendTransactionDeps } from '../../maker-ipc/makerSendTransaction.js';
import { readModelGroupsConfig, writeModelGroupsConfig } from '../../model-groups/store.js';
import { autoRouteIdForProviderReserve } from '../../device-link/providerShareReserveCore.js';
import { pluginEngineProviderId } from '../../../shared/pluginEngines.js';
import { withPluginEngineAccounts } from '../agent.js';
import { onPluginEngineAccountsChanged, readPluginEnginePoolView, resetPluginEngineAccountsRuntimeForTests } from '../runtime.js';

const PROVIDER = pluginEngineProviderId(ENGINE);
const MODEL = 'acme-pro';
const TASK = 'task';
const RESERVE = 20;
const MINUTE = 60_000;
const quiet: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => quiet };

async function openTask() {
  const prompts: string[] = [];
  const saved: string[] = [];
  const engine = { starts: 0, closes: 0, pause: false, release: () => {} };
  const agent = withPluginEngineAccounts(new AcpAgent({
    auth: { getState: async () => ({ authenticated: true }), triggerLogin: async () => ({ authenticated: true }), logout: async () => {}, getAuthEnv: async () => ({}) },
    runtimeConfig: {}, binaryPath: '', logger: quiet, clientInfo: { name: 'cindy', version: 'test' },
    endpoints: { connect: async () => {
      engine.starts += 1;
      const lines = new Set<(line: string) => void>();
      const reply = (id: number, result: object) => queueMicrotask(() => {
        for (const listener of [...lines]) listener(JSON.stringify({ jsonrpc: '2.0', id, result }));
      });
      return {
        onLine(listener) { lines.add(listener); return () => lines.delete(listener); },
        onClose: () => () => {},
        close: async () => { engine.closes += 1; },
        write(line) {
          const { id, method, params } = JSON.parse(line) as { id?: number; method: string; params: { sessionId?: string; prompt: { text?: string }[] } };
          if (id === undefined) return;
          if (method === 'session/prompt') prompts.push(params.prompt.map(block => block.text ?? '').join(''));
          if (method === 'session/prompt' && engine.pause) { engine.pause = false; engine.release = () => reply(id, { stopReason: 'end_turn' }); return; }
          const sessionId = params.sessionId ?? `native-${engine.starts}`;
          reply(id, method === 'initialize' ? { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } }
            : method === 'session/prompt' ? { stopReason: 'end_turn' } : { sessionId, configOptions: [{ id: 'model', category: 'model', type: 'select', name: 'Model',
              currentValue: MODEL, options: [{ value: MODEL, name: 'Acme Pro' }] }] });
        },
      };
    } },
  }));
  const rows = new Map<string, SessionMeta>();
  const storage = {
    create: async (row: SessionMeta) => { rows.set(row.id, { ...row, createdAt: new Date() } as never); return rows.get(row.id)!; },
    get: async (id: string) => rows.get(id) ?? null,
    update: async (id: string, patch: Partial<SessionMeta>) => { rows.set(id, { ...rows.get(id)!, ...patch }); return rows.get(id)!; },
    compareAndClearSdkSessionId: async () => false,
    list: async () => [...rows.values()], delete: async () => {},
  } as unknown as SessionStorage;
  const maker = new Maker({ storage, logger: quiet, agents: { acp: agent } });
  const live = () => maker.getSession(TASK);
  const transaction = createMakerSendTransaction({
    planOrcaRosterNote: async () => null, getMainClassicalStyle: () => false, getResolvedMainLocale: () => 'en', readMcpAppModelContext: () => undefined,
    statDirectory: async () => ({ isDirectory: () => true }), getSession: live,
    closeSession: async () => { await maker.closeSession(TASK); }, closeSessionIfCurrent: async () => { await maker.closeSession(TASK); },
    preflightBotRuntimeResources: async () => {}, getSessionMeta: async () => ({}), ensureRemoteReadyForSessionStart: async () => {},
    checkWorkDirExists: async () => true, isOrcaMcpHydrated: () => true, buildCreateOptsWithStderr: (options: object) => options,
    reconcileCreateOptsWithDb: async (_id: string, options: { resumeSessionId?: string }) => { options.resumeSessionId = rows.get(TASK)?.sdkSessionId ?? undefined; },
    synthesizeOrcaVendorOptionsFromDb: async () => false, readSessionExtraDirsFromDb: async () => [], readSessionWorkingDirFromDb: async () => env.root,
    withRehydrateCloseSuppressed: async (_id: string, run: () => Promise<unknown>) => run(),
    bootstrapSession: async (options: never) => {
      const session: Session = await maker.createSession(options);
      session.onEvent(event => {
        if (event.type !== 'done' && event.type !== 'error') return;
        coordinator.onTurnEvent(TASK, event.type, (event.data as { message?: string } | undefined)?.message, undefined, event);
      });
      return { session, didInjectOrcaInstructions: false, didInjectProjectContext: false };
    },
    markOrcaRoleIfNeeded: async () => {}, broadcastSessionCreated() {}, prepareSendUserMessage: async (_id: string, message: unknown) => message,
    createDbMessage: async (_id: string, message: { clientId: string }) => { saved.push(message.clientId); },
    isSessionRunningError: (error: unknown) => (error as { code?: string })?.code === 'SESSION_RUNNING', log: { info() {}, warn() {} },
  } as unknown as MakerSendTransactionDeps);
  const uncertain = vi.fn();
  const coordinator: AgentInputCoordinator = new AgentInputCoordinator({
    isTurnRunning: () => live()?.isTurnRunning() === true, hasPendingInteraction: () => false, getAgentKind: () => 'acp',
    getSdkSessionId: async () => live()?.sdkSessionId ?? undefined, getTurnSessionIdentity: () => live() ?? null, getTurnGeneration: () => live()?.getTurnGeneration() ?? null,
    createUserMessage: async () => ({ id: 'row', createdAt: new Date().toISOString() }) as never, touchUserSend: async () => undefined,
    sendToAgent: async (...args) => (await transaction.sendToAgentAccepted(...args)).outcome as never,
    steerToAgent: async () => undefined, abortSession: async () => { await live()?.abort(); }, closeSessionForRebuild: async () => undefined,
    reconcileTurnIdle: () => live()?.isTurnRunning() !== true, emitProjection() {}, isOrcaPeerCollabEnabled: () => true, onPeerDeliveryUncertain: uncertain,
    loadQueueSnapshot: async () => ({ items: [], orcaReportsStopped: false, queuePausedByUser: false }),
  });
  await coordinator.ensureQueueRestored(TASK);
  const view = () => coordinator.getProjection(TASK);
  return {
    prompts, saved, engine, uncertain, live, view,
    say: (text: string, extra: Partial<AgentInputQueuedMessage> = {}) => { coordinator.enqueue(TASK, {
      clientId: text, text, persistedContent: text, model: MODEL, effort: 'medium', permissionMode: 'default', workingDir: env.root,
      chatMessage: { clientId: text, role: 'user', content: text },
      createOpts: { agentKind: 'acp', workingDir: env.root, model: MODEL, providerId: PROVIDER } as never, ...extra,
    }); },
    retry: () => coordinator.retryLastError(TASK),
    idle: () => vi.waitFor(() => {
      expect(view().turnInProgress).toBe(false);
      expect(view().pendingQueue).toEqual([]);
    }),
    running: async () => (await readPluginEnginePoolView(PROVIDER)).accounts[0]?.running,
    async quota(left: number) { env.left = left; await vi.advanceTimersByTimeAsync(2 * MINUTE); },
    close: () => maker.shutdown(),
  };
}

const tasks: Awaited<ReturnType<typeof openTask>>[] = [];

beforeEach(() => {
  env.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-plugin-held-send-'));
  env.left = 90;
  env.pooled = true;
  env.reading = undefined;
  resetPluginEngineAccountsRuntimeForTests();
  writeModelGroupsConfig({ ...readModelGroupsConfig(), autoReservePercent: { [autoRouteIdForProviderReserve(PROVIDER)!]: RESERVE } });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: Date.now() - 60 * MINUTE });
});

afterEach(async () => {
  for (const task of tasks.splice(0)) await task.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(env.root, { recursive: true, force: true });
});

describe('plugin engine pool sends held by the quota reserve', () => {
  const HELD = '[MODEL_SELECTION_UNAVAILABLE] Route unavailable: {"name":"","reasons":["belowReserve"]}';

  async function startTask() {
    const task = await openTask();
    tasks.push(task);
    return task;
  }

  async function expectHeld(task: Awaited<ReturnType<typeof openTask>>, prompts: number, reason = HELD) {
    await vi.waitFor(() => expect(task.view().error).toBe(reason));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(task.prompts).toHaveLength(prompts);
    expect(task.live()?.getStatus()).toBe('active');
    expect(task.engine).toMatchObject({ starts: 1, closes: 0 });
    if (env.pooled) expect(await task.running()).toBe(0);
  }

  async function startWithCombinedPair(extra: Partial<AgentInputQueuedMessage>) {
    const task = await startTask();
    task.engine.pause = true;
    task.say('first');
    await vi.waitFor(() => expect(task.prompts).toHaveLength(1));
    task.say('one', extra);
    task.say('two', extra);
    await task.quota(5);
    task.engine.release();
    return task;
  }

  function dropQuotaOnceStarted(onStarted: (session: Session) => void = () => {}) {
    const create = Maker.prototype.createSession;
    vi.spyOn(Maker.prototype, 'createSession').mockImplementationOnce(async function (this: Maker, ...args) {
      const session = await create.apply(this, args);
      env.left = 5;
      vi.setSystemTime(Date.now() + 2 * MINUTE);
      onStarted(session);
      return session;
    });
  }

  it('keeps the task open and frees its slot when the first message is held', async () => {
    const task = await startTask();
    dropQuotaOnceStarted();
    task.say('held');
    await expectHeld(task, 0);
    await task.quota(90);
    await task.retry();
    await vi.waitFor(() => expect([task.view().error, task.prompts.length]).toEqual([null, 1]));
    expect(task.engine.starts).toBe(1);
  });

  it.each([['account pool', true], ['single login', false]])('keeps a running %s task open and sends the held message once after quota recovers', async (_login, pooled) => {
    env.pooled = pooled;
    const task = await startTask();
    task.say('first');
    await vi.waitFor(() => expect(task.prompts).toHaveLength(1));
    await task.idle();
    await task.quota(5);
    task.say('held');
    await expectHeld(task, 1);
    await task.quota(90);
    await task.retry();
    await vi.waitFor(() => expect([task.view().error, task.prompts.length]).toEqual([null, 2]));
    expect(task.prompts[1]).toContain('held');
    expect(task.engine.starts).toBe(1);
  });

  it.each([
    ['task', { origin: { kind: 'session', senderSessionId: 'other', displayText: 'x' } }],
    ['peer', { origin: { kind: 'orca', senderSessionId: 'peer', displayText: 'x' }, orcaPeerDelivery: { peerRole: 'peer' } }],
  ] as [string, Partial<AgentInputQueuedMessage>][])('can resend every combined %s message that was held', async (_source, extra) => {
    const task = await startWithCombinedPair(extra);
    await expectHeld(task, 1);
    const words = (texts: string[]) => texts.join('\n').match(/\b(?:one|two)\b/g);
    expect(task.saved).toEqual(['first', 'one', 'two']);
    await task.quota(90);
    await task.retry();
    await vi.waitFor(() => expect(words(task.prompts.slice(1))).toHaveLength(2));
    await task.idle();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(words(task.prompts.slice(1))).toEqual(['one', 'two']);
    expect(task.uncertain).not.toHaveBeenCalled();
    expect(task.view().error).toBeNull();
    expect(task.engine.starts).toBe(1);
  });

  it('keeps the task open when quota can no longer be read', async () => {
    const task = await startTask();
    task.say('first');
    await vi.waitFor(() => expect(task.prompts).toHaveLength(1));
    await task.idle();
    env.left = null;
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    task.say('held');
    await expectHeld(task, 1, HELD.replace('belowReserve', 'quotaUnreadable'));
    await task.quota(90);
    await task.retry();
    await vi.waitFor(() => expect([task.view().error, task.prompts.length]).toEqual([null, 2]));
    expect(task.engine.starts).toBe(1);
  });

  it('still closes the task when the user stops it while quota is being checked', async () => {
    const task = await startTask();
    task.say('first');
    await vi.waitFor(() => expect(task.prompts).toHaveLength(1));
    await task.idle();
    await task.quota(5);
    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    env.reading = () => { reading.resolve(); return release.promise; };
    const session = task.live()!;
    const sending = session.send('held');
    await reading.promise;
    await session.abort();
    release.resolve();
    await expect(sending).resolves.toEqual({ accepted: false, reason: 'cancelled-before-dispatch' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(session.getStatus()).toBe('closed');
    expect(task.prompts).toHaveLength(1);
  });

  it('does not let a stop raised by the freed slot close the next turn', async () => {
    const task = await startTask();
    let stopped: Promise<void> | undefined;
    let unsubscribe = () => {};
    dropQuotaOnceStarted(session => {
      unsubscribe = onPluginEngineAccountsChanged((_providerId, change) => {
        if (change === 'load' && !stopped) queueMicrotask(() => { stopped ??= session.abort(); });
      });
    });
    task.say('held');
    await vi.waitFor(() => expect(stopped).toBeDefined());
    unsubscribe();
    await stopped;
    await vi.advanceTimersByTimeAsync(1_000);
    writeModelGroupsConfig({ ...readModelGroupsConfig(), autoReservePercent: {} });
    task.engine.pause = true;
    const open = task.live();
    if (open) await open.send('again');
    else task.say('again');
    await vi.waitFor(() => expect(task.prompts).toHaveLength(1));
    const { closes } = task.engine;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(task.live()?.isTurnRunning()).toBe(true);
    expect(task.engine.closes).toBe(closes);
    task.engine.release();
    await vi.waitFor(() => expect(task.live()?.isTurnRunning()).toBe(false));
  });
});
