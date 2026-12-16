import { and, eq, inArray, isNull } from 'drizzle-orm';

import type { EngineKind, SessionMeta, SessionStorage, WorkspaceKind } from '@cindy/maker-core';

import { dbToMakerEngineKind, makerToDbEngineKind, type DbEngineKind } from '../../shared/agentKindConversion.js';
import { DESKTOP_VISIBLE_SESSION_SOURCES } from '../../shared/sessionSource.js';
import { normalizeWorkingDirForStorage } from '../../shared/workingDir.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { normalizeRemoteHostId } from '../localDb/mapper.js';
import { sessions } from '../localDb/schema.js';
import { noteSessionHidden } from '../localDb/sessionFlagRegistry.js';

function toDbKind(k: EngineKind): DbEngineKind {
  return makerToDbEngineKind(k);
}

function fromDbKind(k: string): EngineKind {
  return dbToMakerEngineKind(k);
}

function normalizeWorkspaceKind(value: unknown): WorkspaceKind {
  return value === 'dialogue' ? 'dialogue' : 'project';
}

type NativeSessionOwner = NonNullable<Parameters<SessionStorage['update']>[2]>;

function nativeSessionOwnerMatches(owner: NativeSessionOwner | undefined) {
  if (!owner) return undefined;
  return and(eq(sessions.agentKind, toDbKind(owner.agentKind)),
    owner.agentKind === 'acp' ? eq(sessions.providerId, owner.providerId ?? '') : undefined,
    owner.sdkSessionId === undefined ? isNull(sessions.sdkSessionId) : eq(sessions.sdkSessionId, owner.sdkSessionId));
}

type SessionRow = typeof sessions.$inferSelect;

function rowToMeta(row: SessionRow): SessionMeta {
  return {
    id: row.id,
    agentKind: fromDbKind(row.agentKind),
    workDir: row.workingDir ?? '',
    title: row.title,
    model: row.model,
    providerId: row.providerId,
    workspaceKind: row.workspaceKind,
    projectDir: row.projectDir,
    effort: row.effort,
    permissionMode: row.permissionMode,
    fastMode: row.fastMode,
    planMode: row.planModeEnabled,
    ...(row.source === 'scheduler' ? { creationSource: 'scheduler' as const } : {}),
    ...(row.source === 'review' ? { reviewMode: true as const } : {}),
    sdkSessionId: row.sdkSessionId ?? undefined,
    parentSessionId: row.parentSessionId ?? undefined,
    remoteHostId: row.remoteHostId ?? undefined,
    ...(row.agentDeviceId ? { agentDeviceId: row.agentDeviceId } : {}),
    ...(row.hiddenAt != null ? { hiddenAt: row.hiddenAt } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export interface SessionStorageDeps {
  db(): DbClient;
  pruneSessionContextBudget?(sessionId: string): void;
}

export class OwnerSessionStorage implements SessionStorage {
  constructor(private readonly deps: SessionStorageDeps) {}

  async create(meta: Omit<SessionMeta, 'createdAt' | 'updatedAt'>): Promise<SessionMeta> {
    const client = this.deps.db();
    const db = client.drizzle;
    const now = Date.now();
    const workingDir = normalizeWorkingDirForStorage(meta.workDir);
    await db.insert(sessions).values({
      id: meta.id,
      title: meta.title,
      workingDir,
      workspaceKind: normalizeWorkspaceKind(meta.workspaceKind),
      projectDir: normalizeWorkingDirForStorage(meta.projectDir),
      model: meta.model,
      providerId: meta.providerId?.trim() || null,
      effort: meta.effort ?? 'high',
      permissionMode: meta.permissionMode ?? 'ask',
      fastMode: meta.fastMode ?? false,
      planModeEnabled: meta.planMode ?? false,
      status: 'active',
      sdkSessionId: meta.sdkSessionId ?? null,
      agentKind: toDbKind(meta.agentKind),
      parentSessionId: meta.parentSessionId ?? null,
      remoteHostId: normalizeRemoteHostId(meta.remoteHostId),
      agentDeviceId: normalizeRemoteHostId(meta.remoteHostId) ? null : normalizeRemoteHostId(meta.agentDeviceId),
      source: meta.reviewMode === true ? 'review' : meta.creationSource === 'scheduler' ? 'scheduler' : 'desktop',
      ...(meta.hiddenAt != null ? { hiddenAt: meta.hiddenAt } : {}),
      createdAt: now,
      updatedAt: now,
    });
    if (meta.hiddenAt != null) noteSessionHidden(meta.id, true, client);
    return { ...meta, workDir: workingDir ?? '', createdAt: now, updatedAt: now };
  }

  async get(id: string): Promise<SessionMeta | null> {
    const db = this.deps.db().drizzle;
    const rows = await db.select().from(sessions).where(eq(sessions.id, id)).limit(1);
    return rows[0] ? rowToMeta(rows[0]) : null;
  }

  async getStatus(id: string): Promise<'active' | 'archived' | 'deleted' | null> {
    const db = this.deps.db().drizzle;
    const rows = await db
      .select({ status: sessions.status })
      .from(sessions)
      .where(eq(sessions.id, id))
      .limit(1);
    const status = rows[0]?.status;
    return status === 'active' || status === 'archived' || status === 'deleted' ? status : null;
  }

  async list(): Promise<SessionMeta[]> {
    const db = this.deps.db().drizzle;
    const rows = await db
      .select()
      .from(sessions)
      .where(inArray(sessions.source, DESKTOP_VISIBLE_SESSION_SOURCES));
    return rows.map(rowToMeta);
  }

  async update(id: string, patch: Partial<SessionMeta>, expected?: NativeSessionOwner): Promise<SessionMeta> {
    const db = this.deps.db().drizzle;
    const updateFields: Record<string, unknown> = { updatedAt: Date.now() };
    if (patch.title !== undefined) updateFields.title = patch.title;
    if (patch.model !== undefined) updateFields.model = patch.model;
    if (patch.sdkSessionId !== undefined) updateFields.sdkSessionId = patch.sdkSessionId;
    const result = await db.update(sessions).set(updateFields)
      .where(and(eq(sessions.id, id), nativeSessionOwnerMatches(expected))).run();
    if (expected && !result.changes) throw new Error('Native session ownership changed during persistence');
    const rows = await db.select().from(sessions).where(eq(sessions.id, id)).limit(1);
    if (!rows[0]) throw new Error(`Session ${id} not found after update`);
    return rowToMeta(rows[0]);
  }

  async compareAndClearSdkSessionId(
    id: string,
    expectedSdkSessionId: string,
    expected?: NativeSessionOwner,
  ): Promise<boolean> {
    const db = this.deps.db().drizzle;
    const result = await db
      .update(sessions)
      .set({ sdkSessionId: null, updatedAt: Date.now() })
      .where(and(eq(sessions.id, id), eq(sessions.sdkSessionId, expectedSdkSessionId), nativeSessionOwnerMatches(expected)))
      .run();
    return result.changes > 0;
  }

  async delete(id: string): Promise<void> {
    const db = this.deps.db().drizzle;
    await db.delete(sessions).where(eq(sessions.id, id));
    try {
      this.deps.pruneSessionContextBudget?.(id);
    } catch (error) {
      console.warn('[session-storage] pruning context window budget failed', {
        sessionId: id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

