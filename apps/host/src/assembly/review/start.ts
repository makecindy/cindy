import { randomUUID, createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { and, desc, eq, isNotNull, isNull } from 'drizzle-orm';
import type { Session } from '@cindy/maker-core';
import { requireArtifact, sameArtifactScope, type ReviewArtifactScope } from '@cindy/maker-shared/review-artifact-transfer';
import { messageToCamel } from '../../../../desktop/src/main/localDb/mapper.js';
import { MESSAGE_METADATA_REFRESH } from '../../events.mjs';
import { messages, reviewStartReceipts } from '../../../../desktop/src/main/localDb/schema.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { visibleMessageText } from '../../../../desktop/src/main/localDb/conversationSearch.pure.js';
import { getLiveReviewOwner } from '../../../../desktop/src/main/reviewer/reviewOwnerLiveness.js';
import { buildReviewFollowUpMessage } from '../../../../desktop/src/main/reviewer/reviewFollowUp.js';
import { captureHostTaskWriteAdmission } from '../../agent/provisional-session-commit.js';
import { createPrivateReviewRun, reconcilePrivateReview, type PrivateReviewPorts } from '../../agent/private-review-run.js';
import { deliverLiveReview } from '../../agent/review-live-delivery.js';
import type { HostAssemblyContext } from '../context.js';
import type { HostIpcBinding } from '../../ipc-bindings/index.js';
import { createHostReviewEvidence } from './evidence.js';
import { openReviewArtifactAssembly } from './artifactAssembly.js';
import { prepareHostReview, readReviewSource } from './prepare.js';

declare module '../family-ports.js' {
  interface HostFamilySources {
    reviewStart: { queue: Parameters<typeof deliverLiveReview>[0] & { drainHistories(): Promise<void> };
      session(id: string): Session | undefined; send: NonNullable<PrivateReviewPorts['sendReviewer']>;
      window(peer: string, request: Record<string, unknown>, signal: AbortSignal): Promise<unknown>; warn: PrivateReviewPorts['warn'] };
  }
}
type Transfer = { digest: string; scope: ReviewArtifactScope; child: string; ticket: string; chunks: ReturnType<typeof openReviewArtifactAssembly>;
  close(): void };
const dbIds = new WeakMap<object, string>();
const instanceIds = new WeakMap<Session, string>();
function liveSourceStamp(session: Session | undefined) {
  if (!session?.sdkSessionId || session.sdkSessionId === '<pending>' || session.agentKind !== 'codex' || session.remoteHostId || session.agentDeviceId) return null;
  const id = instanceIds.get(session) ?? randomUUID();
  instanceIds.set(session, id);
  return id + '/' + session.sdkSessionId;
}

export function bindHostReview(ctx: HostAssemblyContext): HostIpcBinding {
  const transfers = new Map<string, Transfer>();
  const evidence = createHostReviewEvidence({ getWorktree: () => ctx.gitReview.getWorktree() });
  return async ([arg], caller) => {
    const data = arg as Record<string, unknown>;
    const snapshot = getCurrentDbClientSnapshot();
    const check = captureHostTaskWriteAdmission(ctx.localDbAdmission, { owner: caller.owner });
    const checkDatabase = () => { check(); requireArtifact(snapshot === getCurrentDbClientSnapshot()); };
    const entering = () => { caller.signal.throwIfAborted(); caller.assertCallerAuthorized?.(); checkDatabase(); };
    entering();
    requireArtifact(snapshot && snapshot.userId === caller.owner.dataOwnerId && caller.callerDocument &&
      typeof data?.source === 'string' && data.source.length <= 512);
    const source = data.source;
    const original = ctx.reviewStart.session(source);
    const liveStamp = liveSourceStamp(original);
    const identity = dbIds.get(snapshot) ?? randomUUID();
    dbIds.set(snapshot, identity);
    const row = await readReviewSource(source);
    entering();
    const directoryId = () => {
      const root = realpathSync(row.workingDir!);
      const stat = statSync(root, { bigint: true });
      requireArtifact(stat.isDirectory() && stat.ino !== 0n);
      return createHash('sha256').update(JSON.stringify([identity, ctx.profileHoldGeneration(), root, String(stat.dev), String(stat.ino)])).digest('hex');
    };
    const databaseId = directoryId();
    const sameSource = () => { checkDatabase(); requireArtifact(databaseId === directoryId()); };
    if (data.step === 'describe') return { databaseId, workingDir: row.workingDir, sourceStamp: liveStamp };
    requireArtifact(databaseId === data.databaseId);
    if (data.step === 'resolve') {
      requireArtifact(typeof data.path === 'string' && data.path.length <= 65536);
      const raw = data.path;
      return evidence.withEvidence(caller, source, reader => reader.resolveReviewArtifactPath(raw, row.workingDir!));
    }
    const scope = data.scope as ReviewArtifactScope;
    const { child, ticket, peer } = data;
    requireArtifact(scope && scope.sourceId === source && scope.documentId === caller.callerDocument && scope.databaseId === databaseId &&
      scope.ownerId === snapshot.userId && scope.generation === caller.owner.ownerGeneration && typeof child === 'string' && typeof ticket === 'string' && typeof peer === 'string');
    const id = scope.operationId;
    const db = snapshot.client.drizzle;
    let refresh = 0;
    const ports: PrivateReviewPorts = { admission: ctx.localDbAdmission, userDataDir: ctx.profileDir, runtime: ctx.runtimeCreatePorts(),
      processOwner: await getLiveReviewOwner(), currentSession: ctx.reviewStart.session, drain: () => ctx.reviewStart.queue.drainHistories(), warn: ctx.reviewStart.warn,
      sendReviewer: ctx.reviewStart.send, changed(sessionId) {
        if (sessionId !== source) return;
        const revision = ++refresh;
        void db.select().from(messages).where(and(eq(messages.sessionId, source), eq(messages.clientId, 'host-review-card:' + id)))
          .limit(1).then(([row]) => {
            checkDatabase();
            if (row && revision === refresh) ctx.publish({ type: 'message_created', sessionAction: true, sessionId, messageId: row.id, message: messageToCamel(row),
              ownerStamp: caller.owner, [MESSAGE_METADATA_REFRESH]: true });
          }).catch(() => ports.warn('Review card refresh unavailable', {}));
      },
      async readResult(childId) {
        checkDatabase();
        const rows = await db.select({ content: messages.content }).from(messages)
          .where(and(eq(messages.sessionId, childId), eq(messages.role, 'assistant'), isNull(messages.rewindAt)))
          .orderBy(desc(messages.createdAt), desc(messages.id)).limit(8);
        checkDatabase(); return rows.map(r => visibleMessageText('assistant', r.content)).find(Boolean) ?? '';
      } };
    const reply = (receipt: Awaited<ReturnType<typeof reconcilePrivateReview>>) => {
      requireArtifact(receipt?.operationId === id && receipt.childId === child && receipt.phase !== 'reserved');
      return { ok: true, runId: id, reviewerSessionId: child };
    };
    if (data.step === 'observe') return reply(await reconcilePrivateReview(ports, caller.owner, source, id));
    const wire = () => {
      requireArtifact(typeof data.wire === 'string' && data.wire.length <= 1024 * 1024);
      return Buffer.from(data.wire, 'base64');
    };
    if (data.step === 'manifest') {
      requireArtifact(!transfers.has(id) && transfers.size < 16 && typeof data.digest === 'string');
      const lifetime = new AbortController();
      const chunks = openReviewArtifactAssembly(scope, sameSource, lifetime.signal, wire(), data.digest);
      const close = () => { clearTimeout(timer); lifetime.abort(); transfers.delete(id); };
      const timer = setTimeout(close, 120_000);
      timer.unref();
      transfers.set(id, { digest: data.digest, scope, child, ticket, chunks, close });
      return true;
    }
    const transfer = transfers.get(id);
    requireArtifact(transfer && transfer.child === child && transfer.ticket === ticket && sameArtifactScope(transfer.scope, scope));
    if (data.step === 'chunk') { transfer.chunks.append(scope, wire()); return true; }
    requireArtifact(data.step === 'start' && (data.focus === undefined || typeof data.focus === 'string' && data.focus.length <= 4000));
    const files = transfer.chunks.finish(scope);
    transfer.close();
    const window = (method: string, signal: AbortSignal, payload?: unknown) => ctx.reviewStart.window(peer, {
      method: 'review.' + method, ticket, operation: id, child, payload }, signal);
    const proof = [transfer.digest, data.focus ?? null, data.sourceStamp];
    requireArtifact(await window('verify', caller.signal, proof) === true);
    entering();
    const basis = { version: 1 as const, scope, materials: files.map(({ digest, kind, label }) => ({ digest, kind, label })) };
    const focus = data.focus;
    const prepared = await evidence.withEvidence({ ...caller, signal: new AbortController().signal }, source,
      (reader, authorizeWorkspace) => prepareHostReview(source, child, focus, files, reader, ports, sameSource,
        (method, payload) => window(method, caller.signal, payload), basis, authorizeWorkspace));
    let claimed = false;
    try {
      entering();
      const pending = await db.select({ id: reviewStartReceipts.operationId }).from(reviewStartReceipts)
        .where(and(eq(reviewStartReceipts.sourceSessionId, source), isNotNull(reviewStartReceipts.holderToken)));
      for (const r of pending) { entering(); await reconcilePrivateReview(ports, caller.owner, source, r.id); }
      entering();
      const run = createPrivateReviewRun(ports, { sourceSessionId: source, operationId: id, childId: child, owner: caller.owner,
        basis, assertSource: sameSource, prepare: async () => { claimed = true; return prepared; },
        releaseGrant() {
          if (data.sourceStamp) void window('release', AbortSignal.timeout(5000)).catch(() => undefined);
        },
        async deliver(input, check) {
          const current = () => original && ctx.reviewStart.session(source) === original && liveStamp &&
            data.sourceStamp === liveStamp && liveSourceStamp(original) === liveStamp;
          if (!original || !current() || !await window('verify', AbortSignal.timeout(5000), proof).catch(() => false)) return 'not-sent';
          return deliverLiveReview(ctx.reviewStart.queue, { session: original, message: buildReviewFollowUpMessage(input.result, input.replyLanguage),
            signal: new AbortController().signal, assertCurrent: () => { check(); requireArtifact(current()); },
            consume: async signal => { const result = await window('consume', signal); return result === 'consumed' || result === 'never-granted' ? result : 'unknown'; } });
        } }, caller.signal);
      return reply(await run.start());
    } finally { if (!claimed) await prepared.cleanup?.(); }
  };
}
