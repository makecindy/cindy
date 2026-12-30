import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as schema from '../../localDb/schema.js';
import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle.js';
import { setCurrentDbClient, clearCurrentDbClient } from '../../localDb/client/current.js';
import { configureUserDataDir } from '../../userDataPath.js';
import { commitVolatileAppSession } from '../../appSessionState.js';
import { relocateImportedSession } from '../executor.js';
import { isCurrentCodexImport } from '../../maker-host/session-storage.js';
import { expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import { writeMigratedTranscript } from '../../session-share/migrationTranscriptWriter.js';
import { createMessageSink } from '../writer.js';
import { importExecution } from '../sessionImportOwnership.js';
import * as runtime from '../sessionImportRuntime.desktop.js';
import { createLegacyMigrationConfirmation } from '../../legacyMigrationConfirmation.js';
import { normalizeWorkingDirForStorage } from '../../../shared/workingDir.js';

it('unregisters a navigated document without losing the prompt and accepts each reply just once', async () => {
  const prompt = createLegacyMigrationConfirmation<object>();
  const first = {}, second = {};
  const current = prompt.begin();
  prompt.present(first);
  prompt.forget(first);
  expect(prompt.confirm(first)).toBeNull();
  prompt.present(second);
  expect(prompt.confirm(first)).toBeNull();
  expect(prompt.confirm(second)).toBe('accepted');
  expect(prompt.confirm(second)).toBeNull();
  await current;
  prompt.terminal();
  prompt.present(second);
  expect(prompt.confirm(first)).toBeNull();
  expect(prompt.confirm(second)).toBe('dismissed');
  expect(prompt.confirm(second)).toBeNull();
  const abandoned = prompt.begin();
  prompt.present(second);
  prompt.retire();
  await expect(abandoned).rejects.toThrow('retired');
  expect(prompt.confirm(second)).toBeNull();
});

it('only admits the private copy of the current local native Codex import on its selected route', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'import-ownership-')));
  const home = path.join(root, 'codex-home');
  const rolloutPath = path.join(home, 'sessions', 'rollout.jsonl');
  const input = { sessionId: 'task', threadId: 'source', providerId: 'xd', rolloutPath };
  const db = new Database(':memory:');
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  try {
    configureUserDataDir(root);
    commitVolatileAppSession('cloud', 'alice');
    setCurrentDbClient(client, 'alice');
    fs.mkdirSync(path.dirname(rolloutPath), { recursive: true });
    fs.writeFileSync(rolloutPath, 'private');
    db.exec(`
      CREATE TABLE sessions(id, agent_kind, sdk_session_id, provider_id, remote_host_id, agent_device_id, status, hidden_at);
      CREATE TABLE session_imports(session_id, source, source_session_id, mode, status);
      INSERT INTO sessions VALUES('task','codex','source','xd',NULL,NULL,'active',NULL);
    `);
    expect(await isCurrentCodexImport(home, input)).toBe(false);
    db.exec("INSERT INTO session_imports VALUES('task','codex','source','native','ready')");
    expect(await isCurrentCodexImport(home, input)).toBe(true);
    expect(await isCurrentCodexImport(home, { ...input, providerId: 'other' })).toBe(false);
    expect(await isCurrentCodexImport(home, { ...input, rolloutPath: path.join(root, 'external.jsonl') })).toBe(false);
    const external = path.join(root, 'external.jsonl');
    fs.linkSync(rolloutPath, external);
    expect(await isCurrentCodexImport(home, input)).toBe(false);
    fs.unlinkSync(external);
    for (const change of [
      "UPDATE sessions SET status = 'deleted'", 'UPDATE sessions SET hidden_at = 1',
      "UPDATE sessions SET remote_host_id = 'ssh'", "UPDATE sessions SET agent_device_id = 'peer'",
      "UPDATE sessions SET sdk_session_id = 'fork'", "UPDATE session_imports SET source_session_id = 'other'",
      "UPDATE session_imports SET mode = 'handoff'", "UPDATE session_imports SET status = 'failed'",
    ]) {
      db.exec('BEGIN');
      db.exec(change);
      expect(await isCurrentCodexImport(home, input), change).toBe(false);
      db.exec('ROLLBACK');
    }
    const pending = isCurrentCodexImport(home, input);
    clearCurrentDbClient(client);
    await expect(pending).resolves.toBe(false);
  } finally {
    clearCurrentDbClient(client);
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('withholds a late directory change from both account databases after a switch', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relocate-owner-')));
  configureUserDataDir(root);
  function account(name: string) {
    const filename = path.join(root, name + '.db');
    const db = new Database(filename);
    for (const table of [schema.sessions, schema.sessionImports, schema.messages]) {
      const { name: tableName, columns } = getTableConfig(table);
      db.exec('CREATE TABLE "' + tableName + '" (' + columns.map(c => '"' + c.name + '" ' + c.getSQLType()).join(',') + ')');
    }
    db.prepare('INSERT INTO sessions(id, working_dir) VALUES(?, ?)').run('same', name);
    db.prepare('INSERT INTO session_imports(session_id,source,source_session_id) VALUES(?,?,?)').run('same', 'gemini', name);
    const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
    const reader = new Database(filename, { readonly: true });
    return { client, read: () => reader.prepare('SELECT working_dir FROM sessions').pluck().get(), close() { reader.close(); db.close(); } };
  }
  const first = account('alice'), second = account('bob');
  const queried = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  try {
    commitVolatileAppSession('cloud', 'alice');
    setCurrentDbClient(first.client, 'alice');
    const select = first.client.queryOne.bind(first.client);
    first.client.queryOne = async <T>(sql: string, params?: unknown[]) => {
      const row = await select<T>(sql, params);
      queried.resolve();
      await resume.promise;
      return row;
    };
    const move = relocateImportedSession('same', root);
    await Promise.race([queried.promise, move.then(() => { throw Error('missed read barrier'); })]);
    commitVolatileAppSession('cloud', 'bob');
    setCurrentDbClient(second.client, 'bob');
    resume.resolve();
    await expect(move).rejects.toThrow('account changed');
    expect([first.read(), second.read()]).toEqual(['alice', 'bob']);
    await relocateImportedSession('same', root);
    expect([first.read(), second.read()]).toEqual(['alice', normalizeWorkingDirForStorage(root)]);
  } finally {
    resume.resolve();
    clearCurrentDbClient();
    first.close();
    second.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it.each(['revoke', 'rename failure', 'backup copy', 'restore retry', 'persistent restore refusal', 'valid'])('preserves the original transcript across a refused replacement (%s)', async mode => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-replace-'));
  const dirStat = fs.lstatSync(dir, { bigint: true });
  const target = path.join(dir, 'session.jsonl');
  const targetsSession = (file: fs.PathLike) => {
    const entry = String(file);
    if (entry === target) return true;
    if (path.basename(entry) !== 'session.jsonl') return false;
    const parent = fs.statSync(path.dirname(entry), { bigint: true, throwIfNoEntry: false });
    return dirStat.ino !== 0n && parent?.dev === dirStat.dev && parent.ino === dirStat.ino;
  };
  const original = Buffer.from([0, 255, 13, 10]);
  fs.writeFileSync(target, original);
  const rename = fs.promises.rename.bind(fs.promises);
  const remove = fs.promises.rm.bind(fs.promises);
  let publishing = 0, restoreFailures = 0, valid = true;
  const link = mode === 'backup copy' ? vi.spyOn(fs.promises, 'link').mockRejectedValue(Object.assign(Error('unsupported'), { code: 'ENOTSUP' })) : undefined;
  const move = vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dest) => {
    if (String(src).endsWith('.previous') && targetsSession(dest) &&
        (mode === 'persistent restore refusal' || (mode === 'restore retry' && fs.existsSync(target)))) {
      restoreFailures++;
      throw Object.assign(Error('replacement refused'), { code: 'EPERM' });
    }
    if (targetsSession(dest) && String(src).endsWith('.tmp')) {
      if (++publishing === 1 || mode === 'rename failure') throw Object.assign(Error('exists'), { code: 'EEXIST' });
      if (mode !== 'valid') valid = false;
    }
    return rename(src, dest);
  });
  const rm = vi.spyOn(fs.promises, 'rm').mockImplementation(async (file, opts) => {
    if (targetsSession(file) && mode === 'revoke') valid = false;
    return remove(file, opts);
  });
  try {
    const write = writeMigratedTranscript(Readable.from(['new']), target, null, () => { if (!valid) throw Error('retired'); });
    if (mode === 'persistent restore refusal') {
      const failure = await write.catch(error => error);
      expect([publishing, restoreFailures]).toEqual([2, 2]);
      expect(fs.readFileSync(target)).toEqual(original);
      expect(failure).toMatchObject({ message: 'retired' });
    } else if (mode === 'valid') await write;
    else await expect(write).rejects.toThrow(mode === 'rename failure' ? 'exists' : 'retired');
    expect(fs.readFileSync(target)).toEqual(mode === 'valid' ? Buffer.from('new') : original);
    expect(fs.readdirSync(dir)).toEqual(['session.jsonl']);
  } finally { link?.mockRestore(); move.mockRestore(); rm.mockRestore(); fs.rmSync(dir, { recursive: true, force: true }); }
});

