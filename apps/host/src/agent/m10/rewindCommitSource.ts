import { matchEngineKind, type ActiveNativeTurn, type Maker, type RewindCommitOptions, type Session } from '@cindy/maker-core';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { isDeepStrictEqual } from 'node:util';
import type Database from 'better-sqlite3';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import {
  buildNativeContextReset,
  collectCodexRowTurnIds,
  hasLinkedPiUserEntry,
  hasRetainedPiNativeUserBeforeTail,
  isCompletedMainThreadAssistantRow,
  isIntactNativeRelocationBoundary,
  isIntactParkedReturnBoundary,
  isMainThreadUserRow,
  isNativeTurnOutputRow,
  isUnattributedReplayAssistantRow,
  loadRewindContext,
  readCodexActiveNativeTurns,
  readLiveCodexFailedSamplingTurnId,
  readPiActiveBranchUserEntryIds,
  resolveRetainedCodexTurnBeforeTarget,
  type CodexRetainedTurnResolution,
  type RewindOrchestrationPorts,
} from '../../../../desktop/src/main/maker-orchestration/rewind.js';
import {
  isCodexNativeThreadStart, resolveCodexForkEventTimestamp, resolveCodexTurnAnchor, type CodexNativeBoundaryRow,
} from '../../../../desktop/src/main/maker-orchestration/fork.js';
import { requireString, throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { isEditableVisibleUserRow } from '../../../../desktop/src/shared/interruptedTurn.js';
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
  assertWritable(session: Session | undefined, id: string): void;
  underway?(): void;
  drain(session: Session | undefined): Promise<void>;
  publish(session: Pick<Session, 'id'>, ids: string[], beforeDelivery: () => void): Promise<void>;
  restoreWorkspace?: RestoreWorkspace | ((session: Session, targetClientId: string, beforeWrite: () => void) => Promise<void>);
  conversation?: ConversationRewindPorts;
}

export interface ConversationRewindPorts {
  getSessionMeta: Maker['getSessionMeta'];
  resolveHandoffWindow: RewindOrchestrationPorts['resolveHandoffWindow'];
  closeRuntime(session: Session): Promise<unknown>;
  rewound(id: string, priorAssistantUuid: string | undefined): void;
}

type Task = Pick<Session, 'id' | 'agentKind' | 'workDir'>;
type Anchor = { id: string; sdk: string | null; createdAt: number; agentMeta: string | null; clear: number | null };
type NativePlan = { user: string; prior: string; options?: RewindCommitOptions };

function unsupported(): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', 'This rewind requires a guarded local engine and a supported history boundary');
}

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Rewind target or writer changed');
}

function readDetachedTask(db: Database.Database, id: string): Task {
  const row = db.prepare('SELECT agent_kind AS kind, working_dir AS workDir FROM sessions WHERE id = ?').get(id) as
    { kind: string; workDir: string | null } | undefined;
  if (!row?.workDir || !['cc', 'codex', 'pi'].includes(row.kind)) return unsupported();
  return { id, workDir: row.workDir, agentKind: (row.kind === 'cc' ? 'claude-code' : row.kind) as Task['agentKind'] };
}

function readAnchor(db: Database.Database, session: Task, clientId: string): Anchor {
  const row = db.prepare(`SELECT m.id, s.sdk_session_id AS sdk, m.created_at AS createdAt, m.agent_meta AS agentMeta, s.cleared_at AS clear
    FROM sessions s JOIN messages m ON m.session_id = s.id
    WHERE s.id = ? AND m.client_id = ? AND m.role = 'user' AND s.agent_kind = ?
      AND s.working_dir = ? AND s.agent_device_id IS NULL AND s.remote_host_id IS NULL`)
    .get(session.id, clientId, session.agentKind === 'claude-code' ? 'cc' : session.agentKind, session.workDir) as Anchor | undefined;
  if (!row) throwIpcError('NOT_FOUND', 'Local rewind target unavailable');
  return row;
}

