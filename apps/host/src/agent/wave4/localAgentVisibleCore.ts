import { randomUUID } from 'node:crypto';
import type { Maker, Session, UserContentBlock } from '@cindy/maker-core';
import { makerToDbAgentKind } from '../../../../desktop/src/shared/agentKindConversion.js';
import type { LocalAgentVisibleSessionHost } from '../../../../desktop/src/main/local-agent/visibleSessions.js';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { commitContextRebuildWithPorts } from '../../../../desktop/src/main/localDb/contextRebuildPersistence.js';
import { listMessagesForAgentHandoff } from '../../../../desktop/src/main/localDb/agentHandoffHistory.js';
import type { PersistSessionFieldsOptions } from '../../../../desktop/src/main/localDb/sessionFieldPersistence.js';
import { withSendToSessionLock } from '../../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { buildHandoff, type AgentHandoffPendingRegistry } from '../../../../desktop/src/main/maker-ipc/agentHandoff.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { hostChatAttachments } from '../../media-store.js';
import type { createHostMessageStore } from '../../message-store.js';

type Route = {
  status: string; sdkSessionId: string | null; providerId: string | null;
  model: string | null; agentDeviceId: string | null; clearedAt: number | null;
};

export interface LocalAgentVisiblePorts {
  persistFields(id: string, patch: Record<string, unknown>, options: PersistSessionFieldsOptions): Promise<void>;
  insert: ReturnType<typeof createHostMessageStore>;
  pending: Pick<AgentHandoffPendingRegistry, 'readGeneration' | 'consume' | 'set'>;
  wire(session: Session): void;
  publish(event: Record<string, unknown>): void;
  drain(): Promise<void>;
  window(id: string, route: Route & { agentKind: Session['agentKind'] }): Promise<number | null>;
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Local app session changed');
}

export function createLocalAgentVisibleHost(
  ports: LocalAgentVisiblePorts, maker: Pick<Maker, 'createSession' | 'getSession'>,
  owner: CurrentDbClientSnapshot, assertRun: () => void, assertInstalled: () => void, revision: () => number,
): LocalAgentVisibleSessionHost {
  let live: Session | undefined;
  const writes = new Set<Promise<void>>();
  const { client } = owner;
  const read = (id: string) => client.queryOne<Route>(
    'SELECT status, sdk_session_id AS sdkSessionId, provider_id AS providerId, model, agent_device_id AS agentDeviceId, cleared_at AS clearedAt FROM sessions WHERE id = ?', [id]);
  const check = () => {
    assertInstalled();
    if (getCurrentDbClientSnapshot() !== owner) unavailable();
  };
  const active = () => { check(); assertRun(); };
  return {
    async open(options) {
      const id = options.id ?? unavailable();
      return withSendToSessionLock(id, async () => {
        active();
        const row = await read(id);
        active();
        if (maker.getSession(id) || row?.status === 'deleted' ||
          (row && !live) || (live && (live.id !== id || !row)) ||
          (row?.sdkSessionId && row.sdkSessionId !== options.resumeSessionId)) unavailable();
        const session = await maker.createSession(options);
        const current = () => {
          active();
          if (session.id !== id || maker.getSession(id) !== session ||
            (options.resumeSessionId && session.sdkSessionId !== options.resumeSessionId)) unavailable();
        };
        try {
          current();
          await ports.persistFields(id, { permissionMode: 'ask', providerId: options.providerId ?? null },
            { assertCurrent: current, assertDeliveryCurrent: current });
          current();
          ports.wire(session);
          current();
          if (options.resumeSessionId) ports.pending.consume(id, current);
          live = session;
          ports.publish({ type: 'session_created', sessionId: id });
          return session;
        } catch (error) {
          await session.close({ reason: 'account-boundary' });
          throw error;
        }
      });
    },
    async persistInput(id, message, clientId, assertCurrent, source, originalImage) {
      const session = live;
      const current = () => {
        active();
        assertCurrent();
        if (!session || session.id !== id || session !== live || maker.getSession(id) !== session) unavailable();
      };
      current();
      const write = async () => {
        const content: string | UserContentBlock[] = typeof message.content === 'string' ? message.content : [];
        if (typeof content !== 'string' && Array.isArray(message.content)) {
          for (const block of message.content) {
            if (block.type !== 'image') { content.push(block); continue; }
            current();
            const buffer = originalImage?.(block) ?? unavailable();
            const image = await hostChatAttachments.ingestChatImageBuffer({
              buffer, mimeType: block.mimeType ?? unavailable(), assertStillValid: current,
            }, client.drizzle);
            content.push({ ...block, path: image.url });
          }
        }
        current();
        await ports.insert(id, { clientId, role: 'user', content, agentMeta: { sourcePlugin: source } },
          { assertCommit: current, beforePublish: async () => current(), shouldBroadcast: () => {
            check();
            return live === session;
          } });
      };
      const publishing = write();
      writes.add(publishing);
      try { await publishing; } finally { writes.delete(publishing); }
    },
    async close(id, session) {
      const generationAtClose = revision();
      const assertClosing = () => {
        check();
        if (generationAtClose !== revision() || live !== session) unavailable();
      };
      if (session !== live || session.id !== id) unavailable();
      await session.close({ reason: 'account-boundary' });
      await Promise.allSettled([...writes]);
      assertClosing();
      await ports.drain();
      assertClosing();
      const row = await read(id);
      assertClosing();
      if (!row || row.status === 'deleted') return;
      const generation = ports.pending.readGeneration(id);
      const current = () => {
        assertClosing();
        if (maker.getSession(id) || session !== live || generation !== ports.pending.readGeneration(id) ||
            (row.sdkSessionId && row.sdkSessionId !== session.sdkSessionId)) unavailable();
      };
      current();
      const history = await listMessagesForAgentHandoff(id, 2000, undefined, 'replay', undefined, client);
      current();
      const label = session.agentKind;
      const targetContextWindow = await ports.window(id, { ...row, agentKind: label });
      current();
      const { handoff, handoffCoverage } = buildHandoff(history, {
        sessionId: id, fromLabel: label, toLabel: label, fromAgentKind: label,
        targetContextWindow, reason: 'native-session-recovery',
      });
      await commitContextRebuildWithPorts({
        now: Date.now, createId: randomUUID, tx: (name, args) => {
          current();
          return client.tx(name, args, undefined, current);
        },
      }, id, handoff, {
        reason: 'native-session-recovery', sourceUserClientId: null, handoffCoverage,
        sourceAgentKind: makerToDbAgentKind(label), sourceModel: row.model,
        sourceProviderId: row.providerId, expectedClearedAt: row.clearedAt,
        expectedSdkSessionId: row.sdkSessionId ?? undefined,
      });
      current();
      ports.pending.set(id, handoff, generation);
    },
    released(id) {
      if (live?.id !== id) return;
      live = undefined;
      check();
      ports.publish({ type: 'session_changed', sessionId: id, patch: { localAppToolPolicy: null } });
    },
  };
}
