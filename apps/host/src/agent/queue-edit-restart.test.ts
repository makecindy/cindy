import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';

function seed(dir: string) {
  const db = new Database(path.join(dir, 'queue.sqlite'));
  try {
    db.exec(`CREATE TABLE agent_input_queue_snapshots(session_id TEXT PRIMARY KEY, payload TEXT, updated_at INTEGER,
        source TEXT, message_id TEXT, authority TEXT, phase TEXT, target_session_id TEXT, target_client_id TEXT);
      CREATE TABLE sessions(id TEXT PRIMARY KEY, status TEXT, archived_at INTEGER, cleared_at INTEGER,
        active_turn_started_at INTEGER, last_turn_ended_at INTEGER, provider_id TEXT);
      CREATE TABLE messages(client_id TEXT, session_id TEXT, created_at INTEGER, role TEXT, rewind_at INTEGER, content TEXT);`);
    for (const id of ['save', 'cancel', 'plain', 'fault', 'multi-live', 'multi-restart']) {
      db.prepare("INSERT INTO sessions(id, status) VALUES (?, 'active')").run(id);
      const item = { clientId: 'head', text: 'A', persistedContent: '{"text":"A"}', model: 'test', effort: '',
        permissionMode: 'ask', workingDir: dir, hostAcceptedAtMs: Date.now(), createOpts: { id, agentKind: 'codex', workingDir: dir },
        chatMessage: { clientId: 'head', role: 'user', content: 'A' } };
      db.prepare('INSERT INTO agent_input_queue_snapshots(session_id, payload, updated_at) VALUES (?, ?, ?)').run(id, JSON.stringify([item]), Date.now());
    }
    db.exec(readFileSync(new URL('../../../desktop/drizzle/0178_task_inbox_ingress.sql', import.meta.url), 'utf8'));
    db.exec(readFileSync(new URL('../../../desktop/drizzle/0180_task_inbox_wait.sql', import.meta.url), 'utf8'));
  } finally { db.close(); }
}

async function runHost(dir: string, phase: string, request: object) {
  const child = fork(new URL('../test-support/queue-edit-process.ts', import.meta.url), [dir, phase], {
    execArgv: ['--import', 'tsx', '--import', new URL('../loaders/register-raw.mjs', import.meta.url).href],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exit = once(child, 'exit');
  try {
    const reply = once(child, 'message');
    child.send(request);
    const [result] = await Promise.race([reply, exit.then(([code]) => { throw new Error('Host exited: ' + code); })]);
    if (result.error) throw new Error(result.error);
    return result;
  } finally {
    child.kill('SIGKILL');
    await exit;
  }
}

test('startup dispatch preserves a confirmed pending edit across Host process death', { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-queue-edit-restart-'));
  const editor = { holder: { document: 'document', desktopInstance: 'desktop', desktopGeneration: 1, ownerGeneration: 1, pid: process.pid,
    startedAt: Math.round(performance.timeOrigin), acquisition: 'first', revision: 1 }, draft: 'B' };
  try {
    seed(dir);
    const { handles } = await runHost(dir, 'acquire', editor);
    const restarted = await runHost(dir, 'resume', { ...editor, handles });
    assert.deepEqual(restarted.sent, [['B'], ['A'], ['A'], ['B'], ['B']]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
