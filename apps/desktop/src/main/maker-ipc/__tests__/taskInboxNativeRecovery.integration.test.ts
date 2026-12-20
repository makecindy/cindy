import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  ClaudeCodeAgent, CodexAgent, PiAgent, type AgentDeps, type AgentSessionHandle,
  type Logger,
} from '@cindy/maker-core';
import { expect, it, vi } from 'vitest';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import { getTaskInboxIngress, WAIT_WAKE_SOURCE } from '../../localDb/taskInboxIngress.js';
import { createTaskInboxWaitDispatcher } from '../taskInboxWaitDispatcher.js';
import { createSchedulerQueueBridge } from '../schedulerQueueBridge.js';
import { AgentInputCoordinator } from '../agent-input-coordinator.js';
import {
  awaitAgentInputQueueSnapshotPersistence, loadAgentInputQueueSnapshotState, saveAgentInputQueueSnapshot,
} from '../../localDb/agentInputQueueSnapshots.js';

const migrations = ['0183_task_inbox_ingress.sql', '0185_task_inbox_wait.sql', '0186_task_inbox_execution_terminals.sql']
  .map(name => readFileSync(new URL(`../../../../drizzle/${name}`, import.meta.url), 'utf8')).join('\n');
const log: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => log };
const repo = fileURLToPath(new URL('../../../../../../', import.meta.url));
const platform = `${process.platform}-${process.arch}`;
const exe = (name: string) => process.platform === 'win32' ? `${name}.exe` : name;
const cases = [
  ['pi', process.env.CINDY_TEST_PI_BINARY ?? path.join(repo, 'apps/pi-bin', platform, exe('pi'))],
  ['codex', process.env.CINDY_TEST_CODEX_BINARY ?? process.env.CINDY_CODEX_TEST_BINARY ??
    path.join(repo, 'apps/codex-package-bin', platform, 'bin', exe('codex'))],
  ['claude-code', process.env.CINDY_TEST_CLAUDE_BINARY ?? process.env.CINDY_CLAUDE_TEST_BINARY ??
    path.join(repo, 'apps/claude-code-bin', platform, exe('claude'))],
] as const;

function connect(file: string, initialize = false) {
  const sqlite = new Database(file);
  if (initialize) {
    sqlite.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER, status TEXT DEFAULT "active"); CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY REFERENCES sessions(id), payload TEXT NOT NULL, updated_at INTEGER NOT NULL);');
    sqlite.exec(migrations);
    sqlite.exec('CREATE TABLE messages (id TEXT, session_id TEXT, client_id TEXT, role TEXT, agent_meta TEXT, rewind_at INTEGER, created_at INTEGER, UNIQUE(session_id, client_id));');
  }
  const db = {
    drizzle: drizzle(sqlite),
    query: async (sql: string, params: unknown[] = []) => sqlite.prepare(sql).all(...params),
    queryOne: async (sql: string, params: unknown[] = []) => sqlite.prepare(sql).get(...params),
    exec: async (sql: string, params: unknown[] = [], beforeWrite?: () => void) => {
      beforeWrite?.();
      return sqlite.prepare(sql).run(...params);
    },
  } as unknown as DbClient;
  setCurrentDbClient(db, 'native-wait-test');
  return { sqlite, close() { clearCurrentDbClient(db); sqlite.close(); } };
}

