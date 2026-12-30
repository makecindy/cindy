import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHostPeerCollabRecovery } from './orcaPeerCollabRecovery.ts';
import { runOrcaPeerCollabTransaction } from '../../../desktop/src/main/localDb/worker/opHandlers/orcaPeerCollabTx.ts';
import { createOrcaPeerCollabStore } from '../../../desktop/src/main/localDb/orcaPeerCollabStore.ts';
import { createDbOrcaTeamResolvers, createOrcaPeerCollabHub } from '../../../desktop/src/main/maker-ipc/orcaPeerCollabHub.ts';
import { AgentInputCoordinator } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import {
  awaitAgentInputQueueSnapshotPersistence,
  getPersistedInputClientIds,
  loadAgentInputQueueSnapshotState,
  readPersistedInputReceiptStates,
  saveAgentInputQueueSnapshot,
} from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.ts';

test('createHostPeerCollabRecovery runs once after Desktop profile hold release without duplicating normal startup or touching DB when OFF', async () => {
  let held = true;
  let holdGen = 1;
  let scope = 'owner-1';
  let current = true;
  let enabled = true;
  let recoverCalls = 0;
  const warnings: string[] = [];

  const controller = createHostPeerCollabRecovery({
    isCurrent: () => current,
    scopeKey: () => scope,
    holdGeneration: () => holdGen,
    isHeld: () => held,
    isEnabled: () => enabled,
    recover: async () => {
      recoverCalls += 1;
    },
    logWarn: (message) => warnings.push(message),
  });

  assert.equal(await controller.runIfReady('startup'), false);
  assert.equal(recoverCalls, 0);

  held = false;
  assert.equal(await controller.runIfReady('release'), true);
  assert.equal(recoverCalls, 1);

  assert.equal(await controller.runIfReady('release'), false);
  assert.equal(await controller.runIfReady('startup'), false);
  assert.equal(recoverCalls, 1);

  held = true;
  holdGen = 2;
  assert.equal(await controller.runIfReady('release'), false);
  assert.equal(recoverCalls, 1);

  held = false;
  assert.equal(await controller.runIfReady('release'), true);
  assert.equal(recoverCalls, 2);

  scope = 'owner-2';
  assert.equal(await controller.runIfReady('startup'), true);
  assert.equal(recoverCalls, 3);

  controller.reset();
  enabled = false;
  assert.equal(await controller.runIfReady('startup'), false);
  assert.equal(await controller.runIfReady('release'), false);
  assert.equal(recoverCalls, 3);

  enabled = true;
  current = false;
  assert.equal(await controller.runIfReady('release'), false);
  assert.equal(recoverCalls, 3);
  assert.deepEqual(warnings, []);
});

