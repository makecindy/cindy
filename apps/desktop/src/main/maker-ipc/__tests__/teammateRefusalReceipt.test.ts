import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setTaskResponsibility } from '../botTaskResponsibility.js';
import { beginTeammateTaskCreation, deliverTeammateRefusalReceipt } from '../teammateRefusalReceipt.js';
import { admitTaskAction, assertTaskActionCurrent, TaskActionAuthorizationError } from '../taskActionAuthorization.js';
import { buildSessionDeepLink } from '../../sessionDeepLink.js';

const owner = { sessionId: 'tiles', instanceId: 'fixture', generation: 1 };
let sql: Database.Database;
let root: string;
const send = vi.fn<Parameters<typeof deliverTeammateRefusalReceipt>[1]['send']>();
const assertCurrent = vi.fn();
const deliver = (generation = 1) => deliverTeammateRefusalReceipt({ ...owner, generation }, {
  db: { queryOne: async <T>(query: string, params: unknown[] = []) => sql.prepare(query).get(...params) as T | undefined },
  root, deviceId: 'fixture-device', assertCurrent, send,
});

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'teammate-refusal-'));
  sql = new Database(':memory:');
  sql.exec(`
    CREATE TABLE sessions(id TEXT PRIMARY KEY, source TEXT, status TEXT DEFAULT 'active',
      hidden_at, orca_role, orca_remote_lead, remote_host_id, created_by_session);
    CREATE TABLE bot_profiles(id TEXT, status TEXT, canonical_session_id TEXT);
    CREATE TABLE bot_session_links(session_id TEXT, bot_id TEXT, role TEXT, archived_at);
    INSERT INTO sessions(id,source) VALUES('tiles','desktop'),('opener','bot'),('private','bot');
    INSERT INTO bot_profiles VALUES('teammate','active','private');
    INSERT INTO bot_session_links VALUES('opener','teammate','thread',NULL),('private','teammate','canonical',NULL);
    UPDATE sessions SET created_by_session='{"kind":"session","sessionId":"opener"}' WHERE id='tiles';
  `);
  send.mockReset().mockImplementation(async input => { await input.authorizationGuard.validate(); return { ok: true }; });
  assertCurrent.mockReset();
});
afterEach(async () => { sql.close(); await rm(root, { force: true, recursive: true }); });

it('delivers a minimal task link and reason to the verified creator after a fast refusal', async () => {
  const finish = beginTeammateTaskCreation('tiles');
  const notification = deliver();
  try {
    await setTaskResponsibility(root, 'teammate', 'tiles', true, () => {}, { created: true });
    expect(send).not.toHaveBeenCalled();
  } finally { finish(); }
  await notification;
  const [receipt] = send.mock.calls[0]!;
  expect(receipt.targetSessionId).toBe('private');
  expect(receipt.message).toContain(buildSessionDeepLink('tiles', { deviceId: 'fixture-device' }));
  expect(receipt.message).toContain('安全策略');
  await deliver();
  await deliver(2);
  expect(send.mock.calls[1]![0].clientId).toBe(receipt.clientId);
  expect(send.mock.calls[2]![0].clientId).not.toBe(receipt.clientId);
});

it('queues the receipt for a recorded child while its opener is still creating a sibling', async () => {
  await setTaskResponsibility(root, 'teammate', 'tiles', true, () => {}, { created: true });
  sql.exec(`INSERT INTO sessions(id, source, created_by_session)
    SELECT 'other-task', source, created_by_session FROM sessions WHERE id='tiles'`);
  const finishSibling = beginTeammateTaskCreation('other-task');
  const receipt = deliver();
  try {
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  } finally {
    finishSibling();
    await receipt;
  }
});

it.each([
  ['ordinary task', "UPDATE sessions SET created_by_session=NULL WHERE id='tiles'"],
  ['worker', "UPDATE sessions SET orca_role='worker' WHERE id='tiles'"],
  ['remote Worker', "UPDATE sessions SET orca_remote_lead='link' WHERE id='tiles'"],
  ['wrong bot', `UPDATE sessions SET created_by_session='{"kind":"session","sessionId":"opener","botId":"other"}' WHERE id='tiles'`],
  ['archived target', "UPDATE sessions SET status='archived' WHERE id='private'"],
  ['remote opener', `UPDATE sessions SET created_by_session='{"kind":"session","sessionId":"opener","deviceId":"other"}' WHERE id='tiles'`],
])('sends no creator receipt for %s', async (_case, change) => {
  await setTaskResponsibility(root, 'teammate', 'tiles', true, () => {}, { created: true });
  sql.exec(change);
  await deliver();
  expect(send).not.toHaveBeenCalled();
});

it('requires recorded creation and rechecks identity before queue acceptance', async () => {
  await setTaskResponsibility(root, 'teammate', 'tiles', true, () => {});
  await deliver();
  expect(send).not.toHaveBeenCalled();
  await setTaskResponsibility(root, 'teammate', 'tiles', true, () => {}, { created: true });
  send.mockImplementationOnce(async input => {
    sql.exec("UPDATE bot_profiles SET status='paused'");
    await input.authorizationGuard.validate();
    return { ok: true };
  });
  await expect(deliver()).rejects.toThrow('CREATOR_CHANGED');
});

it('delivers the host receipt after the creator action expires and keeps the creator action expired', async () => {
  await setTaskResponsibility(root, 'teammate', 'tiles', true, () => {}, { created: true });
  let creatorTurnActive = true;
  const action = await admitTaskAction({
    sessionId: 'opener', server: 'cindy_helper', tool: 'send_to_session', args: { message: 'Count two tiles' },
  }, {
    key: 'creator-turn', ownerInput: true, delegated: false,
    assertCurrent: async () => { if (!creatorTurnActive) throw new TaskActionAuthorizationError(); },
  });
  if (!action.ok || !action.run) throw new Error('Expected a scoped creator action');
  const enqueue = vi.fn();
  send.mockImplementation(async input => {
    await assertTaskActionCurrent();
    await input.authorizationGuard.validate();
    enqueue(input.targetSessionId);
    return { ok: true };
  });
  await action.run(async () => {
    creatorTurnActive = false;
    await expect(assertTaskActionCurrent()).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
    await deliver();
    await expect(assertTaskActionCurrent()).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
  });
  expect(enqueue).toHaveBeenCalledExactlyOnceWith('private');
});
