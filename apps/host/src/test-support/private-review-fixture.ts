import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once, on } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import Database from 'better-sqlite3';

const worker = fileURLToPath(new URL('./private-review-process.ts', import.meta.url));
export function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'private-review-'));
  const stopChildren: Array<() => Promise<void>> = [];
  const databases: Database.Database[] = [];
  const exitedInstances = new Set<string>();
  t.after(async () => {
    for (const stop of stopChildren.reverse()) await stop();
    for (const db of databases.reverse()) {
      if (db.open) db.close();
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function actor(kind: string, run = kind, pause = '') {
    const instanceId = randomUUID();
    const child = fork(worker, [dir, kind, 'source', run, pause, instanceId, ...exitedInstances], { execArgv: process.execArgv.filter(s => !s.startsWith('--test')) });
    const exit = once(child, 'exit').then(() => { exitedInstances.add(instanceId); });
    stopChildren.push(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exit;
    });
    const messages = on(child, 'message', { close: ['disconnect'] });
    return { child, exit, async next() {
      const data = await messages.next();
      assert.ok(!data.done, 'participant exited before the next receipt');
      return data.value[0];
    } };
  }

  function openDb(file: string) {
    const db = new Database(file);
    databases.push(db);
    return db;
  }
  return { dir, actor, openDb };
}

export async function source(t: TestContext) {
  const resources = fixture(t);
  const seed = resources.actor('seed');
  const { file } = await seed.next();
  await seed.exit;
  async function recover(run: string) {
    const participant = resources.actor('recover', run);
    const observed = await participant.next();
    await participant.exit;
    return observed;
  }
  return { dir: resources.dir, actor: resources.actor, openDb: () => resources.openDb(file), file: file as string, recover };
}
export const rows = (db: Database.Database, sql: string) => db.prepare(sql).pluck().all();
export const invocations = (dir: string) => fs.existsSync(path.join(dir, 'received')) ? fs.readFileSync(path.join(dir,'received'),'utf8').trim().split('\n') : [];
