import { realpathSync } from 'node:fs';
import type { Maker, NavigateSessionTreeResult, Session } from '@cindy/maker-core';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { hasPendingMessageRewind } from '../../../../desktop/src/main/localDb/agentHandoffPendingQueries.js';
import { activeDataOwnerId, isOwnerBoundaryPending, ownerGeneration } from '../../../../desktop/src/main/ownerContext.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import type { SessionTreePorts } from '../../../../desktop/src/main/maker-ipc/sessionTreeActionsCore.js';
import {
  withIsolatedRewindPreview, type RewindOrchestrationPorts,
} from '../../../../desktop/src/main/maker-orchestration/rewind.js';
import { requireString, throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { isSendToSessionLockHeldByCurrentCall, withSendToSessionLock } from '../../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { bindSessionHistoryTree } from '../../assembly/session-history-tree.js';
import type { DomainAdmissionLease } from '../../assembly/domain-admission.js';
import { physicalHistoryDirectory } from '../history-write-isolation.js';

type Lease = DomainAdmissionLease & { assertDeliveryCurrent?(): void };
type HistoryMaker = Pick<Maker, 'getSession' | 'getSessionMeta' | 'closeSession' | 'closeSessionIfCurrent'>;
type Navigation = NonNullable<SessionTreePorts<Session>['navigation']>;
type Options = Parameters<Navigation['send']>[2];
type LocalPi = Session & {
  readonly supportsGuardedNavigation: true;
  navigateSessionTreeWithGuard(entry: string, options: Options, beforeNavigateDispatch: () => void): Promise<NavigateSessionTreeResult>;
};

interface HistorySources extends Omit<RewindOrchestrationPorts, 'getMaker'> {
  profile: string;
  admission(): Lease | null;
  getMaker(): HistoryMaker | null;
  readOwner(): HostIpcOwnerStamp | null;
  isDocumentCurrent(document: string, ctx: HostIpcHandlerContext): boolean;
  isReplyTransportCurrent?(document: string, ctx: HostIpcHandlerContext): boolean;
  holdGeneration(): number;
  restoreHistory?(id: string, purpose: 'tree' | 'preview' | 'navigate', beforeStart: () => void): Promise<Session>;
  navigation?: Omit<Navigation, 'send' | 'finalDispatchGuard'>;
}

interface StoredHistory {
  status: string;
  agentKind: string;
  sdkSessionId: string | null;
  workingDir: string | null;
  agentDeviceId: string | null;
  remoteHostId: string | null;
  createdAt: number;
  clearedAt: number | null;
}

function unsupported(): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', 'Guarded local task history unavailable');
}

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Task history or writer changed');
}

interface UncertainNavigation {
  readonly token: symbol;
  inFlight: boolean;
  fallbackToken?: symbol;
}

interface PendingNavigationReply {
  readonly kind: 'navigate' | 'tree';
  readonly token: symbol;
  active: boolean;
}

const uncertainNavigations = new Map<string, UncertainNavigation>();
const pendingNavigationReplies = new Map<string, Set<PendingNavigationReply>>();

function retirePendingEntries(key: string, entries: Iterable<PendingNavigationReply>) {
  const set = pendingNavigationReplies.get(key);
  if (!set) return;
  for (const entry of entries) {
    entry.active = false;
    set.delete(entry);
  }
  if (set.size === 0 && pendingNavigationReplies.get(key) === set) pendingNavigationReplies.delete(key);
}

function retirePendingReplies(key: string, kind?: PendingNavigationReply['kind']) {
  const set = pendingNavigationReplies.get(key);
  if (!set) return;
  const targets = kind ? [...set].filter(entry => entry.kind === kind) : [...set];
  retirePendingEntries(key, targets);
}

function clearUncertainNavigation(key: string): symbol | undefined {
  const prior = uncertainNavigations.get(key);
  if (prior?.inFlight) return undefined;
  if (prior) uncertainNavigations.delete(key);
  retirePendingReplies(key);
  return prior?.token;
}

