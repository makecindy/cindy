import type { HostMarketInstallProgressFrame, HostWallpaperProgressFrame } from '@cindy/maker-shared/host-event-stream';
import type {
  CaptureTrafficStreamSpec,
  CaptureTrafficWindowRole,
  HostIpcHandlerContext,
  HostIpcOwnerStamp,
} from '@cindy/maker-shared/host-ipc-registry';
import { createRequestDocumentRegistry, type DocumentRegistration, type RequestDocumentScope } from './assembly/request-document.js';
import { isServiceWindowChannel, type ServiceWindowAdmission } from './assembly/service-window.js';
import { denyHostDocument } from './ipc/document-lifetime.js';
import { WindowConfirmationBridge, WindowDecisionBridge } from '../../desktop/src/main/windowConfirmationBridge.js';
import type { GhostConfirmPush } from '../../desktop/src/main/cindy-brain/ghostConfirmDialogBridge.js';
import type { GhostInstallConsentOutcome } from '../../desktop/src/main/cindy-brain/ghostInstallConsent.js';
import type { GhostInstallConsentRequest } from '../../desktop/src/shared/ghostInstallConsent.js';
import type { RegionalPushFrame, SendToDocument } from './agent/wave4/imRegionalPush.js';
import type { PluginUiStateChange } from '../../desktop/src/shared/pluginUi.js';

type Confirm = Omit<GhostConfirmPush, 'requestId'>;
type Install = Omit<GhostInstallConsentRequest, 'requestId'>;
interface Event { type: 'plugin_push'; channel: string; payload: unknown }

export interface HostWindowEndorsement {
  readonly windowRole: 'main' | 'secondary';
  readonly connectionGeneration: number;
  readonly sendWallpaperProgress?: (payload: Pick<HostWallpaperProgressFrame, 'downloadId' | 'progress'>) => boolean;
  readonly sendMarketInstallProgress?: (payload: HostMarketInstallProgressFrame['progress']) => boolean;
}

export interface HostCaptureTrafficEndorsement {
  readonly windowRole: CaptureTrafficWindowRole;
  readonly connectionGeneration: number;
  readonly streams: readonly CaptureTrafficStreamSpec[];
  readonly isRetiring: () => boolean;
  readonly wasStreamDisconnectOnly?: () => boolean;
  readonly assertActive?: () => void;
}

export interface PluginUiDocumentFrame {
  readonly epoch: string;
  readonly updates: readonly PluginUiStateChange[];
}

interface DocumentSender {
  (event: Event): boolean;
  pluginUi?(frame: PluginUiDocumentFrame): boolean;
  bindWindow?(registration: DocumentRegistration, active: () => boolean): HostWindowEndorsement;
  bindCaptureTrafficWindow?(registration: DocumentRegistration, active: () => boolean): HostCaptureTrafficEndorsement;
  retireWindow?(): void;
}

export interface HostPromptDocumentTarget {
  readonly id: number;
  readonly registration: DocumentRegistration;
  send(channel: string, payload: unknown): boolean;
}

