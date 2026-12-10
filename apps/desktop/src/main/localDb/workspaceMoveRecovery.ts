import { promises as fs } from 'node:fs';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { eq } from 'drizzle-orm';
import { resolveBetterSqliteNativeBinding } from './betterSqliteFactory.js';
import { botProfiles } from './schema.js';
import { recoverWorkspaceMovesAtStartup } from '../workspace-migration/service.js';

export async function recoverDesktopWorkspaceMoves(
  ownerRoot: string,
  dbFile: string,
  exclusiveStartup: boolean,
): Promise<void> {
  await recoverWorkspaceMovesAtStartup(ownerRoot, exclusiveStartup, async (botId) => {
    let db: Database.Database | undefined;
    try {
      const before = await fs.lstat(dbFile, { bigint: true });
      if (!before.isFile() || before.nlink !== 1n || !before.ino) return false;
      const nativeBinding = resolveBetterSqliteNativeBinding();
      db = new Database(dbFile, {
        readonly: true,
        fileMustExist: true,
        ...(nativeBinding ? { nativeBinding } : {}),
      });
      const rows = await drizzle(db).select({ id: botProfiles.id }).from(botProfiles)
        .where(eq(botProfiles.id, botId)).limit(1);
      const after = await fs.lstat(dbFile, { bigint: true });
      return rows.length === 0 && after.isFile() && after.nlink === 1n &&
        before.dev === after.dev && before.ino === after.ino && before.birthtimeNs === after.birthtimeNs;
    } catch {
      return false;
    } finally {
      db?.close();
    }
  });
}
