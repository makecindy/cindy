import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { getTableColumns } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { expect, it, vi } from 'vitest';
import { Scheduler } from '@cindy/maker-scheduler';
import * as schema from '../../localDb/schema';
import { DrizzleScheduleStorage } from '../storage';
import { ProjectAutomationLoader } from '../project-automation-loader';

it.each([false, true])('rechecks project authorization after reply origin preparation (revoked=%s)', async revoked => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-owner-'));
  const file = path.join(dir, 'schedules.db');
  const writer = new Database(file);
  const reader = new Database(file, { readonly: true });
  try {
    const cols = Object.values(getTableColumns(schema.schedules));
    writer.exec('CREATE TABLE schedules (' + cols.map(c => '"' + c.name + '" ' + c.getSQLType()).join(',') + ')');
    writer.exec('CREATE TABLE sessions (id TEXT, agent_kind TEXT, source TEXT, status TEXT)');
    const db = drizzle(writer, { schema });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let current = true;
    const operation = new AsyncLocalStorage<() => void>();
    const assertWrite = () => operation.getStore()?.();
    const storage = new DrizzleScheduleStorage(() => db, () => {}, undefined, assertWrite, {
      async prepare() {
        entered.resolve();
        await release.promise;
        return async () => {};
      },
    });
    const scheduler = new Scheduler({ storage, runner: { fire: vi.fn() } });
    const deps = {
      scheduler, storage, getDb: () => db, logger: {},
      runProjectMutation: <T>(_dir: string, work: () => Promise<T>) => operation.run(() => {
        if (!current) throw Error('withdrawn');
      }, work),
    };
    const loader = new ProjectAutomationLoader(deps);
    const work = loader.upsertSchedule(dir, { id: 'first', prompt: 'test', name: 'first', cronExpr: '0 1 * * *', manual: true });
    await Promise.race([entered.promise, work.then(() => { throw Error('storage not reached'); })]);
    current = !revoked;
    release.resolve();
    if (revoked) await expect(work).rejects.toThrow('withdrawn');
    else expect((await work).inserted).toBe(1);
    expect(reader.prepare('SELECT id FROM schedules').all()).toHaveLength(revoked ? 0 : 1);
  } finally {
    reader.close();
    writer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
