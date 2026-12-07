/**
 * #14826: production coordinator -> send transaction -> local project context,
 * with real Desktop admission and an in-memory SQLite queue. Previous transaction
 * fixtures replaced bootstrap and could not expose ambient sender authorization.
 * Minimum: queue while busy, roll the sender input, then recover the target cwd.
 * Unit tier: no Electron, provider, real account, filesystem or migrations.
 */
import { afterEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { setCurrentDbClient, clearCurrentDbClient } from '../../localDb/client/current.js';
import { saveAgentInputQueueSnapshot, awaitAgentInputQueueSnapshotPersistence, loadAgentInputQueueSnapshot } from '../../localDb/agentInputQueueSnapshots.js';
import { withLocalProjectContext } from '../../mcp-integrations/localProjectContext.js';
import { createDesktopTaskActionAuthorizer } from '../taskActionHost.js';
import { assertTaskActionCurrent, bindTaskActionInput } from '../taskActionAuthorization.js';
import { AgentInputCoordinator, type AgentInputCoordinatorDeps } from '../agent-input-coordinator.js';
import { createMakerSendTransaction, type MakerSendTransactionDeps, type MakerSendTransactionSession } from '../makerSendTransaction.js';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';

const owner = vi.hoisted(() => ({ generation: 1, pending: false }));
vi.mock('../../appSessionState.js', () => ({
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'test-owner', ownerGeneration: owner.generation }),
  isAppSessionBoundaryPending: () => owner.pending,
}));

afterEach(() => { clearCurrentDbClient(); owner.generation = 1; owner.pending = false; });