export function createHostConfirmations(options: {
  current(): boolean;
  serviceAdmission?: ServiceWindowAdmission | null;
  canDeliverRegional?(channel: string): boolean;
  onRegistered?(registration: DocumentRegistration, endorsement: HostWindowEndorsement): void;
  onCaptureTrafficRegistered?(registration: DocumentRegistration, endorsement: HostCaptureTrafficEndorsement): void;
}) {
  const confirms = new WindowConfirmationBridge<Confirm>();
  const installs = new WindowDecisionBridge<Install, GhostInstallConsentOutcome>(false);
  const deferAllowed = new Set<string>();
  const connections = new Map<number, {
    caller: string;
    document?: DocumentRegistration;
    windowRole?: HostWindowEndorsement['windowRole'];
    isCaptureTraffic?: boolean;
    send(event: Event): boolean;
  }>();
  const documents = createRequestDocumentRegistry();
  const targets = new Map<DocumentRegistration, { id: number; parentId: number; bound(): boolean; cancel(): void }>();
  const requests = new Map<string, Set<AbortController>>();
  const serviceAdmission = options.serviceAdmission ?? null;
  const serviceWindows = new Map<DocumentRegistration, { caller: string; cancel(): void }>();
  const serviceRequests = new WeakSet<HostIpcHandlerContext>();
  let sequence = 0;
  let closed = false;
  const current = () => !closed && options.current();

  async function requestConfirm(
    pluginId: string,
    payload: Confirm,
    scope?: RequestDocumentScope,
    onDecision?: (registration: DocumentRegistration, confirmed: boolean) => void,
  ): Promise<boolean> {
    if (!current()) return false;
    const scoped = scope && targets.get(scope.registration);
    if (scope && (!scoped || scope.signal.aborted)) return false;
    const connection = scoped ? [scoped.id, connections.get(scoped.id)] as const
      : [...connections].filter(([, c]) => !c.document && !c.isCaptureTraffic).at(-1);
    if (!connection) return false;
    const [id, target] = connection;
    if (!target || target.isCaptureTraffic) return false;
    const abort = new AbortController();
    const pending = requests.get(pluginId) ?? new Set<AbortController>();
    requests.set(pluginId, pending); pending.add(abort);
    const window = {
      id,
      send: (value: Confirm & { requestId: string }) => current() && connections.get(id) === target
        && target.send({ type: 'plugin_push', channel: 'ghosts:confirm-request', payload: value }),
      dismiss: (requestId: string) => { if (!target.document?.signal.aborted) target.send({ type: 'plugin_push', channel: 'ghosts:confirm-dismissed', payload: { requestId } }); },
    };
    try {
      scope?.assertCurrent();
      const signal = scope ? AbortSignal.any([scope.signal, abort.signal]) : abort.signal;
      const decisionCallback = scope && onDecision
        ? (confirmed: boolean) => onDecision(scope.registration, confirmed)
        : undefined;
      const answer = await confirms.request(window, payload, { signal, ...(decisionCallback ? { onDecision: decisionCallback } : {}) });
      scope?.assertCurrent();
      return answer && current();
    } catch { return false; }
    finally {
      pending.delete(abort);
      if (!pending.size && requests.get(pluginId) === pending) requests.delete(pluginId);
    }
  }

  async function requestInstall(
    pluginId: string,
    payload: Install,
    scope?: RequestDocumentScope,
    requestOptions?: {
      allowDefer?: boolean;
      onDecision?: (registration: DocumentRegistration, outcome: GhostInstallConsentOutcome) => void;
    },
  ): Promise<GhostInstallConsentOutcome> {
    if (!current() || payload.allowAlwaysForForge) return false;
    const scoped = scope && targets.get(scope.registration);
    if (scope && (!scoped || scope.signal.aborted)) return false;
    const connection = scoped ? [scoped.id, connections.get(scoped.id)] as const
      : [...connections].filter(([, c]) => !c.document).at(-1);
    if (!connection) return false;
    const [id, target] = connection;
    if (!target) return false;
    const abort = new AbortController();
    const pending = requests.get(pluginId) ?? new Set<AbortController>();
    requests.set(pluginId, pending); pending.add(abort);
    let sentRequestId: string | undefined;
    const allowDefer = Boolean(scope && requestOptions?.allowDefer);
    const window = {
      id,
      send: (value: Install & { requestId: string }) => {
        if (!current() || connections.get(id) !== target) return false;
        sentRequestId = value.requestId;
        if (allowDefer) deferAllowed.add(value.requestId);
        const delivered = target.send({ type: 'plugin_push', channel: 'ghosts:install-consent:request', payload: value });
        if (!delivered) deferAllowed.delete(value.requestId);
        return delivered;
      },
      dismiss: (requestId: string) => {
        deferAllowed.delete(requestId);
        if (!target.document?.signal.aborted) target.send({ type: 'plugin_push', channel: 'ghosts:install-consent:dismissed', payload: { requestId } });
      },
    };
    try {
      scope?.assertCurrent();
      const signal = scope ? AbortSignal.any([scope.signal, abort.signal]) : abort.signal;
      const installKey = `${payload.purpose ?? 'task-capability'}:${pluginId}`;
      const decisionCallback = scope && requestOptions?.onDecision
        ? (outcome: GhostInstallConsentOutcome) => requestOptions.onDecision!(scope.registration, outcome)
        : undefined;
      const answer = await installs.request(window, payload, { signal, key: installKey, ...(decisionCallback ? { onDecision: decisionCallback } : {}) });
      scope?.assertCurrent();
      return current() ? answer : false;
    } catch { return false; }
    finally {
      if (sentRequestId) deferAllowed.delete(sentRequestId);
      pending.delete(abort);
      if (!pending.size && requests.get(pluginId) === pending) requests.delete(pluginId);
    }
  }

  function cancelCaller(caller: string): void {
    for (const [id, connection] of connections) {
      if (connection.caller !== caller) continue;
      if (connection.document) targets.get(connection.document)?.cancel();
      connections.delete(id); confirms.cancelRequester(id); installs.cancelRequester(id);
    }
    for (const window of serviceWindows.values()) if (window.caller === caller) window.cancel();
  }

  function connectDocument(caller: string, document: string, owner: HostIpcOwnerStamp, send: DocumentSender, parent: AbortSignal, parentId: number) {
    if (parent.aborted || !caller || !document || !owner.dataOwnerId || !current()) return null;
    if (send.bindWindow && send.bindCaptureTrafficWindow) return null;
    const isCaptureTraffic = Boolean(send.bindCaptureTrafficWindow);
    const id = ++sequence;
    const lifetime = new AbortController();
    const registration = Object.freeze({ connection: Symbol(), document, owner: Object.freeze({ ...owner }), signal: lifetime.signal });
    let state = (send.bindWindow || send.bindCaptureTrafficWindow) ? 'pending' : 'bound';
    const service = send.bindWindow ? serviceAdmission : null;
    let closedToOtherChannels = false;
    const cancel = () => {
      if (lifetime.signal.aborted) return;
      parent.removeEventListener('abort', cancel);
      targets.delete(registration);
      connections.delete(id);
      serviceWindows.delete(registration);
      lifetime.abort();
      send.retireWindow?.();
      confirms.cancelRequester(id);
      installs.cancelRequester(id);
    };
    if (service) serviceWindows.set(registration, { caller, cancel });
    else {
      connections.set(id, { caller, document: registration, isCaptureTraffic, send });
      targets.set(registration, { id, parentId, bound: () => Boolean(send.bindWindow) && state === 'bound', cancel });
    }
    parent.addEventListener('abort', cancel, { once: true });
    const assertWindowRequest = (context: HostIpcHandlerContext) => {
      if (context.caller !== 'local' || !context.assertCallerAuthorized
        || context.callerDocument !== document || context.owner.dataOwnerId !== registration.owner.dataOwnerId
        || context.owner.ownerGeneration !== registration.owner.ownerGeneration) throw new Error('Invalid window binding');
      context.signal.throwIfAborted();
      context.assertCallerAuthorized();
    };
    const bindServiceRequest = (lock: ServiceWindowAdmission, context: HostIpcHandlerContext, listed: boolean) => {
      if (!listed) {
        if (closedToOtherChannels) return denyHostDocument();
        closedToOtherChannels = true;
        return false;
      }
      try {
        assertWindowRequest(context);
        lock.assertCurrent();
      } catch {
        cancel();
        return false;
      }
      documents.bindAuthenticatedRequest(context, registration);
      serviceRequests.add(context);
      return true;
    };
    return {
      bindAuthenticatedRequest(context: HostIpcHandlerContext, channel?: string) {
        if (!current() || lifetime.signal.aborted) return false;
        if (serviceAdmission) {
          const listed = isServiceWindowChannel(channel);
          if (service) return bindServiceRequest(service, context, listed);
          if (listed) return false;
        }
        if (state === 'binding') return false;
        documents.bindAuthenticatedRequest(context, registration);
        if (state === 'pending') {
          state = 'binding';
          try {
            assertWindowRequest(context);
            const active = () => state === 'bound' && current()
              && targets.get(registration)?.id === id && connections.get(id)?.document === registration;
            if (send.bindCaptureTrafficWindow) {
              if (!options.onCaptureTrafficRegistered) throw new Error('Capture traffic registrar unavailable');
              const endorsement = send.bindCaptureTrafficWindow(registration, active);
              const result: unknown = options.onCaptureTrafficRegistered(registration, endorsement);
              if (result !== undefined) {
                void Promise.resolve(result).catch(() => undefined);
                throw new Error('Expected synchronous capture traffic window registration');
              }
            } else {
              if (!options.onRegistered || !send.bindWindow) throw new Error('Invalid window binding');
              const endorsement = send.bindWindow(registration, active);
              const activeConnection = connections.get(id);
              if (activeConnection) activeConnection.windowRole = endorsement.windowRole;
              const result: unknown = options.onRegistered(registration, endorsement);
              if (result !== undefined) {
                void Promise.resolve(result).catch(() => undefined);
                throw new Error('Expected synchronous window registration');
              }
            }
            assertWindowRequest(context);
            if (!current() || lifetime.signal.aborted) throw new Error('Window retired');
            state = 'bound';
          } catch {
            cancel();
            return false;
          }
        }
        return true;
      },
      resolve(kind: 'confirm' | 'install', requestId: string, confirmed: unknown, defer = false) {
        if (!current() || lifetime.signal.aborted) return false;
        if (kind === 'confirm') return !defer && confirms.resolve(id, requestId, confirmed);
        if (typeof confirmed !== 'boolean') return false;
        if (defer) {
          if (!confirmed || !deferAllowed.has(requestId)) return false;
          const handled = installs.resolveDecision(id, requestId, 'defer', true);
          if (handled) deferAllowed.delete(requestId);
          return handled;
        }
        const handled = installs.resolveDecision(id, requestId, confirmed, true);
        if (handled) deferAllowed.delete(requestId);
        return handled;
      },
      cancel(kind: 'confirm' | 'install', requestId: string) {
        if (!current() || lifetime.signal.aborted) return false;
        if (kind === 'install') deferAllowed.delete(requestId);
        return (kind === 'confirm' ? confirms : installs).cancelRequest(id, requestId);
      },
      retire: cancel,
    };
  }

  const sendToDocument: SendToDocument = (registration, frame) => {
    const target = targets.get(registration);
    if (!target || !current() || registration.signal.aborted || registration.document !== frame.document ||
        registration.owner.dataOwnerId !== frame.ownerStamp?.dataOwnerId ||
        registration.owner.ownerGeneration !== frame.ownerStamp?.ownerGeneration) return false;
    const connection = connections.get(target.id);
    if (connection?.document !== registration || connection.isCaptureTraffic) return false;
    const send = connection.send as { regional?(frame: RegionalPushFrame): boolean };
    return send.regional?.(frame) === true;
  };

  function canSendToDocument(registration: DocumentRegistration, channel: string): boolean {
    const target = targets.get(registration);
    if (!target || !current() || registration.signal.aborted) return false;
    const connection = connections.get(target.id);
    if (connection?.document !== registration) return false;
    const send = connection.send as {
      regional?(frame: RegionalPushFrame): boolean;
      canDeliverRegional?(channel: string, document: string, ownerStamp: HostIpcOwnerStamp): boolean;
    };
    if (typeof send.canDeliverRegional === 'function') {
      return send.canDeliverRegional(channel, registration.document, registration.owner) === true;
    }
    if (typeof send.regional !== 'function') return false;
    return options.canDeliverRegional ? options.canDeliverRegional(channel) === true : true;
  }

  function sendPromptToDocument(registration: DocumentRegistration, channel: string, payload: unknown): boolean {
    const target = targets.get(registration);
    if (!target || !current() || registration.signal.aborted) return false;
    const connection = connections.get(target.id);
    if (!connection || connection.document !== registration || connection.isCaptureTraffic) return false;
    return connection.send({ type: 'plugin_push', channel, payload });
  }

  function pluginUiConnection(registration: DocumentRegistration) {
    const target = targets.get(registration);
    if (!target || !current() || registration.signal.aborted) return null;
    const connection = connections.get(target.id);
    const send = connection?.send as DocumentSender | undefined;
    return connection?.document === registration && connection.windowRole && typeof send?.pluginUi === 'function'
      ? send as DocumentSender & { pluginUi(frame: PluginUiDocumentFrame): boolean } : null;
  }

  function sendPluginUiToDocument(registration: DocumentRegistration, frame: PluginUiDocumentFrame): boolean {
    return pluginUiConnection(registration)?.pluginUi(frame) === true;
  }

  function documentConnectionId(registration: DocumentRegistration): number | null {
    const target = targets.get(registration);
    if (!target || !current() || registration.signal.aborted) return null;
    const connection = connections.get(target.id);
    return connection?.document === registration && !connection.isCaptureTraffic ? target.id : null;
  }

  function documentWindowRole(document: string): HostWindowEndorsement['windowRole'] | undefined {
    if (!current() || !document) return undefined;
    for (const [id, connection] of connections) {
      const registration = connection.document;
      if (!registration || registration.signal.aborted || registration.document !== document) continue;
      if (targets.get(registration)?.id !== id) continue;
      return connection.windowRole;
    }
    return undefined;
  }

  function selectPromptDocument(mainOnly = false): HostPromptDocumentTarget | null {
    if (!current()) return null;
    let fallback: HostPromptDocumentTarget | null = null;
    let preferredMain: HostPromptDocumentTarget | null = null;
    for (const [id, connection] of connections) {
      const registration = connection.document;
      if (!registration || registration.signal.aborted || connection.isCaptureTraffic) continue;
      if (targets.get(registration)?.id !== id) continue;
      const candidate: HostPromptDocumentTarget = {
        id,
        registration,
        send: (channel, payload) => sendPromptToDocument(registration, channel, payload),
      };
      fallback = candidate;
      if (connection.windowRole === 'main') preferredMain = candidate;
    }
    return mainOnly ? preferredMain : preferredMain ?? fallback;
  }

  return {
    sendToDocument,
    canSendToDocument,
    sendPromptToDocument,
    sendPluginUiToDocument,
    acceptsPluginUi: (registration: DocumentRegistration) => pluginUiConnection(registration) !== null,
    documentConnectionId,
    assertEndorsed(registration: DocumentRegistration) {
      const id = documentConnectionId(registration);
      if (id === null || !connections.get(id)?.windowRole) throw new Error('PERMISSION_DENIED');
    },
    documentWindowRole,
    selectPromptDocument: () => selectPromptDocument(),
    selectMainPromptDocument: () => selectPromptDocument(true),
    serviceLease: (context: HostIpcHandlerContext) => serviceRequests.has(context) ? serviceAdmission : null,
    captureDocument: ((context, readOwner, lease) => documents.capture(context, readOwner,
      lease && serviceAdmission && serviceRequests.has(context)
        ? { assertCurrent() { serviceAdmission.assertCurrent(); lease.assertCurrent(); } } : lease)) satisfies typeof documents.capture,
    confirmDocument: (
      scope: RequestDocumentScope,
      payload: Confirm,
      onDecision?: (registration: DocumentRegistration, confirmed: boolean) => void,
    ) => requestConfirm(payload.ghostId, payload, scope, onDecision),
    installDocument: async (
      scope: RequestDocumentScope,
      payload: Install,
      onDecision?: (registration: DocumentRegistration, confirmed: boolean) => void,
    ) => (await requestInstall(payload.facts.ghostId, payload, scope, {
      allowDefer: false,
      ...(onDecision ? { onDecision: (registration, outcome) => onDecision(registration, outcome === true) } : {}),
    })) === true,
    installDocumentOutcome: (
      scope: RequestDocumentScope,
      payload: Install,
      requestOptions?: {
        allowDefer?: boolean;
        onDecision?: (registration: DocumentRegistration, outcome: GhostInstallConsentOutcome) => void;
      },
    ) => requestInstall(payload.facts.ghostId, payload, scope, requestOptions),
    connect(caller: string, send: (event: Event) => boolean) {
      const lifetime = new AbortController();
      const id = ++sequence;
      if (current() && caller) connections.set(id, { caller, send });
      const disconnect = () => {
        lifetime.abort();
        connections.delete(id);
        confirms.cancelRequester(id);
        installs.cancelRequester(id);
      };
      return Object.assign(disconnect, {
        registerDocument(document: string, owner: HostIpcOwnerStamp, sendToDocument: (event: Event) => boolean) {
          if (!connections.has(id)) return null;
          return connectDocument(caller, document, owner, sendToDocument, lifetime.signal, id);
        },
      });
    },
    captureDocuments() {
      return { revision: sequence, complete: current(), documents: [...targets.keys()] };
    },
    captureWindowSet(expected: ReadonlySet<DocumentRegistration>) {
      const generation = sequence;
      const check = () => {
        const streams = new Set<number>();
        if (!current() || generation !== sequence || targets.size !== expected.size) throw Error('WINDOW_SET_CHANGED');
        for (const registration of expected) {
          const target = targets.get(registration);
          if (!target?.bound() || registration.signal.aborted || !connections.has(target.parentId) ||
              connections.get(target.id)?.document !== registration) throw Error('WINDOW_SET_CHANGED');
          streams.add(target.parentId);
        }
        if (connections.size !== targets.size + streams.size) throw Error('WINDOW_SET_CHANGED');
      };
      check();
      return check;
    },
    retireDocuments() {
      for (const target of targets.values()) target.cancel();
      for (const window of serviceWindows.values()) window.cancel();
    },
    confirm: (payload: Confirm) => requestConfirm(payload.ghostId, payload),
    install: async (payload: Install) => (await requestInstall(payload.facts.ghostId, payload)) === true,
    resolve(caller: string, kind: 'confirm' | 'install', id: string, confirmed: unknown): boolean {
      if (!current()) return false;
      for (const [requester, connection] of connections) {
        if (connection.document || connection.caller !== caller) continue;
        if (kind === 'confirm' && confirms.resolve(requester, id, confirmed)) return true;
        if (kind === 'install' && typeof confirmed === 'boolean' && installs.resolveDecision(requester, id, confirmed, true)) {
          deferAllowed.delete(id);
          return true;
        }
      }
      return false;
    },
    cancelCaller,
    cancelPlugin(id: string): void { for (const abort of requests.get(id) ?? []) abort.abort(); },
    close(): void { closed = true; deferAllowed.clear(); for (const target of [...targets.values(), ...serviceWindows.values()]) target.cancel(); confirms.cancelAll(); installs.cancelAll(); connections.clear(); },
  };
}
