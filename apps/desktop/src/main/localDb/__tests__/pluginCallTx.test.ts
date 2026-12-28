import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { it, expect } from 'vitest';
import { runPluginCallTransaction } from '../worker/opHandlers/pluginCallTx.js';

it('serializes competing decisions and never replays on recovery', () => {
  const db = new Database(':memory:');
  try {
    db.exec(
      "CREATE TABLE sessions(id TEXT PRIMARY KEY,status TEXT DEFAULT 'active',remote_host_id TEXT); INSERT INTO sessions(id) VALUES ('task')",
    );
    db.exec(readFileSync('drizzle/0184_plugin_call_records.sql', 'utf8'));
    const run = (callId: string, action: string, extra = {}) =>
      runPluginCallTransaction(db, {
        sessionId: 'task',
        boot: 'first',
        ghostId: 'instance',
        logicalGhostId: 'plugin',
        pluginName: 'Test',
        toolName: 'run',
        callId,
        action,
        ...extra,
      });
    for (const id of ['a', 'b', 'c', 'd']) run(id, 'register');
    expect(run('a', 'stop', { sessionId: 'wrong' }).changed).toBe(false);
    expect(run('a', 'stop').changed).toBe(true);
    expect(run('a', 'dispatch').changed).toBe(false);
    expect(run('b', 'dispatch').changed).toBe(true);
    expect(run('b', 'stop').changed).toBe(false);
    run('c', 'dispatch');
    run('c', 'accepted', { executionId: 'job-1' });
    run('c', 'sent');
    run('c', 'accepted', { executionId: 'job-2' });
    for (const boot of ['second', 'third']) {
      run('', 'recover', { boot });
      expect(
        db.prepare('SELECT status, execution_id FROM plugin_call_records ORDER BY call_id').raw().all(),
      ).toEqual([
        ['delivery_stopped', null],
        ['sent_receipt_unknown', null],
        ['accepted', 'job-1'],
        ['delivery_failed', null],
      ]);
    }
  } finally {
    db.close();
  }
});
