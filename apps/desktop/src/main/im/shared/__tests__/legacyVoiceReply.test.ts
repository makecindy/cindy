import Database from 'better-sqlite3';
import { getTableColumns } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { Session } from '@cindy/maker-core';
import type { ImMessageSource } from '../../../../shared/imMessageSource';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../localDb/client/current';
import type { DbClient } from '../../../localDb/client/DbClient';
import { botProfiles, botSessionLinks, sessions } from '../../../localDb/schema';
import { resolveBotAuthorizationDelivery } from '../../../maker-ipc/botAuthorizationService';
import { publishChannelTurn } from '../../../maker-ipc/channelTurnSignal';
import { bindImRuntimeFixture } from '../../__tests__/bindImRuntimeFixture';
import { createImOrchestrator } from '../orchestrator';
import type { ImChannelAdapter } from '../types';

const warn = vi.hoisted(() => vi.fn());
vi.mock('../../../logger', async importOriginal => {
  const original = await importOriginal<typeof import('../../../logger')>();
  return { ...original, createLogger: (scope: string) => scope === 'im-reply-input'
    ? { warn } : original.createLogger(scope) };
});

const session = { id: 'voice-owner' } as Session;
const request = { sessionId: session.id, clientId: 'asr:1' };
const handoffId = `voice-task:call-a:${request.clientId}`;
const meta = (imSource: ImMessageSource) => JSON.stringify({
  autoReviewUserText: { kind: 'agent-request', request: { ...request, plainBody: true } }, imSource,
});

function fixture(channel: 'feishu' | 'wecom', replyRequest = request) {
  const sqlite = new Database(':memory:');
  const columns = (table: typeof sessions | typeof botProfiles | typeof botSessionLinks) =>
    Object.values(getTableColumns(table)).map(column => `"${column.name}"`).join(', ');
  sqlite.exec(`
    CREATE TABLE sessions (${columns(sessions)});
    CREATE TABLE bot_profiles (${columns(botProfiles)});
    CREATE TABLE bot_session_links (${columns(botSessionLinks)});
    CREATE TABLE messages (
      id TEXT, session_id TEXT, client_id TEXT, role TEXT, agent_meta TEXT, created_at INTEGER, rewind_at INTEGER,
      UNIQUE(session_id, client_id)
    );
    INSERT INTO bot_profiles (id, status) VALUES ('buddy', 'active');
    INSERT INTO bot_session_links (bot_id, session_id, role) VALUES ('buddy', 'voice-owner', 'canonical');
  `);
  sqlite.prepare("INSERT INTO sessions (id, status, source) VALUES (?, 'active', ?)").run(
    session.id, channel === 'wecom' ? 'bot' : 'desktop',
  );
  const db = { drizzle: drizzle(sqlite) } as unknown as DbClient;
  setCurrentDbClient(db, session.id);
  const unbind = bindImRuntimeFixture({
    sessionControl: { registerSwitchedSessionVendorOptionsResolver: () => () => {} },
  });
  const resolveReplyInput = vi.fn(() => ({ userId: 'feishu-owner', scopeKey: 'owner-topic' }));
  const orchestrator = createImOrchestrator({
    channel,
    im: { getStatus: () => ({ kind: 'connected', appId: 'im-bot' }), onMessage: () => () => {} },
    config: { agentKind: 'claude-code' },
    sessions: { source: channel },
    output: { kind: 'chunked-text' },
    ui: {},
    resolveReplyInput: channel === 'feishu' ? resolveReplyInput : undefined,
    connectedOwnerChatForInput: channel === 'wecom' ? () => 'wecom-owner' : undefined,
  } as unknown as ImChannelAdapter);
  const attach = vi.spyOn(orchestrator.turnRunner, 'attachSessionOutput').mockImplementation(() => {});
  onTestFinished(() => {
    orchestrator.unregister();
    unbind();
    clearCurrentDbClient(db);
    sqlite.close();
  });
  const addMessage = (id: string, clientId: string, metadata: string, rewindAt: number | null = null) =>
    sqlite.prepare("INSERT INTO messages VALUES (?, ?, ?, 'user', ?, 1, ?)").run(id, session.id, clientId, metadata, rewindAt);
  const publish = (source: 'other-task' | 'scheduled-followup' = 'other-task') =>
    publishChannelTurn(session, 'starting', source, replyRequest);
  return { sqlite, attach, addMessage, publish, resolveReplyInput };
}

it('restores an old reply to a retried handoff and rechecks the source before direct output', async () => {
  const { sqlite, attach, addMessage, publish } = fixture('wecom');
  const original = { im: 'wecom', wecomDirectReply: { botContextId: 'im-bot', companionId: 'buddy', userId: 'wecom-owner' } } as const;
  addMessage('original', handoffId, meta(original), 2);
  const readDelivery = sqlite.prepare<[string], { id: string; createdAt: number; rewindAt: number | null; clearedAt: null }>(
    'SELECT id, created_at AS createdAt, rewind_at AS rewindAt, NULL AS clearedAt FROM messages WHERE client_id = ?',
  );
  const delivery = await resolveBotAuthorizationDelivery(handoffId, async id => readDelivery.get(id) ?? null);
  expect(delivery).toEqual({ clientId: `${handoffId}:retry:original`, delivered: false });
  addMessage('retry', delivery.clientId, meta(original));
  addMessage('empty', `voice-task:call-empty:${request.clientId}`, 'null');
  addMessage('partial', `voice-task:call-partial:${request.clientId}`, '{"autoReviewUserText":{"kind":"agent-request","request":null}}');
  addMessage('nested', `voice-task:call-nested:${request.clientId}:retry:row1:retry:row2`, meta(original));

  await publish();
  expect(attach).toHaveBeenCalledExactlyOnceWith(session, 'wecom-owner',
    expect.objectContaining({ replyInputBound: true, replyRequest: request }), 'other-task');
  const recheck = attach.mock.lastCall?.[2]?.finalRouteCurrent;
  expect(await recheck?.()).toBe(true);
  sqlite.prepare('UPDATE messages SET rewind_at = 3 WHERE id = ?').run('retry');
  expect(await recheck?.()).toBe(false);
});

