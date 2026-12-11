import { createId } from '@paralleldrive/cuid2';
import { and, asc, eq } from 'drizzle-orm';
import type { getDbClient } from '../client/current.js';
import { rightSidebarTabs, sessions } from '../schema.js';
import { MAX_STATE_JSON_BYTES } from '../../../shared/rightSidebarTabState.js';
import { requireObject, requireString, throwIpcError } from '../../utils/ipcValidate.js';
const MAX_TABS_PER_SESSION = 20;
const SINGLETON_TAB_KINDS = new Set(['subagents']);

export interface TabRow {
  id: string;
  sessionId: string;
  kind: string;
  position: number;
  state: unknown;
  isActive: boolean;
  createdAt: number;
  updatedAt: number;
}

function parseState(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function rowToTab(row: typeof rightSidebarTabs.$inferSelect): TabRow {
  return {
    id: row.id,
    sessionId: row.sessionId,
    kind: row.kind,
    position: row.position,
    state: parseState(row.state),
    isActive: row.isActive,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function requireInt(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throwIpcError('INVALID_PARAMS', `${name} must be a non-negative integer`);
  }
  return value;
}

function serializeState(value: unknown): string {
  if (value === undefined) return '{}';
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    throwIpcError('INVALID_PARAMS', 'tab state must be JSON-serializable');
  }
  if (typeof json !== 'string') {
    throwIpcError('INVALID_PARAMS', 'tab state must be JSON-serializable');
  }
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes > MAX_STATE_JSON_BYTES) {
    throwIpcError(
      'RIGHT_SIDEBAR_STATE_TOO_LARGE',
      `tab state JSON too large: ${bytes} bytes (limit ${MAX_STATE_JSON_BYTES})`,
    );
  }
  return json;
}

