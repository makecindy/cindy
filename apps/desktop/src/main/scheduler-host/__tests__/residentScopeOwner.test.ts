import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it } from 'vitest';
import * as schema from '../../localDb/schema';
import { DrizzleResidentLeaseStore } from '../resident-lease-store';
import { prepareResidentScopeOwner, reserveResidentScope } from '../resident-scope-owner';

const bootIdentity = `${'a'.repeat(64)}:win32:22222222-2222-2222-2222-222222222222`;
const workerPath = resolve('native/windows-process-job/resident-scope-owner.cjs');
const addonPath = resolve('native/windows-process-job/dist', process.arch, 'cindy-windows-process-job.node');

describe.skipIf(process.platform !== 'win32')('resident scope owner', () => {
  it('binds before CAS and releases the losing owner', async () => {
    const sqlite = new Database(':memory:');
    sqlite.exec("CREATE TABLE schedules (id TEXT PRIMARY KEY, resident_lease TEXT); INSERT INTO schedules VALUES ('schedule', NULL)");
    const db = drizzle(sqlite, { schema });
    const store = new DrizzleResidentLeaseStore(() => db, async () => bootIdentity);
    const identities = [randomUUID(), randomUUID()].map(scopeNonce => ({ scheduleId: 'schedule', generation: 1, bootIdentity, scopeNonce }));
    const owners = await Promise.all(identities.map(identity => prepareResidentScopeOwner({ identity, workerPath, addonPath, execPath: process.execPath })));
    try {
      const claims = await Promise.all(identities.map(identity => store.takeover('schedule', 0, identity)));
      expect(claims.filter(Boolean)).toHaveLength(1);
      const loser = claims.findIndex(claim => !claim);
      await owners[loser].release();
      expect((await store.read('schedule'))?.scopeNonce).toBe(identities[1 - loser].scopeNonce);
      await owners[1 - loser].release();
    } finally {
      for (const owner of owners) if (owner.child.exitCode === null && owner.child.signalCode === null) owner.child.kill();
      sqlite.close();
    }
  }, 30_000);

  it('returns one reservation when prepared owners race for a lease', async () => {
    const sqlite = new Database(':memory:');
    sqlite.exec("CREATE TABLE schedules (id TEXT PRIMARY KEY, resident_lease TEXT); INSERT INTO schedules VALUES ('schedule', NULL)");
    const store = new DrizzleResidentLeaseStore(() => drizzle(sqlite, { schema }), async () => bootIdentity);
    const identities = [randomUUID(), randomUUID()].map(scopeNonce => ({ scheduleId: 'schedule', generation: 1, bootIdentity, scopeNonce }));
    let winner: Awaited<ReturnType<typeof reserveResidentScope>> = null;
    try {
      const claims = await Promise.all(identities.map(identity => reserveResidentScope({ identity, workerPath, addonPath, leaseStore: store, now: 0 })));
      expect(claims.filter(Boolean)).toHaveLength(1);
      winner = claims.find(Boolean) ?? null;
      expect((await store.read('schedule'))?.scopeNonce).toBe(winner?.lease.scopeNonce);
      await winner?.owner.release();
    } finally {
      if (winner && winner.owner.child.exitCode === null && winner.owner.child.signalCode === null) winner.owner.child.kill();
      sqlite.close();
    }
  }, 30_000);

  it('terminates and releases a committed Job before acknowledging release', async () => {
    const identity = { scheduleId: 'schedule', generation: 1, bootIdentity, scopeNonce: randomUUID() };
    const directory = await mkdtemp(join(tmpdir(), 'cindy-resident-receipt-'));
    const receiptPath = join(directory, 'released.json');
    const owner = await prepareResidentScopeOwner({ identity, workerPath, addonPath, receiptPath });
    try {
      await owner.commit();
      const started = once(owner.child, 'message');
      owner.child.send({ type: 'start', options: {
        application: process.execPath,
        commandLine: `"${process.execPath}" -e "setTimeout(()=>{},30000)"`,
      } });
      expect((await started)[0]).toMatchObject({ type: 'started', pid: expect.any(Number) });
      await expect(access(receiptPath)).rejects.toMatchObject({ code: 'ENOENT' });
      await owner.release();
      expect(JSON.parse(await readFile(receiptPath, 'utf8'))).toEqual({ version: 1, identity });
    } finally {
      if (owner.child.exitCode === null && owner.child.signalCode === null) owner.child.kill();
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 15_000);

  it('publishes a release receipt after a real host crash with a running process tree', async () => {
    const identity = { scheduleId: 'schedule', generation: 1, bootIdentity, scopeNonce: randomUUID() };
    const directory = await mkdtemp(join(tmpdir(), 'cindy-resident-crash-'));
    const receiptPath = join(directory, `${identity.scopeNonce}.json`);
    const marker = join(directory, 'running');
    const databasePath = join(directory, 'leases.db');
    const sqlite = new Database(databasePath);
    sqlite.exec("CREATE TABLE schedules (id TEXT PRIMARY KEY, resident_lease TEXT); INSERT INTO schedules VALUES ('schedule', NULL)");
    const store = new DrizzleResidentLeaseStore(() => drizzle(sqlite, { schema }), async () => bootIdentity);
    const workerUrl = pathToFileURL(resolve('src/main/scheduler-host/resident-scope-owner.ts')).href;
    const storeUrl = pathToFileURL(resolve('src/main/scheduler-host/resident-lease-store.ts')).href;
    const schemaUrl = pathToFileURL(resolve('src/main/localDb/schema.ts')).href;
    const rootCode = `const c=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{detached:true,stdio:'ignore'});require('node:fs').writeFileSync(${JSON.stringify(marker)},String(c.pid));setTimeout(()=>{},30000)`;
    const commandLine = `"${process.execPath}" -e "eval(Buffer.from('${Buffer.from(rootCode).toString('base64')}','base64').toString())"`;
    const source = `
      import Database from 'better-sqlite3';
      import { drizzle } from 'drizzle-orm/better-sqlite3';
      import * as schema from ${JSON.stringify(schemaUrl)};
      import { DrizzleResidentLeaseStore } from ${JSON.stringify(storeUrl)};
      import { reserveResidentScope } from ${JSON.stringify(workerUrl)};
      const db = new Database(${JSON.stringify(databasePath)});
      const leaseStore = new DrizzleResidentLeaseStore(() => drizzle(db, { schema }), async () => ${JSON.stringify(bootIdentity)});
      const { owner } = await reserveResidentScope({ ...${JSON.stringify({ identity, workerPath, addonPath, receiptPath })}, leaseStore, now: 0 });
      owner.child.on('message', message => { if (message.type === 'started') process.send('started'); });
      owner.child.send({ type: 'start', options: ${JSON.stringify({ application: process.execPath, commandLine })} });
    `;
    const host = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source],
      { cwd: process.cwd(), stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    let stderr = '';
    host.stderr?.on('data', chunk => { stderr += String(chunk); });
    const exited = once(host, 'exit');
    const waitFile = async (path: string) => {
      const deadline = Date.now() + 10_000;
      for (;;) {
        try { await access(path); return; } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || Date.now() >= deadline) throw error;
          // real-wait: Poll for a marker written by the separate owner process.
          await delay(20);
        }
      }
    };
    try {
      const started = await Promise.race([once(host, 'message'), exited.then(() => { throw new Error(`Host exited before start: ${stderr}`); })]);
      expect(started[0]).toBe('started');
      await waitFile(marker);
      await expect(access(receiptPath)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await store.takeover('schedule', 0)).toBeNull();
      host.kill('SIGKILL');
      await exited;
      await waitFile(receiptPath);
      expect(JSON.parse(await readFile(receiptPath, 'utf8'))).toEqual({ version: 1, identity });
      const contenderSource = `
        import Database from 'better-sqlite3';
        import { drizzle } from 'drizzle-orm/better-sqlite3';
        import * as schema from ${JSON.stringify(schemaUrl)};
        import { DrizzleResidentLeaseStore } from ${JSON.stringify(storeUrl)};
        const db = new Database(${JSON.stringify(databasePath)});
        const store = new DrizzleResidentLeaseStore(() => drizzle(db, { schema }), async () => ${JSON.stringify(bootIdentity)});
        process.on('message', async () => {
          const lease = await store.takeover('schedule', 0);
          process.send(lease, () => { db.close(); process.disconnect(); });
        });
        process.send('ready');
      `;
      const contenders = [0, 1].map(() => spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', contenderSource],
        { cwd: process.cwd(), stdio: ['ignore', 'ignore', 'pipe', 'ipc'] }));
      const contenderExits = contenders.map(contender => once(contender, 'exit'));
      try {
        await Promise.all(contenders.map(contender => once(contender, 'message')));
        const responses = contenders.map(contender => once(contender, 'message'));
        contenders.forEach(contender => contender.send('takeover'));
        const claims = (await Promise.all(responses)).map(([claim]) => claim);
        expect(claims).toEqual([null, null]);
      } finally {
        for (const contender of contenders) if (contender.exitCode === null && contender.signalCode === null) contender.kill();
        await Promise.all(contenderExits);
      }
    } finally {
      if (host.exitCode === null && host.signalCode === null) host.kill('SIGKILL');
      await exited;
      sqlite.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 30_000);

  it('does not overwrite an existing release receipt', async () => {
    const identity = { scheduleId: 'schedule', generation: 1, bootIdentity, scopeNonce: randomUUID() };
    const directory = await mkdtemp(join(tmpdir(), 'cindy-resident-receipt-'));
    const receiptPath = join(directory, 'released.json');
    await writeFile(receiptPath, 'existing');
    const owner = await prepareResidentScopeOwner({ identity, workerPath, addonPath, receiptPath });
    try {
      await expect(owner.release()).rejects.toThrow();
      expect(await readFile(receiptPath, 'utf8')).toBe('existing');
    } finally {
      if (owner.child.exitCode === null && owner.child.signalCode === null) owner.child.kill();
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 15_000);

  it('rejects a start before commit', async () => {
    const identity = { scheduleId: 'schedule', generation: 1, bootIdentity, scopeNonce: randomUUID() };
    const owner = await prepareResidentScopeOwner({ identity, workerPath, addonPath });
    const exited = once(owner.child, 'exit');
    owner.child.send({ type: 'start', options: {} });
    expect((await exited)[0]).toBe(1);
  }, 15_000);

  it('rejects an invalid identity before readiness', async () => {
    await expect(prepareResidentScopeOwner({
      identity: { scheduleId: 'schedule', generation: 1, bootIdentity, scopeNonce: 'invalid' },
      workerPath,
      addonPath,
    })).rejects.toThrow();
  }, 15_000);
});
