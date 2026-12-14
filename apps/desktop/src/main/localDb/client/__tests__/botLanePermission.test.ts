import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { createBotPermissionSync } from '../../../maker-ipc/botPermissionSyncCore.js';
import { buildDbWorkerBundle } from '../../__tests__/dbWorkerTestUtils.js';
import { loadSqliteVec, supportsBundledSqliteVec } from '../../__tests__/sqliteVecTestUtils.js';
import { createBetterSqliteDatabase } from '../../betterSqliteFactory.js';
import { runMigrationReplay } from '../../migrationRunner.js';
import { createDbClient } from '../DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../current.js';

const drizzleDir = path.resolve(__dirname, '../../../../../drizzle');
const baseline = {
  scopeId: 'scheduled', agentKind: 'codex', model: 'prior', providerId: null,
  effort: null, fastMode: false, permissionMode: 'ask',
};

function seed(dbPath: string) {
  const db = createBetterSqliteDatabase(dbPath);
  try {
    loadSqliteVec(db);
    runMigrationReplay(db, { drizzleDir });
    db.exec(`
      INSERT INTO sessions(id, source, status, permission_mode, created_at, updated_at) VALUES
        ('plain','desktop','active','ask',1,1),
        ('main','bot','active','bypassPermissions',1,1),
        ('lane','bot','active','ask',1,1),
        ('guest','bot','active','bypassPermissions',1,1),
        ('old','bot','archived','ask',1,1);
      INSERT INTO bot_profiles(id, display_name, canonical_session_id, created_at, updated_at)
        VALUES ('bot','Test','main',1,1);
      INSERT INTO bot_profile_versions(id, bot_id, version, capabilities_json, created_at)
        VALUES ('version','bot',1,'{"permissions":"ask","extra":1}',1);
      INSERT INTO bot_session_links(id, bot_id, session_id, role, route_key, created_at, archived_at) VALUES
        ('main','bot','main','canonical',NULL,1,NULL),
        ('lane','bot','lane','channel','channel',1,NULL),
        ('guest','bot','guest','group','group:g:access:tools:1:policy:ro',1,NULL),
        ('old','bot','old','history','old',1,2);
      CREATE TRIGGER fail_lane BEFORE UPDATE OF permission_mode ON sessions WHEN NEW.id = 'lane'
        BEGIN SELECT RAISE(ABORT, 'lane write failed'); END;
    `);
    db.prepare("UPDATE sessions SET scheduled_model_baseline = ? WHERE id = 'main'").run(JSON.stringify(baseline));
  } finally {
    db.close();
  }
}

describe.skipIf(!supportsBundledSqliteVec)('send-time bot permission reconciliation', () => {
  it.each(['inline', 'file'])('checks retries and rolls back partial repairs through the %s worker', async worker => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-permission-'));
    const dbPath = path.join(dir, 'test.db');
    try {
      seed(dbPath);
      const client = await createDbClient({
        dbPath, drizzleDir, betterSqliteModulePath: require.resolve('better-sqlite3'),
        ...(worker === 'inline' ? { useInlineWorker: true } : { workerScriptPath: await buildDbWorkerBundle(path.join(dir, 'build')) }),
      });
      try {
        setCurrentDbClient(client, 'user');
        const broadcastSessionPatched = vi.fn();
        const { syncBotLanePermission } = createBotPermissionSync({ getMakerIfReady: () => null, broadcastSessionPatched });
        const reconcile = (sessionId: string) => client.tx('bots.reconcileLanePermission', { sessionId });
        const profile = () => client.queryOne('SELECT capabilities_json AS json FROM bot_profile_versions');
        const modes = () => client.query('SELECT id, permission_mode AS mode FROM sessions ORDER BY id');

        await syncBotLanePermission('plain');
        await syncBotLanePermission('plain');
        expect(broadcastSessionPatched).not.toHaveBeenCalled();
        expect(await reconcile('plain')).toEqual({ mode: null, changed: false });
        expect(await reconcile('old')).toEqual({ mode: null, changed: false });
        await expect(client.tx('unknown.probe', {})).rejects.toMatchObject({ code: 'UNKNOWN_TX' });
        await expect(client.tx('bots.reconcileLanePermission', {})).rejects.toMatchObject({ code: 'INVALID_ARGS' });

        const before = await modes();
        await expect(syncBotLanePermission('lane')).rejects.toThrow('lane write failed');
        expect(await modes()).toEqual(before);
        expect(await profile()).toEqual({ json: '{"permissions":"ask","extra":1}' });
        await client.exec('DROP TRIGGER fail_lane');
        expect(await reconcile('lane')).toEqual({ mode: 'bypassPermissions', changed: true, canonicalSessionId: 'main' });
        expect(await profile()).toEqual({ json: '{"permissions":"trusted","extra":1}' });
        expect(await modes()).toEqual([
          { id: 'guest', mode: 'ask' }, { id: 'lane', mode: 'bypassPermissions' },
          { id: 'main', mode: 'bypassPermissions' }, { id: 'old', mode: 'ask' }, { id: 'plain', mode: 'ask' },
        ]);
        const row = await client.queryOne<{ json: string }>("SELECT scheduled_model_baseline AS json FROM sessions WHERE id = 'main'");
        expect(JSON.parse(row!.json)).toEqual({ ...baseline, permissionMode: 'bypassPermissions' });
        expect(await reconcile('guest')).toEqual({ mode: 'ask', changed: false });
        expect(await reconcile('lane')).toEqual({ mode: 'bypassPermissions', changed: false });

        await client.exec("UPDATE bot_session_links SET archived_at = 2 WHERE session_id = 'main'");
        await client.exec("UPDATE bot_session_links SET route_key = 'group:g:access:tools:1:policy:auto' WHERE session_id = 'guest'");
        expect(await reconcile('guest')).toEqual({ mode: 'auto', changed: true });
        expect(await reconcile('guest')).toEqual({ mode: 'auto', changed: false });

        await client.exec("UPDATE bot_profile_versions SET capabilities_json = '{'");
        const repaired = await modes();
        await expect(syncBotLanePermission('lane')).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
        expect(await modes()).toEqual(repaired);
        await syncBotLanePermission('plain');
      } finally {
        clearCurrentDbClient(client);
        await client.dispose();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
