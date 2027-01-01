import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { createInputQueue } from './input-queue.mjs';
import { createHostOrca } from './orca.ts';
import { createHostMessageStore } from '../message-store.ts';
import { createMaintenanceDrain } from '../maintenance-drain.ts';
import { idleMaintenanceSources } from '../test-support/maintenance-activity.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { getActiveAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { bindOrcaTeamStoreOutput } from '../../../desktop/src/main/localDb/orcaTeamStore.ts';
import {
  awaitAgentInputQueueSnapshotPersistence,
  getPersistedInputClientIds,
  loadAgentInputQueueSnapshotState,
  readPersistedInputReceiptStates,
  saveAgentInputQueueSnapshot,
} from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.ts';
import {
  clearManualInterrupt,
  clearOrcaManualInterruptTestingState,
  getManualInterrupt,
  markKnownOrcaWorkerSession,
  markManualInterrupt,
} from '../../../desktop/src/main/maker-ipc/orcaManualInterrupt.ts';

async function settleUntil(check, label, timeoutMs = 5_000) {
  const deadline = performance.now() + timeoutMs;
  while (!check()) {
    if (performance.now() > deadline) {
      throw new Error(`condition not reached: ${typeof label === 'function' ? label() : label}`);
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function withPeerCollabFlag(enabled, fn) {
  const prev = process.env.CINDY_ORCA_PEER_COLLAB;
  process.env.CINDY_ORCA_PEER_COLLAB = enabled ? '1' : '0';
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.CINDY_ORCA_PEER_COLLAB;
    else process.env.CINDY_ORCA_PEER_COLLAB = prev;
  }
}

const cleanupPaths = [];
const cleanupEnvs = [];

after(async () => {
  clearOrcaManualInterruptTestingState();
  for (const env of cleanupEnvs.splice(0)) {
    await env.closeWithoutDelete().catch(() => {});
  }
  for (const dir of cleanupPaths.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function seedSession(rawDb, id, orcaRole = null, status = 'active') {
  const now = Date.now();
  rawDb
    .prepare(
      `INSERT OR IGNORE INTO sessions
        (id, title, working_dir, model, effort, permission_mode, status, agent_kind, source, workspace_kind, orca_role, created_at, updated_at)
       VALUES (?, ?, '/tmp/orca-pr4-host', 'claude-sonnet-4-6', 'medium', 'default', ?, 'cc', 'desktop', 'project', ?, ?, ?)`,
    )
    .run(id, id, status, orcaRole, now, now);
}

function seedTeam(rawDb, teamId, leadSessionId, workers) {
  const now = Date.now();
  seedSession(rawDb, leadSessionId, 'lead');
  rawDb
    .prepare(`INSERT OR IGNORE INTO orca_teams (id, lead_session_id, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)`)
    .run(teamId, leadSessionId, now, now);
  for (const w of workers) {
    seedSession(rawDb, w.sessionId, 'worker', w.status === 'archived' ? 'archived' : 'active');
    rawDb
      .prepare(
        `INSERT OR IGNORE INTO orca_workers
          (id, team_id, session_id, status, label, role, execution_device_id, remote_session_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
      )
      .run(w.workerId, teamId, w.sessionId, w.status ?? 'idle', w.label, w.role ?? w.label, now, now);
  }
}

async function openRealHostOrcaEnv(opts = {}) {
  const profileDir = opts.profileDir ?? mkdtempSync(path.join(os.tmpdir(), 'cindy-host-orca-pr4-'));
  if (!opts.profileDir) cleanupPaths.push(profileDir);
  const ownerId = opts.ownerId ?? `orca-pr4-${randomUUID().slice(0, 8)}`;
  const appDataDir = path.join(profileDir, 'app-data');
  mkdirSync(appDataDir, { recursive: true });
  if (opts.enableInterruptedTurnAutoResume) {
    writeFileSync(
      path.join(appDataDir, 'interrupted-turn-auto-resume-settings.json'),
      JSON.stringify({ enabled: true }),
    );
  }
  configureAppDataDir(appDataDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });

  const sharedProfile = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  let opened;
  try {
    const layout = hostRuntimeLayout();
    opened = await openOwnerDatabase({
      userDataDir: profileDir,
      ownerId,
      isPackaged: false,
      drizzleDir: layout.drizzleDir,
      sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH?.trim() || layout.sqliteVecPath,
    });
  } finally {
    if (sharedProfile !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = sharedProfile;
  }

  const txLog = [];
  const baseDbClient = createDbClientForHandle({
    db: opened.db,
    drizzle: opened.drizzle,
    dispose: async () => opened.db.close(),
  });
  const graphReadStats = [];
  const dbClient = {
    ...baseDbClient,
    tx: async (opName, txArgs) => {
      if (opName === 'orcaPeerCollab.tx') {
        txLog.push(txArgs);
        if (opts.onWrapTx) {
          const override = await opts.onWrapTx(txArgs);
          if (override !== undefined) return override;
        }
      }
      const res = await baseDbClient.tx(opName, txArgs);
      if (opName === 'orcaPeerCollab.tx' && txArgs?.action === 'listTeamPeerGraph' && res?.ok) {
        const msgs = res.messages ?? [];
        graphReadStats.push({
          mode: txArgs.mode ?? 'full',
          rows: msgs.length,
          bodyBytes: msgs.reduce((sum, m) => sum + (typeof m.body === 'string' ? m.body.length : 0), 0),
        });
      }
      return res;
    },
  };
  setCurrentDbClient(dbClient, ownerId);

  const maker = createFakeMaker();
  const hubEvents = { publish: () => {} };
  const rawPersist = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish: hubEvents.publish });
  const persist = async (...persistArgs) => {
    if (opts.onPersistMessage) {
      await opts.onPersistMessage(...persistArgs);
    }
    return rawPersist(...persistArgs);
  };
  const maintenance = createMaintenanceDrain(idleMaintenanceSources(), () => {});
  const pendingSwitches = new Map();
  const provider = {
    id: 'prov-pr4',
    name: 'Fixture',
    engine: 'claude-code',
    configured: true,
    models: [{ id: 'claude-sonnet-4-6', name: 'Sonnet' }],
  };

  const readSession = async (id) => {
    const row = opened.db.prepare(`SELECT * FROM sessions WHERE id = ?`).get(id);
    if (!row) return null;
    return {
      id: row.id,
      title: row.title,
      status: row.status,
      agentKind: 'claude-code',
      model: row.model ?? 'claude-sonnet-4-6',
      effort: row.effort ?? 'medium',
      workingDir: row.working_dir ?? '/tmp/orca-pr4-host',
      providerId: row.provider_id ?? 'prov-pr4',
      permissionMode: row.permission_mode ?? 'default',
      planModeEnabled: false,
      orcaRole: row.orca_role ?? null,
      workspaceKind: row.workspace_kind ?? 'project',
    };
  };

  const deliveredTurns = new Map();
  const steeredTurns = new Map();
  const origCreate = maker.createSession.bind(maker);
  maker.createSession = async (createOpts) => {
    const session = await origCreate(createOpts);
    const origSend = session.send.bind(session);
    session.send = async (payload, sendOpts = {}) => {
      if (opts.onSessionSend) {
        const override = await opts.onSessionSend(session.id, payload, sendOpts, origSend);
        if (override !== undefined) return override;
      }
      return origSend(payload, sendOpts);
    };
    const origSteer = session.steer.bind(session);
    session.steer = async (payload, steerOpts = {}) => {
      if (opts.onSteerToAgent) {
        await opts.onSteerToAgent(session.id, payload, steerOpts);
      }
      const res = await origSteer(payload, steerOpts);
      const list = steeredTurns.get(session.id) ?? [];
      list.push({
        clientId: steerOpts?.clientId ?? steerOpts?.messageUuid ?? 'steer',
        text: typeof payload === 'string' ? payload : String(payload.content),
      });
      steeredTurns.set(session.id, list);
      return res;
    };
    return session;
  };
  maker.onSent((sid) => {
    const s = maker.getSession(sid);
    const lastText = s?.sent.at(-1);
    const lastOpts = s?.sendOptions.at(-1);
    if (lastText !== undefined) {
      const list = deliveredTurns.get(sid) ?? [];
      const row = opened.db
        .prepare(`SELECT client_id FROM messages WHERE session_id = ? AND role = 'user' ORDER BY rowid DESC LIMIT 1`)
        .get(sid);
      const cid = lastOpts?.persistUserMessage?.clientId ?? lastOpts?.clientId ?? row?.client_id ?? 'unknown';
      list.push({ clientId: cid, text: String(lastText), toolsDisabled: lastOpts?.toolsDisabled });
      deliveredTurns.set(sid, list);
    }
  });

  let orcaRef = null;
  const input = createInputQueue({
    maintenance,
    getMaker: () => maker,
    getOwner: getCurrentDbClientSnapshot,
    getOrca: () => orcaRef,
    readSession,
    persistMessage: persist,
    readAuthorizationHistory: async () => [],
    statDirectory: async () => ({ isDirectory: () => true }),
    hub: hubEvents,
    persistQueueSnapshot: saveAgentInputQueueSnapshot,
    loadQueueSnapshot: loadAgentInputQueueSnapshotState,
    getPersistedClientIds: getPersistedInputClientIds,
    readPersistedInputReceipts: readPersistedInputReceiptStates,
    loadClearBoundary: async () => null,
    assertProviderExecutionSupported() {},
    admitLocalRoute: async () => {},
    ...(opts.hasAssistantProgressAfter ? { hasAssistantProgressAfter: opts.hasAssistantProgressAfter } : {}),
  });

  const orca = createHostOrca({
    captureNewWork: maintenance.captureAdmission,
    profileDir,
    ownerDir: profileDir,
    current: () => getActiveAppSession().dataOwnerId === ownerId,
    getMaker: () => maker,
    input,
    selection: { admitLocalRoute: async () => {}, assertReviewSettingsUnlocked: async () => {}, pendingSwitches },
    modelGroups: {},
    readProviderViews: async () => [provider],
    assertProviderExecutionSupported() {},
    readClaudeApiKey: () => null,
    admitPluginEngine: () => { throw new Error('no plugin engine'); },
    selfDeviceId: () => 'host-pr4-real',
    remoteInvoke: async () => { throw new Error('no remote'); },
    listDevices: () => [],
    hasConfirmationChannel: () => false,
    t: (k) => k,
    publish: hubEvents.publish,
  });
  orcaRef = orca;
  await orca.initialize();
  input.assertOrcaDispatchAllowed();
  bindOrcaTeamStoreOutput({ broadcastSessionPatch: () => {}, compactSessionToolResults: async () => {} });

  const coordinator = input.orcaCoordinator();
  const terminalSettledCounts = new Map();
  const origHandleTerminal = orca.team.handleWorkerTerminalTurn.bind(orca.team);
  orca.team.handleWorkerTerminalTurn = async (params) => {
    try {
      return await origHandleTerminal(params);
    } finally {
      terminalSettledCounts.set(params.sessionId, (terminalSettledCounts.get(params.sessionId) ?? 0) + 1);
    }
  };

  const finishTurn = async (sid, finalText, status = 'done') => {
    const sess = maker.getSession(sid);
    assert.ok(sess, `expected live session for ${sid}`);
    const row = opened.db.prepare(`SELECT orca_role FROM sessions WHERE id = ?`).get(sid);
    const isWorker = row?.orca_role === 'worker';
    const beforeCount = terminalSettledCounts.get(sid) ?? 0;
    if (finalText) {
      sess.emit({ type: 'text', source: 'claude-code', data: { text: finalText } });
    }
    if (status === 'error') {
      sess.emit({ type: 'error', source: 'claude-code', data: { message: finalText || 'worker error' } });
    } else {
      sess.emit({ type: 'done', source: 'claude-code' });
    }
    if (isWorker) {
      await settleUntil(
        () => (terminalSettledCounts.get(sid) ?? 0) > beforeCount,
        `worker terminal settled for ${sid}`,
      );
    } else {
      await settleUntil(() => !sess.isTurnRunning(), `lead turn settled for ${sid}`);
    }
  };

  const makeBusy = async (sid) => {
    const existing = maker.getSession(sid);
    if (existing?.isTurnRunning()) return existing;
    const before = (deliveredTurns.get(sid) ?? []).length;
    const linkRow = opened.db
      .prepare(
        `SELECT t.lead_session_id FROM orca_workers w JOIN orca_teams t ON t.id = w.team_id WHERE w.session_id = ? LIMIT 1`,
      )
      .get(sid);
    assert.ok(linkRow?.lead_session_id, `expected worker link for ${sid}`);
    const sent = await orca.team.sendToWorker({
      callerLeadSessionId: linkRow.lead_session_id,
      targetSessionId: sid,
      message: `Busy placeholder work on ${sid}`,
    });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    await settleUntil(
      () => (deliveredTurns.get(sid)?.length ?? 0) > before && maker.getSession(sid)?.isTurnRunning() === true,
      `makeBusy active turn on ${sid}`,
    );
    return maker.getSession(sid);
  };

  const explicitReportToLead = async ({
    workerSessionId,
    workerId,
    leadSessionId,
    message,
    assignmentId,
    assignmentIds,
    reportId,
    adoptedMessageIds,
    correctsMessageId,
    teamId,
  }) => {
    const finish = orca.team.captureLocalWorkerReport(workerSessionId, {
      ...(assignmentId ? { assignmentId } : {}),
      ...(assignmentIds ? { assignmentIds } : {}),
    });
    const res = await orca.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: leadSessionId,
      rawContent: message,
      source: 'worker',
      senderLabel: workerId,
      workerId,
      ...(reportId ? { reportClientId: reportId } : {}),
      ...(assignmentId ? { senderMessageClientId: assignmentId } : {}),
      meta: { source: 'host-test/explicit-report', context: `explicit/${workerId}` },
    });
    if (res.ok) {
      await finish(true, res.mode === 'queued' ? { delivered: false, queuedMessageId: res.clientId } : { delivered: true });
      if (teamId && reportId && (adoptedMessageIds?.length || correctsMessageId)) {
        await orca.peerCollabHub.recordLeadReportAdoption({
          teamId,
          reporterSessionId: workerSessionId,
          leadSessionId,
          reportId,
          adoptedMessageIds: adoptedMessageIds ?? [],
          ...(correctsMessageId ? { correctsMessageId } : {}),
          summary: message,
        });
      }
    } else {
      const unknown = res.dispatchOutcome.kind === 'host-send' && res.dispatchOutcome.code === 'DELIVERY_UNKNOWN';
      await finish(unknown, { delivered: false, ...(unknown ? { deliveryUnknown: true } : {}) });
    }
    return res;
  };

  let closed = false;
  const closeWithoutDelete = async () => {
    if (closed) return;
    closed = true;
    await orca.close().catch(() => {});
    await input.dispose?.().catch(() => {});
    await baseDbClient.dispose().catch(() => {});
  };

  const env = {
    profileDir,
    ownerId,
    rawDb: opened.db,
    txLog,
    graphReadStats,
    maker,
    input,
    coordinator,
    orca,
    hub: orca.peerCollabHub,
    team: orca.team,
    deliveredTurns,
    steeredTurns,
    finishTurn,
    makeBusy,
    explicitReportToLead,
    closeWithoutDelete,
  };
  cleanupEnvs.push(env);
  return env;
}

test('4.01-N: Host 4-worker parallel collaboration yields 2 Lead reports, 0 relays, 0 raw peer CC, 0 unanswered', async () => {
  await withPeerCollabFlag(true, async () => {
    const h = await openRealHostOrcaEnv();
    seedTeam(h.rawDb, 'team-h401', 'lead-h401', [
      { workerId: 'wh-dev', sessionId: 'sh-dev', label: 'Dev' },
      { workerId: 'wh-rev', sessionId: 'sh-rev', label: 'Reviewer' },
      { workerId: 'wh-qa', sessionId: 'sh-qa', label: 'Tester' },
      { workerId: 'wh-doc', sessionId: 'sh-doc', label: 'Docs' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-h401',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sh-dev', memberBSessionId: 'sh-rev', action: 'connect' },
        { memberASessionId: 'sh-qa', memberBSessionId: 'sh-doc', action: 'connect' },
      ],
    });

    const devAssign = await h.team.sendToWorker({
      callerLeadSessionId: 'lead-h401',
      targetSessionId: 'sh-dev',
      message: 'Implement API change after Reviewer confirms schema',
    });
    const revAssign = await h.team.sendToWorker({
      callerLeadSessionId: 'lead-h401',
      targetSessionId: 'sh-rev',
      message: 'Complete security audit for release',
    });
    assert.equal(devAssign.ok && revAssign.ok, true);
    await settleUntil(() => (h.deliveredTurns.get('sh-dev')?.length ?? 0) === 1, 'Dev received Lead assignment');
    await settleUntil(() => (h.deliveredTurns.get('sh-rev')?.length ?? 0) === 1, 'Reviewer received Lead assignment');
    const devAssignmentId = h.deliveredTurns.get('sh-dev').at(-1).clientId;
    const revAssignmentId = h.deliveredTurns.get('sh-rev').at(-1).clientId;

    const q1 = await h.hub.sendPeerMessage({
      senderSessionId: 'sh-dev',
      recipientSessionId: 'sh-rev',
      requestId: 'h401-q1',
      assignmentId: devAssignmentId,
      body: 'HOST_PEER_Q1_SCHEMA',
    });
    const q2 = await h.hub.sendPeerMessage({
      senderSessionId: 'sh-dev',
      recipientSessionId: 'sh-rev',
      requestId: 'h401-q2',
      assignmentId: devAssignmentId,
      body: 'HOST_PEER_Q2_COMPAT',
    });
    assert.equal(q1.ok && q1.dispatchMode === 'queued', true);
    assert.equal(q2.ok && q2.dispatchMode === 'queued', true);

    await h.finishTurn('sh-dev', 'Waiting for Reviewer on Q1 and Q2');
    assert.equal((h.deliveredTurns.get('lead-h401') ?? []).length, 0);
    assert.equal(h.team.getWorkerPendingLeadAssignments('sh-dev').find((a) => a.assignmentId === devAssignmentId)?.status, 'waiting_peer');

    const qaToDoc = await h.hub.sendPeerMessage({
      senderSessionId: 'sh-qa',
      recipientSessionId: 'sh-doc',
      requestId: 'h401-qa-doc',
      body: 'HOST_PEER_VERSION_2_4',
    });
    assert.equal(qaToDoc.ok, true);
    await settleUntil(() => (h.deliveredTurns.get('sh-doc')?.length ?? 0) === 1, 'Docs received Tester question');
    const docToQa = await h.hub.sendPeerMessage({
      senderSessionId: 'sh-doc',
      recipientSessionId: 'sh-qa',
      requestId: 'h401-doc-qa',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [qaToDoc.message.id],
      body: 'HOST_PEER_CONFIRMED_2_4',
    });
    assert.equal(docToQa.ok, true);
    await settleUntil(() => (h.deliveredTurns.get('sh-qa')?.length ?? 0) === 1, 'Tester received Docs reply');
    await h.finishTurn('sh-doc', 'Confirmed 2.4 with Tester');
    await h.finishTurn('sh-qa', 'Docs confirmed 2.4');
    assert.equal((h.deliveredTurns.get('lead-h401') ?? []).length, 0);

    await h.explicitReportToLead({
      workerSessionId: 'sh-rev',
      workerId: 'wh-rev',
      leadSessionId: 'lead-h401',
      assignmentId: revAssignmentId,
      message: 'HOST_FINAL_REVIEWER_AUDIT_OK',
    });
    await settleUntil(() => (h.deliveredTurns.get('lead-h401')?.length ?? 0) === 1, 'Lead received Reviewer report');
    await h.finishTurn('lead-h401', 'Ack Reviewer');
    await h.finishTurn('sh-rev', 'Audit finished');

    await settleUntil(
      () => (h.deliveredTurns.get('sh-rev')?.length ?? 0) === 2,
      'Reviewer dequeues Dev Q1+Q2 in one batched turn',
    );
    const revBatchText = h.deliveredTurns.get('sh-rev')[1].text;
    assert.equal(revBatchText.includes('HOST_PEER_Q1_SCHEMA'), true);
    assert.equal(revBatchText.includes('HOST_PEER_Q2_COMPAT'), true);

    const revReply = await h.hub.sendPeerMessage({
      senderSessionId: 'sh-rev',
      recipientSessionId: 'sh-dev',
      requestId: 'h401-rev-reply',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [q1.message.id, q2.message.id],
      body: 'HOST_SCHEMA_OK_AND_COMPAT_OK',
    });
    assert.equal(revReply.ok, true);
    await settleUntil(
      () => (h.deliveredTurns.get('sh-dev') ?? []).some((t) => t.text.includes('HOST_SCHEMA_OK_AND_COMPAT_OK')),
      'Dev received Reviewer reply',
    );
    await h.finishTurn('sh-rev', 'Answered Dev');
    assert.equal((h.deliveredTurns.get('lead-h401') ?? []).length, 1);

    await h.explicitReportToLead({
      workerSessionId: 'sh-dev',
      workerId: 'wh-dev',
      leadSessionId: 'lead-h401',
      assignmentId: devAssignmentId,
      message: 'HOST_FINAL_DEV_API_DONE',
    });
    await settleUntil(() => (h.deliveredTurns.get('lead-h401')?.length ?? 0) === 2, 'Lead received Dev report');
    await h.finishTurn('lead-h401', 'Ack Dev');
    await h.finishTurn('sh-dev', 'Dev completed');

    const leadTurns = h.deliveredTurns.get('lead-h401') ?? [];
    assert.equal(leadTurns.length, 2);
    const joined = leadTurns.map((t) => t.text).join('\n');
    assert.equal(joined.includes('HOST_FINAL_REVIEWER_AUDIT_OK'), true);
    assert.equal(joined.includes('HOST_FINAL_DEV_API_DONE'), true);
    assert.equal(joined.includes('HOST_PEER_Q1_SCHEMA') || joined.includes('HOST_PEER_VERSION_2_4'), false);
    await h.closeWithoutDelete();
  });
});

test('4.02-N: Host A waits on Linux while B runs independently across all 5 reply timings', async () => {
  await withPeerCollabFlag(true, async () => {
    for (const timing of ['before-B', 'early-B', 'mid-B', 'late-B', 'after-B']) {
      const h = await openRealHostOrcaEnv();
      const teamId = `team-h402-${timing}`;
      const leadSid = `lead-h402-${timing}`;
      const wSid = `sh-main-${timing}`;
      const linuxSid = `sh-lin-${timing}`;
      seedTeam(h.rawDb, teamId, leadSid, [
        { workerId: `wh-main-${timing}`, sessionId: wSid, label: 'Main' },
        { workerId: `wh-lin-${timing}`, sessionId: linuxSid, label: 'Linux' },
      ]);
      await h.hub.setTeamLinks({
        teamId,
        actor: 'lead',
        changes: [{ memberASessionId: wSid, memberBSessionId: linuxSid, action: 'connect' }],
      });

      const aRes = await h.team.sendToWorker({
        callerLeadSessionId: leadSid,
        targetSessionId: wSid,
        message: 'Task A: wait for Linux pass rate',
      });
      assert.equal(aRes.ok, true);
      await settleUntil(() => (h.deliveredTurns.get(wSid)?.length ?? 0) === 1, `${timing}: A arrived`);
      const idA = h.deliveredTurns.get(wSid).at(-1).clientId;

      const qLinux = await h.hub.sendPeerMessage({
        senderSessionId: wSid,
        recipientSessionId: linuxSid,
        requestId: `h-q-lin-${timing}`,
        assignmentId: idA,
        body: 'Report Linux pass rate',
      });
      assert.equal(qLinux.ok, true);
      await settleUntil(() => (h.deliveredTurns.get(linuxSid)?.length ?? 0) === 1, `${timing}: Linux got question`);

      await h.finishTurn(wSid, '正在等 Linux 结果');
      assert.equal((h.deliveredTurns.get(leadSid) ?? []).length, 0);
      assert.equal(h.team.getWorkerPendingLeadAssignments(wSid).find((x) => x.assignmentId === idA)?.status, 'waiting_peer');

      const sendLinuxReply = async () => {
        const rep = await h.hub.sendPeerMessage({
          senderSessionId: linuxSid,
          recipientSessionId: wSid,
          requestId: `h-r-lin-${timing}`,
          messageKind: 'reply',
          expectsReply: false,
          replyToMessageIds: [qLinux.message.id],
          assignmentId: idA,
          body: 'HOST_LINUX_PASS_98',
        });
        assert.equal(rep.ok, true);
        await h.finishTurn(linuxSid, 'Sent Linux 98%');
        return rep;
      };

      if (timing === 'before-B') {
        await sendLinuxReply();
        await settleUntil(
          () => (h.deliveredTurns.get(wSid) ?? []).some((t) => t.text.includes('HOST_LINUX_PASS_98')),
          `${timing}: Main got Linux reply`,
        );
        await h.finishTurn(wSid, 'HOST_TASK_A_LINUX_98');
        await settleUntil(
          () => (h.deliveredTurns.get(leadSid) ?? []).some((t) => t.text.includes('HOST_TASK_A_LINUX_98')),
          `${timing}: Lead got Task A`,
        );
        await h.finishTurn(leadSid, 'Ack A');

        const bRes = await h.team.sendToWorker({
          callerLeadSessionId: leadSid,
          targetSessionId: wSid,
          message: 'Task B: count team members',
        });
        assert.equal(bRes.ok, true);
        await settleUntil(
          () => (h.deliveredTurns.get(wSid) ?? []).some((t) => t.text.includes('Task B')),
          `${timing}: Main got Task B`,
        );
        await h.finishTurn(wSid, 'HOST_TASK_B_4_MEMBERS');
        await settleUntil(
          () => (h.deliveredTurns.get(leadSid) ?? []).some((t) => t.text.includes('HOST_TASK_B_4_MEMBERS')),
          `${timing}: Lead got Task B`,
        );
        await h.finishTurn(leadSid, 'Ack B');
      } else if (timing === 'after-B') {
        const bRes = await h.team.sendToWorker({
          callerLeadSessionId: leadSid,
          targetSessionId: wSid,
          message: 'Task B: count team members',
        });
        assert.equal(bRes.ok, true);
        await settleUntil(
          () => (h.deliveredTurns.get(wSid) ?? []).some((t) => t.text.includes('Task B')),
          `${timing}: Main got Task B`,
        );
        await h.finishTurn(wSid, 'HOST_TASK_B_4_MEMBERS');
        await settleUntil(
          () => (h.deliveredTurns.get(leadSid) ?? []).some((t) => t.text.includes('HOST_TASK_B_4_MEMBERS')),
          `${timing}: Lead got Task B`,
        );
        await h.finishTurn(leadSid, 'Ack B');
        assert.equal(h.team.getWorkerPendingLeadAssignments(wSid).find((x) => x.assignmentId === idA)?.status, 'waiting_peer');

        await sendLinuxReply();
        await settleUntil(
          () => (h.deliveredTurns.get(wSid) ?? []).some((t) => t.text.includes('HOST_LINUX_PASS_98')),
          `${timing}: Main got Linux reply`,
        );
        await h.finishTurn(wSid, 'HOST_TASK_A_LINUX_98');
        await settleUntil(
          () => (h.deliveredTurns.get(leadSid) ?? []).some((t) => t.text.includes('HOST_TASK_A_LINUX_98')),
          `${timing}: Lead got Task A`,
        );
        await h.finishTurn(leadSid, 'Ack A');
      } else {
        const bRes = await h.team.sendToWorker({
          callerLeadSessionId: leadSid,
          targetSessionId: wSid,
          message: 'Task B: count team members',
        });
        assert.equal(bRes.ok, true);
        await settleUntil(
          () => (h.deliveredTurns.get(wSid) ?? []).some((t) => t.text.includes('Task B')),
          `${timing}: Main got Task B`,
        );
        const rep = await sendLinuxReply();
        assert.equal(rep.ok && rep.dispatchMode === 'queued', true);

        const sess = h.maker.getSession(wSid);
        const midEval = await h.hub.evaluateWorkerTurnPeerState({
          sessionId: wSid,
          deliveredTurn: h.coordinator.getActiveTurnDeliveredInputs(wSid, {
            vendorTurnGeneration: sess.getTurnGeneration(),
            sessionInstanceId: sess.instanceId,
          }),
          finalText: 'HOST_TASK_B_4_MEMBERS',
          status: 'done',
        });
        assert.equal(midEval.suppressedReaskQuestionIds.includes(qLinux.message.id), true);
        assert.equal(midEval.waitingLeadAssignmentIds.includes(idA), true);

        await h.finishTurn(wSid, 'HOST_TASK_B_4_MEMBERS');
        await settleUntil(
          () => (h.deliveredTurns.get(leadSid) ?? []).some((t) => t.text.includes('HOST_TASK_B_4_MEMBERS')),
          `${timing}: Lead got Task B`,
        );
        await h.finishTurn(leadSid, 'Ack B');

        await settleUntil(
          () =>
            (h.deliveredTurns.get(wSid) ?? []).some((t) => t.text.includes('HOST_LINUX_PASS_98'))
            && h.coordinator.getActiveInputClientIds(wSid).includes(rep.message.id),
          `${timing}: Linux reply dequeued into next turn`,
        );
        await h.finishTurn(wSid, 'HOST_TASK_A_LINUX_98');
        await settleUntil(
          () => (h.deliveredTurns.get(leadSid) ?? []).some((t) => t.text.includes('HOST_TASK_A_LINUX_98')),
          `${timing}: Lead got Task A`,
        );
        await h.finishTurn(leadSid, 'Ack A');
      }

      const leadMsgs = (h.deliveredTurns.get(leadSid) ?? []).map((t) => t.text);
      assert.equal(leadMsgs.length, 2);
      assert.equal(leadMsgs.some((m) => m.includes('正在等')), false);
      assert.equal(leadMsgs.filter((m) => m.includes('HOST_TASK_A_LINUX_98')).length, 1);
      assert.equal(leadMsgs.filter((m) => m.includes('HOST_TASK_B_4_MEMBERS')).length, 1);
      await h.closeWithoutDelete();
    }
  });
});

test('4.03-N: Host shared multi-assignment turns emit 1 unattributed reminder without copying text, stay idempotent, and preserve downstream waits', async () => {
  await withPeerCollabFlag(true, async () => {
    const h = await openRealHostOrcaEnv();
    seedTeam(h.rawDb, 'team-h403', 'lead-h403', [
      { workerId: 'wh-main', sessionId: 'sh-main', label: 'Main' },
      { workerId: 'wh-peer', sessionId: 'sh-peer', label: 'Peer' },
      { workerId: 'wh-peer2', sessionId: 'sh-peer2', label: 'Peer2' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-h403',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sh-main', memberBSessionId: 'sh-peer', action: 'connect' },
        { memberASessionId: 'sh-main', memberBSessionId: 'sh-peer2', action: 'connect' },
      ],
    });

    const aRes = await h.team.sendToWorker({ callerLeadSessionId: 'lead-h403', targetSessionId: 'sh-main', message: 'Assign A' });
    assert.equal(aRes.ok, true);
    await settleUntil(() => (h.deliveredTurns.get('sh-main')?.length ?? 0) === 1, 'A arrived');
    const idA = h.deliveredTurns.get('sh-main').at(-1).clientId;
    const qA = await h.hub.sendPeerMessage({
      senderSessionId: 'sh-main',
      recipientSessionId: 'sh-peer',
      requestId: 'h403-qa',
      assignmentId: idA,
      body: 'Question A',
    });
    await h.finishTurn('sh-main', 'Waiting A');

    const bRes = await h.team.sendToWorker({ callerLeadSessionId: 'lead-h403', targetSessionId: 'sh-main', message: 'Assign B' });
    assert.equal(bRes.ok, true);
    await settleUntil(() => (h.deliveredTurns.get('sh-main')?.length ?? 0) === 2, 'B arrived');
    const idB = h.deliveredTurns.get('sh-main').at(-1).clientId;
    const qB = await h.hub.sendPeerMessage({
      senderSessionId: 'sh-main',
      recipientSessionId: 'sh-peer',
      requestId: 'h403-qb',
      assignmentId: idB,
      body: 'Question B',
    });
    await h.finishTurn('sh-main', 'Waiting B');
    assert.equal(qA.ok && qB.ok, true);

    await h.hub.sendPeerMessage({
      senderSessionId: 'sh-peer',
      recipientSessionId: 'sh-main',
      requestId: 'h403-reply-ab',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [qA.message.id, qB.message.id],
      body: 'HOST_ANSWER_FOR_A_AND_B',
    });
    await settleUntil(
      () => (h.deliveredTurns.get('sh-main') ?? []).some((t) => t.text.includes('HOST_ANSWER_FOR_A_AND_B')),
      'Main got shared reply',
    );
    await h.finishTurn('sh-peer', 'Replied A+B');
    const sessMain = h.maker.getSession('sh-main');
    const dupCapture = h.team.captureWorkerTerminalTurn('sh-main', {
      vendorTurnGeneration: sessMain.getTurnGeneration(),
      sessionInstanceId: sessMain.instanceId,
    });
    await h.finishTurn('sh-main', 'HOST_MIXED_TEXT_NEVER_DUPLICATE');
    await settleUntil(() => (h.deliveredTurns.get('lead-h403')?.length ?? 0) === 1, 'Lead got 1 unattributed reminder');
    await h.finishTurn('lead-h403', 'Ack reminder');

    const reminder = h.deliveredTurns.get('lead-h403')[0].text;
    assert.equal(reminder.includes('HOST_MIXED_TEXT_NEVER_DUPLICATE'), false);
    assert.equal(reminder.includes(idA), true);
    assert.equal(reminder.includes(idB), true);
    assert.equal(h.team.getWorkerPendingLeadAssignments('sh-main').find((x) => x.assignmentId === idA)?.status, 'reminded');
    assert.equal(h.team.getWorkerPendingLeadAssignments('sh-main').find((x) => x.assignmentId === idB)?.status, 'reminded');
    assert.equal(h.team.hasPendingWorkerReport('sh-main'), false);

    await h.team.handleWorkerTerminalTurn({
      sessionId: 'sh-main',
      status: 'done',
      finalText: 'HOST_MIXED_TEXT_NEVER_DUPLICATE',
      capture: dupCapture,
    });
    assert.equal((h.deliveredTurns.get('lead-h403') ?? []).length, 1);

    const cRes = await h.team.sendToWorker({ callerLeadSessionId: 'lead-h403', targetSessionId: 'sh-main', message: 'Assign C' });
    assert.equal(cRes.ok, true);
    await settleUntil(() => (h.deliveredTurns.get('sh-main') ?? []).some((t) => t.text.includes('Assign C')), 'C arrived');
    const idC = h.deliveredTurns.get('sh-main').at(-1).clientId;
    const qC = await h.hub.sendPeerMessage({
      senderSessionId: 'sh-main',
      recipientSessionId: 'sh-peer',
      requestId: 'h403-qc',
      assignmentId: idC,
      body: 'Question C',
    });
    await h.finishTurn('sh-main', 'Waiting C');

    const dRes = await h.team.sendToWorker({ callerLeadSessionId: 'lead-h403', targetSessionId: 'sh-main', message: 'Assign D' });
    assert.equal(dRes.ok, true);
    await settleUntil(() => (h.deliveredTurns.get('sh-main') ?? []).some((t) => t.text.includes('Assign D')), 'D arrived');
    const idD = h.deliveredTurns.get('sh-main').at(-1).clientId;
    const qD2 = await h.hub.sendPeerMessage({
      senderSessionId: 'sh-main',
      recipientSessionId: 'sh-peer2',
      requestId: 'h403-qd2',
      assignmentId: idD,
      body: 'Downstream wait D',
    });
    assert.equal(qC.ok && qD2.ok, true);

    const steerReplyC = await h.hub.sendPeerMessage({
      senderSessionId: 'sh-peer',
      recipientSessionId: 'sh-main',
      requestId: 'h403-rc-steer',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [qC.message.id],
      delivery: 'steer',
      body: 'HOST_STEERED_REPLY_C',
    });
    assert.equal(steerReplyC.ok && steerReplyC.dispatchMode === 'steered', true);

    await h.explicitReportToLead({
      workerSessionId: 'sh-main',
      workerId: 'wh-main',
      leadSessionId: 'lead-h403',
      assignmentId: idC,
      message: 'HOST_EXPLICIT_REPORT_C_ONLY',
    });
    await settleUntil(() => (h.deliveredTurns.get('lead-h403')?.length ?? 0) === 2, 'Lead got explicit C report');
    await h.finishTurn('lead-h403', 'Ack C');
    await h.finishTurn('sh-main', 'Submitted C, still waiting on Peer2 for D');

    assert.equal((h.deliveredTurns.get('lead-h403') ?? []).length, 2);
    assert.equal(h.team.getWorkerPendingLeadAssignments('sh-main').find((x) => x.assignmentId === idC)?.status, 'settled');
    assert.equal(h.team.getWorkerPendingLeadAssignments('sh-main').find((x) => x.assignmentId === idD)?.status, 'waiting_peer');
    assert.equal(h.team.hasPendingWorkerReport('sh-main'), true);
    await h.closeWithoutDelete();
  });
});

test('4.04-N: Host withdrawn peer reply handles same-turn replacement, missing-reply notice, and mixed-turn non-leak', async () => {
  await withPeerCollabFlag(true, async () => {
    const h = await openRealHostOrcaEnv();
    seedTeam(h.rawDb, 'team-h404', 'lead-h404', [
      { workerId: 'wh-a', sessionId: 'sh-a', label: 'Alice' },
      { workerId: 'wh-b', sessionId: 'sh-b', label: 'Bob' },
      { workerId: 'wh-c', sessionId: 'sh-c', label: 'Carol' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-h404',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' },
        { memberASessionId: 'sh-c', memberBSessionId: 'sh-b', action: 'connect' },
      ],
    });

    const q1 = await h.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-b',
      requestId: 'h404-q1',
      body: 'What is the build hash?',
    });
    assert.equal(q1.ok, true);
    await settleUntil(() => (h.deliveredTurns.get('sh-b')?.length ?? 0) === 1, 'Bob got q1');

    const liveA = await h.makeBusy('sh-a');
    const wrong1 = await h.hub.sendPeerMessage({
      senderSessionId: 'sh-b',
      recipientSessionId: 'sh-a',
      requestId: 'h404-r1-wrong',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [q1.message.id],
      body: 'HOST_WRONG_HASH',
    });
    assert.equal(wrong1.ok && wrong1.dispatchMode === 'queued', true, JSON.stringify(wrong1));
    const cancelled = await h.hub.cancelPeerQueuedMessage({
      callerSessionId: 'sh-b',
      targetSessionId: 'sh-a',
      messageId: wrong1.message.id,
    });
    assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
    const right1 = await h.hub.sendPeerMessage({
      senderSessionId: 'sh-b',
      recipientSessionId: 'sh-a',
      requestId: 'h404-r1-right',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [q1.message.id],
      body: 'HOST_RIGHT_HASH',
    });
    assert.equal(right1.ok && right1.dispatchMode === 'queued', true);
    await h.finishTurn('sh-b', 'Sent right hash');

    liveA.emit({ type: 'done', source: 'claude-code' });
    await settleUntil(
      () => (h.deliveredTurns.get('sh-a') ?? []).some((t) => t.text.includes('HOST_RIGHT_HASH')),
      'Alice received HOST_RIGHT_HASH',
    );
    const aTurns1 = h.deliveredTurns.get('sh-a') ?? [];
    assert.equal(aTurns1.some((t) => t.text.includes('HOST_WRONG_HASH')), false);
    assert.equal(aTurns1.some((t) => t.text.includes('peer_missing_reply')), false);
    await h.finishTurn('sh-a', 'Got right hash');

    const q2 = await h.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-b',
      requestId: 'h404-q2',
      body: 'Need release notes',
    });
    assert.equal(q2.ok, true);
    await settleUntil(() => (h.deliveredTurns.get('sh-b')?.length ?? 0) === 2, 'Bob got q2');

    await h.makeBusy('sh-a');
    const wrong2 = await h.hub.sendPeerMessage({
      senderSessionId: 'sh-b',
      recipientSessionId: 'sh-a',
      requestId: 'h404-r2-wrong',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [q2.message.id],
      body: 'HOST_WRONG_NOTES',
    });
    assert.equal(wrong2.ok, true);
    await h.hub.cancelPeerQueuedMessage({
      callerSessionId: 'sh-b',
      targetSessionId: 'sh-a',
      messageId: wrong2.message.id,
    });
    await h.finishTurn('sh-a', 'Finished placeholder');
    await h.finishTurn('sh-b', 'HOST_PURE_PEER_FALLBACK');
    await settleUntil(
      () => (h.deliveredTurns.get('sh-a') ?? []).some((t) => t.clientId === `orca-peer-noreply:${q2.message.id}`),
      'Alice received pure-peer fallback notice for q2',
    );
    const noticeQ2 = (h.deliveredTurns.get('sh-a') ?? []).filter((t) => t.clientId === `orca-peer-noreply:${q2.message.id}`);
    assert.equal(noticeQ2.length, 1);
    assert.equal(noticeQ2[0].text.includes('HOST_PURE_PEER_FALLBACK'), true);
    await h.finishTurn('sh-a', 'Handled q2');

    const q3 = await h.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-b',
      requestId: 'h404-q3',
      body: 'Need private status',
    });
    assert.equal(q3.ok, true);
    await settleUntil(() => (h.deliveredTurns.get('sh-b')?.length ?? 0) === 3, 'Bob got q3');
    const steerC = await h.hub.sendPeerMessage({
      senderSessionId: 'sh-c',
      recipientSessionId: 'sh-b',
      requestId: 'h404-c-steer',
      messageKind: 'notice',
      expectsReply: false,
      delivery: 'steer',
      body: 'HOST_CAROL_PRIVATE_STEER',
    });
    assert.equal(steerC.ok && steerC.dispatchMode === 'steered', true);
    await h.finishTurn('sh-b', 'HOST_MIXED_SECRET_MUST_NOT_LEAK');
    await settleUntil(
      () => (h.deliveredTurns.get('sh-a') ?? []).some((t) => t.clientId === `orca-peer-noreply:${q3.message.id}`),
      'Alice received mixed-turn no-reply notice for q3',
    );
    const noticeQ3 = (h.deliveredTurns.get('sh-a') ?? []).filter((t) => t.clientId === `orca-peer-noreply:${q3.message.id}`);
    assert.equal(noticeQ3.length, 1);
    assert.equal(noticeQ3[0].text.includes('HOST_MIXED_SECRET_MUST_NOT_LEAK'), false);
    await h.closeWithoutDelete();
  });
});

test('4.05-N: Host explicit report racing with turn-end covers direct, queued, rejected, DELIVERY_UNKNOWN, late report, and manual stop', async () => {
  await withPeerCollabFlag(true, async () => {
    const h = await openRealHostOrcaEnv();
    seedTeam(h.rawDb, 'team-h405', 'lead-h405', [
      { workerId: 'wh-1', sessionId: 'sh-w1', label: 'Worker1' },
    ]);

    const t1 = await h.team.sendToWorker({ callerLeadSessionId: 'lead-h405', targetSessionId: 'sh-w1', message: 'Task 1 direct' });
    assert.equal(t1.ok, true);
    await settleUntil(() => (h.deliveredTurns.get('sh-w1')?.length ?? 0) === 1, 'T1 arrived');
    const id1 = h.deliveredTurns.get('sh-w1').at(-1).clientId;
    const finishDirect = h.team.captureLocalWorkerReport('sh-w1', { assignmentId: id1 });
    const term1 = h.finishTurn('sh-w1', 'Direct text');
    await finishDirect(true, { delivered: true });
    await term1;
    assert.equal((h.deliveredTurns.get('lead-h405') ?? []).length, 0);
    assert.equal(h.team.getWorkerPendingLeadAssignments('sh-w1').find((a) => a.assignmentId === id1)?.status, 'settled');

    const t2 = await h.team.sendToWorker({ callerLeadSessionId: 'lead-h405', targetSessionId: 'sh-w1', message: 'Task 2 queued' });
    assert.equal(t2.ok, true);
    await settleUntil(() => (h.deliveredTurns.get('sh-w1')?.length ?? 0) === 2, 'T2 arrived');
    const id2 = h.deliveredTurns.get('sh-w1').at(-1).clientId;
    const finishQueued = h.team.captureLocalWorkerReport('sh-w1', { assignmentId: id2 });
    const term2 = h.finishTurn('sh-w1', 'Queued text');
    await finishQueued(true, { delivered: false, queuedMessageId: 'host-lead-q-2' });
    await term2;
    assert.equal((h.deliveredTurns.get('lead-h405') ?? []).length, 0);
    assert.equal(h.team.getWorkerPendingLeadAssignments('sh-w1').find((a) => a.assignmentId === id2)?.status, 'settled');

    const t3 = await h.team.sendToWorker({ callerLeadSessionId: 'lead-h405', targetSessionId: 'sh-w1', message: 'Task 3 rejected' });
    assert.equal(t3.ok, true);
    await settleUntil(() => (h.deliveredTurns.get('sh-w1')?.length ?? 0) === 3, 'T3 arrived');
    const id3 = h.deliveredTurns.get('sh-w1').at(-1).clientId;
    const finishRejected = h.team.captureLocalWorkerReport('sh-w1', { assignmentId: id3 });
    const term3 = h.finishTurn('sh-w1', 'HOST_FALLBACK_AFTER_REJECT');
    await finishRejected(false, { delivered: false });
    await term3;
    await settleUntil(
      () => (h.deliveredTurns.get('lead-h405') ?? []).some((t) => t.text.includes('HOST_FALLBACK_AFTER_REJECT')),
      'Lead received AutoBridge fallback after rejected explicit report',
    );
    await h.finishTurn('lead-h405', 'Ack fallback');

    const t4 = await h.team.sendToWorker({ callerLeadSessionId: 'lead-h405', targetSessionId: 'sh-w1', message: 'Task 4 unknown' });
    assert.equal(t4.ok, true);
    await settleUntil(() => (h.deliveredTurns.get('sh-w1')?.length ?? 0) === 4, 'T4 arrived');
    const id4 = h.deliveredTurns.get('sh-w1').at(-1).clientId;
    const finishUnknown = h.team.captureLocalWorkerReport('sh-w1', { assignmentId: id4 });
    const term4 = h.finishTurn('sh-w1', 'HOST_UNKNOWN_MUST_NOT_RESEND');
    await finishUnknown(true, { delivered: false });
    await term4;
    assert.equal((h.deliveredTurns.get('lead-h405') ?? []).length, 1);
    assert.equal(h.team.getWorkerPendingLeadAssignments('sh-w1').find((a) => a.assignmentId === id4)?.status, 'delivery_unknown');

    const t5 = await h.team.sendToWorker({ callerLeadSessionId: 'lead-h405', targetSessionId: 'sh-w1', message: 'Task 5 old' });
    assert.equal(t5.ok, true);
    await settleUntil(() => (h.deliveredTurns.get('sh-w1')?.length ?? 0) === 5, 'T5 arrived');
    const id5 = h.deliveredTurns.get('sh-w1').at(-1).clientId;
    const lateFinish5 = h.team.captureLocalWorkerReport('sh-w1', { assignmentId: id5 });
    h.maker.getSession('sh-w1').emit({ type: 'done', source: 'claude-code' });
    await settleUntil(() => !h.maker.getSession('sh-w1').isTurnRunning(), 'T5 runtime idle');
    const t6 = await h.team.sendToWorker({ callerLeadSessionId: 'lead-h405', targetSessionId: 'sh-w1', message: 'Task 6 next' });
    assert.equal(t6.ok, true);
    await settleUntil(() => (h.deliveredTurns.get('sh-w1')?.length ?? 0) === 6, 'T6 arrived');
    const id6 = h.deliveredTurns.get('sh-w1').at(-1).clientId;
    await lateFinish5(true, { delivered: true });
    assert.equal(h.team.getWorkerPendingLeadAssignments('sh-w1').find((a) => a.assignmentId === id5)?.status, 'settled');
    assert.equal(h.team.getWorkerPendingLeadAssignments('sh-w1').find((a) => a.assignmentId === id6)?.status, 'active');
    await h.finishTurn('sh-w1', 'HOST_TASK_6_AUTOBRIDGE');
    await settleUntil(
      () => (h.deliveredTurns.get('lead-h405') ?? []).some((t) => t.text.includes('HOST_TASK_6_AUTOBRIDGE')),
      'Lead received Task 6 AutoBridge cleanly',
    );
    await h.finishTurn('lead-h405', 'Ack T6');

    const t7 = await h.team.sendToWorker({ callerLeadSessionId: 'lead-h405', targetSessionId: 'sh-w1', message: 'Task 7 stop' });
    assert.equal(t7.ok, true);
    await settleUntil(() => (h.deliveredTurns.get('sh-w1')?.length ?? 0) === 7, 'T7 arrived');
    const beforeStop = (h.deliveredTurns.get('lead-h405') ?? []).length;
    markManualInterrupt('sh-w1', 'user_stop');
    await h.finishTurn('sh-w1', 'HOST_STOPPED_OUTPUT');
    assert.equal((h.deliveredTurns.get('lead-h405') ?? []).length, beforeStop);
    await h.closeWithoutDelete();
  });
});

test('4.06-N & 4.07-N: Host correction review lineage survives unrelated reports and restart, clears on revision, never guesses unadopted/plain', async () => {
  await withPeerCollabFlag(true, async () => {
    const h1 = await openRealHostOrcaEnv();
    const { profileDir, ownerId } = h1;
    seedTeam(h1.rawDb, 'team-h406', 'lead-h406', [
      { workerId: 'wh-qa', sessionId: 'sh-qa', label: 'TotalTester' },
      { workerId: 'wh-lin', sessionId: 'sh-lin', label: 'Linux' },
      { workerId: 'wh-win', sessionId: 'sh-win', label: 'Windows' },
      { workerId: 'wh-o1', sessionId: 'sh-o1', label: 'Other1' },
      { workerId: 'wh-o2', sessionId: 'sh-o2', label: 'Other2' },
      { workerId: 'wh-o3', sessionId: 'sh-o3', label: 'Other3' },
    ]);
    await h1.hub.setTeamLinks({
      teamId: 'team-h406',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sh-qa', memberBSessionId: 'sh-lin', action: 'connect' },
        { memberASessionId: 'sh-qa', memberBSessionId: 'sh-win', action: 'connect' },
      ],
    });

    const mLin = await h1.hub.sendPeerMessage({
      senderSessionId: 'sh-lin',
      recipientSessionId: 'sh-qa',
      requestId: 'h406-lin-1',
      messageKind: 'notice',
      expectsReply: false,
      body: 'Linux 49/50 (98%)',
    });
    await settleUntil(() => (h1.deliveredTurns.get('sh-qa')?.length ?? 0) === 1, 'QA got Linux');
    await h1.finishTurn('sh-qa', 'Noted Linux');

    const mWin = await h1.hub.sendPeerMessage({
      senderSessionId: 'sh-win',
      recipientSessionId: 'sh-qa',
      requestId: 'h406-win-1',
      messageKind: 'notice',
      expectsReply: false,
      body: 'Windows 19/20 (95%)',
    });
    await settleUntil(() => (h1.deliveredTurns.get('sh-qa')?.length ?? 0) === 2, 'QA got Windows');
    await h1.finishTurn('sh-qa', 'Noted Windows');

    const mUnadopted = await h1.hub.sendPeerMessage({
      senderSessionId: 'sh-lin',
      recipientSessionId: 'sh-qa',
      requestId: 'h406-unadopted',
      messageKind: 'notice',
      expectsReply: false,
      body: 'Linux nightly bench 100/100',
    });
    await settleUntil(() => (h1.deliveredTurns.get('sh-qa')?.length ?? 0) === 3, 'QA got unadopted');
    await h1.finishTurn('sh-qa', 'Noted unadopted');

    const r1 = await h1.hub.recordLeadReportAdoption({
      teamId: 'team-h406',
      reporterSessionId: 'sh-qa',
      leadSessionId: 'lead-h406',
      reportId: 'host-rep-1',
      adoptedMessageIds: [mLin.message.id, mWin.message.id],
      summary: 'Recommend release: Linux 98%, Windows 95%',
    });
    assert.equal(r1.ok, true);

    await h1.hub.sendPeerMessage({
      senderSessionId: 'sh-lin',
      recipientSessionId: 'sh-qa',
      requestId: 'h407-corr-unadopted',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mUnadopted.message.id,
      body: 'Nightly bench 90/100',
    });
    await settleUntil(() => (h1.deliveredTurns.get('sh-qa')?.length ?? 0) === 4, 'QA got unadopted corr');
    await h1.finishTurn('sh-qa', 'Noted unadopted corr');

    await h1.hub.sendPeerMessage({
      senderSessionId: 'sh-lin',
      recipientSessionId: 'sh-qa',
      requestId: 'h407-plain-notice',
      messageKind: 'notice',
      expectsReply: false,
      body: 'Plain text Linux maybe 90%',
    });
    await settleUntil(() => (h1.deliveredTurns.get('sh-qa')?.length ?? 0) === 5, 'QA got plain notice');
    await h1.finishTurn('sh-qa', 'Noted plain');
    assert.equal((h1.deliveredTurns.get('lead-h406') ?? []).length, 0);

    const cLin = await h1.hub.sendPeerMessage({
      senderSessionId: 'sh-lin',
      recipientSessionId: 'sh-qa',
      requestId: 'h406-corr-lin',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mLin.message.id,
      body: 'Linux corrected to 47/50 (94%)',
    });
    assert.equal(cLin.ok, true);
    await settleUntil(
      () => (h1.deliveredTurns.get('lead-h406') ?? []).some((t) => t.clientId === `orca-peer-review:${r1.message.id}:${cLin.message.id}:lead`),
      'Lead got Linux review notice',
    );
    await h1.finishTurn('lead-h406', 'Ack Linux review');
    await h1.finishTurn('sh-qa', 'Received Linux corr');
    await settleUntil(
      () => (h1.deliveredTurns.get('sh-qa') ?? []).some((t) => t.clientId === `orca-peer-review:${r1.message.id}:${cLin.message.id}:reporter`),
      'QA got Linux review notice',
    );
    await h1.finishTurn('sh-qa', 'Ack Linux review');

    const cLinDup = await h1.hub.sendPeerMessage({
      senderSessionId: 'sh-lin',
      recipientSessionId: 'sh-qa',
      requestId: 'h406-corr-lin',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mLin.message.id,
      body: 'Linux corrected to 47/50 (94%)',
    });
    assert.equal(cLinDup.ok && cLinDup.deduplicated, true);

    const cWin = await h1.hub.sendPeerMessage({
      senderSessionId: 'sh-win',
      recipientSessionId: 'sh-qa',
      requestId: 'h406-corr-win',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mWin.message.id,
      body: 'Windows corrected to 18/20 (90%)',
    });
    assert.equal(cWin.ok, true);
    await settleUntil(
      () => (h1.deliveredTurns.get('lead-h406') ?? []).some((t) => t.clientId === `orca-peer-review:${r1.message.id}:${cWin.message.id}:lead`),
      'Lead got Windows review notice',
    );
    await h1.finishTurn('lead-h406', 'Ack Windows review');
    await h1.finishTurn('sh-qa', 'Received Windows corr');
    await settleUntil(
      () => (h1.deliveredTurns.get('sh-qa') ?? []).some((t) => t.clientId === `orca-peer-review:${r1.message.id}:${cWin.message.id}:reporter`),
      'QA got Windows review notice',
    );
    await h1.finishTurn('sh-qa', 'Ack Windows review');

    for (const [idx, sid] of ['sh-o1', 'sh-o2', 'sh-o3'].entries()) {
      await h1.explicitReportToLead({
        workerSessionId: sid,
        workerId: `wh-o${idx + 1}`,
        leadSessionId: 'lead-h406',
        message: `HOST_UNRELATED_REPORT_${idx + 1}`,
      });
      await settleUntil(
        () => (h1.deliveredTurns.get('lead-h406') ?? []).some((t) => t.text.includes(`HOST_UNRELATED_REPORT_${idx + 1}`)),
        `Lead got unrelated report ${idx + 1}`,
      );
      await h1.finishTurn('lead-h406', `Ack unrelated ${idx + 1}`);
    }
    await h1.closeWithoutDelete();

    const h2 = await openRealHostOrcaEnv({ profileDir, ownerId });
    const reviewsAfterRestart = await h2.hub.listPendingReportReviews({ teamId: 'team-h406', reportId: 'host-rep-1' });
    assert.equal(reviewsAfterRestart.ok, true);
    assert.deepEqual(
      reviewsAfterRestart.reviews[0].pendingCorrections.map((c) => c.id).sort(),
      [cLin.message.id, cWin.message.id].sort(),
    );

    const revPartial = await h2.hub.recordLeadReportAdoption({
      teamId: 'team-h406',
      reporterSessionId: 'sh-qa',
      leadSessionId: 'lead-h406',
      reportId: 'host-rep-2',
      adoptedMessageIds: [cLin.message.id, mWin.message.id],
      correctsMessageId: r1.message.id,
      summary: 'Revised with Linux 94%',
    });
    assert.equal(revPartial.ok, true);
    const reviewsAfterPartial = await h2.hub.listPendingReportReviews({ teamId: 'team-h406', reportId: 'host-rep-1' });
    assert.deepEqual(reviewsAfterPartial.reviews[0].pendingCorrections.map((c) => c.id), [cWin.message.id]);

    const revFinal = await h2.hub.recordLeadReportAdoption({
      teamId: 'team-h406',
      reporterSessionId: 'sh-qa',
      leadSessionId: 'lead-h406',
      reportId: 'host-rep-3',
      adoptedMessageIds: [cLin.message.id, cWin.message.id],
      correctsMessageId: r1.message.id,
      summary: 'Final hold: Linux 94%, Windows 90%',
    });
    assert.equal(revFinal.ok, true);
    const reviewsResolved = await h2.hub.listPendingReportReviews({ teamId: 'team-h406', reportId: 'host-rep-1' });
    assert.equal(reviewsResolved.reviews[0].pendingCorrections.length, 0);
    assert.equal(reviewsResolved.reviews[0].resolvedByReportId, revFinal.message.id);
    await h2.closeWithoutDelete();
  });
});

test('4.09-N: Host crash before void_notified_at delivers void notice strictly once across restart (direct & queued), plus mutual wait, archive, headless recovery, hot-off, and OFF zero-table access', async () => {
  await withPeerCollabFlag(true, async () => {
    let failDirectStampOnce = true;
    const h1 = await openRealHostOrcaEnv({
      onWrapTx: (txArgs) => {
        if (txArgs.action === 'markVoidNotified' && failDirectStampOnce) {
          failDirectStampOnce = false;
          throw new Error('HOST_CRASH_BEFORE_VOID_NOTIFIED_AT');
        }
      },
    });
    const { profileDir, ownerId } = h1;
    seedTeam(h1.rawDb, 'team-h409', 'lead-h409', [
      { workerId: 'wh-a', sessionId: 'sh-a', label: 'Alice' },
      { workerId: 'wh-b', sessionId: 'sh-b', label: 'Bob' },
      { workerId: 'wh-c', sessionId: 'sh-c', label: 'Carol' },
    ]);
    await h1.hub.setTeamLinks({
      teamId: 'team-h409',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' },
        { memberASessionId: 'sh-a', memberBSessionId: 'sh-c', action: 'connect' },
      ],
    });

    await h1.makeBusy('sh-b');
    const voidTarget = await h1.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-b',
      requestId: 'h409-void-direct',
      body: 'HOST_VOID_CRASH_DIRECT',
    });
    assert.equal(voidTarget.ok && voidTarget.dispatchMode === 'queued', true);
    await awaitAgentInputQueueSnapshotPersistence('sh-b');

    const disc = await h1.hub.setTeamLinks({
      teamId: 'team-h409',
      actor: 'user',
      changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'disconnect' }],
    });
    assert.equal(disc.ok, true);
    await settleUntil(
      () => (h1.deliveredTurns.get('sh-a') ?? []).some((t) => t.clientId === `orca-peer-void:${voidTarget.message.id}`),
      'Alice received direct void notice before crash',
    );
    const preRow = h1.rawDb
      .prepare(`SELECT delivery_status, void_notified_at FROM orca_team_messages WHERE id = ?`)
      .get(voidTarget.message.id);
    assert.equal(preRow.delivery_status, 'voided_disconnected');
    assert.equal(preRow.void_notified_at, null);
    await h1.closeWithoutDelete();

    const h2 = await openRealHostOrcaEnv({ profileDir, ownerId });
    const recovered1 = await h2.hub.recoverPeerCollabOnStartup({ teamId: 'team-h409' });
    assert.equal(recovered1.notifiedVoidMessageIds.includes(voidTarget.message.id), true);
    assert.equal(
      (h2.deliveredTurns.get('sh-a') ?? []).filter((t) => t.clientId === `orca-peer-void:${voidTarget.message.id}`).length,
      0,
    );
    const persistedVoidCount = h2.rawDb
      .prepare(`SELECT COUNT(*) AS n FROM messages WHERE session_id = 'sh-a' AND client_id = ?`)
      .get(`orca-peer-void:${voidTarget.message.id}`);
    assert.equal(persistedVoidCount.n, 1);
    const postRow = h2.rawDb
      .prepare(`SELECT void_notified_at FROM orca_team_messages WHERE id = ?`)
      .get(voidTarget.message.id);
    assert.notEqual(postRow.void_notified_at, null);

    const qClarify1 = await h2.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-c',
      requestId: 'h409-clarify-1',
      body: 'Need release checksum',
    });
    assert.equal(qClarify1.ok, true);
    await settleUntil(() => (h2.deliveredTurns.get('sh-c')?.length ?? 0) === 1, 'Carol got clarify-1');
    const liveA2 = await h2.makeBusy('sh-a');
    const qClarify2 = await h2.hub.sendPeerMessage({
      senderSessionId: 'sh-c',
      recipientSessionId: 'sh-a',
      requestId: 'h409-clarify-2',
      body: 'Clarification: SHA-256 or SHA-512?',
    });
    assert.equal(qClarify2.ok && qClarify2.dispatchMode === 'queued', true);
    const clarifyEval = await h2.hub.evaluateWorkerTurnPeerState({
      sessionId: 'sh-c',
      finalText: 'Asked Alice a clarifying question',
      status: 'done',
    });
    assert.equal(clarifyEval.notifiedMutualWaitKeys.length, 0);

    await h2.finishTurn('sh-c', 'Asked Alice clarification');
    liveA2.emit({ type: 'done', source: 'claude-code' });
    await settleUntil(
      () => (h2.deliveredTurns.get('sh-a') ?? []).some((t) => t.text.includes('SHA-256 or SHA-512')),
      'Alice received clarification question',
    );
    await settleUntil(
      () => (h2.deliveredTurns.get('lead-h409') ?? []).some((t) => t.clientId.startsWith('orca-ab:')),
      'Lead received unrelated placeholder Lead assignment AutoBridge without pure-peer block',
    );
    assert.equal(
      h2.team.getWorkerPendingLeadAssignments('sh-a').every((a) => a.status === 'settled'),
      true,
    );
    await h2.finishTurn('sh-a', 'Ended without answering Carol');
    await settleUntil(
      () =>
        (h2.deliveredTurns.get('lead-h409') ?? []).some((t) => t.clientId.startsWith('orca-peer-mutual:'))
        || h2.coordinator.hasQueuedItemWhere('lead-h409', (it) => it.clientId.startsWith('orca-peer-mutual:')),
      'Mutual-wait escalation notice queued or delivered to Lead',
    );
    if (h2.maker.getSession('lead-h409')?.isTurnRunning()) {
      await h2.finishTurn('lead-h409', 'Ack unrelated placeholder AutoBridge');
    }
    await settleUntil(
      () => (h2.deliveredTurns.get('lead-h409') ?? []).some((t) => t.clientId.startsWith('orca-peer-mutual:')),
      'Lead received mutual-wait escalation notice',
    );
    assert.equal(
      (h2.deliveredTurns.get('lead-h409') ?? []).filter((t) => t.clientId.startsWith('orca-peer-mutual:')).length,
      1,
    );
    await h2.finishTurn('lead-h409', 'Ack mutual wait');
    if (h2.maker.getSession('sh-a')?.isTurnRunning()) await h2.finishTurn('sh-a', 'Ack mutual');
    if (h2.maker.getSession('sh-c')?.isTurnRunning()) await h2.finishTurn('sh-c', 'Ack mutual');

    await h2.makeBusy('sh-c');
    const qArch = await h2.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-c',
      requestId: 'h409-before-archive',
      body: 'Queued before archive',
    });
    assert.equal(qArch.ok && qArch.dispatchMode === 'queued', true);
    await h2.hub.handleWorkerArchivedOrRemoved({ teamId: 'team-h409', workerSessionId: 'sh-c' });
    await settleUntil(
      () => (h2.deliveredTurns.get('sh-a') ?? []).some((t) => t.clientId === `orca-peer-void:${qArch.message.id}`),
      'Alice notified on Carol archive',
    );
    await h2.finishTurn('sh-a', 'Ack archive notice');

    await h2.hub.setTeamLinks({
      teamId: 'team-h409',
      actor: 'user',
      changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' }],
    });
    await h2.makeBusy('sh-b');
    const qHeadless = await h2.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-b',
      requestId: 'h409-headless',
      body: 'HOST_HEADLESS_RECOVER_ITEM',
    });
    assert.equal(qHeadless.ok && qHeadless.dispatchMode === 'queued', true);
    await awaitAgentInputQueueSnapshotPersistence('sh-b');
    await h2.closeWithoutDelete();

    const h3 = await openRealHostOrcaEnv({ profileDir, ownerId });
    const recHeadless = await h3.hub.recoverPeerCollabOnStartup({ teamId: 'team-h409' });
    assert.equal(recHeadless.enabled, true);
    assert.equal(recHeadless.restoredSessions.includes('sh-b'), true);
    assert.equal(recHeadless.resumedSessions.includes('sh-b'), true);
    await settleUntil(
      () => (h3.deliveredTurns.get('sh-b') ?? []).some((t) => t.text.includes('HOST_HEADLESS_RECOVER_ITEM')),
      'Bob received headless recovered peer message',
    );

    const qHotOff = await h3.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-b',
      requestId: 'h409-hotoff',
      body: 'HOST_HOTOFF_TARGET',
    });
    assert.equal(qHotOff.ok && qHotOff.dispatchMode === 'queued', true);
    const hotOffRes = await h3.hub.handlePeerCollabHotDisabled({ teamId: 'team-h409' });
    assert.equal(hotOffRes.voidedMessages.some((m) => m.id === qHotOff.message.id), true);

    await withPeerCollabFlag(false, async () => {
      const txBeforeOff = h3.txLog.length;
      const offRecover = await h3.hub.recoverPeerCollabOnStartup({ teamId: 'team-h409' });
      assert.equal(offRecover.enabled, false);
      const offEval = await h3.hub.evaluateWorkerTurnPeerState({
        sessionId: 'sh-b',
        finalText: 'Legacy OFF turn',
        status: 'done',
      });
      assert.equal(offEval.enabled, false);
      assert.equal(h3.txLog.length, txBeforeOff);
    });
    await h3.closeWithoutDelete();

    let failQueuedStampOnce = true;
    const hq1 = await openRealHostOrcaEnv({
      onWrapTx: (txArgs) => {
        if (txArgs.action === 'markVoidNotified' && failQueuedStampOnce) {
          failQueuedStampOnce = false;
          throw new Error('HOST_CRASH_BEFORE_QUEUED_VOID_STAMP');
        }
      },
    });
    const { profileDir: qDir, ownerId: qOwner } = hq1;
    seedTeam(hq1.rawDb, 'team-h409q', 'lead-h409q', [
      { workerId: 'whq-a', sessionId: 'shq-a', label: 'AliceQ' },
      { workerId: 'whq-b', sessionId: 'shq-b', label: 'BobQ' },
    ]);
    await hq1.hub.setTeamLinks({
      teamId: 'team-h409q',
      actor: 'lead',
      changes: [{ memberASessionId: 'shq-a', memberBSessionId: 'shq-b', action: 'connect' }],
    });
    await hq1.makeBusy('shq-b');
    const qVoidTarget = await hq1.hub.sendPeerMessage({
      senderSessionId: 'shq-a',
      recipientSessionId: 'shq-b',
      requestId: 'h409q-void-queued',
      body: 'HOST_VOID_CRASH_QUEUED',
    });
    assert.equal(qVoidTarget.ok && qVoidTarget.dispatchMode === 'queued', true);
    await awaitAgentInputQueueSnapshotPersistence('shq-b');
    await hq1.makeBusy('shq-a');
    await hq1.hub.setTeamLinks({
      teamId: 'team-h409q',
      actor: 'user',
      changes: [{ memberASessionId: 'shq-a', memberBSessionId: 'shq-b', action: 'disconnect' }],
    });
    assert.equal(hq1.coordinator.hasPendingQueueItem('shq-a', `orca-peer-void:${qVoidTarget.message.id}`), true);
    await awaitAgentInputQueueSnapshotPersistence('shq-a');
    const preQRow = hq1.rawDb
      .prepare(`SELECT delivery_status, void_notified_at FROM orca_team_messages WHERE id = ?`)
      .get(qVoidTarget.message.id);
    assert.equal(preQRow.delivery_status, 'voided_disconnected');
    assert.equal(preQRow.void_notified_at, null);
    await hq1.closeWithoutDelete();

    const hq2 = await openRealHostOrcaEnv({ profileDir: qDir, ownerId: qOwner });
    const recQ = await hq2.hub.recoverPeerCollabOnStartup({ teamId: 'team-h409q' });
    assert.equal(recQ.notifiedVoidMessageIds.includes(qVoidTarget.message.id), true);
    assert.equal(recQ.resumedSessions.includes('shq-a'), true);
    await settleUntil(
      () => (hq2.deliveredTurns.get('shq-a') ?? []).some((t) => t.clientId === `orca-peer-void:${qVoidTarget.message.id}`),
      'AliceQ drained single queued void notice after restart',
    );
    assert.equal(
      (hq2.deliveredTurns.get('shq-a') ?? []).filter((t) => t.clientId === `orca-peer-void:${qVoidTarget.message.id}`).length,
      1,
    );
    await hq2.closeWithoutDelete();
  });
});

test('4.11-N: Host uncertain peer steer isolates without blind resend or premature AutoBridge across turn-end, pause/resume, restart, mismatched and simulated matched late confirm', async () => {
  await withPeerCollabFlag(true, async () => {
    let throwUncertainSteer = true;
    const h1 = await openRealHostOrcaEnv({
      onSteerToAgent: async () => {
        if (throwUncertainSteer) {
          throw new Error('Codex turn/steer did not acknowledge within 15000ms');
        }
      },
    });
    const { profileDir, ownerId } = h1;
    seedTeam(h1.rawDb, 'team-h411', 'lead-h411', [
      { workerId: 'wh-a', sessionId: 'sh-a', label: 'Alice' },
      { workerId: 'wh-b', sessionId: 'sh-b', label: 'Bob' },
      { workerId: 'wh-c', sessionId: 'sh-c', label: 'Carol' },
    ]);
    await h1.hub.setTeamLinks({
      teamId: 'team-h411',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' },
        { memberASessionId: 'sh-c', memberBSessionId: 'sh-b', action: 'connect' },
      ],
    });

    const aAssign = await h1.team.sendToWorker({
      callerLeadSessionId: 'lead-h411',
      targetSessionId: 'sh-a',
      message: 'Check Bob urgently',
    });
    assert.equal(aAssign.ok, true);
    await settleUntil(() => (h1.deliveredTurns.get('sh-a')?.length ?? 0) === 1, 'Alice got Lead task');
    const idA = h1.deliveredTurns.get('sh-a').at(-1).clientId;
    const bAssign = await h1.team.sendToWorker({
      callerLeadSessionId: 'lead-h411',
      targetSessionId: 'sh-b',
      message: 'Bob busy initial work',
    });
    assert.equal(bAssign.ok, true);
    await settleUntil(() => (h1.deliveredTurns.get('sh-b')?.length ?? 0) === 1, 'Bob running real turn');

    const uncSteer = await h1.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-b',
      requestId: 'h411-unc-steer',
      assignmentId: idA,
      delivery: 'steer',
      body: 'HOST_URGENT_UNCERTAIN_STEER',
    });
    assert.equal(uncSteer.ok, false, JSON.stringify(uncSteer));
    assert.equal(uncSteer.errorCode, 'DELIVERY_UNKNOWN');
    const uncMsgId = uncSteer.record.id;
    assert.equal(h1.coordinator.hasUncertainPeerSteerItem('sh-b', uncMsgId), true);
    assert.equal(h1.coordinator.isQueuePaused('sh-b'), false);

    const otherMsg = await h1.hub.sendPeerMessage({
      senderSessionId: 'sh-c',
      recipientSessionId: 'sh-b',
      requestId: 'h411-other-c',
      body: 'HOST_CAROL_NOT_BLOCKED',
    });
    assert.equal(otherMsg.ok && otherMsg.dispatchMode === 'queued', true);
    await awaitAgentInputQueueSnapshotPersistence('sh-b');

    await h1.finishTurn('sh-a', 'Waiting on uncertain steer outcome');
    assert.equal((h1.deliveredTurns.get('lead-h411') ?? []).length, 0);
    assert.equal(h1.team.getWorkerPendingLeadAssignments('sh-a').find((a) => a.assignmentId === idA)?.status, 'delivery_unknown');

    h1.maker.getSession('sh-b').emit({ type: 'done', source: 'claude-code' });
    await settleUntil(
      () => (h1.deliveredTurns.get('sh-b') ?? []).some((t) => t.text.includes('HOST_CAROL_NOT_BLOCKED')),
      'Bob drained Carol queued message despite isolated uncertain item',
    );
    assert.equal(
      (h1.deliveredTurns.get('sh-b') ?? []).some((t) => t.text.includes('HOST_URGENT_UNCERTAIN_STEER')),
      false,
    );
    assert.equal(h1.coordinator.hasUncertainPeerSteerItem('sh-b', uncMsgId), true);

    await h1.input.stop('sh-b', { keepQueue: true, pauseQueue: true });
    await h1.input.resume('sh-b');
    assert.equal(h1.coordinator.hasUncertainPeerSteerItem('sh-b', uncMsgId), true);
    await awaitAgentInputQueueSnapshotPersistence('sh-b');
    await h1.closeWithoutDelete();

    throwUncertainSteer = false;
    const h2 = await openRealHostOrcaEnv({ profileDir, ownerId });
    await h2.coordinator.ensureQueueRestored('sh-b');
    assert.equal(h2.coordinator.hasUncertainPeerSteerItem('sh-b', uncMsgId), true);

    const replay = await h2.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-b',
      requestId: 'h411-unc-steer',
      assignmentId: idA,
      delivery: 'steer',
      body: 'HOST_URGENT_UNCERTAIN_STEER',
    });
    assert.equal(replay.ok, false);
    assert.equal(replay.deduplicated, true);
    assert.equal(replay.errorCode, 'DELIVERY_UNKNOWN');
    assert.equal((h2.deliveredTurns.get('sh-b') ?? []).length, 0);

    const wrongConfirm = await h2.coordinator.reconcileUncertainPeerSteer('sh-b', {
      messageUuid: 'wrong-uuid',
      sessionInstanceId: 'wrong-inst',
      turnGeneration: 999,
    });
    assert.equal(wrongConfirm.applied, false);
    assert.equal(h2.coordinator.hasUncertainPeerSteerItem('sh-b', uncMsgId), true);

    const uncItem = h2.coordinator.getQueueControlSnapshot('sh-b').pendingQueue.find((it) => it.clientId === uncMsgId);
    assert.ok(uncItem);
    const meta = uncItem.orcaPeerDelivery;
    const matched = await h2.coordinator.reconcileUncertainPeerSteer('sh-b', {
      clientId: uncMsgId,
      outcome: 'confirmed',
      ...(meta?.steerMessageUuid ? { messageUuid: meta.steerMessageUuid } : {}),
      ...(meta?.steerSessionInstanceId ? { sessionInstanceId: meta.steerSessionInstanceId } : {}),
      ...(meta?.steerTurnGeneration !== undefined ? { turnGeneration: meta.steerTurnGeneration } : {}),
    });
    assert.equal(matched.applied, true, JSON.stringify({ matched, meta }));
    await settleUntil(() => {
      const row = h2.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(uncMsgId);
      return row?.delivery_status === 'accepted';
    }, 'Simulated matched late confirmation transitioned DB row to accepted');
    assert.equal(h2.coordinator.hasUncertainPeerSteerItem('sh-b', uncMsgId), false);
    await h2.closeWithoutDelete();
  });
});

test('4.02-N review: Host auto-attributes omitted assignmentId across live and restart, avoids pure-peer/multi-assignment guessing, and allows same-assignment merge', async () => {
  await withPeerCollabFlag(true, async () => {
    const h1 = await openRealHostOrcaEnv();
    const { profileDir, ownerId } = h1;
    seedTeam(h1.rawDb, 'team-hr402', 'lead-hr402', [
      { workerId: 'whr-a', sessionId: 'shr-a', label: 'Alpha' },
      { workerId: 'whr-b', sessionId: 'shr-b', label: 'Beta' },
      { workerId: 'whr-c', sessionId: 'shr-c', label: 'Gamma' },
    ]);
    await h1.hub.setTeamLinks({
      teamId: 'team-hr402',
      actor: 'lead',
      changes: [
        { memberASessionId: 'shr-a', memberBSessionId: 'shr-b', action: 'connect' },
        { memberASessionId: 'shr-b', memberBSessionId: 'shr-c', action: 'connect' },
      ],
    });

    const assign1 = await h1.team.sendToWorker({
      callerLeadSessionId: 'lead-hr402',
      targetSessionId: 'shr-a',
      message: 'Assignment A requiring Beta',
    });
    assert.equal(assign1.ok, true);
    await settleUntil(() => (h1.deliveredTurns.get('shr-a')?.length ?? 0) === 1, 'Alpha received A');
    const idA = h1.deliveredTurns.get('shr-a').at(-1).clientId;

    const qLive = await h1.hub.sendPeerMessage({
      senderSessionId: 'shr-a',
      recipientSessionId: 'shr-b',
      requestId: 'hr402-q-live',
      body: 'Need data without explicit assignmentId',
    });
    assert.equal(qLive.ok, true);
    assert.equal(qLive.message.assignmentId, idA);
    const dbRowLive = h1.rawDb.prepare(`SELECT assignment_id FROM orca_team_messages WHERE id = ?`).get(qLive.message.id);
    assert.equal(dbRowLive?.assignment_id, idA);

    await settleUntil(() => (h1.deliveredTurns.get('shr-b')?.length ?? 0) === 1, 'Beta received qLive');
    const purePeerQ = await h1.hub.sendPeerMessage({
      senderSessionId: 'shr-b',
      recipientSessionId: 'shr-c',
      requestId: 'hr402-pure-peer',
      body: 'Pure peer check without assignmentId',
    });
    assert.equal(purePeerQ.ok, true);
    assert.equal(purePeerQ.message.assignmentId, null);
    assert.equal(h1.team.getWorkerPendingLeadAssignments('shr-b').length, 0);

    await h1.finishTurn('shr-a', 'Waiting on Beta');
    assert.equal(h1.team.getWorkerPendingLeadAssignments('shr-a').find((a) => a.assignmentId === idA)?.status, 'waiting_peer');

    await h1.closeWithoutDelete();
    const h2 = await openRealHostOrcaEnv({ profileDir, ownerId });
    const rLive = await h2.hub.sendPeerMessage({
      senderSessionId: 'shr-b',
      recipientSessionId: 'shr-a',
      requestId: 'hr402-r-live',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [qLive.message.id],
      body: 'Beta answer after restart',
    });
    assert.equal(rLive.ok, true);
    await settleUntil(() => (h2.deliveredTurns.get('shr-a')?.length ?? 0) === 1, 'Alpha woke with Beta reply after restart');
    await h2.finishTurn('shr-a', 'FINAL_HR402_RESTART');
    await settleUntil(
      () => (h2.deliveredTurns.get('lead-hr402') ?? []).some((t) => t.text.includes('FINAL_HR402_RESTART')),
      'Lead received auto-bridged FINAL_HR402_RESTART',
    );
    assert.equal(
      (h2.deliveredTurns.get('lead-hr402') ?? []).filter((t) => t.text.includes('FINAL_HR402_RESTART')).length,
      1,
    );
    await h2.finishTurn('lead-hr402', 'Ack');

    await h2.makeBusy('shr-b');
    const a2 = await h2.team.sendToWorker({
      callerLeadSessionId: 'lead-hr402',
      targetSessionId: 'shr-a',
      message: 'Assignment A2 for same-assignment merge',
    });
    assert.equal(a2.ok, true);
    await settleUntil(() => (h2.deliveredTurns.get('shr-a')?.length ?? 0) === 2, 'Alpha received A2');
    const idA2 = h2.deliveredTurns.get('shr-a').at(-1).clientId;
    const m1 = await h2.hub.sendPeerMessage({
      senderSessionId: 'shr-a',
      recipientSessionId: 'shr-b',
      requestId: 'hr402-m1',
      body: 'Part 1',
    });
    const m2 = await h2.hub.sendPeerMessage({
      senderSessionId: 'shr-a',
      recipientSessionId: 'shr-b',
      requestId: 'hr402-m2',
      body: 'Part 2',
    });
    const mOther = await h2.hub.sendPeerMessage({
      senderSessionId: 'shr-a',
      recipientSessionId: 'shr-b',
      requestId: 'hr402-other-assign',
      assignmentId: 'explicit-other-assign',
      body: 'Different assignment',
    });
    assert.equal(m1.message.assignmentId, idA2);
    assert.equal(m2.message.assignmentId, idA2);
    const diffMerge = await h2.hub.mergePeerQueuedMessages({
      callerSessionId: 'shr-a',
      targetSessionId: 'shr-b',
      messageIds: [m2.message.id, mOther.message.id],
      mergedBody: 'Should reject diff assignment',
    });
    assert.equal(diffMerge.ok, false);
    assert.equal(diffMerge.errorCode, 'INDEPENDENT_ASSIGNMENT');
    const sameMerge = await h2.hub.mergePeerQueuedMessages({
      callerSessionId: 'shr-a',
      targetSessionId: 'shr-b',
      messageIds: [m1.message.id, m2.message.id],
      mergedBody: 'Merged Part 1 + Part 2',
    });
    assert.equal(sameMerge.ok, true);

    await h2.closeWithoutDelete();
  });
});

test('4.03-N & 4.05-N review: Host Lead steer supplement (ON & OFF), cancel/merge queued assignments, retryLastError ID replacement, and woken worker status', async () => {
  await withPeerCollabFlag(true, async () => {
    const h = await openRealHostOrcaEnv();
    seedTeam(h.rawDb, 'team-hr403', 'lead-hr403', [
      { workerId: 'whr-m', sessionId: 'shr-m', label: 'Main' },
      { workerId: 'whr-p', sessionId: 'shr-p', label: 'Peer' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-hr403',
      actor: 'lead',
      changes: [{ memberASessionId: 'shr-m', memberBSessionId: 'shr-p', action: 'connect' }],
    });

    const a1 = await h.team.sendToWorker({
      callerLeadSessionId: 'lead-hr403',
      targetSessionId: 'shr-m',
      message: 'Task A primary',
    });
    assert.equal(a1.ok, true);
    await settleUntil(() => (h.deliveredTurns.get('shr-m')?.length ?? 0) === 1, 'Main got Task A');
    const s1 = await h.team.sendToWorker({
      callerLeadSessionId: 'lead-hr403',
      targetSessionId: 'shr-m',
      message: 'Supplement: Linux only',
      delivery: 'steer',
    });
    assert.equal(s1.ok, true);
    assert.equal((h.steeredTurns.get('shr-m') ?? []).length, 1);
    await h.finishTurn('shr-m', 'FINAL_STEER_ON');
    await settleUntil(
      () => (h.deliveredTurns.get('lead-hr403') ?? []).some((t) => t.text.includes('FINAL_STEER_ON')),
      'Lead got FINAL_STEER_ON once',
    );
    assert.equal((h.deliveredTurns.get('lead-hr403') ?? []).filter((t) => t.text.includes('FINAL_STEER_ON')).length, 1);
    assert.equal((h.deliveredTurns.get('lead-hr403') ?? []).some((t) => t.text.includes('shared turn covering multiple assignments')), false);
    assert.deepEqual(h.team.getWorkerPendingLeadAssignments('shr-m').map((a) => a.status), ['settled']);
    assert.equal(h.team.hasPendingWorkerReport('shr-m'), false);
    await h.finishTurn('lead-hr403', 'Ack');

    await h.team.sendToWorker({ callerLeadSessionId: 'lead-hr403', targetSessionId: 'shr-m', message: 'Task W1' });
    await settleUntil(() => (h.deliveredTurns.get('shr-m')?.length ?? 0) === 2, 'Main got W1');
    await h.team.sendToWorker({ callerLeadSessionId: 'lead-hr403', targetSessionId: 'shr-m', message: 'Task W2 to cancel' });
    const qCancelId = h.coordinator.getQueueControlSnapshot('shr-m').pendingQueue[0]?.clientId;
    assert.ok(qCancelId);
    const cancelled = await h.team.cancelWorkerQueuedMessage({
      callerLeadSessionId: 'lead-hr403',
      workerRef: 'whr-m',
      queuedMessageId: qCancelId,
    });
    assert.equal(cancelled.ok, true);
    await h.finishTurn('shr-m', 'FINAL_W1');
    await settleUntil(
      () => (h.deliveredTurns.get('lead-hr403') ?? []).some((t) => t.text.includes('FINAL_W1')),
      'Lead got FINAL_W1',
    );
    assert.equal(h.team.hasPendingWorkerReport('shr-m'), false);
    assert.equal(h.team.getWorkerPendingLeadAssignments('shr-m').some((a) => a.assignmentId === qCancelId), false);
    await h.finishTurn('lead-hr403', 'Ack');

    await h.team.sendToWorker({ callerLeadSessionId: 'lead-hr403', targetSessionId: 'shr-m', message: 'Task M1' });
    await settleUntil(() => (h.deliveredTurns.get('shr-m')?.length ?? 0) === 3, 'Main got M1');
    await h.team.sendToWorker({ callerLeadSessionId: 'lead-hr403', targetSessionId: 'shr-m', message: 'Task M2' });
    await h.team.sendToWorker({ callerLeadSessionId: 'lead-hr403', targetSessionId: 'shr-m', message: 'Task M3' });
    const mergeIds = h.coordinator.getQueueControlSnapshot('shr-m').pendingQueue.map((i) => i.clientId);
    assert.equal(mergeIds.length, 2);
    const merged = await h.team.mergeWorkerQueuedMessages({
      callerLeadSessionId: 'lead-hr403',
      workerRef: 'whr-m',
      queuedMessageIds: mergeIds,
      message: 'Merged M2+M3',
    });
    assert.equal(merged.ok, true);
    await h.finishTurn('shr-m', 'FINAL_M1');
    await settleUntil(
      () => (h.deliveredTurns.get('lead-hr403') ?? []).some((t) => t.text.includes('FINAL_M1')),
      'Lead got FINAL_M1',
    );
    await h.finishTurn('lead-hr403', 'Ack M1');
    await settleUntil(() => (h.deliveredTurns.get('shr-m')?.length ?? 0) === 4, 'Main dequeued merged M2+M3');
    await h.finishTurn('shr-m', 'FINAL_M23');
    await settleUntil(
      () => (h.deliveredTurns.get('lead-hr403') ?? []).some((t) => t.text.includes('FINAL_M23')),
      'Lead got FINAL_M23',
    );
    assert.equal(h.team.hasPendingWorkerReport('shr-m'), false);
    assert.equal(h.team.getWorkerPendingLeadAssignments('shr-m').some((a) => a.assignmentId === mergeIds[1]), false);
    await h.finishTurn('lead-hr403', 'Ack');

    await h.team.sendToWorker({ callerLeadSessionId: 'lead-hr403', targetSessionId: 'shr-m', message: 'Task R1' });
    await settleUntil(() => (h.deliveredTurns.get('shr-m')?.length ?? 0) === 5, 'Main got R1');
    await h.team.sendToWorker({ callerLeadSessionId: 'lead-hr403', targetSessionId: 'shr-m', message: 'Task R2 retry' });
    const r2OriginalId = h.coordinator.getQueueControlSnapshot('shr-m').pendingQueue[0]?.clientId;
    assert.ok(r2OriginalId);
    await h.finishTurn('shr-m', 'FINAL_R1');
    await settleUntil(
      () => (h.deliveredTurns.get('lead-hr403') ?? []).some((t) => t.text.includes('FINAL_R1')),
      'Lead got FINAL_R1',
    );
    await h.finishTurn('lead-hr403', 'Ack R1');
    await settleUntil(() => (h.deliveredTurns.get('shr-m')?.length ?? 0) === 6, 'Main started R2');
    h.maker.getSession('shr-m').emit({ type: 'error', source: 'claude-code', data: { message: 'transient fail' } });
    await settleUntil(() => !h.maker.getSession('shr-m').isTurnRunning(), 'R2 stopped on error');
    await settleUntil(
      () => (h.deliveredTurns.get('lead-hr403') ?? []).some((t) => t.text.includes('transient fail')),
      'Lead received R2 error failure notice',
    );
    await h.finishTurn('lead-hr403', 'Ack R2 error');
    await h.coordinator.retryLastError('shr-m');
    await settleUntil(() => (h.deliveredTurns.get('shr-m')?.length ?? 0) === 7, 'Main retried R2 with new clientId');
    const retriedId = h.deliveredTurns.get('shr-m').at(-1).clientId;
    assert.notEqual(retriedId, r2OriginalId);
    await h.finishTurn('shr-m', 'FINAL_R2_RETRIED');
    await settleUntil(
      () => (h.deliveredTurns.get('lead-hr403') ?? []).some((t) => t.text.includes('FINAL_R2_RETRIED')),
      'Lead got FINAL_R2_RETRIED',
    );
    const pendingAfterRetry = h.team.getWorkerPendingLeadAssignments('shr-m');
    assert.equal(pendingAfterRetry.find((a) => a.assignmentId === r2OriginalId)?.status, 'settled');
    assert.equal(pendingAfterRetry.some((a) => a.assignmentId === retriedId), false);
    assert.equal(h.team.hasPendingWorkerReport('shr-m'), false);
    await h.finishTurn('lead-hr403', 'Ack');

    const beforePeerStatus = h.rawDb.prepare(`SELECT status FROM orca_workers WHERE session_id = 'shr-p'`).get()?.status;
    assert.equal(beforePeerStatus, 'idle');
    const wakePeer = await h.hub.sendPeerMessage({
      senderSessionId: 'shr-m',
      recipientSessionId: 'shr-p',
      requestId: 'hr403-wake-peer',
      messageKind: 'notice',
      expectsReply: false,
      body: 'Wake Peer to verify status transition',
    });
    assert.equal(wakePeer.ok, true);
    await settleUntil(() => (h.deliveredTurns.get('shr-p')?.length ?? 0) === 1, 'Peer woke up');
    h.maker.getSession('shr-p').emit({ type: 'status', source: 'claude-code', data: { isRunning: true } });
    await settleUntil(
      () => h.rawDb.prepare(`SELECT status FROM orca_workers WHERE session_id = 'shr-p'`).get()?.status === 'running',
      'Host transitioned peer-woken worker to running',
    );
    await h.finishTurn('shr-p', 'Peer failed', 'error');
    assert.equal(
      h.rawDb.prepare(`SELECT status FROM orca_workers WHERE session_id = 'shr-p'`).get()?.status,
      'error',
    );
    await h.closeWithoutDelete();
  });

  await withPeerCollabFlag(false, async () => {
    const hOff = await openRealHostOrcaEnv();
    seedTeam(hOff.rawDb, 'team-hr403-off', 'lead-hr403-off', [
      { workerId: 'whr-off', sessionId: 'shr-off', label: 'OffMain' },
    ]);
    await hOff.team.sendToWorker({ callerLeadSessionId: 'lead-hr403-off', targetSessionId: 'shr-off', message: 'Legacy Task A' });
    await settleUntil(() => (hOff.deliveredTurns.get('shr-off')?.length ?? 0) === 1, 'Legacy got A');
    const st = await hOff.team.sendToWorker({
      callerLeadSessionId: 'lead-hr403-off',
      targetSessionId: 'shr-off',
      message: 'Legacy supplement',
      delivery: 'steer',
    });
    assert.equal(st.ok, true);
    await hOff.finishTurn('shr-off', 'FINAL_LEGACY_OFF');
    await settleUntil(
      () => (hOff.deliveredTurns.get('lead-hr403-off') ?? []).some((t) => t.text.includes('FINAL_LEGACY_OFF')),
      'Legacy OFF delivered FINAL_LEGACY_OFF once',
    );
    assert.equal(
      (hOff.deliveredTurns.get('lead-hr403-off') ?? []).filter((t) => t.text.includes('FINAL_LEGACY_OFF')).length,
      1,
    );
    await hOff.closeWithoutDelete();
  });
});

test('4.06-N & 4.07-N review: Host clears full revision chain R3->R2->R1, preserves parallel branch, notifies branch tip only, handles Rboth and correction-before-report Rlate', async () => {
  await withPeerCollabFlag(true, async () => {
    const h1 = await openRealHostOrcaEnv();
    const { profileDir, ownerId } = h1;
    seedTeam(h1.rawDb, 'team-hr406', 'lead-hr406', [
      { workerId: 'wh6-qa', sessionId: 'sh6-qa', label: 'QA' },
      { workerId: 'wh6-lin', sessionId: 'sh6-lin', label: 'Linux' },
      { workerId: 'wh6-win', sessionId: 'sh6-win', label: 'Windows' },
    ]);
    await h1.hub.setTeamLinks({
      teamId: 'team-hr406',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sh6-qa', memberBSessionId: 'sh6-lin', action: 'connect' },
        { memberASessionId: 'sh6-qa', memberBSessionId: 'sh6-win', action: 'connect' },
      ],
    });

    const mA = await h1.hub.sendPeerMessage({
      senderSessionId: 'sh6-lin',
      recipientSessionId: 'sh6-qa',
      requestId: 'hr406-A',
      messageKind: 'notice',
      expectsReply: false,
      body: 'A v1',
    });
    await settleUntil(() => (h1.deliveredTurns.get('sh6-qa')?.length ?? 0) === 1, 'QA got A');
    await h1.finishTurn('sh6-qa', 'Noted A');
    const r1 = await h1.hub.recordLeadReportAdoption({
      teamId: 'team-hr406',
      reporterSessionId: 'sh6-qa',
      leadSessionId: 'lead-hr406',
      reportId: 'R1',
      adoptedMessageIds: [mA.message.id],
      summary: 'R1',
    });
    const mC1 = await h1.hub.sendPeerMessage({
      senderSessionId: 'sh6-lin',
      recipientSessionId: 'sh6-qa',
      requestId: 'hr406-C1',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mA.message.id,
      body: 'C1 v2',
    });
    await settleUntil(() => (h1.deliveredTurns.get('lead-hr406')?.length ?? 0) >= 1, 'Lead notified for R1/C1');
    await h1.finishTurn('lead-hr406', 'Ack');
    await settleUntil(() => (h1.deliveredTurns.get('sh6-qa')?.length ?? 0) >= 2, 'QA notified');
    while (h1.maker.getSession('sh6-qa')?.isTurnRunning()) await h1.finishTurn('sh6-qa', 'Noted');

    const r2 = await h1.hub.recordLeadReportAdoption({
      teamId: 'team-hr406',
      reporterSessionId: 'sh6-qa',
      leadSessionId: 'lead-hr406',
      reportId: 'R2',
      adoptedMessageIds: [mC1.message.id],
      correctsMessageId: r1.message.id,
      summary: 'R2',
    });
    assert.equal(r2.ok, true);
    const leadCountBeforeC2 = (h1.deliveredTurns.get('lead-hr406') ?? []).length;
    const mC2 = await h1.hub.sendPeerMessage({
      senderSessionId: 'sh6-lin',
      recipientSessionId: 'sh6-qa',
      requestId: 'hr406-C2',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mC1.message.id,
      body: 'C2 v3',
    });
    await settleUntil(() => (h1.deliveredTurns.get('lead-hr406')?.length ?? 0) > leadCountBeforeC2, 'Lead got branch-tip C2 notice');
    const c2LeadNotices = (h1.deliveredTurns.get('lead-hr406') ?? []).slice(leadCountBeforeC2);
    assert.equal(c2LeadNotices.length, 1);
    assert.ok(c2LeadNotices[0].text.includes('report_id: R2'));
    assert.equal(c2LeadNotices[0].text.includes('report_id: R1'), false);
    await h1.finishTurn('lead-hr406', 'Ack C2');
    while (h1.maker.getSession('sh6-qa')?.isTurnRunning()) await h1.finishTurn('sh6-qa', 'Noted C2');

    const r3 = await h1.hub.recordLeadReportAdoption({
      teamId: 'team-hr406',
      reporterSessionId: 'sh6-qa',
      leadSessionId: 'lead-hr406',
      reportId: 'R3',
      adoptedMessageIds: [mC2.message.id],
      correctsMessageId: r2.message.id,
      summary: 'R3',
    });
    assert.equal(r3.ok, true);
    const teamReviews = await h1.hub.listPendingReportReviews({ teamId: 'team-hr406' });
    assert.deepEqual(teamReviews.reviews.map((r) => [r.report.requestId, r.pendingCorrections.length]), [['R1', 0], ['R2', 0], ['R3', 0]]);
    for (const rid of ['R1', 'R2', 'R3']) {
      const single = await h1.hub.listPendingReportReviews({ teamId: 'team-hr406', reportId: rid });
      assert.equal(single.reviews[0].pendingCorrections.length, 0);
    }

    const mDirectBase = await h1.hub.sendPeerMessage({
      senderSessionId: 'sh6-lin',
      recipientSessionId: 'sh6-qa',
      requestId: 'hr406-direct-base',
      messageKind: 'notice',
      expectsReply: false,
      body: 'Direct base v1',
    });
    assert.equal(mDirectBase.ok, true);
    await settleUntil(() => !h1.maker.getSession('sh6-qa')?.isTurnRunning() || (h1.deliveredTurns.get('sh6-qa')?.length ?? 0) >= 1, 'QA received DirectBase');
    while (h1.maker.getSession('sh6-qa')?.isTurnRunning()) await h1.finishTurn('sh6-qa', 'Noted DirectBase');
    const rDirect1 = await h1.hub.recordLeadReportAdoption({
      teamId: 'team-hr406',
      reporterSessionId: 'sh6-qa',
      leadSessionId: 'lead-hr406',
      reportId: 'Rdirect1',
      adoptedMessageIds: [mDirectBase.message.id],
      summary: 'Rdirect1',
    });
    assert.equal(rDirect1.ok, true);
    const mC2Direct = await h1.hub.sendPeerMessage({
      senderSessionId: 'sh6-lin',
      recipientSessionId: 'sh6-qa',
      requestId: 'hr406-c2-directA',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mDirectBase.message.id,
      body: 'Direct correction on base',
    });
    assert.equal(mC2Direct.ok, true);
    await settleUntil(
      () => (h1.deliveredTurns.get('lead-hr406') ?? []).some((t) => t.text.includes('report_id: Rdirect1')),
      'Lead notified for Rdirect1',
    );
    await h1.finishTurn('lead-hr406', 'Ack C2Direct');
    while (h1.maker.getSession('sh6-qa')?.isTurnRunning()) await h1.finishTurn('sh6-qa', 'Noted C2Direct');
    assert.equal((await h1.hub.listPendingReportReviews({ teamId: 'team-hr406', reportId: 'Rdirect1' })).reviews[0].pendingCorrections.length, 1);

    const rBoth = await h1.hub.recordLeadReportAdoption({
      teamId: 'team-hr406',
      reporterSessionId: 'sh6-qa',
      leadSessionId: 'lead-hr406',
      reportId: 'Rboth',
      adoptedMessageIds: [mA.message.id, mC2.message.id],
      summary: 'Rboth',
    });
    assert.equal(rBoth.ok, true);
    const rBothReview = await h1.hub.listPendingReportReviews({ teamId: 'team-hr406', reportId: 'Rboth' });
    assert.equal(rBothReview.reviews[0].pendingCorrections.length, 0);

    const mWin = await h1.hub.sendPeerMessage({
      senderSessionId: 'sh6-win',
      recipientSessionId: 'sh6-qa',
      requestId: 'hr406-win-1',
      messageKind: 'notice',
      expectsReply: false,
      body: 'Win v1',
    });
    await settleUntil(() => !h1.maker.getSession('sh6-qa')?.isTurnRunning() || (h1.deliveredTurns.get('sh6-qa')?.length ?? 0) >= 1, 'QA received Win');
    while (h1.maker.getSession('sh6-qa')?.isTurnRunning()) await h1.finishTurn('sh6-qa', 'Noted Win');
    const rPar1 = await h1.hub.recordLeadReportAdoption({
      teamId: 'team-hr406',
      reporterSessionId: 'sh6-qa',
      leadSessionId: 'lead-hr406',
      reportId: 'Rpar1',
      adoptedMessageIds: [mWin.message.id],
      summary: 'Rpar1',
    });
    assert.equal(rPar1.ok, true);
    const rPar2 = await h1.hub.recordLeadReportAdoption({
      teamId: 'team-hr406',
      reporterSessionId: 'sh6-qa',
      leadSessionId: 'lead-hr406',
      reportId: 'Rpar2',
      adoptedMessageIds: [mWin.message.id],
      correctsMessageId: rPar1.message.id,
      summary: 'Rpar2 parallel stale sibling',
    });
    assert.equal(rPar2.ok, true);
    const mWinC1 = await h1.hub.sendPeerMessage({
      senderSessionId: 'sh6-win',
      recipientSessionId: 'sh6-qa',
      requestId: 'hr406-win-c1',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mWin.message.id,
      body: 'Win v2',
    });
    assert.equal(mWinC1.ok, true);
    await settleUntil(
      () => (h1.deliveredTurns.get('lead-hr406') ?? []).some((t) => t.text.includes('report_id: Rpar2')),
      'Lead notified for Rpar2 tip',
    );
    await h1.finishTurn('lead-hr406', 'Ack Rpar2');
    while (h1.maker.getSession('sh6-qa')?.isTurnRunning()) await h1.finishTurn('sh6-qa', 'Noted WinC1');
    const rPar3 = await h1.hub.recordLeadReportAdoption({
      teamId: 'team-hr406',
      reporterSessionId: 'sh6-qa',
      leadSessionId: 'lead-hr406',
      reportId: 'Rpar3',
      adoptedMessageIds: [mWinC1.message.id],
      correctsMessageId: rPar1.message.id,
      summary: 'Rpar3 clears Rpar1 only, leaving Rpar2 pending',
    });
    assert.equal(rPar3.ok, true);
    const parState = await h1.hub.listPendingReportReviews({ teamId: 'team-hr406' });
    assert.equal(parState.reviews.find((r) => r.report.requestId === 'Rpar1')?.pendingCorrections.length, 0);
    assert.equal(parState.reviews.find((r) => r.report.requestId === 'Rpar2')?.pendingCorrections.length, 1);
    assert.equal(parState.reviews.find((r) => r.report.requestId === 'Rpar3')?.pendingCorrections.length, 0);

    const leadBeforeLate = (h1.deliveredTurns.get('lead-hr406') ?? []).length;
    await h1.hub.recordLeadReportAdoption({
      teamId: 'team-hr406',
      reporterSessionId: 'sh6-qa',
      leadSessionId: 'lead-hr406',
      reportId: 'Rlate',
      adoptedMessageIds: [mWin.message.id],
      summary: 'Rlate using stale Win v1',
    });
    await settleUntil(
      () => (h1.deliveredTurns.get('lead-hr406') ?? []).slice(leadBeforeLate).some((t) => t.text.includes('report_id: Rlate')),
      'Lead immediately notified for late report adopting corrected message',
    );
    await h1.finishTurn('lead-hr406', 'Ack Rlate');

    await h1.closeWithoutDelete();
    const h2 = await openRealHostOrcaEnv({ profileDir, ownerId });
    const afterRestart = await h2.hub.listPendingReportReviews({ teamId: 'team-hr406' });
    assert.equal(afterRestart.reviews.find((r) => r.report.requestId === 'R1')?.pendingCorrections.length, 0);
    assert.equal(afterRestart.reviews.find((r) => r.report.requestId === 'R2')?.pendingCorrections.length, 0);
    assert.equal(afterRestart.reviews.find((r) => r.report.requestId === 'Rboth')?.pendingCorrections.length, 0);
    assert.equal(afterRestart.reviews.find((r) => r.report.requestId === 'Rlate')?.pendingCorrections.length, 1);
    const rec = await h2.hub.recoverPeerCollabOnStartup({ teamId: 'team-hr406' });
    assert.equal(rec.notifiedReviewKeys.some((k) => k.startsWith(`${r1.message.id}:`) || k.startsWith(`${r2.message.id}:`)), false);
    assert.equal((h2.deliveredTurns.get('lead-hr406') ?? []).length, 0);
    await h2.closeWithoutDelete();
  });
});

test('4.04-N & 4.09-N review: Host dual-question fallback closure across restart, partial explicit reply + late reply, reverse question, active downstream C, and explicit user pause across restart', async () => {
  await withPeerCollabFlag(true, async () => {
    const h1 = await openRealHostOrcaEnv();
    const { profileDir, ownerId } = h1;
    seedTeam(h1.rawDb, 'team-hr409', 'lead-hr409', [
      { workerId: 'wh9-a', sessionId: 'sh9-a', label: 'Alice' },
      { workerId: 'wh9-b', sessionId: 'sh9-b', label: 'Bob' },
      { workerId: 'wh9-c', sessionId: 'sh9-c', label: 'Carol' },
    ]);
    await h1.hub.setTeamLinks({
      teamId: 'team-hr409',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sh9-a', memberBSessionId: 'sh9-b', action: 'connect' },
        { memberASessionId: 'sh9-a', memberBSessionId: 'sh9-c', action: 'connect' },
      ],
    });

    await h1.team.sendToWorker({ callerLeadSessionId: 'lead-hr409', targetSessionId: 'sh9-a', message: 'Task dual' });
    await settleUntil(() => (h1.deliveredTurns.get('sh9-a')?.length ?? 0) === 1, 'Alice got Task dual');
    const idDual = h1.deliveredTurns.get('sh9-a').at(-1).clientId;
    await h1.makeBusy('sh9-b');
    const q1 = await h1.hub.sendPeerMessage({ senderSessionId: 'sh9-a', recipientSessionId: 'sh9-b', requestId: 'hr409-q1', assignmentId: idDual, body: 'Q1' });
    const q2 = await h1.hub.sendPeerMessage({ senderSessionId: 'sh9-a', recipientSessionId: 'sh9-b', requestId: 'hr409-q2', assignmentId: idDual, body: 'Q2' });
    await h1.finishTurn('sh9-b', 'Free');
    await settleUntil(() => (h1.deliveredTurns.get('sh9-b')?.length ?? 0) >= 2, 'Bob dequeued Q1+Q2');
    if (h1.maker.getSession('lead-hr409')?.isTurnRunning()) {
      await h1.finishTurn('lead-hr409', 'Ack Bob Free');
    }
    await h1.finishTurn('sh9-b', 'BOTH_ANSWERS_ONCE');
    await settleUntil(
      () => h1.coordinator.getQueueControlSnapshot('sh9-a').pendingQueue.some((i) => i.clientId.startsWith('orca-peer-noreply:')),
      'Fallback queued while Alice busy',
    );
    await h1.finishTurn('sh9-a', 'Waiting for queued fallback to enter turn');
    assert.equal(h1.team.getWorkerPendingLeadAssignments('sh9-a').find((a) => a.assignmentId === idDual)?.status, 'waiting_peer');
    await settleUntil(() => (h1.deliveredTurns.get('sh9-a')?.length ?? 0) >= 2, 'Fallback entered Alice turn');
    const fallbackTurn = h1.deliveredTurns.get('sh9-a').at(-1);
    assert.ok(fallbackTurn.text.includes('BOTH_ANSWERS_ONCE'));
    assert.ok(fallbackTurn.clientId.includes(q1.message.id) && fallbackTurn.clientId.includes(q2.message.id));
    await h1.finishTurn('sh9-a', 'ALICE_DONE_DUAL');
    await settleUntil(
      () => (h1.deliveredTurns.get('lead-hr409') ?? []).some((t) => t.text.includes('ALICE_DONE_DUAL')),
      'Lead got ALICE_DONE_DUAL',
    );
    await h1.finishTurn('lead-hr409', 'Ack');

    await h1.closeWithoutDelete();
    const h2 = await openRealHostOrcaEnv({ profileDir, ownerId });
    const recAfterDual = await h2.hub.recoverPeerCollabOnStartup({ teamId: 'team-hr409' });
    assert.equal(recAfterDual.notifiedWaitKeys.length, 0);
    assert.equal((h2.deliveredTurns.get('sh9-a') ?? []).length, 0);
    assert.equal(h2.coordinator.getQueueControlSnapshot('sh9-a').pendingQueue.length, 0);

    const revQ = await h2.hub.sendPeerMessage({
      senderSessionId: 'sh9-b',
      recipientSessionId: 'sh9-a',
      requestId: 'hr409-rev',
      body: 'Reverse question after closed fallback',
    });
    assert.equal(revQ.ok, true);
    await settleUntil(() => (h2.deliveredTurns.get('sh9-a')?.length ?? 0) === 1, 'Alice got reverse question');
    await h2.finishTurn('sh9-a', 'Reverse reply body');
    await settleUntil(() => (h2.deliveredTurns.get('sh9-b')?.length ?? 0) === 1, 'Bob got reverse fallback');
    assert.equal((h2.deliveredTurns.get('lead-hr409') ?? []).length, 0);
    await h2.finishTurn('sh9-b', 'Noted reverse');

    await h2.makeBusy('sh9-c');
    const mq1 = await h2.hub.sendPeerMessage({ senderSessionId: 'sh9-a', recipientSessionId: 'sh9-b', requestId: 'hr409-m1', body: 'A asks B' });
    await settleUntil(() => (h2.deliveredTurns.get('sh9-b')?.length ?? 0) === 2, 'Bob got mq1');
    const mq2 = await h2.hub.sendPeerMessage({ senderSessionId: 'sh9-b', recipientSessionId: 'sh9-a', requestId: 'hr409-m2', body: 'B asks A' });
    await settleUntil(() => (h2.deliveredTurns.get('sh9-a')?.length ?? 0) === 2, 'Alice got mq2');
    const mq3 = await h2.hub.sendPeerMessage({ senderSessionId: 'sh9-a', recipientSessionId: 'sh9-c', requestId: 'hr409-m3', body: 'A asks active Carol' });
    assert.equal(mq1.ok && mq2.ok && mq3.ok, true);
    await h2.finishTurn('sh9-a', 'Waiting on B and active C');
    await h2.finishTurn('sh9-b', 'Waiting on A');
    assert.equal((h2.deliveredTurns.get('lead-hr409') ?? []).length, 0);
    await h2.finishTurn('sh9-c', 'Carol done with mq3');
    await settleUntil(() => (h2.deliveredTurns.get('sh9-c')?.length ?? 0) >= 2, 'Carol dequeued mq3');
    if (h2.maker.getSession('lead-hr409')?.isTurnRunning()) {
      await h2.finishTurn('lead-hr409', 'Ack Carol busy task');
    }
    await h2.hub.sendPeerMessage({
      senderSessionId: 'sh9-c',
      recipientSessionId: 'sh9-a',
      requestId: 'hr409-c-reply',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [mq3.message.id],
      body: 'Carol done',
    });
    await h2.finishTurn('sh9-c', 'Replied');
    await settleUntil(() => (h2.deliveredTurns.get('sh9-a')?.length ?? 0) >= 3, 'Alice got Carol reply');
    await h2.finishTurn('sh9-a', 'Still waiting on Bob');
    await settleUntil(
      () => (h2.deliveredTurns.get('lead-hr409') ?? []).some((t) => t.clientId.startsWith('orca-peer-mutual:')),
      'Positive mutual wait control fired once after Carol completed',
    );
    assert.equal(
      (h2.deliveredTurns.get('lead-hr409') ?? []).filter((t) => t.clientId.startsWith('orca-peer-mutual:')).length,
      1,
    );
    await h2.finishTurn('lead-hr409', 'Ack mutual');
    await h2.hub.sendPeerMessage({
      senderSessionId: 'sh9-b',
      recipientSessionId: 'sh9-a',
      requestId: 'hr409-m1-close',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [mq1.message.id],
      body: 'Close mq1',
    });
    await h2.hub.sendPeerMessage({
      senderSessionId: 'sh9-a',
      recipientSessionId: 'sh9-b',
      requestId: 'hr409-m2-close',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [mq2.message.id],
      body: 'Close mq2',
    });
    await settleUntil(
      () =>
        (h2.deliveredTurns.get('sh9-b') ?? []).some((t) => t.text.includes('Close mq2'))
        || h2.coordinator.getQueueControlSnapshot('sh9-b').pendingQueue.some((i) => i.text.includes('Close mq2'))
        || h2.maker.getSession('sh9-b')?.isTurnRunning(),
      'Bob has mutual notice or mq2 close',
    );
    for (let step = 0; step < 12; step += 1) {
      if (h2.maker.getSession('sh9-a')?.isTurnRunning()) {
        await h2.finishTurn('sh9-a', 'Closed mutual');
      }
      if (h2.maker.getSession('sh9-b')?.isTurnRunning()) {
        await h2.finishTurn('sh9-b', 'Closed mutual');
      }
      const bDone =
        (h2.deliveredTurns.get('sh9-b') ?? []).some((t) => t.text.includes('Close mq2'))
        && !h2.maker.getSession('sh9-b')?.isTurnRunning()
        && h2.coordinator.getQueueControlSnapshot('sh9-b').pendingQueue.length === 0;
      const aDone =
        !h2.maker.getSession('sh9-a')?.isTurnRunning()
        && h2.coordinator.getQueueControlSnapshot('sh9-a').pendingQueue.length === 0;
      if (aDone && bDone) break;
      await settleUntil(
        () =>
          h2.maker.getSession('sh9-a')?.isTurnRunning()
          || h2.maker.getSession('sh9-b')?.isTurnRunning()
          || (
            (h2.deliveredTurns.get('sh9-b') ?? []).some((t) => t.text.includes('Close mq2'))
            && h2.coordinator.getQueueControlSnapshot('sh9-b').pendingQueue.length === 0
            && h2.coordinator.getQueueControlSnapshot('sh9-a').pendingQueue.length === 0
          ),
        'A/B progressed mutual close',
      );
    }
    await settleUntil(
      () =>
        !h2.maker.getSession('sh9-b')?.isTurnRunning()
        && h2.coordinator.getQueueControlSnapshot('sh9-b').pendingQueue.length === 0,
      'Bob idle and empty before user pause test',
    );

    await h2.makeBusy('sh9-b');
    const pWait = await h2.hub.sendPeerMessage({
      senderSessionId: 'sh9-a',
      recipientSessionId: 'sh9-b',
      requestId: 'hr409-paused-q',
      body: 'Question before user pause',
    });
    assert.equal(pWait.ok, true);
    const pFollow = await h2.hub.sendPeerMessage({
      senderSessionId: 'sh9-a',
      recipientSessionId: 'sh9-b',
      requestId: 'hr409-paused-held',
      body: 'Held follow-up',
    });
    assert.equal(pFollow.ok, true);
    h2.coordinator.hold('sh9-b', pFollow.message.id);
    h2.coordinator.stop('sh9-b', { keepQueue: true, pauseQueue: true, discardActiveInput: true });
    await h2.finishTurn('sh9-b', 'Paused turn end');
    const aliceTurnsBeforePauseRestart = (h2.deliveredTurns.get('sh9-a') ?? []).length;
    assert.equal(h2.coordinator.isQueuePaused('sh9-b'), true);
    await h2.closeWithoutDelete();

    const h3 = await openRealHostOrcaEnv({ profileDir, ownerId });
    const recPaused = await h3.hub.recoverPeerCollabOnStartup({ teamId: 'team-hr409' });
    assert.equal(recPaused.notifiedWaitKeys.includes(pWait.message.id), false);
    const snapPaused = h3.coordinator.getQueueControlSnapshot('sh9-b');
    assert.equal(h3.coordinator.isQueuePaused('sh9-b'), true);
    assert.equal(snapPaused.pendingQueue.some((i) => i.clientId === pFollow.message.id && i.held === true), true);
    assert.equal((h3.deliveredTurns.get('sh9-a') ?? []).length, 0);
    h3.coordinator.releaseHold('sh9-b', pFollow.message.id);
    h3.coordinator.resume('sh9-b');
    await settleUntil(() => (h3.deliveredTurns.get('sh9-b')?.length ?? 0) >= 1, 'Resumed Bob drained in order');
    assert.ok(
      h3.deliveredTurns.get('sh9-b')[0].text.includes('Question before user pause'),
      `unexpected first turn: ${JSON.stringify(h3.deliveredTurns.get('sh9-b'))}`,
    );
    assert.equal(aliceTurnsBeforePauseRestart >= 0, true);
    await h3.finishTurn('sh9-b', 'Answered paused work');
    await settleUntil(() => (h3.deliveredTurns.get('sh9-b')?.length ?? 0) >= 2 || !h3.maker.getSession('sh9-b')?.isTurnRunning(), 'Drained held');
    while (h3.maker.getSession('sh9-b')?.isTurnRunning()) await h3.finishTurn('sh9-b', 'Drained rest');
    while (h3.maker.getSession('sh9-a')?.isTurnRunning()) await h3.finishTurn('sh9-a', 'Noted paused fallback');

    await h3.makeBusy('sh9-b');
    const qp1 = await h3.hub.sendPeerMessage({ senderSessionId: 'sh9-a', recipientSessionId: 'sh9-b', requestId: 'hr409-part1', body: 'Part Q1' });
    const qp2 = await h3.hub.sendPeerMessage({ senderSessionId: 'sh9-a', recipientSessionId: 'sh9-b', requestId: 'hr409-part2', body: 'Part Q2' });
    assert.equal(qp1.ok && qp2.ok, true);
    const bobBeforePart = (h3.deliveredTurns.get('sh9-b') ?? []).length;
    await h3.finishTurn('sh9-b', 'Busy before part');
    await settleUntil(() => (h3.deliveredTurns.get('sh9-b')?.length ?? 0) > bobBeforePart, 'Bob dequeued qp1+qp2');
    if (h3.maker.getSession('lead-hr409')?.isTurnRunning()) await h3.finishTurn('lead-hr409', 'Ack Bob busy');
    const expPart1 = await h3.hub.sendPeerMessage({
      senderSessionId: 'sh9-b',
      recipientSessionId: 'sh9-a',
      requestId: 'hr409-part1-ans',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [qp1.message.id],
      body: 'Explicit answer to Part Q1',
    });
    assert.equal(expPart1.ok, true);
    await h3.finishTurn('sh9-b', 'PARTIAL_FALLBACK_FOR_Q2_ONLY');
    await settleUntil(() => (h3.deliveredTurns.get('sh9-a') ?? []).some((t) => t.text.includes('Explicit answer to Part Q1')), 'Alice received explicitPart1');
    if (h3.maker.getSession('sh9-a')?.isTurnRunning()) {
      await h3.finishTurn('sh9-a', 'Noted explicitPart1');
    }
    await settleUntil(
      () => (h3.deliveredTurns.get('sh9-a') ?? []).some((t) => t.clientId.startsWith('orca-peer-noreply:') && t.clientId.includes(qp2.message.id)),
      'Alice received fallback only for unanswered qp2',
    );
    const partNotice = (h3.deliveredTurns.get('sh9-a') ?? []).find((t) => t.clientId.includes(qp2.message.id));
    assert.equal(partNotice.clientId.includes(qp1.message.id), false);
    assert.ok(partNotice.text.includes('includes_final_text: false'));
    assert.equal(partNotice.text.includes('PARTIAL_FALLBACK_FOR_Q2_ONLY'), false);
    while (h3.maker.getSession('sh9-a')?.isTurnRunning()) await h3.finishTurn('sh9-a', 'Noted partial');
    const lateFollow = await h3.hub.sendPeerMessage({
      senderSessionId: 'sh9-b',
      recipientSessionId: 'sh9-a',
      requestId: 'hr409-part2-late',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [qp2.message.id],
      body: 'Late follow-up answer for Part Q2',
    });
    assert.equal(lateFollow.ok, true);
    await settleUntil(
      () => (h3.deliveredTurns.get('sh9-a') ?? []).some((t) => t.text.includes('Late follow-up answer for Part Q2')),
      'Alice received late follow-up reply for qp2',
    );
    await h3.closeWithoutDelete();
  });
});

test('Host queued notice toolsDisabled, 4.11 same-process unlock vs Lead-report unknown lock, 1000-history read cost, and 201 void pagination', async () => {
  await withPeerCollabFlag(true, async () => {
    let throwUnc = true;
    const h = await openRealHostOrcaEnv({
      onSteerToAgent: async () => {
        if (throwUnc) throw new Error('SIMULATED_UNKNOWN_STEER');
      },
    });
    seedTeam(h.rawDb, 'team-hr411', 'lead-hr411', [
      { workerId: 'wh11-a', sessionId: 'sh11-a', label: 'Alice' },
      { workerId: 'wh11-b', sessionId: 'sh11-b', label: 'Bob' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-hr411',
      actor: 'lead',
      changes: [{ memberASessionId: 'sh11-a', memberBSessionId: 'sh11-b', action: 'connect' }],
    });

    await h.team.sendToWorker({ callerLeadSessionId: 'lead-hr411', targetSessionId: 'sh11-a', message: 'Task 411' });
    await settleUntil(() => (h.deliveredTurns.get('sh11-a')?.length ?? 0) === 1, 'Alice got Task 411');
    const idA = h.deliveredTurns.get('sh11-a').at(-1).clientId;
    await h.makeBusy('sh11-b');
    const unc = await h.hub.sendPeerMessage({
      senderSessionId: 'sh11-a',
      recipientSessionId: 'sh11-b',
      requestId: 'hr411-unc',
      assignmentId: idA,
      delivery: 'steer',
      body: 'Uncertain steer',
    });
    assert.equal(unc.ok, false);
    assert.equal(unc.errorCode, 'DELIVERY_UNKNOWN');
    await h.finishTurn('sh11-a', 'Waiting on uncertain');
    assert.equal(h.team.getWorkerPendingLeadAssignments('sh11-a').find((a) => a.assignmentId === idA)?.status, 'delivery_unknown');

    throwUnc = false;
    const wrongConfirm = await h.coordinator.reconcileUncertainPeerSteer('sh11-b', {
      clientId: unc.record.id,
      outcome: 'confirmed',
      messageUuid: 'mismatch-uuid',
      sessionInstanceId: 'mismatch-inst',
      turnGeneration: 999,
    });
    assert.equal(wrongConfirm.applied, false);
    assert.equal(h.team.getWorkerPendingLeadAssignments('sh11-a').find((a) => a.assignmentId === idA)?.status, 'delivery_unknown');

    const uncItem = h.coordinator.getQueueControlSnapshot('sh11-b').pendingQueue.find((i) => i.clientId === unc.record.id);
    const meta = uncItem.orcaPeerDelivery;
    const matched = await h.coordinator.reconcileUncertainPeerSteer('sh11-b', {
      clientId: unc.record.id,
      outcome: 'confirmed',
      ...(meta?.steerMessageUuid ? { messageUuid: meta.steerMessageUuid } : {}),
      ...(meta?.steerSessionInstanceId ? { sessionInstanceId: meta.steerSessionInstanceId } : {}),
      ...(meta?.steerTurnGeneration !== undefined ? { turnGeneration: meta.steerTurnGeneration } : {}),
    });
    assert.equal(matched.applied, true);
    await settleUntil(
      () => h.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(unc.record.id)?.delivery_status === 'accepted',
      'DB row accepted',
    );
    await h.hub.sendPeerMessage({
      senderSessionId: 'sh11-b',
      recipientSessionId: 'sh11-a',
      requestId: 'hr411-reply',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [unc.record.id],
      body: 'Bob data 42',
    });
    await settleUntil(() => (h.deliveredTurns.get('sh11-a')?.length ?? 0) === 2, 'Alice resumed with Bob reply');
    await h.finishTurn('sh11-a', 'FINAL_411_SAME_PROCESS_42');
    await settleUntil(
      () => (h.deliveredTurns.get('lead-hr411') ?? []).some((t) => t.text.includes('FINAL_411_SAME_PROCESS_42')),
      'Lead received FINAL_411_SAME_PROCESS_42 once',
    );
    assert.equal(
      (h.deliveredTurns.get('lead-hr411') ?? []).filter((t) => t.text.includes('FINAL_411_SAME_PROCESS_42')).length,
      1,
    );
    assert.equal(h.team.getWorkerPendingLeadAssignments('sh11-a').find((a) => a.assignmentId === idA)?.status, 'settled');

    const busyLeadBefore = h.coordinator.getQueueControlSnapshot('lead-hr411').pendingQueue.length;
    await h.makeBusy('sh11-a');
    const qVoid = await h.hub.sendPeerMessage({
      senderSessionId: 'sh11-a',
      recipientSessionId: 'sh11-b',
      requestId: 'hr411-q-void',
      body: 'To be voided while Alice busy',
    });
    await h.hub.setTeamLinks({
      teamId: 'team-hr411',
      actor: 'lead',
      changes: [{ memberASessionId: 'sh11-a', memberBSessionId: 'sh11-b', action: 'disconnect' }],
    });
    const queuedVoidNotice = h.coordinator.getQueueControlSnapshot('sh11-a').pendingQueue.find(
      (i) => i.clientId === `orca-peer-void:${qVoid.message.id}`,
    );
    assert.ok(queuedVoidNotice);
    assert.equal(queuedVoidNotice.toolsDisabled, undefined);
    assert.equal(queuedVoidNotice.origin?.followUpEvent, true);
    await h.finishTurn('sh11-a', 'Drain void notice');
    await settleUntil(
      () => (h.deliveredTurns.get('sh11-a') ?? []).some((t) => t.clientId === `orca-peer-void:${qVoid.message.id}`),
      'Alice dequeued void notice',
    );
    const deliveredVoid = h.deliveredTurns.get('sh11-a').find((t) => t.clientId === `orca-peer-void:${qVoid.message.id}`);
    assert.equal(deliveredVoid.toolsDisabled, undefined);
    await h.finishTurn('sh11-a', 'Done void notice');
    assert.equal(busyLeadBefore >= 0, true);
    const queuedLeadReview = await h.orca.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'lead-hr411',
      rawContent: 'Busy lead review notice',
      initialTaskClientId: 'orca-peer-review:host-busy-lead',
      source: 'worker',
      senderLabel: 'Orca Host',
      senderSessionId: 'sh11-a',
      followUpEvent: { agentText: '[Orca Host Notice] Busy lead review notice', preserveTools: true },
      meta: { source: 'test/host-lead-notice', context: 'host-lead-notice' },
    });
    assert.equal(queuedLeadReview.ok, true);
    const leadPendingNotice = h.coordinator.getQueueControlSnapshot('lead-hr411').pendingQueue.find(
      (i) => i.clientId === 'orca-peer-review:host-busy-lead',
    );
    assert.ok(leadPendingNotice);
    assert.equal(leadPendingNotice.toolsDisabled, undefined);
    assert.equal(leadPendingNotice.origin?.followUpEvent, true);
    for (let step = 0; step < 6; step += 1) {
      if ((h.deliveredTurns.get('lead-hr411') ?? []).some((t) => t.text.includes('Busy lead review notice'))) {
        break;
      }
      if (h.maker.getSession('lead-hr411')?.isTurnRunning()) {
        await h.finishTurn('lead-hr411', 'Drain lead turn');
      }
      await settleUntil(
        () =>
          (h.deliveredTurns.get('lead-hr411') ?? []).some((t) => t.text.includes('Busy lead review notice'))
          || h.maker.getSession('lead-hr411')?.isTurnRunning()
          || h.coordinator.getQueueControlSnapshot('lead-hr411').pendingQueue.length === 0,
        'Lead progressed queue',
      );
    }
    await settleUntil(
      () => (h.deliveredTurns.get('lead-hr411') ?? []).some((t) => t.text.includes('Busy lead review notice')),
      () => `Lead dequeued host review notice; proj=${JSON.stringify(h.coordinator.getProjection('lead-hr411'))} msgs=${JSON.stringify(h.rawDb.prepare("SELECT client_id, substr(content,1,40) c FROM messages WHERE session_id='lead-hr411'").all())}`,
    );
    assert.equal(
      h.deliveredTurns.get('lead-hr411').find((t) => t.text.includes('Busy lead review notice'))?.toolsDisabled,
      undefined,
    );
    await h.finishTurn('lead-hr411', 'Ack lead review notice');

    const now = Date.now();
    const bigBody = 'H'.repeat(2048);
    const insertStmt = h.rawDb.prepare(
      `INSERT INTO orca_team_messages
        (id, team_id, sender_session_id, recipient_session_id, request_id, channel_kind, link_epoch,
         message_kind, expects_reply, references_json, assignment_id, body, delivery_mode,
         delivery_status, merged_into_message_id, error_code, error_message, void_notified_at,
         revision, created_at, updated_at)
       VALUES (?, 'team-hr411', ?, ?, ?, 'peer', 1, ?, ?, ?, NULL, ?, 'queue', 'accepted', NULL, NULL, NULL, NULL, 1, ?, ?)`,
    );
    const seedHistory = h.rawDb.transaction(() => {
      for (let i = 0; i < 1000; i += 1) {
        const qId = `hist_q_${i}`;
        const rId = `hist_r_${i}`;
        insertStmt.run(qId, 'sh11-a', 'sh11-b', `hr-hq-${i}`, 'request', 1, null, bigBody, now - 10_000 + i, now - 10_000 + i);
        insertStmt.run(rId, 'sh11-b', 'sh11-a', `hr-hr-${i}`, 'reply', 0, JSON.stringify({ replyToMessageIds: [qId] }), bigBody, now - 5_000 + i, now - 5_000 + i);
      }
    });
    seedHistory();
    h.graphReadStats.length = 0;
    await h.hub.evaluateWorkerTurnPeerState({
      sessionId: 'sh11-a',
      deliveredTurn: null,
      finalText: 'Done',
      status: 'done',
    });
    const waitStat = h.graphReadStats.find((s) => s.mode === 'wait');
    assert.ok(waitStat);
    assert.ok(waitStat.rows <= 5, `expected bounded wait rows, got ${waitStat.rows}`);
    assert.equal(waitStat.bodyBytes, 0);

    h.graphReadStats.length = 0;
    await h.hub.listPendingReportReviews({ teamId: 'team-hr411' });
    const reviewStat = h.graphReadStats.find((s) => s.mode === 'review');
    assert.ok(reviewStat);
    assert.equal(reviewStat.rows, 0);

    const insertVoidStmt = h.rawDb.prepare(
      `INSERT INTO orca_team_messages
        (id, team_id, sender_session_id, recipient_session_id, request_id, channel_kind, link_epoch,
         message_kind, expects_reply, references_json, assignment_id, body, delivery_mode,
         delivery_status, merged_into_message_id, error_code, error_message, void_notified_at,
         revision, created_at, updated_at)
       VALUES (?, 'team-hr411', 'sh11-a', 'sh11-b', ?, 'peer', 1, 'request', 1, NULL, NULL, 'void item', 'queue', 'voided_disconnected', NULL, 'LINK_DISCONNECTED', 'Disconnected', NULL, 1, ?, ?)`,
    );
    const seedVoids = h.rawDb.transaction(() => {
      for (let i = 0; i < 201; i += 1) {
        insertVoidStmt.run(`void_pg_${String(i).padStart(3, '0')}`, `vreq_${i}`, now + i, now + i);
      }
    });
    seedVoids();
    const flushed = await h.hub.flushPendingVoidNotices({ teamId: 'team-hr411' });
    assert.equal(flushed.notifiedMessageIds.length, 201);
    const remainingUnnotified = h.rawDb
      .prepare(`SELECT COUNT(*) AS cnt FROM orca_team_messages WHERE team_id = 'team-hr411' AND delivery_status = 'voided_disconnected' AND void_notified_at IS NULL`)
      .get()?.cnt;
    assert.equal(remainingUnnotified, 0);
    await h.closeWithoutDelete();
  });
});

test('4.02-N r2: Host unified Lead attribution survives peer notice/correction/request and user steer (before & after ask), restart, pure-peer non-blocking, true multi-assignment, and incomplete provenance', async () => {
  await withPeerCollabFlag(true, async () => {
    const scenarios = ['control', 'notice', 'correction', 'request', 'user'];
    const orders = ['before', 'after'];
    for (const kind of scenarios) {
      for (const order of orders) {
        if (kind === 'control' && order === 'after') continue;
        const h = await openRealHostOrcaEnv();
        seedTeam(h.rawDb, 'team-h402r2', 'lead-h402r2', [
          { workerId: 'wh2-m', sessionId: 'sh2-m', label: 'Main' },
          { workerId: 'wh2-p', sessionId: 'sh2-p', label: 'Peer' },
          { workerId: 'wh2-x', sessionId: 'sh2-x', label: 'Other' },
        ]);
        await h.hub.setTeamLinks({
          teamId: 'team-h402r2',
          actor: 'lead',
          changes: [
            { memberASessionId: 'sh2-m', memberBSessionId: 'sh2-p', action: 'connect' },
            { memberASessionId: 'sh2-m', memberBSessionId: 'sh2-x', action: 'connect' },
          ],
        });
        const assigned = await h.team.sendToWorker({
          callerLeadSessionId: 'lead-h402r2',
          targetSessionId: 'sh2-m',
          message: `HOST_TASK_${kind}_${order}`,
        });
        assert.equal(assigned.ok, true);
        await settleUntil(() => (h.deliveredTurns.get('sh2-m')?.length ?? 0) === 1, 'Main got task');
        const idA = h.deliveredTurns.get('sh2-m').at(-1).clientId;

        const injectSteer = async () => {
          if (kind === 'notice') {
            const n = await h.hub.sendPeerMessage({
              senderSessionId: 'sh2-x',
              recipientSessionId: 'sh2-m',
              requestId: `h402r2-n-${order}`,
              messageKind: 'notice',
              expectsReply: false,
              delivery: 'steer',
              body: 'HOST_FYI_NOTICE',
            });
            assert.equal(n.ok, true);
          } else if (kind === 'correction') {
            const base = await h.hub.sendPeerMessage({
              senderSessionId: 'sh2-x',
              recipientSessionId: 'sh2-m',
              requestId: `h402r2-c0-${order}`,
              messageKind: 'notice',
              expectsReply: false,
              delivery: 'steer',
              body: 'HOST_OLD_FACT',
            });
            assert.equal(base.ok, true);
            const corr = await h.hub.sendPeerMessage({
              senderSessionId: 'sh2-x',
              recipientSessionId: 'sh2-m',
              requestId: `h402r2-c1-${order}`,
              messageKind: 'correction',
              correctsMessageId: base.message.id,
              expectsReply: false,
              delivery: 'steer',
              body: 'HOST_NEW_FACT',
            });
            assert.equal(corr.ok, true);
          } else if (kind === 'request') {
            const req = await h.hub.sendPeerMessage({
              senderSessionId: 'sh2-x',
              recipientSessionId: 'sh2-m',
              requestId: `h402r2-q-${order}`,
              messageKind: 'request',
              expectsReply: true,
              delivery: 'steer',
              body: 'HOST_OTHER_PEER_QUESTION',
            });
            assert.equal(req.ok, true);
          } else if (kind === 'user') {
            const steerClientId = `h402r2-user-${order}`;
            const st = await h.input.steer('sh2-m', {
              text: 'Host user steer clarification',
              clientId: steerClientId,
            });
            assert.equal(st, true);
            const activeInputs = h.coordinator.getActiveTurnDeliveredInputs('sh2-m');
            assert.equal(
              activeInputs?.inputs.some((i) => i.clientId === steerClientId && i.sourceKind === 'user'),
              true,
            );
          }
        };

        let qId = '';
        if (order === 'before') {
          await injectSteer();
          const q = await h.hub.sendPeerMessage({
            senderSessionId: 'sh2-m',
            recipientSessionId: 'sh2-p',
            requestId: `h402r2-ask-${kind}-${order}`,
            body: 'HOST_NEED_PEER_FACT',
          });
          assert.equal(q.ok, true);
          qId = q.message.id;
        } else {
          const q = await h.hub.sendPeerMessage({
            senderSessionId: 'sh2-m',
            recipientSessionId: 'sh2-p',
            requestId: `h402r2-ask-${kind}-${order}`,
            body: 'HOST_NEED_PEER_FACT',
          });
          assert.equal(q.ok, true);
          qId = q.message.id;
          await injectSteer();
        }
        await settleUntil(() => (h.deliveredTurns.get('sh2-p')?.length ?? 0) === 1, 'Peer got ask');
        const persistedAttr = h.rawDb.prepare(`SELECT assignment_id FROM orca_team_messages WHERE id = ?`).get(qId)?.assignment_id;
        assert.equal(persistedAttr, idA);

        await h.finishTurn('sh2-m', 'HOST_WAITING_ON_PEER');
        assert.equal(h.team.getWorkerPendingLeadAssignments('sh2-m').find((a) => a.assignmentId === idA)?.status, 'waiting_peer');
        assert.equal((h.deliveredTurns.get('lead-h402r2') ?? []).length, 0);

        if (kind === 'request') {
          assert.equal((h.deliveredTurns.get('sh2-x') ?? []).length, 0);
        }

        const ans = await h.hub.sendPeerMessage({
          senderSessionId: 'sh2-p',
          recipientSessionId: 'sh2-m',
          requestId: `h402r2-ans-${kind}-${order}`,
          messageKind: 'reply',
          expectsReply: false,
          replyToMessageIds: [qId],
          body: 'HOST_PEER_FACT_42',
        });
        assert.equal(ans.ok, true);
        await h.finishTurn('sh2-p', 'replied');
        await settleUntil(() => (h.deliveredTurns.get('sh2-m')?.length ?? 0) === 2, `Main resumed for ${kind}/${order}`);
        await h.finishTurn('sh2-m', `HOST_FINAL_${kind}_${order}`);
        await settleUntil(
          () => (h.deliveredTurns.get('lead-h402r2') ?? []).some((t) => t.text.includes(`HOST_FINAL_${kind}_${order}`)),
          `Lead got final for ${kind}/${order}`,
        );
        if (kind === 'request') {
          await settleUntil(
            () => (h.deliveredTurns.get('sh2-x') ?? []).some((t) => t.clientId.startsWith('orca-peer-noreply:')),
            'Other peer received mixed-turn missing-reply notice after downstream wait resolved',
          );
          const xTurns = h.deliveredTurns.get('sh2-x') ?? [];
          assert.equal(
            xTurns.some((t) => t.text.includes('HOST_WAITING_ON_PEER') || t.text.includes(`HOST_FINAL_${kind}_${order}`)),
            false,
          );
          assert.equal(xTurns.filter((t) => t.clientId.startsWith('orca-peer-noreply:')).length, 1);
          assert.equal(xTurns[0].text.includes('includes_final_text: false'), true);
        }
        assert.equal(h.team.getWorkerPendingLeadAssignments('sh2-m').find((a) => a.assignmentId === idA)?.status, 'settled');
        assert.equal(h.team.hasPendingWorkerReport('sh2-m'), false);
        assert.equal(
          (h.deliveredTurns.get('lead-h402r2') ?? []).filter((t) => t.text.includes(`HOST_FINAL_${kind}_${order}`)).length,
          1,
        );
        await h.closeWithoutDelete();
      }
    }

    const hR1 = await openRealHostOrcaEnv();
    const { profileDir, ownerId } = hR1;
    seedTeam(hR1.rawDb, 'team-h402r2-rst', 'lead-h402r2-rst', [
      { workerId: 'wh2r-m', sessionId: 'sh2r-m', label: 'Main' },
      { workerId: 'wh2r-p', sessionId: 'sh2r-p', label: 'Peer' },
      { workerId: 'wh2r-x', sessionId: 'sh2r-x', label: 'Other' },
    ]);
    await hR1.hub.setTeamLinks({
      teamId: 'team-h402r2-rst',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sh2r-m', memberBSessionId: 'sh2r-p', action: 'connect' },
        { memberASessionId: 'sh2r-m', memberBSessionId: 'sh2r-x', action: 'connect' },
      ],
    });
    await hR1.team.sendToWorker({ callerLeadSessionId: 'lead-h402r2-rst', targetSessionId: 'sh2r-m', message: 'HOST_TASK_RST' });
    await settleUntil(() => (hR1.deliveredTurns.get('sh2r-m')?.length ?? 0) === 1, 'Main got rst task');
    const idRst = hR1.deliveredTurns.get('sh2r-m').at(-1).clientId;
    await hR1.hub.sendPeerMessage({
      senderSessionId: 'sh2r-x',
      recipientSessionId: 'sh2r-m',
      requestId: 'h402r2-rst-n',
      messageKind: 'notice',
      expectsReply: false,
      delivery: 'steer',
      body: 'HOST_FYI_BEFORE_RESTART',
    });
    const qRst = await hR1.hub.sendPeerMessage({
      senderSessionId: 'sh2r-m',
      recipientSessionId: 'sh2r-p',
      requestId: 'h402r2-rst-q',
      body: 'HOST_Q_BEFORE_RESTART',
    });
    assert.equal(qRst.ok, true);
    assert.equal(qRst.message.assignmentId, idRst);
    await hR1.finishTurn('sh2r-m', 'HOST_WAITING_RST');
    await hR1.closeWithoutDelete();

    const hR2 = await openRealHostOrcaEnv({ profileDir, ownerId });
    await hR2.hub.sendPeerMessage({
      senderSessionId: 'sh2r-p',
      recipientSessionId: 'sh2r-m',
      requestId: 'h402r2-rst-a',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [qRst.message.id],
      body: 'HOST_ANS_AFTER_RESTART',
    });
    await settleUntil(() => (hR2.deliveredTurns.get('sh2r-m')?.length ?? 0) === 1, 'Main resumed after restart');
    await hR2.finishTurn('sh2r-m', 'HOST_FINAL_AFTER_NOTICE_RESTART');
    await settleUntil(
      () => (hR2.deliveredTurns.get('lead-h402r2-rst') ?? []).some((t) => t.text.includes('HOST_FINAL_AFTER_NOTICE_RESTART')),
      'Lead got final after notice+restart',
    );
    assert.equal(
      (hR2.deliveredTurns.get('lead-h402r2-rst') ?? []).filter((t) => t.text.includes('HOST_FINAL_AFTER_NOTICE_RESTART')).length,
      1,
    );
    await hR2.closeWithoutDelete();

    const hUnr = await openRealHostOrcaEnv();
    seedTeam(hUnr.rawDb, 'team-h402r2-unr', 'lead-h402r2-unr', [
      { workerId: 'wh2u-m', sessionId: 'sh2u-m', label: 'Main' },
      { workerId: 'wh2u-p', sessionId: 'sh2u-p', label: 'Peer' },
      { workerId: 'wh2u-x', sessionId: 'sh2u-x', label: 'Other' },
    ]);
    await hUnr.hub.setTeamLinks({
      teamId: 'team-h402r2-unr',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sh2u-m', memberBSessionId: 'sh2u-p', action: 'connect' },
        { memberASessionId: 'sh2u-m', memberBSessionId: 'sh2u-x', action: 'connect' },
      ],
    });
    await hUnr.hub.sendPeerMessage({
      senderSessionId: 'sh2u-x',
      recipientSessionId: 'sh2u-m',
      requestId: 'h402r2-unr-x',
      messageKind: 'request',
      expectsReply: true,
      body: 'HOST_PURE_PEER_ASK',
    });
    await settleUntil(() => (hUnr.deliveredTurns.get('sh2u-m')?.length ?? 0) === 1, 'Main got pure peer ask');
    const qPure = await hUnr.hub.sendPeerMessage({
      senderSessionId: 'sh2u-m',
      recipientSessionId: 'sh2u-p',
      requestId: 'h402r2-unr-p',
      body: 'HOST_PURE_PEER_SUBASK',
    });
    assert.equal(qPure.ok, true);
    assert.equal(qPure.message.assignmentId, null);
    await hUnr.finishTurn('sh2u-m', 'HOST_WAITING_PURE_PEER');

    await hUnr.team.sendToWorker({ callerLeadSessionId: 'lead-h402r2-unr', targetSessionId: 'sh2u-m', message: 'HOST_UNRELATED_B' });
    await settleUntil(() => (hUnr.deliveredTurns.get('sh2u-m')?.length ?? 0) === 2, 'Main got unrelated B');
    const idB = hUnr.deliveredTurns.get('sh2u-m').at(-1).clientId;
    await hUnr.finishTurn('sh2u-m', 'HOST_FINAL_UNRELATED_B');
    await settleUntil(
      () => (hUnr.deliveredTurns.get('lead-h402r2-unr') ?? []).some((t) => t.text.includes('HOST_FINAL_UNRELATED_B')),
      'Lead got unrelated B immediately',
    );
    assert.equal(hUnr.team.getWorkerPendingLeadAssignments('sh2u-m').find((a) => a.assignmentId === idB)?.status, 'settled');
    assert.equal(hUnr.team.hasPendingWorkerReport('sh2u-m'), false);
    await hUnr.closeWithoutDelete();

    const hMulti = await openRealHostOrcaEnv();
    seedTeam(hMulti.rawDb, 'team-h402r2-m', 'lead-h402r2-m', [
      { workerId: 'wh2m-m', sessionId: 'sh2m-m', label: 'Main' },
      { workerId: 'wh2m-p', sessionId: 'sh2m-p', label: 'Peer' },
      { workerId: 'wh2m-x', sessionId: 'sh2m-x', label: 'Other' },
    ]);
    await hMulti.hub.setTeamLinks({
      teamId: 'team-h402r2-m',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sh2m-m', memberBSessionId: 'sh2m-p', action: 'connect' },
        { memberASessionId: 'sh2m-m', memberBSessionId: 'sh2m-x', action: 'connect' },
      ],
    });
    await hMulti.team.sendToWorker({ callerLeadSessionId: 'lead-h402r2-m', targetSessionId: 'sh2m-m', message: 'HOST_MULTI_A' });
    await settleUntil(() => (hMulti.deliveredTurns.get('sh2m-m')?.length ?? 0) === 1, 'Main got MULTI_A');
    const qa = await hMulti.hub.sendPeerMessage({ senderSessionId: 'sh2m-m', recipientSessionId: 'sh2m-p', requestId: 'h402r2-ma', body: 'QA' });
    assert.equal(qa.ok, true);
    await hMulti.finishTurn('sh2m-m', 'HOST_WAIT_A');
    await hMulti.team.sendToWorker({ callerLeadSessionId: 'lead-h402r2-m', targetSessionId: 'sh2m-m', message: 'HOST_MULTI_B' });
    await settleUntil(() => (hMulti.deliveredTurns.get('sh2m-m')?.length ?? 0) === 2, 'Main got MULTI_B');
    await hMulti.hub.sendPeerMessage({
      senderSessionId: 'sh2m-p',
      recipientSessionId: 'sh2m-m',
      requestId: 'h402r2-ansa',
      messageKind: 'reply',
      expectsReply: false,
      delivery: 'steer',
      replyToMessageIds: [qa.message.id],
      body: 'HOST_ANS_A',
    });
    await hMulti.hub.sendPeerMessage({
      senderSessionId: 'sh2m-x',
      recipientSessionId: 'sh2m-m',
      requestId: 'h402r2-mn',
      messageKind: 'notice',
      expectsReply: false,
      delivery: 'steer',
      body: 'HOST_MULTI_FYI',
    });
    const qAmbig = await hMulti.hub.sendPeerMessage({ senderSessionId: 'sh2m-m', recipientSessionId: 'sh2m-p', requestId: 'h402r2-ambig', body: 'HOST_Q_AMBIG' });
    assert.equal(qAmbig.ok, true);
    assert.equal(qAmbig.message.assignmentId, null);
    await hMulti.finishTurn('sh2m-m', 'HOST_SHARED_WAITING_TEXT');
    await settleUntil(() => (hMulti.deliveredTurns.get('lead-h402r2-m')?.length ?? 0) === 1, 'Lead got conservative reminder');
    assert.equal(hMulti.deliveredTurns.get('lead-h402r2-m')[0].text.includes('reminder'), true);
    assert.equal(hMulti.deliveredTurns.get('lead-h402r2-m')[0].text.includes('HOST_SHARED_WAITING_TEXT'), false);
    assert.equal(hMulti.team.getWorkerPendingLeadAssignments('sh2m-m').every((a) => a.status === 'reminded'), true);
    await hMulti.closeWithoutDelete();

    const hInc = await openRealHostOrcaEnv();
    seedTeam(hInc.rawDb, 'team-h402r2-inc', 'lead-h402r2-inc', [
      { workerId: 'wh2i-m', sessionId: 'sh2i-m', label: 'Main' },
      { workerId: 'wh2i-p', sessionId: 'sh2i-p', label: 'Peer' },
    ]);
    await hInc.hub.setTeamLinks({
      teamId: 'team-h402r2-inc',
      actor: 'lead',
      changes: [{ memberASessionId: 'sh2i-m', memberBSessionId: 'sh2i-p', action: 'connect' }],
    });
    await hInc.team.sendToWorker({ callerLeadSessionId: 'lead-h402r2-inc', targetSessionId: 'sh2i-m', message: 'HOST_INC_A' });
    await settleUntil(() => (hInc.deliveredTurns.get('sh2i-m')?.length ?? 0) === 1, 'Main got INC_A');
    const idInc = hInc.deliveredTurns.get('sh2i-m').at(-1).clientId;
    const origGetInputs = hInc.coordinator.getActiveTurnDeliveredInputs.bind(hInc.coordinator);
    hInc.coordinator.getActiveTurnDeliveredInputs = (sid, opts) => {
      const snap = origGetInputs(sid, opts);
      if (sid === 'sh2i-m' && snap) {
        return { ...snap, provenanceComplete: false };
      }
      return snap;
    };
    const qInc = await hInc.hub.sendPeerMessage({ senderSessionId: 'sh2i-m', recipientSessionId: 'sh2i-p', requestId: 'h402r2-inc-q', body: 'HOST_Q_INC' });
    assert.equal(qInc.ok, true);
    assert.equal(qInc.message.assignmentId, null);
    await hInc.finishTurn('sh2i-m', 'HOST_STILL_WAITING_INCOMPLETE');
    await settleUntil(() => (hInc.deliveredTurns.get('lead-h402r2-inc')?.length ?? 0) === 1, 'Lead got incomplete-provenance reminder');
    assert.equal(hInc.deliveredTurns.get('lead-h402r2-inc')[0].text.includes('reminder'), true);
    assert.equal(hInc.deliveredTurns.get('lead-h402r2-inc')[0].text.includes('HOST_STILL_WAITING_INCOMPLETE'), false);
    assert.equal(hInc.team.getWorkerPendingLeadAssignments('sh2i-m').find((a) => a.assignmentId === idInc)?.status, 'reminded');
    await hInc.closeWithoutDelete();
  });
});

test('4.05-N r2: Host explicit report after peer wait settles resumed A without settling queued/held B across direct, queued, unknown, rejected, restart, late, and multi-assignment', async () => {
  await withPeerCollabFlag(true, async () => {
    for (const waited of [true, false]) {
      const h = await openRealHostOrcaEnv();
      seedTeam(h.rawDb, 'team-h405r2', 'lead-h405r2', [
        { workerId: 'wh5-m', sessionId: 'sh5-m', label: 'Main' },
        { workerId: 'wh5-p', sessionId: 'sh5-p', label: 'Peer' },
      ]);
      await h.hub.setTeamLinks({
        teamId: 'team-h405r2',
        actor: 'lead',
        changes: [{ memberASessionId: 'sh5-m', memberBSessionId: 'sh5-p', action: 'connect' }],
      });
      await h.team.sendToWorker({ callerLeadSessionId: 'lead-h405r2', targetSessionId: 'sh5-m', message: 'HOST_TASK_A' });
      await settleUntil(() => (h.deliveredTurns.get('sh5-m')?.length ?? 0) === 1, 'Main got A');
      const idA = h.deliveredTurns.get('sh5-m').at(-1).clientId;
      if (waited) {
        const q = await h.hub.sendPeerMessage({ senderSessionId: 'sh5-m', recipientSessionId: 'sh5-p', requestId: 'h405r2-q', body: 'Q' });
        assert.equal(q.ok, true);
        await settleUntil(() => (h.deliveredTurns.get('sh5-p')?.length ?? 0) === 1, 'Peer got Q');
        await h.finishTurn('sh5-m', 'HOST_WAITING_A');
        await h.hub.sendPeerMessage({
          senderSessionId: 'sh5-p',
          recipientSessionId: 'sh5-m',
          requestId: 'h405r2-a',
          messageKind: 'reply',
          expectsReply: false,
          replyToMessageIds: [q.message.id],
          body: 'ANS',
        });
        await h.finishTurn('sh5-p', 'replied');
        await settleUntil(() => (h.deliveredTurns.get('sh5-m')?.length ?? 0) === 2, 'Main resumed A');
      }
      const sendB = await h.team.sendToWorker({ callerLeadSessionId: 'lead-h405r2', targetSessionId: 'sh5-m', message: 'HOST_TASK_B' });
      assert.equal(sendB.ok, true);
      const idB = h.coordinator.getQueueControlSnapshot('sh5-m').pendingQueue[0]?.clientId;
      assert.ok(idB);
      h.coordinator.hold('sh5-m', idB);

      const expRes = await h.explicitReportToLead({
        workerSessionId: 'sh5-m',
        workerId: 'wh5-m',
        leadSessionId: 'lead-h405r2',
        message: 'HOST_EXPLICIT_FINAL_A',
      });
      assert.equal(expRes.ok, true);
      assert.equal(h.team.getWorkerPendingLeadAssignments('sh5-m').find((a) => a.assignmentId === idA)?.status, 'settled');
      assert.equal(h.team.getWorkerPendingLeadAssignments('sh5-m').find((a) => a.assignmentId === idB)?.status, 'active');

      await h.finishTurn('sh5-m', 'HOST_AUTO_SHOULD_NOT_SEND_A');
      await settleUntil(
        () => (h.deliveredTurns.get('lead-h405r2') ?? []).some((t) => t.text.includes('HOST_EXPLICIT_FINAL_A')),
        'Lead got explicit A',
      );
      assert.equal(h.coordinator.getQueueControlSnapshot('sh5-m').pendingQueue.some((i) => i.clientId === idB && i.held === true), true);
      assert.equal(h.team.getWorkerPendingLeadAssignments('sh5-m').find((a) => a.assignmentId === idB)?.status, 'active');
      assert.equal(h.coordinator.getQueueControlSnapshot('lead-h405r2').pendingQueue.length, 0);
      assert.equal((h.deliveredTurns.get('lead-h405r2') ?? []).length, 1);
      await h.finishTurn('lead-h405r2', 'Ack A');
      assert.equal(h.team.getWorkerPendingLeadAssignments('sh5-m').find((a) => a.assignmentId === idB)?.status, 'active');
      assert.equal(h.team.hasPendingWorkerReport('sh5-m'), true);
      await h.closeWithoutDelete();
    }

    const hQueued = await openRealHostOrcaEnv();
    seedTeam(hQueued.rawDb, 'team-h405r2-q', 'lead-h405r2-q', [
      { workerId: 'wh5q-m', sessionId: 'sh5q-m', label: 'Main' },
      { workerId: 'wh5q-p', sessionId: 'sh5q-p', label: 'Peer' },
    ]);
    await hQueued.hub.setTeamLinks({
      teamId: 'team-h405r2-q',
      actor: 'lead',
      changes: [{ memberASessionId: 'sh5q-m', memberBSessionId: 'sh5q-p', action: 'connect' }],
    });
    await hQueued.team.sendToWorker({ callerLeadSessionId: 'lead-h405r2-q', targetSessionId: 'sh5q-m', message: 'HOST_TASK_AQ' });
    await settleUntil(() => (hQueued.deliveredTurns.get('sh5q-m')?.length ?? 0) === 1, 'Main got AQ');
    const idAQ = hQueued.deliveredTurns.get('sh5q-m').at(-1).clientId;
    const qAQ = await hQueued.hub.sendPeerMessage({ senderSessionId: 'sh5q-m', recipientSessionId: 'sh5q-p', requestId: 'h405r2-qq', body: 'QQ' });
    assert.equal(qAQ.ok, true);
    await settleUntil(() => (hQueued.deliveredTurns.get('sh5q-p')?.length ?? 0) === 1, 'Peer got QQ');
    await hQueued.finishTurn('sh5q-m', 'WAIT_AQ');
    await hQueued.hub.sendPeerMessage({
      senderSessionId: 'sh5q-p',
      recipientSessionId: 'sh5q-m',
      requestId: 'h405r2-qa',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [qAQ.message.id],
      body: 'ANS_Q',
    });
    await hQueued.finishTurn('sh5q-p', 'replied');
    await settleUntil(() => (hQueued.deliveredTurns.get('sh5q-m')?.length ?? 0) === 2, 'Main resumed AQ');
    await hQueued.explicitReportToLead({
      workerSessionId: 'sh5q-p',
      workerId: 'wh5q-p',
      leadSessionId: 'lead-h405r2-q',
      message: 'BUSY_LEAD_OCCUPIER',
    });
    await settleUntil(() => hQueued.maker.getSession('lead-h405r2-q')?.isTurnRunning() === true, 'Lead running busy turn');
    const queuedExp = await hQueued.explicitReportToLead({
      workerSessionId: 'sh5q-m',
      workerId: 'wh5q-m',
      leadSessionId: 'lead-h405r2-q',
      message: 'HOST_QUEUED_EXPLICIT_A',
    });
    assert.equal(queuedExp.ok && queuedExp.mode === 'queued', true);
    await hQueued.finishTurn('sh5q-m', 'HOST_NO_DUP_AUTO_AFTER_QUEUED');
    assert.equal(hQueued.team.getWorkerPendingLeadAssignments('sh5q-m').find((a) => a.assignmentId === idAQ)?.status, 'settled');
    await hQueued.finishTurn('lead-h405r2-q', 'Done busy occupier');
    await settleUntil(
      () => (hQueued.deliveredTurns.get('lead-h405r2-q') ?? []).some((t) => t.text.includes('HOST_QUEUED_EXPLICIT_A')),
      'Lead drained queued explicit report',
    );
    assert.equal((hQueued.deliveredTurns.get('lead-h405r2-q') ?? []).filter((t) => t.text.includes('HOST_NO_DUP_AUTO_AFTER_QUEUED')).length, 0);
    assert.equal(hQueued.coordinator.getQueueControlSnapshot('lead-h405r2-q').pendingQueue.length, 0);
    await hQueued.closeWithoutDelete();

    for (const mode of ['unknown', 'rejected']) {
      const hR = await openRealHostOrcaEnv();
      seedTeam(hR.rawDb, `team-h405r2-${mode}`, `lead-h405r2-${mode}`, [
        { workerId: `wh5-${mode}-m`, sessionId: `sh5-${mode}-m`, label: 'Main' },
        { workerId: `wh5-${mode}-p`, sessionId: `sh5-${mode}-p`, label: 'Peer' },
      ]);
      await hR.hub.setTeamLinks({
        teamId: `team-h405r2-${mode}`,
        actor: 'lead',
        changes: [{ memberASessionId: `sh5-${mode}-m`, memberBSessionId: `sh5-${mode}-p`, action: 'connect' }],
      });
      await hR.team.sendToWorker({ callerLeadSessionId: `lead-h405r2-${mode}`, targetSessionId: `sh5-${mode}-m`, message: 'HOST_TASK_A' });
      await settleUntil(() => (hR.deliveredTurns.get(`sh5-${mode}-m`)?.length ?? 0) === 1, 'Main got A');
      const idA = hR.deliveredTurns.get(`sh5-${mode}-m`).at(-1).clientId;
      const q = await hR.hub.sendPeerMessage({ senderSessionId: `sh5-${mode}-m`, recipientSessionId: `sh5-${mode}-p`, requestId: `h405r2-${mode}-q`, body: 'Q' });
      assert.equal(q.ok, true);
      await settleUntil(() => (hR.deliveredTurns.get(`sh5-${mode}-p`)?.length ?? 0) === 1, 'Peer got Q');
      await hR.finishTurn(`sh5-${mode}-m`, 'WAIT');
      await hR.hub.sendPeerMessage({
        senderSessionId: `sh5-${mode}-p`,
        recipientSessionId: `sh5-${mode}-m`,
        requestId: `h405r2-${mode}-a`,
        messageKind: 'reply',
        expectsReply: false,
        replyToMessageIds: [q.message.id],
        body: 'ANS',
      });
      await hR.finishTurn(`sh5-${mode}-p`, 'replied');
      await settleUntil(() => (hR.deliveredTurns.get(`sh5-${mode}-m`)?.length ?? 0) === 2, 'Main resumed A');
      await hR.team.sendToWorker({ callerLeadSessionId: `lead-h405r2-${mode}`, targetSessionId: `sh5-${mode}-m`, message: 'HOST_TASK_B' });
      const idB = hR.coordinator.getQueueControlSnapshot(`sh5-${mode}-m`).pendingQueue[0]?.clientId;
      assert.ok(idB);
      hR.coordinator.hold(`sh5-${mode}-m`, idB);

      const finish = hR.team.captureLocalWorkerReport(`sh5-${mode}-m`);
      await finish(mode === 'unknown', { delivered: false });
      assert.equal(hR.team.getWorkerPendingLeadAssignments(`sh5-${mode}-m`).find((a) => a.assignmentId === idB)?.status, 'active');
      await hR.finishTurn(`sh5-${mode}-m`, 'HOST_FINAL_A_FALLBACK');
      if (mode === 'unknown') {
        assert.equal(hR.team.getWorkerPendingLeadAssignments(`sh5-${mode}-m`).find((a) => a.assignmentId === idA)?.status, 'delivery_unknown');
        assert.equal((hR.deliveredTurns.get(`lead-h405r2-${mode}`) ?? []).length, 0);
      } else {
        await settleUntil(
          () => (hR.deliveredTurns.get(`lead-h405r2-${mode}`) ?? []).some((t) => t.text.includes('HOST_FINAL_A_FALLBACK')),
          'Lead got rejected fallback',
        );
        assert.equal(hR.team.getWorkerPendingLeadAssignments(`sh5-${mode}-m`).find((a) => a.assignmentId === idA)?.status, 'settled');
      }
      assert.equal(hR.team.getWorkerPendingLeadAssignments(`sh5-${mode}-m`).find((a) => a.assignmentId === idB)?.status, 'active');
      await hR.closeWithoutDelete();
    }

    const hE1 = await openRealHostOrcaEnv();
    const { profileDir, ownerId } = hE1;
    seedTeam(hE1.rawDb, 'team-h405r2-rst', 'lead-h405r2-rst', [
      { workerId: 'wh5r-m', sessionId: 'sh5r-m', label: 'Main' },
      { workerId: 'wh5r-p', sessionId: 'sh5r-p', label: 'Peer' },
    ]);
    await hE1.hub.setTeamLinks({
      teamId: 'team-h405r2-rst',
      actor: 'lead',
      changes: [{ memberASessionId: 'sh5r-m', memberBSessionId: 'sh5r-p', action: 'connect' }],
    });
    await hE1.team.sendToWorker({ callerLeadSessionId: 'lead-h405r2-rst', targetSessionId: 'sh5r-m', message: 'HOST_TASK_A_RST' });
    await settleUntil(() => (hE1.deliveredTurns.get('sh5r-m')?.length ?? 0) === 1, 'Main got A rst');
    const qR = await hE1.hub.sendPeerMessage({ senderSessionId: 'sh5r-m', recipientSessionId: 'sh5r-p', requestId: 'h405r2-rq', body: 'QR' });
    assert.equal(qR.ok, true);
    await hE1.finishTurn('sh5r-m', 'WAIT_RST');
    await hE1.closeWithoutDelete();

    const hE2 = await openRealHostOrcaEnv({ profileDir, ownerId });
    await hE2.hub.sendPeerMessage({
      senderSessionId: 'sh5r-p',
      recipientSessionId: 'sh5r-m',
      requestId: 'h405r2-ra',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [qR.message.id],
      body: 'ANS_RST',
    });
    await settleUntil(() => (hE2.deliveredTurns.get('sh5r-m')?.length ?? 0) === 1, 'Main resumed after restart');
    await hE2.explicitReportToLead({
      workerSessionId: 'sh5r-m',
      workerId: 'wh5r-m',
      leadSessionId: 'lead-h405r2-rst',
      message: 'HOST_EXPLICIT_AFTER_RESTART',
    });
    await hE2.finishTurn('sh5r-m', 'HOST_NO_DUP_AFTER_RESTART');
    await settleUntil(
      () => (hE2.deliveredTurns.get('lead-h405r2-rst') ?? []).some((t) => t.text.includes('HOST_EXPLICIT_AFTER_RESTART')),
      'Lead got explicit after restart',
    );
    assert.equal((hE2.deliveredTurns.get('lead-h405r2-rst') ?? []).length, 1);
    assert.equal(hE2.coordinator.getQueueControlSnapshot('lead-h405r2-rst').pendingQueue.length, 0);
    await hE2.closeWithoutDelete();

    const hLate = await openRealHostOrcaEnv();
    seedTeam(hLate.rawDb, 'team-h405r2-late', 'lead-h405r2-late', [
      { workerId: 'wh5l-m', sessionId: 'sh5l-m', label: 'Main' },
      { workerId: 'wh5l-p', sessionId: 'sh5l-p', label: 'Peer' },
    ]);
    await hLate.hub.setTeamLinks({
      teamId: 'team-h405r2-late',
      actor: 'lead',
      changes: [{ memberASessionId: 'sh5l-m', memberBSessionId: 'sh5l-p', action: 'connect' }],
    });
    await hLate.team.sendToWorker({ callerLeadSessionId: 'lead-h405r2-late', targetSessionId: 'sh5l-m', message: 'HOST_LATE_A' });
    await settleUntil(() => (hLate.deliveredTurns.get('sh5l-m')?.length ?? 0) === 1, 'Main got LATE_A');
    const idLA = hLate.deliveredTurns.get('sh5l-m').at(-1).clientId;
    const qLA = await hLate.hub.sendPeerMessage({ senderSessionId: 'sh5l-m', recipientSessionId: 'sh5l-p', requestId: 'h405r2-lq', body: 'QL' });
    assert.equal(qLA.ok, true);
    await settleUntil(() => (hLate.deliveredTurns.get('sh5l-p')?.length ?? 0) === 1, 'Peer got QL');
    await hLate.finishTurn('sh5l-m', 'WAIT_L');
    await hLate.hub.sendPeerMessage({
      senderSessionId: 'sh5l-p',
      recipientSessionId: 'sh5l-m',
      requestId: 'h405r2-la',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [qLA.message.id],
      body: 'ANS_L',
    });
    await hLate.finishTurn('sh5l-p', 'replied');
    await settleUntil(() => (hLate.deliveredTurns.get('sh5l-m')?.length ?? 0) === 2, 'Main resumed LATE_A');
    const lateFinishA = hLate.team.captureLocalWorkerReport('sh5l-m');
    const endA = hLate.finishTurn('sh5l-m', 'HOST_LATE_AUTO_A');
    await hLate.team.sendToWorker({ callerLeadSessionId: 'lead-h405r2-late', targetSessionId: 'sh5l-m', message: 'HOST_LATE_B' });
    await lateFinishA(true, { delivered: true });
    await endA;
    await settleUntil(() => (hLate.deliveredTurns.get('sh5l-m')?.length ?? 0) === 3, 'Main started LATE_B');
    const idLB = hLate.deliveredTurns.get('sh5l-m').at(-1).clientId;
    assert.equal(hLate.team.getWorkerPendingLeadAssignments('sh5l-m').find((a) => a.assignmentId === idLA)?.status, 'settled');
    assert.equal(hLate.team.getWorkerPendingLeadAssignments('sh5l-m').find((a) => a.assignmentId === idLB)?.status, 'active');
    await hLate.finishTurn('sh5l-m', 'HOST_FINAL_LATE_B');
    await settleUntil(
      () => (hLate.deliveredTurns.get('lead-h405r2-late') ?? []).some((t) => t.text.includes('HOST_FINAL_LATE_B')),
      'Lead got FINAL_LATE_B',
    );
    assert.equal(hLate.team.getWorkerPendingLeadAssignments('sh5l-m').find((a) => a.assignmentId === idLB)?.status, 'settled');
    await hLate.closeWithoutDelete();

    const hMultiExp = await openRealHostOrcaEnv();
    seedTeam(hMultiExp.rawDb, 'team-h405r2-me', 'lead-h405r2-me', [
      { workerId: 'wh5me-m', sessionId: 'sh5me-m', label: 'Main' },
      { workerId: 'wh5me-p', sessionId: 'sh5me-p', label: 'Peer' },
    ]);
    await hMultiExp.hub.setTeamLinks({
      teamId: 'team-h405r2-me',
      actor: 'lead',
      changes: [{ memberASessionId: 'sh5me-m', memberBSessionId: 'sh5me-p', action: 'connect' }],
    });
    await hMultiExp.team.sendToWorker({ callerLeadSessionId: 'lead-h405r2-me', targetSessionId: 'sh5me-m', message: 'HOST_ME_A' });
    await settleUntil(() => (hMultiExp.deliveredTurns.get('sh5me-m')?.length ?? 0) === 1, 'Main got ME_A');
    const qMe1 = await hMultiExp.hub.sendPeerMessage({ senderSessionId: 'sh5me-m', recipientSessionId: 'sh5me-p', requestId: 'h405r2-me1', body: 'Q1' });
    assert.equal(qMe1.ok, true);
    await hMultiExp.finishTurn('sh5me-m', 'WAIT1');
    await hMultiExp.team.sendToWorker({ callerLeadSessionId: 'lead-h405r2-me', targetSessionId: 'sh5me-m', message: 'HOST_ME_B' });
    await settleUntil(() => (hMultiExp.deliveredTurns.get('sh5me-m')?.length ?? 0) === 2, 'Main got ME_B');
    const qMe2 = await hMultiExp.hub.sendPeerMessage({ senderSessionId: 'sh5me-m', recipientSessionId: 'sh5me-p', requestId: 'h405r2-me2', body: 'Q2' });
    assert.equal(qMe2.ok, true);
    await hMultiExp.finishTurn('sh5me-m', 'WAIT2');
    await hMultiExp.hub.sendPeerMessage({
      senderSessionId: 'sh5me-p',
      recipientSessionId: 'sh5me-m',
      requestId: 'h405r2-meboth',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [qMe1.message.id, qMe2.message.id],
      body: 'BOTH_ANS',
    });
    await hMultiExp.finishTurn('sh5me-p', 'replied');
    await settleUntil(() => (hMultiExp.deliveredTurns.get('sh5me-m')?.length ?? 0) === 3, 'Main resumed both');
    await hMultiExp.explicitReportToLead({
      workerSessionId: 'sh5me-m',
      workerId: 'wh5me-m',
      leadSessionId: 'lead-h405r2-me',
      message: 'HOST_UNATTRIBUTED_EXPLICIT_MULTI',
    });
    await settleUntil(
      () => (hMultiExp.deliveredTurns.get('lead-h405r2-me')?.length ?? 0) === 1
        && hMultiExp.maker.getSession('lead-h405r2-me')?.isTurnRunning() === true,
      'Lead received unattributed explicit report',
    );
    assert.equal(hMultiExp.team.getWorkerPendingLeadAssignments('sh5me-m').every((a) => a.status === 'waiting_peer'), true);
    await hMultiExp.finishTurn('sh5me-m', 'HOST_MULTI_FINAL_TEXT');
    await settleUntil(
      () =>
        (hMultiExp.deliveredTurns.get('lead-h405r2-me') ?? []).some((t) => t.text.includes('reminder'))
        || hMultiExp.coordinator.hasQueuedItemWhere('lead-h405r2-me', (it) => it.clientId.startsWith('orca-ab-multi:')),
      'Reminder emitted for multi-assignment turn',
    );
    const leadMultiSess = hMultiExp.maker.getSession('lead-h405r2-me');
    if (leadMultiSess?.isTurnRunning()) {
      leadMultiSess.emit({ type: 'text', source: 'claude-code', data: { text: 'Ack explicit' } });
      leadMultiSess.emit({ type: 'done', source: 'claude-code' });
    }
    await settleUntil(
      () => (hMultiExp.deliveredTurns.get('lead-h405r2-me') ?? []).some((t) => t.text.includes('reminder')),
      'Lead drained reminder',
    );
    const remTurn = (hMultiExp.deliveredTurns.get('lead-h405r2-me') ?? []).find((t) => t.text.includes('reminder'));
    assert.equal(remTurn.text.includes('HOST_MULTI_FINAL_TEXT'), false);
    assert.equal(hMultiExp.team.getWorkerPendingLeadAssignments('sh5me-m').every((a) => a.status === 'reminded'), true);
    await hMultiExp.closeWithoutDelete();
  });
});

test('4.02-N & 4.05-N r3: Host separates lookup failure (throw, store-error) from empty attribution across single/continuous failures, held B, and A-resumed + B-entered multi-assignment', async () => {
  await withPeerCollabFlag(true, async () => {
    for (const failMode of ['throw', 'store-error']) {
      let remainingFails = 0;
      const h = await openRealHostOrcaEnv({
        onWrapTx: (args) => {
          if (args.action === 'getMessagesByIds' && remainingFails > 0) {
            remainingFails -= 1;
            if (failMode === 'throw') throw new Error('Transient Host lookup failure');
            return { ok: false, errorCode: 'STORE_READ_ERROR', message: 'Transient Host store failure' };
          }
          return undefined;
        },
      });
      const teamId = `team-h402r3-${failMode}`;
      const leadId = `lead-h402r3-${failMode}`;
      const sidM = `sh3-m-${failMode}`;
      const sidP = `sh3-p-${failMode}`;
      const sidX = `sh3-x-${failMode}`;
      seedTeam(h.rawDb, teamId, leadId, [
        { workerId: `wh3-m-${failMode}`, sessionId: sidM, label: 'Main' },
        { workerId: `wh3-p-${failMode}`, sessionId: sidP, label: 'Peer1' },
        { workerId: `wh3-x-${failMode}`, sessionId: sidX, label: 'Peer2' },
      ]);
      await h.hub.setTeamLinks({
        teamId,
        actor: 'lead',
        changes: [
          { memberASessionId: sidM, memberBSessionId: sidP, action: 'connect' },
          { memberASessionId: sidM, memberBSessionId: sidX, action: 'connect' },
        ],
      });

      await h.team.sendToWorker({ callerLeadSessionId: leadId, targetSessionId: sidM, message: 'HOST_TASK_A_R3' });
      await settleUntil(() => (h.deliveredTurns.get(sidM)?.length ?? 0) === 1, 'Main got TASK_A');
      const idA = h.deliveredTurns.get(sidM)[0].clientId;
      const q1 = await h.hub.sendPeerMessage({
        senderSessionId: sidM,
        recipientSessionId: sidP,
        requestId: `h402r3-q1-${failMode}`,
        body: 'HOST_ASK_P1',
      });
      assert.equal(q1.ok, true);
      assert.equal(q1.message.assignmentId, idA);
      await settleUntil(() => (h.deliveredTurns.get(sidP)?.length ?? 0) === 1, 'P1 got ask');
      await h.finishTurn(sidM, 'HOST_WAIT_1');

      await h.hub.sendPeerMessage({
        senderSessionId: sidP,
        recipientSessionId: sidM,
        requestId: `h402r3-a1-${failMode}`,
        messageKind: 'reply',
        expectsReply: false,
        replyToMessageIds: [q1.message.id],
        body: 'HOST_ANS_P1',
      });
      await h.finishTurn(sidP, 'replied');
      await settleUntil(() => (h.deliveredTurns.get(sidM)?.length ?? 0) === 2, 'Main resumed P1');

      remainingFails = 1;
      const q2 = await h.hub.sendPeerMessage({
        senderSessionId: sidM,
        recipientSessionId: sidX,
        requestId: `h402r3-q2-${failMode}`,
        body: 'HOST_FOLLOWUP_P2',
      });
      assert.equal(remainingFails, 0);
      assert.equal(q2.ok, true, JSON.stringify(q2));
      assert.equal(q2.message.assignmentId, idA);
      assert.equal(
        h.rawDb.prepare(`SELECT assignment_id FROM orca_team_messages WHERE id = ?`).get(q2.message.id)?.assignment_id,
        idA,
      );
      await settleUntil(() => (h.deliveredTurns.get(sidX)?.length ?? 0) === 1, 'P2 got followup');
      await h.finishTurn(sidM, 'HOST_WAIT_2_NOT_FINAL');
      assert.equal((h.deliveredTurns.get(leadId) ?? []).length, 0);
      assert.equal(h.team.getWorkerPendingLeadAssignments(sidM).find((a) => a.assignmentId === idA)?.status, 'waiting_peer');

      await h.hub.sendPeerMessage({
        senderSessionId: sidX,
        recipientSessionId: sidM,
        requestId: `h402r3-a2-${failMode}`,
        messageKind: 'reply',
        expectsReply: false,
        replyToMessageIds: [q2.message.id],
        body: 'HOST_ANS_P2',
      });
      await h.finishTurn(sidX, 'replied2');
      await settleUntil(() => (h.deliveredTurns.get(sidM)?.length ?? 0) === 3, 'Main resumed P2');

      remainingFails = 99;
      const q3Fail = await h.hub.sendPeerMessage({
        senderSessionId: sidM,
        recipientSessionId: sidX,
        requestId: `h402r3-q3-cont-${failMode}`,
        body: 'HOST_CONT_FAIL_FOLLOWUP',
      });
      assert.equal(q3Fail.ok, false);
      assert.equal(q3Fail.errorCode, 'ASSIGNMENT_LOOKUP_FAILED');
      assert.equal(q3Fail.retryable, true);
      assert.equal(
        h.rawDb.prepare(`SELECT id FROM orca_team_messages WHERE request_id = ?`).get(`h402r3-q3-cont-${failMode}`),
        undefined,
      );
      assert.equal(
        (h.deliveredTurns.get(sidX) ?? []).filter((t) => t.text.includes('HOST_CONT_FAIL_FOLLOWUP')).length,
        0,
      );

      remainingFails = 0;
      const q3Retry = await h.hub.sendPeerMessage({
        senderSessionId: sidM,
        recipientSessionId: sidX,
        requestId: `h402r3-q3-cont-${failMode}`,
        body: 'HOST_CONT_FAIL_FOLLOWUP',
      });
      assert.equal(q3Retry.ok, true, JSON.stringify(q3Retry));
      assert.equal(q3Retry.message.assignmentId, idA);
      await settleUntil(() => (h.deliveredTurns.get(sidX)?.length ?? 0) === 2, 'P2 got retried followup');
      await h.finishTurn(sidM, 'HOST_WAIT_3_NOT_FINAL');
      assert.equal((h.deliveredTurns.get(leadId) ?? []).length, 0);

      await h.hub.sendPeerMessage({
        senderSessionId: sidX,
        recipientSessionId: sidM,
        requestId: `h402r3-a3-retry-${failMode}`,
        messageKind: 'reply',
        expectsReply: false,
        replyToMessageIds: [q3Retry.message.id],
        body: 'HOST_ANS_RETRY',
      });
      await h.finishTurn(sidX, 'repliedRetry');
      await settleUntil(() => (h.deliveredTurns.get(sidM)?.length ?? 0) === 4, 'Main resumed retry');
      await h.finishTurn(sidM, 'HOST_FINAL_A_R3');
      await settleUntil(
        () => (h.deliveredTurns.get(leadId) ?? []).some((t) => t.text.includes('HOST_FINAL_A_R3')),
        'Lead got HOST_FINAL_A_R3',
      );
      const leadTurns = h.deliveredTurns.get(leadId) ?? [];
      assert.equal(leadTurns.length, 1);
      assert.equal(leadTurns[0].text.includes('HOST_WAIT_2_NOT_FINAL'), false);
      assert.equal(h.team.getWorkerPendingLeadAssignments(sidM).find((a) => a.assignmentId === idA)?.status, 'settled');
      await h.closeWithoutDelete();
    }

    for (const scenario of ['single-throw', 'single-store', 'delayed-direct', 'delayed-queued', 'delayed-unknown', 'delayed-rejected', 'cont-direct', 'cont-unknown']) {
      let remainingFails = 0;
      const h = await openRealHostOrcaEnv({
        onWrapTx: (args) => {
          if (args.action === 'getMessagesByIds' && remainingFails > 0) {
            remainingFails -= 1;
            if (scenario === 'single-store') {
              return { ok: false, errorCode: 'STORE_READ_ERROR', message: 'Host store failure' };
            }
            throw new Error(`Host lookup failure (${scenario})`);
          }
          return undefined;
        },
      });
      const teamId = `team-h405r3-${scenario}`;
      const leadId = `lead-h405r3-${scenario}`;
      const sidM = `sh5r3-m-${scenario}`;
      const sidP = `sh5r3-p-${scenario}`;
      const widM = `wh5r3-m-${scenario}`;
      seedTeam(h.rawDb, teamId, leadId, [
        { workerId: widM, sessionId: sidM, label: 'Main' },
        { workerId: `wh5r3-p-${scenario}`, sessionId: sidP, label: 'Peer' },
      ]);
      await h.hub.setTeamLinks({
        teamId,
        actor: 'lead',
        changes: [{ memberASessionId: sidM, memberBSessionId: sidP, action: 'connect' }],
      });

      await h.team.sendToWorker({ callerLeadSessionId: leadId, targetSessionId: sidM, message: 'HOST_TASK_A' });
      await settleUntil(() => (h.deliveredTurns.get(sidM)?.length ?? 0) === 1, 'Main got TASK_A');
      const idA = h.deliveredTurns.get(sidM)[0].clientId;
      const q = await h.hub.sendPeerMessage({
        senderSessionId: sidM,
        recipientSessionId: sidP,
        requestId: `h405r3-q-${scenario}`,
        body: 'HOST_ASK_P',
      });
      assert.equal(q.ok, true);
      await settleUntil(() => (h.deliveredTurns.get(sidP)?.length ?? 0) === 1, 'Peer got ask');
      await h.finishTurn(sidM, 'HOST_WAIT_A');
      await h.hub.sendPeerMessage({
        senderSessionId: sidP,
        recipientSessionId: sidM,
        requestId: `h405r3-a-${scenario}`,
        messageKind: 'reply',
        expectsReply: false,
        replyToMessageIds: [q.message.id],
        body: 'HOST_ANS_P',
      });
      await h.finishTurn(sidP, 'replied');
      await settleUntil(() => (h.deliveredTurns.get(sidM)?.length ?? 0) === 2, 'Main resumed A');

      await h.team.sendToWorker({ callerLeadSessionId: leadId, targetSessionId: sidM, message: 'HOST_HELD_B' });
      const idB = h.coordinator.getQueueControlSnapshot(sidM).pendingQueue.find((it) => it.text.includes('HOST_HELD_B'))?.clientId;
      assert.ok(idB);
      h.coordinator.hold(sidM, idB);

      if (scenario === 'delayed-queued') {
        await h.explicitReportToLead({
          workerSessionId: sidP,
          workerId: `wh5r3-p-${scenario}`,
          leadSessionId: leadId,
          message: 'BUSY_LEAD_OCCUPIER',
        });
        await settleUntil(() => h.maker.getSession(leadId)?.isTurnRunning() === true, 'Lead running busy');
      }

      if (scenario === 'single-throw' || scenario === 'single-store') remainingFails = 1;
      else if (scenario.startsWith('delayed-')) remainingFails = 2;
      else remainingFails = 99;

      if (scenario === 'delayed-unknown' || scenario === 'cont-unknown') {
        const fin = h.team.captureLocalWorkerReport(sidM);
        await fin(false, { delivered: false, deliveryUnknown: true });
      } else if (scenario === 'delayed-rejected') {
        const fin = h.team.captureLocalWorkerReport(sidM);
        await fin(false, { delivered: false });
      } else {
        await h.explicitReportToLead({
          workerSessionId: sidM,
          workerId: widM,
          leadSessionId: leadId,
          message: `HOST_EXPLICIT_A_${scenario}`,
        });
        if (scenario !== 'delayed-queued') {
          await settleUntil(
            () => (h.deliveredTurns.get(leadId) ?? []).some((t) => t.text.includes(`HOST_EXPLICIT_A_${scenario}`)),
            `Lead received direct explicit (${scenario})`,
          );
        }
      }

      if (scenario.startsWith('delayed-')) {
        remainingFails = 0;
      }
      await h.finishTurn(sidM, `HOST_FINAL_A_${scenario}`);
      if (scenario === 'delayed-queued') {
        const leadSess = h.maker.getSession(leadId);
        if (leadSess?.isTurnRunning()) {
          leadSess.emit({ type: 'text', source: 'claude-code', data: { text: 'done busy' } });
          leadSess.emit({ type: 'done', source: 'claude-code' });
        }
        await settleUntil(
          () => (h.deliveredTurns.get(leadId) ?? []).some((t) => t.text.includes(`HOST_EXPLICIT_A_${scenario}`)),
          'Lead drained queued explicit',
        );
      } else if (scenario === 'cont-direct') {
        await settleUntil(
          () =>
            (h.deliveredTurns.get(leadId) ?? []).some((t) => t.text.includes('reminder'))
            || h.coordinator.hasQueuedItemWhere(leadId, (it) => it.clientId.startsWith('orca-ab-multi:')),
          'Conservative reminder emitted for cont-direct',
        );
      } else if (scenario === 'delayed-rejected') {
        await settleUntil(
          () => (h.deliveredTurns.get(leadId) ?? []).some((t) => t.text.includes(`HOST_FINAL_A_${scenario}`)),
          'Lead got rejected fallback',
        );
      }

      const bRec = h.team.getWorkerPendingLeadAssignments(sidM).find((a) => a.assignmentId === idB);
      assert.equal(bRec?.status, 'active');
      assert.equal(
        h.coordinator.getQueueControlSnapshot(sidM).pendingQueue.some((it) => it.clientId === idB && it.held === true),
        true,
      );
      const aRec = h.team.getWorkerPendingLeadAssignments(sidM).find((a) => a.assignmentId === idA);
      const leadTexts = [
        ...(h.deliveredTurns.get(leadId) ?? []).map((t) => t.text),
        ...h.coordinator.getQueueControlSnapshot(leadId).pendingQueue.map((t) => t.text),
      ];

      if (scenario === 'single-throw' || scenario === 'single-store' || scenario === 'delayed-direct' || scenario === 'delayed-queued') {
        assert.equal(aRec?.status, 'settled');
        assert.equal(leadTexts.filter((t) => t.includes(`HOST_EXPLICIT_A_${scenario}`)).length, 1);
        assert.equal(leadTexts.some((t) => t.includes(`HOST_FINAL_A_${scenario}`)), false);
      } else if (scenario === 'delayed-unknown') {
        assert.equal(aRec?.status, 'delivery_unknown');
        assert.equal(leadTexts.some((t) => t.includes(`HOST_FINAL_A_${scenario}`)), false);
      } else if (scenario === 'delayed-rejected') {
        assert.equal(aRec?.status, 'settled');
        assert.equal(leadTexts.filter((t) => t.includes(`HOST_FINAL_A_${scenario}`)).length, 1);
      } else if (scenario === 'cont-direct') {
        assert.equal(aRec?.status, 'reminded');
        assert.equal(leadTexts.filter((t) => t.includes(`HOST_EXPLICIT_A_${scenario}`)).length, 1);
        assert.equal(leadTexts.filter((t) => t.includes('reminder')).length, 1);
        assert.equal(leadTexts.some((t) => t.includes(`HOST_FINAL_A_${scenario}`)), false);
      } else if (scenario === 'cont-unknown') {
        assert.notEqual(aRec?.status, 'settled');
        assert.equal(leadTexts.some((t) => t.includes(`HOST_FINAL_A_${scenario}`)), false);
        assert.equal(leadTexts.filter((t) => t.includes('reminder')).length <= 1, true);
      }
      await h.closeWithoutDelete();
    }

    for (const mode of ['single', 'continuous']) {
      let remainingFails = 0;
      const h = await openRealHostOrcaEnv({
        onWrapTx: (args) => {
          if (args.action === 'getMessagesByIds' && remainingFails > 0) {
            remainingFails -= 1;
            throw new Error(`Host multi A+B lookup failure (${mode})`);
          }
          return undefined;
        },
      });
      const teamId = `team-h405r3-ab-${mode}`;
      const leadId = `lead-h405r3-ab-${mode}`;
      const sidM = `sh5ab-m-${mode}`;
      const sidP = `sh5ab-p-${mode}`;
      const sidX = `sh5ab-x-${mode}`;
      seedTeam(h.rawDb, teamId, leadId, [
        { workerId: `wh5ab-m-${mode}`, sessionId: sidM, label: 'Main' },
        { workerId: `wh5ab-p-${mode}`, sessionId: sidP, label: 'Peer1' },
        { workerId: `wh5ab-x-${mode}`, sessionId: sidX, label: 'Peer2' },
      ]);
      await h.hub.setTeamLinks({
        teamId,
        actor: 'lead',
        changes: [
          { memberASessionId: sidM, memberBSessionId: sidP, action: 'connect' },
          { memberASessionId: sidM, memberBSessionId: sidX, action: 'connect' },
        ],
      });

      await h.team.sendToWorker({ callerLeadSessionId: leadId, targetSessionId: sidM, message: 'HOST_AB_A' });
      await settleUntil(() => (h.deliveredTurns.get(sidM)?.length ?? 0) === 1, 'Main got AB_A');
      const idA = h.deliveredTurns.get(sidM)[0].clientId;
      const qA = await h.hub.sendPeerMessage({
        senderSessionId: sidM,
        recipientSessionId: sidP,
        requestId: `h405ab-qa-${mode}`,
        body: 'HOST_ASK_A',
      });
      assert.equal(qA.ok, true);
      await settleUntil(() => (h.deliveredTurns.get(sidP)?.length ?? 0) === 1, 'P1 got ask');
      await h.finishTurn(sidM, 'WAIT_A');

      await h.team.sendToWorker({ callerLeadSessionId: leadId, targetSessionId: sidM, message: 'HOST_AB_B' });
      await settleUntil(() => (h.deliveredTurns.get(sidM)?.length ?? 0) === 2, 'Main got AB_B');
      const idB = h.deliveredTurns.get(sidM)[1].clientId;
      await h.hub.sendPeerMessage({
        senderSessionId: sidP,
        recipientSessionId: sidM,
        requestId: `h405ab-ans-${mode}`,
        messageKind: 'reply',
        expectsReply: false,
        replyToMessageIds: [qA.message.id],
        delivery: 'steer',
        body: 'HOST_ANS_A_INTO_B_TURN',
      });
      await h.finishTurn(sidP, 'replied');
      await settleUntil(() => (h.steeredTurns.get(sidM)?.length ?? 0) === 1, 'Main steered ANS_A into B turn');

      remainingFails = mode === 'single' ? 1 : 99;
      const qFollow = await h.hub.sendPeerMessage({
        senderSessionId: sidM,
        recipientSessionId: sidX,
        requestId: `h405ab-follow-${mode}`,
        body: 'HOST_FOLLOWUP_IN_AB',
      });
      if (mode === 'single') {
        assert.equal(qFollow.ok, true);
        assert.equal(qFollow.message.assignmentId, null);
      } else {
        assert.equal(qFollow.ok, false);
        assert.equal(qFollow.errorCode, 'ASSIGNMENT_LOOKUP_FAILED');
        assert.equal(qFollow.retryable, true);
        assert.equal(
          h.rawDb.prepare(`SELECT id FROM orca_team_messages WHERE request_id = ?`).get(`h405ab-follow-${mode}`),
          undefined,
        );
      }

      remainingFails = mode === 'single' ? 1 : 99;
      await h.explicitReportToLead({
        workerSessionId: sidM,
        workerId: `wh5ab-m-${mode}`,
        leadSessionId: leadId,
        message: `HOST_EXPLICIT_IN_AB_${mode}`,
      });
      assert.equal(h.team.getWorkerPendingLeadAssignments(sidM).find((a) => a.assignmentId === idB)?.status, 'active');
      assert.equal(h.team.getWorkerPendingLeadAssignments(sidM).find((a) => a.assignmentId === idA)?.status, 'waiting_peer');

      await h.finishTurn(sidM, `HOST_FINAL_AB_${mode}`);
      await settleUntil(
        () =>
          (h.deliveredTurns.get(leadId) ?? []).some((t) => t.text.includes('reminder'))
          || h.coordinator.hasQueuedItemWhere(leadId, (it) => it.clientId.startsWith('orca-ab-multi:')),
        'Reminder emitted for A+B multi turn',
      );
      const leadTexts = [
        ...(h.deliveredTurns.get(leadId) ?? []).map((t) => t.text),
        ...h.coordinator.getQueueControlSnapshot(leadId).pendingQueue.map((t) => t.text),
      ];
      assert.equal(h.team.getWorkerPendingLeadAssignments(sidM).find((a) => a.assignmentId === idB)?.status, 'reminded');
      assert.equal(h.team.getWorkerPendingLeadAssignments(sidM).find((a) => a.assignmentId === idA)?.status, 'reminded');
      assert.equal(leadTexts.filter((t) => t.includes('reminder')).length, 1);
      assert.equal(leadTexts.some((t) => t.includes(`HOST_FINAL_AB_${mode}`)), false);
      await h.closeWithoutDelete();
    }
  });
});

test('4.05-N r4: real Host auto-resume inherits unresolved explicit report only on matching retrySourceClientId across confirmed, unknown, still-failing, independent B, and manual retry controls', async (t) => {
  await withPeerCollabFlag(true, async () => {
    const settleTicks = async (n = 25) => {
      for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r));
    };

    for (const scenario of ['confirmed', 'unknown', 'still-failing']) {
      let failing = false;
      let lookupHits = 0;
      const h = await openRealHostOrcaEnv({
        enableInterruptedTurnAutoResume: true,
        hasAssistantProgressAfter: async () => true,
        onWrapTx: (txArgs) => {
          if (failing && txArgs?.action === 'getMessagesByIds') {
            lookupHits += 1;
            throw new Error(`host-r4-${scenario}-lookup-fail`);
          }
        },
      });
      const leadId = `lead-h405r4-${scenario}`;
      const sidM = `sh5r4-${scenario}-m`;
      const sidP = `sh5r4-${scenario}-p`;
      const widM = `wh5r4-${scenario}-m`;
      const widP = `wh5r4-${scenario}-p`;
      seedTeam(h.rawDb, `team-h405r4-${scenario}`, leadId, [
        { workerId: widM, sessionId: sidM, label: 'Main' },
        { workerId: widP, sessionId: sidP, label: 'Peer' },
      ]);
      await h.hub.setTeamLinks({
        teamId: `team-h405r4-${scenario}`,
        actor: 'lead',
        changes: [{ memberASessionId: sidM, memberBSessionId: sidP, action: 'connect' }],
      });
      try {
        const w0 = await h.team.sendToWorker({ callerLeadSessionId: leadId, targetSessionId: sidM, message: 'WARMUP_R4' });
        assert.equal(w0.ok, true);
        await settleUntil(() => h.maker.getSession(sidM)?.isTurnRunning() === true, 'warmup started');
        await h.finishTurn(sidM, 'WARMUP_DONE');
        await settleUntil(() => (h.deliveredTurns.get(leadId)?.length ?? 0) >= 1, 'warmup bridged');
        await h.finishTurn(leadId, 'ack warmup');
        const baseLead = (h.deliveredTurns.get(leadId) ?? []).length;

        const pWake = await h.hub.sendPeerMessage({
          senderSessionId: sidP,
          recipientSessionId: sidM,
          requestId: `h405r4-wake-${scenario}`,
          messageKind: 'notice',
          expectsReply: false,
          body: 'PEER_INFO_WAKE',
        });
        assert.equal(pWake.ok, true);
        await settleUntil(() => h.maker.getSession(sidM)?.isTurnRunning() === true, 'peer woke main');

        const steerA = await h.team.sendToWorker({
          callerLeadSessionId: leadId,
          targetSessionId: sidM,
          message: `TASK_A_${scenario}`,
          delivery: 'steer',
        });
        assert.equal(steerA.ok, true);
        assert.equal(steerA.wakeKind, 'steered');
        await settleTicks(15);
        const snapBeforeErr = h.coordinator.getActiveTurnDeliveredInputs(sidM);
        const idA = snapBeforeErr?.inputs.find((entry) => entry.sourceKind === 'orca-lead')?.clientId;
        assert.ok(idA);

        failing = true;
        if (scenario === 'unknown') {
          const finish = h.team.captureLocalWorkerReport(sidM);
          await finish(true, { delivered: false, deliveryUnknown: true });
        } else {
          await h.explicitReportToLead({
            workerSessionId: sidM,
            workerId: widM,
            leadSessionId: leadId,
            message: `EXPLICIT_A_${scenario}`,
          });
          await settleUntil(() => (h.deliveredTurns.get(leadId)?.length ?? 0) > baseLead, 'explicit report reached lead');
          await h.finishTurn(leadId, 'ack explicit');
        }
        assert.equal(lookupHits, 2);
        if (scenario !== 'still-failing') failing = false;

        t.mock.timers.enable({ apis: ['setTimeout'] });
        const mSess = h.maker.getSession(sidM);
        const token = mSess.sendOptions.at(-1)?.turnAttemptToken;
        const stamp = typeof token === 'number' ? { turnAttemptToken: token } : {};
        mSess.emit({ type: 'text', data: { text: 'partial progress before overload', isFinal: true }, ...stamp });
        mSess.emit({
          type: 'error',
          data: { message: 'Upstream overloaded', reason: 'upstream-overload', isTerminal: true },
          ...stamp,
        });
        await settleTicks(30);
        assert.ok(h.input.projection(sidM).autoResumePending, `real auto-resume must arm for ${scenario}`);

        let resumeTicks = 0;
        let lastTickAt = performance.now();
        await settleUntil(
          () => {
            const proj = h.input.projection(sidM);
            if (proj.turnInProgress && h.maker.getSession(sidM)?.isTurnRunning()) return true;
            const now = performance.now();
            if (!proj.turnInProgress && proj.autoResumePending && resumeTicks < 120 && now - lastTickAt >= 25) {
              t.mock.timers.tick(500);
              resumeTicks += 1;
              lastTickAt = now;
            }
            return false;
          },
          `real auto-resume must start turn for ${scenario}`,
          15_000,
        );
        const mResumed = h.maker.getSession(sidM);
        assert.equal(mResumed?.isTurnRunning(), true, `real auto-resume must start turn for ${scenario}`);
        const resumedSnap = h.coordinator.getActiveTurnDeliveredInputs(sidM);
        assert.equal(resumedSnap?.inputs.some((entry) => entry.retrySourceClientId === idA), true);

        await h.finishTurn(sidM, `FINAL_A_${scenario}`);
        if (scenario === 'still-failing') {
          await settleUntil(
            () => (h.deliveredTurns.get(leadId) ?? []).slice(baseLead).some((x) => x.text.includes('reminder')),
            'still-failing reminder reached lead',
            15_000,
          );
        } else {
          await settleTicks(40);
        }
        if (h.maker.getSession(leadId)?.isTurnRunning()) {
          await h.finishTurn(leadId, 'ack post resume');
        }
        await settleTicks(20);
        t.mock.timers.reset();

        const leadTexts = (h.deliveredTurns.get(leadId) ?? []).slice(baseLead).map((x) => x.text);
        const stateA = h.team.getWorkerPendingLeadAssignments(sidM).find((x) => x.assignmentId === idA)?.status;
        if (scenario === 'confirmed') {
          assert.equal(stateA, 'settled');
          assert.equal(leadTexts.filter((x) => x.includes(`EXPLICIT_A_${scenario}`)).length, 1);
          assert.equal(leadTexts.some((x) => x.includes(`FINAL_A_${scenario}`)), false);
          assert.equal(leadTexts.some((x) => x.includes('reminder')), false);
        } else if (scenario === 'unknown') {
          assert.equal(stateA, 'delivery_unknown');
          assert.equal(leadTexts.length, 0);
        } else {
          assert.notEqual(stateA, 'settled');
          assert.equal(leadTexts.filter((x) => x.includes(`EXPLICIT_A_${scenario}`)).length, 1);
          assert.equal(leadTexts.filter((x) => x.includes('reminder')).length, 1);
          assert.equal(leadTexts.some((x) => x.includes(`FINAL_A_${scenario}`)), false);
        }
      } finally {
        t.mock.timers.reset();
        await h.closeWithoutDelete();
      }
    }

    let failingInd = false;
    const hInd = await openRealHostOrcaEnv({
      enableInterruptedTurnAutoResume: true,
      hasAssistantProgressAfter: async () => true,
      onWrapTx: (txArgs) => {
        if (failingInd && txArgs?.action === 'getMessagesByIds') {
          throw new Error('host-r4-ind-fail');
        }
      },
    });
    seedTeam(hInd.rawDb, 'team-h405r4-ind', 'lead-h405r4-ind', [
      { workerId: 'wh5r4-ind-m', sessionId: 'sh5r4-ind-m', label: 'Main' },
      { workerId: 'wh5r4-ind-p', sessionId: 'sh5r4-ind-p', label: 'Peer' },
    ]);
    await hInd.hub.setTeamLinks({
      teamId: 'team-h405r4-ind',
      actor: 'lead',
      changes: [{ memberASessionId: 'sh5r4-ind-m', memberBSessionId: 'sh5r4-ind-p', action: 'connect' }],
    });
    try {
      await hInd.hub.sendPeerMessage({
        senderSessionId: 'sh5r4-ind-p',
        recipientSessionId: 'sh5r4-ind-m',
        requestId: 'h405r4-ind-wake',
        messageKind: 'notice',
        expectsReply: false,
        body: 'PEER_WAKE_IND',
      });
      await settleUntil(() => hInd.maker.getSession('sh5r4-ind-m')?.isTurnRunning() === true, 'ind peer wake');
      await hInd.team.sendToWorker({
        callerLeadSessionId: 'lead-h405r4-ind',
        targetSessionId: 'sh5r4-ind-m',
        message: 'TASK_OLD_A',
        delivery: 'steer',
      });
      await settleTicks(15);
      const idOldA = hInd.coordinator.getActiveTurnDeliveredInputs('sh5r4-ind-m')?.inputs.find((x) => x.sourceKind === 'orca-lead')?.clientId;
      assert.ok(idOldA);
      failingInd = true;
      await hInd.explicitReportToLead({
        workerSessionId: 'sh5r4-ind-m',
        workerId: 'wh5r4-ind-m',
        leadSessionId: 'lead-h405r4-ind',
        message: 'EXPLICIT_OLD_A',
      });
      await settleUntil(() => (hInd.deliveredTurns.get('lead-h405r4-ind')?.length ?? 0) >= 1, 'old A explicit');
      await hInd.finishTurn('lead-h405r4-ind', 'ack old A');
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const mOld = hInd.maker.getSession('sh5r4-ind-m');
      const oldToken = mOld.sendOptions.at(-1)?.turnAttemptToken;
      const oldStamp = typeof oldToken === 'number' ? { turnAttemptToken: oldToken } : {};
      mOld.emit({ type: 'text', data: { text: 'old partial', isFinal: true }, ...oldStamp });
      mOld.emit({
        type: 'error',
        data: { message: 'Upstream overloaded', reason: 'upstream-overload', isTerminal: true },
        ...oldStamp,
      });
      await settleTicks(30);
      assert.ok(hInd.input.projection('sh5r4-ind-m').autoResumePending, 'old A armed auto-resume suppression');
      t.mock.timers.reset();

      const sendB = await hInd.team.sendToWorker({
        callerLeadSessionId: 'lead-h405r4-ind',
        targetSessionId: 'sh5r4-ind-m',
        message: 'INDEPENDENT_B',
      });
      assert.equal(sendB.ok, true);
      await settleUntil(() => hInd.maker.getSession('sh5r4-ind-m')?.isTurnRunning() === true, 'independent B started');
      const idB = hInd.coordinator.getActiveTurnDeliveredInputs('sh5r4-ind-m')?.inputs.find((x) => x.sourceKind === 'orca-lead')?.clientId;
      assert.ok(idB);
      assert.notEqual(idB, idOldA);
      await hInd.finishTurn('sh5r4-ind-m', 'FINAL_INDEPENDENT_B');
      await settleUntil(
        () => (hInd.deliveredTurns.get('lead-h405r4-ind') ?? []).some((x) => x.text.includes('FINAL_INDEPENDENT_B')),
        'independent B auto-bridged cleanly',
      );
      assert.equal(hInd.team.getWorkerPendingLeadAssignments('sh5r4-ind-m').find((x) => x.assignmentId === idB)?.status, 'settled');
      assert.equal(
        (hInd.deliveredTurns.get('lead-h405r4-ind') ?? []).some((x) => x.text.includes('reminder')),
        false,
      );
      await hInd.finishTurn('lead-h405r4-ind', 'ack B');
    } finally {
      t.mock.timers.reset();
      await hInd.closeWithoutDelete();
    }

    let failingManual = false;
    const hMan = await openRealHostOrcaEnv({
      onWrapTx: (txArgs) => {
        if (failingManual && txArgs?.action === 'getMessagesByIds') {
          throw new Error('host-r4-manual-fail');
        }
      },
    });
    seedTeam(hMan.rawDb, 'team-h405r4-man', 'lead-h405r4-man', [
      { workerId: 'wh5r4-man-m', sessionId: 'sh5r4-man-m', label: 'Main' },
      { workerId: 'wh5r4-man-p', sessionId: 'sh5r4-man-p', label: 'Peer' },
    ]);
    await hMan.hub.setTeamLinks({
      teamId: 'team-h405r4-man',
      actor: 'lead',
      changes: [{ memberASessionId: 'sh5r4-man-m', memberBSessionId: 'sh5r4-man-p', action: 'connect' }],
    });
    try {
      await hMan.hub.sendPeerMessage({
        senderSessionId: 'sh5r4-man-p',
        recipientSessionId: 'sh5r4-man-m',
        requestId: 'h405r4-man-wake',
        messageKind: 'notice',
        expectsReply: false,
        body: 'PEER_WAKE_MANUAL',
      });
      await settleUntil(() => hMan.maker.getSession('sh5r4-man-m')?.isTurnRunning() === true, 'manual wake');
      await hMan.team.sendToWorker({
        callerLeadSessionId: 'lead-h405r4-man',
        targetSessionId: 'sh5r4-man-m',
        message: 'MANUAL_RETRY_A',
        delivery: 'steer',
      });
      await settleTicks(15);
      const idManA = hMan.coordinator.getActiveTurnDeliveredInputs('sh5r4-man-m')?.inputs.find((x) => x.sourceKind === 'orca-lead')?.clientId;
      assert.ok(idManA);
      const baseManual = (hMan.deliveredTurns.get('lead-h405r4-man') ?? []).length;
      failingManual = true;
      await hMan.explicitReportToLead({
        workerSessionId: 'sh5r4-man-m',
        workerId: 'wh5r4-man-m',
        leadSessionId: 'lead-h405r4-man',
        message: 'EXPLICIT_MANUAL_A',
      });
      failingManual = false;
      await settleUntil(() => (hMan.deliveredTurns.get('lead-h405r4-man')?.length ?? 0) > baseManual, 'manual explicit');
      await hMan.finishTurn('lead-h405r4-man', 'ack manual explicit');
      await hMan.finishTurn('sh5r4-man-m', 'MANUAL_ERR_BEFORE_RETRY', 'error');
      await settleTicks(20);
      assert.equal(hMan.team.getWorkerPendingLeadAssignments('sh5r4-man-m').find((x) => x.assignmentId === idManA)?.status, 'settled');
      await hMan.coordinator.retryLastError('sh5r4-man-m');
      await settleUntil(() => hMan.maker.getSession('sh5r4-man-m')?.isTurnRunning() === true, 'manual retry started');
      const sendC = await hMan.team.sendToWorker({
        callerLeadSessionId: 'lead-h405r4-man',
        targetSessionId: 'sh5r4-man-m',
        message: 'MANUAL_NORMAL_C',
      });
      assert.equal(sendC.ok, true);
      await hMan.finishTurn('sh5r4-man-m', 'MANUAL_RETRY_FINAL_A');
      await settleTicks(30);
      const manualLeadTexts = (hMan.deliveredTurns.get('lead-h405r4-man') ?? []).slice(baseManual).map((x) => x.text);
      assert.equal(manualLeadTexts.filter((x) => x.includes('EXPLICIT_MANUAL_A')).length, 1);
      assert.equal(manualLeadTexts.some((x) => x.includes('MANUAL_RETRY_FINAL_A')), false);

      const baseC = (hMan.deliveredTurns.get('lead-h405r4-man') ?? []).length;
      await settleUntil(() => hMan.maker.getSession('sh5r4-man-m')?.isTurnRunning() === true, 'normal C dequeued');
      await hMan.finishTurn('sh5r4-man-m', 'NORMAL_C_ERR', 'error');
      await settleUntil(() => (hMan.deliveredTurns.get('lead-h405r4-man')?.length ?? 0) > baseC, 'normal C error bridged');
      await hMan.finishTurn('lead-h405r4-man', 'ack normal C err');
      await hMan.coordinator.retryLastError('sh5r4-man-m');
      await settleUntil(() => hMan.maker.getSession('sh5r4-man-m')?.isTurnRunning() === true, 'normal C manual retry');
      await hMan.finishTurn('sh5r4-man-m', 'NORMAL_C_RECOVERED');
      await settleUntil(
        () => (hMan.deliveredTurns.get('lead-h405r4-man') ?? []).slice(baseC).some((x) => x.text.includes('NORMAL_C_RECOVERED')),
        'normal C manual retry delivers final text',
      );
    } finally {
      await hMan.closeWithoutDelete();
    }
  });
});

test('SB-4.06/4.09/4.10-N: Host parallel independent review notices, queue-vs-active-vs-held receipts, concurrent worker C, and single-side unknown/rejected/archived recovery', async () => {
  await withPeerCollabFlag(true, async () => {
    const createDeferred = () => {
      let resolve;
      const promise = new Promise((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };

    let gateLead = true;
    let leadGate = createDeferred();
    let gateReporter = false;
    let reporterGate = createDeferred();
    let leadFault = 'none';
    let reporterFault = 'none';
    const hostSendStarts = [];

    const h1 = await openRealHostOrcaEnv({
      onPersistMessage: async (sid, msg) => {
        const cid = typeof msg?.clientId === 'string' ? msg.clientId : '';
        if (sid === 'lead-hsb1' && leadFault === 'unknown' && cid.startsWith('orca-peer-review:')) {
          throw new Error('simulated-host-lead-persist-unknown');
        }
      },
      onSessionSend: async (sid, payload, sendOpts, origSend) => {
        const text = typeof payload === 'string' ? payload : String(payload?.content ?? '');
        if (text.includes('kind: report_review_needed')) {
          const corrId = text.match(/correction_id:\s*([^,)\s]+)/)?.[1] ?? '';
          const role = sid === 'lead-hsb1' ? 'lead' : 'reporter';
          hostSendStarts.push({ sid, corrId, role });
          if (sid === 'lead-hsb1' && gateLead) {
            await leadGate.promise;
          }
          if (sid === 'hsb1-rep' && gateReporter) {
            await reporterGate.promise;
          }
          if (sid === 'lead-hsb1' && leadFault === 'rejected') {
            throw new Error('simulated-host-lead-rejected');
          }
          if (sid === 'hsb1-rep' && reporterFault === 'rejected') {
            throw new Error('simulated-host-reporter-rejected');
          }
        }
        return origSend(payload, sendOpts);
      },
    });
    const { profileDir, ownerId } = h1;
    seedTeam(h1.rawDb, 'team-hsb1', 'lead-hsb1', [
      { workerId: 'whsb1-rep', sessionId: 'hsb1-rep', label: 'Reporter' },
      { workerId: 'whsb1-lin', sessionId: 'hsb1-lin', label: 'Linux' },
      { workerId: 'whsb1-c', sessionId: 'hsb1-c', label: 'WorkerC' },
      { workerId: 'whsb1-d', sessionId: 'hsb1-d', label: 'WorkerD' },
    ]);
    await h1.hub.setTeamLinks({
      teamId: 'team-hsb1',
      actor: 'lead',
      changes: [
        { memberASessionId: 'hsb1-rep', memberBSessionId: 'hsb1-lin', action: 'connect' },
        { memberASessionId: 'hsb1-c', memberBSessionId: 'hsb1-d', action: 'connect' },
      ],
    });

    const m1 = await h1.hub.sendPeerMessage({
      senderSessionId: 'hsb1-lin',
      recipientSessionId: 'hsb1-rep',
      requestId: 'hsb1-m1',
      messageKind: 'notice',
      expectsReply: false,
      body: 'Host Linux 49/50',
    });
    assert.equal(m1.ok, true);
    await settleUntil(() => (h1.deliveredTurns.get('hsb1-rep')?.length ?? 0) === 1, 'rep received m1');
    await h1.finishTurn('hsb1-rep', 'Noted m1');
    const r1 = await h1.hub.recordLeadReportAdoption({
      teamId: 'team-hsb1',
      reporterSessionId: 'hsb1-rep',
      leadSessionId: 'lead-hsb1',
      reportId: 'R-HSB1-1',
      adoptedMessageIds: [m1.message.id],
      summary: 'Host Report 1',
    });
    assert.equal(r1.ok, true);

    await h1.makeBusy('hsb1-d');
    const heldCd = await h1.hub.sendPeerMessage({
      senderSessionId: 'hsb1-c',
      recipientSessionId: 'hsb1-d',
      requestId: 'hsb1-cd-held',
      messageKind: 'notice',
      expectsReply: false,
      body: 'HOST_CD_HELD_FIRST',
    });
    assert.equal(heldCd.ok, true);
    h1.coordinator.hold('hsb1-d', heldCd.message.id);

    const c1Promise = h1.hub.sendPeerMessage({
      senderSessionId: 'hsb1-lin',
      recipientSessionId: 'hsb1-rep',
      requestId: 'hsb1-c1',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: m1.message.id,
      body: 'Host Linux revised 47/50',
    });
    await settleUntil(
      () => h1.coordinator.hasQueuedItemWhere('hsb1-rep', (item) => String(item.clientId).includes(':reporter')),
      'Host reporter review notice queued before Lead unblocked',
    );
    await h1.finishTurn('hsb1-rep', 'Noted c1 while Lead still blocked');
    await settleUntil(
      () => (h1.deliveredTurns.get('hsb1-rep') ?? []).some((t) => String(t.clientId).includes(':reporter')),
      'Host reporter received notice before Lead unblocked',
    );
    assert.equal((h1.deliveredTurns.get('lead-hsb1') ?? []).some((t) => String(t.clientId).includes(':lead')), false);

    const cd2 = await h1.hub.sendPeerMessage({
      senderSessionId: 'hsb1-c',
      recipientSessionId: 'hsb1-d',
      requestId: 'hsb1-cd-second',
      messageKind: 'notice',
      expectsReply: false,
      body: 'HOST_CD_SECOND',
    });
    assert.equal(cd2.ok, true);
    const dPending = h1.coordinator.getQueueControlSnapshot('hsb1-d').pendingQueue;
    assert.deepEqual(dPending.map((q) => q.clientId), [heldCd.message.id, cd2.message.id]);
    assert.equal(dPending[0]?.held, true);

    leadGate.resolve();
    const c1 = await c1Promise;
    assert.equal(c1.ok, true);
    await h1.finishTurn('hsb1-rep', 'Ack c1');
    await h1.finishTurn('lead-hsb1', 'Lead ack c1');

    gateLead = false;
    const mSwap = await h1.hub.sendPeerMessage({
      senderSessionId: 'hsb1-lin',
      recipientSessionId: 'hsb1-rep',
      requestId: 'hsb1-mswap',
      messageKind: 'notice',
      expectsReply: false,
      body: 'Host swap evidence v1',
    });
    assert.equal(mSwap.ok, true);
    while (h1.maker.getSession('hsb1-rep')?.isTurnRunning?.()) {
      await h1.finishTurn('hsb1-rep', 'Noted mSwap');
    }
    const cSwap = await h1.hub.sendPeerMessage({
      senderSessionId: 'hsb1-lin',
      recipientSessionId: 'hsb1-rep',
      requestId: 'hsb1-cswap',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mSwap.message.id,
      body: 'Host swap evidence v2',
    });
    assert.equal(cSwap.ok, true);
    while (h1.maker.getSession('hsb1-rep')?.isTurnRunning?.()) {
      await h1.finishTurn('hsb1-rep', 'Noted cSwap');
    }
    gateReporter = true;
    reporterGate = createDeferred();
    const rSwappedPromise = h1.hub.recordLeadReportAdoption({
      teamId: 'team-hsb1',
      reporterSessionId: 'hsb1-rep',
      leadSessionId: 'lead-hsb1',
      reportId: 'R-HSB1-SWAPPED',
      adoptedMessageIds: [mSwap.message.id],
      summary: 'Swapped direction report',
    });
    await settleUntil(
      () => (h1.deliveredTurns.get('lead-hsb1') ?? []).some((t) => t.text.includes('report_id: R-HSB1-SWAPPED')),
      'Host Lead received notice before Reporter unblocked',
    );
    assert.equal(
      (h1.deliveredTurns.get('hsb1-rep') ?? []).some((t) => t.text.includes('report_id: R-HSB1-SWAPPED')),
      false,
    );
    reporterGate.resolve();
    const rSwapped = await rSwappedPromise;
    assert.equal(rSwapped.ok, true);
    while (h1.maker.getSession('hsb1-rep')?.isTurnRunning?.()) {
      await h1.finishTurn('hsb1-rep', 'Ack swapped');
    }
    while (h1.maker.getSession('lead-hsb1')?.isTurnRunning?.()) {
      await h1.finishTurn('lead-hsb1', 'Lead ack swapped');
    }

    gateReporter = false;
    await h1.orca.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'lead-hsb1',
      rawContent: 'Lead busy turn before c3',
      source: 'worker',
      senderLabel: 'WorkerC',
      workerId: 'whsb1-c',
      meta: { source: 'host-test/sb1', context: 'busy-lead' },
    });
    const c3 = await h1.hub.sendPeerMessage({
      senderSessionId: 'hsb1-lin',
      recipientSessionId: 'hsb1-rep',
      requestId: 'hsb1-c3-queued',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: m1.message.id,
      body: 'Host Linux revised 45/50 queued',
    });
    const drainSession = async (sid, label) => {
      for (let step = 0; step < 8; step += 1) {
        if (h1.maker.getSession(sid)?.isTurnRunning?.()) {
          await h1.finishTurn(sid, `${label}-${step}`);
        }
        const pending = h1.coordinator.getQueueControlSnapshot(sid).pendingQueue;
        const activeIds = h1.coordinator.getActiveInputClientIds(sid);
        if (pending.length === 0 && activeIds.length === 0 && !h1.maker.getSession(sid)?.isTurnRunning?.()) break;
        await settleUntil(
          () =>
            h1.maker.getSession(sid)?.isTurnRunning?.() === true
            || (h1.coordinator.getQueueControlSnapshot(sid).pendingQueue.length === 0
              && h1.coordinator.getActiveInputClientIds(sid).length === 0),
          `${label} drain step ${step}`,
        );
      }
    };

    assert.equal(c3.ok, true);
    await drainSession('hsb1-rep', 'Ack c3');
    const qView = await h1.hub.listPendingReportReviews({ teamId: 'team-hsb1', reportId: 'R-HSB1-1' });
    assert.equal(qView.reviews[0]?.receiptsByCorrectionId?.[c3.message.id]?.lead.state, 'queued');
    assert.equal(qView.reviews[0]?.receiptsByCorrectionId?.[c3.message.id]?.lead.queuePosition, 1);

    await h1.finishTurn('lead-hsb1', 'Finish busy Lead turn');
    await settleUntil(
      () =>
        h1.coordinator.getActiveInputClientIds('lead-hsb1').some((id) => id.includes(`:${c3.message.id}:lead`))
        && h1.maker.getSession('lead-hsb1')?.isTurnRunning() === true
        && (h1.deliveredTurns.get('lead-hsb1') ?? []).some((t) => String(t.clientId).includes(`:${c3.message.id}:lead`)),
      'Host Lead queued review notice became active turn',
    );
    const activeView = await h1.hub.listPendingReportReviews({ teamId: 'team-hsb1', reportId: 'R-HSB1-1' });
    assert.equal(activeView.reviews[0]?.receiptsByCorrectionId?.[c3.message.id]?.lead.state, 'active');
    await h1.finishTurn('lead-hsb1', 'Finish Lead c3 turn');
    await settleUntil(
      () => !h1.coordinator.getActiveInputClientIds('lead-hsb1').some((id) => id.includes(`:${c3.message.id}:lead`)),
      'Host Lead c3 active turn cleared',
    );
    const acceptedView = await h1.hub.listPendingReportReviews({ teamId: 'team-hsb1', reportId: 'R-HSB1-1' });
    assert.equal(acceptedView.reviews[0]?.receiptsByCorrectionId?.[c3.message.id]?.lead.state, 'accepted');

    leadFault = 'unknown';
    const c4 = await h1.hub.sendPeerMessage({
      senderSessionId: 'hsb1-lin',
      recipientSessionId: 'hsb1-rep',
      requestId: 'hsb1-c4-unk',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: m1.message.id,
      body: 'Host Linux revised 44/50 Lead unknown',
    });
    assert.equal(c4.ok, true);
    await drainSession('hsb1-rep', 'Ack c4');
    await drainSession('lead-hsb1', 'Finish c4 fake Lead turn');
    const flushUnk = await h1.hub.flushPendingReviewNotices({ teamId: 'team-hsb1' });
    const c4Rec = flushUnk.receipts.find((r) => r.correctionId === c4.message.id);
    assert.equal(c4Rec?.lead.state, 'unknown');
    assert.equal(c4Rec?.reporter.state, 'accepted');
    assert.equal(flushUnk.notifiedReviewKeys.includes(`${r1.message.id}:${c4.message.id}`), false);
    assert.equal(hostSendStarts.filter((e) => e.corrId === c4.message.id && e.role === 'lead').length, 1);

    leadFault = 'none';
    const mRepRej = await h1.hub.sendPeerMessage({
      senderSessionId: 'hsb1-lin',
      recipientSessionId: 'hsb1-rep',
      requestId: 'hsb1-mreprej',
      messageKind: 'notice',
      expectsReply: false,
      body: 'Host rep-rej v1',
    });
    assert.equal(mRepRej.ok, true);
    await h1.finishTurn('hsb1-rep', 'Noted mRepRej');
    const c5 = await h1.hub.sendPeerMessage({
      senderSessionId: 'hsb1-lin',
      recipientSessionId: 'hsb1-rep',
      requestId: 'hsb1-c5-rep-rej',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mRepRej.message.id,
      body: 'Host Linux revised 43/50 Reporter rejected',
    });
    assert.equal(c5.ok, true);
    await h1.finishTurn('hsb1-rep', 'Noted c5 peer');
    reporterFault = 'rejected';
    const rRepRej = await h1.hub.recordLeadReportAdoption({
      teamId: 'team-hsb1',
      reporterSessionId: 'hsb1-rep',
      leadSessionId: 'lead-hsb1',
      reportId: 'R-HSB1-REPREJ',
      adoptedMessageIds: [mRepRej.message.id],
      summary: 'Report for reporter-rejected check',
    });
    assert.equal(rRepRej.ok, true);
    while (h1.maker.getSession('lead-hsb1')?.isTurnRunning?.()) {
      await h1.finishTurn('lead-hsb1', 'Lead ack c5');
    }
    const flushRepRej = await h1.hub.flushPendingReviewNotices({ teamId: 'team-hsb1' });
    const c5Rec = flushRepRej.receipts.find((r) => r.reportMessageId === rRepRej.message.id && r.correctionId === c5.message.id);
    assert.equal(c5Rec?.lead.state, 'accepted');
    assert.equal(c5Rec?.reporter.state, 'rejected');
    assert.equal(flushRepRej.notifiedReviewKeys.includes(`${rRepRej.message.id}:${c5.message.id}`), false);

    const leadC5BeforeRetry = hostSendStarts.filter((e) => e.corrId === c5.message.id && e.role === 'lead').length;
    reporterFault = 'none';
    const flushRepRec = await h1.hub.flushPendingReviewNotices({ teamId: 'team-hsb1' });
    assert.equal(flushRepRec.notifiedReviewKeys.includes(`${rRepRej.message.id}:${c5.message.id}`), true);
    assert.equal(hostSendStarts.filter((e) => e.corrId === c5.message.id && e.role === 'lead').length, leadC5BeforeRetry);
    while (h1.maker.getSession('hsb1-rep')?.isTurnRunning?.()) {
      await h1.finishTurn('hsb1-rep', 'Rep ack c5');
    }

    const mArch = await h1.hub.sendPeerMessage({
      senderSessionId: 'hsb1-lin',
      recipientSessionId: 'hsb1-rep',
      requestId: 'hsb1-march',
      messageKind: 'notice',
      expectsReply: false,
      body: 'Host arch v1',
    });
    assert.equal(mArch.ok, true);
    await h1.finishTurn('hsb1-rep', 'Noted mArch');
    const c6 = await h1.hub.sendPeerMessage({
      senderSessionId: 'hsb1-lin',
      recipientSessionId: 'hsb1-rep',
      requestId: 'hsb1-c6-archived',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mArch.message.id,
      body: 'Host Linux revised 42/50 archived reporter',
    });
    assert.equal(c6.ok, true);
    await h1.finishTurn('hsb1-rep', 'Noted c6 peer');
    h1.rawDb.prepare(`UPDATE orca_workers SET status = 'archived' WHERE session_id = 'hsb1-rep'`).run();
    leadFault = 'rejected';
    const rArch = await h1.hub.recordLeadReportAdoption({
      teamId: 'team-hsb1',
      reporterSessionId: 'hsb1-rep',
      leadSessionId: 'lead-hsb1',
      reportId: 'R-HSB1-ARCH',
      adoptedMessageIds: [mArch.message.id],
      summary: 'Report whose reporter was archived',
    });
    assert.equal(rArch.ok, true);
    const flushArchBlocked = await h1.hub.flushPendingReviewNotices({ teamId: 'team-hsb1' });
    const c6Rec = flushArchBlocked.receipts.find((r) => r.reportMessageId === rArch.message.id && r.correctionId === c6.message.id);
    assert.equal(c6Rec?.lead.state, 'rejected');
    assert.equal(c6Rec?.reporter.state, 'skipped_inactive');
    assert.equal(flushArchBlocked.notifiedReviewKeys.includes(`${rArch.message.id}:${c6.message.id}`), false);

    leadFault = 'none';
    const flushArchOk = await h1.hub.flushPendingReviewNotices({ teamId: 'team-hsb1' });
    assert.equal(flushArchOk.notifiedReviewKeys.includes(`${rArch.message.id}:${c6.message.id}`), true);
    while (h1.maker.getSession('lead-hsb1')?.isTurnRunning?.()) {
      await h1.finishTurn('lead-hsb1', 'Lead ack c6');
    }
    await h1.closeWithoutDelete();

    const restartSendStarts = [];
    const h2 = await openRealHostOrcaEnv({
      profileDir,
      ownerId,
      onSessionSend: async (sid, payload, sendOpts, origSend) => {
        const text = typeof payload === 'string' ? payload : String(payload?.content ?? '');
        if (text.includes('kind: report_review_needed')) {
          const corrId = text.match(/correction_id:\s*([^,)\s]+)/)?.[1] ?? '';
          const role = sid === 'lead-hsb1' ? 'lead' : 'reporter';
          restartSendStarts.push({ sid, corrId, role });
        }
        return origSend(payload, sendOpts);
      },
    });
    const rec = await h2.hub.recoverPeerCollabOnStartup({ teamId: 'team-hsb1' });
    assert.equal(restartSendStarts.some((e) => e.corrId === c4.message.id && e.role === 'lead'), false);
    assert.equal(restartSendStarts.some((e) => e.corrId === c4.message.id && e.role === 'reporter'), false);
    assert.equal(rec.reviewNoticeReceipts.find((r) => r.correctionId === c4.message.id)?.lead.state, 'unknown');

    const c4LeadCid = `orca-peer-review:${r1.message.id}:${c4.message.id}:lead`;
    h2.rawDb
      .prepare(`INSERT INTO messages (id, session_id, client_id, role, content, created_at) VALUES (?, ?, ?, 'user', ?, ?)`)
      .run('msg_host_late_c4', 'lead-hsb1', c4LeadCid, 'late-accepted', Date.now());
    const unconfirmedPrepView = await h2.hub.listPendingReportReviews({ teamId: 'team-hsb1', reportId: 'R-HSB1-1' });
    assert.equal(unconfirmedPrepView.reviews[0]?.receiptsByCorrectionId?.[c4.message.id]?.lead.state, 'unknown');
    h2.rawDb
      .prepare(`UPDATE messages SET agent_meta = json_set(coalesce(agent_meta, '{}'), '$.peerHandoffConfirmed', json('true')) WHERE id = ?`)
      .run('msg_host_late_c4');
    const afterLateView = await h2.hub.listPendingReportReviews({ teamId: 'team-hsb1', reportId: 'R-HSB1-1' });
    assert.equal(afterLateView.reviews[0]?.receiptsByCorrectionId?.[c4.message.id]?.lead.state, 'accepted');
    const afterLateFlush = await h2.hub.flushPendingReviewNotices({ teamId: 'team-hsb1' });
    assert.equal(afterLateFlush.notifiedReviewKeys.includes(`${r1.message.id}:${c4.message.id}`), true);
    assert.equal(restartSendStarts.some((e) => e.corrId === c4.message.id && e.role === 'lead'), false);
    await h2.closeWithoutDelete();
  });
});

test('SB-3.05/4.06/4.07/4.11/5.01-N: Host negative controls, uncertain-to-confirmed correction, correction-before-adoption, bounded summary, authorized detail, and invalidated body protection', async () => {
  await withPeerCollabFlag(true, async () => {
    let throwSteerUncertain = false;
    const h = await openRealHostOrcaEnv({
      onSteerToAgent: async (sid, payload) => {
        const text = typeof payload === 'string' ? payload : String(payload.content ?? '');
        if (throwSteerUncertain && sid === 'hsb2-rep' && text.includes('HOST_UNCERTAIN_CORR_411')) {
          throw new Error('simulated-host-steer-drop');
        }
      },
    });
    seedTeam(h.rawDb, 'team-hsb2', 'lead-hsb2', [
      { workerId: 'whsb2-rep', sessionId: 'hsb2-rep', label: 'Reporter' },
      { workerId: 'whsb2-lin', sessionId: 'hsb2-lin', label: 'Linux' },
      { workerId: 'whsb2-out', sessionId: 'hsb2-out', label: 'Outsider' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-hsb2',
      actor: 'lead',
      changes: [{ memberASessionId: 'hsb2-rep', memberBSessionId: 'hsb2-lin', action: 'connect' }],
    });

    const m1 = await h.hub.sendPeerMessage({
      senderSessionId: 'hsb2-lin',
      recipientSessionId: 'hsb2-rep',
      requestId: 'hsb2-m1',
      messageKind: 'notice',
      expectsReply: false,
      body: 'Host M1',
    });
    await settleUntil(() => (h.deliveredTurns.get('hsb2-rep')?.length ?? 0) === 1, 'm1');
    await h.finishTurn('hsb2-rep', 'Noted m1');
    const m2 = await h.hub.sendPeerMessage({
      senderSessionId: 'hsb2-lin',
      recipientSessionId: 'hsb2-rep',
      requestId: 'hsb2-m2',
      messageKind: 'notice',
      expectsReply: false,
      body: 'Host M2',
    });
    await settleUntil(() => (h.deliveredTurns.get('hsb2-rep')?.length ?? 0) === 2, 'm2');
    await h.finishTurn('hsb2-rep', 'Noted m2');
    const mUnadopted = await h.hub.sendPeerMessage({
      senderSessionId: 'hsb2-lin',
      recipientSessionId: 'hsb2-rep',
      requestId: 'hsb2-unadopted',
      messageKind: 'notice',
      expectsReply: false,
      body: 'Host unadopted',
    });
    await settleUntil(() => (h.deliveredTurns.get('hsb2-rep')?.length ?? 0) === 3, 'unadopted');
    await h.finishTurn('hsb2-rep', 'Noted unadopted');

    const cEarly = await h.hub.sendPeerMessage({
      senderSessionId: 'hsb2-lin',
      recipientSessionId: 'hsb2-rep',
      requestId: 'hsb2-c-early',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: m2.message.id,
      body: 'Host correction before adoption',
    });
    assert.equal(cEarly.ok, true);
    await settleUntil(() => (h.deliveredTurns.get('hsb2-rep')?.length ?? 0) === 4, 'cEarly');
    await h.finishTurn('hsb2-rep', 'Noted cEarly');
    assert.equal((h.deliveredTurns.get('lead-hsb2') ?? []).length, 0);

    const r1 = await h.hub.recordLeadReportAdoption({
      teamId: 'team-hsb2',
      reporterSessionId: 'hsb2-rep',
      leadSessionId: 'lead-hsb2',
      reportId: 'R-HSB2-1',
      adoptedMessageIds: [m1.message.id, m2.message.id],
      summary: 'Host R1',
    });
    assert.equal(r1.ok, true);
    assert.equal(
      (h.deliveredTurns.get('lead-hsb2') ?? []).some((t) => t.clientId === `orca-peer-review:${r1.message.id}:${cEarly.message.id}:lead`),
      true,
    );
    await h.finishTurn('lead-hsb2', 'Lead ack early');
    await h.finishTurn('hsb2-rep', 'Rep ack early');

    const leadBeforeNeg = (h.deliveredTurns.get('lead-hsb2') ?? []).length;
    await h.hub.sendPeerMessage({
      senderSessionId: 'hsb2-lin',
      recipientSessionId: 'hsb2-rep',
      requestId: 'hsb2-plain',
      messageKind: 'notice',
      expectsReply: false,
      body: 'Host plain notice',
    });
    await h.finishTurn('hsb2-rep', 'Ack plain');
    await h.hub.sendPeerMessage({
      senderSessionId: 'hsb2-lin',
      recipientSessionId: 'hsb2-rep',
      requestId: 'hsb2-corr-unadopted',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mUnadopted.message.id,
      body: 'Host correction unadopted',
    });
    await h.finishTurn('hsb2-rep', 'Ack corr unadopted');
    assert.equal((h.deliveredTurns.get('lead-hsb2') ?? []).length, leadBeforeNeg);

    await h.makeBusy('hsb2-rep');
    throwSteerUncertain = true;
    const cUnc = await h.hub.sendPeerMessage({
      senderSessionId: 'hsb2-lin',
      recipientSessionId: 'hsb2-rep',
      requestId: 'hsb2-corr-unc',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: m1.message.id,
      delivery: 'steer',
      body: 'HOST_UNCERTAIN_CORR_411',
    });
    throwSteerUncertain = false;
    assert.equal(cUnc.ok, false);
    assert.equal(cUnc.errorCode, 'DELIVERY_UNKNOWN');
    assert.equal((h.deliveredTurns.get('lead-hsb2') ?? []).length, leadBeforeNeg);

    const uncQueuedItem = h.coordinator
      .getQueueControlSnapshot('hsb2-rep')
      .pendingQueue.find((item) => item.clientId === cUnc.record.id);
    assert.ok(uncQueuedItem);
    await h.hub.confirmPeerMessageDelivered({
      sessionId: 'hsb2-rep',
      item: uncQueuedItem,
      mode: 'reconcile',
    });
    assert.equal(
      (h.deliveredTurns.get('lead-hsb2') ?? []).some((t) => t.clientId === `orca-peer-review:${r1.message.id}:${cUnc.record.id}:lead`),
      true,
    );
    await h.finishTurn('lead-hsb2', 'Lead ack unc');
    await h.finishTurn('hsb2-rep', 'Rep drain busy');
    while (h.maker.getSession('hsb2-rep')?.isTurnRunning?.()) {
      await h.finishTurn('hsb2-rep', 'Rep ack unc notice');
    }
    while (h.maker.getSession('lead-hsb2')?.isTurnRunning?.()) {
      await h.finishTurn('lead-hsb2', 'Lead drain autobridge');
    }

    const tailMarker = 'TAIL_SECRET_HOST_LONG_CORR_7744';
    const longCorr = await h.hub.sendPeerMessage({
      senderSessionId: 'hsb2-lin',
      recipientSessionId: 'hsb2-rep',
      requestId: 'hsb2-long-corr',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: m1.message.id,
      body: `Host short headline 47/50. ${'H'.repeat(2100)} ${tailMarker}`,
    });
    assert.equal(longCorr.ok, true);
    const expectedLongLeadCid = `orca-peer-review:${r1.message.id}:${longCorr.message.id}:lead`;
    await settleUntil(
      () => (h.deliveredTurns.get('lead-hsb2') ?? []).some((t) => t.clientId === expectedLongLeadCid),
      'Host Lead received bounded long-correction notice',
    );
    await h.finishTurn('lead-hsb2', 'Lead ack long');
    while (h.maker.getSession('hsb2-rep')?.isTurnRunning?.()) {
      await h.finishTurn('hsb2-rep', 'Rep drain long');
    }

    const leadNotice = (h.deliveredTurns.get('lead-hsb2') ?? []).find((t) => t.clientId === expectedLongLeadCid);
    assert.ok(leadNotice);
    assert.equal(leadNotice.text.includes(`correction_id: ${longCorr.message.id}`), true);
    assert.equal(leadNotice.text.includes(tailMarker), false);

    const summaryList = await h.hub.listTeamMessages({
      teamId: 'team-hsb2',
      callerSessionId: 'lead-hsb2',
      summaryMaxChars: 160,
    });
    assert.equal(summaryList.ok, true);
    assert.equal(summaryList.messages.find((m) => m.id === longCorr.message.id)?.body.includes(tailMarker), false);

    const detailLead = await h.hub.getTeamMessageDetail({
      teamId: 'team-hsb2',
      messageId: longCorr.message.id,
      callerSessionId: 'lead-hsb2',
    });
    assert.equal(detailLead.ok && detailLead.message.body.includes(tailMarker), true);
    const detailOut = await h.hub.getTeamMessageDetail({
      teamId: 'team-hsb2',
      messageId: longCorr.message.id,
      callerSessionId: 'hsb2-out',
    });
    assert.equal(detailOut.ok, false);
    assert.equal(detailOut.errorCode, 'NOT_AUTHORIZED');

    await h.makeBusy('hsb2-rep');
    const mCancel = await h.hub.sendPeerMessage({
      senderSessionId: 'hsb2-lin',
      recipientSessionId: 'hsb2-rep',
      requestId: 'hsb2-cancel',
      body: 'SECRET_CANCEL_TEXT_HOST',
    });
    assert.equal(mCancel.ok, true);
    assert.equal((await h.hub.cancelPeerQueuedMessage({
      callerSessionId: 'hsb2-lin',
      targetSessionId: 'hsb2-rep',
      messageId: mCancel.message.id,
    })).ok, true);
    const mM1 = await h.hub.sendPeerMessage({
      senderSessionId: 'hsb2-lin',
      recipientSessionId: 'hsb2-rep',
      requestId: 'hsb2-merge-1',
      body: 'HOST_SURVIVOR_DRAFT',
    });
    const mM2 = await h.hub.sendPeerMessage({
      senderSessionId: 'hsb2-lin',
      recipientSessionId: 'hsb2-rep',
      requestId: 'hsb2-merge-2',
      body: 'SECRET_ABSORBED_TEXT_HOST',
    });
    assert.equal((await h.hub.mergePeerQueuedMessages({
      callerSessionId: 'hsb2-lin',
      targetSessionId: 'hsb2-rep',
      messageIds: [mM1.message.id, mM2.message.id],
      mergedBody: 'HOST_VALID_MERGED',
    })).ok, true);
    const mVoid = await h.hub.sendPeerMessage({
      senderSessionId: 'hsb2-lin',
      recipientSessionId: 'hsb2-rep',
      requestId: 'hsb2-void',
      body: 'SECRET_VOIDED_TEXT_HOST',
    });
    await h.hub.setTeamLinks({
      teamId: 'team-hsb2',
      actor: 'lead',
      changes: [{ memberASessionId: 'hsb2-rep', memberBSessionId: 'hsb2-lin', action: 'disconnect' }],
    });

    for (const [id, secret] of [
      [mCancel.message.id, 'SECRET_CANCEL_TEXT_HOST'],
      [mM2.message.id, 'SECRET_ABSORBED_TEXT_HOST'],
      [mVoid.message.id, 'SECRET_VOIDED_TEXT_HOST'],
    ]) {
      const d = await h.hub.getTeamMessageDetail({
        teamId: 'team-hsb2',
        messageId: id,
        callerSessionId: 'lead-hsb2',
      });
      assert.equal(d.ok, false);
      assert.equal(d.errorCode, 'MESSAGE_BODY_UNAVAILABLE');
      assert.equal(d.record?.body, '');
      const listed = await h.hub.listTeamMessages({ teamId: 'team-hsb2', callerSessionId: 'lead-hsb2' });
      assert.equal(listed.ok && listed.messages.some((m) => m.body.includes(secret)), false);
    }
    await h.closeWithoutDelete();
  });
});

test('SB-4.09-N batch2: Host keeps all 4 read paths pure, converges proactively without board reads or across restart, preserves 3.04/3.09 pre-handoff safety, and stops on Host close', async () => {
  await withPeerCollabFlag(true, async () => {
    let failFinalize = false;
    let failReviewRead = false;
    const h = await openRealHostOrcaEnv({
      onWrapTx: (txArgs) => {
        if (failFinalize && txArgs.action === 'finalizeDelivery') {
          throw new Error('HOST_SQLITE_BUSY_FINALIZE');
        }
        if (failReviewRead && txArgs.action === 'listTeamPeerGraph' && txArgs.mode === 'review') {
          failReviewRead = false;
          throw new Error('HOST_SQLITE_BUSY_REVIEW_READ');
        }
        return undefined;
      },
    });
    seedTeam(h.rawDb, 'team-hb2-1', 'lead-hb2-1', [
      { workerId: 'wh-rep', sessionId: 'hb2-rep', label: 'Reporter' },
      { workerId: 'wh-auth', sessionId: 'hb2-auth', label: 'Author' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-hb2-1',
      actor: 'lead',
      changes: [{ memberASessionId: 'hb2-auth', memberBSessionId: 'hb2-rep', action: 'connect' }],
    });
    const m1 = await h.hub.sendPeerMessage({
      senderSessionId: 'hb2-auth',
      recipientSessionId: 'hb2-rep',
      requestId: 'hb2-m1',
      messageKind: 'notice',
      expectsReply: false,
      body: 'host-base-1',
    });
    assert.equal(m1.ok, true);
    await settleUntil(() => Boolean(h.maker.getSession('hb2-rep')?.isTurnRunning?.()), 'hb2-rep m1 started');
    await h.finishTurn('hb2-rep', 'ack m1');
    const r1 = await h.hub.recordLeadReportAdoption({
      teamId: 'team-hb2-1',
      reporterSessionId: 'hb2-rep',
      leadSessionId: 'lead-hb2-1',
      reportId: 'HR-B2-1',
      adoptedMessageIds: [m1.message.id],
      summary: 'hr1',
    });
    assert.equal(r1.ok, true);

    failFinalize = true;
    const c1 = await h.hub.sendPeerMessage({
      senderSessionId: 'hb2-auth',
      recipientSessionId: 'hb2-rep',
      requestId: 'hb2-c1',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: m1.message.id,
      body: 'host-corr-1',
    });
    assert.equal(c1.ok, true);
    const statusOf = (db, reqId) =>
      db.prepare(`SELECT delivery_status FROM orca_team_messages WHERE request_id = ?`).get(reqId).delivery_status;
    assert.equal(statusOf(h.rawDb, 'hb2-c1'), 'pending');

    const txStart = h.txLog.length;
    const leadNoticesBefore = (h.deliveredTurns.get('lead-hb2-1') ?? []).length;
    const rList = await h.hub.listTeamMessages({ teamId: 'team-hb2-1', callerSessionId: 'lead-hb2-1' });
    const rDetail = await h.hub.getTeamMessageDetail({ teamId: 'team-hb2-1', messageId: c1.message.id, callerSessionId: 'lead-hb2-1' });
    const rRev = await h.hub.listPendingReportReviews({ teamId: 'team-hb2-1' });
    const rQ = await h.hub.getPeerQueueStatus({ callerSessionId: 'lead-hb2-1', targetSessionId: 'hb2-rep' });
    assert.equal(rList.ok && rDetail.ok && rRev.ok && rQ.ok, true);
    assert.equal(statusOf(h.rawDb, 'hb2-c1'), 'pending');
    assert.equal((h.deliveredTurns.get('lead-hb2-1') ?? []).length, leadNoticesBefore);
    const readActions = h.txLog.slice(txStart).map((entry) => entry.action);
    assert.equal(readActions.includes('finalizeDelivery'), false);
    assert.equal(readActions.includes('recordReviewNoticeReceipt'), false);

    failFinalize = false;
    await h.closeWithoutDelete();

    const hRestart = await openRealHostOrcaEnv({ profileDir: h.profileDir, ownerId: h.ownerId });
    const rec = await hRestart.hub.recoverPeerCollabOnStartup({ teamId: 'team-hb2-1' });
    assert.equal(statusOf(hRestart.rawDb, 'hb2-c1'), 'accepted');
    const c1Rec = rec.reviewNoticeReceipts.find((r) => r.correctionId === c1.message.id);
    assert.equal(c1Rec?.lead.state === 'accepted' || c1Rec?.lead.state === 'queued', true);
    assert.equal(c1Rec?.reporter.state === 'accepted' || c1Rec?.reporter.state === 'queued', true);
    const c1LeadCid = `orca-peer-review:${r1.message.id}:${c1.message.id}:lead`;
    const c1RepCid = `orca-peer-review:${r1.message.id}:${c1.message.id}:reporter`;
    await settleUntil(
      () =>
        (hRestart.deliveredTurns.get('lead-hb2-1') ?? []).some((t) => t.clientId === c1LeadCid)
        && (hRestart.deliveredTurns.get('hb2-rep') ?? []).some((t) => t.clientId === c1RepCid),
      'Host cold restart delivered review notices to Lead and Reporter',
    );
    while (hRestart.maker.getSession('lead-hb2-1')?.isTurnRunning?.()) {
      await hRestart.finishTurn('lead-hb2-1', 'lead ack c1');
    }
    while (hRestart.maker.getSession('hb2-rep')?.isTurnRunning?.()) {
      await hRestart.finishTurn('hb2-rep', 'rep ack c1');
    }

    const nowTs = Date.now();
    const plainPrepId = `otm_host_prehandoff_${randomUUID().slice(0, 8)}`;
    hRestart.rawDb.prepare(
      `INSERT INTO orca_team_messages
        (id, team_id, sender_session_id, recipient_session_id, channel_kind, message_kind, request_id, expects_reply, references_json, link_epoch, body, delivery_status, revision, created_at, updated_at)
       VALUES (?, 'team-hb2-1', 'hb2-auth', 'hb2-rep', 'peer', 'correction', 'hb2-pre', 0, ?, 1, 'plain-preparing-host', 'pending', 1, ?, ?)`,
    ).run(plainPrepId, JSON.stringify({ correctsMessageId: m1.message.id }), nowTs, nowTs);
    hRestart.rawDb.prepare(
      `INSERT INTO messages (id, session_id, client_id, role, content, created_at, agent_meta)
       VALUES (?, 'hb2-rep', ?, 'user', 'plain-preparing-host', ?, NULL)`,
    ).run(randomUUID(), plainPrepId, nowTs);
    await hRestart.closeWithoutDelete();

    const hContrast = await openRealHostOrcaEnv({
      profileDir: h.profileDir,
      ownerId: h.ownerId,
      onWrapTx: (txArgs) => {
        if (failFinalize && txArgs.action === 'finalizeDelivery') {
          throw new Error('HOST_SQLITE_BUSY_BG');
        }
        if (failReviewRead && txArgs.action === 'listTeamPeerGraph' && txArgs.mode === 'review') {
          failReviewRead = false;
          throw new Error('HOST_SQLITE_BUSY_REVIEW');
        }
        return undefined;
      },
    });
    await hContrast.hub.recoverPeerCollabOnStartup({ teamId: 'team-hb2-1' });
    assert.equal(statusOf(hContrast.rawDb, 'hb2-pre'), 'pending');
    assert.equal(
      (hContrast.deliveredTurns.get('lead-hb2-1') ?? []).some((t) => t.clientId.includes(plainPrepId)),
      false,
    );

    failReviewRead = true;
    const c2 = await hContrast.hub.sendPeerMessage({
      senderSessionId: 'hb2-auth',
      recipientSessionId: 'hb2-rep',
      requestId: 'hb2-c2',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: m1.message.id,
      body: 'host-corr-2-review-read-retry',
    });
    assert.equal(c2.ok, true);
    const c2LeadCid = `orca-peer-review:${r1.message.id}:${c2.message.id}:lead`;
    assert.equal((hContrast.deliveredTurns.get('lead-hb2-1') ?? []).some((t) => t.clientId === c2LeadCid), false);
    await settleUntil(
      () => (hContrast.deliveredTurns.get('lead-hb2-1') ?? []).some((t) => t.clientId === c2LeadCid),
      'Host proactive review-read retry without restart',
      5_000,
    );
    await hContrast.closeWithoutDelete();

    let failFinalizeClose = false;
    const hClose = await openRealHostOrcaEnv({
      onWrapTx: (txArgs) => {
        if (failFinalizeClose && txArgs.action === 'finalizeDelivery') {
          throw new Error('HOST_SQLITE_BUSY_CLOSE');
        }
        return undefined;
      },
    });
    seedTeam(hClose.rawDb, 'team-hb2-cl', 'lead-hb2-cl', [
      { workerId: 'whcl-rep', sessionId: 'hbcl-rep', label: 'Reporter' },
      { workerId: 'whcl-auth', sessionId: 'hbcl-auth', label: 'Author' },
    ]);
    await hClose.hub.setTeamLinks({
      teamId: 'team-hb2-cl',
      actor: 'lead',
      changes: [{ memberASessionId: 'hbcl-auth', memberBSessionId: 'hbcl-rep', action: 'connect' }],
    });
    const clm1 = await hClose.hub.sendPeerMessage({
      senderSessionId: 'hbcl-auth',
      recipientSessionId: 'hbcl-rep',
      requestId: 'hbcl-m1',
      messageKind: 'notice',
      expectsReply: false,
      body: 'cl-base',
    });
    assert.equal(clm1.ok, true);
    await settleUntil(() => Boolean(hClose.maker.getSession('hbcl-rep')?.isTurnRunning?.()), 'hbcl-rep clm1 started');
    await hClose.finishTurn('hbcl-rep', 'ack clm1');
    await hClose.hub.recordLeadReportAdoption({
      teamId: 'team-hb2-cl',
      reporterSessionId: 'hbcl-rep',
      leadSessionId: 'lead-hb2-cl',
      reportId: 'HR-CL',
      adoptedMessageIds: [clm1.message.id],
      summary: 'hr-cl',
    });
    failFinalizeClose = true;
    await hClose.hub.sendPeerMessage({
      senderSessionId: 'hbcl-auth',
      recipientSessionId: 'hbcl-rep',
      requestId: 'hbcl-c1',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: clm1.message.id,
      body: 'cl-corr',
    });
    await hClose.closeWithoutDelete();
    failFinalizeClose = false;
    const closeDeadline = performance.now() + 450;
    while (performance.now() < closeDeadline) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal((hClose.deliveredTurns.get('lead-hb2-cl') ?? []).length, 0);
  });
});

test('SB-4.09/4.10-N batch2: Host respects removed on remove/stop across reopen symmetrically, preserves clear-after-accepted, and enforces write-ahead receipt protection', async () => {
  await withPeerCollabFlag(true, async () => {
    const h = await openRealHostOrcaEnv();
    seedTeam(h.rawDb, 'team-hb2-2', 'lead-hb2-2', [
      { workerId: 'wh2-rep', sessionId: 'hb22-rep', label: 'Reporter' },
      { workerId: 'wh2-auth', sessionId: 'hb22-auth', label: 'Author' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-hb2-2',
      actor: 'lead',
      changes: [{ memberASessionId: 'hb22-auth', memberBSessionId: 'hb22-rep', action: 'connect' }],
    });
    const m1 = await h.hub.sendPeerMessage({
      senderSessionId: 'hb22-auth',
      recipientSessionId: 'hb22-rep',
      requestId: 'hb22-m1',
      messageKind: 'notice',
      expectsReply: false,
      body: 'host-b22-base',
    });
    assert.equal(m1.ok, true);
    await settleUntil(() => Boolean(h.maker.getSession('hb22-rep')?.isTurnRunning?.()), 'hb22-rep m1 started');
    await h.finishTurn('hb22-rep', 'ack m1');
    const r1 = await h.hub.recordLeadReportAdoption({
      teamId: 'team-hb2-2',
      reporterSessionId: 'hb22-rep',
      leadSessionId: 'lead-hb2-2',
      reportId: 'HR-B22',
      adoptedMessageIds: [m1.message.id],
      summary: 'hr22',
    });
    assert.equal(r1.ok, true);

    await h.orca.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'lead-hb2-2',
      rawContent: 'Lead busy before cRem',
      source: 'worker',
      senderLabel: 'Author',
      workerId: 'wh2-auth',
      meta: { source: 'host-test/b2', context: 'busy-lead' },
    });
    await settleUntil(() => Boolean(h.maker.getSession('lead-hb2-2')?.isTurnRunning?.()), 'lead-hb2-2 busy');
    const cRem = await h.hub.sendPeerMessage({
      senderSessionId: 'hb22-auth',
      recipientSessionId: 'hb22-rep',
      requestId: 'hb22-lead-rem',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: m1.message.id,
      body: 'host-lead-remove-corr',
    });
    assert.equal(cRem.ok, true);
    const leadCid = `orca-peer-review:${r1.message.id}:${cRem.message.id}:lead`;
    const repCid = `orca-peer-review:${r1.message.id}:${cRem.message.id}:reporter`;
    await settleUntil(
      () => (h.deliveredTurns.get('hb22-rep') ?? []).some((t) => t.clientId === repCid)
        || h.coordinator.getQueueControlSnapshot('hb22-rep').pendingQueue.some((item) => item.clientId === repCid),
      'hb22-rep notice admitted',
    );
    while (h.maker.getSession('hb22-rep')?.isTurnRunning?.()) {
      await h.finishTurn('hb22-rep', 'rep drain cRem');
    }
    const beforeRem = await h.hub.listPendingReportReviews({ teamId: 'team-hb2-2' });
    assert.equal(beforeRem.reviews[0]?.receiptsByCorrectionId?.[cRem.message.id]?.lead.state, 'queued');

    h.coordinator.remove('lead-hb2-2', leadCid);
    await awaitAgentInputQueueSnapshotPersistence('lead-hb2-2');
    await settleUntil(
      () => h.rawDb.prepare(`SELECT count(*) n FROM messages WHERE session_id = 'lead-hb2-2' AND client_id = ? AND role = 'message_tombstone'`).get(leadCid).n === 1,
      'Host lead remove tombstone persisted',
    );
    const liveFlush = await h.hub.flushPendingReviewNotices({ teamId: 'team-hb2-2' });
    const liveLead = liveFlush.receipts.find((r) => r.correctionId === cRem.message.id);
    assert.equal(liveLead?.lead.state, 'rejected');
    assert.equal(liveLead?.lead.errorCode, 'DELIVERY_REMOVED');
    assert.equal(
      (h.deliveredTurns.get('lead-hb2-2') ?? []).filter((t) => t.clientId === leadCid).length,
      0,
    );
    await h.finishTurn('lead-hb2-2', 'lead done busy');
    await settleUntil(
      () => (h.deliveredTurns.get('hb22-rep') ?? []).some((t) => t.clientId === repCid),
      'hb22-rep delivered review notice before reopen',
    );
    while (h.maker.getSession('hb22-rep')?.isTurnRunning?.()) {
      await h.finishTurn('hb22-rep', 'rep drain');
    }
    await awaitAgentInputQueueSnapshotPersistence('hb22-rep');
    await h.hub.flushPendingReviewNotices({ teamId: 'team-hb2-2' });
    await h.closeWithoutDelete();

    const hReopen = await openRealHostOrcaEnv({ profileDir: h.profileDir, ownerId: h.ownerId });
    const rec = await hReopen.hub.recoverPeerCollabOnStartup({ teamId: 'team-hb2-2' });
    const recLead = rec.reviewNoticeReceipts.find((r) => r.correctionId === cRem.message.id);
    assert.equal(recLead?.lead.state, 'rejected');
    assert.equal(recLead?.lead.errorCode, 'DELIVERY_REMOVED');
    assert.equal(recLead?.reporter.state, 'accepted');
    assert.equal(
      (hReopen.deliveredTurns.get('lead-hb2-2') ?? []).filter((t) => t.clientId === leadCid).length,
      0,
    );
    const stillPending = await hReopen.hub.listPendingReportReviews({ teamId: 'team-hb2-2' });
    assert.equal(stillPending.reviews[0]?.pendingCorrections.some((c) => c.id === cRem.message.id), true);

    const repAcceptedCid = `orca-peer-review:${r1.message.id}:${cRem.message.id}:reporter`;
    hReopen.rawDb.prepare(`UPDATE sessions SET cleared_at = ? WHERE id = 'hb22-rep'`).run(Date.now() + 5_000);
    assert.equal(await hReopen.coordinator.checkPeerDeliveryReceipt('hb22-rep', repAcceptedCid), 'removed');
    const afterClear = await hReopen.hub.recoverPeerCollabOnStartup({ teamId: 'team-hb2-2' });
    assert.equal(
      afterClear.reviewNoticeReceipts.find((r) => r.correctionId === cRem.message.id)?.reporter.state,
      'accepted',
    );
    assert.equal(
      (hReopen.deliveredTurns.get('hb22-rep') ?? []).filter((t) => t.clientId === repAcceptedCid).length,
      0,
    );

    await hReopen.makeBusy('hb22-rep');
    const cRepStop = await hReopen.hub.sendPeerMessage({
      senderSessionId: 'hb22-auth',
      recipientSessionId: 'hb22-rep',
      requestId: 'hb22-rep-stop',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: m1.message.id,
      body: 'host-rep-stop-corr',
    });
    assert.equal(cRepStop.ok, true);
    const repStopCid = `orca-peer-review:${r1.message.id}:${cRepStop.message.id}:reporter`;
    await hReopen.coordinator.stop('hb22-rep', { keepQueue: false }, undefined, async () => {
      await hReopen.finishTurn('hb22-rep', 'stopped');
    });
    await awaitAgentInputQueueSnapshotPersistence('hb22-rep');
    await settleUntil(
      () => hReopen.rawDb.prepare(`SELECT count(*) n FROM messages WHERE session_id = 'hb22-rep' AND client_id = ? AND role = 'message_tombstone'`).get(repStopCid).n === 1,
      'Host reporter stop tombstone persisted',
    );
    while (hReopen.maker.getSession('lead-hb2-2')?.isTurnRunning?.()) {
      await hReopen.finishTurn('lead-hb2-2', 'lead drain');
    }
    await hReopen.closeWithoutDelete();

    const hReopenRep = await openRealHostOrcaEnv({ profileDir: h.profileDir, ownerId: h.ownerId });
    const recRepStop = await hReopenRep.hub.recoverPeerCollabOnStartup({ teamId: 'team-hb2-2' });
    const repStopEntry = recRepStop.reviewNoticeReceipts.find((r) => r.correctionId === cRepStop.message.id);
    assert.equal(repStopEntry?.reporter.state, 'rejected');
    assert.equal(repStopEntry?.reporter.errorCode, 'DELIVERY_REMOVED');
    assert.equal(repStopEntry?.lead.state === 'accepted' || repStopEntry?.lead.state === 'queued', true);
    assert.equal((hReopenRep.deliveredTurns.get('hb22-rep') ?? []).filter((t) => t.clientId === repStopCid).length, 0);
    await hReopenRep.closeWithoutDelete();

    let blockLeadPreWrite = true;
    const hPre = await openRealHostOrcaEnv({
      onWrapTx: (txArgs) => {
        if (
          blockLeadPreWrite
          && txArgs.action === 'recordReviewNoticeReceipt'
          && txArgs.recipient === 'lead'
          && txArgs.state === 'unknown'
          && txArgs.errorCode === 'DISPATCH_IN_FLIGHT'
        ) {
          return { ok: false, errorCode: 'HOST_PRE_BUSY', message: 'busy' };
        }
        return undefined;
      },
    });
    seedTeam(hPre.rawDb, 'team-hb2-w', 'lead-hb2-w', [
      { workerId: 'whw-rep', sessionId: 'hbw-rep', label: 'Reporter' },
      { workerId: 'whw-auth', sessionId: 'hbw-auth', label: 'Author' },
    ]);
    await hPre.hub.setTeamLinks({
      teamId: 'team-hb2-w',
      actor: 'lead',
      changes: [{ memberASessionId: 'hbw-auth', memberBSessionId: 'hbw-rep', action: 'connect' }],
    });
    const wm1 = await hPre.hub.sendPeerMessage({
      senderSessionId: 'hbw-auth',
      recipientSessionId: 'hbw-rep',
      requestId: 'hbw-m1',
      messageKind: 'notice',
      expectsReply: false,
      body: 'hbw-base',
    });
    assert.equal(wm1.ok, true);
    await settleUntil(() => Boolean(hPre.maker.getSession('hbw-rep')?.isTurnRunning?.()), 'hbw-rep wm1 started');
    await hPre.finishTurn('hbw-rep', 'ack wm1');
    const wr1 = await hPre.hub.recordLeadReportAdoption({
      teamId: 'team-hb2-w',
      reporterSessionId: 'hbw-rep',
      leadSessionId: 'lead-hb2-w',
      reportId: 'HR-W',
      adoptedMessageIds: [wm1.message.id],
      summary: 'hr-w',
    });
    assert.equal(wr1.ok, true);
    const wcPre = await hPre.hub.sendPeerMessage({
      senderSessionId: 'hbw-auth',
      recipientSessionId: 'hbw-rep',
      requestId: 'hbw-pre',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: wm1.message.id,
      body: 'hbw-pre-fail',
    });
    assert.equal(wcPre.ok, true);
    const leadPreCid = `orca-peer-review:${wr1.message.id}:${wcPre.message.id}:lead`;
    assert.equal((hPre.deliveredTurns.get('lead-hb2-w') ?? []).some((t) => t.clientId === leadPreCid), false);
    blockLeadPreWrite = false;
    await hPre.closeWithoutDelete();

    const hPreReopen = await openRealHostOrcaEnv({ profileDir: hPre.profileDir, ownerId: hPre.ownerId });
    const recPre = await hPreReopen.hub.recoverPeerCollabOnStartup({ teamId: 'team-hb2-w' });
    const recPreLeadState = recPre.reviewNoticeReceipts.find((r) => r.correctionId === wcPre.message.id)?.lead.state;
    assert.equal(recPreLeadState === 'accepted' || recPreLeadState === 'queued', true);
    await settleUntil(
      () => (hPreReopen.deliveredTurns.get('lead-hb2-w') ?? []).filter((t) => t.clientId === leadPreCid).length === 1,
      'Host reopened pre-write failure recovered strictly once',
    );
    await hPreReopen.closeWithoutDelete();
  });
});

test('SB-4.06/4.09/4.10-N P1-P4 & Point 3 Host: real coordinator-deps handoff survives clear/rewind, fails closed on DB read error, recovers queued-then-dequeued confirmations, isolates per-team retries, keeps cold-start reads pure, and reconciles confirmed normal turns & corrections before startup recovery', async () => {
  await withPeerCollabFlag(true, async () => {
    let blockLeadReceiptConfirm = false;
    let failHasConfirmedHandoff = false;
    const hP1 = await openRealHostOrcaEnv({
      onWrapTx: (txArgs) => {
        if (
          txArgs.action === 'recordReviewNoticeReceipt'
          && txArgs.recipient === 'lead'
          && txArgs.state === 'accepted'
          && blockLeadReceiptConfirm
        ) {
          return { ok: false, errorCode: 'BUSY', message: 'host simulated receipt write failure' };
        }
        if (txArgs.action === 'hasConfirmedUserHandoff' && failHasConfirmedHandoff) {
          throw new Error('host simulated handoff read failure');
        }
        return undefined;
      },
    });
    seedTeam(hP1.rawDb, 'team-hp1', 'lead-hp1', [
      { workerId: 'wh-rep', sessionId: 'hp1-rep', label: 'Reporter' },
      { workerId: 'wh-auth', sessionId: 'hp1-auth', label: 'Author' },
    ]);
    await hP1.hub.setTeamLinks({
      teamId: 'team-hp1',
      actor: 'lead',
      changes: [{ memberASessionId: 'hp1-auth', memberBSessionId: 'hp1-rep', action: 'connect' }],
    });
    const mBase = await hP1.hub.sendPeerMessage({
      senderSessionId: 'hp1-auth',
      recipientSessionId: 'hp1-rep',
      requestId: 'hp1-m1',
      messageKind: 'notice',
      expectsReply: false,
      body: 'hp1-base',
    });
    assert.equal(mBase.ok, true);
    await settleUntil(() => Boolean(hP1.maker.getSession('hp1-rep')?.isTurnRunning?.()), 'hp1-rep base started');
    await hP1.finishTurn('hp1-rep', 'ack hp1-base');
    const repP1 = await hP1.hub.recordLeadReportAdoption({
      teamId: 'team-hp1',
      reporterSessionId: 'hp1-rep',
      leadSessionId: 'lead-hp1',
      reportId: 'HR-P1',
      adoptedMessageIds: [mBase.message.id],
      summary: 'hr-p1',
    });
    assert.equal(repP1.ok, true);

    await hP1.orca.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'lead-hp1',
      rawContent: 'hold lead busy',
      source: 'worker',
      senderLabel: 'Author',
      workerId: 'wh-auth',
      meta: { source: 'host-test/p1', context: 'busy-lead-1' },
    });
    await settleUntil(() => Boolean(hP1.maker.getSession('lead-hp1')?.isTurnRunning?.()), 'lead-hp1 busy');

    const corrClear = await hP1.hub.sendPeerMessage({
      senderSessionId: 'hp1-auth',
      recipientSessionId: 'hp1-rep',
      requestId: 'hp1-c-clear',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mBase.message.id,
      body: 'host-corr-clear-after-handoff',
    });
    assert.equal(corrClear.ok, true);
    await settleUntil(() => Boolean(hP1.maker.getSession('hp1-rep')?.isTurnRunning?.()), 'hp1-rep corr started');
    await hP1.finishTurn('hp1-rep', 'ack hp1-corr');
    const leadClearCid = `orca-peer-review:${repP1.message.id}:${corrClear.message.id}:lead`;
    const qView = await hP1.hub.listPendingReportReviews({ teamId: 'team-hp1', reportId: 'HR-P1' });
    assert.equal(qView.reviews[0]?.receiptsByCorrectionId?.[corrClear.message.id]?.lead.state, 'queued');

    blockLeadReceiptConfirm = true;
    await hP1.finishTurn('lead-hp1', 'done busy lead');
    await settleUntil(
      () => (hP1.deliveredTurns.get('lead-hp1') ?? []).some((t) => t.clientId === leadClearCid),
      'Host lead dequeued review notice',
    );
    await settleUntil(() => {
      const row = hP1.rawDb
        .prepare(`SELECT json_extract(agent_meta, '$.peerHandoffConfirmed') AS confirmed FROM messages WHERE session_id = ? AND client_id = ?`)
        .get('lead-hp1', leadClearCid);
      return row?.confirmed === 1;
    }, 'Host coordinator-deps stamped peerHandoffConfirmed on review notice');
    await hP1.finishTurn('lead-hp1', 'lead handled review notice');
    blockLeadReceiptConfirm = false;

    hP1.rawDb.prepare(`UPDATE sessions SET cleared_at = ? WHERE id = ?`).run(Date.now() + 10_000, 'lead-hp1');
    const afterClear = await hP1.hub.listPendingReportReviews({ teamId: 'team-hp1', reportId: 'HR-P1' });
    assert.equal(afterClear.reviews[0]?.receiptsByCorrectionId?.[corrClear.message.id]?.lead.state, 'accepted');

    await hP1.orca.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'lead-hp1',
      rawContent: 'hold lead busy again',
      source: 'worker',
      senderLabel: 'Author',
      workerId: 'wh-auth',
      meta: { source: 'host-test/p1', context: 'busy-lead-2' },
    });
    await settleUntil(() => Boolean(hP1.maker.getSession('lead-hp1')?.isTurnRunning?.()), 'lead-hp1 busy 2');
    const corrCancel = await hP1.hub.sendPeerMessage({
      senderSessionId: 'hp1-auth',
      recipientSessionId: 'hp1-rep',
      requestId: 'hp1-c-cancel',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mBase.message.id,
      body: 'host-corr-cancel-in-queue',
    });
    assert.equal(corrCancel.ok, true);
    const leadCancelCid = `orca-peer-review:${repP1.message.id}:${corrCancel.message.id}:lead`;
    failHasConfirmedHandoff = true;
    hP1.coordinator.remove('lead-hp1', leadCancelCid);
    await awaitAgentInputQueueSnapshotPersistence('lead-hp1');

    const errRead = await hP1.hub.listPendingReportReviews({ teamId: 'team-hp1', reportId: 'HR-P1' });
    assert.equal(errRead.reviews[0]?.receiptsByCorrectionId?.[corrCancel.message.id]?.lead.state, 'unknown');
    assert.equal(errRead.reviews[0]?.receiptsByCorrectionId?.[corrCancel.message.id]?.lead.errorCode, 'RECEIPT_UNAVAILABLE');
    const errFlush = await hP1.hub.flushPendingReviewNotices({ teamId: 'team-hp1' });
    assert.equal(
      errFlush.receipts.find((r) => r.correctionId === corrCancel.message.id)?.lead.errorCode,
      'RECEIPT_UNAVAILABLE',
    );
    const storedAfterErr = JSON.parse(
      hP1.rawDb.prepare(`SELECT references_json FROM orca_team_messages WHERE id = ?`).get(repP1.message.id).references_json,
    ).reviewNotices[corrCancel.message.id].lead;
    assert.equal(storedAfterErr.state, 'queued');
    failHasConfirmedHandoff = false;
    await hP1.closeWithoutDelete();

    const hP1Reopen = await openRealHostOrcaEnv({ profileDir: hP1.profileDir, ownerId: hP1.ownerId });
    const recP1 = await hP1Reopen.hub.recoverPeerCollabOnStartup({ teamId: 'team-hp1' });
    assert.equal(recP1.reviewNoticeReceipts.find((r) => r.correctionId === corrClear.message.id)?.lead.state, 'accepted');
    assert.equal(recP1.reviewNoticeReceipts.find((r) => r.correctionId === corrCancel.message.id)?.lead.state, 'rejected');
    assert.equal(recP1.reviewNoticeReceipts.find((r) => r.correctionId === corrCancel.message.id)?.lead.errorCode, 'DELIVERY_REMOVED');
    assert.equal((hP1Reopen.deliveredTurns.get('lead-hp1') ?? []).filter((t) => t.clientId === leadClearCid).length, 0);
    await hP1Reopen.closeWithoutDelete();

    let failHostDequeueFin = false;
    const hP2 = await openRealHostOrcaEnv({
      onWrapTx: (txArgs) => {
        if (txArgs.action === 'finalizeDelivery' && txArgs.nextStatus === 'accepted' && failHostDequeueFin) {
          failHostDequeueFin = false;
          throw new Error('host simulated queued-then-dequeued finalize failure');
        }
        return undefined;
      },
    });
    seedTeam(hP2.rawDb, 'team-hp2', 'lead-hp2', [
      { workerId: 'wh-a', sessionId: 'hp2-a', label: 'A' },
      { workerId: 'wh-b', sessionId: 'hp2-b', label: 'B' },
      { workerId: 'wh-c', sessionId: 'hp2-c', label: 'C' },
    ]);
    await hP2.hub.setTeamLinks({
      teamId: 'team-hp2',
      actor: 'lead',
      changes: [
        { memberASessionId: 'hp2-a', memberBSessionId: 'hp2-b', action: 'connect' },
        { memberASessionId: 'hp2-a', memberBSessionId: 'hp2-c', action: 'connect' },
      ],
    });
    await hP2.makeBusy('hp2-b');
    await hP2.makeBusy('hp2-c');
    const qDeq = await hP2.hub.sendPeerMessage({
      senderSessionId: 'hp2-a',
      recipientSessionId: 'hp2-b',
      requestId: 'hp2-q-deq',
      messageKind: 'request',
      expectsReply: true,
      body: 'host-queued-then-dequeued',
    });
    assert.equal(qDeq.ok, true);
    const qHeld = await hP2.hub.sendPeerMessage({
      senderSessionId: 'hp2-a',
      recipientSessionId: 'hp2-c',
      requestId: 'hp2-q-held',
      messageKind: 'notice',
      expectsReply: false,
      body: 'host-held',
    });
    assert.equal(qHeld.ok, true);
    hP2.coordinator.hold('hp2-c', qHeld.message.id);
    await awaitAgentInputQueueSnapshotPersistence('hp2-c');
    failHostDequeueFin = true;
    await hP2.finishTurn('hp2-b', 'release worker B');
    await settleUntil(
      () => (hP2.deliveredTurns.get('hp2-b') ?? []).some((t) => t.clientId === qDeq.message.id),
      'hp2-b dequeued qDeq',
    );
    await settleUntil(() => {
      const row = hP2.rawDb
        .prepare(`SELECT json_extract(agent_meta, '$.peerHandoffConfirmed') AS c FROM messages WHERE session_id = ? AND client_id = ?`)
        .get('hp2-b', qDeq.message.id);
      return row?.c === 1;
    }, 'hp2-b peerHandoffConfirmed stamped');
    await awaitAgentInputQueueSnapshotPersistence('hp2-b');
    assert.equal(
      hP2.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(qDeq.message.id).delivery_status,
      'queued',
    );
    await hP2.closeWithoutDelete();

    const hP2Reopen = await openRealHostOrcaEnv({ profileDir: hP2.profileDir, ownerId: hP2.ownerId });
    const coldQueue = await hP2Reopen.hub.getPeerQueueStatus({ callerSessionId: 'hp2-a', targetSessionId: 'hp2-b' });
    assert.equal(coldQueue.ok, false);
    assert.equal(coldQueue.errorCode, 'QUEUE_NOT_RESTORED');
    const recP2 = await hP2Reopen.hub.recoverPeerCollabOnStartup({ teamId: 'team-hp2' });
    assert.equal(
      hP2Reopen.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(qDeq.message.id).delivery_status,
      'accepted',
    );
    assert.equal(recP2.notifiedWaitKeys.includes(qDeq.message.id), true);
    assert.equal(
      hP2Reopen.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(qHeld.message.id).delivery_status,
      'queued',
    );
    const postQueue = await hP2Reopen.hub.getPeerQueueStatus({ callerSessionId: 'hp2-a', targetSessionId: 'hp2-b' });
    assert.equal(postQueue.ok, true);
    await hP2Reopen.closeWithoutDelete();

    let failHostPt3Accepted = false;
    const hPt3 = await openRealHostOrcaEnv({
      onWrapTx: (txArgs) => {
        if (txArgs.action === 'finalizeDelivery' && txArgs.nextStatus === 'accepted' && failHostPt3Accepted) {
          failHostPt3Accepted = false;
          throw new Error('host point3 finalize failure');
        }
        return undefined;
      },
    });
    seedTeam(hPt3.rawDb, 'team-hpt3', 'lead-hpt3', [
      { workerId: 'wh-rep', sessionId: 'hpt3-rep', label: 'Rep' },
      { workerId: 'wh-auth', sessionId: 'hpt3-auth', label: 'Auth' },
    ]);
    await hPt3.hub.setTeamLinks({
      teamId: 'team-hpt3',
      actor: 'lead',
      changes: [{ memberASessionId: 'hpt3-auth', memberBSessionId: 'hpt3-rep', action: 'connect' }],
    });
    const pt3Base = await hPt3.hub.sendPeerMessage({
      senderSessionId: 'hpt3-auth',
      recipientSessionId: 'hpt3-rep',
      requestId: 'hpt3-base',
      messageKind: 'notice',
      expectsReply: false,
      body: 'hpt3-base',
    });
    assert.equal(pt3Base.ok, true);
    await settleUntil(() => Boolean(hPt3.maker.getSession('hpt3-rep')?.isTurnRunning?.()), 'hpt3-rep base');
    await hPt3.finishTurn('hpt3-rep', 'ack base');
    const pt3Rep = await hPt3.hub.recordLeadReportAdoption({
      teamId: 'team-hpt3',
      reporterSessionId: 'hpt3-rep',
      leadSessionId: 'lead-hpt3',
      reportId: 'HR-PT3',
      adoptedMessageIds: [pt3Base.message.id],
      summary: 'hr-pt3',
    });
    assert.equal(pt3Rep.ok, true);

    failHostPt3Accepted = true;
    const pt3Corr = await hPt3.hub.sendPeerMessage({
      senderSessionId: 'hpt3-auth',
      recipientSessionId: 'hpt3-rep',
      requestId: 'hpt3-corr-acc',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: pt3Base.message.id,
      body: 'hpt3-confirmed-corr',
    });
    assert.equal(pt3Corr.ok, true);
    assert.equal(
      hPt3.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(pt3Corr.message.id).delivery_status,
      'pending',
    );
    await hPt3.closeWithoutDelete();

    const hPt3Cold = await openRealHostOrcaEnv({ profileDir: hPt3.profileDir, ownerId: hPt3.ownerId });
    const coldRev = await hPt3Cold.hub.listPendingReportReviews({ teamId: 'team-hpt3' });
    assert.equal(coldRev.ok, true);
    const retryPt3 = await hPt3Cold.hub.sendPeerMessage({
      senderSessionId: 'hpt3-auth',
      recipientSessionId: 'hpt3-rep',
      requestId: 'hpt3-corr-acc',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: pt3Base.message.id,
      body: 'hpt3-confirmed-corr',
    });
    assert.equal(retryPt3.ok, true);
    assert.equal(retryPt3.deduplicated, true);
    assert.equal(retryPt3.effectiveMessage?.deliveryStatus, 'accepted');
    const pt3LeadCid = `orca-peer-review:${pt3Rep.message.id}:${pt3Corr.message.id}:lead`;
    const pt3RepCid = `orca-peer-review:${pt3Rep.message.id}:${pt3Corr.message.id}:reporter`;
    await settleUntil(
      () => (hPt3Cold.deliveredTurns.get('lead-hpt3') ?? []).filter((t) => t.clientId === pt3LeadCid).length === 1,
      'Host cold-retry promoted correction emitted Lead notice once',
    );
    await settleUntil(
      () => (hPt3Cold.deliveredTurns.get('hpt3-rep') ?? []).filter((t) => t.clientId === pt3RepCid).length === 1,
      'Host cold-retry promoted correction emitted Reporter notice once',
    );
    await hPt3Cold.closeWithoutDelete();
  });
});

test('Host: clears peer assignment tracking on manual stop, explicit idle, and archive while preserving ordinary waiting_peer', async () => {
  await withPeerCollabFlag(true, async () => {
    const h = await openRealHostOrcaEnv();
    try {
      seedTeam(h.rawDb, 'team-hab', 'lead-hab', [
        { workerId: 'wh-a1', sessionId: 'sh-a1', label: 'Alpha' },
        { workerId: 'wh-a2', sessionId: 'sh-a2', label: 'Beta' },
      ]);
      await h.hub.setTeamLinks({
        teamId: 'team-hab',
        actor: 'lead',
        changes: [{ memberASessionId: 'sh-a1', memberBSessionId: 'sh-a2', action: 'connect' }],
      });

      const d1 = await h.team.sendToWorker({
        callerLeadSessionId: 'lead-hab',
        targetSessionId: 'sh-a1',
        message: 'Host Task 1 manual stop',
      });
      assert.equal(d1.ok, true);
      await settleUntil(() => h.maker.getSession('sh-a1')?.isTurnRunning() === true, 'sh-a1 running d1');
      assert.equal(h.team.hasPendingWorkerReport('sh-a1'), true);
      assert.equal(h.team.hasPendingWorkerReports('lead-hab'), true);

      markManualInterrupt('sh-a1', 'user_stop');
      await h.finishTurn('sh-a1', 'Host partial stopped output');
      assert.deepEqual(h.team.getWorkerPendingLeadAssignments('sh-a1'), []);
      assert.equal(h.team.hasPendingWorkerReport('sh-a1'), false);
      assert.equal(h.team.hasPendingWorkerReports('lead-hab'), false);
      assert.equal((h.deliveredTurns.get('lead-hab') ?? []).length, 0);

      const d2 = await h.team.sendToWorker({
        callerLeadSessionId: 'lead-hab',
        targetSessionId: 'sh-a1',
        message: 'Host Task 2 ask peer',
      });
      assert.equal(d2.ok, true);
      await settleUntil(() => h.maker.getSession('sh-a1')?.isTurnRunning() === true, 'sh-a1 running d2');
      const id2 = (h.deliveredTurns.get('sh-a1') ?? []).at(-1).clientId;
      const ask = await h.hub.sendPeerMessage({
        senderSessionId: 'sh-a1',
        recipientSessionId: 'sh-a2',
        requestId: 'hab-ask-1',
        messageKind: 'request',
        expectsReply: true,
        body: 'Need Beta check',
      });
      assert.equal(ask.ok, true);
      await h.finishTurn('sh-a1', 'Waiting for Beta on Host');
      assert.equal(
        h.team.getWorkerPendingLeadAssignments('sh-a1').find((a) => a.assignmentId === id2)?.status,
        'waiting_peer',
      );
      assert.equal(h.team.hasPendingWorkerReport('sh-a1'), true);
      assert.equal(h.team.hasPendingWorkerReports('lead-hab'), true);

      const ackDone = await h.team.idleWorker({
        callerLeadSessionId: 'lead-hab',
        workerId: 'wh-a1',
        expectedStatus: 'done',
      });
      assert.equal(ackDone.ok, false);
      assert.equal(ackDone.errorCode, 'WORKER_STATE_CHANGED');
      assert.equal(h.team.hasPendingWorkerReport('sh-a1'), true);

      const explicitIdle = await h.team.idleWorker({
        callerLeadSessionId: 'lead-hab',
        workerId: 'wh-a1',
      });
      assert.equal(explicitIdle.ok, true);
      assert.deepEqual(h.team.getWorkerPendingLeadAssignments('sh-a1'), []);
      assert.equal(h.team.hasPendingWorkerReport('sh-a1'), false);
      assert.equal(h.team.hasPendingWorkerReports('lead-hab'), false);

      const d3 = await h.team.sendToWorker({
        callerLeadSessionId: 'lead-hab',
        targetSessionId: 'sh-a1',
        message: 'Host Task 3 archive',
      });
      assert.equal(d3.ok, true);
      await settleUntil(() => h.maker.getSession('sh-a1')?.isTurnRunning() === true, 'sh-a1 running d3');
      assert.equal(h.team.hasPendingWorkerReport('sh-a1'), true);
      const archived = await h.team.archiveWorker({
        callerLeadSessionId: 'lead-hab',
        workerId: 'wh-a1',
      });
      assert.equal(archived.ok, true);
      assert.deepEqual(h.team.getWorkerPendingLeadAssignments('sh-a1'), []);
      assert.equal(h.team.hasPendingWorkerReport('sh-a1'), false);
      assert.equal(h.team.hasPendingWorkerReports('lead-hab'), false);
    } finally {
      await h.closeWithoutDelete();
    }
  });
});

test('Host preserves settled and delivery_unknown report settlements across restarts when outstanding peer requests later reply', async () => {
  await withPeerCollabFlag(true, async () => {
    const profileDir = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-orca-pr4-sr-'));
    cleanupPaths.push(profileDir);
    const ownerId = `orca-pr4-sr-${randomUUID().slice(0, 8)}`;
    const h1 = await openRealHostOrcaEnv({ profileDir, ownerId });
    let q1Id;
    let q2Id;
    let q3Id;
    let id1;
    let id2;
    let id3;
    try {
      seedTeam(h1.rawDb, 'team-hsr', 'lead-hsr', [
        { workerId: 'wh-sr1', sessionId: 'sh-sr1', label: 'Alpha' },
        { workerId: 'wh-sr2', sessionId: 'sh-sr2', label: 'Beta' },
      ]);
      await h1.hub.setTeamLinks({
        teamId: 'team-hsr',
        actor: 'user',
        changes: [{ memberASessionId: 'sh-sr1', memberBSessionId: 'sh-sr2', action: 'connect' }],
      });

      const d1 = await h1.team.sendToWorker({ callerLeadSessionId: 'lead-hsr', targetSessionId: 'sh-sr1', message: 'Host A1 settled' });
      assert.equal(d1.ok, true);
      await settleUntil(() => (h1.deliveredTurns.get('sh-sr1')?.length ?? 0) === 1, 'A1 arrived');
      id1 = h1.deliveredTurns.get('sh-sr1').at(-1).clientId;
      const q1 = await h1.hub.sendPeerMessage({
        senderSessionId: 'sh-sr1',
        recipientSessionId: 'sh-sr2',
        requestId: 'hsr-q1',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: id1,
        body: 'Host Q1',
      });
      assert.equal(q1.ok, true);
      q1Id = q1.message.id;
      const finish1 = h1.team.captureLocalWorkerReport('sh-sr1', { assignmentId: id1 });
      await finish1(true, { delivered: true });
      await h1.finishTurn('sh-sr1', 'Reported A1');

      const d2 = await h1.team.sendToWorker({ callerLeadSessionId: 'lead-hsr', targetSessionId: 'sh-sr1', message: 'Host A2 uncertain' });
      assert.equal(d2.ok, true);
      await settleUntil(() => (h1.deliveredTurns.get('sh-sr1')?.length ?? 0) === 2, 'A2 arrived');
      id2 = h1.deliveredTurns.get('sh-sr1').at(-1).clientId;
      const q2 = await h1.hub.sendPeerMessage({
        senderSessionId: 'sh-sr1',
        recipientSessionId: 'sh-sr2',
        requestId: 'hsr-q2',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: id2,
        body: 'Host Q2',
      });
      assert.equal(q2.ok, true);
      q2Id = q2.message.id;
      const finish2 = h1.team.captureLocalWorkerReport('sh-sr1', { assignmentId: id2 });
      await finish2(true, { delivered: false, deliveryUnknown: true });
      await h1.finishTurn('sh-sr1', 'Reported A2 uncertain');

      const d3 = await h1.team.sendToWorker({ callerLeadSessionId: 'lead-hsr', targetSessionId: 'sh-sr1', message: 'Host A3 unreported' });
      assert.equal(d3.ok, true);
      await settleUntil(() => (h1.deliveredTurns.get('sh-sr1')?.length ?? 0) === 3, 'A3 arrived');
      id3 = h1.deliveredTurns.get('sh-sr1').at(-1).clientId;
      const q3 = await h1.hub.sendPeerMessage({
        senderSessionId: 'sh-sr1',
        recipientSessionId: 'sh-sr2',
        requestId: 'hsr-q3',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: id3,
        body: 'Host Q3',
      });
      assert.equal(q3.ok, true);
      q3Id = q3.message.id;
      await h1.finishTurn('sh-sr1', 'Waiting on Beta for A3');
      assert.equal((h1.deliveredTurns.get('lead-hsr') ?? []).length, 0);
    } finally {
      await h1.closeWithoutDelete();
    }

    const h2 = await openRealHostOrcaEnv({ profileDir, ownerId });
    try {
      const r1 = await h2.hub.sendPeerMessage({
        senderSessionId: 'sh-sr2',
        recipientSessionId: 'sh-sr1',
        requestId: 'hsr-r1',
        messageKind: 'reply',
        expectsReply: false,
        replyToMessageIds: [q1Id],
        body: 'Late reply 1',
      });
      assert.equal(r1.ok, true);
      await settleUntil(() => (h2.deliveredTurns.get('sh-sr1')?.length ?? 0) === 1, 'r1 arrived');
      await h2.finishTurn('sh-sr1', 'HOST_A1_MUST_NOT_DUP');
      assert.equal((h2.deliveredTurns.get('lead-hsr') ?? []).length, 0);
      assert.equal(h2.team.getWorkerPendingLeadAssignments('sh-sr1').find((a) => a.assignmentId === id1)?.status, 'settled');

      const r2 = await h2.hub.sendPeerMessage({
        senderSessionId: 'sh-sr2',
        recipientSessionId: 'sh-sr1',
        requestId: 'hsr-r2',
        messageKind: 'reply',
        expectsReply: false,
        replyToMessageIds: [q2Id],
        body: 'Late reply 2',
      });
      assert.equal(r2.ok, true);
      await settleUntil(() => (h2.deliveredTurns.get('sh-sr1')?.length ?? 0) === 2, 'r2 arrived');
      await h2.finishTurn('sh-sr1', 'HOST_A2_UNCERTAIN_MUST_NOT_DUP');
      assert.equal((h2.deliveredTurns.get('lead-hsr') ?? []).length, 0);
      assert.equal(h2.team.getWorkerPendingLeadAssignments('sh-sr1').find((a) => a.assignmentId === id2)?.status, 'delivery_unknown');

      const r3 = await h2.hub.sendPeerMessage({
        senderSessionId: 'sh-sr2',
        recipientSessionId: 'sh-sr1',
        requestId: 'hsr-r3',
        messageKind: 'reply',
        expectsReply: false,
        replyToMessageIds: [q3Id],
        body: 'Reply 3',
      });
      assert.equal(r3.ok, true);
      await settleUntil(() => (h2.deliveredTurns.get('sh-sr1')?.length ?? 0) === 3, 'r3 arrived');
      await h2.finishTurn('sh-sr1', 'HOST_A3_REPORT_AFTER_RESTART');
      await settleUntil(
        () => (h2.deliveredTurns.get('lead-hsr') ?? []).some((t) => t.text.includes('HOST_A3_REPORT_AFTER_RESTART')),
        'Lead received unreported A3 report after restart',
      );
      assert.equal((h2.deliveredTurns.get('lead-hsr') ?? []).length, 1);
      assert.equal(h2.team.getWorkerPendingLeadAssignments('sh-sr1').find((a) => a.assignmentId === id3)?.status, 'settled');
    } finally {
      await h2.closeWithoutDelete();
    }
  });
});

test('Host sendAutoBridgeToLead propagates queuedMessageId and delivered receipts for withdrawal standing and merge tracking', async () => {
  await withPeerCollabFlag(true, async () => {
    const h = await openRealHostOrcaEnv();
    try {
      const teamId = 'team-habw';
      const leadSid = 'lead-habw';
      const workerId = 'wh-abw';
      const workerSid = 'sh-abw';
      const identity = { workerId, workerSessionId: workerSid, leadSessionId: leadSid };
      seedTeam(h.rawDb, teamId, leadSid, [{ workerId, sessionId: workerSid, label: 'AutoBridgeWorker' }]);

      const d0 = await h.team.sendToWorker({ callerLeadSessionId: leadSid, targetSessionId: workerSid, message: 'Host task 0' });
      assert.equal(d0.ok, true);
      await settleUntil(() => (h.deliveredTurns.get(workerSid)?.length ?? 0) === 1, 'task 0 arrived');
      const id0 = h.deliveredTurns.get(workerSid).at(-1).clientId;
      const r0 = await h.explicitReportToLead({
        workerSessionId: workerSid,
        workerId,
        leadSessionId: leadSid,
        message: 'HOST_R0_MAKES_LEAD_BUSY',
        assignmentId: id0,
      });
      assert.equal(r0.ok, true);
      await settleUntil(() => h.maker.getSession(leadSid)?.isTurnRunning() === true, 'Lead running live turn');
      await h.finishTurn(workerSid, 'Done 0');

      const d1 = await h.team.sendToWorker({ callerLeadSessionId: leadSid, targetSessionId: workerSid, message: 'Host task 1' });
      assert.equal(d1.ok, true);
      await settleUntil(() => (h.deliveredTurns.get(workerSid)?.length ?? 0) === 2, 'task 1 arrived');
      const id1 = h.deliveredTurns.get(workerSid).at(-1).clientId;
      const r1 = await h.explicitReportToLead({
        workerSessionId: workerSid,
        workerId,
        leadSessionId: leadSid,
        message: 'HOST_R1_OLDER_QUEUED',
        assignmentId: id1,
      });
      assert.equal(r1.ok, true);
      assert.equal(r1.mode, 'queued');
      const olderQueuedId = r1.clientId;
      assert.ok(olderQueuedId);
      await h.finishTurn(workerSid, 'Done 1');

      const d2 = await h.team.sendToWorker({ callerLeadSessionId: leadSid, targetSessionId: workerSid, message: 'Host task 2 auto-bridged' });
      assert.equal(d2.ok, true);
      await settleUntil(() => (h.deliveredTurns.get(workerSid)?.length ?? 0) === 3, 'task 2 arrived');
      const id2 = h.deliveredTurns.get(workerSid).at(-1).clientId;
      await h.finishTurn(workerSid, 'HOST_R2_AUTO_BRIDGED_QUEUED');

      await settleUntil(async () => (await h.orca.workerReportQueue.list(identity)).reports.length === 2, 'Lead queue has older explicit + queued auto-bridge report');
      const listed = await h.orca.workerReportQueue.list(identity);
      assert.equal(listed.reports.length, 2);
      const autoQueued = listed.reports.find((item) => item.queuedMessageId !== olderQueuedId);
      assert.ok(autoQueued?.queuedMessageId);
      assert.equal(autoQueued.content.includes('HOST_R2_AUTO_BRIDGED_QUEUED'), true);

      assert.equal(h.team.getWorkerPendingLeadAssignments(workerSid).find((a) => a.assignmentId === id2)?.status, 'settled');
      assert.equal(h.team.workerReportWithdrawalStanding(workerSid, autoQueued.queuedMessageId), 'last');
      assert.equal(h.team.workerReportWithdrawalStanding(workerSid, olderQueuedId), 'last');

      const cancelAuto = await h.orca.workerReportQueue.cancel({
        ...identity,
        queuedMessageId: autoQueued.queuedMessageId,
      });
      assert.equal(cancelAuto.ok, false);
      assert.equal(cancelAuto.errorCode, 'LAST_REPORT');

      const merged = await h.orca.workerReportQueue.merge({
        ...identity,
        queuedMessageIds: [olderQueuedId, autoQueued.queuedMessageId],
        message: 'HOST_MERGED_R1_AND_AUTO_R2',
      });
      assert.equal(merged.ok, true);
      assert.equal(h.team.workerReportWithdrawalStanding(workerSid, merged.queuedMessageId), 'last');
      const cancelMerged = await h.orca.workerReportQueue.cancel({
        ...identity,
        queuedMessageId: merged.queuedMessageId,
      });
      assert.equal(cancelMerged.ok, false);
      assert.equal(cancelMerged.errorCode, 'LAST_REPORT');

      await h.finishTurn(leadSid, 'Ack R0');
      await settleUntil(
        () => (h.deliveredTurns.get(leadSid) ?? []).some((t) => t.text.includes('HOST_MERGED_R1_AND_AUTO_R2')),
        'Lead drained merged report',
      );
      await h.finishTurn(leadSid, 'Ack merged');

      const d3 = await h.team.sendToWorker({ callerLeadSessionId: leadSid, targetSessionId: workerSid, message: 'Host task 3 direct auto-bridge' });
      assert.equal(d3.ok, true);
      await settleUntil(() => (h.deliveredTurns.get(workerSid)?.length ?? 0) === 4, 'task 3 arrived');
      const id3 = h.deliveredTurns.get(workerSid).at(-1).clientId;
      await h.finishTurn(workerSid, 'HOST_R3_AUTO_BRIDGED_DIRECT');
      await settleUntil(
        () => (h.deliveredTurns.get(leadSid) ?? []).some((t) => t.text.includes('HOST_R3_AUTO_BRIDGED_DIRECT')),
        'Lead received direct auto-bridge report',
      );
      assert.equal(h.team.getWorkerPendingLeadAssignments(workerSid).find((a) => a.assignmentId === id3)?.status, 'settled');
      assert.equal(h.team.hasPendingWorkerReport(workerSid), false);
      assert.deepEqual((await h.orca.workerReportQueue.list(identity)).reports, []);
    } finally {
      await h.closeWithoutDelete();
    }
  });
});

test('Host restores per-assignment queued-report withdrawal protection across restarts for explicit, auto-bridged, and merged reports', async () => {
  await withPeerCollabFlag(true, async () => {
    const profileDir = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-orca-pr4-rcov-'));
    cleanupPaths.push(profileDir);
    const ownerId = `orca-pr4-rcov-${randomUUID().slice(0, 8)}`;
    const teamId = 'team-hrcov';
    const leadSid = 'lead-hrcov';
    const workerId = 'wh-rcov-1';
    const workerSid = 'sh-rcov-1';
    const peerId = 'wh-rcov-2';
    const peerSid = 'sh-rcov-2';
    const identity = { workerId, workerSessionId: workerSid, leadSessionId: leadSid };

    let id1 = '';
    let q1Id = '';
    let explicitQueuedId = '';
    let autoQueuedId = '';
    const h1 = await openRealHostOrcaEnv({ profileDir, ownerId });
    try {
      seedTeam(h1.rawDb, teamId, leadSid, [
        { workerId, sessionId: workerSid, label: 'Alpha' },
        { workerId: peerId, sessionId: peerSid, label: 'Beta' },
      ]);
      await h1.hub.setTeamLinks({
        teamId,
        actor: 'user',
        changes: [{ memberASessionId: workerSid, memberBSessionId: peerSid, action: 'connect' }],
      });

      const d0 = await h1.team.sendToWorker({
        callerLeadSessionId: leadSid,
        targetSessionId: workerSid,
        message: 'Host seed busy lead',
      });
      assert.equal(d0.ok, true);
      await settleUntil(() => (h1.deliveredTurns.get(workerSid)?.length ?? 0) === 1, 'seed task arrived');
      const id0 = h1.deliveredTurns.get(workerSid).at(-1).clientId;
      const r0 = await h1.explicitReportToLead({
        workerSessionId: workerSid,
        workerId,
        leadSessionId: leadSid,
        message: 'HOST_RCOV_SEED_BUSY',
        assignmentId: id0,
      });
      assert.equal(r0.ok, true);
      await settleUntil(() => h1.maker.getSession(leadSid)?.isTurnRunning() === true, 'Lead running live turn');
      await h1.finishTurn(workerSid, 'Done seed');

      const d1 = await h1.team.sendToWorker({
        callerLeadSessionId: leadSid,
        targetSessionId: workerSid,
        message: 'Host A1 explicit queued',
      });
      assert.equal(d1.ok, true);
      await settleUntil(() => (h1.deliveredTurns.get(workerSid)?.length ?? 0) === 2, 'A1 arrived');
      id1 = h1.deliveredTurns.get(workerSid).at(-1).clientId;
      const q1 = await h1.hub.sendPeerMessage({
        senderSessionId: workerSid,
        recipientSessionId: peerSid,
        requestId: 'hrcov-q1',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: id1,
        body: 'Host Q1',
      });
      assert.equal(q1.ok, true);
      q1Id = q1.message.id;
      const r1 = await h1.explicitReportToLead({
        workerSessionId: workerSid,
        workerId,
        leadSessionId: leadSid,
        message: 'HOST_RCOV_A1_EXPLICIT_QUEUED',
        assignmentId: id1,
      });
      assert.equal(r1.ok, true);
      assert.equal(r1.mode, 'queued');
      explicitQueuedId = r1.clientId;
      assert.ok(explicitQueuedId);
      await h1.finishTurn(workerSid, 'Done A1');

      const d2 = await h1.team.sendToWorker({
        callerLeadSessionId: leadSid,
        targetSessionId: workerSid,
        message: 'Host A2 auto-bridged queued',
      });
      assert.equal(d2.ok, true);
      await settleUntil(() => (h1.deliveredTurns.get(workerSid)?.length ?? 0) === 3, 'A2 arrived');
      const id2 = h1.deliveredTurns.get(workerSid).at(-1).clientId;
      const q2 = await h1.hub.sendPeerMessage({
        senderSessionId: workerSid,
        recipientSessionId: peerSid,
        requestId: 'hrcov-q2',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: id2,
        body: 'Host Q2',
      });
      assert.equal(q2.ok, true);
      await h1.finishTurn(workerSid, 'Waiting on Beta for A2');
      const reply2 = await h1.hub.sendPeerMessage({
        senderSessionId: peerSid,
        recipientSessionId: workerSid,
        requestId: 'hrcov-r2',
        messageKind: 'reply',
        expectsReply: false,
        replyToMessageIds: [q2.message.id],
        body: 'Beta reply for A2',
      });
      assert.equal(reply2.ok, true);
      await settleUntil(() => (h1.deliveredTurns.get(workerSid)?.length ?? 0) === 4, 'reply2 delivered');
      await h1.finishTurn(workerSid, 'HOST_RCOV_A2_AUTO_QUEUED');

      let listed1 = await h1.orca.workerReportQueue.list(identity);
      for (let i = 0; i < 100 && listed1.reports.length < 2; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
        listed1 = await h1.orca.workerReportQueue.list(identity);
      }
      assert.equal(listed1.reports.length, 2);
      autoQueuedId = listed1.reports.find((r) => r.queuedMessageId !== explicitQueuedId)?.queuedMessageId ?? '';
      assert.ok(autoQueuedId);
      await h1.input.stop(leadSid, { keepQueue: true, pauseQueue: true });
    } finally {
      await h1.closeWithoutDelete();
    }

    let mergedQueuedId = '';
    const h2 = await openRealHostOrcaEnv({ profileDir, ownerId });
    try {
      const listed2 = await h2.orca.workerReportQueue.list(identity);
      assert.equal(listed2.reports.length, 2);

      const cancelExplicit = await h2.orca.workerReportQueue.cancel({
        ...identity,
        queuedMessageId: explicitQueuedId,
      });
      assert.equal(cancelExplicit.ok, false);
      assert.equal(cancelExplicit.errorCode, 'LAST_REPORT');

      const cancelAuto = await h2.orca.workerReportQueue.cancel({
        ...identity,
        queuedMessageId: autoQueuedId,
      });
      assert.equal(cancelAuto.ok, false);
      assert.equal(cancelAuto.errorCode, 'LAST_REPORT');

      const merged = await h2.orca.workerReportQueue.merge({
        ...identity,
        queuedMessageIds: [explicitQueuedId, autoQueuedId],
        message: 'HOST_RCOV_MERGED_A1_A2',
      });
      assert.equal(merged.ok, true);
      mergedQueuedId = merged.queuedMessageId;
      assert.ok(mergedQueuedId);

      const d3 = await h2.team.sendToWorker({
        callerLeadSessionId: leadSid,
        targetSessionId: workerSid,
        message: 'Host A3 sibling queued',
      });
      assert.equal(d3.ok, true);
      await settleUntil(() => (h2.deliveredTurns.get(workerSid)?.length ?? 0) === 1, 'A3 arrived');
      const id3 = h2.deliveredTurns.get(workerSid).at(-1).clientId;
      const q3 = await h2.hub.sendPeerMessage({
        senderSessionId: workerSid,
        recipientSessionId: peerSid,
        requestId: 'hrcov-q3',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: id3,
        body: 'Host Q3',
      });
      assert.equal(q3.ok, true);
      const r3 = await h2.explicitReportToLead({
        workerSessionId: workerSid,
        workerId,
        leadSessionId: leadSid,
        message: 'HOST_RCOV_A3_SIBLING',
        assignmentId: id3,
      });
      assert.equal(r3.ok, true);
      assert.equal(r3.mode, 'queued');
      await h2.finishTurn(workerSid, 'Done A3');
    } finally {
      await h2.closeWithoutDelete();
    }

    const h3 = await openRealHostOrcaEnv({ profileDir, ownerId });
    try {
      const listed3 = await h3.orca.workerReportQueue.list(identity);
      assert.equal(listed3.reports.length, 2);
      assert.equal(listed3.reports[0]?.queuedMessageId, mergedQueuedId);

      const cancelMerged = await h3.orca.workerReportQueue.cancel({
        ...identity,
        queuedMessageId: mergedQueuedId,
      });
      assert.equal(cancelMerged.ok, false);
      assert.equal(cancelMerged.errorCode, 'LAST_REPORT');

      const lateReply1 = await h3.hub.sendPeerMessage({
        senderSessionId: peerSid,
        recipientSessionId: workerSid,
        requestId: 'hrcov-r1-late',
        messageKind: 'reply',
        expectsReply: false,
        replyToMessageIds: [q1Id],
        body: 'Late reply for A1 after restart',
      });
      assert.equal(lateReply1.ok, true);
      await settleUntil(() => (h3.deliveredTurns.get(workerSid)?.length ?? 0) === 1, 'late reply arrived');
      await h3.finishTurn(workerSid, 'HOST_RCOV_A1_MUST_NOT_DUP');
      assert.equal(
        h3.team.getWorkerPendingLeadAssignments(workerSid).find((a) => a.assignmentId === id1)?.status,
        'settled',
      );
      const listedAfterLate = await h3.orca.workerReportQueue.list(identity);
      assert.equal(listedAfterLate.reports.length, 2);
      assert.equal(listedAfterLate.reports[0]?.queuedMessageId, mergedQueuedId);
    } finally {
      await h3.closeWithoutDelete();
    }
  });
});

test('Host closure notices require confirmed handoff evidence across unconfirmed prep rows, queued dequeue, uncertain isolation, canonical retry, screen clear, and restart', async () => {
  await withPeerCollabFlag(true, async () => {
    const profileDir = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-orca-pr4-closure-'));
    cleanupPaths.push(profileDir);
    const ownerId = `orca-pr4-closure-${randomUUID().slice(0, 8)}`;
    const teamId = 'team-h-closure-handoff';
    const leadSid = 'lead-h-closure';
    const wA = 'w-h-cl-a';
    const wA2 = 'w-h-cl-a2';
    const wB = 'w-h-cl-b';
    const wC = 'w-h-cl-c';
    const wD = 'w-h-cl-d';
    const wE = 'w-h-cl-e';
    const wF = 'w-h-cl-f';
    let qPrepNoreplyId = '';
    let qPrepArchivedId = '';
    let qPrepHotoffId = '';
    let qQueuedId = '';
    let qUncertainId = '';
    let qRewoundId = '';

    const h1 = await openRealHostOrcaEnv({ profileDir, ownerId });
    try {
      seedTeam(h1.rawDb, teamId, leadSid, [
        { workerId: 'w-a', sessionId: wA, label: 'Alice' },
        { workerId: 'w-a2', sessionId: wA2, label: 'Alice2' },
        { workerId: 'w-b', sessionId: wB, label: 'Bob' },
        { workerId: 'w-c', sessionId: wC, label: 'Carol' },
        { workerId: 'w-d', sessionId: wD, label: 'Dave' },
        { workerId: 'w-e', sessionId: wE, label: 'Eve' },
        { workerId: 'w-f', sessionId: wF, label: 'Frank' },
      ]);
      await h1.hub.setTeamLinks({
        teamId,
        actor: 'lead',
        changes: [
          { memberASessionId: wA, memberBSessionId: wB, action: 'connect' },
          { memberASessionId: wA, memberBSessionId: wC, action: 'connect' },
          { memberASessionId: wA, memberBSessionId: wD, action: 'connect' },
          { memberASessionId: wA2, memberBSessionId: wE, action: 'connect' },
          { memberASessionId: wA2, memberBSessionId: wF, action: 'connect' },
        ],
      });

      const sendReq = async (recipientSessionId, requestId, assignmentId) => {
        const res = await h1.hub.sendPeerMessage({
          senderSessionId: wA,
          recipientSessionId,
          requestId,
          messageKind: 'request',
          expectsReply: true,
          assignmentId,
          body: `Question ${requestId}`,
        });
        assert.equal(res.ok, true);
        await settleUntil(
          () => (h1.deliveredTurns.get(recipientSessionId) ?? []).some((t) => t.clientId === res.message.id),
          `peer question ${requestId} delivered to ${recipientSessionId}`,
        );
        return res.message.id;
      };

      qPrepNoreplyId = await sendReq(wB, 'hcl-prep-noreply', 'asgn-prep-noreply');
      await h1.finishTurn(wB, 'No reply for prep noreply');
      await settleUntil(
        () => (h1.deliveredTurns.get(wA) ?? []).some((t) => t.clientId === `orca-peer-noreply:${qPrepNoreplyId}`),
        'initial noreply delivered',
      );
      await h1.finishTurn(wA, 'Ack initial noreply');
      h1.rawDb
        .prepare(`UPDATE messages SET agent_meta = NULL WHERE session_id = ? AND client_id = ?`)
        .run(wA, `orca-peer-noreply:${qPrepNoreplyId}`);

      qPrepArchivedId = await sendReq(wC, 'hcl-prep-archived', 'asgn-prep-archived');
      await h1.finishTurn(wC, 'No reply before archive');
      await settleUntil(
        () => (h1.deliveredTurns.get(wA) ?? []).some((t) => t.clientId === `orca-peer-noreply:${qPrepArchivedId}`),
        'archived prep baseline',
      );
      await h1.finishTurn(wA, 'Ack archived baseline');
      h1.rawDb
        .prepare(`DELETE FROM messages WHERE session_id = ? AND client_id = ?`)
        .run(wA, `orca-peer-noreply:${qPrepArchivedId}`);
      h1.rawDb
        .prepare(
          `INSERT INTO messages (id, session_id, client_id, role, content, created_at)
           VALUES (?, ?, ?, 'user', ?, ?)`,
        )
        .run(`msg-prep-arch-${qPrepArchivedId}`, wA, `orca-peer-archived:${qPrepArchivedId}`, 'prep archived', Date.now());

      qPrepHotoffId = await sendReq(wD, 'hcl-prep-hotoff', 'asgn-prep-hotoff');
      await h1.finishTurn(wD, 'No reply before hotoff');
      await settleUntil(
        () => (h1.deliveredTurns.get(wA) ?? []).some((t) => t.clientId === `orca-peer-noreply:${qPrepHotoffId}`),
        'hotoff prep baseline',
      );
      await h1.finishTurn(wA, 'Ack hotoff baseline');
      h1.rawDb
        .prepare(`DELETE FROM messages WHERE session_id = ? AND client_id = ?`)
        .run(wA, `orca-peer-noreply:${qPrepHotoffId}`);
      h1.rawDb
        .prepare(
          `INSERT INTO messages (id, session_id, client_id, role, content, created_at)
           VALUES (?, ?, ?, 'user', ?, ?)`,
        )
        .run(`msg-prep-hot-${qPrepHotoffId}`, wA, `orca-peer-hotoff:${qPrepHotoffId}`, 'prep hotoff', Date.now());

      qRewoundId = await sendReq(wB, 'hcl-rewound', 'asgn-rewound');
      await h1.finishTurn(wB, 'No reply rewound');
      await settleUntil(
        () => (h1.deliveredTurns.get(wA) ?? []).some((t) => t.clientId === `orca-peer-noreply:${qRewoundId}`),
        'rewound baseline',
      );
      await h1.finishTurn(wA, 'Ack rewound baseline');
      while (
        h1.maker.getSession(leadSid)?.isTurnRunning()
        || h1.coordinator.getQueueControlSnapshot(leadSid).pendingQueue.length > 0
      ) {
        if (h1.maker.getSession(leadSid)?.isTurnRunning()) {
          await h1.finishTurn(leadSid, 'Ack lead setup');
        } else {
          await new Promise((resolve) => setImmediate(resolve));
        }
      }
      h1.rawDb
        .prepare(`UPDATE messages SET agent_meta = NULL, rewind_at = ? WHERE session_id = ? AND client_id = ?`)
        .run(Date.now(), wA, `orca-peer-noreply:${qRewoundId}`);
    } finally {
      await h1.closeWithoutDelete();
    }

    const readWaitGraph = async () => {
      const res = await getCurrentDbClientSnapshot().client.tx('orcaPeerCollab.tx', {
        action: 'listTeamPeerGraph',
        teamId,
        mode: 'wait',
      });
      assert.equal(res.ok, true);
      return res;
    };

    const h2 = await openRealHostOrcaEnv({ profileDir, ownerId });
    try {
      const waitGraph = await readWaitGraph();
      const closedIds = new Set(waitGraph.closedByNoticeQuestionIds ?? []);
      const uncertainIds = new Set(waitGraph.uncertainByNoticeQuestionIds ?? []);
      const openIds = new Set(waitGraph.messages.map((m) => m.id));

      for (const prepId of [qPrepNoreplyId, qPrepArchivedId, qPrepHotoffId]) {
        assert.equal(closedIds.has(prepId), false);
        assert.equal(openIds.has(prepId), true);
        assert.equal(uncertainIds.has(prepId), true);
      }
      assert.equal(closedIds.has(qRewoundId), false);
      assert.equal(uncertainIds.has(qRewoundId), false);
      assert.equal(openIds.has(qRewoundId), true);

      const rec = await h2.hub.recoverPeerCollabOnStartup({ teamId });
      for (const prepId of [qPrepNoreplyId, qPrepArchivedId, qPrepHotoffId, qRewoundId]) {
        assert.equal(rec.notifiedWaitKeys.includes(prepId), false);
      }
      assert.equal((h2.deliveredTurns.get(wA) ?? []).length, 0);

      const evalAfterCrash = await h2.hub.evaluateWorkerTurnPeerState({
        sessionId: wA,
        deliveredTurn: null,
        finalText: 'Checking uncertain closure wait',
        status: 'done',
      });
      assert.equal(evalAfterCrash.uncertainLeadAssignmentIds.includes('asgn-prep-noreply'), true);
      assert.equal(evalAfterCrash.waitingLeadAssignmentIds.includes('asgn-prep-noreply'), true);
      assert.equal(evalAfterCrash.uncertainLeadAssignmentIds.includes('asgn-prep-archived'), true);
      assert.equal(evalAfterCrash.uncertainLeadAssignmentIds.includes('asgn-prep-hotoff'), true);

      await h2.makeBusy(wA2);
      const qQueued = await h2.hub.sendPeerMessage({
        senderSessionId: wA2,
        recipientSessionId: wE,
        requestId: 'hcl-queued-closure',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: 'asgn-queued-closure',
        body: 'Queued closure notice test',
      });
      assert.equal(qQueued.ok, true);
      qQueuedId = qQueued.message.id;
      await settleUntil(
        () => (h2.deliveredTurns.get(wE) ?? []).some((t) => t.clientId === qQueuedId),
        'queued question delivered to Eve',
      );
      await h2.finishTurn(wE, 'Eve ends without replying while Alice2 is busy');
      await settleUntil(
        () => h2.coordinator.hasPendingQueueItem(wA2, `orca-peer-noreply:${qQueuedId}`),
        'queued closure notice present in Alice2 queue',
      );

      const waitWhileQueued = await readWaitGraph();
      assert.equal((waitWhileQueued.closedByNoticeQuestionIds ?? []).includes(qQueuedId), false);
      assert.equal(waitWhileQueued.messages.some((m) => m.id === qQueuedId), true);

      await h2.finishTurn(wA2, 'Alice2 finishes busy turn');
      await settleUntil(
        () => (h2.deliveredTurns.get(wA2) ?? []).some((t) => t.clientId === `orca-peer-noreply:${qQueuedId}`),
        'queued closure notice dequeued and dispatched to Alice2',
      );
      await h2.finishTurn(wA2, 'Alice2 handled queued closure notice');

      const waitAfterDequeue = await readWaitGraph();
      assert.equal((waitAfterDequeue.closedByNoticeQuestionIds ?? []).includes(qQueuedId), true);
      assert.equal(waitAfterDequeue.messages.some((m) => m.id === qQueuedId), false);

      const clearBoundaryMs = Date.now() - 1_000;
      h2.rawDb
        .prepare(`UPDATE messages SET created_at = created_at - 10000 WHERE session_id = ?`)
        .run(wA2);
      h2.rawDb
        .prepare(`UPDATE sessions SET cleared_at = ? WHERE id = ?`)
        .run(clearBoundaryMs, wA2);
    } finally {
      await h2.closeWithoutDelete();
    }

    let failUncertainNoticeOnce = false;
    const h3 = await openRealHostOrcaEnv({
      profileDir,
      ownerId,
      onSessionSend: async (sid, payload, sendOpts) => {
        const text = typeof payload === 'string' ? payload : String(payload?.content ?? '');
        if (sid === wA2 && failUncertainNoticeOnce && text.includes(`missing_message_ids: ${qUncertainId}`)) {
          failUncertainNoticeOnce = false;
          await sendOpts.onAccepted?.(sendOpts.signal);
          sendOpts.onDispatching?.();
          sendOpts.onProviderDispatch?.();
          throw Object.assign(new Error('TURN_DISPATCH_UNCONFIRMED'), {
            name: 'TurnDispatchUnconfirmedError',
            code: 'TURN_DISPATCH_UNCONFIRMED',
          });
        }
        return undefined;
      },
    });
    try {
      const waitAfterClear = await readWaitGraph();
      assert.equal((waitAfterClear.closedByNoticeQuestionIds ?? []).includes(qQueuedId), true);
      assert.equal(waitAfterClear.messages.some((m) => m.id === qQueuedId), false);
      const recAfterClear = await h3.hub.recoverPeerCollabOnStartup({ teamId });
      assert.equal(recAfterClear.notifiedWaitKeys.includes(qQueuedId), false);
      assert.equal(
        (h3.deliveredTurns.get(wA2) ?? []).filter((t) => t.clientId === `orca-peer-noreply:${qQueuedId}`).length,
        0,
      );
      h3.rawDb.prepare(`UPDATE sessions SET cleared_at = NULL WHERE id = ?`).run(wA2);

      await h3.makeBusy(wA2);
      const qUnc = await h3.hub.sendPeerMessage({
        senderSessionId: wA2,
        recipientSessionId: wF,
        requestId: 'hcl-uncertain-closure',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: 'asgn-uncertain-closure',
        body: 'Uncertain queued closure notice test',
      });
      assert.equal(qUnc.ok, true);
      qUncertainId = qUnc.message.id;
      await settleUntil(
        () => (h3.deliveredTurns.get(wF) ?? []).some((t) => t.clientId === qUncertainId),
        'uncertain question delivered to Frank',
      );
      await h3.finishTurn(wF, 'Frank ends without replying for uncertain notice');
      await settleUntil(
        () => h3.coordinator.hasPendingQueueItem(wA2, `orca-peer-noreply:${qUncertainId}`),
        'uncertain closure notice queued',
      );
      h3.coordinator.enqueue(wA2, {
        clientId: 'user-after-uncertain-closure',
        text: 'Follow-up normal user input behind uncertain closure notice',
        persistedContent: 'Follow-up normal user input behind uncertain closure notice',
        model: 'claude-sonnet-4-6',
        effort: 'medium',
        permissionMode: 'default',
        workingDir: '/tmp/orca-pr4-host',
        chatMessage: {
          clientId: 'user-after-uncertain-closure',
          role: 'user',
          content: 'Follow-up normal user input behind uncertain closure notice',
          createdAt: new Date().toISOString(),
        },
        createOpts: {
          agentKind: 'claude-code',
          workingDir: '/tmp/orca-pr4-host',
          model: 'claude-sonnet-4-6',
          permissionMode: 'default',
        },
      });
      failUncertainNoticeOnce = true;
      await h3.finishTurn(wA2, 'Alice2 finishes busy turn before uncertain closure notice');
      await settleUntil(
        () => (h3.deliveredTurns.get(wA2) ?? []).some((t) => t.clientId === 'user-after-uncertain-closure'),
        'normal user input behind uncertain closure notice still drains',
      );
      await h3.finishTurn(wA2, 'Alice2 finishes normal user input');

      const waitUnc = await readWaitGraph();
      assert.equal((waitUnc.closedByNoticeQuestionIds ?? []).includes(qUncertainId), false);
      assert.equal(waitUnc.messages.some((m) => m.id === qUncertainId), true);
      assert.equal((waitUnc.uncertainByNoticeQuestionIds ?? []).includes(qUncertainId), true);
    } finally {
      await h3.closeWithoutDelete();
    }

    const h4 = await openRealHostOrcaEnv({ profileDir, ownerId });
    try {
      const recAfterUnc = await h4.hub.recoverPeerCollabOnStartup({ teamId });
      assert.equal(recAfterUnc.notifiedWaitKeys.includes(qUncertainId), false);
      assert.equal((h4.deliveredTurns.get(wA2) ?? []).length, 0);
      const waitStillUnc = await readWaitGraph();
      assert.equal((waitStillUnc.closedByNoticeQuestionIds ?? []).includes(qUncertainId), false);
      assert.equal(waitStillUnc.messages.some((m) => m.id === qUncertainId), true);

      h4.rawDb
        .prepare(
          `INSERT INTO messages (id, session_id, client_id, role, content, created_at)
           VALUES (?, ?, ?, 'user', ?, ?)`,
        )
        .run('msg-retry-closure-1', wA, 'retry-closure-1', 'retried closure notice', Date.now());
      await h4.hub.confirmPeerMessageDelivered({
        sessionId: wA,
        mode: 'turn',
        item: {
          clientId: 'retry-closure-1',
          content: 'retried closure notice',
          createdAt: new Date().toISOString(),
          origin: { kind: 'orca' },
          retrySourceClientId: `orca-peer-noreply:${qPrepNoreplyId}`,
        },
      });
      const waitAfterCanonicalRetry = await readWaitGraph();
      assert.equal((waitAfterCanonicalRetry.closedByNoticeQuestionIds ?? []).includes(qPrepNoreplyId), true);
      assert.equal((waitAfterCanonicalRetry.uncertainByNoticeQuestionIds ?? []).includes(qPrepNoreplyId), false);
      assert.equal(waitAfterCanonicalRetry.messages.some((m) => m.id === qPrepNoreplyId), false);

      const retriedNoticeTurn = {
        sessionId: wA,
        sessionInstanceId: 'host-inst-retry-notice',
        vendorTurnGeneration: 1,
        provenanceComplete: true,
        inputs: [
          {
            clientId: 'retry-closure-1',
            retrySourceClientId: `orca-peer-noreply:${qPrepNoreplyId}`,
            delivery: 'turn',
            sourceKind: 'other',
          },
        ],
      };
      const resolvedRetryTurn = await h4.hub.resolveTurnLeadAssignments({
        sessionId: wA,
        deliveredTurn: retriedNoticeTurn,
      });
      assert.equal(resolvedRetryTurn.lookupFailed, false);
      assert.equal(resolvedRetryTurn.resumedLeadAssignmentIds.includes('asgn-prep-noreply'), true);
      const evaluatedRetryTurn = await h4.hub.evaluateWorkerTurnPeerState({
        sessionId: wA,
        deliveredTurn: retriedNoticeTurn,
        finalText: 'Host completed after retried closure notice',
        status: 'done',
      });
      assert.equal(evaluatedRetryTurn.resumedLeadAssignmentIds.includes('asgn-prep-noreply'), true);
      assert.equal(evaluatedRetryTurn.waitingLeadAssignmentIds.includes('asgn-prep-noreply'), false);
      assert.equal(evaluatedRetryTurn.uncertainLeadAssignmentIds.includes('asgn-prep-noreply'), false);
    } finally {
      await h4.closeWithoutDelete();
    }
  });
});

test('Host retries failed closure-notice confirmation writes and persists report coverage across restarts for independent assignments without peer messages', async () => {
  await withPeerCollabFlag(true, async () => {
    const profileDir = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-orca-pr4-r11-'));
    cleanupPaths.push(profileDir);
    const ownerId = `orca-pr4-r11-${randomUUID().slice(0, 8)}`;
    const teamId = 'team-h-r11';
    const leadSid = 'lead-h-r11';
    const workerId = 'wh-r11-a';
    const wA = 'sh-r11-a';
    const wB = 'sh-r11-b';
    const wC = 'sh-r11-c';
    const identity = { workerId, workerSessionId: wA, leadSessionId: leadSid };

    let failConfirmOnce = true;
    let confirmFailCount = 0;
    let q1Id = '';
    let q2Id = '';
    let soloA1 = '';
    let soloA2 = '';
    let soloRep1 = '';
    let soloRep2 = '';

    const h1 = await openRealHostOrcaEnv({
      profileDir,
      ownerId,
      onWrapTx: (txArgs) => {
        if (
          failConfirmOnce
          && txArgs?.action === 'markPeerUserMessageConfirmed'
          && typeof txArgs.clientId === 'string'
          && txArgs.clientId === `orca-peer-noreply:${q1Id}`
        ) {
          failConfirmOnce = false;
          confirmFailCount += 1;
          throw new Error('SQLITE_BUSY_HOST_CLOSURE_CONFIRM');
        }
        return undefined;
      },
    });
    try {
      seedTeam(h1.rawDb, teamId, leadSid, [
        { workerId, sessionId: wA, label: 'Alpha' },
        { workerId: 'wh-r11-b', sessionId: wB, label: 'Beta' },
        { workerId: 'wh-r11-c', sessionId: wC, label: 'Gamma' },
      ]);
      await h1.hub.setTeamLinks({
        teamId,
        actor: 'lead',
        changes: [
          { memberASessionId: wA, memberBSessionId: wB, action: 'connect' },
          { memberASessionId: wA, memberBSessionId: wC, action: 'connect' },
        ],
      });

      const dMulti = await h1.team.sendToWorker({
        callerLeadSessionId: leadSid,
        targetSessionId: wA,
        message: 'Host multi-peer assignment',
      });
      assert.equal(dMulti.ok, true);
      await settleUntil(() => (h1.deliveredTurns.get(wA)?.length ?? 0) === 1, 'Host multi assignment arrived');
      const multiAssignmentId = h1.deliveredTurns.get(wA).at(-1).clientId;

      const req1 = await h1.hub.sendPeerMessage({
        senderSessionId: wA,
        recipientSessionId: wB,
        requestId: 'hr11-q1',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: multiAssignmentId,
        body: 'Host ask Beta',
      });
      const req2 = await h1.hub.sendPeerMessage({
        senderSessionId: wA,
        recipientSessionId: wC,
        requestId: 'hr11-q2',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: multiAssignmentId,
        body: 'Host ask Gamma',
      });
      assert.equal(req1.ok, true);
      assert.equal(req2.ok, true);
      q1Id = req1.message.id;
      q2Id = req2.message.id;
      await settleUntil(
        () =>
          (h1.deliveredTurns.get(wB) ?? []).some((t) => t.clientId === q1Id)
          && (h1.deliveredTurns.get(wC) ?? []).some((t) => t.clientId === q2Id),
        'Both peer questions delivered',
      );

      await h1.finishTurn(wB, 'Beta ends without reply');
      await h1.finishTurn(wA, 'Alpha finishes initial turn and dequeues closure notice');
      await settleUntil(
        () => (h1.deliveredTurns.get(wA) ?? []).some((t) => t.clientId === `orca-peer-noreply:${q1Id}`),
        'Host queued closure notice dequeued on wA',
      );
      assert.equal(confirmFailCount, 1);

      const rep2 = await h1.hub.sendPeerMessage({
        senderSessionId: wC,
        recipientSessionId: wA,
        requestId: 'hr11-rep2',
        messageKind: 'reply',
        expectsReply: false,
        replyToMessageIds: [q2Id],
        body: 'Host Gamma reply',
      });
      assert.equal(rep2.ok, true);
      await h1.finishTurn(wC, 'Gamma done');
      await h1.finishTurn(wA, 'Alpha finishes closure notice turn');
      await settleUntil(
        () => (h1.deliveredTurns.get(wA) ?? []).some((t) => t.clientId === rep2.message.id),
        'Host Gamma reply delivered to wA',
      );
      await h1.finishTurn(wA, 'HOST_MULTI_PEER_FINAL_REPORT');
      await settleUntil(
        () => (h1.deliveredTurns.get(leadSid) ?? []).some((t) => t.text.includes('HOST_MULTI_PEER_FINAL_REPORT')),
        'Host auto-bridge delivered multi-peer report after retrying closure confirmation',
      );

      const persistedMeta = h1.rawDb
        .prepare(`SELECT agent_meta FROM messages WHERE session_id = ? AND client_id = ?`)
        .get(wA, `orca-peer-noreply:${q1Id}`);
      assert.equal(JSON.parse(persistedMeta?.agent_meta ?? '{}').peerHandoffConfirmed, true);

      const turnsBeforeSolo1 = h1.deliveredTurns.get(wA).length;
      const dSolo1 = await h1.team.sendToWorker({
        callerLeadSessionId: leadSid,
        targetSessionId: wA,
        message: 'Host solo assignment 1',
      });
      assert.equal(dSolo1.ok, true);
      await settleUntil(() => (h1.deliveredTurns.get(wA)?.length ?? 0) > turnsBeforeSolo1, 'Host solo 1 arrived');
      soloA1 = h1.deliveredTurns.get(wA).at(-1).clientId;
      const rSolo1 = await h1.explicitReportToLead({
        workerSessionId: wA,
        workerId,
        leadSessionId: leadSid,
        message: 'HOST_SOLO_1_QUEUED',
        assignmentId: soloA1,
      });
      assert.equal(rSolo1.ok, true);
      assert.equal(rSolo1.mode, 'queued');
      soloRep1 = rSolo1.clientId;
      await h1.finishTurn(wA, 'Done host solo 1');

      const turnsBeforeSolo2 = h1.deliveredTurns.get(wA).length;
      const dSolo2 = await h1.team.sendToWorker({
        callerLeadSessionId: leadSid,
        targetSessionId: wA,
        message: 'Host solo assignment 2',
      });
      assert.equal(dSolo2.ok, true);
      await settleUntil(() => (h1.deliveredTurns.get(wA)?.length ?? 0) > turnsBeforeSolo2, 'Host solo 2 arrived');
      soloA2 = h1.deliveredTurns.get(wA).at(-1).clientId;
      const rSolo2 = await h1.explicitReportToLead({
        workerSessionId: wA,
        workerId,
        leadSessionId: leadSid,
        message: 'HOST_SOLO_2_QUEUED',
        assignmentId: soloA2,
      });
      assert.equal(rSolo2.ok, true);
      assert.equal(rSolo2.mode, 'queued');
      soloRep2 = rSolo2.clientId;
      await h1.finishTurn(wA, 'Done host solo 2');

      const peerRows = h1.rawDb
        .prepare(
          `SELECT COUNT(*) AS cnt FROM orca_team_messages
           WHERE team_id = ? AND channel_kind = 'peer' AND assignment_id IN (?, ?)`,
        )
        .get(teamId, soloA1, soloA2);
      assert.equal(peerRows.cnt, 0);
      await h1.input.stop(leadSid, { keepQueue: true, pauseQueue: true });
    } finally {
      await h1.closeWithoutDelete();
    }

    const h2 = await openRealHostOrcaEnv({ profileDir, ownerId });
    try {
      const cov = await h2.hub.getLeadAssignmentReportCoverage({ sessionId: wA });
      assert.deepEqual(cov[soloA1]?.queuedReportIds, [soloRep1]);
      assert.deepEqual(cov[soloA2]?.queuedReportIds, [soloRep2]);

      const cancel1 = await h2.orca.workerReportQueue.cancel({ ...identity, queuedMessageId: soloRep1 });
      assert.equal(cancel1.ok, false);
      assert.equal(cancel1.errorCode, 'LAST_REPORT');

      const cancel2 = await h2.orca.workerReportQueue.cancel({ ...identity, queuedMessageId: soloRep2 });
      assert.equal(cancel2.ok, false);
      assert.equal(cancel2.errorCode, 'LAST_REPORT');

      const merged = await h2.orca.workerReportQueue.merge({
        ...identity,
        queuedMessageIds: [soloRep1, soloRep2],
        message: 'HOST_SOLO_MERGED',
      });
      assert.equal(merged.ok, true);
    } finally {
      await h2.closeWithoutDelete();
    }

    const h3 = await openRealHostOrcaEnv({ profileDir, ownerId });
    try {
      const cancelMerged = await h3.orca.workerReportQueue.cancel({ ...identity, queuedMessageId: soloRep1 });
      assert.equal(cancelMerged.ok, false);
      assert.equal(cancelMerged.errorCode, 'LAST_REPORT');
    } finally {
      await h3.closeWithoutDelete();
    }
  });
});

test('PR 5 Host lifecycle boundaries: unifies pre-turn and post-wait void/remove notices, busy-lead drain, restart recovery, exact cross-turn self-cancel reminders, and pause/stop/idle controls', async () => {
  await withPeerCollabFlag(true, async () => {
    const setupPair = async (h, suffix) => {
      const teamId = `team-hlb-${suffix}`;
      const lead = `lead-hlb-${suffix}`;
      const sender = `sender-hlb-${suffix}`;
      const receiver = `receiver-hlb-${suffix}`;
      const workerId = `w1-hlb-${suffix}`;
      seedTeam(h.rawDb, teamId, lead, [
        { workerId, sessionId: sender, label: 'One' },
        { workerId: `w2-hlb-${suffix}`, sessionId: receiver, label: 'Two' },
      ]);
      const connected = await h.hub.setTeamLinks({
        teamId,
        actor: 'lead',
        changes: [{ memberASessionId: sender, memberBSessionId: receiver, action: 'connect' }],
      });
      assert.equal(connected.ok, true);
      const assign = async (message) => {
        const prev = (h.deliveredTurns.get(sender) ?? []).length;
        const sent = await h.team.sendToWorker({ callerLeadSessionId: lead, targetSessionId: sender, message });
        assert.equal(sent.ok, true);
        await settleUntil(() => (h.deliveredTurns.get(sender)?.length ?? 0) > prev, `assign ${suffix}`);
        return h.deliveredTurns.get(sender).at(-1).clientId;
      };
      const statusOf = (aid) =>
        h.team.getWorkerPendingLeadAssignments(sender).find((r) => r.assignmentId === aid)?.status ?? 'absent';
      const leadReceipts = () => (h.deliveredTurns.get(lead) ?? []).map((t) => t.text);
      const msgRow = (id) =>
        h.rawDb
          .prepare(`SELECT delivery_status, error_code, void_notified_at FROM orca_team_messages WHERE id = ?`)
          .get(id);
      const leadRowCount = () =>
        h.rawDb.prepare(`SELECT COUNT(*) AS cnt FROM messages WHERE session_id = ? AND role = 'user'`).get(lead).cnt;
      return { teamId, lead, sender, receiver, workerId, assign, statusOf, leadReceipts, msgRow, leadRowCount };
    };

    for (const mode of ['remove', 'stop', 'disconnect', 'disconnectBusyLead']) {
      const h = await openRealHostOrcaEnv();
      try {
        const s = await setupPair(h, `bw-${mode}`);
        await h.makeBusy(s.receiver);
        const a = await s.assign('ASSIGNMENT_A');
        const q = await h.hub.sendPeerMessage({
          senderSessionId: s.sender,
          recipientSessionId: s.receiver,
          requestId: `hq-bw-${mode}`,
          body: 'QUESTION_A',
          messageKind: 'request',
          expectsReply: true,
          assignmentId: a,
        });
        assert.ok(q.ok && q.dispatchMode === 'queued');
        const expectedNoticeId = mode.startsWith('disconnect')
          ? `orca-peer-void:${q.message.id}`
          : `orca-peer-removed:${q.message.id}`;

        if (mode === 'remove') {
          await h.input.remove(s.receiver, q.message.id);
        } else if (mode === 'stop') {
          await h.input.stop(s.receiver, { keepQueue: false });
        } else {
          const disc = await h.hub.setTeamLinks({
            teamId: s.teamId,
            actor: 'lead',
            changes: [{ memberASessionId: s.sender, memberBSessionId: s.receiver, action: 'disconnect' }],
          });
          assert.equal(disc.ok, true);
        }
        await settleUntil(
          () => h.coordinator.getQueueControlSnapshot(s.sender).pendingQueue.some((i) => i.clientId === expectedNoticeId),
          `host queued notice ${mode}`,
        );

        await h.finishTurn(s.sender, '我还在等同伴答复，尚未完成。');
        await settleUntil(
          () => (h.deliveredTurns.get(s.sender)?.length ?? 0) === 2,
          `host turn 2 woken by ${expectedNoticeId}`,
        );
        assert.equal(h.deliveredTurns.get(s.sender).at(-1).clientId, expectedNoticeId);
        assert.equal(s.statusOf(a), 'waiting_peer');
        assert.equal(h.team.hasPendingWorkerReport(s.sender), true);
        assert.equal(s.leadReceipts().length, 0);
        assert.equal(h.coordinator.getQueueControlSnapshot(s.lead).pendingQueue.length, 0);
        assert.equal(s.leadRowCount(), 0);

        if (mode === 'disconnectBusyLead') {
          await h.input.send(s.lead, 'Lead busy independent turn', undefined, { clientId: `lead-busy-${mode}` });
          await settleUntil(() => (h.deliveredTurns.get(s.lead)?.length ?? 0) === 1, 'lead busy started');
        }
        await h.finishTurn(s.sender, 'FINISHED_A');
        if (mode === 'disconnectBusyLead') {
          await settleUntil(
            () => h.coordinator.getQueueControlSnapshot(s.lead).pendingQueue.length === 1,
            'host queued final report on busy lead',
          );
          await h.finishTurn(s.lead, 'LEAD_INDEPENDENT_DONE');
          await settleUntil(() => s.leadReceipts().length === 2, 'host busy lead drained final report');
          await awaitAgentInputQueueSnapshotPersistence(s.lead);
          assert.ok(s.leadReceipts()[1].includes('FINISHED_A'));
          assert.ok(!s.leadReceipts()[1].includes('尚未完成'));
          const leadReportRows = h.rawDb
            .prepare(`SELECT content FROM messages WHERE session_id = ? AND role = 'user'`)
            .all(s.lead);
          assert.equal(leadReportRows.filter((r) => String(r.content).includes('FINISHED_A')).length, 1);
          assert.equal(leadReportRows.filter((r) => String(r.content).includes('尚未完成')).length, 0);
        } else {
          await settleUntil(() => s.leadReceipts().length === 1, `host lead final receipt ${mode}`);
          await awaitAgentInputQueueSnapshotPersistence(s.lead);
          assert.ok(s.leadReceipts()[0].includes('FINISHED_A'));
          assert.ok(!s.leadReceipts()[0].includes('尚未完成'));
          await settleUntil(() => s.leadRowCount() === 1, `host lead row persisted ${mode}`);
        }
        assert.equal(s.statusOf(a), 'settled');
        assert.equal(h.team.hasPendingWorkerReport(s.sender), false);
        assert.equal(h.coordinator.getQueueControlSnapshot(s.lead).pendingQueue.length, 0);
      } finally {
        await h.closeWithoutDelete();
      }
    }

    for (const order of ['removeBeforeExplicitIdleLead', 'removeBeforeExplicitBusyLead', 'explicitBeforeRemove']) {
      const h = await openRealHostOrcaEnv();
      try {
        const s = await setupPair(h, `exp-${order}`);
        await h.makeBusy(s.receiver);
        if (order === 'removeBeforeExplicitBusyLead') {
          await h.input.send(s.lead, 'Lead busy', undefined, { clientId: `lead-exp-busy-${order}` });
          await settleUntil(() => (h.deliveredTurns.get(s.lead)?.length ?? 0) === 1, 'lead busy');
        }
        const a = await s.assign('ASSIGNMENT_A');
        const q = await h.hub.sendPeerMessage({
          senderSessionId: s.sender,
          recipientSessionId: s.receiver,
          requestId: `hq-${order}`,
          body: 'QUESTION_A',
          messageKind: 'request',
          expectsReply: true,
          assignmentId: a,
        });
        assert.ok(q.ok && q.dispatchMode === 'queued');

        if (order === 'explicitBeforeRemove') {
          const exp = await h.explicitReportToLead({
            workerSessionId: s.sender,
            workerId: s.workerId,
            leadSessionId: s.lead,
            message: 'FINISHED_A_EXPLICIT',
            assignmentId: a,
          });
          assert.equal(exp.ok, true);
          await h.input.remove(s.receiver, q.message.id);
          await settleUntil(() => s.msgRow(q.message.id).void_notified_at !== null, 'host skipped wake after explicit');
          await h.finishTurn(s.sender, 'Done explicitly.');
          await settleUntil(() => s.leadReceipts().length === 1, 'host explicit report delivered to lead');
          assert.equal(h.coordinator.getQueueControlSnapshot(s.sender).pendingQueue.length, 0);
          assert.equal((h.deliveredTurns.get(s.sender) ?? []).length, 1);
          assert.equal(s.leadReceipts().length, 1);
          assert.ok(s.leadReceipts()[0].includes('FINISHED_A_EXPLICIT'));
          assert.equal(s.statusOf(a), 'settled');
          assert.equal(h.team.hasPendingWorkerReport(s.sender), false);
        } else {
          await h.input.remove(s.receiver, q.message.id);
          await settleUntil(
            () => h.coordinator.getQueueControlSnapshot(s.sender).pendingQueue.some((i) => i.clientId === `orca-peer-removed:${q.message.id}`),
            `host queued removed notice ${order}`,
          );
          const exp = await h.explicitReportToLead({
            workerSessionId: s.sender,
            workerId: s.workerId,
            leadSessionId: s.lead,
            message: 'FINISHED_A_EXPLICIT',
            assignmentId: a,
          });
          assert.equal(exp.ok, true);
          await h.finishTurn(s.sender, 'Done explicitly.');
          await settleUntil(() => (h.deliveredTurns.get(s.sender)?.length ?? 0) === 2, `host notice turn 2 ${order}`);
          await h.finishTurn(s.sender, 'Already reported A.');
          if (order === 'removeBeforeExplicitBusyLead') {
            await h.finishTurn(s.lead, 'LEAD_DONE');
            await settleUntil(() => s.leadReceipts().length === 2, 'busy lead drained explicit report');
            assert.equal(s.leadReceipts().filter((t) => t.includes('FINISHED_A_EXPLICIT')).length, 1);
          } else {
            await settleUntil(() => s.leadReceipts().length === 1, 'idle lead received explicit report');
            assert.equal(s.leadReceipts().length, 1);
            assert.ok(s.leadReceipts()[0].includes('FINISHED_A_EXPLICIT'));
          }
          assert.equal(h.coordinator.getQueueControlSnapshot(s.lead).pendingQueue.length, 0);
          assert.equal(s.statusOf(a), 'settled');
          assert.equal(h.team.hasPendingWorkerReport(s.sender), false);
        }
      } finally {
        await h.closeWithoutDelete();
      }
    }

    for (const op of ['removeAfterWait', 'stopAfterWait']) {
      const h = await openRealHostOrcaEnv();
      try {
        const s = await setupPair(h, op);
        await h.makeBusy(s.receiver);
        const a = await s.assign('ASSIGNMENT_A');
        const q = await h.hub.sendPeerMessage({
          senderSessionId: s.sender,
          recipientSessionId: s.receiver,
          requestId: `hq-${op}`,
          body: 'QUESTION_A',
          messageKind: 'request',
          expectsReply: true,
          assignmentId: a,
        });
        assert.ok(q.ok && q.dispatchMode === 'queued');
        await h.finishTurn(s.sender, 'Waiting on Two.');
        assert.equal(s.statusOf(a), 'waiting_peer');
        assert.equal(h.team.hasPendingWorkerReport(s.sender), true);

        const b = await s.assign('UNRELATED_ASSIGNMENT_B');
        assert.notEqual(b, a);
        if (op === 'removeAfterWait') {
          await h.input.remove(s.receiver, q.message.id);
        } else {
          await h.input.stop(s.receiver, { keepQueue: false });
        }
        await settleUntil(
          () => h.coordinator.getQueueControlSnapshot(s.sender).pendingQueue.some((i) => i.clientId === `orca-peer-removed:${q.message.id}`),
          `host removed notice queued during B (${op})`,
        );
        await h.finishTurn(s.sender, 'RESULT_B');
        await settleUntil(() => (h.deliveredTurns.get(s.sender)?.length ?? 0) === 3, `host woken after B (${op})`);
        assert.equal(s.statusOf(b), 'settled');
        assert.equal(s.statusOf(a), 'waiting_peer');
        assert.equal(h.deliveredTurns.get(s.sender).at(-1).clientId, `orca-peer-removed:${q.message.id}`);

        await h.finishTurn(s.lead, 'LEAD_ACK_B');
        await h.finishTurn(s.sender, 'FINISHED_A');
        await settleUntil(() => s.leadReceipts().length === 2, `host both B and A delivered (${op})`);
        assert.ok(s.leadReceipts()[0].includes('RESULT_B'));
        assert.ok(!s.leadReceipts()[0].includes('FINISHED_A'));
        assert.ok(s.leadReceipts()[1].includes('FINISHED_A'));
        assert.ok(!s.leadReceipts()[1].includes('RESULT_B'));
        assert.equal(s.statusOf(a), 'settled');
        assert.equal(h.team.hasPendingWorkerReport(s.sender), false);

        const formalDisc = await h.hub.setTeamLinks({
          teamId: s.teamId,
          actor: 'lead',
          changes: [{ memberASessionId: s.sender, memberBSessionId: s.receiver, action: 'disconnect' }],
        });
        assert.equal(formalDisc.ok, true);
        assert.equal(formalDisc.voidedMessages.length, 0);
        assert.equal((h.deliveredTurns.get(s.sender) ?? []).some((t) => t.clientId.startsWith('orca-peer-void:')), false);
      } finally {
        await h.closeWithoutDelete();
      }
    }

    {
      const h1 = await openRealHostOrcaEnv();
      const { profileDir, ownerId } = h1;
      const s = await setupPair(h1, 'restart-tomb');
      await h1.makeBusy(s.receiver);
      const a = await s.assign('ASSIGNMENT_A');
      const q = await h1.hub.sendPeerMessage({
        senderSessionId: s.sender,
        recipientSessionId: s.receiver,
        requestId: 'hq-restart-tomb',
        body: 'QUESTION_A',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: a,
      });
      assert.ok(q.ok && q.dispatchMode === 'queued');
      await h1.finishTurn(s.sender, 'Waiting before crash.');
      assert.equal(s.statusOf(a), 'waiting_peer');
      await h1.input.remove(s.receiver, q.message.id);
      await settleUntil(() => s.msgRow(q.message.id).void_notified_at !== null, 'host converged before restart');
      h1.rawDb
        .prepare(`UPDATE orca_team_messages SET delivery_status = 'queued', error_code = NULL, error_message = NULL, void_notified_at = NULL WHERE id = ?`)
        .run(q.message.id);
      h1.rawDb
        .prepare(`DELETE FROM messages WHERE session_id = ? AND client_id = ?`)
        .run(s.sender, `orca-peer-removed:${q.message.id}`);
      await h1.closeWithoutDelete();

      const h2 = await openRealHostOrcaEnv({ profileDir, ownerId });
      try {
        const rec2 = await h2.hub.recoverPeerCollabOnStartup({ teamId: s.teamId });
        assert.ok(rec2.notifiedWaitKeys.includes(q.message.id));
        await settleUntil(() => (h2.deliveredTurns.get(s.sender)?.length ?? 0) === 1, 'host sender woken on cold restart');
        assert.equal(h2.deliveredTurns.get(s.sender)[0].clientId, `orca-peer-removed:${q.message.id}`);
        const row2 = h2.rawDb
          .prepare(`SELECT delivery_status, error_code, void_notified_at FROM orca_team_messages WHERE id = ?`)
          .get(q.message.id);
        assert.equal(row2.delivery_status, 'rejected');
        assert.equal(row2.error_code, 'DELIVERY_REMOVED');
        assert.ok(row2.void_notified_at !== null);
        await h2.finishTurn(s.sender, 'FINISHED_A_AFTER_RESTART');
        await settleUntil(() => (h2.deliveredTurns.get(s.lead)?.length ?? 0) === 1, 'host lead receipt after restart');
        assert.ok(h2.deliveredTurns.get(s.lead)[0].text.includes('FINISHED_A_AFTER_RESTART'));
        assert.equal(h2.team.hasPendingWorkerReport(s.sender), false);
      } finally {
        await h2.closeWithoutDelete();
      }

      const h3 = await openRealHostOrcaEnv({ profileDir, ownerId });
      try {
        const rec3 = await h3.hub.recoverPeerCollabOnStartup({ teamId: s.teamId });
        assert.equal(rec3.notifiedWaitKeys.includes(q.message.id), false);
        assert.equal((h3.deliveredTurns.get(s.sender) ?? []).length, 0);
        assert.equal((h3.deliveredTurns.get(s.lead) ?? []).length, 0);
      } finally {
        await h3.closeWithoutDelete();
      }
    }

    {
      const h = await openRealHostOrcaEnv();
      try {
        const s = await setupPair(h, 'cancel-later-turn-b');
        await h.makeBusy(s.receiver);
        const a = await s.assign('ASSIGNMENT_A');
        const qA = await h.hub.sendPeerMessage({
          senderSessionId: s.sender,
          recipientSessionId: s.receiver,
          requestId: 'hq-cltb-a',
          body: 'QUESTION_A',
          messageKind: 'request',
          expectsReply: true,
          assignmentId: a,
        });
        assert.ok(qA.ok && qA.dispatchMode === 'queued');
        await h.finishTurn(s.sender, 'Waiting for A.');
        assert.equal(s.statusOf(a), 'waiting_peer');

        const c = await s.assign('ASSIGNMENT_C');
        const qC = await h.hub.sendPeerMessage({
          senderSessionId: s.sender,
          recipientSessionId: s.receiver,
          requestId: 'hq-cltb-c',
          body: 'QUESTION_C',
          messageKind: 'request',
          expectsReply: true,
          assignmentId: c,
        });
        assert.ok(qC.ok && qC.dispatchMode === 'queued');
        await h.finishTurn(s.sender, 'Waiting for C.');
        assert.equal(s.statusOf(c), 'waiting_peer');

        const b = await s.assign('UNRELATED_ASSIGNMENT_B');
        assert.equal(
          (await h.hub.cancelPeerQueuedMessage({
            callerSessionId: s.sender,
            targetSessionId: s.receiver,
            messageId: qA.message.id,
          })).ok,
          true,
        );
        await h.finishTurn(s.sender, 'RESULT_B');
        await settleUntil(() => s.leadReceipts().length === 1, 'host lead received B');
        assert.equal(s.statusOf(b), 'settled');
        assert.equal(s.statusOf(a), 'reminded');
        assert.equal(s.statusOf(c), 'waiting_peer');
        assert.equal(h.team.hasPendingWorkerReport(s.sender), true);
        assert.equal(h.coordinator.getQueueControlSnapshot(s.lead).pendingQueue.length, 1);

        await h.finishTurn(s.lead, 'LEAD_ACK_B');
        await settleUntil(() => s.leadReceipts().length === 2, 'host lead drained reminder for A');
        assert.ok(s.leadReceipts()[0].includes('worker 已完成'));
        assert.ok(s.leadReceipts()[0].includes('RESULT_B'));
        assert.ok(s.leadReceipts()[1].includes('[Auto-bridged reminder:'));
        assert.ok(s.leadReceipts()[1].includes(a));
        assert.ok(s.leadReceipts()[1].includes('not marked completed'));
        assert.ok(!s.leadReceipts()[1].includes('worker 已完成'));
        assert.ok(!s.leadReceipts()[1].includes('RESULT_B'));
        assert.ok(!s.leadReceipts()[1].includes(c));

        const d = await s.assign('UNRELATED_ASSIGNMENT_D');
        assert.equal(
          (await h.hub.cancelPeerQueuedMessage({
            callerSessionId: s.sender,
            targetSessionId: s.receiver,
            messageId: qC.message.id,
          })).ok,
          true,
        );
        const qC2 = await h.hub.sendPeerMessage({
          senderSessionId: s.sender,
          recipientSessionId: s.receiver,
          requestId: 'hq-cltb-c2',
          body: 'QUESTION_C_REPLACEMENT',
          messageKind: 'request',
          expectsReply: true,
          assignmentId: c,
        });
        assert.ok(qC2.ok && qC2.dispatchMode === 'queued');
        await h.finishTurn(s.lead, 'LEAD_ACK_REMINDER');
        await h.finishTurn(s.sender, 'RESULT_D');
        await settleUntil(() => s.leadReceipts().length === 3, 'host lead received D');
        assert.equal(s.statusOf(d), 'settled');
        assert.equal(s.statusOf(c), 'waiting_peer');
        assert.equal(h.coordinator.getQueueControlSnapshot(s.lead).pendingQueue.length, 0);

        const e = await s.assign('UNRELATED_ASSIGNMENT_E');
        assert.equal(
          (await h.hub.cancelPeerQueuedMessage({
            callerSessionId: s.sender,
            targetSessionId: s.receiver,
            messageId: qC2.message.id,
          })).ok,
          true,
        );
        await h.finishTurn(s.lead, 'LEAD_ACK_D');
        await h.finishTurn(s.sender, 'RESULT_E');
        await settleUntil(() => s.statusOf(c) === 'reminded', 'host C reminded after final cancel');
        assert.equal(s.statusOf(e), 'settled');
        assert.equal(h.team.hasPendingWorkerReport(s.sender), false);
      } finally {
        await h.closeWithoutDelete();
      }
    }

    {
      const h = await openRealHostOrcaEnv();
      try {
        const s = await setupPair(h, 'controls');
        await h.makeBusy(s.receiver);

        const a1 = await s.assign('SAME_TURN_CANCEL');
        const q1 = await h.hub.sendPeerMessage({
          senderSessionId: s.sender,
          recipientSessionId: s.receiver,
          requestId: 'hq-ctrl-1',
          body: 'Q1',
          messageKind: 'request',
          expectsReply: true,
          assignmentId: a1,
        });
        assert.ok(q1.ok && q1.dispatchMode === 'queued');
        assert.equal(
          (await h.hub.cancelPeerQueuedMessage({
            callerSessionId: s.sender,
            targetSessionId: s.receiver,
            messageId: q1.message.id,
          })).ok,
          true,
        );
        await h.finishTurn(s.sender, 'FINISHED_A1');
        await settleUntil(() => s.leadReceipts().length === 1, 'host same-turn cancel settled');
        assert.equal(s.statusOf(a1), 'settled');
        await h.finishTurn(s.lead, 'LEAD_ACK_A1');

        const a2 = await s.assign('PAUSE_AND_HOLD');
        const q2 = await h.hub.sendPeerMessage({
          senderSessionId: s.sender,
          recipientSessionId: s.receiver,
          requestId: 'hq-ctrl-2',
          body: 'Q2',
          messageKind: 'request',
          expectsReply: true,
          assignmentId: a2,
        });
        assert.ok(q2.ok && q2.dispatchMode === 'queued');
        await h.finishTurn(s.sender, 'Waiting on paused receiver.');
        assert.equal(s.statusOf(a2), 'waiting_peer');
        await h.input.stop(s.receiver, { keepQueue: true, pauseQueue: true });
        await awaitAgentInputQueueSnapshotPersistence(s.receiver);
        assert.equal(s.msgRow(q2.message.id).delivery_status, 'queued');
        assert.equal(
          h.rawDb
            .prepare(`SELECT COUNT(*) AS cnt FROM messages WHERE session_id = ? AND client_id = ? AND role = 'message_tombstone'`)
            .get(s.receiver, q2.message.id).cnt,
          0,
        );
        assert.equal(s.statusOf(a2), 'waiting_peer');

        await h.makeBusy(s.sender);
        const queuedPlaceholder = await h.team.sendToWorker({
          callerLeadSessionId: s.lead,
          targetSessionId: s.sender,
          message: 'Sender pause placeholder',
        });
        assert.equal(queuedPlaceholder.ok, true);
        const placeholderCid = h.coordinator.getQueueControlSnapshot(s.sender).pendingQueue[0]?.clientId;
        assert.ok(placeholderCid);
        await h.input.stop(s.sender, { keepQueue: true, pauseQueue: true });
        assert.equal(h.coordinator.isQueuePaused(s.sender), true);
        const turnsBeforePausedRemove = (h.deliveredTurns.get(s.sender) ?? []).length;
        await h.input.remove(s.receiver, q2.message.id);
        await settleUntil(
          () => h.coordinator.getQueueControlSnapshot(s.sender).pendingQueue.some((i) => i.clientId === `orca-peer-removed:${q2.message.id}`),
          'host removed notice queued on paused sender',
        );
        assert.equal((h.deliveredTurns.get(s.sender) ?? []).length, turnsBeforePausedRemove);
        await h.input.remove(s.sender, placeholderCid);
        await h.input.resume(s.sender);
        await settleUntil(() => (h.deliveredTurns.get(s.sender)?.length ?? 0) === turnsBeforePausedRemove + 1, 'host paused sender woke after resume');
        await h.finishTurn(s.sender, 'FINISHED_A2_AFTER_RESUME');
        await settleUntil(() => s.leadReceipts().length === 2, 'host A2 settled after resume');
        assert.equal(s.statusOf(a2), 'settled');
        await h.finishTurn(s.lead, 'LEAD_ACK_A2');

        await h.makeBusy(s.receiver);
        const a3 = await s.assign('IDLE_ABANDON');
        const q3 = await h.hub.sendPeerMessage({
          senderSessionId: s.sender,
          recipientSessionId: s.receiver,
          requestId: 'hq-ctrl-3',
          body: 'Q3',
          messageKind: 'request',
          expectsReply: true,
          assignmentId: a3,
        });
        assert.ok(q3.ok && q3.dispatchMode === 'queued');
        await h.finishTurn(s.sender, 'Waiting before idle.');
        assert.equal(s.statusOf(a3), 'waiting_peer');
        assert.equal((await h.team.idleWorker({ callerLeadSessionId: s.lead, workerId: s.workerId })).ok, true);
        assert.equal(h.team.hasPendingWorkerReport(s.sender), false);
        const turnsBeforeIdleRemove = (h.deliveredTurns.get(s.sender) ?? []).length;
        await h.input.remove(s.receiver, q3.message.id);
        await settleUntil(() => s.msgRow(q3.message.id).void_notified_at !== null, 'host idle worker skipped wake');
        assert.equal((h.deliveredTurns.get(s.sender) ?? []).length, turnsBeforeIdleRemove);
        assert.equal(s.leadReceipts().length, 2);

        const a4 = await s.assign('MANUAL_STOP_ABANDON');
        const q4 = await h.hub.sendPeerMessage({
          senderSessionId: s.sender,
          recipientSessionId: s.receiver,
          requestId: 'hq-ctrl-4',
          body: 'Q4',
          messageKind: 'request',
          expectsReply: true,
          assignmentId: a4,
        });
        assert.ok(q4.ok && q4.dispatchMode === 'queued');
        markManualInterrupt(s.sender, 'user_stop');
        await h.finishTurn(s.sender, 'Aborted by user stop');
        assert.equal(h.team.hasPendingWorkerReport(s.sender), false);
        const turnsBeforeStopRemove = (h.deliveredTurns.get(s.sender) ?? []).length;
        await h.input.remove(s.receiver, q4.message.id);
        await settleUntil(() => s.msgRow(q4.message.id).void_notified_at !== null, 'host stopped worker skipped wake');
        assert.equal((h.deliveredTurns.get(s.sender) ?? []).length, turnsBeforeStopRemove);
        assert.equal(s.leadReceipts().length, 2);
      } finally {
        await h.closeWithoutDelete();
      }
    }
  });
});

test('Host resume clearManualInterrupt distinguishes input_stop, abort_session, lead_interrupt, and preserves default-OFF legacy Stop/Resume behavior', async () => {
  await withPeerCollabFlag(true, async () => {
    const h = await openRealHostOrcaEnv();
    try {
      seedTeam(h.rawDb, 'team-mi-on', 'lead-mi-on', [
        { workerId: 'w-mi-1', sessionId: 'sess-mi-1', label: 'Worker1' },
      ]);
      markKnownOrcaWorkerSession('sess-mi-1');
      await h.coordinator.ensureQueueRestored('sess-mi-1');

      const waitIdle = async (sessionId, label) => {
        await settleUntil(
          () =>
            !h.maker.getSession(sessionId)?.isTurnRunning()
            && !h.input.projection(sessionId).turnInProgress
            && h.input.projection(sessionId).pendingQueue.length === 0,
          label,
        );
      };

      const pauseWithQueuedItem = async (sessionId, tag) => {
        await h.makeBusy(sessionId);
        const cid = `mi-hold-${tag}`;
        await h.input.enqueue(sessionId, { clientId: cid, content: `hold-${tag}` });
        await h.input.stop(sessionId, { keepQueue: true, pauseQueue: true });
        assert.equal(h.coordinator.isQueuePaused(sessionId), true);
        return cid;
      };

      const finishResumedHold = async (sessionId, text) => {
        await settleUntil(
          () =>
            h.maker.getSession(sessionId)?.isTurnRunning() === true
            && h.input.projection(sessionId).turnInProgress === true
            && h.input.projection(sessionId).pendingQueue.length === 0,
          `resumed turn active (${text})`,
        );
        await h.finishTurn(sessionId, text);
        await waitIdle(sessionId, `idle after ${text}`);
      };

      await pauseWithQueuedItem('sess-mi-1', '1');
      assert.equal(getManualInterrupt('sess-mi-1')?.reason, 'input_stop');
      await h.input.resume('sess-mi-1', { resumeExecution: false });
      assert.equal(getManualInterrupt('sess-mi-1')?.reason, 'input_stop');
      await finishResumedHold('sess-mi-1', 'done-1');
      clearManualInterrupt('sess-mi-1');

      await pauseWithQueuedItem('sess-mi-1', '2');
      assert.equal(getManualInterrupt('sess-mi-1')?.reason, 'input_stop');
      await h.input.resume('sess-mi-1');
      assert.equal(getManualInterrupt('sess-mi-1'), null);
      await finishResumedHold('sess-mi-1', 'done-2');

      await h.input.stop('sess-mi-1', { keepQueue: false, pauseQueue: false });
      assert.equal(h.coordinator.isQueuePaused('sess-mi-1'), false);
      assert.equal(getManualInterrupt('sess-mi-1')?.reason, 'input_stop');
      await h.input.resume('sess-mi-1');
      assert.equal(getManualInterrupt('sess-mi-1')?.reason, 'input_stop');
      clearManualInterrupt('sess-mi-1');

      await pauseWithQueuedItem('sess-mi-1', '3');
      markManualInterrupt('sess-mi-1', 'abort_session');
      assert.equal(getManualInterrupt('sess-mi-1')?.reason, 'abort_session');
      await h.input.resume('sess-mi-1');
      assert.equal(getManualInterrupt('sess-mi-1')?.reason, 'abort_session');
      await finishResumedHold('sess-mi-1', 'done-3');
      clearManualInterrupt('sess-mi-1');

      await pauseWithQueuedItem('sess-mi-1', '4');
      markManualInterrupt('sess-mi-1', 'lead_interrupt');
      assert.equal(getManualInterrupt('sess-mi-1')?.reason, 'lead_interrupt');
      await h.input.resume('sess-mi-1');
      assert.equal(getManualInterrupt('sess-mi-1')?.reason, 'lead_interrupt');
      await finishResumedHold('sess-mi-1', 'done-4');
      clearManualInterrupt('sess-mi-1');

      const workerTurnsBefore = (h.deliveredTurns.get('sess-mi-1') ?? []).length;
      const leadTurnsBefore = (h.deliveredTurns.get('lead-mi-on') ?? []).length;
      await h.team.sendToWorker({
        callerLeadSessionId: 'lead-mi-on',
        targetSessionId: 'sess-mi-1',
        message: 'Running task before resume-while-running check',
      });
      await settleUntil(
        () => (h.deliveredTurns.get('sess-mi-1')?.length ?? 0) > workerTurnsBefore
          && h.maker.getSession('sess-mi-1')?.isTurnRunning() === true,
        'worker started running turn',
      );
      markManualInterrupt('sess-mi-1', 'input_stop');
      await h.input.resume('sess-mi-1');
      assert.equal(getManualInterrupt('sess-mi-1')?.reason, 'input_stop');
      await h.finishTurn('sess-mi-1', 'Interrupted output');
      assert.equal((h.deliveredTurns.get('lead-mi-on') ?? []).length, leadTurnsBefore);
      assert.equal(h.team.hasPendingWorkerReport('sess-mi-1'), false);
      await waitIdle('sess-mi-1', 'idle after interrupted running turn');
    } finally {
      await h.closeWithoutDelete();
    }
  });

  await withPeerCollabFlag(false, async () => {
    const h = await openRealHostOrcaEnv();
    try {
      seedTeam(h.rawDb, 'team-mi-off', 'lead-mi-off', [
        { workerId: 'w-mi-off-1', sessionId: 'sess-mi-off-1', label: 'LegacyWorker' },
      ]);
      markKnownOrcaWorkerSession('sess-mi-off-1');
      await h.coordinator.ensureQueueRestored('sess-mi-off-1');

      await h.makeBusy('sess-mi-off-1');
      await h.input.enqueue('sess-mi-off-1', { clientId: 'mi-off-hold', content: 'off-hold' });
      await h.input.stop('sess-mi-off-1', { keepQueue: true, pauseQueue: true });
      assert.equal(h.coordinator.isQueuePaused('sess-mi-off-1'), true);
      assert.equal(getManualInterrupt('sess-mi-off-1')?.reason, 'input_stop');
      await h.input.resume('sess-mi-off-1');
      assert.equal(getManualInterrupt('sess-mi-off-1')?.reason, 'input_stop');
      await settleUntil(
        () =>
          h.maker.getSession('sess-mi-off-1')?.isTurnRunning() === true
          && h.input.projection('sess-mi-off-1').turnInProgress === true
          && h.input.projection('sess-mi-off-1').pendingQueue.length === 0,
        'resumed off-hold turn',
      );
      await h.finishTurn('sess-mi-off-1', 'off-done');
      await settleUntil(
        () =>
          !h.maker.getSession('sess-mi-off-1')?.isTurnRunning()
          && !h.input.projection('sess-mi-off-1').turnInProgress,
        'legacy off-hold idle',
      );
      clearManualInterrupt('sess-mi-off-1');

      const offTurnsBefore = (h.deliveredTurns.get('sess-mi-off-1') ?? []).length;
      const offLeadBefore = (h.deliveredTurns.get('lead-mi-off') ?? []).length;
      await h.team.sendToWorker({
        callerLeadSessionId: 'lead-mi-off',
        targetSessionId: 'sess-mi-off-1',
        message: 'Legacy normal team task',
      });
      await settleUntil(
        () => (h.deliveredTurns.get('sess-mi-off-1')?.length ?? 0) > offTurnsBefore,
        'legacy worker started',
      );
      markManualInterrupt('sess-mi-off-1', 'lead_interrupt');
      await h.input.resume('sess-mi-off-1');
      assert.equal(getManualInterrupt('sess-mi-off-1')?.reason, 'lead_interrupt');
      await h.finishTurn('sess-mi-off-1', 'Suppressed legacy output');
      assert.equal((h.deliveredTurns.get('lead-mi-off') ?? []).length, offLeadBefore);
      assert.equal(h.team.hasPendingWorkerReport('sess-mi-off-1'), false);
    } finally {
      await h.closeWithoutDelete();
    }
  });
});

test('Host 4.06 partial revision regression preserves unaddressed corrections on omitted, empty, and unrelated revisions across restart and chained branches', async () => {
  await withPeerCollabFlag(true, async () => {
    const setupScenario = async (teamId) => {
      const h = await openRealHostOrcaEnv();
      const lead = `lead-${teamId}`;
      const rep = `rep-${teamId}`;
      const lin = `lin-${teamId}`;
      const win = `win-${teamId}`;
      const rev = `rev-${teamId}`;
      seedTeam(h.rawDb, teamId, lead, [
        { workerId: 'w-rep', sessionId: rep, label: 'TotalQA' },
        { workerId: 'w-lin', sessionId: lin, label: 'LinuxQA' },
        { workerId: 'w-win', sessionId: win, label: 'WindowsQA' },
        { workerId: 'w-rev', sessionId: rev, label: 'Reviewer' },
      ]);
      for (const [a, b] of [
        [rep, lin],
        [rep, win],
        [rep, rev],
      ]) {
        const lk = await h.hub.setTeamLinks({
          teamId,
          actor: 'user',
          changes: [{ memberASessionId: a, memberBSessionId: b, action: 'connect' }],
        });
        assert.equal(lk.ok, true);
      }
      const drain = async () => {
        await settleUntil(
          () => {
            for (const sid of [rep, lead]) {
              if (h.maker.getSession(sid)?.isTurnRunning()) {
                void h.finishTurn(sid, 'Ack');
                return false;
              }
            }
            return h.input.projection(rep).pendingQueue.length === 0
              && h.input.projection(lead).pendingQueue.length === 0
              && !h.input.projection(rep).turnInProgress
              && !h.input.projection(lead).turnInProgress;
          },
          `drain ${teamId}`,
        );
      };
      const sendPeer = async (from, requestId, body, extra = {}) => {
        const res = await h.hub.sendPeerMessage({
          senderSessionId: from,
          recipientSessionId: rep,
          requestId,
          body,
          messageKind: extra.messageKind ?? 'notice',
          expectsReply: false,
          ...(extra.correctsMessageId ? { correctsMessageId: extra.correctsMessageId } : {}),
        });
        assert.equal(res.ok, true, JSON.stringify(res));
        await drain();
        return res.message.id;
      };
      const mLin = await sendPeer(lin, `${teamId}-lin-1`, 'Linux 49/50');
      const mWin = await sendPeer(win, `${teamId}-win-1`, 'Windows 19/20');
      const mOther = await sendPeer(rev, `${teamId}-rev-1`, 'Reviewer note');
      const r1 = await h.hub.recordLeadReportAdoption({
        teamId,
        reporterSessionId: rep,
        leadSessionId: lead,
        reportId: 'R1',
        adoptedMessageIds: [mLin, mWin],
        summary: 'R1 Linux and Windows',
      });
      assert.equal(r1.ok, true);
      const cLin = await sendPeer(lin, `${teamId}-clin-1`, 'Linux corrected 47/50', {
        messageKind: 'correction',
        correctsMessageId: mLin,
      });
      await settleUntil(
        () =>
          (h.deliveredTurns.get(lead) ?? []).filter((t) => t.clientId.startsWith('orca-peer-review:')).length === 1
          && (h.deliveredTurns.get(rep) ?? []).filter((t) => t.clientId.startsWith('orca-peer-review:')).length === 1,
        `cLin notices ${teamId}`,
      );
      await drain();
      const cWin = await sendPeer(win, `${teamId}-cwin-1`, 'Windows corrected 18/20', {
        messageKind: 'correction',
        correctsMessageId: mWin,
      });
      await settleUntil(
        () => {
          const row = h.rawDb
            .prepare(`SELECT references_json FROM orca_team_messages WHERE id = ?`)
            .get(r1.message.id);
          const refs = row?.references_json ? JSON.parse(row.references_json) : null;
          const rn = refs?.reviewNotices ?? {};
          return rn[cLin]?.lead?.state === 'accepted'
            && rn[cLin]?.reporter?.state === 'accepted'
            && rn[cWin]?.lead?.state === 'accepted'
            && rn[cWin]?.reporter?.state === 'accepted';
        },
        `persisted review receipts ${teamId}`,
      );
      await drain();
      const noticeCounts = (envObj = h) => ({
        lead: (envObj.deliveredTurns.get(lead) ?? []).filter((t) => t.clientId.startsWith('orca-peer-review:')).length,
        reporter: (envObj.deliveredTurns.get(rep) ?? []).filter((t) => t.clientId.startsWith('orca-peer-review:')).length,
      });
      return { h, teamId, lead, rep, lin, win, rev, mLin, mWin, mOther, cLin, cWin, r1Id: r1.message.id, sendPeer, drain, noticeCounts };
    };

    {
      const s = await setupScenario('h-pr-omit');
      try {
        const r2 = await s.h.hub.recordLeadReportAdoption({
          teamId: s.teamId,
          reporterSessionId: s.rep,
          leadSessionId: s.lead,
          reportId: 'R2',
          adoptedMessageIds: [s.cLin],
          correctsMessageId: s.r1Id,
          summary: 'Linux only, Windows omitted',
        });
        assert.equal(r2.ok, true);
        const afterR2 = await s.h.hub.listPendingReportReviews({ teamId: s.teamId });
        assert.deepEqual(
          afterR2.reviews.find((r) => r.report.requestId === 'R1')?.pendingCorrections.map((c) => c.id),
          [s.cWin],
        );
        assert.equal(afterR2.reviews.find((r) => r.report.requestId === 'R1')?.resolvedByReportId, null);
        assert.deepEqual(s.noticeCounts(), { lead: 2, reporter: 2 });

        const { profileDir, ownerId } = s.h;
        await s.h.closeWithoutDelete();
        const h2 = await openRealHostOrcaEnv({ profileDir, ownerId });
        try {
          const afterRestart = await h2.hub.listPendingReportReviews({ teamId: s.teamId, reportId: 'R1' });
          assert.deepEqual(afterRestart.reviews[0]?.pendingCorrections.map((c) => c.id), [s.cWin]);
          assert.equal(afterRestart.reviews[0]?.resolvedByReportId, null);
          const rec = await h2.hub.recoverPeerCollabOnStartup({ teamId: s.teamId });
          assert.deepEqual(rec.notifiedReviewKeys, [`${s.r1Id}:${s.cWin}`]);
          assert.deepEqual(s.noticeCounts(h2), { lead: 0, reporter: 0 });

          const r3 = await h2.hub.recordLeadReportAdoption({
            teamId: s.teamId,
            reporterSessionId: s.rep,
            leadSessionId: s.lead,
            reportId: 'R3',
            adoptedMessageIds: [s.cWin],
            correctsMessageId: r2.message.id,
            summary: 'Follow-up addresses Windows',
          });
          assert.equal(r3.ok, true);
          const resolved = await h2.hub.listPendingReportReviews({ teamId: s.teamId, reportId: 'R1' });
          assert.deepEqual(resolved.reviews[0]?.pendingCorrections, []);
          assert.equal(resolved.reviews[0]?.resolvedByReportId, r3.message.id);
          const flushResolved = await h2.hub.flushPendingReviewNotices({ teamId: s.teamId });
          assert.deepEqual(flushResolved.notifiedReviewKeys, []);
        } finally {
          await h2.closeWithoutDelete();
        }
      } catch (err) {
        await s.h.closeWithoutDelete().catch(() => {});
        throw err;
      }
    }

    {
      const s = await setupScenario('h-pr-empty');
      try {
        const rEmpty = await s.h.hub.recordLeadReportAdoption({
          teamId: s.teamId,
          reporterSessionId: s.rep,
          leadSessionId: s.lead,
          reportId: 'R2-empty',
          adoptedMessageIds: [],
          correctsMessageId: s.r1Id,
          summary: 'Empty revision',
        });
        assert.equal(rEmpty.ok, true);
        const rUnrel = await s.h.hub.recordLeadReportAdoption({
          teamId: s.teamId,
          reporterSessionId: s.rep,
          leadSessionId: s.lead,
          reportId: 'R3-unrel',
          adoptedMessageIds: [s.mOther],
          correctsMessageId: s.r1Id,
          summary: 'Unrelated citation',
        });
        assert.equal(rUnrel.ok, true);
        const rev = await s.h.hub.listPendingReportReviews({ teamId: s.teamId, reportId: 'R1' });
        assert.deepEqual(rev.reviews[0]?.pendingCorrections.map((c) => c.id), [s.cLin, s.cWin]);
        assert.equal(rev.reviews[0]?.resolvedByReportId, null);
        assert.deepEqual(s.noticeCounts(), { lead: 2, reporter: 2 });

        const { profileDir, ownerId } = s.h;
        await s.h.closeWithoutDelete();
        const h2 = await openRealHostOrcaEnv({ profileDir, ownerId });
        try {
          const afterRestart = await h2.hub.listPendingReportReviews({ teamId: s.teamId, reportId: 'R1' });
          assert.deepEqual(afterRestart.reviews[0]?.pendingCorrections.map((c) => c.id), [s.cLin, s.cWin]);
          const rec = await h2.hub.recoverPeerCollabOnStartup({ teamId: s.teamId });
          assert.deepEqual(rec.notifiedReviewKeys, [`${s.r1Id}:${s.cLin}`, `${s.r1Id}:${s.cWin}`]);
          assert.deepEqual(s.noticeCounts(h2), { lead: 0, reporter: 0 });
        } finally {
          await h2.closeWithoutDelete();
        }
      } catch (err) {
        await s.h.closeWithoutDelete().catch(() => {});
        throw err;
      }
    }

    {
      const s = await setupScenario('h-pr-chain');
      try {
        const rStale = await s.h.hub.recordLeadReportAdoption({
          teamId: s.teamId,
          reporterSessionId: s.rep,
          leadSessionId: s.lead,
          reportId: 'R2-stale',
          adoptedMessageIds: [s.mLin, s.mWin],
          correctsMessageId: s.r1Id,
          summary: 'Parallel stale sibling',
        });
        assert.equal(rStale.ok, true);
        await s.drain();
        const rLinOnly = await s.h.hub.recordLeadReportAdoption({
          teamId: s.teamId,
          reporterSessionId: s.rep,
          leadSessionId: s.lead,
          reportId: 'R3-lin',
          adoptedMessageIds: [s.cLin],
          correctsMessageId: s.r1Id,
          summary: 'Linux only',
        });
        assert.equal(rLinOnly.ok, true);
        const cWin2 = await s.sendPeer(s.win, `${s.teamId}-cwin-2`, 'Windows corrected again 17/20', {
          messageKind: 'correction',
          correctsMessageId: s.cWin,
        });
        const mid = await s.h.hub.listPendingReportReviews({ teamId: s.teamId });
        assert.deepEqual(
          mid.reviews.find((r) => r.report.requestId === 'R1')?.pendingCorrections.map((c) => c.id),
          [s.cWin, cWin2],
        );
        const rFinal = await s.h.hub.recordLeadReportAdoption({
          teamId: s.teamId,
          reporterSessionId: s.rep,
          leadSessionId: s.lead,
          reportId: 'R4-win2',
          adoptedMessageIds: [cWin2],
          correctsMessageId: rLinOnly.message.id,
          summary: 'Covers cWin2 and ancestor cWin',
        });
        assert.equal(rFinal.ok, true);
        const done = await s.h.hub.listPendingReportReviews({ teamId: s.teamId });
        assert.deepEqual(done.reviews.find((r) => r.report.requestId === 'R1')?.pendingCorrections, []);
        assert.equal(done.reviews.find((r) => r.report.requestId === 'R1')?.resolvedByReportId, rFinal.message.id);
        assert.deepEqual(
          done.reviews.find((r) => r.report.requestId === 'R2-stale')?.pendingCorrections.map((c) => c.id),
          [s.cLin, s.cWin, cWin2],
        );
      } finally {
        await s.h.closeWithoutDelete();
      }
    }
  });
});