it.each(['gusr_1', '1'])('accepts reused voice ID %s only while both calls are active and local', async clientId => {
  const reply = { sessionId: session.id, clientId };
  const { sqlite, addMessage, attach, publish, resolveReplyInput } = fixture('feishu', reply);
  const local = JSON.stringify({
    autoReviewUserText: { kind: 'agent-request', request: { ...reply, plainBody: true, delegatedText: 'Check status' } },
  });
  addMessage('first', `voice-task:call-a:${clientId}`, local);
  addMessage('second', `voice-task:call-b:${clientId}`, local);
  await publish();
  sqlite.prepare("UPDATE messages SET rewind_at = 2 WHERE id = 'first'").run();
  await expect(publish()).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
  addMessage('retry', `voice-task:call-a:${clientId}:retry:first`, local);
  await publish();
  expect(resolveReplyInput).not.toHaveBeenCalled();
  expect(attach).not.toHaveBeenCalled();
});

it('rejects two calls sharing a transcript ID in the same task, even when only one call is active', async () => {
  const { sqlite, addMessage, attach, publish, resolveReplyInput } = fixture('feishu');
  const original = { im: 'feishu', feishuReply: { botContextId: 'im-bot', ownerId: 'feishu-owner', scopeKey: 'owner-topic' } } as const;
  addMessage('other-session', `voice-task:call-other-session:${request.clientId}`, meta({ im: 'telegram' }));
  sqlite.prepare("UPDATE messages SET session_id = 'other-session' WHERE id = ?").run('other-session');
  addMessage('original', handoffId, meta(original));
  await publish();
  expect(attach).toHaveBeenCalledOnce();
  attach.mockClear();
  resolveReplyInput.mockClear();
  addMessage('rewound-other-call', `voice-task:call-b:${request.clientId}`, meta({ im: 'wecom' }), 2);
  await expect(publish()).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
  sqlite.prepare("UPDATE messages SET rewind_at = NULL WHERE id = 'rewound-other-call'").run();
  await expect(publish()).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
  expect(resolveReplyInput).not.toHaveBeenCalled();
  expect(attach).not.toHaveBeenCalled();
});

it('keeps scheduled lookups exact and refuses to replace a rewound exact source', async () => {
  const { sqlite, addMessage, attach, publish, resolveReplyInput } = fixture('feishu');
  const original = { im: 'feishu', feishuReply: { botContextId: 'im-bot', ownerId: 'feishu-owner', scopeKey: 'owner-topic' } } as const;
  addMessage('voice', handoffId, meta({ im: 'telegram' }));
  await expect(publish('scheduled-followup')).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
  addMessage('exact', request.clientId, JSON.stringify({ imSource: original }));
  await publish();
  expect(resolveReplyInput).toHaveBeenCalledWith(session.id, original);
  attach.mockClear();
  sqlite.prepare('UPDATE messages SET rewind_at = 2 WHERE id = ?').run('exact');
  await expect(publish()).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
  expect(attach).not.toHaveBeenCalled();
});

it('blocks a deleted handoff when another call reuses its ID and allows its valid retry', async () => {
  const { sqlite, addMessage, publish } = fixture('feishu');
  const local = JSON.stringify({ autoReviewUserText: { kind: 'agent-request', request: { ...request, plainBody: true } } });
  addMessage('first', handoffId, local);
  addMessage('second', `voice-task:call-b:${request.clientId}`, local);
  await publish();
  sqlite.prepare("UPDATE messages SET role = 'message_tombstone', agent_meta = NULL, rewind_at = 2 WHERE id = 'first'").run();
  await expect(publish()).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
  addMessage('retry', `${handoffId}:retry:first`, local);
  await publish();
});

it('accepts a valid handoff regardless of whether its deleted retry appears first', async () => {
  const { sqlite, addMessage, publish } = fixture('feishu');
  const local = JSON.stringify({ autoReviewUserText: { kind: 'agent-request', request: { ...request, plainBody: true } } });
  addMessage('retry', `${handoffId}:retry:first`, local);
  sqlite.prepare("UPDATE messages SET role = 'message_tombstone', agent_meta = NULL, rewind_at = 2 WHERE id = 'retry'").run();
  addMessage('first', handoffId, local);
  await publish();
  sqlite.prepare("UPDATE messages SET role = 'message_tombstone', agent_meta = NULL, rewind_at = 3 WHERE id = 'first'").run();
  await expect(publish()).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
});

it('reports malformed legacy metadata with a throttled controlled diagnostic', async () => {
  const { addMessage, publish } = fixture('feishu');
  warn.mockClear();
  vi.useFakeTimers({ toFake: ['Date'], now: 1000 });
  try {
    addMessage('corrupt', handoffId, '{private text');
    addMessage('other-call', `voice-task:call-b:${request.clientId}`, JSON.stringify({
      autoReviewUserText: { kind: 'agent-request', request: { ...request, plainBody: true } },
    }));
    await expect(publish()).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
    await expect(publish()).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
    expect(warn.mock.calls).toEqual([['legacy voice reply metadata invalid', { stage: 'parse', code: 'INVALID_JSON' }]]);
    vi.setSystemTime(61000);
    await expect(publish()).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
    expect(warn).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
