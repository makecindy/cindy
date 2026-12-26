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

const uncertainNavigations = new Set<string>();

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
    const checkOrigin = () => {
      ctx.signal.throwIfAborted();
      ctx.assertCallerAuthorized?.();
      if (ctx.caller !== 'local' || document !== ctx.callerDocument || !ports.isDocumentCurrent(document, ctx))
        throwIpcError('PERMISSION_DENIED', 'Task history caller changed');
      if (!owner.dataOwnerId || !matchesHostIpcOwnerStamp(ports.readOwner(), owner) ||
          isOwnerBoundaryPending() || ownerGeneration() !== owner.ownerGeneration || activeDataOwnerId() !== owner.dataOwnerId ||
          snapshot.userId !== owner.dataOwnerId || getCurrentDbClientSnapshot() !== snapshot)
        throwIpcError('OWNER_CHANGED', 'Task history account changed');
      if (ports.admission() !== lease || ports.getMaker() !== maker ||
          realpathSync.native(ports.profile) !== lease.profile || realpathSync.native(getUserDataDir()) !== lease.profile)
        changed();
    };
    checkOrigin();
    lease.assertCurrent();
    const withDb = snapshot.client.withMemberDatabase.bind(snapshot.client);
    const read = () => withDb(db => db.prepare(
      'SELECT status, agent_kind AS agentKind, sdk_session_id AS sdkSessionId, working_dir AS workingDir, ' +
      'remote_host_id AS remoteHostId, agent_device_id AS agentDeviceId, created_at AS createdAt, cleared_at AS clearedAt ' +
      'FROM sessions WHERE id = ?',
    ).get(id) as StoredHistory | undefined);
    const row = read();
    if (!row || row.status !== 'active') throwIpcError('NOT_FOUND', 'Task no longer available');
    if (row.remoteHostId || row.agentDeviceId || !row.workingDir) return unsupported();
    const directory = physicalHistoryDirectory(row.workingDir);
    let expected = maker.getSession(id);
    if (expected?.agentDeviceId || expected?.remoteHostId) return unsupported();
    const checkTarget = () => {
      checkOrigin();
      const current = read();
      if (!current || current.status !== 'active' || current.createdAt !== row.createdAt ||
          current.agentKind !== row.agentKind || current.sdkSessionId !== row.sdkSessionId ||
          current.remoteHostId || current.agentDeviceId || !current.workingDir || current.workingDir !== row.workingDir ||
          physicalHistoryDirectory(current.workingDir) !== directory || maker.getSession(id) !== expected) changed();
      if (expected && (expected.id !== id || expected.getStatus() !== 'active' || expected.remoteHostId || expected.agentDeviceId ||
          expected.agentKind !== (row.agentKind === 'cc' ? 'claude-code' : row.agentKind) ||
          expected.workDir !== row.workingDir || (row.sdkSessionId && row.sdkSessionId !== '<pending>' &&
          expected.sdkSessionId !== row.sdkSessionId))) changed();
    };
    const checkGeneration = (committed: boolean) => {
      if (!committed && epoch !== ports.holdGeneration()) changed();
    };
    const delivery = () => {
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
      checkTarget();
    };
    checkTarget();
    const uncertainKey = `${ports.profile}\0${id}`;
    if (kind === 'navigate' && uncertainNavigations.has(uncertainKey)) navigationOutcomeUnknown(undefined);
    let navigationDispatched = false;
    const publisher = ports.navigation;
    const coldPi = !expected && row.agentKind === 'pi' && !!ports.restoreHistory;
    if (kind === 'navigate' && (!publisher || !(guardedPi(expected) || coldPi))) return unsupported();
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
          navigationDispatched = true;
        });
        if (!dispatched) return unsupported();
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
    const uncertain = (error: unknown): never => {
      if (kind !== 'navigate' || !navigationDispatched) throw error;
      uncertainNavigations.add(uncertainKey);
      navigationOutcomeUnknown(error);
    };
    let result: Awaited<ReturnType<typeof history.get>> | Awaited<ReturnType<typeof history.navigate>> | Awaited<ReturnType<typeof history.preview>>;
    try {
      result = kind === 'navigate' ? await history.navigate(id, args[1], args[2])
        : kind === 'preview' ? await withIsolatedRewindPreview(() => history.preview(id, requireString(args[1], 'clientId')))
        : await history.get(id);
      delivery();
    } catch (error) {
      return uncertain(error);
    }
    if (kind === 'tree') uncertainNavigations.delete(uncertainKey);
    ctx.registerReplyCheck?.(() => {
      try { delivery(); return true; } catch {
        if (kind === 'navigate' && navigationDispatched) uncertainNavigations.add(uncertainKey);
        return false;
      }
    });
    return result;
  }
  return {
    'maker:get-session-tree': (args: readonly unknown[], ctx: HostIpcHandlerContext) => run('tree', args, ctx),
    'maker:navigate-session-tree': (args: readonly unknown[], ctx: HostIpcHandlerContext) => run('navigate', args, ctx),
    'maker:rewind:preview': (args: readonly unknown[], ctx: HostIpcHandlerContext) => run('preview', args, ctx),
  };
}
