import { lstatSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { isSharedTaskPeer, parseTaskMigrationRequest, TASK_MIGRATION_CHANNEL, type TaskMigrationView } from '@cindy/device-link';
import { currentDeviceOperation, routeTaskCopy } from '../../../../desktop/src/main/commands/remoteTaskCommandsCore.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { withCrossProcessLock } from '../../../../desktop/src/main/device-link/crossProcessLock.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { withSessionRouteLocks } from '../../../../desktop/src/main/localDb/sessionRouteLock.js';
import { migrationScope } from '../../../../desktop/src/main/task-migration/journal.js';
import { createTaskSourceInspection, estimateTaskSource, type SourceSession } from '../../../../desktop/src/main/task-migration/sourceInspectionCore.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { Wave4Scope } from './runtimeOwners.js';
import { settleTaskCopy, type PendingCopy } from './taskCopyCleanupCore.js';
import { providers } from './taskReceiveCore.js';
import { captureTaskPeer, captureTaskSettlement, sendTaskCopy, type OutgoingCopy, type TaskCopySourceLink, type TaskSettlement } from './taskSendCore.js';
import { assertUnbound, checkMoveSource, finishPeerMove, moveRevision, readMoveBindings } from './taskMoveCore.js';
import { assertCopyableSource, assertTextOnly } from './taskSnapshotCore.js';
import { openTaskProject } from './taskWorkspaceCore.js';

type Source = {
  profile: string;
  version?: string;
  device: string;
  busy(id: string): boolean;
  drain(): Promise<void>;
  check(): void;
};
type Db = NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>;
type Observation = { record: PendingCopy; revision: string; members: SourceSession[]; generation: number; db: Db };
export type TaskCopyBackground = { signal: AbortSignal; writable(): void; track(job: Promise<unknown>): void };

function peerUnavailable(error: unknown) {
  const code = String((error as { code?: unknown } | null)?.code ?? '');
  return ['NOT_CONNECTED', 'PEER_RESET', 'LINK_NOT_OPEN', 'INVOKE_TIMEOUT', 'ACCESS_REVOKED', 'PERMISSION_DENIED'].includes(code) ||
    (error instanceof Error && /^MIGRATION_(TARGET_UNREACHABLE|TIMEOUT|ACCESS_REVOKED)\b/.test(error.message));
}

function denied(): never { throw new Error('MIGRATION_ACCESS_REVOKED'); }
function unsupported(): never { throw new Error('MIGRATION_UNSUPPORTED'); }
function changed(): never { throw new Error('MIGRATION_WORKSPACE_CHANGED'); }

function errorCode(error: unknown) {
  return (error instanceof Error && /^MIGRATION_[A-Z_]+/.exec(error.message)?.[0]) || 'MIGRATION_UNSUPPORTED';
}

function sentReceive(record: OutgoingCopy & Pick<PendingCopy, 'peerCleanup'>) {
  return !!record.move && (!record.peerCleanup || !Array.isArray(record.peerCleanup.files));
}

function directory(dir: string) {
  const info = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
  if (!info) return;
  if (!info.isDirectory() || !info.ino) denied();
  return info.dev + ':' + info.ino;
}

function fileIdentity(file: string) {
  const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile() || info.nlink !== 1n || !info.ino) denied();
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
}

function snapshot(deviceId: string, record: OutgoingCopy): TaskMigrationView {
  return {
    supported: true, deviceId, stage: record.stage, targetDeviceId: record.targetDeviceId, targetSessionId: record.targetSessionId,
    ...(record.move && { moving: true }), ...(record.error && { error: record.error }),
  };
}

