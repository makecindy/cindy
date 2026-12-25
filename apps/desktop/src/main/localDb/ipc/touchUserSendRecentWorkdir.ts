import type { DbClient } from '../client/DbClient';
import type { touchUserSendRow } from '../sessionQueries.js';
import type { touchRecentWorkdir as touchRecentWorkdirInDb } from './recentWorkdirsCore.js';
import { isRetainableProjectSession } from '../../../shared/sessionSource.js';
import { normalizeWorkingDirForProjectSettings } from '../../../shared/workingDir.js';

export async function recordRecentWorkdirForSend<OwnerScope>({
  updated,
  ts,
  dbClient,
  ownerScope,
  touchRecentWorkdir,
  broadcastRecentWorkdirsChanged,
}: {
  updated: Awaited<ReturnType<typeof touchUserSendRow>>;
  ts: number;
  dbClient: DbClient;
  ownerScope: OwnerScope;
  touchRecentWorkdir: typeof touchRecentWorkdirInDb;
  broadcastRecentWorkdirsChanged: (path: string, ownerScope: OwnerScope) => void;
}): Promise<void> {
  const row = updated[0];
  if (
    row.workspaceKind === 'project' &&
    row.workingDir &&
    !row.remoteHostId &&
    isRetainableProjectSession(row)
  ) {
    const projectDir = normalizeWorkingDirForProjectSettings(row.projectDir ?? row.workingDir);
    const touched = await touchRecentWorkdir(projectDir, ts, process.platform, dbClient);
    if (touched && projectDir) broadcastRecentWorkdirsChanged(projectDir, ownerScope);
  }
}
