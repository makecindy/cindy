import type Database from 'better-sqlite3';
import { batchPermissionCheck } from '../../batchPermissionCore.js';
import type { BatchPermissionExpectation } from '../../../../shared/batchPermission.js';
import type { effectiveBotLanePermissionMode, groupLaneGuestPolicy } from '@cindy/maker-shared/botGroupChat';
import type { parseScheduledModelBaseline } from '../../../../shared/scheduledModelBaseline.js';

interface BotLanePermissionDependencies {
  asRecord(value: unknown, label: string): Record<string, unknown>;
  expectString(value: unknown, label: string): string;
  groupLaneGuestPolicy: typeof groupLaneGuestPolicy;
  effectiveBotLanePermissionMode: typeof effectiveBotLanePermissionMode;
  parseScheduledModelBaseline: typeof parseScheduledModelBaseline;
}

export function createBotLanePermissionTransactions({
  asRecord, expectString, groupLaneGuestPolicy, effectiveBotLanePermissionMode, parseScheduledModelBaseline,
}: BotLanePermissionDependencies) {
  function botsPersistSessionPermission(
    db: Database.Database,
    args: unknown,
  ): { updated: boolean } {
    const p = asRecord(args, 'bots.persistSessionPermission args');
    const sessionId = expectString(p.sessionId, 'sessionId');
    const mode = expectString(p.mode, 'mode');
    if (!['ask', 'default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'].includes(mode)) {
      throw Object.assign(new Error('invalid permission mode'), { code: 'INVALID_PARAMS' });
    }
    const profilePermission = mode === 'bypassPermissions' ? 'trusted' : mode === 'auto' ? 'auto' : mode === 'ask' ? 'ask' : null;
    return db.transaction(() => {
      if (p.expected !== undefined) {
        const check = batchPermissionCheck(sessionId, p.expected as BatchPermissionExpectation);
        if (!db.prepare(check.sql).get(...check.params)) {
          throw Object.assign(new Error('Task changed before permission update'), { code: 'PRECONDITION_FAILED' });
        }
      }
      const columns = db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>;
      const hasBaselineCol = columns.some((col) => col.name === 'scheduled_model_baseline');
      const hasAgentKindCol = columns.some((col) => col.name === 'agent_kind');
      const session = hasBaselineCol
        ? db.prepare(`SELECT id, ${hasAgentKindCol ? 'agent_kind AS agentKind, ' : ''}scheduled_model_baseline AS scheduledModelBaseline FROM sessions WHERE id = ?`)
          .get(sessionId) as { id: string; agentKind?: string | null; scheduledModelBaseline: string | null } | undefined
        : db.prepare('SELECT id FROM sessions WHERE id = ?').get(sessionId) as { id: string } | undefined;
      if (!session) return { updated: false };
      const savedBaseline = 'scheduledModelBaseline' in session
        ? parseScheduledModelBaseline(session.scheduledModelBaseline)
        : null;
      const nextBaseline = savedBaseline && !savedBaseline.pendingBotProfileVersion
        ? JSON.stringify({ ...savedBaseline, permissionMode: mode })
        : null;
      const crossPluginTemp = !!nextBaseline && !!savedBaseline
        && ((('agentKind' in session ? session.agentKind : null) === 'acp') !== (savedBaseline.agentKind === 'acp'));
      if (!profilePermission) {
        if (crossPluginTemp) {
          db.prepare('UPDATE sessions SET scheduled_model_baseline = ?, updated_at = ? WHERE id = ?')
            .run(nextBaseline, Date.now(), sessionId);
        } else if (nextBaseline) {
          db.prepare('UPDATE sessions SET permission_mode = ?, scheduled_model_baseline = ?, updated_at = ? WHERE id = ?')
            .run(mode, nextBaseline, Date.now(), sessionId);
        } else {
          db.prepare('UPDATE sessions SET permission_mode = ?, updated_at = ? WHERE id = ?')
            .run(mode, Date.now(), sessionId);
        }
        return { updated: true };
      }
      const link = db.prepare(`SELECT bot_id AS botId, role, route_key AS routeKey FROM bot_session_links
        WHERE session_id = ? AND role IN ('canonical', 'channel', 'group', 'thread', 'routine')
          AND archived_at IS NULL`).get(sessionId) as { botId: string; role: string; routeKey: string | null } | undefined;
      const clampedGuestLane = link?.role === 'group' && (groupLaneGuestPolicy(link.routeKey) === 'ro' || groupLaneGuestPolicy(link.routeKey) === 'auto');
      if (link && !clampedGuestLane) {
        const profile = db.prepare('SELECT current_version AS version FROM bot_profiles WHERE id = ?')
          .get(link.botId) as { version: number } | undefined;
        const version = profile
          ? db.prepare('SELECT capabilities_json AS json FROM bot_profile_versions WHERE bot_id = ? AND version = ?')
            .get(link.botId, profile.version) as { json: string } | undefined
          : undefined;
        if (!profile || !version) {
          throw Object.assign(new Error('Bot profile version missing'), { code: 'PRECONDITION_FAILED' });
        }
        let config: Record<string, unknown>;
        try {
          const parsed = JSON.parse(version.json) as unknown;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('unreadable');
          config = parsed as Record<string, unknown>;
        } catch {
          throw Object.assign(new Error('Bot profile capabilities are unreadable'), { code: 'PRECONDITION_FAILED' });
        }
        if (config.permissions !== profilePermission) {
          const next = JSON.stringify({ ...config, permissions: profilePermission });
          const changed = db.prepare(`UPDATE bot_profile_versions SET capabilities_json = ?
            WHERE bot_id = ? AND version = ? AND capabilities_json = ?`).run(next, link.botId, profile.version, version.json);
          if (changed.changes !== 1) {
            throw Object.assign(new Error('Bot profile changed while saving permission'), { code: 'PRECONDITION_FAILED' });
          }
        }
      }
      if (link && !clampedGuestLane) {
        const now = Date.now();
        const siblings = db.prepare(`SELECT l.session_id AS sessionId, l.role, l.route_key AS routeKey
          FROM bot_session_links l JOIN sessions s ON s.id = l.session_id
          WHERE l.bot_id = ? AND l.role IN ('canonical', 'group', 'channel', 'thread', 'routine')
            AND l.archived_at IS NULL AND s.source = 'bot' AND s.status = 'active'`)
          .all(link.botId) as Array<{ sessionId: string; role: string; routeKey: string | null }>;
        const updateStmt = db.prepare('UPDATE sessions SET permission_mode = ?, updated_at = ? WHERE id = ?');
        for (const sibling of siblings) {
          updateStmt.run(effectiveBotLanePermissionMode(mode, sibling.role, sibling.routeKey), now, sibling.sessionId);
        }
        if (nextBaseline) {
          db.prepare('UPDATE sessions SET scheduled_model_baseline = ? WHERE id = ?')
            .run(nextBaseline, sessionId);
        }
      } else if (link && clampedGuestLane) {
        const effectiveMode = effectiveBotLanePermissionMode(mode, link.role, link.routeKey);
        db.prepare('UPDATE sessions SET permission_mode = ?, updated_at = ? WHERE id = ?')
          .run(effectiveMode, Date.now(), sessionId);
      } else if (crossPluginTemp) {
        db.prepare('UPDATE sessions SET scheduled_model_baseline = ?, updated_at = ? WHERE id = ?')
          .run(nextBaseline, Date.now(), sessionId);
      } else if (nextBaseline) {
        db.prepare('UPDATE sessions SET permission_mode = ?, scheduled_model_baseline = ?, updated_at = ? WHERE id = ?')
          .run(mode, nextBaseline, Date.now(), sessionId);
      } else {
        db.prepare('UPDATE sessions SET permission_mode = ?, updated_at = ? WHERE id = ?')
          .run(mode, Date.now(), sessionId);
      }
      return { updated: true };
    })();
  }

  function botsReconcileLanePermission(db: Database.Database, args: unknown): { mode: string | null; changed: boolean; canonicalSessionId?: string } {
    const sessionId = expectString(asRecord(args, 'args').sessionId, 'sessionId');
    return db.transaction(() => {
      const row = db.prepare(`SELECT v.capabilities_json AS json, l.bot_id AS botId, l.role, l.route_key AS routeKey,
          s.permission_mode AS previousMode FROM bot_session_links l
        JOIN sessions s ON s.id = l.session_id
        JOIN bot_profiles p ON p.id = l.bot_id
        LEFT JOIN bot_profile_versions v ON v.bot_id = p.id AND v.version = p.current_version
        WHERE l.session_id = ? AND l.role IN ('canonical', 'channel', 'group', 'thread', 'routine') AND l.archived_at IS NULL
          AND s.source = 'bot' AND s.status = 'active' AND p.status = 'active'`).get(sessionId) as
        { json: string | null; botId: string; role: string; routeKey: string | null; previousMode: string } | undefined;
      if (!row) return { mode: null, changed: false };
      let parsed: unknown;
      try { parsed = typeof row.json === 'string' ? JSON.parse(row.json) : null; }
      catch { parsed = null; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw Object.assign(new Error('Bot profile capabilities are unreadable'), { code: 'PRECONDITION_FAILED' });
      }
      const config = parsed as Record<string, unknown>;
      const canonical = db.prepare(`SELECT s.id, s.permission_mode AS mode FROM bot_session_links l
        JOIN sessions s ON s.id = l.session_id
        WHERE l.bot_id = ? AND l.role = 'canonical' AND l.archived_at IS NULL
          AND s.source = 'bot' AND s.status = 'active'`).get(row.botId) as { id: string; mode: string } | undefined;
      if (canonical && ['ask', 'auto', 'bypassPermissions'].includes(canonical.mode)) {
        const permission = canonical.mode === 'bypassPermissions' ? 'trusted' : canonical.mode;
        const effectiveRowMode = effectiveBotLanePermissionMode(canonical.mode, row.role, row.routeKey);
        const siblingLanes = db.prepare(`SELECT l.role, l.route_key AS routeKey, s.permission_mode AS mode
          FROM bot_session_links l JOIN sessions s ON s.id = l.session_id
          WHERE l.bot_id = ? AND l.role IN ('channel', 'group', 'thread', 'routine') AND l.archived_at IS NULL
            AND s.source = 'bot' AND s.status = 'active'`)
          .all(row.botId) as Array<{ role: string; routeKey: string | null; mode: string }>;
        const staleLane = siblingLanes.some(
          (lane) => lane.mode !== effectiveBotLanePermissionMode(canonical.mode, lane.role, lane.routeKey),
        );
        if (config.permissions !== permission || staleLane) {
          botsPersistSessionPermission(db, { sessionId: canonical.id, mode: canonical.mode });
          return { mode: effectiveRowMode, changed: row.previousMode !== effectiveRowMode, canonicalSessionId: canonical.id };
        }
        return { mode: effectiveRowMode, changed: false };
      }
      if (row.role === 'canonical') return { mode: null, changed: false };
      const profileMode = config.permissions === 'trusted' ? 'bypassPermissions' : config.permissions === 'auto' ? 'auto' : 'ask';
      const mode = effectiveBotLanePermissionMode(profileMode, row.role, row.routeKey);
      const changed = db.prepare('UPDATE sessions SET permission_mode = ?, updated_at = ? WHERE id = ? AND permission_mode != ?')
        .run(mode, Date.now(), sessionId, mode).changes > 0;
      return { mode, changed };
    })();
  }

  return { botsPersistSessionPermission, botsReconcileLanePermission };
}
