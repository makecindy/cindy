import type { ProviderView } from '@cindy/model-providers';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import type { GhostNewTaskReadScope } from '../../../../desktop/src/main/cindy-brain/ghostNewTaskRouteCore.js';
import { isSessionSharedTaskActive } from '../../../../desktop/src/main/device-link/sharedTaskDispatch.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { RemoteAgentRunClient, remoteAgentInvoker } from '../../../../desktop/src/main/remote-agent/controller/runClient.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { PluginViewUsageActivation } from '../../../../desktop/src/shared/pluginUsage.js';
import type { DomainAdmissionLease } from '../../assembly/domain-admission.js';
import type { RequestDocumentScope } from '../../assembly/request-document.js';
import type { SharedWiringServices } from '../../assembly/wiring/services.js';
import type { createHostDeviceLink } from '../../device-link.js';
import type { createHostPluginGateway } from '../../plugins/gateway.js';
import type { createHostPluginRuntime } from '../../plugins/runtime.js';
import type { HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';
import { createHostScheduleAgentLocation } from '../scheduler-agent-location.js';
import { createPluginAnswerSource, type PluginAnswerPorts } from './plugin43/answers.js';
import { createPluginCards } from './plugin43/cards.js';
import { createPluginMailRemoteSource } from './plugin43/mailRemote.js';
import { createPluginTaskRouteRuntime, type TaskRouteCatalog, type TaskRouteUsage } from './plugin43/taskRoute.js';
import { createPluginUsageRuntime } from './plugin43/usage.js';
import {
  createPluginCardMailPickerCore,
  type CardActionDispatchResult,
} from './pluginCardMailPickerCore.js';

type HostPluginRuntime = Awaited<ReturnType<typeof createHostPluginRuntime>>;
type HostDeviceLink = ReturnType<typeof createHostDeviceLink>;
type HostPluginGateway = Pick<ReturnType<typeof createHostPluginGateway>, 'answerPluginCall'>;
type LiveDevice = ReturnType<SharedWiringServices['readPluginInteractionSources']>['device'];
type Lease = DomainAdmissionLease & { assertDeliveryCurrent?(): void };
type MountedCards = ReturnType<HostPluginRuntime['mountCardDelivery']>;

export interface PluginInteractionGrant extends RequestDocumentScope {
  assertBeforeCommit(): void;
  assertDeliveryCurrent?(): void;
}

export interface PluginInteractionCorePorts {
  readonly profileDir: string;
  readonly admission: HostTaskWriteAdmissionDeps;
  lease(): Lease | null;
  isHeldForDesktop(): boolean;
  plugins(): HostPluginRuntime | null;
  device(): LiveDevice;
  gateway(): HostPluginGateway | null;
  capturePluginAnswer: SharedWiringServices['capturePluginAnswer'];
  captureTaskSource?: PluginAnswerPorts['captureTaskSource'];
  getLiveSession(id: string): { readonly instanceId: string } | undefined;
  localViews(scope: GhostNewTaskReadScope): Promise<ProviderView[]>;
  localAgents(): readonly string[];
  pluginBaseUrl(): string;
  onViewUsageRecorded?(event: PluginViewUsageActivation & { subjectId: string }): void;
  onTaskRouteUsageRecorded?(usage: TaskRouteUsage): void;
  onCardActionAccepted?(event: {
    pluginId: string;
    kind: string;
    clickId: string;
    sessionId: string | null;
    subjectId: string;
  }): void;
  cardMailTempDir?(): string;
  now?(): number;
  warn(message: string, fields: Record<string, unknown>): void;
}

type RemoteCardDevice = Pick<HostDeviceLink,
  'canAuthorize' | 'getRemoteLinkCloseEpoch' | 'captureRemoteAgentAccess' | 'invokeRemoteAgent'>;
type CatalogDevice = Pick<HostDeviceLink,
  'listAccountDevices' | 'captureRemoteAgentAccess' | 'invokeRemoteAgent' | 'invokeGuardedProviderCatalog'>;

function unavailable(message = 'Original plugin interaction runtime unavailable'): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

function asRemoteCardDevice(device: LiveDevice): RemoteCardDevice | null {
  if (!device || typeof device.canAuthorize !== 'function' || typeof device.getRemoteLinkCloseEpoch !== 'function' ||
      typeof device.invokeRemoteAgent !== 'function') return null;
  return device as RemoteCardDevice;
}

function asCatalogDevice(device: LiveDevice): CatalogDevice | null {
  if (!device || typeof device.listAccountDevices !== 'function' || typeof device.invokeRemoteAgent !== 'function' ||
      typeof device.invokeGuardedProviderCatalog !== 'function') return null;
  return device as CatalogDevice;
}

export function createWave4PluginInteractionCore(ports: PluginInteractionCorePorts) {
  const grants = new WeakMap<HostIpcHandlerContext, PluginInteractionGrant>();
  const mounted = new WeakMap<HostPluginRuntime, MountedCards>();
  const receivers = new WeakMap<HostPluginRuntime, ReturnType<typeof createPluginCards>>();

  function readSession(id: string) {
    const db = getCurrentDbClientSnapshot();
    if (!db?.client.withMemberDatabase) return null;
    const row = db.client.withMemberDatabase(handle => handle.prepare(
      "SELECT id, status, remote_host_id AS remoteHostId, cleared_at AS clearedAt, created_at AS createdAt FROM sessions WHERE id=? AND status != 'deleted' LIMIT 1",
    ).get(id) as { id: string; status: string; remoteHostId: string | null; clearedAt: number | null; createdAt: number } | undefined);
    if (!row) return null;
    const record = `${db.clientEpoch}:${row.status}:${row.createdAt}:${row.clearedAt ?? ''}`;
    const generation = ports.getLiveSession(id)?.instanceId ?? record;
    return {
      id: row.id,
      active: row.status === 'active',
      remoteHostId: row.remoteHostId ?? null,
      clearedAt: row.clearedAt ?? null,
      sharedTask: isSessionSharedTaskActive(id),
      sessionGeneration: generation,
      instance: generation,
      record,
    };
  }

  function captureDocument(caller: HostIpcHandlerContext, replyLease: Pick<Lease, 'assertCurrent'>): RequestDocumentScope | null {
    const grant = grants.get(caller);
    if (!grant || !caller.registerReplyCheck) return null;
    const check = () => {
      grant.assertCurrent();
      replyLease.assertCurrent();
    };
    check();
    caller.registerReplyCheck(() => {
      try {
        check();
        return true;
      } catch {
        return false;
      }
    });
    return { registration: grant.registration, signal: grant.signal, assertCurrent: check };
  }

  async function withGrant<T>(request: HostIpcHandlerContext, grant: PluginInteractionGrant, run: () => Promise<T>): Promise<T> {
    grants.set(request, grant);
    try {
      return await run();
    } finally {
      grants.delete(request);
    }
  }

  const mailRemote = createPluginMailRemoteSource({
    profileDir: ports.profileDir,
    admission: () => ports.lease(),
    readOwnerStamp: () => ports.admission.readOwnerStamp(),
    isOwnerBoundaryPending: () => ports.admission.isOwnerBoundaryPending(),
    profileHoldGeneration: () => ports.admission.profileHoldGeneration(),
    isHeldForDesktop: () => ports.isHeldForDesktop(),
    plugins: () => ports.plugins(),
    device: () => asRemoteCardDevice(ports.device()),
    session: id => readSession(id),
  });

  const usage = createPluginUsageRuntime({
    profileDir: ports.profileDir,
    admission: ports.admission,
    lease: () => ports.lease(),
    plugins: () => ports.plugins(),
    pluginBaseUrl: () => ports.pluginBaseUrl(),
    captureDocument,
    onUsageRecorded: event => ports.onViewUsageRecorded?.(event),
  });

  const scheduleLocations = createHostScheduleAgentLocation(() => asCatalogDevice(ports.device()));
  const catalog: TaskRouteCatalog = {
    async localViews(scope) {
      scope.signal.throwIfAborted();
      if (!scope.isCurrent()) unavailable('Plugin task route target changed');
      const views = await ports.localViews(scope);
      scope.signal.throwIfAborted();
      if (!scope.isCurrent()) unavailable('Plugin task route target changed');
      return views;
    },
    localAgents: () => ports.localAgents(),
    remoteViews: (agentDeviceId, scope) => scheduleLocations.readGuardedProviderCatalog(agentDeviceId, scope),
    async harnessInstalled(agent, agentDeviceId, scope) {
      scope.signal.throwIfAborted();
      if (!scope.isCurrent()) return false;
      if (!agentDeviceId) return ports.localAgents().includes(agent);
      const device = asCatalogDevice(ports.device());
      if (!device) return false;
      let access: ReturnType<CatalogDevice['captureRemoteAgentAccess']>;
      try {
        access = device.captureRemoteAgentAccess(agentDeviceId, true);
      } catch {
        scope.signal.throwIfAborted();
        if (!scope.isCurrent()) unavailable('Plugin task route target changed');
        return false;
      }
      const assertCurrent = () => {
        scope.signal.throwIfAborted();
        if (!scope.isCurrent() || asCatalogDevice(ports.device()) !== device) unavailable('Plugin task route target changed');
        access();
      };
      try {
        assertCurrent();
        const { devices } = await device.listAccountDevices({ signal: scope.signal, assertCurrent });
        assertCurrent();
        const target = devices.find(item => item.deviceId === agentDeviceId && !item.isSelf);
        if (!target || !target.online || !target.controlEnabled || !target.remoteControlEnabled) return false;
        const caps = await RemoteAgentRunClient.caps(remoteAgentInvoker(agentDeviceId, (peer, channel, args) => {
          if (peer !== agentDeviceId) unavailable('Plugin task route target changed');
          return device.invokeRemoteAgent(peer, channel, args, {
            beforeDispatch: assertCurrent,
            noResultCache: true,
            cancelBeforeWrite: scope.signal,
          });
        }));
        assertCurrent();
        return caps.virtualWorkspace === true && caps.agents.some(item => item.kind === agent && item.available);
      } catch (error) {
        scope.signal.throwIfAborted();
        if (!scope.isCurrent()) throw error;
        return false;
      }
    },
  };

  const taskRoute = createPluginTaskRouteRuntime({
    profileDir: ports.profileDir,
    admission: ports.admission,
    lease: () => ports.lease(),
    plugins: () => ports.plugins(),
    gateway: () => ports.plugins()?.taskPlugins.getGhostSubscriptionGateway() ?? null,
    catalog: () => catalog,
    pluginBaseUrl: () => ports.pluginBaseUrl(),
    captureDocument,
    onUsageRecorded: event => ports.onTaskRouteUsageRecorded?.(event),
    warn: (message, fields) => ports.warn(message, fields),
  });

  const answered = new WeakSet<HostIpcHandlerContext>();
  const answer = createPluginAnswerSource({
    captureTaskSource(request, registration, id, instance) {
      const grant = grants.get(request);
      if (!grant || grant.registration !== registration) unavailable();
      const source = ports.captureTaskSource?.(request, registration, id, instance);
      if (!source) return null;
      return {
        lease: source.lease,
        assertCurrent() {
          grant.assertBeforeCommit();
          const row = readSession(id);
          if (!row?.active || row.instance !== instance) unavailable();
          source.assertCurrent();
        },
      };
    },
    profileDir: ports.profileDir,
    lease: () => ports.lease(),
    readOwnerStamp: () => ports.admission.readOwnerStamp(),
    isOwnerBoundaryPending: () => ports.admission.isOwnerBoundaryPending(),
    profileHoldGeneration: () => ports.admission.profileHoldGeneration(),
    isHeldForDesktop: () => ports.isHeldForDesktop(),
    plugins: () => ports.plugins(),
    gateway: () => ports.gateway(),
    device: () => asRemoteCardDevice(ports.device()),
    capturePluginAnswer: ports.capturePluginAnswer,
    session: id => readSession(id),
    captureDocument,
  });

  const mailPicker = createPluginCardMailPickerCore({
    admission: ports.admission,
    lease: () => ports.lease(),
    plugins: () => ports.plugins(),
    pluginBaseUrl: () => ports.pluginBaseUrl(),
    tempDir: ports.cardMailTempDir,
    hasPendingAttachmentPath: (runtime, path) => runtime.hasPendingMailAttachment(path),
    now: ports.now,
    onCardActionAccepted: ports.onCardActionAccepted,
  });

  function ensureCardsMounted(runtime: HostPluginRuntime) {
    const existing = receivers.get(runtime);
    if (existing) return existing;
    if (!runtime.current()) unavailable('Plugin card runtime unavailable');
    const handle = runtime.mountCardDelivery(delivery => {
      const cards = createPluginCards({
        ...delivery,
        send(id, generation, event) {
          const sent = delivery.send(id, generation, event);
          if (sent && event.name === 'card-action' && !event.formChange) runtime.recordPluginCall?.(id, 'card-action', 'user');
          return sent;
        },
        admission: () => ports.lease(),
        holdGeneration: () => ports.admission.profileHoldGeneration(),
        usage: { recordAccepted: mailPicker.recordAccepted },
        available: route => runtime.taskPlugins.isPluginModelRouteAvailableNow(route),
        pick: mailPicker.pick,
        stage: (sessionId, bytes, ext) => mailPicker.stage(sessionId, bytes, ext, runtime),
        materialize: async () => unavailable('Card attachment upload requires mobile page transport'),
      });
      return {
        ...cards,
        close() {
          mailPicker.disposeForRuntime(runtime);
          cards.close();
        },
      };
    });
    mounted.set(runtime, handle);
    receivers.set(runtime, handle.receiver);
    return handle.receiver;
  }

  async function cardAction(
    request: HostIpcHandlerContext,
    grant: PluginInteractionGrant,
    raw: unknown,
  ): Promise<CardActionDispatchResult> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throwIpcError('INVALID_PARAMS', 'Invalid card action envelope');
    }
    const envelope = raw as Record<string, unknown>;
    const runtime = ports.plugins() ?? unavailable('Plugin card runtime unavailable');
    const cards = ensureCardsMounted(runtime);
    if (envelope.phase === 'begin-mail-pick') {
      if (typeof envelope.callId !== 'string' || typeof envelope.actionId !== 'string') {
        throwIpcError('INVALID_PARAMS', 'Invalid mail attachment pick request');
      }
      return mailPicker.beginMailPick(
        request,
        grant,
        runtime,
        callId => cards.isPendingLocked(callId),
        {
          callId: envelope.callId,
          actionId: envelope.actionId,
          formValues: envelope.formValues,
        },
      );
    }
    if (envelope.phase === 'cancel-mail-pick') {
      if (typeof envelope.ticket !== 'string' || !envelope.ticket) {
        throwIpcError('INVALID_PARAMS', 'Invalid mail attachment cancel ticket');
      }
      return mailPicker.cancelMailPick(request, grant, envelope.ticket);
    }
    if (envelope.phase === 'commit-mail-pick') {
      if (
        typeof envelope.ticket !== 'string'
        || !envelope.ticket
        || typeof envelope.callId !== 'string'
        || typeof envelope.actionId !== 'string'
      ) {
        throwIpcError('INVALID_PARAMS', 'Invalid mail attachment commit request');
      }
      return mailPicker.commitMailPick(
        request,
        grant,
        runtime,
        {
          ticket: envelope.ticket,
          selection: envelope.selection,
          callId: envelope.callId,
          actionId: envelope.actionId,
          prompt: envelope.prompt,
          formValues: envelope.formValues,
          modelSelection: envelope.modelSelection,
        },
        (args, pick) => cards.action(request, grant, args, pick),
      );
    }
    if (envelope.phase === 'dispatch') {
      if (typeof envelope.callId !== 'string' || typeof envelope.actionId !== 'string') {
        throwIpcError('INVALID_PARAMS', 'Invalid card action payload');
      }
      return cards.action(request, grant, [
        envelope.callId,
        envelope.actionId,
        envelope.prompt,
        envelope.formValues,
        envelope.formChange === true,
        envelope.modelSelection,
      ]);
    }
    throwIpcError('INVALID_PARAMS', 'Unknown card action phase');
  }

  return {
    cardAction,
    cardGetRemote(request: HostIpcHandlerContext, grant: PluginInteractionGrant, args: readonly unknown[]) {
      const invoke = mailRemote('ghosts:card:get-remote', request, grant) ?? unavailable();
      return invoke(args);
    },
    cardPendingSnapshot(request: HostIpcHandlerContext, grant: PluginInteractionGrant) {
      const runtime = ports.plugins() ?? unavailable('Plugin card runtime unavailable');
      return ensureCardsMounted(runtime).snapshot(request, grant);
    },
    mailPreview(request: HostIpcHandlerContext, grant: PluginInteractionGrant, args: readonly unknown[]) {
      const invoke = mailRemote('ghosts:mail-preview', request, grant) ?? unavailable();
      return invoke(args);
    },
    recordViewActivation(request: HostIpcHandlerContext, grant: PluginInteractionGrant, raw: unknown) {
      return withGrant(request, grant, () => usage.recordViewActivation(request, raw));
    },
    startTaskRoute(request: HostIpcHandlerContext, grant: PluginInteractionGrant, pluginId: unknown, data: unknown) {
      return withGrant(request, grant, () => taskRoute.route(request, pluginId, data));
    },
    answerPluginCallLocal(request: HostIpcHandlerContext, grant: PluginInteractionGrant, sessionId: unknown, raw: unknown) {
      if (typeof sessionId !== 'string') throwIpcError('INVALID_PARAMS', 'ANSWER_CALL_INVALID_REQUEST');
      if (answered.has(request)) unavailable();
      answered.add(request);
      return withGrant(request, grant, () => answer.local(request, sessionId, raw));
    },
    answerPluginCallRemote: answer.remote,
    mountCardsForRuntime: ensureCardsMounted,
    activeMailPickTicketCount: mailPicker.activeTicketCount,
    disposeCardsForRuntime(runtime: HostPluginRuntime) {
      mounted.get(runtime)?.close();
      mounted.delete(runtime);
      receivers.delete(runtime);
      mailPicker.disposeForRuntime(runtime);
    },
  };
}
