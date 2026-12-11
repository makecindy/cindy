import Database from 'better-sqlite3';
import { getTableConfig, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { messages, sessions } from '../../localDb/schema.js';
import { tx } from '../../localDb/worker/opHandlers/tx.js';
import { createShareDraftAuthority } from '../shareDraftAuthorityCore.js';

function caller() {
  let admitted = true, valid = true;
  return {
    document: {}, origin: 'document' as const,
    read() { if (!valid) throw new Error('document retired'); },
    write() { if (!valid || !admitted) throw new Error('write refused'); },
    hold() { admitted = false; }, retire() { valid = false; },
  };
}

it('binds unlock and cancel to the inspecting document, including revocation during decryption', async () => {
  const original = caller(), other = caller();
  const parsed = Promise.withResolvers<void>();
  let applied = 0, cancelled = 0;
  const core = createShareDraftAuthority({
    async prepareUnlock() { await parsed.promise; return () => ++applied; },
    cancel() { cancelled++; },
    async commit() { throw new Error('unexpected commit'); },
    async observeCommitted() { return null; },
  });
  core.bindInspected('one', original);
  await expect(core.unlock(other, 'one', 'synthetic')).rejects.toThrow('unavailable');
  expect(() => core.cancel(other, 'one')).toThrow('unavailable');
  await expect(core.commit(other, 'one', {})).rejects.toThrow('unavailable');
  const pending = core.unlock(original, 'one', 'synthetic');
  core.cancel(original, 'one'); core.cancel(original, 'one');
  parsed.resolve();
  await expect(pending).rejects.toThrow('unavailable');
  expect([applied, cancelled]).toEqual([0, 1]);
  core.bindInspected('two', original);
  await expect(core.unlock(original, 'two', 'synthetic')).resolves.toBe(1);
  original.retire();
  await expect(core.unlock(original, 'two', 'synthetic')).rejects.toThrow('retired');
});

it('cancels an expired draft without side effects before and after registry cleanup', () => {
  const doc = caller();
  let time = 0;
  const cancelled: string[] = [];
  const core = createShareDraftAuthority({
    async prepareUnlock() { throw new Error('unexpected unlock'); },
    cancel(id) { cancelled.push(id); },
    async commit() { throw new Error('unexpected commit'); },
    async observeCommitted() { throw new Error('unexpected observation'); },
  }, () => time);
  core.bindInspected('one', doc);
  time += 10 * 60_000;
  expect(core.cancel(doc, 'one')).toEqual({ ok: true });
  core.bindInspected('two', doc);
  expect(core.cancel(doc, 'one')).toEqual({ ok: true });
  expect(cancelled).toEqual([]);
});

it('allows a new intent after the writer confirms no effects remain', async () => {
  const doc = caller();
  const attempts: boolean[] = [];
  const failure = new Error('media write rolled back');
  const core = createShareDraftAuthority({
    async prepareUnlock() { throw new Error('not encrypted'); }, cancel() {},
    async commit(_id, intent: { overwrite: boolean }, beforeEffect) {
      beforeEffect();
      attempts.push(intent.overwrite);
      return intent.overwrite
        ? { outcome: 'committed', receipt: 'imported' }
        : { outcome: 'not-applied', error: failure };
    },
    async observeCommitted() { throw new Error('nothing to observe'); },
  });
  core.bindInspected('one', doc);
  await expect(core.commit(doc, 'one', { overwrite: false })).rejects.toBe(failure);
  await expect(core.commit(doc, 'one', { overwrite: true })).resolves.toBe('imported');
  expect(attempts).toEqual([false, true]);
});

it('delivers a successful import after the draft expires and retains its receipt for a bounded window', async () => {
  const doc = caller();
  const ttl = 10 * 60_000;
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  let time = 0, writes = 0;
  const core = createShareDraftAuthority({
    async prepareUnlock() { throw new Error('not encrypted'); }, cancel() {},
    async commit(_id, _intent: object, beforeEffect) {
      entered.resolve();
      await finish.promise;
      beforeEffect();
      writes++;
      doc.hold();
      return { outcome: 'committed', receipt: 'imported' };
    },
    async observeCommitted() { throw new Error('unexpected observation'); },
  }, () => time);
  core.bindInspected('one', doc);
  core.bindInspected('unused', doc);
  time = ttl - 1;
  const pending = core.commit(doc, 'one', {});
  await Promise.race([entered.promise, pending]);
  time = 2 * ttl;
  core.bindInspected('other', doc);
  await expect(core.commit(doc, 'unused', {})).rejects.toThrow('unavailable');
  await expect(core.commit(doc, 'one', {})).rejects.toThrow('progress');
  finish.resolve();
  await expect(pending).resolves.toBe('imported');
  time = 3 * ttl - 1;
  core.bindInspected('another', doc);
  await expect(core.commit(doc, 'one', {})).resolves.toBe('imported');
  time++;
  await expect(core.commit(doc, 'one', {})).rejects.toThrow('unavailable');
  expect(writes).toBe(1);
});

it('observes the original SQLite import after draft expiry and reply loss without repeating writes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'account-share-import-'));
  const file = path.join(root, 'A.sqlite'), transcript = path.join(root, 'original.jsonl');
  const attachment = path.join(root, 'attachment.bin');
  const db = new Database(file);
  try {
    for (const table of [sessions, messages] as SQLiteTable[]) {
      const { name, columns } = getTableConfig(table);
      db.exec('CREATE TABLE "' + name + '" (' + columns.map(c => '"' + c.name + '" ' + c.getSQLType() +
        (c.primary ? ' PRIMARY KEY' : '')).join(',') + ')');
    }
    const doc = caller(), other = caller(), entered = Promise.withResolvers<void>(), reply = Promise.withResolvers<void>();
    const session = { id: 'imported', title: 'synthetic', workspaceKind: 'dialogue', model: 'model', effort: 'high',
      permissionMode: 'ask', status: 'active', totalTokenUsage: 0, totalCostUsd: 0, contextTokens: 0,
      contextWindow: 0, agentKind: 'cc', source: 'shared', extraDirs: '[]', createdAt: 1, updatedAt: 1 };
    const ttl = 10 * 60_000;
    let time = 0, transactions = 0, observed = 0, readable = false;
    const core = createShareDraftAuthority({
      async prepareUnlock() { throw new Error('not encrypted'); }, cancel() { throw new Error('unexpected cancel'); },
      async commit(_id, _intent: { overwrite: boolean }, beforeEffect) {
        beforeEffect(); await writeFile(attachment, 'media fixture', { flag: 'wx' });
        beforeEffect(); await writeFile(transcript, 'original', { flag: 'wx' });
        beforeEffect();
        tx(db, { name: 'session.importShare', args: { session, messages: [
          { id: 'message', clientId: 'intent-one', role: 'user', content: '"hello"', createdAt: 1 },
        ] } });
        transactions++;
        entered.resolve(); await reply.promise;
        throw new Error('reply lost');
      },
      async observeCommitted(id, _intent, check) {
        check(); observed++;
        const row = db.prepare('SELECT session_id FROM messages WHERE client_id = ?').get('intent-one');
        return readable && id === 'one' && row ? 'imported' : null;
      },
    }, () => time);
    core.bindInspected('one', doc);
    const opts = { overwrite: false };
    time = ttl - 1;
    const submitting = core.commit(doc, 'one', opts);
    await Promise.race([entered.promise, submitting]);
    time = ttl;
    await expect(core.commit(doc, 'one', opts)).rejects.toThrow('progress');
    reply.resolve();
    await expect(submitting).rejects.toThrow('reply lost');
    time = 2 * ttl - 1;
    core.bindInspected('another', doc);
    await expect(core.commit(doc, 'one', { overwrite: true })).rejects.toThrow('intent changed');
    await expect(core.commit(other, 'one', opts)).rejects.toThrow('unavailable');
    expect(() => core.cancel(doc, 'one')).toThrow('submitted');
    doc.hold();
    await expect(core.commit(doc, 'one', opts)).rejects.toThrow('outcome unknown');
    readable = true;
    await expect(core.commit(doc, 'one', opts)).resolves.toBe('imported');
    time = 2 * ttl;
    await expect(core.commit(doc, 'one', opts)).resolves.toBe('imported');
    expect([transactions, observed]).toEqual([1, 2]);
    const reopened = new Database(file, { readonly: true });
    try {
      expect(reopened.prepare('SELECT session_id,client_id FROM messages').all()).toEqual([{ session_id: 'imported', client_id: 'intent-one' }]);
      expect(await readFile(transcript, 'utf8')).toBe('original');
      expect(await readFile(attachment, 'utf8')).toBe('media fixture');
      expect((await readdir(root)).sort()).toEqual(['A.sqlite', 'attachment.bin', 'original.jsonl']);
    } finally { reopened.close(); }
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});