it.each(['outside', 'withdrawn', 'valid'])('binds the attachment before reading any bytes (%s)', async mode => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'import-attachment-'));
  const file = path.join(dir, 'image.png');
  fs.writeFileSync(file, 'image');
  const raw = new Database(':memory:');
  const client = createDbClientForHandle({ db: raw, drizzle: drizzle(raw, { schema }) });
  const buffers: Buffer[] = [];
  const direct = vi.spyOn(fs.promises, 'readFile');
  const open = fs.promises.open.bind(fs.promises);
  let opened = false;
  const reads: Array<() => number> = [];
  const opening = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (args[0] === file) {
      opened = true;
      const read = vi.spyOn(handle, 'read');
      reads.push(() => read.mock.calls.length);
    }
    return handle;
  });
  try {
    const job = importExecution.run({
      client, runtime: { ...runtime, async media() { return { ...await runtime.media(), async ingest(input) {
        if (!input.buffer) throw Error('expected image bytes');
        buffers.push(Buffer.from(input.buffer));
        return { hash: 'a'.repeat(64), ext: '.png', mimeType: input.mimeType, bytes: input.buffer.length,
          url: 'cindy-media://blobs/fixture.png', deduplicated: false, refIds: [] };
      } }; } },
      preSend() { if (mode === 'withdrawn' && opened) throw Error('retired'); },
      pathFor(logical) { if (mode === 'outside' || logical !== file) throw Error('outside'); return file; },
      track: job => job,
    }, () => createMessageSink({ sessionId: 'session', agentKind: null }).push({
      key: 'image', role: 'user', content: '', createdAt: 1, images: [{ mimeType: 'image/png', filePath: file }],
    }));
    if (mode === 'valid') await job;
    else await expect(job).rejects.toThrow(mode === 'outside' ? 'outside' : 'retired');
    expect(direct.mock.calls.filter(([source]) => source === file)).toHaveLength(0);
    expect(reads.reduce((sum, n) => sum + n(), 0) > 0).toBe(mode === 'valid');
    expect(buffers).toEqual(mode === 'valid' ? [Buffer.from('image')] : []);
  } finally { opening.mockRestore(); direct.mockRestore(); raw.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
