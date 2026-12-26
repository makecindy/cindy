import type { Maker, PermissionMode } from '@cindy/maker-core';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { forgetCredentialGrants } from '../remote-agent/executor/credentialGrants.js';
import { withSessionPermissionChange } from './sessionPermissionChange.js';

type Settlement = { mode: string | null; changed: boolean; canonicalSessionId?: string };
type SettlementClient = NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>['client'];

export function createBotPermissionSync(ports: {
  getMakerIfReady: () => Pick<Maker, 'getSession' | 'closeSession'> | null;
  broadcastSessionPatched: (sessionId: string, patch: Record<string, unknown>) => void;
}, admission?: { guard(): void; reconcile?(client: SettlementClient, sessionId: string, check: () => void): Settlement }) {
  const { getMakerIfReady, broadcastSessionPatched } = ports;
  async function syncBotLanePermission(sessionId: string, announce = false, clearGrants = false): Promise<void> {
    const owner = getCurrentDbClientSnapshot();
    if (!owner) return;
    let repairedCanonicalSessionId: string | undefined;
    try {
      await withSessionPermissionChange(sessionId, async () => {
        const assertCurrent = () => {
          admission?.guard();
          if (getCurrentDbClientSnapshot() !== owner) throw new Error('Account changed during lane permission update');
        };
        assertCurrent();
        if (clearGrants) forgetCredentialGrants(sessionId);
        let saved: Settlement;
        try {
          saved = admission?.reconcile ? admission.reconcile(owner.client, sessionId, assertCurrent)
            : await owner.client.tx('bots.reconcileLanePermission', { sessionId }, undefined, admission && assertCurrent);
        } catch (error) {
          assertCurrent();
          const maker = getMakerIfReady();
          if (maker?.getSession(sessionId)) await maker.closeSession(sessionId);
          throw error;
        }
        const { mode, changed } = saved;
        assertCurrent();
        repairedCanonicalSessionId = saved.canonicalSessionId;
        if (!mode) return;
        const maker = getMakerIfReady();
        const live = maker?.getSession(sessionId);
        const switching = !!live && live.stablePermissionModeState?.mode !== mode;
        if (changed || switching) forgetCredentialGrants(sessionId);
        if (live && switching) {
          try {
            await live.setPermissionMode(mode as PermissionMode);
          } catch (error) {
            assertCurrent();
            broadcastSessionPatched(sessionId, { permissionMode: mode });
            if (maker?.getSession(sessionId) === live) await maker.closeSession(sessionId);
            throw error;
          }
          assertCurrent();
        }
        if (changed || switching || announce) broadcastSessionPatched(sessionId, { permissionMode: mode });
      });
    } finally {
      if (repairedCanonicalSessionId && getCurrentDbClientSnapshot() === owner) {
        await syncBotLinkedLanePermissions(repairedCanonicalSessionId);
      }
    }
  }

  async function syncBotLinkedLanePermissions(canonicalSessionId: string): Promise<void> {
    const owner = getCurrentDbClientSnapshot();
    if (!owner) return;
    const rows = await owner.client.query<{ sessionId: string }>(`SELECT l.session_id AS sessionId
      FROM bot_session_links l JOIN bot_session_links c ON c.bot_id = l.bot_id
      WHERE c.session_id = ? AND c.role IN ('canonical', 'channel', 'group', 'thread', 'routine') AND c.archived_at IS NULL
        AND l.role IN ('canonical', 'channel', 'group', 'thread', 'routine') AND l.archived_at IS NULL
        AND l.session_id != c.session_id`, [canonicalSessionId]);
    if (getCurrentDbClientSnapshot() !== owner) throw new Error('Account changed during lane permission update');
    await syncBotPermissionRows(rows.map(row => row.sessionId));
  }

  async function syncBotPermissionsByBotId(botId: string, excludedSessionId = ''): Promise<void> {
    const owner = getCurrentDbClientSnapshot();
    if (!owner) return;
    const rows = await owner.client.query<{ sessionId: string }>(`SELECT session_id AS sessionId
      FROM bot_session_links WHERE bot_id = ? AND role IN ('canonical', 'channel', 'group', 'thread', 'routine')
        AND archived_at IS NULL AND session_id != ?`, [botId, excludedSessionId]);
    if (getCurrentDbClientSnapshot() !== owner) throw new Error('Account changed during lane permission update');
    await syncBotPermissionRows(rows.map(row => row.sessionId));
  }

  async function syncBotPermissionRows(sessionIds: string[]): Promise<void> {
    const results = await Promise.allSettled(sessionIds.map(sessionId => {
      if (admission) return syncBotLanePermission(sessionId, true, true);
      forgetCredentialGrants(sessionId);
      return syncBotLanePermission(sessionId, true);
    }));
    const failed = results.find(result => result.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  }

  return { syncBotLanePermission, syncBotLinkedLanePermissions, syncBotPermissionsByBotId };
}