const cases = [
  ...(['source-only', 'cleared', 'deleted', 'bot-paused', 'archived', 'account', 'project-owner', 'project-boundary', 'late-clear'] as const)
    .map(change => ({ change, startup: 'workdir' as const })),
  { change: 'source-only', startup: 'lazy' },
  { change: 'source-only', startup: 'orca' },
] as const;
it.each(cases)(
  'isolates $startup bootstrap while preserving $change checks', async ({ change, startup }) => {
    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, status TEXT, cleared_at INTEGER, remote_host_id TEXT);
      CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, status TEXT);
      CREATE TABLE bot_session_links (session_id TEXT, bot_id TEXT, role TEXT, archived_at INTEGER);
      CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER);
      CREATE TABLE messages (id TEXT, session_id TEXT, client_id TEXT, role TEXT, rewind_at INTEGER, created_at INTEGER);
      INSERT INTO sessions VALUES ('sender', 'bot', 'active', NULL, NULL), ('target', 'user', 'active', NULL, NULL);
      INSERT INTO bot_profiles VALUES ('bot', 'active');
      INSERT INTO bot_session_links VALUES ('sender', 'bot', 'canonical', NULL);
    `);
    const client = { drizzle: drizzle(sqlite) } as unknown as DbClient;
    setCurrentDbClient(client, 'test-owner');
    let inputKey = 'input-1';
    let busy = true;
    let live: MakerSendTransactionSession | undefined;
    const sent: string[] = [];
    const runtime = (workDir: string): MakerSendTransactionSession => ({
      id: 'target', instanceId: workDir, agentKind: 'codex', remoteHostId: null, workDir,
      isTurnRunning: () => busy,
      send: vi.fn<MakerSendTransactionSession['send']>(async (message, options) => {
        await options?.beforeProviderStart?.();
        await options?.onAccepted?.();
        options?.onDispatching?.();
        sent.push(JSON.stringify(message));
        return { accepted: true };
      }),
    });
    live = runtime('/original');
    const projectRead = vi.fn();
    const bootstrap = vi.fn<MakerSendTransactionDeps['bootstrapSession']>(async opts => {
      const result = await withLocalProjectContext('target', async context => {
        projectRead();
        if (change === 'project-owner') owner.generation++;
        if (change === 'project-boundary') owner.pending = true;
        context.assertCurrent();
        return { ok: true as const };
      });
      if (!result.ok) throw new Error(result.message);
      if (change === 'late-clear') sqlite.exec("UPDATE sessions SET cleared_at = 1 WHERE id = 'sender'");
      live = runtime(opts.workingDir!);
      return { session: live, didInjectOrcaInstructions: false, didInjectProjectContext: true };
    });
    const deps: MakerSendTransactionDeps = {
      getResolvedMainLocale: () => 'en', getMainClassicalStyle: () => 'plain',
      readMcpAppModelContext: async () => ({ text: '', consume: () => {}, assertCurrent: async () => {} }),
      getSession: () => live, closeSession: async () => {}, closeSessionIfCurrent: async () => {},
      preflightBotRuntimeResources: async () => {}, getSessionMeta: async () => ({}),
      ensureRemoteReadyForSessionStart: async () => {}, checkWorkDirExists: async () => true,
      resolveRecoveredWorkingDir: () => startup === 'workdir' ? '/recovered' : '/original',
      statDirectory: async () => ({ isDirectory: () => true }), isOrcaMcpHydrated: () => startup !== 'orca',
      buildCreateOptsWithStderr: opts => opts, synthesizeOrcaVendorOptionsFromDb: async () => startup === 'orca',
      readSessionExtraDirsFromDb: async () => [], readSessionWorkingDirFromDb: async () => '/original',
      readWorkingDirectoryRecoveryCreateOpts: async () => ({ agentKind: 'codex', model: 'model', workingDir: '/recovered' }),
      withRehydrateCloseSuppressed: async (_id, run) => run(), bootstrapSession: bootstrap,
      markOrcaRoleIfNeeded: async () => {}, broadcastSessionCreated: () => {},
      prepareSendUserMessage: async (_id, message) => message as string,
      createDbMessage: vi.fn(async () => {}), previewUserPrompt: () => {},
      dispatchUserPromptPreview: () => {}, commitUserPromptPreview: () => {}, rollbackUserPromptPreview: () => {},
      isSessionRunningError: () => false, log: { info: () => {}, warn: () => {} },
    };
    const transaction = createMakerSendTransaction(deps);
    let finish!: () => void;
    const finished = new Promise<void>(resolve => { finish = resolve; });
    const outcomes: unknown[] = [];
    const coordinator = new AgentInputCoordinator({
      sendToAgent: async (...args) => {
        const result = await transaction.sendToAgentAccepted(...args);
        outcomes.push(result);
        return result.outcome;
      },
      steerToAgent: async () => {}, abortSession: async () => {}, isTurnRunning: () => busy,
      isLiveTurnRunning: () => busy, hasPendingInteraction: () => false, getAgentKind: () => 'codex',
      getSdkSessionId: async () => 'native-history',
      createUserMessage: vi.fn<AgentInputCoordinatorDeps['createUserMessage']>(),
      touchUserSend: vi.fn<AgentInputCoordinatorDeps['touchUserSend']>(),
      emitProjection: projection => { if (projection.error) finish(); },
      onDispatchedUserTurn: () => { finish(); },
      onDiscardedQueuedMessage: () => { finish(); },
      persistQueueSnapshot: saveAgentInputQueueSnapshot,
    });
    const authorize = createDesktopTaskActionAuthorizer({
      input: () => ({ key: inputKey, ownerInput: true, boundary: 'sender-runtime' }),
      getSession: () => undefined, confirm: async () => { throw new Error('unexpected consent'); },
    });
    await coordinator.ensureQueueRestored('target');
    const decision = await authorize({ sessionId: 'sender', server: 'cindy_helper', tool: 'send_to_session',
      args: { target_session_id: 'target', message: 'approved' } });
    if (!decision.ok || !decision.run) throw new Error('missing admission');
    const item: AgentInputQueuedMessage = {
      clientId: 'approved-message', text: 'approved', persistedContent: 'approved', model: 'model', effort: '',
      permissionMode: 'ask', workingDir: '/original',
      chatMessage: { clientId: 'approved-message', role: 'user', content: 'approved' },
      createOpts: { agentKind: 'codex', model: 'model', workingDir: '/original', ...(startup === 'orca' ? { orcaRole: 'lead' } : {}) },
      origin: { kind: 'session', senderSessionId: 'sender', displayText: 'approved' },
    };
    try {
      await decision.run(async () => {
        bindTaskActionInput('target', item);
        coordinator.enqueue('target', item);
        await awaitAgentInputQueueSnapshotPersistence('target');
        expect((await loadAgentInputQueueSnapshot('target')).map(row => row.clientId)).toEqual(['approved-message']);
        inputKey = 'input-2';
        await expect(assertTaskActionCurrent()).rejects.toThrow('AUTHORIZATION_EXPIRED');
        if (change === 'cleared') sqlite.exec("UPDATE sessions SET cleared_at = 1 WHERE id = 'sender'");
        if (change === 'deleted') sqlite.exec("UPDATE sessions SET status = 'deleted' WHERE id = 'sender'");
        if (change === 'bot-paused') sqlite.exec("UPDATE bot_profiles SET status = 'paused'");
        if (change === 'archived') sqlite.exec('UPDATE bot_session_links SET archived_at = 1');
        if (change === 'account') setCurrentDbClient({ ...client }, 'other-owner');
        if (startup === 'lazy') live = undefined;
        busy = false;
        coordinator.resume('target');
        await finished;
        // The receiving runtime's isolated work must not clear the outer action.
        await expect(assertTaskActionCurrent()).rejects.toThrow(
          change === 'project-boundary' ? 'HOST_NOT_READY' : 'AUTHORIZATION_EXPIRED',
        );
      });
      await awaitAgentInputQueueSnapshotPersistence('target');
      if (change === 'source-only') {
        expect(outcomes, JSON.stringify(outcomes)).toMatchObject([{ accepted: true }]);
        expect(sent).toHaveLength(1);
        expect(projectRead).toHaveBeenCalledOnce();
        expect(coordinator.getProjection('target').pendingQueue).toHaveLength(0);
        expect(await loadAgentInputQueueSnapshot('target')).toHaveLength(0);
      } else {
        expect(sent).toHaveLength(0);
        if (change === 'project-owner' || change === 'project-boundary') {
          expect(projectRead).toHaveBeenCalledOnce();
          expect(outcomes).toMatchObject([{ accepted: false, outcome: { code: 'REHYDRATE_FAILED' } }]);
          expect(coordinator.getProjection('target').pendingQueue.map(row => row.clientId)).toEqual(['approved-message']);
        }
        if (!['project-owner', 'project-boundary', 'late-clear'].includes(change)) expect(bootstrap).not.toHaveBeenCalled();
      }
    } finally {
      await awaitAgentInputQueueSnapshotPersistence('target');
      clearCurrentDbClient();
      sqlite.close();
    }
  },
);
