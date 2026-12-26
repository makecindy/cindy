import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { it } from 'vitest';
import { dailyContextBoundarySql, previousLocalDay, startDailyContext } from '../botDailyContextCore.js';

it('uses local midnight even across short nights, year changes and backwards clock adjustments', () => {
  const now = new Date(2026, 0, 1, 0, 1).getTime();
  const due = (createdAt: number) => previousLocalDay({ clientId: 'first', createdAt }, now);
  assert.equal(due(now - 60_001), true);
  assert.equal(due(now - 60_000), false);
  assert.equal(due(now + 86_400_000), false);
  assert.equal(previousLocalDay(undefined, now), false);
});

it('selects only opted-in main chats and skips automated activity, duplicates and rewound messages', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE bot_profiles(id, current_version, canonical_session_id, status, hidden_at);
      CREATE TABLE bot_profile_versions(bot_id, version, capabilities_json);
      CREATE TABLE bot_session_links(bot_id, session_id, role, archived_at);
      CREATE TABLE messages(session_id, client_id, role, content, created_at, rewind_at, agent_meta);
      INSERT INTO bot_profiles VALUES ('b',1,'s','active',NULL);
      INSERT INTO bot_profile_versions VALUES ('b',1,'{}');
      INSERT INTO bot_session_links VALUES ('b','s','canonical',NULL);
      INSERT INTO messages VALUES
        ('s','human','user','hello',1,NULL,NULL),
        ('s','job','user','job',2,NULL,'{"origin":{"kind":"scheduler"}}'),
        ('s','auto','user','auto',3,NULL,'{"autoResume":true}'),
        ('s','plugin','user','push',4,NULL,'{"sourcePlugin":"x"}'),
        ('s','deleted','user','hidden',5,6,NULL),
        ('s','action','user','{"text":"[UI_ACTION_TRIGGER]"}',7,NULL,NULL),
        ('s','tool','tool_result','large output',8,NULL,NULL),
        ('s','command','user','/context',8,NULL,NULL),
        ('s','structured','user','{"text":"  /compact keep notes"}',8,NULL,NULL),
        ('s','quoted','user','"/context"',8,NULL,NULL);
    `);
    const read = (clientId = 'new', clear = 0) => db.prepare(dailyContextBoundarySql).get('s', clear, clientId)?.clientId;
    assert.equal(read(), undefined);
    db.exec(`UPDATE bot_profile_versions SET capabilities_json = '{"dailyFreshContext":true}'`);
    assert.equal(read(), 'human');
    assert.equal(read('new', 1), undefined);
    assert.equal(read('human'), undefined);
    db.exec("INSERT INTO messages VALUES ('s','normal','user','Explain /context',8,NULL,NULL)");
    assert.equal(read(), 'normal');
    db.exec("INSERT INTO messages VALUES ('s','steer','user','steered input',8,NULL,'{\"delivery\":\"steer\"}')");
    assert.equal(read(), 'normal');
    db.exec(`INSERT INTO messages VALUES
      ('s','switch','agent_switch','{}',8,NULL,NULL),
      ('s','quiet','user','skip',8,NULL,'{"silentInput":true}'),
      ('s','invalid','user','skip',8,NULL,'!'),
      ('s','rewound','context_rebuild','{}',9,10,NULL)`);
    assert.equal(read(), 'switch');
    db.exec("UPDATE bot_profiles SET hidden_at = 1");
    assert.equal(read(), undefined);
    db.exec("UPDATE bot_profiles SET hidden_at = NULL, status = 'paused'");
    assert.equal(read(), undefined);
    db.exec("UPDATE bot_profiles SET status = 'active'");
    db.exec("INSERT INTO messages VALUES ('s','day','context_rebuild','{}',9,NULL,NULL)");
    assert.equal(read(), 'day');
    db.exec("INSERT INTO messages VALUES ('s','hidden-marker','context_rebuild','{}',10,10,NULL)");
    assert.equal(read(), 'hidden-marker');
    db.exec("UPDATE bot_session_links SET role = 'delegation'");
    assert.equal(read(), undefined);
    db.exec("UPDATE bot_session_links SET role = 'canonical', archived_at = 10");
    assert.equal(read(), undefined);
    db.exec("UPDATE bot_session_links SET archived_at = NULL; UPDATE bot_profile_versions SET capabilities_json = 'invalid'");
    assert.equal(read(), undefined);
  } finally {
    db.close();
  }
});

it('rechecks activity and the persisted boundary after closing and propagates commit failure', async () => {
  let boundary = { clientId: 'past', createdAt: 1 };
  let blocked = true;
  let closes = 0;
  let commits = 0;
  const options = {
    signal: new AbortController().signal,
    readBoundary: async () => boundary,
    blocked: () => blocked,
    close: async () => { closes++; },
    commit: async () => { commits++; },
  };
  assert.equal(await startDailyContext(options), false);
  assert.equal(closes, 0);
  blocked = false;
  assert.equal(await startDailyContext({ ...options, close: async () => { blocked = true; } }), false);
  blocked = false;
  assert.equal(await startDailyContext({ ...options, close: async () => { boundary = { clientId: 'other', createdAt: 2 }; } }), false);
  await assert.rejects(startDailyContext({ ...options, commit: async () => { throw new Error('write failed'); } }), /write failed/);
  assert.equal(commits, 0);
  const controller = new AbortController();
  await assert.rejects(startDailyContext({ ...options, signal: controller.signal, close: async () => controller.abort() }), { name: 'AbortError' });
  assert.equal(commits, 0);
  assert.equal(await startDailyContext({ ...options, commit: async () => {
    commits++;
    boundary = { clientId: 'marker', createdAt: Date.now() };
  } }), true);
  assert.equal(await startDailyContext(options), false);
  assert.equal(commits, 1);
});
