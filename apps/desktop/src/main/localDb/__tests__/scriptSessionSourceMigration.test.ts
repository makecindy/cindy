import Database from 'better-sqlite3';
import { expect, it } from 'vitest';

it('repairs only independent script creations, including archived tasks, without reclassifying manual history', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, status TEXT, cleared_at INTEGER,
        parent_session_id TEXT, forked_at_message_id TEXT);
      CREATE TABLE messages (session_id TEXT, client_id TEXT, role TEXT, created_at INTEGER,
        agent_meta TEXT, rewind_at INTEGER);
    `);
    const session = db.prepare('INSERT INTO sessions VALUES (?,?,?,NULL,NULL,NULL)');
    const message = db.prepare("INSERT INTO messages VALUES (?,?,'user',1,?,?)");
    const script = { kind: 'scheduler', scheduleId: 'weekly' };
    for (const id of ['new', 'archived', 'manual', 'rewound', 'broken', 'fork', 'cleared', 'hook', 'run', 'blank', 'target', 'delegated', 'bot']) {
      session.run(id, id === 'bot' ? 'bot' : 'desktop', id === 'archived' ? 'archived' : 'active');
      if (id === 'manual' || id === 'rewound' || id === 'broken') {
        message.run(id, 'manual', id === 'broken' ? '{' : null, id === 'rewound' ? 2 : null);
      }
      const origin = id === 'hook' ? { ...script, scheduleId: 'hook:one' }
        : id === 'run' ? { ...script, runId: 'run' }
        : id === 'blank' ? { ...script, scheduleId: ' ' } : script;
      const autoReviewUserText = id === 'delegated' ? { kind: 'delegated-continuation' }
        : id === 'new' ? { kind: 'agent-request' } : undefined;
      message.run(id, id === 'target' ? 'schedule-delivery:key' : 'first', JSON.stringify({ origin, autoReviewUserText }), null);
      message.run(id, 'later', JSON.stringify({ origin: script }), null);
    }
    db.exec("UPDATE sessions SET cleared_at=1 WHERE id='cleared'; UPDATE sessions SET forked_at_message_id='m' WHERE id='fork'");
    const migration = require('../../../../drizzle/scripts/0179_script_session_source.ts') as {
      run(db: Database.Database): void;
    };
    migration.run(db);
    expect(db.prepare("SELECT id,status FROM sessions WHERE source='scheduler' ORDER BY id").all()).toEqual([
      { id: 'archived', status: 'archived' }, { id: 'new', status: 'active' },
    ]);
    migration.run(db);
    expect(db.prepare('SELECT changes()').pluck().get()).toBe(0);
  } finally {
    db.close();
  }
});
