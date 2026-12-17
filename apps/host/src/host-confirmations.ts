import type { HostWallpaperProgressFrame } from '@cindy/maker-shared/host-event-stream';
import type { HostIpcHandlerContext, HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { createRequestDocumentRegistry, type DocumentRegistration, type RequestDocumentScope } from './assembly/request-document.js';
import { WindowConfirmationBridge } from '../../desktop/src/main/windowConfirmationBridge.js';
import type { GhostConfirmPush } from '../../desktop/src/main/cindy-brain/ghostConfirmDialogBridge.js';
import type { GhostInstallConsentRequest } from '../../desktop/src/shared/ghostInstallConsent.js';
import type { RegionalPushFrame, SendToDocument } from './agent/wave4/imRegionalPush.js';

type Confirm = Omit<GhostConfirmPush, 'requestId'>;
type Install = Omit<GhostInstallConsentRequest, 'requestId'>;
interface Event { type: 'plugin_push'; channel: string; payload: unknown }

export interface HostWindowEndorsement {
  readonly windowRole: 'main' | 'secondary';
  readonly connectionGeneration: number;
  readonly sendWallpaperProgress?: (payload: Pick<HostWallpaperProgressFrame, 'downloadId' | 'progress'>) => boolean;
}

interface DocumentSender {
  (event: Event): boolean;
  bindWindow?(registration: DocumentRegistration, active: () => boolean): HostWindowEndorsement;
  retireWindow?(): void;
}

export function createHostConfirmations(options: {
  current(): boolean;
  onRegistered?(registration: DocumentRegistration, endorsement: HostWindowEndorsement): void;
}) {
  const confirms = new WindowConfirmationBridge<Confirm>();
  const installs = new WindowConfirmationBridge<Install>();
  const connections = new Map<number, { caller: string; document?: DocumentRegistration; send(event: Event): boolean }>();
  const documents = createRequestDocumentRegistry();
  const targets = new Map<DocumentRegistration, { id: number; parentId: number; bound(): boolean; cancel(): void }>();
  const requests = new Map<string, Set<AbortController>>();
  let sequence = 0;
  let closed = false;
  const current = () => !closed && options.current();

  async function request(pluginId: string, kind: 'confirm' | 'install', payload: Confirm | Install, scope?: RequestDocumentScope): Promise<boolean> {
    if (!current()) return false;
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
      const answer = kind === 'confirm'
        ? await confirms.request(window, payload as Confirm, { signal })
        : await installs.request(window, payload as Install, { signal, key: `task-capability:${pluginId}` });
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

  function connectDocument(caller: string, document: string, owner: HostIpcOwnerStamp, send: DocumentSender, parent: AbortSignal, parentId: number) {
    if (parent.aborted || !caller || !document || !owner.dataOwnerId || !current()) return null;
    const id = ++sequence;
    const lifetime = new AbortController();
    const registration = Object.freeze({ connection: Symbol(), document, owner: Object.freeze({ ...owner }), signal: lifetime.signal });
    let state = send.bindWindow ? 'pending' : 'bound';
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
    connections.set(id, { caller, document: registration, send });
    targets.set(registration, { id, parentId, bound: () => Boolean(send.bindWindow) && state === 'bound', cancel });
    parent.addEventListener('abort', cancel, { once: true });
    return {
      bindAuthenticatedRequest(context: HostIpcHandlerContext) {
        if (!current() || lifetime.signal.aborted) return false;
        if (state === 'binding') return false;
        documents.bindAuthenticatedRequest(context, registration);
        if (state === 'pending') {
          state = 'binding';
          try {
            if (!options.onRegistered || !send.bindWindow || context.caller !== 'local' || !context.assertCallerAuthorized
              || context.callerDocument !== document || context.owner.dataOwnerId !== registration.owner.dataOwnerId
              || context.owner.ownerGeneration !== registration.owner.ownerGeneration) throw new Error('Invalid window binding');
            context.signal.throwIfAborted();
            context.assertCallerAuthorized();
            const endorsement = send.bindWindow(registration, () => state === 'bound' && current()
              && targets.get(registration)?.id === id && connections.get(id)?.document === registration);
            const result: unknown = options.onRegistered(registration, endorsement);
            if (result !== undefined) {
              void Promise.resolve(result).catch(() => undefined);
              throw new Error('Expected synchronous window registration');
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
      retire: cancel,
    };
  }

  const sendToDocument: SendToDocument = (registration, frame) => {
    const target = targets.get(registration);
    if (!target || !current() || registration.signal.aborted || registration.document !== frame.document ||
        registration.owner.dataOwnerId !== frame.ownerStamp?.dataOwnerId ||
        registration.owner.ownerGeneration !== frame.ownerStamp?.ownerGeneration) return false;
    const connection = connections.get(target.id);
    if (connection?.document !== registration) return false;
    const send = connection.send as { regional?(frame: RegionalPushFrame): boolean };
    return send.regional?.(frame) === true;
  };

  return {
    sendToDocument,
    captureDocument: documents.capture,
    confirmDocument: (scope: RequestDocumentScope, payload: Confirm) => request(payload.ghostId, 'confirm', payload, scope),
    installDocument: (scope: RequestDocumentScope, payload: Install) => request(payload.facts.ghostId, 'install', payload, scope),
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
