import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { CodexAgent, Maker, type Session } from '@cindy/maker-core';
import { TURN_OUTCOME_UNKNOWN_MESSAGE, TURN_OUTCOME_UNKNOWN_REASON } from '@cindy/maker-shared/error-redaction';
import { CONTINUE_AFTER_ERROR_PROMPT } from '@cindy/maker-shared/synthetic-trigger';
import { AppServerClient } from '../../../../../../packages/maker-core/src/agents/codex/app-server/client';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { AgentInputCoordinator } from '../agent-input-coordinator.js';
import { createMakerSendTransaction, type MakerSendTransactionDeps } from '../makerSendTransaction.js';
import { readTerminalTurnErrorSignals } from '../terminalTurnErrorSignals.js';
import { createInputRetryHarness } from './inputEnqueueHarness.js';

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), getLocale: () => 'en', getVersion: () => '0.0.0', isPackaged: false, on: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

const SESSION_ID = 'desktop-unknown-outcome';
const ORIGINAL = 'ORIGINAL_REQUEST';
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

const FAKE_CODEX = `const fs = require('fs'), path = require('path'), Module = require('module');
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = (request, ...rest) =>
  path.basename(request) === 'app-server' ? path.join(__dirname, 'entry.cjs') : resolveFilename(request, ...rest);
const ledger = path.join(__dirname, 'ledger.jsonl');
const mode = fs.readFileSync(path.join(__dirname, 'mode'), 'utf8');
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
let thread = 0;
require('readline').createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.id === undefined || !request.method) return;
  const reply = result => send({ id: request.id, result });
  if (request.method === 'initialize') return reply({ userAgent: 'fake', codexHome: __dirname, platformOs: 'macos', defaultModel: 'gpt-5.4' });
  if (request.method === 'thread/start' || request.method === 'thread/resume') {
    const id = request.params.threadId || '0199ae4e-d6b0-7755-a755-66754cd7a84' + thread++;
    return reply({ thread: { id }, model: 'gpt-5.4', modelProvider: 'openai', cwd: '/tmp' });
  }
  if (request.method === 'turn/interrupt' && mode === 'started') return process.exit(0);
  if (request.method !== 'turn/start') return reply({});
  const first = !fs.existsSync(ledger);
  fs.appendFileSync(ledger, JSON.stringify(request.params.input) + '\\n');
  if (first && mode === 'exit') return process.exit(0);
  if (first && mode === 'started') return send({ method: 'turn/started', params: { threadId: request.params.threadId, turn: { id: 'turn-1', status: 'inProgress' } } });
  if (first) return;
  const threadId = request.params.threadId, turn = { id: 'turn-2', status: 'inProgress' };
  reply({ turn });
  send({ method: 'turn/started', params: { threadId, turn } });
  setTimeout(() => send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } }), 10);
});
`;

function createDesktop(mode: 'timeout' | 'exit' | 'started') {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-desktop-unknown-outcome-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const fakeCodexPath = path.join(root, 'codex.cjs');
  writeFileSync(fakeCodexPath, FAKE_CODEX);
  writeFileSync(path.join(root, 'entry.cjs'), '');
  const fakeCodexEnv = { NODE_OPTIONS: `--require ${JSON.stringify(fakeCodexPath.replaceAll('\\', '/'))}` };
  writeFileSync(path.join(root, 'mode'), mode);
  const request = AppServerClient.prototype.request;
  vi.spyOn(AppServerClient.prototype, 'request').mockImplementation(function (this: AppServerClient, method, params, opts) {
    return request.call(this, method, params, method === 'turn/start' ? { ...opts, timeoutMs: 400 } : opts);
  });
  const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
  const authenticated = async () => ({ authenticated: true });
  const agent = new CodexAgent({
    auth: { getState: authenticated, triggerLogin: authenticated, async logout() {}, async getAuthEnv() { return fakeCodexEnv; } },
    runtimeConfig: {}, binaryPath: process.execPath, logger,
  } as unknown as ConstructorParameters<typeof CodexAgent>[0]);
  cleanups.push(() => agent.dispose());
  const rows = new Map<string, Record<string, unknown>>();
  const storage = {
    async create(row: { id: string }) { rows.set(row.id, { ...row }); return rows.get(row.id); },
    async get(id: string) { return rows.get(id) ?? null; },
    async list() { return [...rows.values()]; },
    async update(id: string, patch: object) { rows.set(id, { ...rows.get(id), ...patch }); return rows.get(id); },
    async compareAndClearSdkSessionId() { return false; },
    async delete(id: string) { rows.delete(id); },
  };
  const maker = new Maker({ agents: { codex: agent }, storage, logger } as unknown as ConstructorParameters<typeof Maker>[0]);
  const persistTerminalSendError = vi.fn();
  const terminalErrors: unknown[] = [];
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
  const coordinator: AgentInputCoordinator = new AgentInputCoordinator({
    closeSessionForRebuild: async () => {},
    sendToAgent: async (id, message, opts, sendOpts) =>
      (await transaction.sendToAgentAccepted(id, message, opts, sendOpts)).outcome,
    isTurnRunning: id => maker.getSession(id)?.isTurnRunning() === true,
    getTurnGeneration: id => maker.getSession(id)?.getTurnGeneration() ?? null,
    getTurnSessionIdentity: id => maker.getSession(id) ?? null,
    hasPendingInteraction: () => false,
    getAgentKind: () => 'codex',
    getSdkSessionId: async () => undefined,
    emitProjection: () => {},
    touchUserSend: async () => {},
    steerToAgent: vi.fn(),
    abortSession: vi.fn(),
    createUserMessage: vi.fn(),
    persistTerminalSendError,
  });
  function wire(session: Session) {
    session.onEvent(event => {
      const meta = { sessionTurnGeneration: event.sessionTurnGeneration, sessionInstanceId: event.sessionInstanceId };
      if (event.type === 'done') coordinator.onTurnEvent(session.id, 'done', undefined, undefined, meta);
      if (event.type !== 'error') return;
      const { message, signals } = readTerminalTurnErrorSignals(event, event, {});
      terminalErrors.push([message, signals?.reason]);
      coordinator.onTurnEvent(session.id, 'error', message, signals, meta);
    });
  }
  const ledger = path.join(root, 'ledger.jsonl');
  return {
    coordinator,
    persistTerminalSendError,
    terminalErrors,
    isTurnRunning: () => maker.getSession(SESSION_ID)?.isTurnRunning() === true,
    root,
    requests: () => existsSync(ledger) ? readFileSync(ledger, 'utf8').split('\n').filter(Boolean) : [],
  };
}

