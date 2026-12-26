import { matchEngineKind, type Maker, type RewindCommitOptions, type Session } from '@cindy/maker-core';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { isDeepStrictEqual } from 'node:util';
import type Database from 'better-sqlite3';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { parseClaudeAgentMeta } from '../../../../desktop/src/main/maker-orchestration/claudeTranscriptAnchors.js';
import {
  isCodexNativeThreadStart, resolveCodexForkEventTimestamp, resolveCodexTurnAnchor, type CodexNativeBoundaryRow,
} from '../../../../desktop/src/main/maker-orchestration/fork.js';
import { requireString, throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DomainAdmissionLease } from '../../assembly/domain-admission.js';
import { bindSessionHistoryRestore } from '../../assembly/session-history-restore.js';
import type { RestoreWorkspace } from '../wave4/restoreWorkspace.js';
import { physicalHistoryDirectory } from '../history-write-isolation.js';

export interface RewindSources {
  admission(): (DomainAdmissionLease & { assertDeliveryCurrent?(): void }) | null;
  getMaker(): Pick<Maker, 'getSession'> | null;
  readOwner(): HostIpcOwnerStamp | null;
  isDocumentCurrent(document: string): boolean;
  holdGeneration(): number;
  assertWritable(session: Session): void;
  drain(session: Session): Promise<void>;
  publish(session: Session, ids: string[], beforeDelivery: () => void): Promise<void>;
  restoreWorkspace?: RestoreWorkspace | ((session: Session, targetClientId: string, beforeWrite: () => void) => Promise<void>);
}

type Anchor = { id: string; sdk: string | null; createdAt: number; agentMeta: string | null; clear: number | null };
type NativePlan = { user: string; prior: string; options?: RewindCommitOptions };

function unsupported(): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', 'This rewind requires a guarded local engine and a supported history boundary');
}

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Rewind target or writer changed');
}

function readAnchor(db: Database.Database, session: Session, clientId: string): Anchor {
  const row = db.prepare(`SELECT m.id, s.sdk_session_id AS sdk, m.created_at AS createdAt, m.agent_meta AS agentMeta, s.cleared_at AS clear
    FROM sessions s JOIN messages m ON m.session_id = s.id
    WHERE s.id = ? AND m.client_id = ? AND m.role = 'user' AND s.agent_kind = ?
      AND s.working_dir = ? AND s.agent_device_id IS NULL AND s.remote_host_id IS NULL`)
    .get(session.id, clientId, session.agentKind === 'claude-code' ? 'cc' : session.agentKind, session.workDir) as Anchor | undefined;
  if (!row) throwIpcError('NOT_FOUND', 'Local rewind target unavailable');
  return row;
}

function nativePlan(db: Database.Database, session: Session, anchor: Anchor, files: boolean): NativePlan {
  const rows = db.prepare(`SELECT id, role,
    CASE WHEN role = 'agent_switch' OR (role = 'assistant' AND ? = 'codex') THEN content ELSE '' END AS content,
    agent_meta AS agentMeta, created_at AS createdAt
    FROM messages WHERE session_id = ? AND created_at > ? AND (rewind_at IS NULL OR role = 'context_rebuild')
    AND role IN ('user','assistant','tool_use','tool_result','thinking','agent_switch','context_rebuild')
    ORDER BY created_at, rowid`).all(session.agentKind, session.id, anchor.clear ?? -1) as (CodexNativeBoundaryRow & { id: string })[];
  const index = rows.findIndex(row => row.id === anchor.id);
  if (index < 0) return changed();
  const tail = rows.slice(index);
  if (tail.some(row => row.role === 'agent_switch' || row.role === 'context_rebuild')) return unsupported();
  const turns = tail.filter(row => row.role === 'user');
  if (turns.some(row => row.agentMeta && JSON.parse(row.agentMeta)?.queuedBatchHeadClientId)) return unsupported();
  const before = rows.slice(0, index);
  const tailTurnsToDrop = turns.length;
  return matchEngineKind<NativePlan>(session.agentKind, {
    acp: unsupported,
    pi: () => ({ user: '', prior: '', options: { tailTurnsToDrop } }),
    codex: () => {
      const lastTurnId = resolveCodexTurnAnchor(before, session.sdkSessionId);
      const forkAtTimestampMs = lastTurnId ? undefined : resolveCodexForkEventTimestamp(before);
      const rewindsToNativeThreadStart = !lastTurnId && forkAtTimestampMs === undefined &&
        isCodexNativeThreadStart(before, session.sdkSessionId);
      return { user: '', prior: '', options: { tailTurnsToDrop, lastTurnId, forkAtTimestampMs, rewindsToNativeThreadStart } };
    },
    'claude-code': () => {
      const meta = parseClaudeAgentMeta(anchor.agentMeta);
      if (!files || !meta.uuid || (meta.sdkSessionId && meta.sdkSessionId !== session.sdkSessionId)) return unsupported();
      for (const row of before.reverse()) {
        if (row.role === 'agent_switch' || row.role === 'context_rebuild') break;
        if (row.role !== 'assistant') continue;
        const prior = parseClaudeAgentMeta(row.agentMeta);
        if (!prior.uuid || prior.parentUuid) continue;
        if (meta.transcriptParentUuid && prior.uuid !== meta.transcriptParentUuid) return unsupported();
        return { user: meta.uuid, prior: prior.uuid };
      }
      return unsupported();
    },
  });
}

