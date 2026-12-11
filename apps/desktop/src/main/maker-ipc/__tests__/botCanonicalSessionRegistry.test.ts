import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  db: null as ReturnType<typeof drizzle> | null,
  owner: null as { userId: string; client: { drizzle: ReturnType<typeof drizzle> } } | null,
}));

vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => ({ drizzle: h.db }),
  getCurrentDbClientSnapshot: () => h.owner,
}));
vi.mock('../../ownerContext.js', () => ({
  activeDataOwnerId: () => 'owner',
  isOwnerBoundaryPending: () => false,
  ownerGeneration: () => 1,
}));

import { captureLocalCompanionConversation, captureLocalCompanionDelegation, resolveBotCanonicalSession } from '../botCanonicalSessionRegistry.js';

describe('Bot canonical Session registry', () => {
  let sqlite: Database.Database;

  beforeEach(() => {
    sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE bot_session_links (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        archived_at INTEGER
      );
    `);
    h.db = drizzle(sqlite);
    h.owner = { userId: 'owner', client: { drizzle: h.db } };
  });

  afterEach(() => {
    sqlite.close();
    h.owner = null;
    h.db = null;
  });

  it('only proves an active local canonical link in the captured account', async () => {
    sqlite.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, remote_host_id TEXT, orca_role TEXT);
      CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, status TEXT);
      INSERT INTO bot_profiles VALUES ('bot', 'active');
      INSERT INTO sessions VALUES ('main', 'active', NULL, NULL), ('other', 'active', NULL, NULL);
      INSERT INTO bot_session_links VALUES
        ('main-link', 'bot', 'main', 'canonical', NULL), ('other-link', 'bot', 'other', 'delegation', NULL);
    `);
    const read = captureLocalCompanionConversation('main');
    await expect(read()).resolves.toEqual({ botId: 'bot', linkId: 'main-link' });
    await expect(captureLocalCompanionConversation('other')()).resolves.toBeUndefined();
    sqlite.exec("UPDATE bot_session_links SET archived_at = 1 WHERE session_id = 'main'");
    await expect(read()).resolves.toBeUndefined();
    sqlite.exec("UPDATE bot_session_links SET archived_at = NULL WHERE session_id = 'main'");
    h.owner = { ...h.owner!, userId: 'other-owner' };
    await expect(read()).resolves.toBeUndefined();
  });

  it('resolves the canonical link and never consults a profile mirror', async () => {
    sqlite.prepare(
      "INSERT INTO bot_session_links VALUES ('canonical', 'bot-1', 'session-from-link', 'canonical', NULL)",
    ).run();

    await expect(resolveBotCanonicalSession('bot-1')).resolves.toEqual({
      status: 'resolved',
      sessionId: 'session-from-link',
    });
  });

  it('proves a delegated task from its requesting companion and rechecks its ownership', async () => {
    sqlite.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, remote_host_id TEXT, orca_role TEXT);
      CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, status TEXT);
      CREATE TABLE bot_delegations (id TEXT PRIMARY KEY, requesting_bot_id TEXT, target_bot_id TEXT,
        child_session_id TEXT, status TEXT NOT NULL DEFAULT 'running');
      INSERT INTO bot_profiles VALUES ('requester', 'active'), ('target', 'active');
      INSERT INTO sessions VALUES
        ('child', 'active', NULL, NULL), ('ordinary', 'active', NULL, NULL),
        ('remote', 'active', 'ssh-host', NULL), ('worker', 'active', NULL, 'worker');
      INSERT INTO bot_delegations (id, requesting_bot_id, target_bot_id, child_session_id) VALUES
        ('delegation', 'requester', 'target', 'child'),
        ('remote-delegation', 'requester', 'target', 'remote'),
        ('worker-delegation', 'requester', 'target', 'worker');
    `);
    const read = captureLocalCompanionDelegation('child');
    await expect(read()).resolves.toEqual({ botId: 'requester', linkId: 'delegation' });
    for (const id of ['ordinary', 'remote', 'worker']) {
      await expect(captureLocalCompanionDelegation(id)()).resolves.toBeUndefined();
    }
    sqlite.exec("UPDATE bot_profiles SET status = 'archived' WHERE id = 'requester'");
    await expect(read()).resolves.toBeUndefined();
    sqlite.exec("UPDATE bot_profiles SET status = 'active' WHERE id = 'requester'");
    h.owner = { ...h.owner!, userId: 'other-owner' };
    await expect(read()).resolves.toBeUndefined();
  });

  it('recognizes local companion-created tasks before the first send records responsibility', async () => {
    sqlite.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, remote_host_id TEXT, orca_role TEXT,
        source TEXT, created_by_session TEXT);
      CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, status TEXT);
      CREATE TABLE bot_delegations (id TEXT PRIMARY KEY, requesting_bot_id TEXT, target_bot_id TEXT,
        child_session_id TEXT, status TEXT NOT NULL DEFAULT 'running');
      INSERT INTO bot_profiles VALUES ('creator', 'active'), ('other-bot', 'active');
      INSERT INTO sessions VALUES
        ('main', 'active', NULL, NULL, 'bot', NULL),
        ('child', 'active', NULL, NULL, NULL, '{"kind":"session","sessionId":"main","botId":"creator"}'),
        ('ordinary', 'active', NULL, NULL, NULL, NULL),
        ('spoofed', 'active', NULL, NULL, NULL, '{"kind":"session","sessionId":"main","botId":"other-bot"}'),
        ('remote-creator', 'active', NULL, NULL, NULL, '{"kind":"session","sessionId":"main","botId":"creator","deviceId":"remote"}');
      INSERT INTO bot_session_links VALUES ('main-link', 'creator', 'main', 'canonical', NULL);
    `);
    const read = captureLocalCompanionDelegation('child');
    await expect(read()).resolves.toEqual({ botId: 'creator', linkId: 'main-link' });
    for (const id of ['ordinary', 'spoofed', 'remote-creator']) {
      await expect(captureLocalCompanionDelegation(id)()).resolves.toBeUndefined();
    }
    for (const role of ['thread', 'channel', 'group', 'routine']) {
      sqlite.prepare("UPDATE bot_session_links SET role = ? WHERE id = 'main-link'").run(role);
      await expect(read()).resolves.toBeUndefined();
    }

    sqlite.exec(`
      INSERT INTO bot_delegations (id, requesting_bot_id, child_session_id)
        VALUES ('delegation', 'creator', 'child');
    `);
    await expect(read()).resolves.toEqual({ botId: 'creator', linkId: 'delegation' });

    sqlite.exec("UPDATE bot_session_links SET role = 'canonical' WHERE id = 'main-link'");
    for (const status of ['queued', 'running', 'waiting']) {
      sqlite.prepare("UPDATE bot_delegations SET status = ? WHERE id = 'delegation'").run(status);
      await expect(read()).resolves.toEqual({ botId: 'creator', linkId: 'delegation' });
    }
    for (const status of ['completed', 'cancelled', 'failed', 'timed-out']) {
      sqlite.prepare("UPDATE bot_delegations SET status = ? WHERE id = 'delegation'").run(status);
      await expect(read()).resolves.toBeUndefined();
    }
    sqlite.exec("DELETE FROM bot_delegations WHERE id = 'delegation'");
    sqlite.exec("UPDATE bot_session_links SET archived_at = 1 WHERE id = 'main-link'");
    await expect(read()).resolves.toBeUndefined();
  });

  it('fails closed when the registry has no canonical link', async () => {
    await expect(resolveBotCanonicalSession('bot-1')).resolves.toEqual({
      status: 'missing',
      sessionId: null,
    });
  });

  it('fails closed when the only canonical link is archived', async () => {
    sqlite.prepare(
      "INSERT INTO bot_session_links VALUES ('canonical', 'bot-1', 'session-archived', 'canonical', 100)",
    ).run();

    await expect(resolveBotCanonicalSession('bot-1')).resolves.toEqual({
      status: 'missing',
      sessionId: null,
    });
  });

  it('fails closed instead of choosing when corrupt data has multiple canonical links', async () => {
    sqlite.exec(`
      INSERT INTO bot_session_links VALUES
        ('canonical-a', 'bot-1', 'session-a', 'canonical', NULL),
        ('canonical-b', 'bot-1', 'session-b', 'canonical', NULL);
    `);

    await expect(resolveBotCanonicalSession('bot-1')).resolves.toEqual({
      status: 'conflict',
      sessionId: null,
    });
  });
});