function input(clientId: string, text: string, workingDir: string): AgentInputQueuedMessage {
  const options = { model: 'gpt-5.4', effort: 'medium', permissionMode: 'default', workingDir } as const;
  return {
    clientId, text, persistedContent: text, ...options,
    chatMessage: { clientId, role: 'user', content: text, createdAt: new Date(0).toISOString() },
    createOpts: { agentKind: 'codex', ...options },
  } as AgentInputQueuedMessage;
}

it.each([
  ['timeout', 'none'], ['timeout', 'retry'], ['timeout', 'continue'], ['timeout', 'copy'],
  ['exit', 'none'], ['exit', 'retry'], ['exit', 'continue'], ['exit', 'copy'],
  ['started', 'none'], ['started', 'retry'], ['started', 'continue'], ['started', 'copy'],
] as const)('desktop keeps a written Codex turn at one execution: %s, %s', async (failure, action) => {
  const desktop = createDesktop(failure);
  const projection = () => desktop.coordinator.getProjection(SESSION_ID);
  // real-wait: 真实子进程和队列要有机会做出多余的重发，才能证明没有发生
  const settle = () => new Promise(resolve => setTimeout(resolve, 150));
  desktop.coordinator.enqueue(SESSION_ID, input('original', ORIGINAL, desktop.root));
  await vi.waitFor(() => expect(projection().error).toBe(TURN_OUTCOME_UNKNOWN_MESSAGE), { timeout: 10_000 });
  await settle();
  expect(projection()).toMatchObject({
    errorReason: TURN_OUTCOME_UNKNOWN_REASON, errorRetryText: null, tailRecovery: { action: 'dismiss' },
  });
  expect(desktop.isTurnRunning()).toBe(false);
  expect(desktop.terminalErrors).toEqual([[TURN_OUTCOME_UNKNOWN_MESSAGE, TURN_OUTCOME_UNKNOWN_REASON]]);
  expect(desktop.persistTerminalSendError).not.toHaveBeenCalled();

  if (action === 'retry') await createInputRetryHarness(desktop.coordinator)(SESSION_ID, undefined);
  if (action === 'continue') desktop.coordinator.enqueue(SESSION_ID, input('continue', CONTINUE_AFTER_ERROR_PROMPT, desktop.root));
  if (action === 'copy') {
    desktop.coordinator.enqueue(SESSION_ID, input('copy', `COPIED ${ORIGINAL}`, desktop.root));
    await vi.waitFor(() => expect(desktop.requests()).toHaveLength(2), { timeout: 10_000 });
  }
  await settle();

  expect(desktop.requests()).toHaveLength(action === 'copy' ? 2 : 1);
  for (const request of desktop.requests()) expect(request.split(ORIGINAL)).toHaveLength(2);
  expect(projection().error).toBe(action === 'copy' ? null : TURN_OUTCOME_UNKNOWN_MESSAGE);
}, 20_000);
