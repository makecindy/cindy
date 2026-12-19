import type { HostWallpaperProgressFrame } from '@cindy/maker-shared/host-event-stream';
import type {
  CaptureTrafficStreamSpec,
  CaptureTrafficWindowRole,
  HostIpcHandlerContext,
  HostIpcOwnerStamp,
} from '@cindy/maker-shared/host-ipc-registry';
import { createRequestDocumentRegistry, type DocumentRegistration, type RequestDocumentScope } from './assembly/request-document.js';
import { WindowConfirmationBridge } from '../../desktop/src/main/windowConfirmationBridge.js';
import type { GhostConfirmPush } from '../../desktop/src/main/cindy-brain/ghostConfirmDialogBridge.js';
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
}

export interface HostCaptureTrafficEndorsement {
  readonly windowRole: CaptureTrafficWindowRole;
  readonly connectionGeneration: number;
  readonly streams: readonly CaptureTrafficStreamSpec[];
  readonly windowKey?: string;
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
  onRegistered?(registration: DocumentRegistration, endorsement: HostWindowEndorsement): void;
  onCaptureTrafficRegistered?(registration: DocumentRegistration, endorsement: HostCaptureTrafficEndorsement): void;
}) {
  const confirms = new WindowConfirmationBridge<Confirm>();
  const installs = new WindowConfirmationBridge<Install>();
  const connections = new Map<number, {
    caller: string;
    document?: DocumentRegistration;
    windowRole?: HostWindowEndorsement['windowRole'];
    isCaptureTraffic?: boolean;
    send(event: Event): boolean;
  }>();
  const documents = createRequestDocumentRegistry();
  const targets = new Map<DocumentRegistration, { id: number; cancel(): void }>();
  const requests = new Map<string, Set<AbortController>>();
  let sequence = 0;
  let closed = false;
  const current = () => !closed && options.current();

  async function request(
    pluginId: string,
    kind: 'confirm' | 'install',
    payload: Confirm | Install,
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
    const channel = kind === 'confirm' ? 'ghosts:confirm' : 'ghosts:install-consent';
    const window = {
      id,
      send: (value: (Confirm | Install) & { requestId: string }) => current() && connections.get(id) === target
        && target.send({ type: 'plugin_push', channel: `${channel}${kind === 'confirm' ? '-request' : ':request'}`, payload: value }),
      dismiss: (requestId: string) => { if (!target.document?.signal.aborted) target.send({ type: 'plugin_push', channel: `${channel}${kind === 'confirm' ? '-dismissed' : ':dismissed'}`, payload: { requestId } }); },
    };
    try {
      scope?.assertCurrent();
      const signal = scope ? AbortSignal.any([scope.signal, abort.signal]) : abort.signal;
      const installKey = kind === 'install'
        ? `${(payload as Install).purpose ?? 'task-capability'}:${pluginId}`
        : undefined;
      const decisionCallback = scope && onDecision
        ? (confirmed: boolean) => onDecision(scope.registration, confirmed)
        : undefined;
      const answer = kind === 'confirm'
        ? await confirms.request(window, payload as Confirm, { signal, ...(decisionCallback ? { onDecision: decisionCallback } : {}) })
        : await installs.request(window, payload as Install, { signal, key: installKey, ...(decisionCallback ? { onDecision: decisionCallback } : {}) });
      scope?.assertCurrent();
      return answer && current();
    } catch { return false; }
    finally {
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
  }

  function connectDocument(caller: string, document: string, owner: HostIpcOwnerStamp, send: DocumentSender, parent: AbortSignal) {
    if (parent.aborted || !caller || !document || !owner.dataOwnerId || !current()) return null;
    if (send.bindWindow && send.bindCaptureTrafficWindow) return null;
    const isCaptureTraffic = Boolean(send.bindCaptureTrafficWindow);
    const id = ++sequence;
    const lifetime = new AbortController();
    const registration = Object.freeze({ connection: Symbol(), document, owner: Object.freeze({ ...owner }), signal: lifetime.signal });
    let state = (send.bindWindow || send.bindCaptureTrafficWindow) ? 'pending' : 'bound';
    const cancel = () => {
      if (lifetime.signal.aborted) return;
      parent.removeEventListener('abort', cancel);
      targets.delete(registration);
      connections.delete(id);
      lifetime.abort();
      send.retireWindow?.();
      confirms.cancelRequester(id);
      installs.cancelRequester(id);
    };
    connections.set(id, { caller, document: registration, isCaptureTraffic, send });
    targets.set(registration, { id, cancel });
    parent.addEventListener('abort', cancel, { once: true });
    return {
      bindAuthenticatedRequest(context: HostIpcHandlerContext) {
        if (!current() || lifetime.signal.aborted) return false;
        if (state === 'binding') return false;
        documents.bindAuthenticatedRequest(context, registration);
        if (state === 'pending') {
          state = 'binding';
          try {
            if (context.caller !== 'local' || !context.assertCallerAuthorized
              || context.callerDocument !== document || context.owner.dataOwnerId !== registration.owner.dataOwnerId
              || context.owner.ownerGeneration !== registration.owner.ownerGeneration) throw new Error('Invalid window binding');
            context.signal.throwIfAborted();
            context.assertCallerAuthorized();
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
            context.signal.throwIfAborted();
            context.assertCallerAuthorized();
            if (!current() || lifetime.signal.aborted) throw new Error('Window retired');
            state = 'bound';
          } catch {
            cancel();
            return false;
          }
        }
        return true;
      },
      resolve(kind: 'confirm' | 'install', requestId: string, confirmed: unknown) {
        if (!current() || lifetime.signal.aborted) return false;
        return (kind === 'confirm' ? confirms : installs).resolve(id, requestId, confirmed);
      },
      cancel(kind: 'confirm' | 'install', requestId: string) {
        if (!current() || lifetime.signal.aborted) return false;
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

  function selectPromptDocument(): HostPromptDocumentTarget | null {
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
    return preferredMain ?? fallback;
  }

  return {
    sendToDocument,
    sendPromptToDocument,
    sendPluginUiToDocument,
    acceptsPluginUi: (registration: DocumentRegistration) => pluginUiConnection(registration) !== null,
    documentConnectionId,
    assertEndorsed(registration: DocumentRegistration) {
      const id = documentConnectionId(registration);
      if (id === null || !connections.get(id)?.windowRole) throw new Error('PERMISSION_DENIED');
    },
    selectPromptDocument,
    captureDocument: documents.capture,
    confirmDocument: (
      scope: RequestDocumentScope,
      payload: Confirm,
      onDecision?: (registration: DocumentRegistration, confirmed: boolean) => void,
    ) => request(payload.ghostId, 'confirm', payload, scope, onDecision),
    installDocument: (
      scope: RequestDocumentScope,
      payload: Install,
      onDecision?: (registration: DocumentRegistration, confirmed: boolean) => void,
    ) => request(payload.facts.ghostId, 'install', payload, scope, onDecision),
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
          return connectDocument(caller, document, owner, sendToDocument, lifetime.signal);
        },
      });
    },
    retireDocuments() { for (const target of targets.values()) target.cancel(); },
    confirm: (payload: Confirm) => request(payload.ghostId, 'confirm', payload),
    install: (payload: Install) => request(payload.facts.ghostId, 'install', payload),
    resolve(caller: string, kind: 'confirm' | 'install', id: string, confirmed: unknown): boolean {
      if (!current()) return false;
      const bridge = kind === 'confirm' ? confirms : installs;
      for (const [requester, connection] of connections)
        if (!connection.document && connection.caller === caller && bridge.resolve(requester, id, confirmed)) return true;
      return false;
    },
    cancelCaller,
    cancelPlugin(id: string): void { for (const abort of requests.get(id) ?? []) abort.abort(); },
    close(): void { closed = true; for (const target of targets.values()) target.cancel(); confirms.cancelAll(); installs.cancelAll(); connections.clear(); },
  };
}
