import { lstatSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { isSharedTaskPeer, parseTaskMigrationRequest, TASK_MIGRATION_CHANNEL, type TaskMigrationView } from '@cindy/device-link';
import { currentDeviceOperation, routeTaskCopy, withoutDeviceOperation } from '../../../../desktop/src/main/commands/remoteTaskCommandsCore.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { withCrossProcessLock } from '../../../../desktop/src/main/device-link/crossProcessLock.js';
import { getDeviceLinkInvokeContext, runOutsideDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { withSessionRouteLocks } from '../../../../desktop/src/main/localDb/sessionRouteLock.js';
import { migrationScope } from '../../../../desktop/src/main/task-migration/journal.js';
import { restartStableIdentity, samePersistedDigest } from '../../../../desktop/src/main/restartStableIdentityCore.js';
import { createTaskSourceInspection, estimateTaskSource, persistedQueuedInputState, type SourceSession } from '../../../../desktop/src/main/task-migration/sourceInspectionCore.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { Wave4Scope } from './runtimeOwners.js';
import { taskPeerRefusal } from './taskCopyWindowCore.js';
import { settleTaskCopy, type PendingCopy } from './taskCopyCleanupCore.js';
import { providers } from './taskReceiveCore.js';
import { captureTaskPeer, captureTaskSettlement, preflightTaskCopy, sendTaskCopy, type CopyProgress, type OutgoingCopy, type TaskCopySourceLink, type TaskSettlement } from './taskSendCore.js';
import type { RestoredBindings, TaskMoveBindingsBundle } from '../../../../desktop/src/main/task-migration/moveBindingsBundle.js';
import { readTaskBindings, settleTaskBindings, validGoalBeforeStop, type GoalBeforeStop, type TaskBindingOwners } from './taskBindingsCore.js';
import { bindingMark, checkMoveSource, finishPeerMove, movableBindings, moveRevisionDigests, sameBindingMark } from './taskMoveCore.js';
import { assertCopyableSource, assertPortableMessages, checkSentImages } from './taskSnapshotCore.js';
import { openTaskProject } from './taskWorkspaceCore.js';
import { taskWaitFailure, taskWaitInputs, taskWaitWitness, validTaskWait, validTaskWaitError, type TaskTurns, type Turn } from './taskWaitingCore.js';

type Source = {
  profile: string;
  version?: string;
  device: string;
  busy(id: string): boolean;
  drain(): Promise<void>;
  check(): void;
  turns?: TaskTurns;
};
type Db = NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>;
type Observation = { record: PendingCopy; revision?: string; members: SourceSession[]; generation: number; db: Db };
type Offer = { session: string; generation: number; db: Db; turn: Turn };
type Grant = { registration: object; signal: AbortSignal; assertCurrent(): void; assertBeforeCommit(): void };
type Job = { prior: Observation; turn: Turn; authority: TaskSettlement };
type Live = {
  record: OutgoingCopy;
  db: Db;
  cancelling?: true;
  progress?: CopyProgress;
  upload?: { check(): void; cancel(): Promise<TaskMigrationView> };
};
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

function localCancellation(record: PendingCopy): OutgoingCopy {
  const { peerCleanup, error: _error, errorPath: _path, errorSize: _size, ...rest } = record;
  return { ...rest, stage: peerCleanup?.outcome ?? 'cancelled' };
}

function directory(dir: string) {
  const info = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
  if (!info) return;
  if (!info.isDirectory() || !info.ino) denied();
  return info.dev + ':' + info.ino;
}

function waitDirectoryWitnesses(
  owner: string,
  record: OutgoingCopy,
  workingDir: string,
  providerId: string | null | undefined,
) {
  const info = lstatSync(workingDir, { bigint: true, throwIfNoEntry: false });
  if (!info?.isDirectory() || !info.ino) denied();
  const legacy = taskWaitWitness(owner, record, `${info.dev}:${info.ino}`, providerId);
  const stable = process.platform !== 'win32' && info.birthtimeNs > 0n
    ? taskWaitWitness(owner, record, restartStableIdentity(info), providerId)
    : legacy;
  return { stable, legacy };
}

function fileIdentity(file: string) {
  const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile() || info.nlink !== 1n || !info.ino) denied();
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
}

function snapshot(deviceId: string, record: OutgoingCopy, waiting = false): TaskMigrationView {
  return {
    supported: true, deviceId, stage: record.stage, targetDeviceId: record.targetDeviceId, targetSessionId: record.targetSessionId,
    ...(record.move && { moving: true }), ...(waiting && record.waitingForTurn && { waitingForTurn: true }),
    ...(record.error && { error: record.error }),
    ...(!waiting && record.peerWait && record.peerWaitError && { error: record.peerWaitError }),
    ...(!!record.movedBindings?.length && { movedBindings: record.movedBindings }),
    ...(!!record.pausedBindings?.length && { pausedBindings: record.pausedBindings }),
  };
}

function validWait(record: OutgoingCopy & Pick<PendingCopy, 'peerCleanup'>) {
  return record.stage === 'preparing' && record.move === true && typeof record.autoContinue === 'boolean' &&
    Number.isSafeInteger(record.waitingForTurn) && validTaskWait(record.peerWait) && !record.peerMove && !record.peerCopyDigest &&
    record.peerBindings === undefined && record.bindingBasis === undefined &&
    !record.peerCleanup && !record.finalized && !record.error &&
    (record.peerWaitError === undefined || validTaskWaitError(record.peerWaitError));
}

function withoutWait(record: OutgoingCopy): OutgoingCopy {
  const { waitingForTurn: _since, peerWait: _wait, peerWaitError: _error, ...rest } = record;
  return rest;
}

export function createTaskCopySource(input: {
  capture(): Source;
  taskLink?(): TaskCopySourceLink | null;
  holdGeneration(): number;
  background: TaskCopyBackground;
  bindings?(): TaskBindingOwners | null | undefined;
}) {
  const observed = new WeakMap<object, Observation>();
  const offers = new WeakMap<object, Offer>();
  const watches = new Map<string, { stop(): void }>();
  const active = new Map<string, Live>();
  const during = async <T>(live: Live, work: () => Promise<T>) => {
    const id = live.record.sessionId;
    active.set(id, live);
    try { return await work(); } finally { if (active.get(id) === live) active.delete(id); }
  };
  const link = () => input.taskLink?.();
  const owners = () => input.bindings?.() ?? null;
  return async (args: readonly unknown[], req: HostIpcHandlerContext, grant: Wave4Scope) => {
    if (args.length !== 2 || !req.registerReplyCheck || getDeviceLinkInvokeContext()) denied();
    return run(args[0], args[1], req.owner.dataOwnerId ?? denied(), grant, req.registerReplyCheck);
  };

  async function run(device: unknown, raw: unknown, owner: string, grant: Grant,
    register?: HostIpcHandlerContext['registerReplyCheck'], waitJob?: Job): Promise<TaskMigrationView> {
    const request = parseTaskMigrationRequest(raw);
    const source = input.capture();
    const db = getCurrentDbClientSnapshot() ?? denied();
    const generation = input.holdGeneration();
    const document = grant.registration;
    const operation = currentDeviceOperation();
    let settlement: TaskSettlement | undefined;
    let peerCheck: (() => void) | undefined;
    let waitAuthority: (() => void) | undefined;
    const delivery = () => {
      waitAuthority?.();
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
    register?.(() => {
      try { delivery(); return true; } catch { return false; }
    });
    const local: TaskMigrationView = { supported: true, deviceId: source.device };
    const remoteCaps = async (id: string) => {
      const peer = captureTaskPeer(id, link);
      peerCheck = peer.delivery;
      const preSend = () => { check(); peer.writable(); };
      preSend();
      const reply = await peer.link.invokeTaskMigration(id, TASK_MIGRATION_CHANNEL, [{ action: 'caps', peerMove: 1 }], { preSend });
      preSend();
      if (!reply.ok) {
        const reason = taskPeerRefusal(reply.error);
        throw new Error(waitJob && reason === 'MIGRATION_PEER_REJECTED' ? taskWaitFailure(reply.error) : reason);
      }
      const view = reply.result as TaskMigrationView & { peerMove?: unknown };
      if (view?.supported !== true || view.deviceId !== id) unsupported();
      return view;
    };
    const result = await routeTaskCopy<typeof request, TaskMigrationView>(request, device, () => source.device, isSharedTaskPeer,
      action => tracked(action), async (id, action) => {
        if (action.action !== 'caps') unsupported();
        const view = await remoteCaps(id);
        return {
          supported: true, deviceId: id,
          ...(view.copyEstimate && { copyEstimate: true }),
          ...(view.taskMove === true && view.peerMove === 1 && { taskMove: true }),
          ...(Array.isArray(view.agents) && { agents: view.agents.filter(agent => agent === 'acp') }),
          ...(Array.isArray(view.acpProviders) && { acpProviders: view.acpProviders }),
          ...(Array.isArray(view.projects) && { projects: view.projects.filter(item => typeof item === 'string') }),
        };
      }, check);
    delivery();
    return result;

    async function tracked(action: typeof request): Promise<TaskMigrationView> {
      if (action.action !== 'start' && action.action !== 'retry' && action.action !== 'cancel') return localAction(action);
      const admit = action.action === 'start' || (action.action === 'retry' && (!!waitJob || !!observed.get(document)?.record.peerWait));
      const release = link()?.trackTaskMigrationActivity?.(admit);
      try {
        return await localAction(action);
      } finally {
        release?.();
      }
    }

    async function localAction(action: typeof request): Promise<TaskMigrationView> {
      if (action.action === 'caps') {
        const acpProviders = [...providers()];
        check();
        if (!link() || !source.version) return { ...local, copyEstimate: true };
        return { ...local, copyEstimate: true, taskMove: true, agents: acpProviders.length ? ['acp'] : [], acpProviders };
      }
      if (action.action === 'start' && (action.targetDeviceId === source.device || !source.version)) unsupported();
      if (action.action !== 'estimate' && action.action !== 'status' && action.action !== 'cancel' &&
          action.action !== 'retry' && action.action !== 'start' && action.action !== 'move-info') unsupported();
      const id = action.sessionId;
      const observation = observed.get(document);
      if (action.action !== 'estimate') observed.delete(document);
      const scope = { db: db.client, assertCurrent: check };
      const polling = action.action !== 'start' || !!action.move?.whenRunning;
      const allowQueued = action.action === 'status' ||
        ((action.action === 'cancel' || action.action === 'retry') && (!!waitJob || !!observation?.record.peerWait));
      const group = createTaskSourceInspection((member, allowRunning) => {
        check();
        if (!allowRunning && source.busy(member)) throw new Error('MIGRATION_TASK_RUNNING');
      }, async () => unsupported());
      const members = await group(scope, id, polling, allowQueued);
      check();
      if (members.length !== 1 || !path.isAbsolute(members[0].workingDir)) unsupported();
      const recheck = async (allowRunning = polling) => {
        check();
        if (!isDeepStrictEqual(members, await group(scope, id, allowRunning))) throw new Error('MIGRATION_TEAM_CHANGED');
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
            (record.targetProject !== null && (typeof record.targetProject !== 'string' || !record.targetProject)) ||
            ((record.stage === 'preparing' || record.peerWait !== undefined || record.waitingForTurn !== undefined ||
              record.peerWaitError !== undefined) && !validWait(record)) ||
            (record.goalBeforeStop !== undefined && (!record.move || !validGoalBeforeStop(record.goalBeforeStop))) ||
            (record.move ? record.move !== true || typeof record.autoContinue !== 'boolean' ||
              (record.stage === 'complete') !== !!record.finalized
              : record.finalized || record.peerMove || record.peerBindings !== undefined || record.bindingBasis !== undefined ||
                record.goalBeforeStop !== undefined) ||
            record.targetDeviceId === source.device || isSharedTaskPeer(record.targetDeviceId) ||
            record.workingDir !== members[0].workingDir || fileIdentity(file) !== revision) denied();
        const outgoing = path.join(root, 'outgoing');
        const staged = !!directory(outgoing) && !!lstatSync(path.join(outgoing, record.id), { bigint: true, throwIfNoEntry: false });
        const transferring = record.stage === 'transferring' && !staged && !source.busy(id) && !!link();
        const waiting = record.stage === 'preparing' && !staged;
        return { record, revision, transferring, waiting, finished: record.stage === 'complete' || record.stage === 'cancelled' };
      }
      const finishMove = async (saved: OutgoingCopy, guard: () => void, restored?: RestoredBindings) => {
        await finishPeerMove(saved, db.client, guard);
        if (!saved.bindingBasis) return;
        const bound = owners();
        if (!bound) throw new Error('MIGRATION_HOST_NOT_READY');
        const { moved, paused } = await settleTaskBindings({
          sessionId: saved.sessionId, basis: saved.bindingBasis, restored, owners: bound, check: guard,
        });
        return {
          ...(restored && { restoredBindings: restored }),
          ...(moved.length > 0 && { movedBindings: moved }), ...(paused.length > 0 && { pausedBindings: paused }),
        };
      };

      if (action.action === 'move-info') {
        offers.delete(document);
        const running = source.busy(id);
        const turn = running ? source.turns?.capture(id, members[0].workingDir) : undefined;
        const found = await readTaskBindings(db.client, id, check);
        const bindings = found.shown;
        let blocked: string | undefined;
        try {
          assertCopyableSource(members[0], source.version);
          const prior = read();
          if (prior?.record.move && prior.record.stage === 'complete') throw new Error('MIGRATION_TASK_MOVED');
          if (!link()) throw new Error('MIGRATION_HOST_NOT_READY');
          checkMoveSource(members[0]);
          openTaskProject(members[0].workingDir, source.profile, true, check);
          await assertPortableMessages(db.client, id, check);
          await movableBindings(db.client, id, check, owners());
          if (running && !turn) throw new Error('MIGRATION_TASK_RUNNING');
        } catch (error) {
          check();
          blocked = errorCode(error);
        }
        await recheck();
        if (turn && !blocked) offers.set(document, { session: id, generation, db, turn });
        return { ...local, moveInfo: { running, bindings, ...(blocked && { blocked }) } };
      }

      let transferJob: Promise<TaskMigrationView>;
      const transfer = async (live: Live, authority: TaskSettlement, original: string | undefined,
        expected: OutgoingCopy | undefined, member: SourceSession) => {
        const { record } = live;
        const move = !!record.move;
        const version = source.version ?? unsupported();
        const exact = () => {
          current();
          authority.writable();
          if (source.busy(id) || fileIdentity(file + '.bak') || fileIdentity(file) !== original ||
              !isDeepStrictEqual(original ? journal.read(id) : null, expected ?? null))
            throw new Error('MIGRATION_ALREADY_STARTED');
          if (move) checkMoveSource(member);
        };
        const settled = async () => {
          await recheck(false);
          const found = move ? await movableBindings(db.client, id, exact, owners(), record.goalBeforeStop) : undefined;
          exact();
          return found;
        };
        let liveMoveRevision: string | undefined;
        const idle = async () => {
          if (move && record.peerMove) {
            const currentRevision = await moveRevisionDigests(db.client, source.profile, member, exact, record.id);
            if (liveMoveRevision ? currentRevision.legacy !== liveMoveRevision : currentRevision.stable !== record.peerMove)
              changed();
          }
          const found = await settled();
          if (found && record.peerMove && !sameBindingMark(found, record)) changed();
        };
        exact();
        await source.drain();
        await settled();
        let bindings: TaskMoveBindingsBundle | undefined;
        if (move) {
          const initialRevision = await moveRevisionDigests(db.client, source.profile, member, exact, record.id, {
            capture(proof) { record.peerGit = proof; },
          });
          record.peerMove = initialRevision.stable;
          liveMoveRevision = initialRevision.legacy;
          const found = await settled() ?? changed();
          Object.assign(record, bindingMark(found));
          if (record.peerBindings) bindings = found.bundle;
        }
        const publish = (next: OutgoingCopy) => {
          exact();
          journal.save(next, exact);
          delivery();
          original = fileIdentity(file) ?? denied();
          expected = next;
          if (!isDeepStrictEqual(journal.read(id), next)) denied();
        };
        const controller = new AbortController();
        const upload = {
          check: exact,
          cancel() {
            live.cancelling = true;
            delete live.progress;
            controller.abort(new Error('MIGRATION_CANCELLED'));
            return transferJob;
          },
        };
        const stopTracking = () => {
          delete live.upload;
        };
        const settle = (pending: PendingCopy, cancel: boolean) => settleTaskCopy({
          owner, record: pending, settlement: authority, cancel, signal: grant.signal, check: exact, publish, finishMove,
        }).catch((error: unknown) => {
          if (!cancel || !Array.isArray(pending.peerCleanup?.files) || !peerUnavailable(error)) throw error;
          return localCancellation(pending);
        });
        let result: OutgoingCopy;
        try {
          result = await sendTaskCopy({
            owner, member, root, profile: source.profile, version, db: db.client, bindings,
            signal: AbortSignal.any([grant.signal, controller.signal]), settlement: authority, check: exact, recheck: idle,
            record, publish, settle: pending => settle(pending, false),
            report: progress => { if (!live.cancelling) live.progress = progress; },
            beginUpload: () => { live.upload = upload; }, beforeReceive: stopTracking,
          });
        } catch (error) {
          if (!controller.signal.aborted) throw error;
          exact();
          result = expected?.id === record.id && expected.stage === 'transferring'
            ? await settle(expected, true)
            : { ...record, stage: 'cancelled' };
        } finally {
          stopTracking();
        }
        publish(result);
        return snapshot(source.device, result);
      };
      const locked = <T>(work: () => Promise<T>, beforeAttempt = current, signal = grant.signal) =>
        withSessionRouteLocks([id], () => withCrossProcessLock(
          path.join(root, 'source-' + id + '.lock'), { label: 'task-copy', waitMs: 0, beforeAttempt }, async lock => {
            if (!lock.held) throw new Error('MIGRATION_TASK_BUSY');
            return work();
          }, signal));
      const keepHere = (waiting: OutgoingCopy, guard: () => void, error: string) => {
        const kept: OutgoingCopy = { ...withoutWait(waiting), stage: 'cancelled', error };
        journal.save(kept, guard);
        if (!waitJob) watches.get(waiting.id)?.stop();
        delivery();
        return snapshot(source.device, kept);
      };
      const watch = (waiting: OutgoingCopy, revision: string, turn: Turn, stop: boolean, authority: TaskSettlement) => {
        const controller = new AbortController();
        const signal = AbortSignal.any([input.background.signal, controller.signal]);
        const workingDirPin = directory(waiting.workingDir) ?? denied();
        const localCurrent = () => {
          signal.throwIfAborted();
          input.background.writable();
          source.check();
          journal.assertCurrent();
          if (generation !== input.holdGeneration() || db !== getCurrentDbClientSnapshot() || db.userId !== owner ||
              !isDeepStrictEqual(pins, dirs.map(directory)) || directory(waiting.workingDir) !== workingDirPin) denied();
        };
        const waitingStill = () => {
          localCurrent();
          if (fileIdentity(file) !== revision || fileIdentity(file + '.bak')) denied();
        };
        const stopStill = () => {
          waitingStill();
          authority.checkWaiting();
        };
        const entry = { stop: () => controller.abort() };
        watches.set(waiting.id, entry);
        const prior = { record: waiting, revision, members, generation, db };
        const waited = withoutDeviceOperation(() => runOutsideDeviceLinkInvokeContext(async () => {
          try {
            if (stop) await turn.stop(stopStill);
            await turn.idle(signal, stopStill);
            waitingStill();
            await run(null, { action: 'retry', sessionId: id }, owner,
              { registration: prior, signal, assertCurrent: localCurrent, assertBeforeCommit: localCurrent }, undefined, { prior, turn, authority });
          } catch (error) {
            const sameWait = () => {
              localCurrent();
              if (watches.get(waiting.id) !== entry || fileIdentity(file) !== revision || fileIdentity(file + '.bak') ||
                  !isDeepStrictEqual(journal.read(id), waiting)) denied();
            };
            sameWait();
            await locked(async () => {
              sameWait();
              let queuedInput = !!source.turns?.queued(id);
              if (!queuedInput) {
                try {
                  await source.drain();
                  queuedInput = await taskWaitInputs(db.client, id, sameWait) !== waiting.peerWait?.inputs ||
                    !!source.turns?.queued(id) ||
                    await persistedQueuedInputState({ db: db.client, assertCurrent: sameWait }, id) === 'queued';
                } catch {
                  sameWait();
                }
              }
              sameWait();
              const code = queuedInput ? 'MIGRATION_KEPT_HERE' : taskWaitFailure(error);
              const failed: OutgoingCopy = validTaskWaitError(code)
                ? { ...waiting, peerWaitError: code }
                : { ...withoutWait(waiting), stage: 'cancelled', error: code };
              journal.save(failed, sameWait);
            }, sameWait, signal);
          }
        }));
        input.background.track(waited.finally(() => {
          if (watches.get(waiting.id) === entry) watches.delete(waiting.id);
        }));
      };

      if (action.action === 'start') {
        const target = action.targetDeviceId;
        const member = members[0];
        const { move } = action;
        const targetProject = action.targetProject ?? null;
        const offer = offers.get(document);
        offers.delete(document);
        let turn: Turn | undefined;
        if (move?.whenRunning) {
          if (!offer || offer.session !== id || offer.db !== db || offer.generation !== generation) denied();
          if (source.busy(id)) {
            offer.turn.current();
            turn = offer.turn;
          }
        }
        if (!turn && source.busy(id)) throw new Error('MIGRATION_TASK_RUNNING');
        assertCopyableSource(member, source.version);
        if (move) checkMoveSource(member);
        openTaskProject(member.workingDir, source.profile, !!move, check);
        await assertPortableMessages(db.client, id, check);
        const found = move ? await movableBindings(db.client, id, check, owners()) : undefined;
        const stopped = turn && move?.whenRunning === 'stop' ? found?.bundle.goals[0] : undefined;
        const goalBeforeStop: GoalBeforeStop | undefined = stopped && (stopped.status === 'active' || stopped.status === 'usageLimited')
          ? { status: stopped.status, objective: stopped.objective, startedAt: stopped.startedAt } : undefined;
        const caps = await remoteCaps(target);
        check();
        if (!member.providerId || !caps.agents?.includes('acp') || !caps.acpProviders?.includes(member.providerId)) unsupported();
        if (targetProject && !caps.projects?.includes(targetProject)) throw new Error('MIGRATION_TARGET_UNKNOWN');
        turn?.current();
        const copyId = randomUUID();
        const record: OutgoingCopy = {
          kind: 'outgoing', id: copyId, sessionId: id, workingDir: member.workingDir,
          sourceDeviceId: source.device, targetDeviceId: target, targetSessionId: copyId, targetProject,
          stage: turn ? 'preparing' : 'transferring',
          ...(move && { move: true, autoContinue: move.autoContinue }), ...(turn && { waitingForTurn: Date.now() }),
        };
        const authority = captureTaskSettlement(record, link);
        settlement = authority;
        authority.writable();
        const prior = read();
        if (prior && !prior.finished) throw new Error('MIGRATION_ALREADY_STARTED');
        if (prior?.record.move && prior.record.stage === 'complete') throw new Error('MIGRATION_TASK_MOVED');
        for (const index of [2, 3]) {
          if (pins[index]) continue;
          current();
          mkdirSync(dirs[index], { mode: 0o700 });
          pins[index] = directory(dirs[index]) ?? denied();
        }
        if (!turn) {
          const live: Live = { record, db };
          transferJob = locked(() => during(live, () => transfer(live, authority, prior?.revision, prior?.record, member)));
          input.background.track(transferJob);
          return transferJob;
        }
        const running = turn;
        const saved = await locked(async () => {
          const exact = () => {
            current();
            authority.writable();
            running.current();
            if (fileIdentity(file + '.bak') || fileIdentity(file) !== prior?.revision ||
                !isDeepStrictEqual(prior ? journal.read(id) : null, prior?.record ?? null)) throw new Error('MIGRATION_ALREADY_STARTED');
            checkMoveSource(member);
          };
          exact();
          await recheck(true);
          const estimate = await estimateTaskSource(scope, members);
          await preflightTaskCopy(record, authority, {
            transferBytes: estimate.bytes, unpackedBytes: estimate.bytes, entries: estimate.fileCount,
            manifestBytes: 0, contextBytes: 0, repositoryBytes: 0,
          }, exact, 0, !!found && !!bindingMark(found).peerBindings);
          const waiting: OutgoingCopy = { ...record, ...(goalBeforeStop && { goalBeforeStop }), peerWait: {
            inputs: await taskWaitInputs(db.client, id, exact),
            witness: waitDirectoryWitnesses(owner, record, member.workingDir, member.providerId).stable,
          } };
          exact();
          journal.save(waiting, exact);
          delivery();
          const revision = fileIdentity(file) ?? denied();
          if (!isDeepStrictEqual(journal.read(id), waiting)) denied();
          return { waiting, revision };
        });
        watch(saved.waiting, saved.revision, running, move?.whenRunning === 'stop', authority);
        return snapshot(source.device, saved.waiting, true);
      }

      const jobState = active.get(id);
      const live = jobState?.db === db ? jobState : undefined;
      if (action.action === 'status') {
        const found = read();
        const saved = found?.record;
        const queued = (!!found?.transferring || !!live?.upload) && await persistedQueuedInputState(scope, id) !== 'none';
        const transferring = !!found?.transferring && !queued;
        const open = !!found && (transferring || found.waiting);
        if (open) observed.set(document, { record: found.record, revision: found.revision, members, generation, db });
        if (live && !(found?.finished && saved?.id === live.record.id)) {
          const record = saved?.id === live.record.id && saved.stage !== 'preparing' ? saved : live.record;
          const cancellableUpload = !!live.upload && !live.cancelling && !queued;
          if (live.upload && cancellableUpload && (!found || found.finished)) {
            live.upload.check();
            observed.set(document, { record, members, generation, db });
          }
          return {
            ...snapshot(source.device, record),
            ...((live.upload || !live.cancelling) && { running: true }),
            ...(live.cancelling && { cancelling: true }),
            ...(cancellableUpload && { cancellable: true }),
            ...(live.progress && { progress: live.progress }),
          };
        }
        if (!saved) return local;
        return { ...snapshot(source.device, saved, watches.has(saved.id)), ...(open && { cancellable: true }) };
      }

      if (action.action === 'cancel' && live?.upload && observation?.record.id === live.record.id) {
        if (observation.db !== db || observation.generation !== generation || observation.record.sessionId !== id ||
            !isDeepStrictEqual(observation.members, members)) denied();
        const upload = live.upload;
        if (await persistedQueuedInputState(scope, id) !== 'none') throw new Error('MIGRATION_TASK_QUEUED');
        current();
        if (active.get(id) !== live || live.upload !== upload) throw new Error('MIGRATION_CANNOT_CANCEL');
        upload.check();
        return upload.cancel();
      }

      if (waitJob || observation?.record.peerWait) {
        const prior = waitJob?.prior ?? observation ?? denied();
        if (prior.generation !== generation || prior.db !== db || prior.record.sessionId !== id || !prior.revision || !validWait(prior.record)) denied();
        const waiting = prior.record;
        const keep = () => {
          current();
          const found = read();
          if (!found?.waiting || found.revision !== prior.revision || !isDeepStrictEqual(found.record, waiting))
            throw new Error(action.action === 'cancel' ? 'MIGRATION_CANNOT_CANCEL' : 'MIGRATION_ALREADY_STARTED');
        };
        if (action.action === 'cancel') {
          return locked(async () => {
            keep();
            const cancelled: OutgoingCopy = { ...withoutWait(waiting), stage: 'cancelled' };
            journal.save(cancelled, keep);
            watches.get(waiting.id)?.stop();
            delivery();
            return snapshot(source.device, cancelled);
          });
        }
        if (action.action !== 'retry' || (!waitJob && watches.has(waiting.id))) throw new Error('MIGRATION_ALREADY_STARTED');
        const member = members[0];
        const readQueueState = async (guard: () => void) => {
          if (await taskWaitInputs(db.client, id, guard) !== waiting.peerWait?.inputs || source.turns?.queued(id))
            return 'queued' as const;
          const persisted = await persistedQueuedInputState({ db: db.client, assertCurrent: guard }, id);
          return source.turns?.queued(id) ? 'queued' as const : persisted;
        };
        keep();
        await source.drain();
        const initialQueueState = await readQueueState(keep);
        if (initialQueueState === 'queued') {
          const earlyKept = await locked(async () => {
            keep();
            await source.drain();
            const state = await readQueueState(keep);
            if (state === 'queued') return keepHere(waiting, keep, 'MIGRATION_KEPT_HERE');
            if (state === 'corrupt') throw new Error('MIGRATION_TASK_QUEUED');
            return null;
          });
          if (earlyKept) return earlyKept;
        } else if (initialQueueState === 'corrupt') {
          throw new Error('MIGRATION_TASK_QUEUED');
        }
        if (waitJob) {
          waitAuthority = () => waitJob.authority.checkWaiting();
          waitAuthority();
        }
        const caps = await remoteCaps(waiting.targetDeviceId);
        check();
        if (!member.providerId || !caps.acpProviders?.includes(member.providerId)) unsupported();
        if (waiting.targetProject && !caps.projects?.includes(waiting.targetProject)) throw new Error('MIGRATION_TARGET_UNKNOWN');
        const authority = waitJob?.authority ?? captureTaskSettlement(waiting, link);
        settlement = authority;
        if (waitJob) authority.checkWaiting();
        else authority.writable();
        const rearm: { turn?: Turn } = {};
        transferJob = locked(async () => {
          const guard = () => {
            keep();
            if (waitJob) authority.checkWaiting();
            else authority.writable();
          };
          guard();
          await source.drain();
          const lockedQueueState = await readQueueState(guard);
          if (lockedQueueState === 'queued') return keepHere(waiting, guard, 'MIGRATION_KEPT_HERE');
          if (lockedQueueState === 'corrupt') throw new Error('MIGRATION_TASK_QUEUED');
          const witnesses = waitDirectoryWitnesses(owner, waiting, member.workingDir, member.providerId);
          if (!samePersistedDigest(witnesses.stable, witnesses.legacy, waiting.peerWait?.witness))
            changed();
          if (source.busy(id)) {
            rearm.turn = source.turns?.capture(id, member.workingDir);
            if (!rearm.turn && waitJob) return keepHere(waiting, guard, 'MIGRATION_TASK_RUNNING');
            if (!rearm.turn) throw new Error('MIGRATION_TASK_RUNNING');
            return snapshot(source.device, waiting);
          }
          assertCopyableSource(member, source.version);
          openTaskProject(member.workingDir, source.profile, true, guard);
          await assertPortableMessages(db.client, id, guard);
          const live: Live = { record: { ...withoutWait(waiting), stage: 'transferring' }, db };
          return during(live, () => transfer(live, authority, prior.revision, waiting, member));
        });
        input.background.track(transferJob);
        const view = await transferJob;
        if (!rearm.turn) return view;
        watch(waiting, prior.revision, rearm.turn, false, authority);
        return snapshot(source.device, waiting, true);
      }

      const prior = observation ?? denied();
      if (waitJob || prior.generation !== generation || prior.db !== db || prior.record.sessionId !== id ||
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
      const attempt: Live = { record: prior.record, db, ...(action.action === 'cancel' && { cancelling: true }) };
      const job = locked(() => during(
        attempt, async () => {
          await source.drain();
          await recheck();
          if (source.busy(id)) throw new Error('MIGRATION_TASK_RUNNING');
          const cancelLocally = () => {
            settlement = undefined;
            const local = () => { pending(); check(); };
            local();
            const settled = localCancellation(pending());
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
              beforeResend: async () => {
                const member = members[0];
                const images = await checkSentImages(db.client, id, expected.peerImages, pending);
                if (expected.move) {
                  const currentRevision = await moveRevisionDigests(db.client, source.profile, member, pending, expected.id,
                    expected.peerGit && { sent: expected.peerGit });
                  if (!samePersistedDigest(currentRevision.stable, currentRevision.legacy, expected.peerMove)) changed();
                  await recheck();
                  if (!sameBindingMark(await movableBindings(db.client, id, pending, owners(), expected.goalBeforeStop), expected)) changed();
                }
                const resending = () => {
                  guard();
                  if (expected.move) {
                    checkMoveSource(member);
                    if (source.busy(id)) throw new Error('MIGRATION_TASK_RUNNING');
                  }
                  images();
                };
                resending();
                return resending;
              },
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
        }));
      input.background.track(job);
      return job;
    }
  }
}