function inspectNativeBoundary(db: Database.Database, session: Session, anchor: Anchor) {
  const rows = db.prepare(`SELECT id, client_id AS clientId, role,
    CASE WHEN role IN ('agent_switch', 'user', 'assistant') THEN content ELSE '' END AS content,
    CASE WHEN role IN ('agent_switch', 'context_rebuild') AND json_valid(content) AND json_type(content, '$.consumed') = 'true' THEN 1 ELSE 0 END AS boundaryConsumed,
    CASE WHEN role = 'agent_switch' AND json_valid(content) AND json_type(content, '$.resumed') = 'true' THEN 1 ELSE 0 END AS boundaryResumed,
    CASE WHEN role IN ('agent_switch', 'context_rebuild') AND json_valid(content) AND json_type(content, '$.sourceUserClientId') = 'text' THEN json_extract(content, '$.sourceUserClientId') ELSE NULL END AS rebuildSourceUserClientId,
    CASE WHEN role = 'context_rebuild' AND json_valid(content) AND json_type(content, '$.reason') = 'text' THEN json_extract(content, '$.reason') ELSE NULL END AS boundaryReason,
    CASE WHEN role = 'agent_switch' AND json_valid(content) AND COALESCE(json_extract(content, '$.nativeHistory'), '') = 'fallback' THEN 1 ELSE 0 END AS fallbackNativeHistory,
    CASE WHEN role = 'agent_switch' AND json_valid(content) AND (
      (json_type(content, '$.refusedTurnClientId') = 'text' AND length(json_extract(content, '$.refusedTurnClientId')) > 0)
      OR json_type(content, '$.accountReplay') = 'object'
      OR COALESCE(json_extract(content, '$.switchReason'), '') = 'quota-rebalance'
    ) THEN 1 ELSE 0 END AS hasSwitchReplayMeta,
    agent_meta AS agentMeta, created_at AS createdAt
    FROM messages WHERE session_id = ? AND created_at > ? AND (rewind_at IS NULL OR role = 'context_rebuild')
    AND role IN ('user','assistant','tool_use','tool_result','thinking','agent_switch','context_rebuild')
    ORDER BY created_at, rowid`).all(session.id, anchor.clear ?? -1) as (CodexNativeBoundaryRow & {
      id: string;
      clientId: string;
      boundaryConsumed: number;
      boundaryResumed: number;
      rebuildSourceUserClientId: string | null;
      boundaryReason: string | null;
      fallbackNativeHistory: number;
      hasSwitchReplayMeta: number;
    })[];
  const index = rows.findIndex(row => row.id === anchor.id);
  if (index < 0) return { kind: 'changed' as const };
  const before = rows.slice(0, index);
  const tail = rows.slice(index);
  if (
    before.some(row => row.createdAt === anchor.createdAt && row.id > anchor.id) ||
    tail.some(row => row.createdAt === anchor.createdAt && row.id < anchor.id)
  ) {
    return { kind: 'unsupported' as const };
  }
  if (tail.some(row => row.role === 'agent_switch' || row.role === 'context_rebuild')) return { kind: 'unsupported' as const };
  const turns = tail.filter(row => row.role === 'user');
  if (turns.some(row => row.agentMeta && JSON.parse(row.agentMeta)?.queuedBatchHeadClientId)) return { kind: 'unsupported' as const };
  let lastBoundaryIndex = -1;
  for (let i = before.length - 1; i >= 0; i -= 1) {
    const row = before[i]!;
    if (
      row.role === 'context_rebuild' ||
      (row.role === 'agent_switch' && !isIntactNativeRelocationBoundary(row))
    ) {
      lastBoundaryIndex = i;
      break;
    }
  }
  let blockedByBoundary = false;
  let needsNativeRetainedTurnProbe = false;
  let retainedCodexLastTurnId: string | undefined;
  let boundaryCreatedAt: number | undefined;
  let boundaryResumed = false;
  if (lastBoundaryIndex >= 0) {
    const boundary = before[lastBoundaryIndex]!;
    boundaryCreatedAt = boundary.createdAt;
    boundaryResumed = boundary.boundaryResumed === 1;
    if (!isIntactParkedReturnBoundary(boundary)) {
      const beforeBoundary = before.slice(0, lastBoundaryIndex);
      const afterBoundary = before.slice(lastBoundaryIndex + 1);
      const hasPriorUser = beforeBoundary.some(row => row.role === 'user');
      const hasVisibleUserAfter = afterBoundary.some(row => isEditableVisibleUserRow(row));
      const liveSdkSessionId = nativeId(session.sdkSessionId) ?? undefined;
      const hasExplicitSourceReplay =
        boundary.boundaryConsumed === 1 &&
        ((typeof boundary.rebuildSourceUserClientId === 'string' && boundary.rebuildSourceUserClientId.length > 0) ||
          (boundary.role === 'context_rebuild' && boundary.boundaryReason === 'native-session-recovery') ||
          (boundary.role === 'agent_switch' && boundary.hasSwitchReplayMeta === 1));
      const hiddenUserIndex =
        boundary.boundaryConsumed === 1
          ? afterBoundary.findIndex(row => row.role === 'user' && isMainThreadUserRow(row))
          : -1;
      const hasConsumedHiddenUser = hiddenUserIndex >= 0;
      const outputRows = boundary.boundaryConsumed === 1 ? afterBoundary : [];
      const hasNativeOutputAfter = outputRows.some(row => isNativeTurnOutputRow(row, liveSdkSessionId));
      const hasUnattributedReplayAssistantAfter = outputRows.some(row => isUnattributedReplayAssistantRow(row));
      let hasRetainedCodexFailedSamplingTurn = false;
      if (!hasNativeOutputAfter && session.agentKind === 'codex' && liveSdkSessionId) {
        for (let i = outputRows.length - 1; i >= 0; i -= 1) {
          const failedTurnId = readLiveCodexFailedSamplingTurnId(outputRows[i]!, liveSdkSessionId);
          if (!failedTurnId) continue;
          hasRetainedCodexFailedSamplingTurn = true;
          if (!outputRows.slice(i + 1).some(row => row.role === 'user')) {
            retainedCodexLastTurnId = failedTurnId;
          }
          break;
        }
      }
      let hasFallbackSwitchSourceReplay = false;
      if (
        boundary.boundaryConsumed === 1 &&
        boundary.fallbackNativeHistory === 1 &&
        !hasExplicitSourceReplay &&
        !hasConsumedHiddenUser &&
        !hasUnattributedReplayAssistantAfter
      ) {
        let latestPriorUserIndex = -1;
        for (let i = beforeBoundary.length - 1; i >= 0; i -= 1) {
          const row = beforeBoundary[i]!;
          if (row.role === 'user' && isMainThreadUserRow(row)) {
            latestPriorUserIndex = i;
            break;
          }
        }
        hasFallbackSwitchSourceReplay =
          latestPriorUserIndex >= 0 &&
          !beforeBoundary.slice(latestPriorUserIndex + 1).some(row => isCompletedMainThreadAssistantRow(row));
      }
      const hasConsumedSourceReplay =
        hasExplicitSourceReplay ||
        hasUnattributedReplayAssistantAfter ||
        hasFallbackSwitchSourceReplay;
      const hasAcceptedPiHiddenTurnAfter =
        session.agentKind === 'pi' &&
        boundary.boundaryConsumed === 1 &&
        afterBoundary.some(row => row.role === 'user' && isMainThreadUserRow(row) && hasLinkedPiUserEntry(row));
      blockedByBoundary =
        hasPriorUser &&
        !hasVisibleUserAfter &&
        !hasNativeOutputAfter &&
        !hasRetainedCodexFailedSamplingTurn &&
        !hasAcceptedPiHiddenTurnAfter;
      needsNativeRetainedTurnProbe =
        blockedByBoundary &&
        (session.agentKind === 'pi' || session.agentKind === 'codex') &&
        (hasConsumedSourceReplay || hasConsumedHiddenUser);
    }
  }
  return {
    kind: 'ready' as const,
    before,
    tail,
    tailTurnsToDrop: turns.length,
    blockedByBoundary,
    needsNativeRetainedTurnProbe,
    retainedCodexLastTurnId,
    boundaryCreatedAt,
    boundaryResumed,
  };
}

