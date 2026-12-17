import { settlementProbe } from './private-review-settlement.js';
import type { ReviewStartTransaction } from '../../../desktop/src/main/localDb/worker/opHandlers/reviewStartReceiptTx.js';
import Database from 'better-sqlite3';
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { Maker, type AgentEvent, type BaseAgent } from '@cindy/maker-core';
import { createPrivateReviewRun, reconcilePrivateReview } from '../agent/private-review-run.js';
import { hostSessionRowPorts } from '../assembly/maker-session-lifecycle.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { openOwnerDatabase, type OpenedOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { writeMessageRow } from '../../../desktop/src/main/localDb/messageWrite.js';
import { patchMessageAgentMetaWithResultRow, writeMessageContentRow } from '../../../desktop/src/main/localDb/messageMutations.js';
import { setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.js';
import { setSessionOpeningModelAdmission } from '../../../desktop/src/main/localDb/sessionOpening.js';
import { createReviewTransferGrants } from '../../../desktop/src/main/reviewer/reviewTransferGrant.js';
import { registerReviewStartHandler, type PreparedReviewRun } from '../../../desktop/src/main/maker-ipc/reviewStartHandler.js';
import { tryAcquireReviewSourceLease, releaseReviewSourceLease, readPersistedReviewSourceLease } from '../../../desktop/src/main/reviewer/reviewSourceLease.js';
import { startReviewOwnerLiveness } from '../../../desktop/src/main/reviewer/reviewOwnerLiveness.js';
import { hasReviewOwnerProcessEnded } from '../../../desktop/src/main/reviewer/reviewRunRecovery.js';
import type { IpcHandler } from '../../../desktop/src/main/maker-ipc/ipcHandlerRegistry.js';

const [profile, mode, source, operationId, pause, instanceId, ...exitedInstances] = process.argv.slice(2);
const owner = { dataOwnerId: 'review-test', ownerGeneration: 1 };
async function checkpoint(point: string) {
  if (point !== pause) return;
  const resumed = once(process, 'message');
  process.send!({ paused: point });
  await resumed;
}
async function main() {
  if (mode === 'grant') {
    const grants = createReviewTransferGrants(() => owner);
    const binding = grants.confirm('physical', source);
    grants.bind(binding, 'child');
    process.send!({ ready: binding });
    process.on('message', (msg: { op: string; original?: typeof binding; child?: string }) => {
      if (msg.op === 'switch' || msg.op === 'roundtrip') {
        owner.ownerGeneration++;
        owner.dataOwnerId = 'another-owner';
        if (msg.op === 'roundtrip') { owner.ownerGeneration++; owner.dataOwnerId = 'review-test'; }
      }
      if (msg.op === 'forget') grants.forget(binding.operationId);
      if (msg.op === 'retire') grants.retire();
      process.send!({ granted: msg.op === 'use' && grants.consume(msg.original ?? binding, msg.child ?? 'child') });
    });
    return;
  }
  configureHostOwner({ userDataDir: profile, ownerId: owner.dataOwnerId });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: owner.dataOwnerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  try {
    await runParticipant(opened);
  } finally {
    opened.db.close();
  }
}
async function runParticipant(opened: OpenedOwnerDatabase) {
  const sqlite = opened.db;
  const db = createDbClientForHandle({ db: sqlite, drizzle: opened.drizzle });
  const probe = mode === 'settlement' ? settlementProbe(pause, sqlite, operationId) : undefined;
  let admissionOwner = owner;
  let held = false;
  const write = db.tx.bind(db);
  const abort = new AbortController();
  let replaced = false;
  let busyOnce = pause.startsWith('busy-');
  let replacement = false;
  const released = Promise.withResolvers<void>();
  db.tx = (async (...args: Parameters<typeof db.tx>) => {
    const command = args[1] as { action?: string; command?: { step: string } };
    if (args[0] === 'reviewStart.receipt') probe?.beforeReceipt(args[1] as ReviewStartTransaction);
    if (pause === 'replaced-at-commit' && command.command?.step === 'finish') replaced = true;
    if (busyOnce && command.command?.step === 'finish') {
      busyOnce = false;
      const locker = new Database(sqlite.name);
      try {
        locker.exec('BEGIN IMMEDIATE');
        sqlite.pragma('busy_timeout=30');
        return await write(...args);
      } finally {
        locker.close();
      }
    }
    if (pause.startsWith('busy-replace') && command.command?.step === 'interrupt' && !replacement) {
      const original = maker.getSession(childId);
      if (original) await maker.closeSessionIfCurrent(original, 'runtime-refresh');
      replacement = true;
      const next = await maker.createSession({ ...opts, parentSessionId: source });
      if (maker.getSession(childId) !== next) throw new Error('Replacement was not registered');
      if (pause === 'busy-replace-closed') {
        await maker.closeSessionIfCurrent(next, 'runtime-refresh');
        if (maker.getSession(childId)) throw new Error('Replacement has not closed');
      }
    }
    const out = await write(...args);
    if (args[0] === 'reviewStart.receipt' && out) {
      const step = command.command?.step ?? command.action;
      if (step === 'reserveNew') probe?.reserve();
      if (step === 'release' || step === 'interrupt') released.resolve();
      if (step === 'createCard' && pause === 'cancel-before') abort.abort(new Error('window left'));
      if (step === 'accept' && pause === 'cancel-after') abort.abort(new Error('window left'));
      if (step === 'link' && pause === 'replaced') replaced = true;
      await checkpoint(step ?? '');
    }
    return out;
  }) as typeof db.tx;
  setCurrentDbClient(db, owner.dataOwnerId);
  setSessionOpeningModelAdmission(async body => body);
  if (mode === 'window') return (await import('./window-review-host.js')).serveReviewWindow(profile, source, opened, db);
  if (mode === 'seed') {
    sqlite.prepare('INSERT INTO sessions (id,created_at,updated_at) VALUES (?,1,1)').run(source);
    process.send!({ file: sqlite.name });
    return;
  }
  const childId = 'child-' + operationId;
  const reviewerKind = operationId === 'claude-code' ? 'claude-code' as const : 'pi' as const;
  const terminal = Promise.withResolvers<AgentEvent>();
  const closed = Promise.withResolvers<void>();
  const closeEntered = Promise.withResolvers<void>();
  const logEvent = (event: string) => appendFileSync(path.join(profile,'received'), operationId + ' ' + event + '\n');
  const processOwner = { instanceId, processId: process.pid, liveness: (await startReviewOwnerLiveness()).identity };
  const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
  const maker = new Maker({ logger, storage: new OwnerSessionStorage({ db: () => db }), agents: { [reviewerKind]: {
    kind: reviewerKind, capabilities: {},
    async startSession(opts: { reviewMode?: boolean; permissionMode?: string; makerMemoryEnabled?: boolean }) {
      if (!opts.reviewMode || opts.permissionMode !== 'ask' || opts.makerMemoryEnabled !== false) throw new Error('unsafe reviewer options');
      await checkpoint('inserted');
      return { id: childId + '-native', agentKind: reviewerKind, model: 'fixture', setInteractionResolver() {},
        isTurnRunning: () => false, async close() {
          closeEntered.resolve();
          if (pause === 'hold-terminal-closing') await once(process, 'message');
          closed.resolve();
        },
        async *events() { if (replacement) await new Promise(() => {}); yield await terminal.promise; await closed.promise; },
        async send() {
          logEvent('prompt');
          await checkpoint('received');
          terminal.resolve({ type: 'done', data: {} } as AgentEvent);
        } };
    },
  } as unknown as BaseAgent } });
  const runtime = { ...hostSessionRowPorts(), getAgentGraph: () => ({ maker, hasEngine: () => true }),
    serverDeps: { async createSession() { throw new Error('public create called'); } },
    isPiSelectionInvalid: () => false, assertProviderExecutionSupported() {}, async admitLocalRoute() {} };
  let holdGeneration = 0;
  const ports = { processOwner, isRetiredAndDrained: (id: string) => exitedInstances.includes(id), userDataDir: profile, runtime, currentSession: (id: string) => replaced ? undefined : maker.getSession(id),
    admission: { readOwnerStamp: () => admissionOwner, isOwnerBoundaryPending: () => false, profileHoldGeneration: () => holdGeneration,
      assertWritable() { if (held || probe?.held) throw Object.assign(new Error('Profile held'), { code: 'PRECONDITION_FAILED' }); } },
    readResult: async () => {
      probe?.readResult();
      if (pause.startsWith('hold-terminal') || pause === 'released-hold') holdGeneration += 2;
      held = pause.startsWith('hold-terminal-');
      if (pause === 'switch-owner') admissionOwner = { dataOwnerId: 'new-account', ownerGeneration: 2 };
      if (probe && pause === 'replace-database') setCurrentDbClient({ ...db, tx: probe.foreignTransaction }, owner.dataOwnerId);
      if (pause === 'replaced-at-publish') replaced = true;
      return 'Finding in the fixture\n<review-findings count="1"/>';
    }, drain: async () => {}, warn(message: string, fields: unknown) { probe?.warn(); console.error(message, fields); } };
  if (mode === 'recover') {
    const row = await reconcilePrivateReview(ports, owner, source, operationId);
    process.send!({ phase: row?.phase, token: row?.holderToken });
    return;
  }
  const opts = { id: childId, agentKind: reviewerKind, workingDir: profile, workspaceKind: 'project' as const,
    title: 'Named review', fastMode: true, model: 'fixture', reviewMode: true as const, permissionMode: 'ask' as const, makerMemoryEnabled: false };
  const prepare = async (): Promise<PreparedReviewRun> => ({
    prompt: 'review the fixture', sourceAgentKind: 'pi', targetKind: 'task',
    prepareLaunch: async () => { await checkpoint('card-created'); return { message: { type: 'user', content: 'review the fixture' },
      reviewerCreateOpts: opts, verifyBeforeStart: async () => null, verifyBeforePublish: async () => pause === 'stale' ? { code: 'artifact-changed', message: 'fixture changed' } : null }; },
  });
  if (mode === 'host' || mode === 'observe' || probe) {
    const run = createPrivateReviewRun(ports, { sourceSessionId: source, operationId, childId, owner, prepare,
      ...(pause === 'transfer' && { async deliver(_input: unknown, check: () => void) {
        check();
        logEvent('delivery');
        return 'delivered' as const;
      } }),
      assertSource() { if (pause === 'unauthorized') throw new Error('source denied'); }, basis: { version: 1, source } }, abort.signal);
    if (pause === 'owner') owner.ownerGeneration += 2;
    if (pause === 'hold') holdGeneration += 2;
    const observed = await run.start().catch(error => {
      if ((pause.startsWith('hold-terminal') || probe) && error.code === 'PRECONDITION_FAILED') return;
      if (pause === 'switch-owner' && error.code === 'OWNER_CHANGED') return;
      if (pause === 'replace-database' && error.message === 'Review database replaced') return;
      throw error;
    });
    if (probe) {
      if (pause !== 'reserved-hold') await closed.promise;
      await probe.observe();
      return;
    }
    if (pause.startsWith('hold-terminal')) {
      await closeEntered.promise;
      if (pause === 'hold-terminal-archived' || pause === 'hold-terminal-closing') await db.tx('sessions.setStatus', { sessionIds: [childId], status: 'archived', closeSharedTasks: true });
      if (pause === 'hold-terminal-deleted') sqlite.prepare("UPDATE sessions SET status='deleted' WHERE id=?").run(childId);
      if (pause === 'hold-terminal-missing') sqlite.prepare('DELETE FROM sessions WHERE id=?').run(childId);
      held = false;
      await reconcilePrivateReview(ports, owner, source, operationId);
      if (pause === 'hold-terminal-closing') process.send!({ settled: true });
    }
    if (mode === 'observe') { process.send!({ phase: observed && observed.phase }); return; }
  } else {
    let start!: IpcHandler;
    registerReviewStartHandler({ handle(_, handler) { start = handler; } }, {
      assertCaller() {}, captureSourceAccessGuard: () => async () => {}, async waitUntilReady() {
        const lease = (await readPersistedReviewSourceLease(db, source))?.lease;
        if (lease && await hasReviewOwnerProcessEnded(lease.owner, processOwner))
          await releaseReviewSourceLease(db, { sourceSessionId: source, runId: lease.runId, owner: lease.owner });
      },
      createRunId: () => operationId, createReviewerSessionId: () => childId, owner: processOwner, now: Date.now, prepareRun: prepare,
      acquireSourceLease: args => tryAcquireReviewSourceLease(db, args),
      async releaseSourceLease(args) { await releaseReviewSourceLease(db, args); },
      async createSourceCard({ sourceCardClientId, meta }) {
        await writeMessageRow(db, source, { clientId: sourceCardClientId, role: 'assistant', content: '', agentKind: 'pi', agentMeta: { reviewRun: meta } });
      },
      async updateSourceCard(card) {
        await writeMessageContentRow(db, source, card.sourceCardClientId, card.result);
        await patchMessageAgentMetaWithResultRow(db, source, card.sourceCardClientId, { reviewRun: card.meta });
      },
      async publishReviewerLink(card) { await patchMessageAgentMetaWithResultRow(db, source, card.sourceCardClientId, { reviewRun: card.meta }); },
      startReviewer: o => maker.createSession({ ...o, parentSessionId: source }),
      markReviewerStarted: async () => {}, broadcastReviewerCreated() {}, drainPersistQueue: ports.drain, readReviewerResult: ports.readResult,
      async persistReviewerPrompt({ prompt }) {
        await writeMessageRow(db, childId, { clientId: 'review-prompt:' + operationId, role: 'user', content: prompt, agentKind: 'pi' });
      },
      async closeReviewer() { const r = maker.getSession(childId); if (r) await maker.closeSessionIfCurrent(r,'runtime-refresh'); },
      warn: ports.warn,
    });
    await start(undefined, { sourceSessionId: source });
  }
  if (pause === 'replaced-at-commit' || pause.startsWith('busy-')) {
    process.channel!.ref();
    await released.promise;
    process.channel!.unref();
  }
  await closed.promise;
  process.send!({ done: operationId });
}
main().then(() => { if (mode !== 'grant' && process.connected) process.disconnect!(); }, error => {
  process.send!({ error: String(error), cause: String(error.cause) }); process.disconnect!();
});