export function createRightSidebarTabsService(deps: {
  getDb: () => ReturnType<typeof getDbClient>['drizzle'];
  changed: (sessionId: string) => void;
}) {
  return {
  'list': async (payload: unknown) => {
    const obj = requireObject(payload, 'list payload');
    const sessionId = requireString(obj.sessionId, 'sessionId');
    const db = deps.getDb();
    const sessionExists = await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    if (sessionExists.length === 0) {
      return {
        tabs: [],
        activeTabId: null,
        persistable: false,
      };
    }
    const rows = await db
      .select()
      .from(rightSidebarTabs)
      .where(eq(rightSidebarTabs.sessionId, sessionId))
      .orderBy(asc(rightSidebarTabs.position));
    const activeRow = rows.find((r) => r.isActive);
    return {
      tabs: rows.map(rowToTab),
      activeTabId: activeRow?.id ?? null,
      persistable: true,
    };
  },

  'ensure-singleton': async (payload: unknown) => {
    const obj = requireObject(payload, 'ensure singleton payload');
    const sessionId = requireString(obj.sessionId, 'sessionId');
    const kind = requireString(obj.kind, 'kind');
    if (!SINGLETON_TAB_KINDS.has(kind)) {
      throwIpcError('INVALID_PARAMS', `${kind} is not a singleton tab kind`);
    }
    const stateJson = serializeState(obj.state);
    const db = deps.getDb();
    const sessionExists = await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    if (sessionExists.length === 0) {
      return { tab: null, created: false, persistable: false };
    }
    const [existing] = await db
      .select()
      .from(rightSidebarTabs)
      .where(and(eq(rightSidebarTabs.sessionId, sessionId), eq(rightSidebarTabs.kind, kind)))
      .limit(1);
    if (existing) {
      return { tab: rowToTab(existing), created: false, persistable: true };
    }
    const current = await db
      .select({ id: rightSidebarTabs.id })
      .from(rightSidebarTabs)
      .where(eq(rightSidebarTabs.sessionId, sessionId));
    if (current.length >= MAX_TABS_PER_SESSION) {
      throwIpcError(
        'RIGHT_SIDEBAR_TOO_MANY_TABS',
        `session ${sessionId} already has ${MAX_TABS_PER_SESSION} tabs (limit reached)`,
      );
    }
    const now = Date.now();
    const id = `t_${createId()}`;
    await db
      .insert(rightSidebarTabs)
      .values({
        id,
        sessionId,
        kind,
        position: current.length,
        state: stateJson,
        isActive: false,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing();
    const [canonical] = await db
      .select()
      .from(rightSidebarTabs)
      .where(and(eq(rightSidebarTabs.sessionId, sessionId), eq(rightSidebarTabs.kind, kind)))
      .limit(1);
    if (!canonical) throw new Error(`failed to ensure ${kind} tab for session ${sessionId}`);
    const created = canonical.id === id;
    if (created) deps.changed(sessionId);
    return {
      tab: rowToTab(canonical),
      created,
      persistable: true,
    };
  },

  'upsert': async (payload: unknown) => {
    const obj = requireObject(payload, 'upsert payload');
    const id = requireString(obj.id, 'id');
    const sessionId = requireString(obj.sessionId, 'sessionId');
    const kind = requireString(obj.kind, 'kind');
    const position = requireInt(obj.position, 'position');
    const stateJson = serializeState(obj.state);
    const db = deps.getDb();
    const existing = await db
      .select({ id: rightSidebarTabs.id })
      .from(rightSidebarTabs)
      .where(eq(rightSidebarTabs.sessionId, sessionId));
    const isNew = !existing.some((r) => r.id === id);
    if (isNew && existing.length >= MAX_TABS_PER_SESSION) {
      throwIpcError(
        'RIGHT_SIDEBAR_TOO_MANY_TABS',
        `session ${sessionId} already has ${MAX_TABS_PER_SESSION} tabs (limit reached)`,
      );
    }
    const now = Date.now();
    await db
      .insert(rightSidebarTabs)
      .values({
        id,
        sessionId,
        kind,
        position,
        state: stateJson,
        isActive: false,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: rightSidebarTabs.id,
        set: { kind, position, state: stateJson, updatedAt: now },
      });
    deps.changed(sessionId);
    return { ok: true };
  },

  'close': async (payload: unknown, context?: { trustedNativeClient?: boolean }) => {
    const obj = requireObject(payload, 'close payload');
    const id = requireString(obj.id, 'id');
    const db = deps.getDb();
    const exists = await db
      .select({ id: rightSidebarTabs.id, sessionId: rightSidebarTabs.sessionId, kind: rightSidebarTabs.kind })
      .from(rightSidebarTabs)
      .where(eq(rightSidebarTabs.id, id))
      .limit(1);
    if (exists.length === 0) {
      throwIpcError('NOT_FOUND', `tab ${id} not found`);
    }
    if (exists[0].kind === 'terminal' && context?.trustedNativeClient !== true) {
      throwIpcError('PERMISSION_DENIED', 'A trusted native window is required to close a terminal');
    }
    await db.delete(rightSidebarTabs).where(eq(rightSidebarTabs.id, id));
    deps.changed(exists[0].sessionId);
    return { ok: true };
  },

  'setActive': async (payload: unknown) => {
    const obj = requireObject(payload, 'setActive payload');
    const sessionId = requireString(obj.sessionId, 'sessionId');
    const targetId = obj.id === null ? null : requireString(obj.id, 'id');
    const db = deps.getDb();
    const now = Date.now();
    await db
      .update(rightSidebarTabs)
      .set({ isActive: false, updatedAt: now })
      .where(eq(rightSidebarTabs.sessionId, sessionId));
    if (targetId !== null) {
      const exists = await db
        .select({ id: rightSidebarTabs.id })
        .from(rightSidebarTabs)
        .where(and(eq(rightSidebarTabs.id, targetId), eq(rightSidebarTabs.sessionId, sessionId)))
        .limit(1);
      if (exists.length === 0) {
        throwIpcError('NOT_FOUND', `tab ${targetId} not found in session ${sessionId}`);
      }
      await db
        .update(rightSidebarTabs)
        .set({ isActive: true, updatedAt: now })
        .where(and(eq(rightSidebarTabs.id, targetId), eq(rightSidebarTabs.sessionId, sessionId)));
    }
    deps.changed(sessionId);
    return { ok: true };
  },

  'reorder': async (payload: unknown) => {
    const obj = requireObject(payload, 'reorder payload');
    const sessionId = requireString(obj.sessionId, 'sessionId');
    if (!Array.isArray(obj.orderedIds)) {
      throwIpcError('INVALID_PARAMS', 'orderedIds must be an array');
    }
    const orderedIds: string[] = (obj.orderedIds as unknown[]).map((id, i) => {
      if (typeof id !== 'string' || id === '') {
        throwIpcError('INVALID_PARAMS', `orderedIds[${i}] must be a non-empty string`);
      }
      return id;
    });
    const db = deps.getDb();
    const now = Date.now();
    for (let i = 0; i < orderedIds.length; i++) {
      await db
        .update(rightSidebarTabs)
        .set({ position: i, updatedAt: now })
        .where(
          and(eq(rightSidebarTabs.id, orderedIds[i]), eq(rightSidebarTabs.sessionId, sessionId)),
        );
    }
    deps.changed(sessionId);
    return { ok: true };
  },

  };
}