export function createTaskCopySource(input: {
  capture(): Source;
  taskLink?(): TaskCopySourceLink | null;
  holdGeneration(): number;
  background: TaskCopyBackground;
}) {
  const observed = new WeakMap<object, Observation>();
  const link = () => input.taskLink?.();
  return async (args: readonly unknown[], req: HostIpcHandlerContext, grant: Wave4Scope) => {
    if (args.length !== 2 || !req.registerReplyCheck || getDeviceLinkInvokeContext()) denied();
    return run(args[0], args[1], req.owner.dataOwnerId ?? denied(), grant, req.registerReplyCheck);
  };

  async function run(device: unknown, raw: unknown, owner: string, grant: Wave4Scope,
    register: NonNullable<HostIpcHandlerContext['registerReplyCheck']>): Promise<TaskMigrationView> {
    const request = parseTaskMigrationRequest(raw);
    const source = input.capture();
    const db = getCurrentDbClientSnapshot() ?? denied();
    const generation = input.holdGeneration();
    const document = grant.registration;
    const operation = currentDeviceOperation();
    let settlement: TaskSettlement | undefined;
    let peerCheck: (() => void) | undefined;
    const delivery = () => {
      peerCheck?.();
      settlement?.delivery();
      grant.assertCurrent();
      source.check();
      if (db.userId !== owner || getCurrentDbClientSnapshot() !== db) denied();
    };
    const check = () => {
      operation?.();
      grant.assertBeforeCommit();
      delivery();
      if (generation !== input.holdGeneration()) denied();
    };
    register(() => {
      try { delivery(); return true; } catch { return false; }
    });
    const local: TaskMigrationView = { supported: true, deviceId: source.device };
    const remoteCaps = async (id: string) => {
      const peer = captureTaskPeer(id, link);
      peerCheck = peer.delivery;
      const preSend = () => { check(); peer.writable(); };
      preSend();
      const reply = await peer.link.invokeTaskMigration(id, TASK_MIGRATION_CHANNEL, [{ action: 'caps' }], { preSend });
      preSend();
      const view = reply.ok ? reply.result as TaskMigrationView : unsupported();
      if (view?.supported !== true || view.deviceId !== id) unsupported();
      return view;
    };
    const result = await routeTaskCopy<typeof request, TaskMigrationView>(request, device, () => source.device, isSharedTaskPeer,
      action => localAction(action), async (id, action) => {
        if (action.action !== 'caps') unsupported();
        const view = await remoteCaps(id);
        return {
          supported: true, deviceId: id,
          ...(view.copyEstimate && { copyEstimate: true }),
          ...(Array.isArray(view.agents) && { agents: view.agents.filter(agent => agent === 'acp') }),
          ...(Array.isArray(view.acpProviders) && { acpProviders: view.acpProviders }),
        };
      }, check);
    delivery();
    return result;

    async function localAction(action: typeof request): Promise<TaskMigrationView> {
      if (action.action === 'caps') {
        const acpProviders = [...providers()];
        check();
        if (!link() || !source.version) return { ...local, copyEstimate: true };
        return { ...local, copyEstimate: true, agents: acpProviders.length ? ['acp'] : [], acpProviders };
      }
      if (action.action === 'start' && (action.move?.whenRunning || action.targetProject || action.targetDeviceId === source.device ||
          !source.version)) unsupported();
      if (action.action !== 'estimate' && action.action !== 'status' && action.action !== 'cancel' &&
          action.action !== 'retry' && action.action !== 'start' && action.action !== 'move-info') unsupported();
      const id = action.sessionId;
      const observation = observed.get(document);
      if (action.action !== 'estimate') observed.delete(document);
      const scope = { db: db.client, assertCurrent: check };
      const polling = action.action !== 'start';
      const group = createTaskSourceInspection((member, allowRunning) => {
        check();
        if (!allowRunning && source.busy(member)) throw new Error('MIGRATION_TASK_RUNNING');
      }, async () => unsupported());
      const members = await group(scope, id, polling);
      check();
      if (members.length !== 1 || !path.isAbsolute(members[0].workingDir)) unsupported();
      const recheck = async () => {
        check();
        if (!isDeepStrictEqual(members, await group(scope, id, polling))) throw new Error('MIGRATION_TEAM_CHANGED');
        check();
      };
      if (action.action === 'estimate') {
        const estimate = await estimateTaskSource(scope, members);
        await recheck();
        return { ...local, estimate };
      }
      const journal = migrationScope({ repair: false });
      const root = ownerScopedPath(source.profile, owner, 'task-copies');
      if (root !== journal.root) denied();
      const records = path.join(root, 'records');
      const file = path.join(records, id + '.json');
      const dirs = [path.join(source.profile, 'owners'), path.dirname(root), root, records];
      const pins = dirs.map(directory);
      function current() {
        check();
        journal.assertCurrent();
        if (!isDeepStrictEqual(pins, dirs.map(directory))) denied();
      }
      function read() {
        current();
        const revision = fileIdentity(file);
        if (fileIdentity(file + '.bak')) denied();
        if (!revision) {
          if (directory(path.join(root, 'receipts')) &&
              (fileIdentity(path.join(root, 'receipts', id + '.json')) ||
               fileIdentity(path.join(root, 'receipts', id + '.json.bak')))) denied();
          return null;
        }
        const record = journal.read(id) as PendingCopy | null;
        if (record?.kind !== 'outgoing' || record.sourceDeviceId !== source.device || record.workers ||
            (record.move ? record.move !== true || typeof record.autoContinue !== 'boolean' ||
              (record.stage === 'complete') !== !!record.finalized : record.finalized || record.peerMove) ||
            record.targetDeviceId === source.device || isSharedTaskPeer(record.targetDeviceId) ||
            record.workingDir !== members[0].workingDir || fileIdentity(file) !== revision) denied();
        const outgoing = path.join(root, 'outgoing');
        const staged = !!directory(outgoing) && !!lstatSync(path.join(outgoing, record.id), { bigint: true, throwIfNoEntry: false });
        const transferring = record.stage === 'transferring' && !staged && !source.busy(id) && !!link();
        return { record, revision, transferring, finished: record.stage === 'complete' || record.stage === 'cancelled' };
      }
      const finishMove = (saved: OutgoingCopy, guard: () => void) => finishPeerMove(saved, db.client, guard);

      if (action.action === 'move-info') {
        const running = source.busy(id);
        const bindings = await readMoveBindings(db.client, id, check);
        let blocked: string | undefined;
        try {
          assertCopyableSource(members[0], source.version);
          const prior = read();
          if (prior?.record.move && prior.record.stage === 'complete') throw new Error('MIGRATION_TASK_MOVED');
          if (!link()) throw new Error('MIGRATION_HOST_NOT_READY');
          checkMoveSource(members[0]);
          openTaskProject(members[0].workingDir, source.profile, false, check);
          await assertTextOnly(db.client, id, check);
          if (bindings.length) throw new Error('MIGRATION_TASK_BOUND');
          if (running) throw new Error('MIGRATION_TASK_RUNNING');
        } catch (error) {
          check();
          blocked = errorCode(error);
        }
        await recheck();
        return { ...local, moveInfo: { running, bindings, ...(blocked && { blocked }) } };
      }

      if (action.action === 'start') {
        const target = action.targetDeviceId;
        const member = members[0];
        const { move } = action;
        assertCopyableSource(member, source.version);
        if (move) checkMoveSource(member);
        openTaskProject(member.workingDir, source.profile, false, check);
        await assertTextOnly(db.client, id, check);
        if (move) await assertUnbound(db.client, id, check);
        const caps = await remoteCaps(target);
        check();
        if (!member.providerId || !caps.agents?.includes('acp') || !caps.acpProviders?.includes(member.providerId)) unsupported();
        const copyId = randomUUID();
        const record: OutgoingCopy = {
          kind: 'outgoing', id: copyId, sessionId: id, workingDir: member.workingDir,
          sourceDeviceId: source.device, targetDeviceId: target, targetSessionId: copyId, targetProject: null, stage: 'transferring',
          ...(move && { move: true, autoContinue: move.autoContinue }),
        };
        const authority = captureTaskSettlement(record, link);
        settlement = authority;
        authority.writable();
        const prior = read();
        if (prior && !prior.finished) throw new Error('MIGRATION_ALREADY_STARTED');
        if (prior?.record.move && prior.record.stage === 'complete') throw new Error('MIGRATION_TASK_MOVED');
        let original = prior?.revision;
        let expected: OutgoingCopy | undefined = prior?.record;
        const version = source.version ?? unsupported();
        for (const index of [2, 3]) {
          if (pins[index]) continue;
          current();
          mkdirSync(dirs[index], { mode: 0o700 });
          pins[index] = directory(dirs[index]) ?? denied();
        }
        const job = withSessionRouteLocks([id], () => withCrossProcessLock(path.join(root, 'source-' + id + '.lock'),
          { label: 'task-copy', waitMs: 0, beforeAttempt: current }, async lock => {
            if (!lock.held) throw new Error('MIGRATION_TASK_BUSY');
            const exact = () => {
              current();
              authority.writable();
              if (source.busy(id) || fileIdentity(file + '.bak') || fileIdentity(file) !== original ||
                  !isDeepStrictEqual(original ? journal.read(id) : null, expected ?? null))
                throw new Error('MIGRATION_ALREADY_STARTED');
              if (move) checkMoveSource(member);
            };
            const settled = async () => {
              await recheck();
              if (move) await assertUnbound(db.client, id, exact);
              exact();
            };
            const idle = async () => {
              if (move && record.peerMove && await moveRevision(db.client, source.profile, member, exact, record.id) !== record.peerMove)
                changed();
              await settled();
            };
            exact();
            await source.drain();
            await settled();
            if (move) {
              record.peerMove = await moveRevision(db.client, source.profile, member, exact, record.id);
              await settled();
            }
            const publish = (next: OutgoingCopy) => {
              exact();
              journal.save(next, exact);
              delivery();
              original = fileIdentity(file) ?? denied();
              expected = next;
              if (!isDeepStrictEqual(journal.read(id), next)) denied();
            };
            const result = await sendTaskCopy({
              owner, member, root, profile: source.profile, version, db: db.client,
              signal: grant.signal, settlement: authority, check: exact, recheck: idle, record, publish,
              settle: pending => settleTaskCopy({
                owner, record: pending, settlement: authority, cancel: false, signal: grant.signal, check: exact, publish, finishMove,
              }),
            });
            publish(result);
            return snapshot(source.device, result);
          }, grant.signal));
        input.background.track(job);
        return job;
      }

      if (action.action === 'status') {
        const found = read();
        if (!found) return local;
        const view = snapshot(source.device, found.record);
        if (found.transferring) {
          observed.set(document, { record: found.record, revision: found.revision, members, generation, db });
          return { ...view, cancellable: true };
        }
        return view;
      }

      const prior = observation ?? denied();
      if (prior.generation !== generation || prior.db !== db || prior.record.sessionId !== id ||
          !isDeepStrictEqual(prior.members, members)) denied();
      let expected: OutgoingCopy = prior.record;
      let revision = prior.revision;
      function pending() {
        const found = read();
        if (!found?.transferring || found.revision !== revision || !isDeepStrictEqual(found.record, expected))
          throw new Error('MIGRATION_CANNOT_CANCEL');
        return found.record;
      }
      const peerGone = (error: unknown) => action.action === 'cancel' && peerUnavailable(error) && !sentReceive(expected);
      let authority: TaskSettlement | undefined;
      try {
        authority = captureTaskSettlement(pending(), link);
        settlement = authority;
        authority.delivery();
      } catch (error) {
        if (!peerGone(error)) throw error;
        authority = settlement = undefined;
      }
      const job = withSessionRouteLocks([id], () => withCrossProcessLock(path.join(root, 'source-' + id + '.lock'),
        { label: 'task-copy', waitMs: 0, beforeAttempt: current }, async lock => {
          if (!lock.held) throw new Error('MIGRATION_TASK_BUSY');
          await source.drain();
          await recheck();
          if (source.busy(id)) throw new Error('MIGRATION_TASK_RUNNING');
          const cancelLocally = () => {
            settlement = undefined;
            const local = () => { pending(); check(); };
            local();
            const { peerCleanup, error: _error, errorPath: _path, errorSize: _size, ...rest } = pending();
            const settled: OutgoingCopy = { ...rest, stage: peerCleanup?.outcome ?? 'cancelled' };
            journal.save(settled, local);
            delivery();
            return snapshot(source.device, settled);
          };
          if (!authority) return cancelLocally();
          const peer = authority;
          const guard = () => { pending(); peer.writable(); };
          const publish = (next: OutgoingCopy) => {
            journal.save(next, guard);
            revision = fileIdentity(file) ?? denied();
            expected = next;
            guard();
          };
          let result: OutgoingCopy;
          try {
            result = await settleTaskCopy({
              owner, record: pending(), settlement: peer, cancel: action.action === 'cancel', retry: action.action === 'retry',
              signal: grant.signal,
              check: pending, publish, finishMove,
              beforeResend: expected.move ? async () => {
                const member = members[0];
                if (await moveRevision(db.client, source.profile, member, pending, expected.id) !== expected.peerMove) changed();
                await recheck();
                await assertUnbound(db.client, id, pending);
                checkMoveSource(member);
                if (source.busy(id)) throw new Error('MIGRATION_TASK_RUNNING');
                guard();
              } : undefined,
            });
          } catch (error) {
            if (!peerGone(error)) throw error;
            return cancelLocally();
          }
          const { error: _error, errorPath: _path, errorSize: _size, ...settled } = result;
          guard();
          journal.save(settled, guard);
          delivery();
          return snapshot(source.device, settled);
        }, grant.signal));
      input.background.track(job);
      return job;
    }
  }
}
