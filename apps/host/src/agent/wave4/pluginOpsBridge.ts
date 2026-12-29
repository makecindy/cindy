import { realpathSync } from 'node:fs';
import { isScopedPeer } from '@cindy/device-link';
import { RICH_ANSWER_CALL_CHANNEL } from '@cindy/maker-shared/rich-answer';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { parseAnswerPluginCall } from '../../../../desktop/src/main/mcp-apps/answerPluginCall.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { findInstalledGhostForDeliveryTarget, installedGhostStoragePart, isPluginInstanceKey } from '../../../../desktop/src/shared/pluginIdentity.js';
import { acquireDocumentPanelSlot, panelSlotToken, releaseDocumentPanelSlot } from '../../../../desktop/src/main/cindy-brain/pluginWindowRepliesCore.js';
import type { GhostConfirmPush } from '../../../../desktop/src/main/cindy-brain/ghostConfirmDialogBridge.js';
import type { GhostInstallConsentPrompt } from '../../../../desktop/src/main/cindy-brain/ghostInstallConsent.js';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../assembly/domain-admission.js';
import { assemblePluginInteractions, pluginInteractionCommands } from '../../assembly/plugin-interactions-stage5.js';
import { createPluginContributionsStage5, type PluginContributionPorts } from '../../assembly/plugin-contributions-stage5.js';
import { createPluginHandoffAuthorStage5 } from '../../assembly/plugin-handoff-author-stage5.js';
import type { createPluginPublisherConfirmStage5 } from '../../assembly/plugin-publisher-confirm-stage5.js';
import { createLibraryOperations, type LibraryOperationPorts } from '../../plugins/presweep/libraryOperations.js';
import type { createHostPluginRuntime } from '../../plugins/runtime.js';
import { createPluginWindowReplySource } from '../presweep/pluginWindowReplies.js';

type Runtime = Awaited<ReturnType<typeof createHostPluginRuntime>>;
type Plugins = Pick<Runtime, 'ownerId' | 'profileDir' | 'assertCurrent' | 'assertPluginAvailable' | 'getHostToolGhost'
  | 'captureMutationOwner' | 'acquireMutationLease' | 'cards' | 'mailCards' | 'dispatcher' | 'library' | 'archiveServices'>
  & { manager: Pick<Runtime['manager'], 'runExclusiveMutation' | 'listReadOnly'> };
type Replies = Parameters<typeof createPluginWindowReplySource>[0];
type Sources = Parameters<typeof assemblePluginInteractions>[0];
const commandsForWindow = pluginInteractionCommands.filter(key =>
  key !== 'ghosts:acknowledge-retirement' && key !== 'ghosts:usage-summary');
type Command = typeof commandsForWindow[number];
type Author = Parameters<typeof createPluginHandoffAuthorStage5>[0];
type Lease = DomainAdmissionLease & { assertDeliveryCurrent?(): void };
type Guard = () => void;
type Request = Pick<HostIpcHandlerContext, 'signal' | 'owner' | 'assertCallerAuthorized' | 'registerReplyCheck'>;
type Registration = { connection: symbol; signal: AbortSignal; owner: HostIpcOwnerStamp; document: string };
type DocumentScope = { registration: Registration; signal: AbortSignal; assertCurrent(): void };
type Confirm = Omit<GhostConfirmPush, 'requestId'>;
interface Confirmations {
  confirmDocument(scope: DocumentScope, prompt: Confirm): Promise<boolean>;
  installDocument(scope: DocumentScope, prompt: Parameters<GhostInstallConsentPrompt>[0]): Promise<boolean>;
}
interface Panel {
  acquire(id: string, requestId?: string, scope?: string): Promise<{ acquired: boolean; token: string | null }>;
  release(id: string, token: string, scope?: string): boolean;
}
interface View extends NonNullable<ReturnType<Replies['windowForDocument']>> {
  registration: Registration;
  panel?: Panel;
}
type Device = {
  canAuthorize(id: string): boolean;
  captureRemoteAgentAccess(id: string, readOnly: boolean): Guard & { assertDeliveryCurrent?: Guard };
  getRemoteLinkCloseEpoch(id: string): number;
};
type Session = NonNullable<ReturnType<PluginContributionPorts['session']>> & { instance: string | object };
interface Origin {
  plugins: Plugins;
  document: DocumentScope;
  view: View;
  assertCurrent: Guard;
  assertDeliveryCurrent: Guard;
  confirm(prompt: Confirm): Promise<boolean>;
  install: GhostInstallConsentPrompt;
}
export interface PluginOpsPorts extends Omit<Replies, 'windowForDocument'> {
  plugins(): Plugins | null;
  windowForDocument?(document: string): View | null;
  captureDocument?(caller: HostIpcHandlerContext, replyLease: Pick<Lease, 'assertCurrent'>): DocumentScope | null;
  targetedConfirmations?(): Confirmations | null;
  interaction?(origin: Origin): Pick<Sources, 'commands' | 'pending' | 'logic'>;
  library?(origin: Origin): Pick<LibraryOperationPorts, 'bareOffer' | 'capture' | 'warn'>;
  ownerScopeKey?(): string | null;
  device?(): Device | null;
  gateway?(): PluginContributionPorts['gateway'] | null;
  session?(id: string): Session | null;
  author?(origin: Origin): Omit<Author, 'owner' | 'profileHoldGeneration' | 'capture'>;
  publisher?(): ReturnType<typeof createPluginPublisherConfirmStage5> | null;
  contributions?(origin: Origin): Pick<PluginContributionPorts, 'query' | 'reviews' | 'payload'>;
}