function activeRecoveryToken(key: string): symbol | undefined {
  const set = pendingNavigationReplies.get(key);
  if (!set) return undefined;
  for (const entry of set) {
    if (entry.active && entry.kind === 'tree') return entry.token;
  }
  return undefined;
}

function registerPendingReply(key: string, entry: PendingNavigationReply) {
  const set = pendingNavigationReplies.get(key) ?? new Set<PendingNavigationReply>();
  set.add(entry);
  pendingNavigationReplies.set(key, set);
  return () => retirePendingEntries(key, [entry]);
}

function restoreToken(key: string, token: symbol) {
  const current = uncertainNavigations.get(key);
  if (!current) uncertainNavigations.set(key, { token, inFlight: false });
  else if (current.inFlight && !current.fallbackToken) current.fallbackToken = token;
}

function registerNavigateReplyCheck(
  key: string,
  token: symbol,
  ctx: HostIpcHandlerContext,
  delivery: () => void,
  settleDelivery: () => void,
) {
  if (!ctx.registerReplyCheck) return;
  const replyEntry: PendingNavigationReply = { kind: 'navigate', token, active: true };
  const retire = registerPendingReply(key, replyEntry);
  const canDeliver = () => { try { delivery(); return true; } catch { return false; } };
  const canSettle = () => { try { settleDelivery(); return true; } catch { return false; } };
  const restore = () => {
    if (replyEntry.active) restoreToken(key, token);
  };
  let validated = false;
  ctx.checkBeforeReply?.(async () => {
    validated = false;
    return () => {
      delivery();
      validated = true;
    };
  });
  ctx.onReplyFinished?.(() => {
    if (!replyEntry.active) return;
    if (!validated || !canSettle()) restore();
    retire();
  });
  ctx.registerReplyCheck(() => {
    if (canDeliver()) {
      validated = true;
      return true;
    }
    validated = false;
    restore();
    retire();
    return false;
  });
}

function registerTreeReplyCheck(
  key: string,
  ctx: HostIpcHandlerContext,
  delivery: () => void,
  settleDelivery: () => void,
) {
  const canDeliver = () => { try { delivery(); return true; } catch { return false; } };
  const canSettle = () => { try { settleDelivery(); return true; } catch { return false; } };
  const prior = uncertainNavigations.get(key);
  if (prior?.inFlight) {
    ctx.registerReplyCheck?.(canDeliver);
    return;
  }
  const observedToken = prior ? prior.token : activeRecoveryToken(key);
  const observedPending = [...(pendingNavigationReplies.get(key) ?? [])];
  const clearableTokens = new Set<symbol>();
  if (observedToken) clearableTokens.add(observedToken);
  for (const entry of observedPending) clearableTokens.add(entry.token);
  const clearObserved = () => {
    const current = uncertainNavigations.get(key);
    if (current && !current.inFlight && clearableTokens.has(current.token)) uncertainNavigations.delete(key);
    else if (current?.inFlight && current.fallbackToken && clearableTokens.has(current.fallbackToken)) current.fallbackToken = undefined;
    retirePendingEntries(key, observedPending);
    const pending = pendingNavigationReplies.get(key);
    if (pending) {
      retirePendingEntries(key, [...pending].filter(entry => entry.kind === 'tree' && clearableTokens.has(entry.token)));
    }
  };
  if (ctx.onReplyFinished && ctx.registerReplyCheck) {
    let validated = false;
    let settled = false;
    ctx.checkBeforeReply?.(async () => {
      validated = false;
      return () => {
        delivery();
        validated = true;
      };
    });
    ctx.onReplyFinished(() => {
      if (settled) return;
      settled = true;
      if (!validated || !canSettle()) return;
      clearObserved();
    });
    ctx.registerReplyCheck(() => {
      if (canDeliver()) {
        validated = true;
        return true;
      }
      validated = false;
      return false;
    });
    return;
  }
  if (!ctx.registerReplyCheck) {
    if (prior) uncertainNavigations.delete(key);
    retirePendingEntries(key, observedPending);
    return;
  }
  if (prior) uncertainNavigations.delete(key);
  const replyEntry = observedToken ? { kind: 'tree' as const, token: observedToken, active: true } : undefined;
  const retire = replyEntry ? registerPendingReply(key, replyEntry) : undefined;
  ctx.registerReplyCheck(() => {
    if (canDeliver()) {
      clearObserved();
      retire?.();
      return true;
    }
    if (replyEntry?.active) restoreToken(key, replyEntry.token);
    retire?.();
    return false;
  });
}