function needsNativeRetainedTurnProbe(db: Database.Database, session: Session, anchor: Anchor): boolean {
  const inspection = inspectNativeBoundary(db, session, anchor);
  return inspection.kind === 'ready' && inspection.needsNativeRetainedTurnProbe;
}

interface HostNativeBoundaryProbe {
  piActiveUserEntryIds?: readonly string[] | null;
  codexActiveNativeTurns?: readonly ActiveNativeTurn[] | null;
}

function nativePlan(
  db: Database.Database,
  session: Session,
  anchor: Anchor,
  nativeProbe?: HostNativeBoundaryProbe,
): NativePlan {
  const inspection = inspectNativeBoundary(db, session, anchor);
  if (inspection.kind === 'changed') return changed();
  if (inspection.kind === 'unsupported') return unsupported();
  let codexProbedResolution: CodexRetainedTurnResolution | undefined;
  let hasRetainedProbedTurn = false;
  if (inspection.needsNativeRetainedTurnProbe) {
    if (session.agentKind === 'pi') {
      hasRetainedProbedTurn = hasRetainedPiNativeUserBeforeTail(
        nativeProbe?.piActiveUserEntryIds,
        inspection.tailTurnsToDrop,
        anchor.agentMeta,
      );
    } else if (session.agentKind === 'codex') {
      const liveSdkSessionId = nativeId(session.sdkSessionId) ?? undefined;
      const tailKnownTurnIds = liveSdkSessionId
        ? collectCodexRowTurnIds(inspection.tail, liveSdkSessionId)
        : undefined;
      codexProbedResolution = nativeProbe?.codexActiveNativeTurns
        ? resolveRetainedCodexTurnBeforeTarget(nativeProbe.codexActiveNativeTurns, anchor.createdAt, {
            tailKnownTurnIds,
            ...(inspection.boundaryResumed && inspection.boundaryCreatedAt !== undefined
              ? {
                  minRetainedStartedAtSec: Math.floor(inspection.boundaryCreatedAt / 1000),
                  excludeMinRetainedSecond: true,
                }
              : {}),
          })
        : { status: 'ambiguous' };
      if (codexProbedResolution.status === 'ambiguous') {
        throwIpcError('REWIND_UNSUPPORTED_HISTORY', 'Unable to determine Codex native turn cutoff before rewind');
      }
      hasRetainedProbedTurn = codexProbedResolution.status === 'retained';
    }
  }
  if (inspection.blockedByBoundary && !hasRetainedProbedTurn) {
    return unsupported();
  }
  const { before, tailTurnsToDrop } = inspection;
  return matchEngineKind<NativePlan>(session.agentKind, {
    acp: unsupported,
    pi: () => ({ user: '', prior: '', options: { tailTurnsToDrop } }),
    codex: () => {
      const codexTailTurnsToDrop = codexProbedResolution?.tailTurnsToDrop ?? tailTurnsToDrop;
      const lastTurnId =
        resolveCodexTurnAnchor(before, session.sdkSessionId) ??
        inspection.retainedCodexLastTurnId ??
        codexProbedResolution?.lastTurnId;
      const forkAtTimestampMs = lastTurnId ? undefined : resolveCodexForkEventTimestamp(before);
      const rewindsToNativeThreadStart = !lastTurnId && forkAtTimestampMs === undefined &&
        isCodexNativeThreadStart(before, session.sdkSessionId);
      return {
        user: '',
        prior: '',
        options: { tailTurnsToDrop: codexTailTurnsToDrop, lastTurnId, forkAtTimestampMs, rewindsToNativeThreadStart },
      };
    },
    'claude-code': unsupported,
  });
}

