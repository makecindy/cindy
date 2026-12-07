import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';

import { DESKTOP_VISIBLE_SESSION_SOURCES } from '../../shared/sessionSource.js';
import { normalizeWorkingDirForGrouping, normalizeWorkingDirForStorage } from '../../shared/workingDir.js';
import { getDbClient } from '../localDb/client/current';
import { sessions } from '../localDb/schema';

export function deriveAllowedSkillhubProjectRoots(
  workingDirs: readonly (string | null)[],
): string[] {
  return [...new Set(
    workingDirs
      .flatMap((workingDir) => [normalizeWorkingDirForGrouping(workingDir), normalizeWorkingDirForStorage(workingDir)])
      .filter((workingDir): workingDir is string => workingDir !== null),
  )];
}

function activeProjectRows() {
  return getDbClient().drizzle
    .select({ workingDir: sessions.workingDir, projectDir: sessions.projectDir })
    .from(sessions)
    .where(
      and(
        inArray(sessions.source, DESKTOP_VISIBLE_SESSION_SOURCES),
        eq(sessions.status, 'active'),
        eq(sessions.workspaceKind, 'project'),
        isNotNull(sessions.workingDir),
        isNull(sessions.remoteHostId),
      ),
    );
}

/** Host's in-process SQLite handle supports synchronous authorization at commit. */
export function listAllowedSkillhubProjectRootsSync(): string[] {
  return deriveAllowedSkillhubProjectRoots(activeProjectRows().all().map(row => row.workingDir));
}

/**
 * Project roots that Main currently owns through active local project sessions.
 * Renderer-provided SkillHub scan requests must be a subset of this catalogue.
 */
export async function listAllowedSkillhubProjectRoots(
  requestedAliases?: Map<string, string>,
): Promise<string[]> {
  const rows = await activeProjectRows();

  const roots = deriveAllowedSkillhubProjectRoots(rows.map((row) => row.workingDir));
  if (process.platform === 'win32' && requestedAliases?.size) {
    const known = new Set(roots.map((root) => path.resolve(root).toLowerCase()));
    for (const { projectDir, workingDir } of rows) {
      if (!projectDir || !workingDir || !path.isAbsolute(projectDir) || !path.isAbsolute(workingDir)) continue;
      const key = path.resolve(projectDir).toLowerCase();
      if (known.has(key) || !requestedAliases.has(key) || requestedAliases.get(key)) continue;
      try {
        const [registered, active] = await Promise.all([realpath(projectDir), realpath(workingDir)]);
        // Scan through the owned cwd even if the registered junction is subsequently redirected.
        if (registered === active) requestedAliases.set(key, workingDir);
      } catch {
        // An unavailable directory cannot establish an alias.
      }
    }
  }
  return roots;
}
