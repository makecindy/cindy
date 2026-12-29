import type { Maker, Session } from '@cindy/maker-core';
import type { HostIpcHandlerContext, HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { runOutsideDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DomainAdmissionLease } from '../../assembly/domain-admission.js';
import { storedSessionOptions } from '../input-queue.mjs';
import { bindSessionHistoryTreeSource } from '../presweep/sessionHistoryTreeSource.js';

type HistoryMaker = Pick<Maker, 'getSession' | 'getSessionMeta' | 'closeSession' | 'closeSessionIfCurrent'>;
type StoredSession = Parameters<typeof storedSessionOptions>[0];

export interface HistoryReadExecutor {
  restoreSession(id: string, options: ReturnType<typeof storedSessionOptions>, assertCurrent: () => void, observer?: {
    assertStartCurrent(): void; onCreated(session: Session): void; beforeListen(session: Session): void; afterListen(): void;
  }): Promise<Session>;
  closeRuntime(id: string, expected: Session): Promise<'closed' | 'deferred' | 'replaced' | void>;
  autoResumeHistory(id: string): { setLastAssistantTranscriptUuid(id: string, uuid: string | undefined): void };
}

export interface HistoryReadRuntimePorts {
  profile: string;
  admission(): (DomainAdmissionLease & { assertDeliveryCurrent?(): void }) | null;
  readOwner(): HostIpcOwnerStamp | null;
  isDocumentCurrent(document: string, ctx: HostIpcHandlerContext): boolean;
  isReplyTransportCurrent?(document: string, ctx: HostIpcHandlerContext): boolean;
  holdGeneration(): number;
  getMaker(): HistoryMaker | null;
  executor(): HistoryReadExecutor | null;
  readSession(id: string): Promise<StoredSession | null | undefined>;
  contextRecovery(): { resolveHandoffWindow(id: string, route: HandoffRoute): Promise<number | null> } | null;
}

export type HistoryNavigationPublisher = NonNullable<Parameters<typeof bindSessionHistoryTreeSource>[0]['navigation']>;

type HandoffWindowResolver = Parameters<typeof bindSessionHistoryTreeSource>[0]['resolveHandoffWindow'];
type HandoffRoute = { agentKind: string; model: string; providerId: string | null; agentDeviceId?: string | null };

function unsupported(): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', 'Guarded local task history unavailable');
}

export function createHandoffWindowResolver(recovery: HistoryReadRuntimePorts['contextRecovery']): HandoffWindowResolver {
  return async (id, { model, remoteHostId, ...route }) =>
    model && !remoteHostId ? await recovery()?.resolveHandoffWindow(id, { ...route, model }) ?? null : null;
}

type HistoryRuntimeBase = Omit<HistoryReadRuntimePorts, 'isDocumentCurrent' | 'isReplyTransportCurrent'>;

function historyRuntime(ports: HistoryRuntimeBase) {
  let bound: { maker: HistoryMaker; executor: HistoryReadExecutor; view: HistoryMaker } | null = null;
  const starting = new Map<string, Session | null>();
  function current() {
    const maker = ports.getMaker(), executor = ports.executor();
    if (!maker || !executor) return null;
    if (bound?.maker !== maker || bound.executor !== executor) {
      bound = { maker, executor, view: {
        getSession(id) {
          const live = maker.getSession(id);
          return live && starting.get(id) === live ? undefined : live;
        },
        getSessionMeta: id => maker.getSessionMeta(id),
        closeSession: () => unsupported(),
        async closeSessionIfCurrent(session) {
          const outcome = await executor.closeRuntime(session.id, session);
          return outcome === 'replaced' ? undefined : outcome;
        },
      } };
    }
    return bound;
  }
  return (
    isDocumentCurrent: HistoryReadRuntimePorts['isDocumentCurrent'],
    navigation?: HistoryNavigationPublisher,
    isReplyTransportCurrent?: HistoryReadRuntimePorts['isReplyTransportCurrent'],
  ) => bindSessionHistoryTreeSource({
    profile: ports.profile,
    admission: () => ports.admission(),
    readOwner: () => ports.readOwner(),
    isDocumentCurrent,
    isReplyTransportCurrent,
    holdGeneration: () => ports.holdGeneration(),
    getMaker: () => current()?.view ?? null,
    navigation,
    async restoreHistory(id, _purpose, beforeStart) {
      const pair = current() ?? unsupported();
      beforeStart();
      const row = await ports.readSession(id);
      beforeStart();
      if (!row || current() !== pair || starting.has(id)) unsupported();
      starting.set(id, null);
      try {
        const session = await runOutsideDeviceLinkInvokeContext(() => pair.executor.restoreSession(id, storedSessionOptions(row), beforeStart, {
          assertStartCurrent: beforeStart,
          onCreated(created) { if (starting.get(id) === null) starting.set(id, created); },
          beforeListen(created) { if (starting.get(id) !== created) unsupported(); },
          afterListen() {},
        }));
        if (starting.get(id) !== session) unsupported();
        return session;
      } finally {
        starting.delete(id);
      }
    },
    resolveHandoffWindow: createHandoffWindowResolver(() => ports.contextRecovery()),
    setLastAssistantTranscriptUuid(id, uuid) {
      (current() ?? unsupported()).executor.autoResumeHistory(id).setLastAssistantTranscriptUuid(id, uuid);
    },
  });
}

export function createHistoryReadRuntime(ports: HistoryReadRuntimePorts) {
  const source = historyRuntime(ports)(
    (document, ctx) => ports.isDocumentCurrent(document, ctx),
    undefined,
    ports.isReplyTransportCurrent ? (document, ctx) => ports.isReplyTransportCurrent!(document, ctx) : undefined,
  );
  return {
    'maker:get-session-tree': (args: readonly unknown[], ctx: HostIpcHandlerContext) => source['maker:get-session-tree'](args, ctx),
    'maker:rewind:preview': (args: readonly unknown[], ctx: HostIpcHandlerContext) => source['maker:rewind:preview'](args, ctx),
  };
}

export function createHistoryNavigationRuntime(ports: HistoryRuntimeBase & { navigation: HistoryNavigationPublisher }) {
  const bind = historyRuntime(ports);
  return {
    'maker:navigate-session-tree': (
      args: readonly unknown[],
      ctx: HostIpcHandlerContext,
      isDocumentCurrent: (document: string) => boolean,
      isReplyTransportCurrent?: (document: string) => boolean,
    ) =>
      bind(isDocumentCurrent, ports.navigation, isReplyTransportCurrent)['maker:navigate-session-tree'](args, ctx),
  };
}