function nativeId(value: string | null | undefined) {
  return value && value !== '<pending>' ? value : null;
}

export function bindRewindCommitSource(ports: RewindSources) {
  return async function commit(args: readonly unknown[], ctx: HostIpcHandlerContext, allowDetached = false) {
    const id = requireString(args[0], 'sessionId');
    const clientId = requireString(args[1], 'clientId');
    const options = args[2] as { allowFileRestore?: boolean; requireLatestUser?: boolean; workspaceRevision?: unknown;
      confirmedBatchClientIds?: readonly string[] } | undefined;
    if (options?.allowFileRestore !== undefined && typeof options.allowFileRestore !== 'boolean')
      throwIpcError('INVALID_PARAMS', 'allowFileRestore must be a boolean');
    const files = options?.allowFileRestore !== false;
    const requireLatestUser = options?.requireLatestUser === true;
    const lease = ports.admission();
    const owner = { ...ctx.owner };
    const document = ctx.callerDocument;
    const maker = ports.getMaker();
    const snapshot = getCurrentDbClientSnapshot();
    if (!owner?.dataOwnerId || !matchesHostIpcOwnerStamp(ports.readOwner(), owner) || snapshot?.userId !== owner.dataOwnerId)
      throwIpcError('OWNER_CHANGED', 'Rewind belongs to another account');
    if (!document || !lease || !maker || !snapshot.client.withMemberDatabase) return unsupported();
    const original = maker.getSession(id);
    const { conversation } = ports;
    if (original ? !original.supportsGuardedRewind || original.id !== id : !allowDetached || !conversation) return unsupported();
    const withDb = snapshot.client.withMemberDatabase.bind(snapshot.client);
    const task = original ?? withDb(db => readDetachedTask(db, id));
    const hold = ports.holdGeneration();
    let retired = false;
    const current = () => {
      const live = maker.getSession(id);
      return retired && !live ? original : live;
    };
    const assertRecipient = () => {
      ctx.signal.throwIfAborted();
      ctx.assertCallerAuthorized?.();
      if (ctx.callerDocument !== document || !ports.isDocumentCurrent(document))
        throwIpcError('PERMISSION_DENIED', 'Rewind caller changed');
      if (!matchesHostIpcOwnerStamp(ports.readOwner(), owner) || snapshot !== getCurrentDbClientSnapshot())
        throwIpcError('OWNER_CHANGED', 'Rewind account changed');
      if (ports.admission() !== lease || ports.getMaker() !== maker || !retired && maker.getSession(id) !== original) changed();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    };
    const assertWriter = () => {
      assertRecipient();
      lease.assertCurrent();
      ports.assertWritable(original, id);
      if (ports.holdGeneration() !== hold) changed();
    };
    assertWriter();
    const directory = physicalHistoryDirectory(task.workDir);
    const sdk = nativeId(original?.sdkSessionId);
    if (conversation) {
      await ports.drain(original);
      assertWriter();
    }
    const readRevision = (db: Database.Database) => db.prepare(`SELECT count(*) AS total, count(rewind_at) AS rewound,
      max(rowid) AS latest FROM messages WHERE session_id = ?`).get(id);
    const revision = withDb(readRevision);
    const desktop: RewindOrchestrationPorts | undefined = conversation && {
      getMaker: () => ({ getSession: key => maker.getSession(key), getSessionMeta: conversation.getSessionMeta, closeSession: unsupported }),
      resolveHandoffWindow: conversation.resolveHandoffWindow,
      setLastAssistantTranscriptUuid: conversation.rewound,
    };
    const repeated = withDb(db => db.prepare(`SELECT CASE WHEN json_valid(agent_meta)
      THEN json_extract(agent_meta, '$.queuedBatchHeadClientId') END AS head
      FROM messages WHERE session_id = ? AND client_id = ? AND rewind_at IS NOT NULL`).get(id, clientId)) as { head: string | null } | undefined;
    const context = repeated ? undefined : desktop && await loadRewindContext(desktop, id, clientId, { requireLatestUser });
    assertWriter();
    if (context?.queuedBatchMessages &&
        !isDeepStrictEqual(context.queuedBatchMessages.map(row => row.clientId), options?.confirmedBatchClientIds))
      throwIpcError('REWIND_UNSUPPORTED_HISTORY', 'Preview and confirm every message of this queued turn before rewinding');
    const reset = !!context && (context.rebuildNativeContext === true ||
      task.agentKind === 'claude-code' && !(sdk && context.assistantUuid));
    const replayed = reset || task.agentKind === 'claude-code';
    if (!repeated && (replayed ? !context : !sdk)) return unsupported();
    const restore = files && !repeated && (task.agentKind !== 'claude-code' || context?.rebuildNativeContext === true);
    const workspace = ports.restoreWorkspace;
    if (restore && !workspace) return unsupported();
    const targetClientId = context?.targetClientId ?? repeated?.head ?? clientId;
    const anchor = withDb(db => readAnchor(db, task, targetClientId));
    let nativeProbe: HostNativeBoundaryProbe | undefined;
    if (
      !repeated &&
      !replayed &&
      (original?.agentKind === 'pi' || original?.agentKind === 'codex') &&
      original.getStatus() === 'active' &&
      !original.isTurnRunning() &&
      withDb(db => needsNativeRetainedTurnProbe(db, original, anchor))
    ) {
      if (original.agentKind === 'pi') {
        const probe = await readPiActiveBranchUserEntryIds(original);
        assertWriter();
        if (probe.status !== 'ok') {
          throwIpcError(
            'REWIND_UNSUPPORTED_HISTORY',
            'Unable to inspect live Pi session history before rewind',
          );
        }
        nativeProbe = { piActiveUserEntryIds: probe.entryIds };
      } else {
        const probe = await readCodexActiveNativeTurns(original);
        assertWriter();
        if (probe.status !== 'ok') {
          throwIpcError(
            'REWIND_UNSUPPORTED_HISTORY',
            'Unable to inspect live Codex session history before rewind',
          );
        }
        nativeProbe = { codexActiveNativeTurns: probe.turns };
      }
    }
    const plan = () => withDb(db => {
      if (original && !retired && (original.getStatus() !== 'active' || original.isTurnRunning()))
        throwIpcError('SESSION_RUNNING', 'Rewind requires an idle session');
      if (nativeId(anchor.sdk) !== sdk || sdk !== nativeId(original?.sdkSessionId) ||
          directory !== physicalHistoryDirectory(task.workDir) ||
          !isDeepStrictEqual(readAnchor(db, task, targetClientId), anchor)) return changed();
      if (!replayed) {
        if (nativeProbe !== undefined && !isDeepStrictEqual(readRevision(db), revision)) return changed();
        return nativePlan(db, original!, anchor, nativeProbe);
      }
      if (!isDeepStrictEqual(readRevision(db), revision)) return changed();
      return { user: '', prior: '' };
    });
    const history = bindSessionHistoryRestore(lease.profile, lease, assertRecipient);
    ctx.registerReplyCheck?.(() => {
      try { assertRecipient(); return true; } catch { return false; }
    });
    const retire = async () => {
      if (!original || maker.getSession(id) !== original) return;
      retired = true;
      await conversation!.closeRuntime(original);
      if (maker.getSession(id)) changed();
    };
    let landed: { prior: string | undefined } | undefined;
    const rewindConversation = async (guard: () => void) => {
      const { assistantUuid, userUuid } = context!;
      const nativeContextReset = reset ? await buildNativeContextReset(desktop!, id, context!) : undefined;
      const user = original && files && !restore && userUuid ? userUuid : '';
      if (!reset || user) {
        await original!.commitRewindFiles(user, reset ? '' : assistantUuid!,
          reset ? { rewindsToNativeThreadStart: true } : undefined, guard);
      } else guard();
      if (reset) await retire();
      landed = { prior: reset ? undefined : assistantUuid };
      return {
        targetMessageUuid: userUuid, preserveMessageUuid: context!.preserveMessageUuid,
        ...(nativeContextReset ? { nativeContextReset } : { nativeRewindPoint: { sdkSessionId: sdk!, uuid: assistantUuid! } }),
      };
    };
    let prepared: NativePlan | undefined;
    const request: Parameters<typeof history.rewind<Session | undefined>>[0] = {
      args: { sessionId: id, targetClientId, targetMessageId: anchor.id, targetCreatedAt: anchor.createdAt,
        expectedClearedAt: anchor.clear, requireLatestUser, now: Date.now() },
      allowFileRestore: restore,
      authority: { original, current, assertRecipient, assertWriter, underway: ports.underway,
        clearBoundary: () => withDb(db => readAnchor(db, task, targetClientId).clear) },
      effects: {
        restoreWorkspace: restore && typeof workspace === 'function' && original ? async check => {
          prepared = plan();
          let checked = false;
          await workspace.call(ports, original, targetClientId, () => {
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
          discard: replayed ? retire : undefined,
          async send(session, check) {
            const native = prepared ?? plan();
            let sent = false;
            const guard = () => {
              if (!isDeepStrictEqual(plan(), native)) changed();
              check();
              assertWriter();
              sent = true;
            };
            if (replayed) {
              const result = await rewindConversation(guard);
              return sent ? result : unsupported();
            }
            const receipt = await session!.commitRewindFiles(native.user, native.prior, native.options, guard);
            if (!sent) return unsupported();
            return {
              sdkSessionId: receipt?.sdkSessionId,
              ...(task.agentKind === 'codex' && receipt?.sdkSessionId && receipt.sdkSessionId !== sdk
                ? { nativeForkAnchorSessionMap: [[sdk!, receipt.sdkSessionId]] as Array<[string, string]> }
                : {}),
            };
          },
        },
        publish: (ids, check) => {
          if (landed) conversation!.rewound(id, landed.prior);
          landed = undefined;
          return ports.publish(task, ids, check);
        },
      },
    };
    const drain = () => ports.drain(original);
    if (workspace && typeof workspace !== 'function') {
      return workspace.rewind(request, drain, lease, snapshot, () => {
        const next = plan();
        if (prepared && !isDeepStrictEqual(prepared, next)) changed();
        prepared = next;
      }, options?.workspaceRevision, options?.allowFileRestore === true || options?.workspaceRevision !== undefined);
    }
    const result = await history.rewind(request, drain);
    assertRecipient();
    return result;
  };
}