function refuse(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original plugin operation unavailable');
}

function requireOriginal(condition: unknown): asserts condition {
  if (!condition) refuse();
}

function installed(plugins: Plugins, id: string) {
  const ghost = plugins.getHostToolGhost(id);
  if (!ghost || !ghost.enabled || ghost.approval.state !== 'approved' || !ghost.approval.revision ||
      installedGhostStoragePart(ghost) !== id) return null;
  return { id, manifestId: ghost.manifest.id, revision: ghost.approval.revision, supported: ghost.manifest.library === true };
}

export function createWave4PluginOpsBridge(ports: PluginOpsPorts) {
  type Slot = { id: string; scope?: string; revision: string; panel: Panel; frame: object | null };
  const panels = new WeakMap<Registration, Map<string, Slot>>();
  const queues = new WeakMap<Registration, Map<string, Slot>>();
  const windowForDocument = (id: string) => ports.windowForDocument?.(id) ?? null;
  const reply = createPluginWindowReplySource({
    profileDir: ports.profileDir, lease: () => ports.lease(), windowForDocument,
    readOwnerStamp: () => ports.readOwnerStamp(), profileHoldGeneration: () => ports.profileHoldGeneration(),
    isOwnerBoundaryPending: () => ports.isOwnerBoundaryPending(), isHeldForDesktop: () => ports.isHeldForDesktop(),
  });

  function capture(request: Request) {
    const owner = { ...request.owner }, lease: Lease = ports.lease() ?? refuse();
    const authorize = request.assertCallerAuthorized ?? refuse();
    const register = request.registerReplyCheck ?? refuse();
    const plugins = ports.plugins() ?? refuse();
    const { manager, cards, mailCards, dispatcher, library } = plugins;
    const { signal } = request;
    const generation = ports.profileHoldGeneration();
    const assertLease = captureDomainAdmission(ports.profileDir, lease);
    const context = () => {
      signal.throwIfAborted();
      requireOriginal(request.signal === signal);
      authorize();
      requireOriginal(owner.dataOwnerId && !ports.isOwnerBoundaryPending() && matchesHostIpcOwnerStamp(owner, request.owner)
        && matchesHostIpcOwnerStamp(owner, ports.readOwnerStamp()) && plugins.ownerId === owner.dataOwnerId
        && ports.lease() === lease && ports.plugins() === plugins && plugins.manager === manager && plugins.cards === cards
        && plugins.dispatcher === dispatcher && plugins.mailCards === mailCards && plugins.library === library
        && realpathSync.native(plugins.profileDir) === lease.profile && realpathSync.native(ports.profileDir) === lease.profile);
      plugins.assertCurrent();
    };
    const write = () => {
      context();
      requireOriginal(!ports.isHeldForDesktop() && ports.profileHoldGeneration() === generation);
      assertLease();
      plugins.assertPluginAvailable();
    };
    const deliver = () => {
      if (typeof lease.assertDeliveryCurrent !== 'function') return write();
      context();
      lease.assertDeliveryCurrent();
    };
    write();
    const onReply = (check: Guard) => register(() => {
      try { check(); return true; } catch { return false; }
    });
    const scope = () => {
      context();
      return { owner: owner.dataOwnerId!, ownerGeneration: owner.ownerGeneration,
        held: ports.isHeldForDesktop(), profileHoldGeneration: ports.profileHoldGeneration() };
    };
    return { write, deliver, onReply, scope, lease, plugins, owner, generation };
  }

  function local(caller: HostIpcHandlerContext) {
    const id = caller.callerDocument;
    requireOriginal(id && caller.caller === 'local' && !getDeviceLinkInvokeContext());
    const base = capture(caller);
    const document = ports.captureDocument?.(caller, { assertCurrent: base.deliver }) ?? refuse();
    const view = windowForDocument(id) ?? refuse();
    const { registration } = document;
    const { target } = view, frame = target.document;
    const confirmations = ports.targetedConfirmations?.();
    const original = () => {
      document.signal.throwIfAborted();
      registration.signal.throwIfAborted();
      requireOriginal(frame && caller.callerDocument === id && document.registration === registration
        && registration.document === id && matchesHostIpcOwnerStamp(registration.owner, base.owner)
        && windowForDocument(id) === view && view.registration === registration && view.callerDocument === id
        && view.target === target && target.document === frame && matchesHostIpcOwnerStamp(view.owner, base.owner));
      view.assertCurrent();
    };
    const check = () => { original(); document.assertCurrent(); base.write(); };
    const deliver = () => { original(); base.deliver(); };
    check();
    base.onReply(deliver);
    let prompted = false;
    async function ask(send: (source: Confirmations) => Promise<boolean>) {
      check();
      requireOriginal(!prompted && confirmations && ports.targetedConfirmations?.() === confirmations);
      prompted = true;
      const allowed = await send(confirmations);
      check();
      requireOriginal(ports.targetedConfirmations?.() === confirmations);
      return allowed === true;
    }
    const origin: Origin = {
      plugins: base.plugins, view, document: { registration, signal: document.signal, assertCurrent: check },
      assertCurrent: check, assertDeliveryCurrent: deliver,
      confirm: prompt => ask(source => source.confirmDocument(origin.document, prompt)),
      install: prompt => ask(source => source.installDocument(origin.document, prompt)),
    };
    return { base, origin, check, deliver, confirmations };
  }

  async function interact(caller: HostIpcHandlerContext, command: Command, args: readonly unknown[]) {
    requireOriginal(commandsForWindow.includes(command) && Array.isArray(args));
    const { base, origin, check, deliver, confirmations } = local(caller);
    const { view, plugins, document } = origin;
    if (command === 'ghosts:form:resolve' || command === 'ghosts:model-picker:resolve' ||
        command === 'forge-oidc-install:resolve-confirm') {
      requireOriginal(args.length === 1);
      const result = await reply({ ...caller, assertCallerAuthorized: deliver }, command, args[0]);
      deliver();
      return result;
    }
    const library = command.startsWith('ghosts:library-');
    const bindings = library ? ports.library?.(origin) ?? refuse() : undefined;
    const owner = ports.ownerScopeKey?.();
    const operations = bindings && createLibraryOperations({
      profileDir: ports.profileDir, lease: () => ports.lease(), runtime: () => ports.plugins(),
      owner() {
        if (!owner || owner !== ports.ownerScopeKey?.()) return null;
        return { id: plugins.ownerId, scope: owner };
      },
      target: id => installed(plugins, id),
      bareOffer: target => bindings.bareOffer(target), warn: error => bindings.warn(error),
      exclusive: run => plugins.manager.runExclusiveMutation(() => { check(); return run(); }),
      beginMutation() { check(); return plugins.acquireMutationLease(plugins.captureMutationOwner()); },
      capture(source, key, id) {
        requireOriginal(source === caller && key === command);
        const captured = bindings.capture(source, key, id) ?? refuse();
        return { ...captured, signal: AbortSignal.any([captured.signal, document.signal, caller.signal]),
          assertCurrent() { deliver(); captured.assertCurrent(); } };
      },
    });
    const acquire = command === 'ghosts:acquire-panel-slot', release = command === 'ghosts:release-panel-slot';
    if (command === 'ghosts:request-task-approval' || command === 'ghosts:request-ui-approval') requireOriginal(confirmations);
    const views = library || acquire || release ? undefined : ports.interaction?.(origin) ?? refuse();
    const commands = { ...views?.commands };
    let committedPanel: (() => unknown) | undefined;
    if (acquire || release) {
      const panel = view.panel ?? refuse();
      const id = args[0];
      requireOriginal(isPluginInstanceKey(id));
      const target = installed(plugins, id) ?? refuse();
      const scope = args[2] === undefined ? undefined : panelSlotToken(args[2], 'scope', 512);
      const slots = panels.get(view.registration) ?? new Map<string, Slot>();
      panels.set(view.registration, slots);
      const queued = queues.get(view.registration) ?? new Map<string, Slot>();
      queues.set(view.registration, queued);
      const current = () => {
        deliver();
        requireOriginal(view.panel === panel && installed(plugins, id)?.revision === target.revision);
      };
      commands[command] = () => ({
        assertCurrent: current,
        async run(valid) {
          valid();
          if (release) {
            const token = panelSlotToken(args[1], 'token');
            const held = slots.get(token), entry = held ?? queued.get(token);
            requireOriginal(entry?.id === id && entry.scope === scope && entry.revision === target.revision && entry.panel === panel && entry.frame === view.target.document);
            (held ? slots : queued).delete(token);
            const result = releaseDocumentPanelSlot(() => { valid(); return true; }, () => panel.release(id, token, scope));
            if (result.released) committedPanel = () => { current(); return result; };
            return result;
          }
          const request = args[1] === undefined ? undefined : panelSlotToken(args[1], 'requestId');
          const waiting: Slot = { id, scope, revision: target.revision, panel, frame: view.target.document };
          if (request !== undefined) queued.set(request, waiting);
          const grant = await acquireDocumentPanelSlot(() => {
            try { valid(); return true; } catch { return false; }
          }, () => panel.acquire(id, request, scope), token => panel.release(id, token, scope))
            .finally(() => { if (request !== undefined && queued.get(request) === waiting) queued.delete(request); });
          if (grant.acquired && grant.token) {
            slots.set(grant.token, { id, scope, revision: target.revision, panel, frame: view.target.document });
            committedPanel = () => { current(); return grant; };
          }
          return grant;
        },
      });
      base.onReply(current);
    }
    const run = assemblePluginInteractions({
      profileDir: ports.profileDir, lease: () => ports.lease(), commands, library: operations,
      pending: views?.pending,
      logic(source) {
        const logic = views?.logic?.(source) ?? refuse();
        const target = installed(plugins, logic.id) ?? refuse();
        const current = () => {
          deliver();
          logic.assertCurrent();
          requireOriginal(logic.id === target.id && installed(plugins, target.id)?.revision === target.revision);
        };
        base.onReply(current);
        return { ...logic, assertCurrent: current };
      },
      authority: { owner: () => ports.readOwnerStamp().dataOwnerId,
        profileHoldGeneration: () => ports.profileHoldGeneration(), assertWritable: check },
      capture: () => ({ assertCurrent: check, assertDeleteReceiptAllowed: deliver }),
    });
    try { return await run(caller, command, args); }
    catch (error) {
      if (committedPanel && (ports.isHeldForDesktop() || ports.profileHoldGeneration() !== base.generation)) return committedPanel();
      throw error;
    }
  }

  async function answerPluginCall(request: Request, sessionId: string, raw: unknown) {
    const source = getDeviceLinkInvokeContext();
    const peer = source?.controllerDeviceId;
    requireOriginal(source && source.channel === RICH_ANSWER_CALL_CHANNEL && !source.sharedTask && peer && !isScopedPeer(peer));
    const base = capture(request);
    requireOriginal(typeof sessionId === 'string' && sessionId);
    const device = ports.device?.() ?? refuse();
    const epoch = device.getRemoteLinkCloseEpoch(peer);
    const access = device.captureRemoteAgentAccess(peer, true);
    const gateway = ports.gateway?.() ?? refuse();
    const session = ports.session?.(sessionId) ?? refuse();
    const { instance, clearedAt } = session;
    requireOriginal(instance && !session.sharedTask && !session.remoteHostId);
    const input = parseAnswerPluginCall(structuredClone(raw)) ?? refuse();
    const { plugins } = base;
    const ghost = findInstalledGhostForDeliveryTarget(plugins.manager.listReadOnly(), {
      ghostId: input.plugin, ...(input.namespace ? { namespace: input.namespace } : {}),
    }) ?? refuse();
    const target = installed(plugins, installedGhostStoragePart(ghost)) ?? refuse();
    requireOriginal(target.manifestId === input.plugin && ghost.approval.state === 'approved' && ghost.approval.revision === target.revision);
    const current = () => {
      const active = getDeviceLinkInvokeContext();
      requireOriginal((!active || active === source) && source.controllerDeviceId === peer && source.channel === RICH_ANSWER_CALL_CHANNEL &&
        !source.sharedTask && ports.device?.() === device && device.canAuthorize(peer) && device.getRemoteLinkCloseEpoch(peer) === epoch &&
        ports.gateway?.() === gateway);
      const latest = ports.session?.(sessionId);
      requireOriginal(latest && !latest.sharedTask && !latest.remoteHostId &&
        latest.instance === instance && latest.clearedAt === clearedAt);
      const now = installed(plugins, target.id) ?? refuse();
      requireOriginal(now.id === target.id && now.manifestId === target.manifestId && now.revision === target.revision);
    };
    const check = () => {
      base.write();
      access();
      access.assertDeliveryCurrent?.();
      current();
    };
    let committed = false;
    const deliver = () => {
      base.deliver();
      if (typeof access.assertDeliveryCurrent === 'function') access.assertDeliveryCurrent();
      else access();
      current();
      committed = true;
    };
    check();
    base.onReply(() => committed ? deliver() : check());
    const stage = createPluginContributionsStage5({
      scope: base.scope, gateway,
      caller: () => ({ deviceId: peer, sharedTask: !!source.sharedTask }),
      session: id => ports.session?.(id) ?? null,
      get query(): never { return refuse(); }, get payload(): never { return refuse(); }, reviews: refuse,
    });
    return stage.answerPluginCall(sessionId, input, {
      assertCurrent: check,
      ...(typeof base.lease.assertDeliveryCurrent === 'function' && { assertDeliveryCurrent: deliver }),
      assertTarget(id, revision) {
        requireOriginal(id === target.id && revision === target.revision);
      },
    });
  }

  function contributions(caller: HostIpcHandlerContext) {
    const { base, origin, check } = local(caller);
    const bindings = ports.contributions?.(origin) ?? refuse();
    const stage = createPluginContributionsStage5({
      query: bindings.query, payload: bindings.payload, reviews: guard => bindings.reviews(guard),
      scope() { check(); return base.scope(); },
      caller: refuse, session: refuse, get gateway(): never { return refuse(); },
    });
    const { list, detail, releases, submission, cancelReview, reviewUpdates, organizationReviewUpdates, markReviewRead } = stage;
    return { list, detail, releases, submission, cancelReview, reviewUpdates, organizationReviewUpdates, markReviewRead };
  }

  function author(caller: HostIpcHandlerContext) {
    const { origin, base, check, deliver } = local(caller);
    const bindings = ports.author?.(origin) ?? refuse();
    const profileHoldGeneration = ports.profileHoldGeneration();
    const stage = createPluginHandoffAuthorStage5({
      ...bindings,
      owner: () => ports.readOwnerStamp().dataOwnerId ?? refuse(),
      profileHoldGeneration: () => ports.profileHoldGeneration(),
      capture() {
        check();
        return { document: origin.document.registration, owner: base.plugins.ownerId, profileHoldGeneration,
          signal: AbortSignal.any([caller.signal, origin.document.signal]), assertAuthorized: deliver, assertWritable: check };
      },
    });
    const { 'ghosts:handoff-delete': _excluded, ...operations } = stage;
    return operations;
  }

  function publisher(caller: HostIpcHandlerContext) {
    const { base, origin, check } = local(caller);
    const source = ports.publisher?.() ?? refuse();
    const requester = {
      document: origin.document.registration, owner: base.owner, lease: base.lease,
      assertCurrent() { check(); requireOriginal(ports.publisher?.() === source); },
    };
    return {
      confirm: source.confirmer(requester),
      resolve(raw: unknown) {
        requester.assertCurrent();
        return source['plugin-publisher:resolve-confirm'](requester, raw);
      },
    };
  }

  function captureInstallation(caller: HostIpcHandlerContext) {
    const { origin, confirmations } = local(caller);
    requireOriginal(confirmations);
    return { prompt: origin.install, assertCurrent: origin.assertCurrent, assertDeliveryCurrent: origin.assertDeliveryCurrent };
  }

  return { interact, answerPluginCall, author, publisher, contributions, captureInstallation };
}
