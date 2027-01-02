import { and, eq, inArray, ne } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';

import { sessions } from '../localDb/schema.js';
import { discordWorkingDirectoryLeaf } from './discord/adapterCore.js';
import { wechatManagedWorkingDirName } from './wechat/channelSettings.js';

export type StartupReconcileDb = Pick<BetterSQLite3Database, 'select' | 'update'>;
export type StartupReconcileLog = { warn: (message: string, meta?: Record<string, unknown>) => void };

export interface OwnerScopedImWorkingDirResolvers {
  feishu?: (botContextId: string) => string;
  discord?: (botContextId: string, userId?: string) => string;
  telegram?: (botContextId: string) => string;
  wechat?: (botContextId: string) => string;
}

const BACKFILL_CHUNK_SIZE = 500;

function hasManagedWorkingDirLeaf(
  workingDir: string | null | undefined,
  leaf: string,
): boolean {
  const trimmed = workingDir?.trim();
  if (!trimmed) return true;
  const normalized = trimmed.replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized.endsWith(`/im-working-dir/${leaf}`);
}

export function isDiscordManagedWorkingDir(
  workingDir: string | null | undefined,
  botContextId: string | null | undefined,
  imUserId?: string | null,
): boolean {
  if (!workingDir?.trim()) return true;
  if (!botContextId) return false;
  const currentLeaf = discordWorkingDirectoryLeaf(botContextId, imUserId ?? undefined);
  if (hasManagedWorkingDirLeaf(workingDir, currentLeaf)) return true;
  const legacyLeaf = discordWorkingDirectoryLeaf(botContextId);
  return legacyLeaf !== currentLeaf && hasManagedWorkingDirLeaf(workingDir, legacyLeaf);
}

export function isWechatManagedWorkingDir(
  workingDir: string | null | undefined,
  botContextId: string | null | undefined,
): boolean {
  if (!workingDir?.trim()) return true;
  if (!botContextId) return false;
  return hasManagedWorkingDirLeaf(workingDir, wechatManagedWorkingDirName(botContextId));
}

export async function backfillDiscordDialogueWorkspaceKinds(
  db: StartupReconcileDb,
  log: StartupReconcileLog,
): Promise<void> {
  try {
    const rows = await db
      .select({
        id: sessions.id,
        workingDir: sessions.workingDir,
        botContextId: sessions.imBotContextId,
        imUserId: sessions.imUserId,
      })
      .from(sessions)
      .where(and(eq(sessions.source, 'discord'), ne(sessions.workspaceKind, 'dialogue')));
    const managedIds = rows
      .filter((row) => isDiscordManagedWorkingDir(row.workingDir, row.botContextId, row.imUserId))
      .map((row) => row.id);
    for (let index = 0; index < managedIds.length; index += BACKFILL_CHUNK_SIZE) {
      await db
        .update(sessions)
        .set({ workspaceKind: 'dialogue' })
        .where(inArray(sessions.id, managedIds.slice(index, index + BACKFILL_CHUNK_SIZE)));
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(`discord sessions workspaceKind backfill failed (non-fatal): ${msg}`);
  }
}

export async function reconcileOwnerScopedImWorkingDirsCore(
  db: StartupReconcileDb,
  resolvers: OwnerScopedImWorkingDirResolvers,
  log: StartupReconcileLog,
): Promise<void> {
  try {
    if (resolvers.feishu) {
      const rows = await db
        .select({
          id: sessions.id,
          workingDir: sessions.workingDir,
          botContextId: sessions.feishuBotAppId,
        })
        .from(sessions)
        .where(eq(sessions.source, 'feishu'));
      for (const row of rows) {
        if (!row.botContextId) continue;
        if (!hasManagedWorkingDirLeaf(row.workingDir, row.botContextId)) continue;
        const scoped = resolvers.feishu(row.botContextId);
        if (row.workingDir === scoped) continue;
        await db.update(sessions).set({ workingDir: scoped }).where(eq(sessions.id, row.id));
      }
    }

    if (resolvers.discord) {
      const rows = await db
        .select({
          id: sessions.id,
          workingDir: sessions.workingDir,
          botContextId: sessions.imBotContextId,
          imUserId: sessions.imUserId,
        })
        .from(sessions)
        .where(eq(sessions.source, 'discord'));
      for (const row of rows) {
        if (!row.botContextId) continue;
        if (!isDiscordManagedWorkingDir(row.workingDir, row.botContextId, row.imUserId)) continue;
        const scoped = resolvers.discord(row.botContextId, row.imUserId ?? undefined);
        if (row.workingDir === scoped) continue;
        await db.update(sessions).set({ workingDir: scoped }).where(eq(sessions.id, row.id));
      }
    }

    if (resolvers.telegram) {
      const rows = await db
        .select({
          id: sessions.id,
          workingDir: sessions.workingDir,
          botContextId: sessions.imBotContextId,
        })
        .from(sessions)
        .where(eq(sessions.source, 'telegram'));
      for (const row of rows) {
        if (!row.botContextId) continue;
        if (!hasManagedWorkingDirLeaf(row.workingDir, `telegram-${row.botContextId}`)) continue;
        const scoped = resolvers.telegram(row.botContextId);
        if (row.workingDir === scoped) continue;
        await db.update(sessions).set({ workingDir: scoped }).where(eq(sessions.id, row.id));
      }
    }

    if (resolvers.wechat) {
      const rows = await db
        .select({
          id: sessions.id,
          workingDir: sessions.workingDir,
          botContextId: sessions.imBotContextId,
        })
        .from(sessions)
        .where(eq(sessions.source, 'wechat'));
      for (const row of rows) {
        if (!row.botContextId) continue;
        if (!isWechatManagedWorkingDir(row.workingDir, row.botContextId)) continue;
        const scoped = resolvers.wechat(row.botContextId);
        if (row.workingDir?.trim() && !isWechatManagedWorkingDir(scoped, row.botContextId)) continue;
        if (row.workingDir === scoped) continue;
        await db.update(sessions).set({ workingDir: scoped }).where(eq(sessions.id, row.id));
      }
    }
  } catch (err) {
    log.warn('IM owner-scoped working-dir reconciliation failed (non-fatal)', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
