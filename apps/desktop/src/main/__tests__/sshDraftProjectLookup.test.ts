/**
 * #14965 P1 regression: these tests execute the production Drizzle query against
 * SQLite. Existing SSH draft-reader tests stub `findProjects`, so they cannot
 * catch a broken saved-session ownership/eligibility lookup.
 * Minimum failing input: a saved matching row is omitted or an ineligible row
 * authorizes the selected SSH project. Unit tier; two cases passed in 10 ms
 * (focused Vitest invocation, 1.27 s including startup and collection).
 */
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import * as schema from '../localDb/schema';
import { findSshDraftProjectRows } from '../git-context/sshDraftProjectLookup';

describe('findSshDraftProjectRows', () => {
  let sqlite: Database.Database;
  let db: BetterSQLite3Database<typeof schema>;

  beforeEach(() => {
    sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE sessions (
        remote_host_id TEXT,
        workspace_kind TEXT NOT NULL,
        status TEXT NOT NULL,
        hidden_at INTEGER,
        working_dir TEXT,
        project_dir TEXT
      )
    `);
    db = drizzle(sqlite, { schema });
  });

  afterEach(() => sqlite.close());

  function save(row: {
    host?: string;
    kind?: 'project' | 'dialogue';
    status?: 'active' | 'archived' | 'deleted';
    hiddenAt?: number | null;
    workingDir: string;
    projectDir?: string | null;
  }): void {
    sqlite.prepare(`
      INSERT INTO sessions (remote_host_id, workspace_kind, status, hidden_at, working_dir, project_dir)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      row.host ?? 'ssh-1',
      row.kind ?? 'project',
      row.status ?? 'active',
      row.hiddenAt ?? null,
      row.workingDir,
      row.projectDir ?? null,
    );
  }

  it('returns only the eligible exact saved directory for the selected host', async () => {
    save({ workingDir: '/srv/project', projectDir: '/srv/project' });
    save({ host: 'ssh-2', workingDir: '/srv/project', projectDir: '/srv/project' });
    save({ kind: 'dialogue', workingDir: '/srv/project', projectDir: '/srv/project' });
    save({ status: 'deleted', workingDir: '/srv/project', projectDir: '/srv/project' });
    save({ hiddenAt: 10, workingDir: '/srv/project', projectDir: '/srv/project' });

    await expect(findSshDraftProjectRows(db, 'ssh-1', '/srv/project')).resolves.toEqual([
      { remoteHostId: 'ssh-1', workingDir: '/srv/project', projectDir: '/srv/project' },
    ]);
  });

  it('finds explicit project roots and legacy saved worktrees under supported containers', async () => {
    save({ workingDir: '/tmp/checkout', projectDir: '/srv/project' });
    save({ workingDir: '/srv/project/.worktrees/topic' });
    save({ workingDir: '/srv/project/.claude/worktrees/topic' });
    save({ workingDir: '/srv/project/.worktreesExtra/topic' });
    save({ workingDir: '/srv/project-child/.worktrees/topic' });
    save({ kind: 'dialogue', workingDir: '/srv/project/.worktrees/dialogue' });
    save({ status: 'deleted', workingDir: '/srv/project/.worktrees/deleted' });
    save({ hiddenAt: 20, workingDir: '/srv/project/.worktrees/hidden' });
    save({ host: 'ssh-2', workingDir: '/srv/project/.worktrees/other-host' });

    const rows = await findSshDraftProjectRows(db, 'ssh-1', '/srv/project');
    expect(new Set(rows.map((row) => row.workingDir))).toEqual(new Set([
      '/tmp/checkout',
      '/srv/project/.worktrees/topic',
      '/srv/project/.claude/worktrees/topic',
    ]));
  });
});