test('Host Desktop-occupancy release triggers peer collab recovery once, preserves user pause, and performs zero new-table ops when flag is OFF', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-takeover-'));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: dir,
    ownerId: 'takeover-owner',
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH?.trim() || layout.sqliteVecPath,
  });
  const client = createDbClientForHandle({
    db: opened.db,
    drizzle: opened.drizzle,
    dispose: async () => {
      opened.db.close();
    },
  });
  setCurrentDbClient(client, 'takeover-owner');

  const now = Date.now();
  const seedSession = (id: string, role: 'lead' | 'worker') => {
    opened.db
      .prepare(
        `INSERT INTO sessions
          (id, title, working_dir, model, effort, permission_mode, status, agent_kind, source, workspace_kind, orca_role, created_at, updated_at)
         VALUES (?, ?, '/tmp/takeover', 'claude-sonnet-4-6', 'medium', 'default', 'active', 'cc', 'host', 'project', ?, ?, ?)`,
      )
      .run(id, id, role, now, now);
  };
  seedSession('lead-tk', 'lead');
  seedSession('w-tk-a', 'worker');
  seedSession('w-tk-b', 'worker');
  opened.db
    .prepare(`INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at) VALUES ('team-tk', 'lead-tk', 'active', ?, ?)`)
    .run(now, now);
  opened.db
    .prepare(
      `INSERT INTO orca_workers (id, team_id, session_id, status, label, role, created_at, updated_at)
       VALUES ('wk-a', 'team-tk', 'w-tk-a', 'idle', 'Alpha', 'Alpha', ?, ?),
              ('wk-b', 'team-tk', 'w-tk-b', 'idle', 'Beta', 'Beta', ?, ?)`,
    )
    .run(now, now, now, now);

  const txActions: string[] = [];
  const store = createOrcaPeerCollabStore(async (txArgs) => {
    txActions.push(txArgs.action);
    return runOrcaPeerCollabTransaction(opened.db, txArgs);
  });

  const delivered: Array<{ sid: string; clientId: string; text: string }> = [];
  const busy = new Set<string>(['w-tk-b']);
  const coordinator = new AgentInputCoordinator({
    isOrcaPeerCollabEnabled: () => enabled,
    isTurnRunning: (sid) => busy.has(sid),
    hasPendingInteraction: () => false,
    getSdkSessionId: async (sid) => `sdk-${sid}`,
    getAgentKind: () => 'claude-code',
    closeSessionForRebuild: async () => undefined,
    emitProjection: () => undefined,
    sendToAgent: async (sid, text, _createOpts, opts) => {
      const cid = opts.persistUserMessage?.clientId ?? 'unknown';
      delivered.push({ sid, clientId: cid, text: String(text) });
      opened.db
        .prepare(
          `INSERT OR IGNORE INTO messages (id, session_id, client_id, role, content, created_at)
           VALUES (?, ?, ?, 'user', ?, ?)`,
        )
        .run(`msg_${cid}_${Math.random().toString(36).slice(2, 8)}`, sid, cid, String(text), Date.now());
      await opts.persistUserMessage?.onPersisted?.();
      return { kind: 'session-dispatch', dispatched: true, source: 'test' };
    },
    steerToAgent: async () => {
      throw new Error('steer unused in recovery test');
    },
    createUserMessage: async (sid, msg) => {
      const cid = typeof msg.clientId === 'string' ? msg.clientId : `u_${Math.random().toString(36).slice(2, 8)}`;
      opened.db
        .prepare(
          `INSERT OR IGNORE INTO messages (id, session_id, client_id, role, content, created_at)
           VALUES (?, ?, ?, 'user', ?, ?)`,
        )
        .run(`msg_${cid}_${Math.random().toString(36).slice(2, 8)}`, sid, cid, String(msg.content), Date.now());
      return { id: cid } as never;
    },
    touchUserSend: async () => undefined,
    abortSession: async () => undefined,
    loadQueueSnapshot: loadAgentInputQueueSnapshotState,
    persistQueueSnapshot: async (sid, items, orcaReportsStopped, queuePausedByUser) => {
      await saveAgentInputQueueSnapshot(sid, items, orcaReportsStopped, queuePausedByUser);
    },
    awaitQueuePersistence: awaitAgentInputQueueSnapshotPersistence,
    getPersistedClientIds: getPersistedInputClientIds,
    readPersistedInputReceipts: readPersistedInputReceiptStates,
  });

  await saveAgentInputQueueSnapshot(
    'w-tk-a',
    [{
      clientId: 'user-paused-work',
      text: 'Paused item A',
      persistedContent: 'Paused item A',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      permissionMode: 'default',
      workingDir: '/tmp/takeover',
      chatMessage: {
        clientId: 'user-paused-work',
        role: 'user',
        content: 'Paused item A',
        createdAt: new Date(now).toISOString(),
      },
      createOpts: {
        agentKind: 'claude-code',
        workingDir: '/tmp/takeover',
        model: 'claude-sonnet-4-6',
        permissionMode: 'default',
      },
      held: true,
    }],
    false,
    true,
  );

  let enabled = false;
  const hub = createOrcaPeerCollabHub({
    isEnabled: () => enabled,
    store,
    ...createDbOrcaTeamResolvers(),
    getCoordinator: () => coordinator,
    dispatchPeerMessage: async (params) => {
      await coordinator.ensureQueueRestored(params.targetSessionId);
      await coordinator.enqueueDurably(
        params.targetSessionId,
        {
          clientId: params.messageId,
          text: params.body,
          persistedContent: params.body,
          model: 'claude-sonnet-4-6',
          effort: 'medium',
          permissionMode: 'default',
          workingDir: '/tmp/takeover',
          chatMessage: {
            clientId: params.messageId,
            role: 'user',
            content: params.body,
            createdAt: new Date(now).toISOString(),
          },
          createOpts: {
            agentKind: 'claude-code',
            workingDir: '/tmp/takeover',
            model: 'claude-sonnet-4-6',
            permissionMode: 'default',
          },
          origin: {
            kind: 'orca',
            senderLabel: params.senderLabel,
            senderSessionId: params.senderSessionId,
            displayText: params.body,
          },
          orcaPeerDelivery: {
            peerRole: 'peer',
            messageKind: params.messageKind,
            expectsReply: params.expectsReply,
            linkEpoch: params.linkEpoch,
            teamMessageId: params.messageId,
            teamMessageRevision: 1,
          },
        },
        () => true,
      );
      return {
        ok: true,
        mode: 'queued',
        clientId: params.messageId,
        dispatchOutcome: { kind: 'session-dispatch', source: 'test', dispatched: true, wakeKind: 'queued' },
      };
    },
    dispatchHostNotice: async (params) => {
      delivered.push({ sid: params.targetSessionId, clientId: params.clientId, text: params.agentText });
      opened.db
        .prepare(
          `INSERT OR IGNORE INTO messages (id, session_id, client_id, role, content, created_at)
           VALUES (?, ?, ?, 'user', ?, ?)`,
        )
        .run(`msg_notice_${Math.random().toString(36).slice(2, 8)}`, params.targetSessionId, params.clientId, params.rawContent, Date.now());
      return {
        ok: true,
        mode: 'dispatched',
        clientId: params.clientId,
        dispatchOutcome: { kind: 'session-dispatch', source: 'test', dispatched: true },
      };
    },
    isSessionWorking: () => false,
    resumeWorkerQueueForRecovery: (sid) => coordinator.resumeRestoredQueueForStartup(sid),
  });

  let heldByDesktop = true;
  let holdGen = 1;
  const controller = createHostPeerCollabRecovery({
    isCurrent: () => true,
    scopeKey: () => 'takeover-owner',
    holdGeneration: () => holdGen,
    isHeld: () => heldByDesktop,
    isEnabled: () => hub.isEnabled(),
    recover: () => hub.recoverPeerCollabOnStartup(),
    logWarn: () => {},
  });

  try {
    assert.equal(await controller.runIfReady('startup'), false);
    heldByDesktop = false;
    assert.equal(await controller.runIfReady('release'), false);
    assert.equal(txActions.length, 0);

    enabled = true;
    await hub.setTeamLinks({
      teamId: 'team-tk',
      actor: 'lead',
      changes: [{ memberASessionId: 'w-tk-a', memberBSessionId: 'w-tk-b', action: 'connect' }],
    });
    const sent = await hub.sendPeerMessage({
      senderSessionId: 'w-tk-a',
      recipientSessionId: 'w-tk-b',
      requestId: 'tk-req-1',
      body: 'Pending before desktop disconnect',
    });
    assert.equal(sent.ok, true);
    await hub.setTeamLinks({
      teamId: 'team-tk',
      actor: 'lead',
      changes: [{ memberASessionId: 'w-tk-a', memberBSessionId: 'w-tk-b', action: 'disconnect' }],
    });
    opened.db.prepare(`UPDATE orca_team_messages SET void_notified_at = NULL WHERE id = ?`).run(sent.message.id);
    opened.db.prepare(`DELETE FROM messages WHERE session_id = 'w-tk-a' AND client_id = ?`).run(`orca-peer-void:${sent.message.id}`);
    delivered.length = 0;

    const hubAfterTakeover = createOrcaPeerCollabHub({
      isEnabled: () => enabled,
      store,
      ...createDbOrcaTeamResolvers(),
      getCoordinator: () => coordinator,
      dispatchPeerMessage: async () => ({
        ok: true,
        mode: 'queued',
        clientId: 'stub',
        dispatchOutcome: { kind: 'session-dispatch', source: 'test', dispatched: true, wakeKind: 'queued' },
      }),
      dispatchHostNotice: async (params) => {
        delivered.push({ sid: params.targetSessionId, clientId: params.clientId, text: params.agentText });
        opened.db
          .prepare(
            `INSERT OR IGNORE INTO messages (id, session_id, client_id, role, content, created_at)
             VALUES (?, ?, ?, 'user', ?, ?)`,
          )
          .run(`msg_notice_${Math.random().toString(36).slice(2, 8)}`, params.targetSessionId, params.clientId, params.rawContent, Date.now());
        return {
          ok: true,
          mode: 'dispatched',
          clientId: params.clientId,
          dispatchOutcome: { kind: 'session-dispatch', source: 'test', dispatched: true },
        };
      },
      isSessionWorking: () => false,
      resumeWorkerQueueForRecovery: (sid) => coordinator.resumeRestoredQueueForStartup(sid),
    });
    const controllerAfterTakeover = createHostPeerCollabRecovery({
      isCurrent: () => true,
      scopeKey: () => 'takeover-owner',
      holdGeneration: () => holdGen,
      isHeld: () => heldByDesktop,
      isEnabled: () => hubAfterTakeover.isEnabled(),
      recover: () => hubAfterTakeover.recoverPeerCollabOnStartup(),
      logWarn: () => {},
    });

    heldByDesktop = true;
    holdGen = 2;
    assert.equal(await controllerAfterTakeover.runIfReady('startup'), false);
    assert.equal(delivered.length, 0);

    heldByDesktop = false;
    assert.equal(await controllerAfterTakeover.runIfReady('release'), true);
    assert.equal(
      delivered.filter((entry) => entry.sid === 'w-tk-a' && entry.clientId === `orca-peer-void:${sent.message.id}`).length,
      1,
    );
    const snapA = coordinator.getQueueControlSnapshot('w-tk-a');
    assert.equal(coordinator.isQueuePaused('w-tk-a'), true);
    assert.equal(snapA.pendingQueue.length, 1);
    assert.equal(snapA.pendingQueue[0]?.clientId, 'user-paused-work');
    assert.equal(snapA.pendingQueue[0]?.held, true);

    assert.equal(await controllerAfterTakeover.runIfReady('release'), false);
    assert.equal(
      delivered.filter((entry) => entry.sid === 'w-tk-a' && entry.clientId === `orca-peer-void:${sent.message.id}`).length,
      1,
    );
  } finally {
    clearCurrentDbClient();
    opened.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
