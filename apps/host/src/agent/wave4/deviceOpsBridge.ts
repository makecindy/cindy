import { SHARED_TASK_CAPABILITY } from '@cindy/device-link';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { createOrcaWorkerLifecycleCommands } from '../../../../desktop/src/main/maker-ipc/orcaWorkerLifecycleCore.js';
import { runShellCommand } from '../../../../desktop/src/main/commands/shellCommandExecutor.js';
import { executePreRunHook } from '../../../../desktop/src/main/scheduler-host/pre-run-hook.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../assembly/domain-admission.js';
import { createAgentTerminationExecutor } from '../../assembly/agent-termination-executor.js';
import { createDeviceTerminalExecutor } from '../../assembly/device-terminal-executor.js';
import { orcaMemberOperations } from '../../assembly/orca-profile-operations.js';
import { assertHostTaskOwner, type HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';
import { cutoverSharedTasks, type SharedTaskCutover } from '../shared-task-cutover.js';
import { createTerminalDocumentHandoff, type TerminalHandoffPorts, type TerminalSource } from '../m10/terminalDocumentHandoff.js';
import { bindCaptureTrafficSettlement } from '../m10/captureTrafficSettlement.js';
import { current, captureWindow, captureDevice, createDeviceOperationOrigin, type OperationAuthority } from '../m10/deviceOperationOrigin.js';
import { createWorkerRolesIdentity } from '../m10/workerRolesIdentity.js';
import { createScheduleHookAuthority } from '../m10/scheduleHookAuthority.js';
import { bindGitReviewWriteSource, type GitReviewSourceWrite, type GitReviewWriteSources } from '../m10/gitReviewWriteSource.js';
import type { HostOrca } from '../orca.js';

type Lease = DomainAdmissionLease & { assertDeliveryCurrent?(): void };
type Roles = Parameters<typeof createWorkerRolesIdentity>[0];
type Origin = ReturnType<typeof createDeviceOperationOrigin>;
type Scheduler = Parameters<Origin['template']>[0];
type Request = HostIpcHandlerContext;
type Hook = Parameters<ReturnType<typeof createScheduleHookAuthority>['authorize']>[1];
type Reporter = Parameters<typeof bindCaptureTrafficSettlement>;
type Shared = Awaited<ReturnType<typeof cutoverSharedTasks>>;
type Deletion = Pick<Shared, 'withSessionDeletion'>;
type Generation = {
  owner: ReturnType<HostTaskWriteAdmissionDeps['readOwnerStamp']>;
  database: NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>;
  originalLease: Lease;
  realm: string;
};
const sharing = new WeakMap<Generation['database'], (source: Generation) => Deletion | undefined>();

export function captureSharedTaskDeletion(source: Generation) {
  return sharing.get(source.database)?.(source);
}

type Terminal = Pick<TerminalHandoffPorts, 'registration' | 'refresh' | 'windows' | 'spawn'> & {
  opener(sender: object): Omit<TerminalSource, 'profile' | 'lease' | 'holdGeneration' | 'ssh'> | null;
};
type Check = () => void;

export interface DeviceAuthority {
  check(): void;
  assertDeliveryCurrent(): void;
}

export interface DeviceOpsPorts extends HostTaskWriteAdmissionDeps {
  profileDir: string;
  admission(): Lease | null;
  heldReason: GitReviewWriteSources['heldReason'];
  captureDeviceAuthority(peer: string, access: 'read' | 'write', authorize: Check): DeviceAuthority | null;
  captureDocument(request: Request): {
    registration: { document: string };
    signal: AbortSignal;
    assertCurrent(): void;
  } | null;
  orca(): Pick<HostOrca, 'workerRoles' | 'workerRolesOwnerId' | 'workerLifecyclePorts' | 'captureMemberRequest' | 'memberPorts' | 'controllerInvoke'> | null;
  maker(): { getSession(id: string): { isTurnRunning(): boolean } | undefined | null } | null;
  mirror?: Roles['mirror'];
  captureMaintenance(): { createFromTemplate?: Scheduler['createFromTemplate'] | null } | null;
  hostSsh(): TerminalSource['ssh'] | null;
  terminal?: Terminal;
  git?: Pick<GitReviewWriteSources, 'getWorktree' | 'isTurnRunning'>;
  approvedHook?: Parameters<typeof createScheduleHookAuthority>[0]['approvedHook'];
  captureReporter?(sender: object): ReturnType<Reporter[1]>;
  log?: Reporter[3];
  sharedTasks?(): SharedTaskCutover | null;
}

function unavailable(): never {
  return throwIpcError('PRECONDITION_FAILED', 'Original device operation authority unavailable');
}

function requireGrant(grant: DeviceAuthority | null) {
  if (typeof grant?.check !== 'function' || typeof grant.assertDeliveryCurrent !== 'function') unavailable();
  grant.check();
  return grant;
}

export function createWave4DeviceOpsBridge(p: DeviceOpsPorts) {
  const lifetime = new AbortController();
  const profile = p.profileDir;

  function capture() {
    const owner = { ...p.readOwnerStamp() };
    const db = getCurrentDbClientSnapshot();
    const lease = p.admission();
    const hold = p.profileHoldGeneration();
    if (!owner.dataOwnerId || !db || db.userId !== owner.dataOwnerId || !lease) unavailable();
    const writeLease = captureDomainAdmission(profile, lease);
    const deliver = () => {
      lifetime.signal.throwIfAborted();
      if (p.profileDir !== profile || lease !== p.admission() || db !== getCurrentDbClientSnapshot()) unavailable();
      assertHostTaskOwner(p, owner);
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    };
    const check = () => {
      deliver();
      p.assertWritable();
      if (p.heldReason() || hold !== p.profileHoldGeneration()) unavailable();
      writeLease();
    };
    check();
    return { owner, db, lease, hold, deliver, check };
  }

  function authority(request?: Request) {
    const scope = capture();
    const origin = getDeviceLinkInvokeContext();
    let grant: DeviceAuthority;
    if (request) {
      if (origin || request.caller !== 'local' || !request.assertCallerAuthorized || !request.callerDocument ||
          !request.nativeHostInstance) unavailable();
      const doc = p.captureDocument(request);
      if (!doc || doc.registration.document !== request.callerDocument) unavailable();
      const verify = () => {
        doc.signal.throwIfAborted();
        doc.assertCurrent();
        scope.deliver();
      };
      grant = { check: verify, assertDeliveryCurrent: verify };
    } else {
      if (!origin || origin.sharedTask || !origin.controllerDeviceId) unavailable();
      grant = requireGrant(p.captureDeviceAuthority(origin.controllerDeviceId,
        origin.channel === 'maker:worker-roles:get' ? 'read' : 'write', scope.deliver));
    }
    const source = { connection: grant, assertCurrent: () => grant.assertDeliveryCurrent() };
    const ports: OperationAuthority = {
      profileDir: profile, profileHoldGeneration: () => p.profileHoldGeneration(),
      isOwnerBoundaryPending: () => p.isOwnerBoundaryPending(), readOwnerStamp: () => p.readOwnerStamp(),
      admission: () => ({ profile: scope.lease.profile, assertCurrent: scope.deliver }),
      assertWritable() { scope.check(); grant.check(); },
      controller: peer => !request && peer === origin?.controllerDeviceId ? source : null,
      document: ctx => request && ctx === request ? source : null,
    };
    return ports;
  }

  function roles(request?: Request) {
    const mirror = p.mirror;
    if (typeof mirror !== 'function') unavailable();
    return createWorkerRolesIdentity({
      ...authority(request), getOrca: () => p.orca(), held: () => !!p.heldReason(),
      mirror: (snapshot, owner) => mirror.call(p, snapshot, owner),
    });
  }

  function workers(request: Request) {
    const scope = captureWindow(authority(request), request);
    const orca = p.orca(), maker = p.maker();
    if (!orca || !maker || orca.workerRolesOwnerId !== scope.owner.dataOwnerId) unavailable();
    const deliver = () => {
      scope.deliver();
      if (p.orca() !== orca || p.maker() !== maker) unavailable();
    };
    const check = () => { scope.check(); deliver(); };
    request.registerReplyCheck?.(() => current(deliver));
    const lifecycle = orca.workerLifecyclePorts(check, deliver);
    const commands = createOrcaWorkerLifecycleCommands(lifecycle);
    return {
      ...orcaMemberOperations<Request>(async (run, target) => {
        const guard = orca.captureMemberRequest(check, target);
        guard();
        const result = await orca.controllerInvoke(guard, () => run(orca.memberPorts, guard));
        deliver();
        return result;
      }),
      async acknowledgeDone(raw: unknown) {
        check();
        const result = await commands.acknowledgeDone(raw);
        deliver();
        return result;
      },
      async archive(raw: unknown) {
        check();
        const result = await commands.archive(raw);
        deliver();
        return result;
      },
    };
  }

  async function testHook(request: Request, input: Hook & { timeoutMs?: number }) {
    const ports = authority(request);
    const scope = captureWindow(ports, request);
    const hooks = createScheduleHookAuthority({ ...ports, approvedHook: p.approvedHook });
    const { targetSessionId, command, workingDir, timeoutMs } = input;
    await hooks.authorize(request, { targetSessionId, command, workingDir });
    const hook = hooks.capture(request, targetSessionId, workingDir ?? null, command);
    if (!hook) unavailable();
    const result = await executePreRunHook({
      command: hook.command, cwd: hook.workingDir, signal: request.signal, timeoutMs,
      executionPaths: { cwd: hook.workingDir, scripts: hook.scripts },
      assertCurrent: () => hook.assertCurrent(),
      stdinPayload: { event: 'schedule-pre-run', scheduleId: 'test', runId: 'test', scheduleName: 'test',
        firedAt: Date.now(), workingDir: hook.workingDir },
    });
    scope.deliver();
    return result;
  }

  function terminate(request: Request, raw: unknown) {
    const scope = captureWindow(authority(request), request);
    const execute = createAgentTerminationExecutor<Request>({
      profileDir: profile, admission: () => p.admission(),
      captureDocument: ctx => ctx === request ? scope.check : null,
    });
    const result = execute(request, raw, request.signal);
    scope.deliver();
    return result;
  }

  function terminal(sender: object, deviceId: string) {
    const ports = p.terminal;
    const ssh = p.hostSsh();
    const opener = ports?.opener(sender);
    if (!ports || !ssh || !opener || typeof ports.spawn !== 'function' || !deviceId ||
        opener.document !== sender || getDeviceLinkInvokeContext()) unavailable();
    const scope = capture();
    const { owner, ownerGeneration, self, signal } = opener;
    const registration = ports.registration(deviceId);
    if (!registration || registration.deviceId !== deviceId) unavailable();
    const deviceSignal = registration.signal;
    const verify = () => {
      scope.deliver();
      signal.throwIfAborted();
      deviceSignal.throwIfAborted();
      const live = ports.opener(sender);
      if (!live || live.document !== sender || live.owner !== owner || live.ownerGeneration !== ownerGeneration ||
          owner !== scope.owner.dataOwnerId || ownerGeneration !== scope.owner.ownerGeneration ||
          live.signal !== signal || live.self !== self || p.terminal !== ports || p.hostSsh() !== ssh ||
          ports.registration(deviceId)?.signal !== deviceSignal) unavailable();
      opener.assertCurrent();
      registration.assertCurrent();
      ssh.assertReplyIdentity();
    };
    const grant = requireGrant(p.captureDeviceAuthority(deviceId, 'read', verify));
    const deliver = () => { verify(); grant.assertDeliveryCurrent(); };
    const check = () => { deliver(); scope.check(); grant.check(); };
    check();
    const lease = {
      profile: scope.lease.profile, assertCurrent: deliver,
      signal: AbortSignal.any([deviceSignal, signal, lifetime.signal]),
    };
    const handoff = createTerminalDocumentHandoff({
      current: source => source !== sender ? null : {
        owner, ownerGeneration, self, document: sender, signal, ssh, lease, profile,
        get holdGeneration() { check(); return scope.hold; },
        assertCurrent: deliver,
      },
      registration: id => id === deviceId ? ports.registration(id) : null,
      refresh(id, abort) { check(); return ports.refresh(id, abort); },
      windows: { handoff(source, id, abort) { check(); return ports.windows.handoff(source, id, abort); } },
      spawn(command, args, options) { check(); return ports.spawn(command, args, options); },
      executor: createDeviceTerminalExecutor,
    });
    let used = false;
    return {
      ...handoff,
      open(name: string) {
        if (used) unavailable();
        used = true;
        return handoff.open(sender, { name, deviceId });
      },
    };
  }

  function traffic(sender: object) {
    const scope = capture();
    const log = p.log;
    if (!log) unavailable();
    return bindCaptureTrafficSettlement(profile, () => {
      scope.deliver();
      const reporter = p.captureReporter?.(sender);
      if (!reporter || reporter.owner !== scope.owner.dataOwnerId ||
          reporter.ownerGeneration !== scope.owner.ownerGeneration) unavailable();
      return reporter;
    }, { profile: scope.lease.profile, assertCurrent: scope.check }, log);
  }

  const projections = new WeakMap<Lease, DomainAdmissionLease>();
  function sessionLease() {
    const lease = p.admission();
    if (!lease) return null;
    let projected = projections.get(lease);
    if (!projected) {
      projected = {
        profile: lease.profile,
        assertCurrent() {
          lifetime.signal.throwIfAborted();
          if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
          else lease.assertCurrent();
        },
      };
      projections.set(lease, projected);
    }
    return projected;
  }
  const review = p.git && bindGitReviewWriteSource(() => ({
    sessionControl: { profile, current: sessionLease },
    heldReason() {
      const lease = p.admission();
      if (!lease) unavailable();
      lease.assertCurrent();
      p.assertWritable();
      return p.heldReason();
    },
    holdGeneration: () => p.profileHoldGeneration(),
    readOwner: () => p.isOwnerBoundaryPending() ? null : p.readOwnerStamp(),
    isTurnRunning(id) {
      const maker = p.maker();
      if (!maker || !p.git) unavailable();
      return p.git.isTurnRunning(id) || maker.getSession(id)?.isTurnRunning() === true;
    },
    getWorktree: () => p.git?.getWorktree() ?? unavailable(),
    isOwnerBoundaryPending: () => p.isOwnerBoundaryPending(),
  }));
  async function git(request: Request, channel: GitReviewSourceWrite, payload: unknown) {
    if (!review || !Object.hasOwn(review.handlers, channel)) unavailable();
    const scope = captureWindow(authority(request), request);
    const maker = p.maker();
    const worktree = p.git?.getWorktree();
    if (!maker || !worktree) unavailable();
    const deliver = () => {
      scope.deliver();
      if (p.maker() !== maker || p.git?.getWorktree() !== worktree) unavailable();
    };
    const result = await review.handlers[channel]([payload], { ...request, assertCallerAuthorized: deliver });
    deliver();
    return result;
  }

  let shared: Shared | undefined;
  let opening: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  async function startSharing() {
    if (shared || opening || stopping || lifetime.signal.aborted) unavailable();
    const input = p.sharedTasks?.();
    if (!input || input.profile !== profile) unavailable();
    const db = getCurrentDbClientSnapshot();
    const hold = p.profileHoldGeneration();
    if (!db || db.userId !== input.owner || db.client !== input.db) unavailable();
    const { connection, credentials, network, client, owner: account } = input;
    const lease = p.admission();
    const { ownerGeneration, dbEpoch, realm, deviceId } = client.original;
    const generation = connection.generation(), serverRoot = network.serverRoot;
    const assertTransfer = () => {
      lifetime.signal.throwIfAborted();
      const owner = p.readOwnerStamp();
      if (p.heldReason() || p.profileHoldGeneration() !== hold || p.isOwnerBoundaryPending() || owner.dataOwnerId !== account ||
          owner.ownerGeneration !== input.client.original.ownerGeneration ||
          getCurrentDbClientSnapshot()?.client !== input.db) unavailable();
      p.assertWritable();
      input.assertTransfer();
    };
    assertTransfer();
    const assertOwner = () => {
      input.assertOwner();
      if (input.connection !== connection || input.credentials !== credentials || input.network !== network ||
          input.client !== client || input.owner !== account || db !== getCurrentDbClientSnapshot() ||
          db.client !== input.db) unavailable();
      assertHostTaskOwner(p, { dataOwnerId: account, ownerGeneration });
    };
    const run = async () => {
      let acquired: Lease | undefined;
      const result = await cutoverSharedTasks({
        ...input, assertTransfer, assertOwner,
        async acquire(check) {
          const admission = await input.acquire(check);
          acquired = admission;
          return admission;
        },
      });
      shared = result;
      lifetime.signal.throwIfAborted();
      if (!lease || lease !== acquired) return;
      const retained = () => {
        assertOwner();
        if (lifetime.signal.aborted || shared !== result || opening || stopping ||
            p.admission() !== lease || p.profileDir !== profile || input.profile !== profile ||
            input.ownerGeneration() !== ownerGeneration || input.dbEpoch() !== dbEpoch ||
            network.realm !== realm || network.serverRoot !== serverRoot || connection.generation() !== generation ||
            connection.deviceId() !== deviceId || connection.owner !== account || connection.realm !== realm ||
            !connection.hasCapability(SHARED_TASK_CAPABILITY)) unavailable();
        if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
        else lease.assertCurrent();
      };
      const deletion = Object.freeze<Deletion>({
        withSessionDeletion(caller, id, remove) {
          if (caller.kind !== 'document' || caller.owner !== account) unavailable();
          const scope = capture();
          const check = () => { retained(); scope.check(); caller.assertCurrent(); };
          check();
          return result.withSessionDeletion({ kind: 'document', owner: account, assertCurrent: check }, id, remove);
        },
      });
      const project = (source: Generation) => {
        if (source.originalLease !== lease || source.realm !== realm || source.owner.dataOwnerId !== account ||
            source.owner.ownerGeneration !== ownerGeneration) return;
        try { retained(); return deletion; } catch { return undefined; }
      };
      sharing.set(db, project);
      lifetime.signal.addEventListener('abort', () => {
        if (sharing.get(db) === project) sharing.delete(db);
      }, { once: true });
    };
    opening = run();
    try { await opening; } finally { opening = undefined; }
  }

  async function sharedCommand(request: Request, channel: 'maker:shared-task' | 'shared-task:account', raw: unknown) {
    if (!shared || opening || stopping || lifetime.signal.aborted) unavailable();
    const scope = captureWindow(authority(request), request);
    const runtime = shared;
    const deliver = () => {
      if (runtime !== shared || stopping) unavailable();
      scope.deliver();
    };
    const check = () => {
      deliver();
      scope.check();
    };
    request.registerReplyCheck?.(() => current(deliver));
    check();
    const result = await runtime[channel]({
      kind: 'document', owner: scope.owner.dataOwnerId!, assertCurrent: check, assertDeliveryCurrent: deliver,
    }, raw);
    deliver();
    return result;
  }

  function close() {
    lifetime.abort();
    return stopping ??= (async () => {
      await opening?.catch(() => {});
      await shared?.stop();
      shared = undefined;
      await review?.drain();
    })().catch(error => { stopping = undefined; throw error; });
  }

  return {
    terminal, traffic, testHook, terminate, workers, git, startSharing, sharedCommand, close,
    async nativeRoles(request: Request, channel: Parameters<ReturnType<typeof roles>['native']>[1], args: readonly unknown[]) {
      return roles(request).native(request, channel, args);
    },
    async deviceRoles(...args: Parameters<ReturnType<typeof roles>['device']>) {
      return roles().device(...args);
    },
    localCommand(request: Request, raw: unknown) {
      return createDeviceOperationOrigin(authority(request)).local(request, raw, runShellCommand);
    },
    captureCommand() {
      return captureDevice(authority(), 'desktop-cmd:run');
    },
    async template(raw: unknown, signal: AbortSignal, reply: (check: () => boolean) => void) {
      const origin = createDeviceOperationOrigin(authority());
      const maintenance = p.captureMaintenance();
      if (!maintenance?.createFromTemplate) unavailable();
      return origin.template({ createFromTemplate: maintenance.createFromTemplate }, raw, signal, reply);
    },
  };
}