function validateNavigateArgs(args: readonly unknown[]) {
  requireString(args[1], 'entryId');
  const options = args[2];
  if (options == null) return;
  if (typeof options !== 'object' || Array.isArray(options)) throwIpcError('INVALID_PARAMS', 'options must be an object');
  const { summarize, customInstructions } = options as Record<string, unknown>;
  if (summarize !== undefined && typeof summarize !== 'boolean') throwIpcError('INVALID_PARAMS', 'summarize must be boolean');
  if (customInstructions !== undefined && typeof customInstructions !== 'string') throwIpcError('INVALID_PARAMS', 'customInstructions must be string');
}

function navigationOutcomeUnknown(error: unknown): never {
  throwIpcError('RESULT_UNKNOWN', 'Branch switch outcome unknown. Reload the task tree before switching again.', { cause: error });
}

function guardedPi(session: Session | undefined): session is LocalPi {
  const pi = session as Partial<LocalPi> | undefined;
  return pi?.agentKind === 'pi' && !pi.remoteHostId && !pi.agentDeviceId && pi.capabilities?.sessionTree?.supported === true &&
    pi.supportsGuardedNavigation === true && typeof pi.navigateSessionTreeWithGuard === 'function';
}

export function bindSessionHistoryTreeSource(ports: HistorySources) {
  async function run(kind: 'tree' | 'navigate' | 'preview', args: readonly unknown[], ctx: HostIpcHandlerContext) {
    const id = requireString(args[0], 'sessionId');
    const document = ctx.callerDocument;
    const owner = { ...ctx.owner };
    const snapshot = getCurrentDbClientSnapshot();
    const lease = ports.admission();
    const maker = ports.getMaker();
    const epoch = ports.holdGeneration();
    if (!document || !lease || !maker || !snapshot?.client.withMemberDatabase) return unsupported();
    const checkOwnerAndLease = () => {
      if (!owner.dataOwnerId || !matchesHostIpcOwnerStamp(ports.readOwner(), owner) ||
          isOwnerBoundaryPending() || ownerGeneration() !== owner.ownerGeneration || activeDataOwnerId() !== owner.dataOwnerId ||
          snapshot.userId !== owner.dataOwnerId || getCurrentDbClientSnapshot() !== snapshot)
        throwIpcError('OWNER_CHANGED', 'Task history account changed');
      if (ports.admission() !== lease || ports.getMaker() !== maker ||
          realpathSync.native(ports.profile) !== lease.profile || realpathSync.native(getUserDataDir()) !== lease.profile)
        changed();
    };
    const checkOrigin = () => {
      ctx.signal.throwIfAborted();
      ctx.assertCallerAuthorized?.();
      if (ctx.caller !== 'local' || document !== ctx.callerDocument || !ports.isDocumentCurrent(document, ctx))
        throwIpcError('PERMISSION_DENIED', 'Task history caller changed');
      checkOwnerAndLease();
    };
    const checkSettleOrigin = () => {
      if (ports.isReplyTransportCurrent) {
        if (ctx.caller !== 'local' || document !== ctx.callerDocument || !ports.isReplyTransportCurrent(document, ctx))
          throwIpcError('PERMISSION_DENIED', 'Task history caller changed');
        checkOwnerAndLease();
      } else {
        checkOrigin();
      }
    };
    checkOrigin();
    lease.assertCurrent();
    const withDb = snapshot.client.withMemberDatabase.bind(snapshot.client);
    const read = () => withDb(db => db.prepare(
      'SELECT status, agent_kind AS agentKind, sdk_session_id AS sdkSessionId, working_dir AS workingDir, ' +
      'remote_host_id AS remoteHostId, agent_device_id AS agentDeviceId, created_at AS createdAt, cleared_at AS clearedAt ' +
      'FROM sessions WHERE id = ?',
    ).get(id) as StoredHistory | undefined);
    const uncertainKey = `${lease.profile}\0${owner.dataOwnerId}\0${id}`;
    const row = read();
    if (!row || row.status !== 'active') {
      if (!row) clearUncertainNavigation(uncertainKey);
      throwIpcError('NOT_FOUND', 'Task no longer available');
    }
    if (row.remoteHostId || row.agentDeviceId || !row.workingDir) return unsupported();
    const directory = physicalHistoryDirectory(row.workingDir);
    let expected = maker.getSession(id);
    if (expected?.agentDeviceId || expected?.remoteHostId) return unsupported();
    let dispatchToken: symbol | undefined;
    let dispatchCancelled = false;
    let locked = false;
    const assertNavigationKnown = () => {
      if (kind !== 'navigate') return;
      const current = uncertainNavigations.get(uncertainKey);
      if (current !== undefined && current.token !== dispatchToken && (locked || !current.inFlight)) {
        navigationOutcomeUnknown(undefined);
      }
    };
    const checkTargetState = (verifyOrigin: () => void = checkOrigin) => {
      verifyOrigin();
      const current = read();
      if (!current || current.status !== 'active' || current.createdAt !== row.createdAt ||
          current.agentKind !== row.agentKind || current.sdkSessionId !== row.sdkSessionId ||
          current.remoteHostId || current.agentDeviceId || !current.workingDir || current.workingDir !== row.workingDir ||
          physicalHistoryDirectory(current.workingDir) !== directory) changed();
      if (expected && (expected.id !== id || expected.getStatus() !== 'active' || expected.remoteHostId || expected.agentDeviceId ||
          expected.agentKind !== (row.agentKind === 'cc' ? 'claude-code' : row.agentKind) ||
          expected.workDir !== row.workingDir || (row.sdkSessionId && row.sdkSessionId !== '<pending>' &&
          expected.sdkSessionId !== row.sdkSessionId))) changed();
    };
    const checkTarget = () => {
      checkTargetState();
      assertNavigationKnown();
      if (maker.getSession(id) !== expected) changed();
    };
    const checkGeneration = (committed: boolean) => {
      if (!committed && epoch !== ports.holdGeneration()) changed();
    };
    const deliveryWith = (verifyOrigin: () => void) => {
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
      checkTargetState(verifyOrigin);
      if (maker.getSession(id) !== expected) changed();
    };
    const delivery = () => deliveryWith(checkOrigin);
    const settleDelivery = () => deliveryWith(checkSettleOrigin);
    checkTarget();
    const publisher = ports.navigation;
    const coldPi = !expected && row.agentKind === 'pi' && !!ports.restoreHistory;
    if (kind === 'navigate') {
      if (!publisher || !publisher.admitsCommitFor(snapshot) || !(guardedPi(expected) || coldPi)) return unsupported();
      validateNavigateArgs(args);
    }
    const navigation: Navigation | undefined = publisher && {
      finalDispatchGuard: true,
      admitsCommitFor: current => current === snapshot && ports.navigation === publisher && publisher.admitsCommitFor(current),
      async send(session, entry, options, check) {
        check();
        if (!guardedPi(session)) return unsupported();
        let dispatched = false;
        const result = await session.navigateSessionTreeWithGuard(entry, options, () => {
          if (dispatched || !guardedPi(session) || session.isTurnRunning()) changed();
          check();
          dispatched = true;
          dispatchToken = Symbol(id);
          uncertainNavigations.set(uncertainKey, { token: dispatchToken, inFlight: true });
        });
        if (!dispatched) return unsupported();
        if (result.cancelled) dispatchCancelled = true;
        return result;
      },
      clearTaskCaches: key => publisher.clearTaskCaches(key),
      deleted: value => publisher.deleted(value),
      row: (key, value) => publisher.row(key, value),
      patched: (key, value) => publisher.patched(key, value),
    };
    const history = bindSessionHistoryTree<Session>(ports.profile, lease, {
      assertSource: checkTarget,
      assertWriteGeneration: checkGeneration,
      runtime: {
        ownerGeneration,
        getLive: key => maker.getSession(key),
        async load() { checkTarget(); return row; },
        hasPendingMessageRewind,
        async resume(key, _stored, beforeStart) {
          if (!ports.restoreHistory || (kind === 'navigate' && row.agentKind !== 'pi')) return unsupported();
          beforeStart();
          const restored = await ports.restoreHistory(key, kind, beforeStart);
          if (maker.getSession(key) !== restored) changed();
          expected = restored;
          return restored;
        },
        async close(key, session) {
          if (expected !== session || maker.getSession(key) !== session) return;
          await maker.closeSessionIfCurrent(session, 'runtime-refresh');
          expected = undefined;
        },
        holdsPendingRewind: session => session.agentKind === 'claude-code',
      },
      supportsTree: session => session.agentKind === 'pi' && session.capabilities.sessionTree?.supported === true,
      tree(session, check) {
        check();
        return session.getSessionTree();
      },
      navigation,
    }, {
      getMaker: () => { checkTarget(); return maker; },
      resolveHandoffWindow: (...params) => ports.resolveHandoffWindow(...params),
      setLastAssistantTranscriptUuid: (...params) => ports.setLastAssistantTranscriptUuid(...params),
    });
    if (kind === 'preview') {
      const result = await withIsolatedRewindPreview(() => history.preview(id, requireString(args[1], 'clientId')));
      delivery();
      ctx.registerReplyCheck?.(() => { try { delivery(); return true; } catch { return false; } });
      return result;
    }
    const releaseCancelledDispatch = () => {
      if (!dispatchToken) return;
      const current = uncertainNavigations.get(uncertainKey);
      if (current?.token === dispatchToken) {
        if (current.fallbackToken) uncertainNavigations.set(uncertainKey, { token: current.fallbackToken, inFlight: false });
        else uncertainNavigations.delete(uncertainKey);
      }
    };
    const uncertain = (error: unknown): never => {
      if (kind !== 'navigate' || !dispatchToken) throw error;
      if (dispatchCancelled) {
        releaseCancelledDispatch();
        throw error;
      }
      const current = uncertainNavigations.get(uncertainKey);
      if (!current || current.token === dispatchToken) {
        uncertainNavigations.set(uncertainKey, { token: dispatchToken, inFlight: false });
      }
      navigationOutcomeUnknown(error);
    };
    return withSendToSessionLock(id, async () => {
      locked = true;
      checkTarget();
      if (read()?.clearedAt !== row.clearedAt) changed();
      let result: Awaited<ReturnType<typeof history.get>> | Awaited<ReturnType<typeof history.navigate>>;
      try {
        result = kind === 'navigate' ? await history.navigate(id, args[1], args[2]) : await history.get(id);
        delivery();
        if (!isSendToSessionLockHeldByCurrentCall(id)) changed();
      } catch (error) {
        return uncertain(error);
      }
      if (kind === 'navigate') {
        if (dispatchToken && !dispatchCancelled) {
          if (uncertainNavigations.get(uncertainKey)?.token === dispatchToken) uncertainNavigations.delete(uncertainKey);
          retirePendingReplies(uncertainKey);
          registerNavigateReplyCheck(uncertainKey, dispatchToken, ctx, delivery, settleDelivery);
        } else {
          if (dispatchCancelled) releaseCancelledDispatch();
          ctx.registerReplyCheck?.(() => { try { delivery(); return true; } catch { return false; } });
        }
      } else {
        if (result) registerTreeReplyCheck(uncertainKey, ctx, delivery, settleDelivery);
        else ctx.registerReplyCheck?.(() => { try { delivery(); return true; } catch { return false; } });
      }
      return result;
    }, undefined, ctx.signal);
  }
  return {
    'maker:get-session-tree': (args: readonly unknown[], ctx: HostIpcHandlerContext) => run('tree', args, ctx),
    'maker:navigate-session-tree': (args: readonly unknown[], ctx: HostIpcHandlerContext) => run('navigate', args, ctx),
    'maker:rewind:preview': (args: readonly unknown[], ctx: HostIpcHandlerContext) => run('preview', args, ctx),
  };
}