export function bindRewindCommitSource(ports: RewindSources) {
  return async function commit(args: readonly unknown[], ctx: HostIpcHandlerContext) {
    const id = requireString(args[0], 'sessionId');
    const clientId = requireString(args[1], 'clientId');
    const options = args[2] as { allowFileRestore?: boolean; requireLatestUser?: boolean; workspaceRevision?: unknown } | undefined;
    if (options?.allowFileRestore !== undefined && typeof options.allowFileRestore !== 'boolean')
      throwIpcError('INVALID_PARAMS', 'allowFileRestore must be a boolean');
    const files = options?.allowFileRestore !== false;
    const lease = ports.admission();
    const owner = { ...ctx.owner };
    const document = ctx.callerDocument;
    const maker = ports.getMaker();
    const snapshot = getCurrentDbClientSnapshot();
    if (!owner?.dataOwnerId || !matchesHostIpcOwnerStamp(ports.readOwner(), owner) || snapshot?.userId !== owner.dataOwnerId)
      throwIpcError('OWNER_CHANGED', 'Rewind belongs to another account');
    if (!document || !lease || !maker || !snapshot.client.withMemberDatabase) return unsupported();
    const original = maker.getSession(id);
    if (!original?.supportsGuardedRewind || original.id !== id) return unsupported();
    const restore = files && original.agentKind !== 'claude-code';
    const workspace = ports.restoreWorkspace;
    if (restore && !workspace) return unsupported();
    const hold = ports.holdGeneration();
    const assertRecipient = () => {
      ctx.signal.throwIfAborted();
      ctx.assertCallerAuthorized?.();
      if (ctx.callerDocument !== document || !ports.isDocumentCurrent(document))
        throwIpcError('PERMISSION_DENIED', 'Rewind caller changed');
      if (!matchesHostIpcOwnerStamp(ports.readOwner(), owner) || snapshot !== getCurrentDbClientSnapshot())
        throwIpcError('OWNER_CHANGED', 'Rewind account changed');
      if (ports.admission() !== lease || ports.getMaker() !== maker || maker.getSession(id) !== original) changed();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    };
    const assertWriter = () => {
      assertRecipient();
      lease.assertCurrent();
      ports.assertWritable(original);
      if (ports.holdGeneration() !== hold) changed();
    };
    assertWriter();
    const directory = physicalHistoryDirectory(original.workDir);
    const sdk = original.sdkSessionId;
    if (!sdk || sdk === '<pending>') return unsupported();
    const withDb = snapshot.client.withMemberDatabase.bind(snapshot.client);
    const anchor = withDb(db => readAnchor(db, original, clientId));
    const plan = () => withDb(db => {
      if (original.getStatus() !== 'active' || original.isTurnRunning())
        throwIpcError('SESSION_RUNNING', 'Rewind requires an idle session');
      if (anchor.sdk !== sdk || sdk !== original.sdkSessionId || directory !== physicalHistoryDirectory(original.workDir) ||
          !isDeepStrictEqual(readAnchor(db, original, clientId), anchor)) return changed();
      return nativePlan(db, original, anchor, files);
    });
    const history = bindSessionHistoryRestore(lease.profile, lease, assertRecipient);
    ctx.registerReplyCheck?.(() => {
      try { assertRecipient(); return true; } catch { return false; }
    });
    let prepared: NativePlan | undefined;
    const request: Parameters<typeof history.rewind<Session>>[0] = {
      args: { sessionId: id, targetClientId: clientId, targetMessageId: anchor.id, targetCreatedAt: anchor.createdAt,
        expectedClearedAt: anchor.clear, requireLatestUser: options?.requireLatestUser === true, now: Date.now() },
      allowFileRestore: restore,
      authority: { original, current: () => maker.getSession(id), assertRecipient, assertWriter,
        clearBoundary: () => withDb(db => readAnchor(db, original, clientId).clear) },
      effects: {
        restoreWorkspace: restore && typeof workspace === 'function' ? async check => {
          prepared = plan();
          let checked = false;
          await workspace.call(ports, original, clientId, () => {
            if (!isDeepStrictEqual(plan(), prepared)) changed();
            check();
            assertWriter();
            checked = true;
          });
          if (!checked) unsupported();
        } : undefined,
        native: {
          finalDispatchGuard: true,
          rejectUnconfirmed() {
            assertRecipient();
            throwIpcError('RESULT_UNKNOWN', 'Native rewind dispatched without confirmed history commit');
          },
          async send(session, check) {
            const native = prepared ?? plan();
            let sent = false;
            const receipt = await session.commitRewindFiles(native.user, native.prior, native.options, () => {
              if (!isDeepStrictEqual(plan(), native)) changed();
              check();
              assertWriter();
              sent = true;
            });
            if (!sent) return unsupported();
            return {
              sdkSessionId: receipt?.sdkSessionId,
              ...(native.user ? { targetMessageUuid: native.user } : {}),
              ...(native.prior ? { preserveMessageUuid: native.prior } : {}),
              ...(original.agentKind === 'codex' && receipt?.sdkSessionId && receipt.sdkSessionId !== sdk
                ? { nativeForkAnchorSessionMap: [[sdk, receipt.sdkSessionId]] as Array<[string, string]> }
                : {}),
            };
          },
        },
        publish: (ids, check) => ports.publish(original, ids, check),
      },
    };
    const drain = () => ports.drain(original);
    if (workspace && typeof workspace !== 'function') {
      return workspace.rewind(request, drain, lease, snapshot, () => {
        const current = plan();
        if (prepared && !isDeepStrictEqual(prepared, current)) changed();
        prepared = current;
      }, options?.workspaceRevision);
    }
    const result = await history.rewind(request, drain);
    assertRecipient();
    return result;
  };
}