function modelResponse(kind: typeof cases[number][0], model: string, answer: string) {
  const id = randomUUID();
  if (kind === 'codex') {
    const item = { type: 'message', role: 'assistant', id, status: 'completed',
      content: [{ type: 'output_text', text: answer, annotations: [] }] };
    return [
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id, object: 'response', status: 'completed', model,
        output: [item], usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 } } },
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
  }
  return [
    { type: 'message_start', message: { id, type: 'message', role: 'assistant', model,
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: answer } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

async function runTurn(handle: AgentSessionHandle, text: string) {
  const events = (async () => {
    let output = '';
    for await (const event of handle.events()) {
      if (event.type === 'error' && (event.data as { isTerminal?: boolean }).isTerminal !== false) {
        throw new Error(JSON.stringify(event.data));
      }
      if (event.type === 'text') output += (event.data as { text?: string }).text ?? '';
      if (event.type === 'done') return output;
    }
    throw new Error('Native stream closed before a terminal event');
  })();
  const [, output] = await Promise.all([handle.send({ type: 'user', content: text }, { throwOnStartFailure: true }), events]);
  return output;
}

for (const [kind, binaryPath] of cases) {
  it.skipIf(!existsSync(binaryPath)).each(['turn-end', 'restart'] as const)(`resumes ${kind} exactly once with a durable matched wait after %s`, async mode => {
    const root = await mkdtemp(path.join(tmpdir(), 'cindy-native-wait-'));
    const work = path.join(root, 'work');
    const home = path.join(root, 'home');
    await Promise.all([mkdir(work), mkdir(home)]);
    const file = path.join(root, 'task.db');
    let db = connect(file, true);
    const sessionId = 'wait-session';
    db.sqlite.prepare('INSERT INTO sessions(id) VALUES (?)').run(sessionId);
    const condition = { sessionId, waitId: 'wait-for-result', clearedAt: null, executorId: 'fixture-executor', eventType: 'finished' };
    const observation = { ...condition, eventId: 'result-1', result: 'NATIVE_WAIT_RESULT' };
    const requests: string[] = [];
    let firstRequestReached!: () => void;
    let releaseFirstRequest!: () => void;
    const firstRequest = new Promise<void>(resolve => { firstRequestReached = resolve; });
    const firstResponse = new Promise<void>(resolve => { releaseFirstRequest = resolve; });
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      if (req.method !== 'POST' || !(req.url?.endsWith('/responses') || req.url?.startsWith('/v1/messages')) || req.url?.includes('count_tokens')) {
        res.writeHead(404).end('{}');
        return;
      }
      const parsed = JSON.parse(body) as { model: string; stream?: boolean };
      requests.push(body);
      if (requests.length === 1) {
        firstRequestReached();
        await firstResponse;
      }
      const answer = body.includes(observation.result) ? 'RESUMED' : 'WAITING';
      if (parsed.stream === false && kind !== 'codex') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          id: randomUUID(), type: 'message', role: 'assistant', model: parsed.model, content: [{type: 'text', text: answer}],
          stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 },
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' }).end(modelResponse(kind, parsed.model, answer));
    });
    const locations = new Map<string, string>();
    const endpoint = await new Promise<string>(resolve => server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
    }));
    const auth = (env: Record<string, string>): AgentDeps['auth'] => ({
      getState: async () => ({ authenticated: true }), triggerLogin: async () => ({ authenticated: true }),
      logout: async () => {}, getAuthEnv: async () => env,
    });
    const common = { binaryPath: binaryPath!, logger: log };
    const model = kind === 'pi' ? 'pi-test-model' : kind === 'codex' ? 'codex/gpt-6.1-sol' : 'claude-sonnet-4-5-20250929';
    const createAgent = () => {
      if (kind === 'pi') return new PiAgent({
        ...common, auth: auth({ CINDY_PI_API_KEY: 'test-key' }),
        runtimeConfig: { endpoint },
        capabilityAdditions: { availableModels: [{ id: model, displayName: model, contextWindow: 200_000, efforts: [], defaultEffort: null }] },
        resolvePiAgentHome: () => home, resolvePiGatewayModelApi: () => 'anthropic-messages',
      });
      if (kind === 'claude-code') return new ClaudeCodeAgent({
        ...common, auth: auth({ ANTHROPIC_API_KEY: 'test-key', CLAUDE_CONFIG_DIR: home }),
        runtimeConfig: { endpoint, behaviorFlags: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1' } },
      });
      return new CodexAgent({
        ...common, runtimeConfig: {}, isolateCodexAccountSessions: true,
        auth: auth({ HOME: root, USERPROFILE: root, CODEX_HOME: home, OPENAI_API_KEY: '', CODEX_API_KEY: '', NO_PROXY: '127.0.0.1,localhost' }),
        recordCodexThreadLocation: async (id, _home, rollout) => { if (rollout) locations.set(id, rollout); },
        prepareCodexResumeSession: async id => locations.get(id),
        prepareCodexExtraSpawnConfig: async () => ({
          extraArgs: [
            '-c', 'model_provider="cindy_gateway"',
            ...['cindy_gateway', 'cindy_codex'].flatMap(id => ['-c', `model_providers.${id}={name="Fixture",base_url="${endpoint}/v1",wire_api="responses",requires_openai_auth=false,request_max_retries=0,supports_websockets=false}`]),
            '-c', 'check_for_update_on_startup=false', '-c', 'analytics.enabled=false',
            '-c', 'mcp_servers.cindy_memory={command="false",enabled=false}',
          ],
          extraEnv: {}, codexProxyActive: true, codexOpenAiWebSocketsEnabled: false,
          codexDefaultModelProviderId: 'cindy_gateway', codexCindyRemoteCompactionProviderId: 'cindy_codex',
        }),
      });
    };
    const options = { sessionId, model, workingDir: work, permissionMode: 'bypassPermissions' as const,
      providerId: 'xd', makerMemoryEnabled: false };
    let agent = createAgent();
    let handle: AgentSessionHandle | undefined;
    let dispatcher: ReturnType<typeof createTaskInboxWaitDispatcher> | undefined;
    let resumeCount = 0;
    let enqueueError: unknown;
    let resumedOutput: string | undefined;
    let running = false;
    let nativeId: string | undefined;
    let coordinator: AgentInputCoordinator | undefined;
    let resumedTurn: Promise<void> | undefined;
    const dispatcherOptions = {
      assertCurrent() {},
      captureBoundary: () => () => {},
      persist: awaitAgentInputQueueSnapshotPersistence,
      restoreArchived: async () => {},
      log,
    };
    const openDispatcher = () => {
      const accepted = new Map<string, () => void | Promise<void>>();
      const queue = new AgentInputCoordinator({
        isTurnRunning: () => running,
        isLiveTurnRunning: () => running,
        hasPendingInteraction: () => false,
        getAgentKind: () => kind,
        getSdkSessionId: async () => nativeId,
        steerToAgent: async () => { throw new Error('Unexpected steer'); },
        abortSession: async () => {},
        closeSessionForRebuild: async () => {},
        createUserMessage: async () => { throw new Error('Unexpected direct persistence'); },
        touchUserSend: async () => {},
        emitProjection: () => {},
        loadQueueSnapshot: loadAgentInputQueueSnapshotState,
        persistQueueSnapshot: saveAgentInputQueueSnapshot,
        awaitQueuePersistence: awaitAgentInputQueueSnapshotPersistence,
        onAcceptedQueuedMessage: async (_id, item) => { await accepted.get(item.clientId)?.(); },
        async sendToAgent(_sessionId, message, _opts, sendOpts) {
          try {
            expect(running).toBe(false);
            expect(typeof message === 'string' ? message : message.content).toContain(observation.result);
            if (!handle) handle = await agent.startSession({ ...options, resumeSessionId: nativeId });
            const row = sendOpts.persistUserMessage!;
            expect(row.clientId).toMatch(/^task-inbox:wait:/);
            row.onPersisting?.();
            db.sqlite.prepare("INSERT INTO messages(id,session_id,client_id,role,created_at) VALUES(?,?,?,'user',?)")
              .run(randomUUID(), sessionId, row.clientId, Date.now());
            await row.onPersisted?.();
            await sendOpts.beforeProviderStart?.();
            running = true;
            resumeCount++;
            resumedTurn = runTurn(handle, typeof message === 'string' ? message : String(message.content))
              .then(output => {
                resumedOutput = output;
                running = false;
                queue.onTurnEvent(sessionId, 'done');
              }).catch(error => {
                enqueueError = error;
                running = false;
                queue.onTurnEvent(sessionId, 'error', String(error));
              });
            return { kind: 'session-dispatch', source: 'native-test', dispatched: true };
          } catch (error) {
            enqueueError = error;
            throw error;
          }
        },
      });
      coordinator = queue;
      const bridge = createSchedulerQueueBridge({
        coordinator: queue,
        isSessionBusy: () => running,
        getSessionMeta: async () => ({}),
        getSessionRowSnapshot: async () => ({
          status: 'active', title: null, userSendAt: null, workingDir: work, workspaceKind: null, providerId: 'xd',
        }),
        createId: randomUUID,
        async enqueue(req) {
          req.assertDispatchCurrent?.();
          accepted.set(req.clientId, () => req.onAccepted());
          const item = {
            clientId: req.clientId, text: req.message, persistedContent: req.persistedContent,
            model, effort: 'medium', permissionMode: options.permissionMode, workingDir: work,
            chatMessage: {
              clientId: req.clientId, role: 'user' as const, content: req.persistedContent,
              isStreaming: false, createdAt: new Date().toISOString(),
            },
            createOpts: { ...options, agentKind: kind, userPrompt: '', displayReasoning: 'summarized' as const },
            origin: req.origin,
          };
          await queue.enqueueDurably(sessionId, item, () => true, undefined, { beforeEnqueue: req.assertDispatchCurrent });
        },
      });
      return createTaskInboxWaitDispatcher({ ...dispatcherOptions, enqueue: bridge.enqueuePrompt });
    };

    try {
      handle = await agent.startSession(options);
      running = true;
      const firstTurn = runTurn(handle, 'ORIGINAL_WAIT_REQUEST');
      void firstTurn.catch(() => {});
      await Promise.race([firstRequest, firstTurn.then(() => { throw new Error('First turn already ended'); })]);
      if (mode === 'turn-end') dispatcher = openDispatcher();
      const inbox = getTaskInboxIngress();
      await inbox.recordWaitObservation(observation);
      expect(await inbox.pendingWaitWakes()).toEqual([]);
      await inbox.declareWait(condition);
      const [wake] = await inbox.pendingWaitWakes();
      expect(wake.observation).toMatchObject({ eventId: observation.eventId });
      if (mode === 'turn-end') {
        await dispatcher!.scan();
        await vi.waitFor(() => expect(coordinator!.getProjection(sessionId).pendingQueue)
          .toMatchObject([{ clientId: wake.target.clientId }]), { timeout: 5_000 });
      }
      expect(resumeCount).toBe(0);
      expect(requests).toHaveLength(1);
      releaseFirstRequest();
      expect(await firstTurn).toContain('WAITING');
      nativeId = handle.id;
      expect(nativeId).not.toBe('<pending>');
      running = false;
      if (mode === 'restart') {
        await handle.close();
        handle = undefined;
        await agent.dispose();
        db.close();
        db = connect(file);
        agent = createAgent();
        dispatcher = openDispatcher();
      } else {
        coordinator!.onTurnEvent(sessionId, 'done');
      }
      await dispatcher!.scan();
      await vi.waitFor(async () => {
        if (enqueueError) throw enqueueError;
        expect(resumedOutput).toContain('RESUMED');
        expect((await getTaskInboxIngress().read(WAIT_WAKE_SOURCE, wake.row.messageId))?.phase).toBe('settled');
      }, { timeout: 30_000, interval: 50 });
      expect(handle?.id).toBe(nativeId);
      expect(resumeCount).toBe(1);
      expect(requests).toHaveLength(2);
      expect(requests[1]).toContain('ORIGINAL_WAIT_REQUEST');
      expect(requests[1]).toContain(observation.result);
      await getTaskInboxIngress().recordWaitObservation(observation);
      await dispatcher!.scan();
      expect(await getTaskInboxIngress().pendingWaitWakes()).toEqual([]);
      expect(resumeCount).toBe(1);
    } finally {
      releaseFirstRequest();
      dispatcher?.close();
      await resumedTurn;
      await handle?.close();
      await agent.dispose();
      db.close();
      await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 90_000);
}
