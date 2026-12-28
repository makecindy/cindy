import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { providerShareHostPeer, sharedTaskGuestPeer, sharedTaskHostPeer } from '@cindy/device-link';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import type { DbClient } from '../../localDb/client/DbClient.js';
import {
  clearCurrentDbClient,
  setCurrentDbClient,
} from '../../localDb/client/current.js';
import * as schema from '../../localDb/schema.js';
import { hydrateQueuedAgentReferences } from '../agentInputReferences.js';
import type { AgentInputCoordinator } from '../agent-input-coordinator.js';
import { createInputEnqueueHarness } from './inputEnqueueHarness.js';

describe('hydrateQueuedAgentReferences message visibility', () => {
  let rawDb: Database.Database;
  let client: DbClient;

  beforeEach(() => {
    rawDb = new Database(':memory:');
    rawDb.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        cleared_at INTEGER
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        rewind_at INTEGER
      );
      CREATE TABLE bot_profiles (
        id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        status TEXT NOT NULL,
        attention_reason TEXT
      );
      CREATE TABLE bot_session_links (
        bot_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        archived_at INTEGER
      );
      CREATE TABLE bot_runtime_snapshots (
        bot_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        status TEXT NOT NULL,
        prepared_at INTEGER NOT NULL
      );
      INSERT INTO sessions (id, cleared_at) VALUES ('source-session', NULL);
    `);
    client = {
      query: async <T = unknown>(sql: string, params: unknown[] = []) =>
        rawDb.prepare(sql).all(...params) as T[],
      queryOne: async <T = unknown>(sql: string, params: unknown[] = []) =>
        rawDb.prepare(sql).get(...params) as T | undefined,
      exec: async (sql, params = []) => rawDb.prepare(sql).run(...params),
      tx: async () => {
        throw new Error('tx is not used by this test');
      },
      drizzle: drizzle(rawDb, { schema }),
      vecAvailable: false,
      dispose: async () => {},
    };
    setCurrentDbClient(client, 'test-user');
  });

  afterEach(() => {
    clearCurrentDbClient(client);
    rawDb.close();
  });

  function seedMessage(rewindAt: number | null): void {
    rawDb.prepare(`
      INSERT INTO messages (
        id, client_id, session_id, role, content, created_at, rewind_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      'row-1',
      'target-message',
      'source-session',
      'assistant',
      'Authoritative visible body',
      200,
      rewindAt,
    );
  }

  function queued(capturedText = 'Composer-captured fallback'): AgentInputQueuedMessage {
    const href = 'cindy://session/source-session?message=target-message';
    const text = `inspect ${href}`;
    const reference = {
      kind: 'message' as const,
      start: text.indexOf(href),
      end: text.length,
      href,
      sessionId: 'source-session',
      messageClientId: 'target-message',
      text: capturedText,
    };
    return {
      clientId: 'queued-message',
      text,
      persistedContent: JSON.stringify({ text, agentReferences: [reference] }),
      agentReferences: [reference],
      model: 'claude-opus-4-7',
      effort: 'medium',
      permissionMode: 'default',
      workingDir: '/repo',
      chatMessage: {
        clientId: 'queued-message',
        role: 'user',
        content: text,
        isStreaming: false,
        createdAt: '2026-07-23T00:00:00.000Z',
      },
      createOpts: {
        agentKind: 'claude-code',
        workingDir: '/repo',
        model: 'claude-opus-4-7',
        effort: 'medium',
        permissionMode: 'default',
        userPrompt: '',
        makerMemoryEnabled: true,
        displayReasoning: 'summarized',
      },
    };
  }

  it('hydrates a visible target from the authoritative host DB', async () => {
    seedMessage(null);

    const hydrated = await hydrateQueuedAgentReferences(queued());

    expect(hydrated.agentReferences?.[0]).toMatchObject({
      kind: 'message',
      text: 'Authoritative visible body',
    });
  });

  it('does not re-inject a rewound target through captured fallback text', async () => {
    seedMessage(300);

    const hydrated = await hydrateQueuedAgentReferences(queued());

    expect(hydrated.agentReferences?.[0]).not.toHaveProperty('text');
    expect(JSON.parse(hydrated.persistedContent).agentReferences[0]).not.toHaveProperty('text');
  });

  it('does not re-inject a target hidden by the session clear boundary', async () => {
    seedMessage(null);
    rawDb.prepare('UPDATE sessions SET cleared_at = ? WHERE id = ?')
      .run(250, 'source-session');

    const hydrated = await hydrateQueuedAgentReferences(queued());

    expect(hydrated.agentReferences?.[0]).not.toHaveProperty('text');
    expect(JSON.parse(hydrated.persistedContent).agentReferences[0]).not.toHaveProperty('text');
  });

  function linked(device: string | undefined, capturedText?: string): AgentInputQueuedMessage {
    const input = queued(capturedText);
    const query = device === undefined ? '' : `&device=${encodeURIComponent(device)}`;
    const reference = { ...input.agentReferences![0]!, href: `cindy://session/source-session?message=target-message${query}` };
    const text = `inspect ${reference.href}`;
    reference.end = text.length;
    if (capturedText === undefined) delete (reference as { text?: string }).text;
    return { ...input, text, agentReferences: [reference], persistedContent: JSON.stringify({ text, agentReferences: [reference] }) };
  }

  const messageLinkDevice = () => ({ own: ['this-device', null, 'this-profile'], retired: ['retired-device'] });

  async function bodies(input: AgentInputQueuedMessage, options: Parameters<typeof hydrateQueuedAgentReferences>[1]) {
    const text = input.text;
    const first = await hydrateQueuedAgentReferences(input, options);
    const hydrated = await hydrateQueuedAgentReferences(first, options);
    expect(hydrated.text).toBe(text);
    expect(JSON.parse(hydrated.persistedContent).text).toBe(text);
    expect(JSON.parse(hydrated.persistedContent).agentReferences).toEqual(hydrated.agentReferences);
    return (hydrated.agentReferences![0] as { text?: string }).text;
  }

  it.each([
    ['another device', 'other-device'],
    ['a shared task on another device', sharedTaskHostPeer('task-1', 'other-device')],
  ])('keeps the body captured from %s when this device has the same ids', async (_name, device) => {
    seedMessage(null);

    await expect(bodies(linked(device, 'Other body'), { messageLinkDevice })).resolves.toBe('Other body');
    await expect(bodies(linked(device), { messageLinkDevice })).resolves.toBeUndefined();
  });

  it.each([
    ['its connected id', 'this-device', false],
    ['its profile id', 'this-profile', true],
    ['its shared-task id', sharedTaskHostPeer('task-1', 'this-device'), true],
    ['the local alias from its own composer', 'local', false],
  ])('reads this device through %s and honors rewind and clear', async (_name, device, remoteInput) => {
    seedMessage(null);
    const options = { messageLinkDevice, remoteInput };
    await expect(bodies(linked(device, 'Captured body'), options)).resolves.toBe('Authoritative visible body');
    await expect(bodies(linked(device), options)).resolves.toBe('Authoritative visible body');

    rawDb.prepare('UPDATE messages SET rewind_at = 300').run();
    await expect(bodies(linked(device, 'Captured body'), options)).resolves.toBeUndefined();

    rawDb.prepare('UPDATE messages SET rewind_at = NULL').run();
    rawDb.prepare('UPDATE sessions SET cleared_at = 250').run();
    await expect(bodies(linked(device, 'Captured body'), options)).resolves.toBeUndefined();
  });

  it.each([
    ['this device has no known id', 'this-device', { messageLinkDevice: () => ({ own: [null, ''] }) }],
    ['no identity is supplied', 'this-device', {}],
    ['the id was retired', 'retired-device', { messageLinkDevice }],
    ['the shared-task id names a guest', sharedTaskGuestPeer('task-1', 'member-1', 'this-device'), { messageLinkDevice }],
    ['the id names a provider share', providerShareHostPeer('share-1', 'this-device'), { messageLinkDevice }],
    ['the shared id is malformed', '['.padEnd(129, '~'), { messageLinkDevice }],
    ['a remote sender uses the local alias', 'local', { messageLinkDevice, remoteInput: true }],
  ])('exposes no body when %s', async (_name, device, options) => {
    seedMessage(null);

    await expect(bodies(linked(device, 'Captured body'), options)).resolves.toBeUndefined();
    await expect(bodies(linked(device), options)).resolves.toBeUndefined();
  });

  it('remembers that a queued local alias came from a remote sender', async () => {
    seedMessage(null);
    const input = { ...linked('local', 'Captured body'), fromDeviceLinkClient: true as const };

    await expect(bodies(input, { messageLinkDevice })).resolves.toBeUndefined();
  });

  it.each([
    ['known', { messageLinkDevice, remoteInput: true }],
    ['unknown', {}],
  ])('keeps reading links without a device when this device is %s', async (_name, options) => {
    await expect(bodies(linked(undefined, 'Captured body'), options)).resolves.toBe('Captured body');
    seedMessage(null);
    await expect(bodies(linked(undefined, 'Captured body'), options)).resolves.toBe('Authoritative visible body');
  });

  it.each([
    [false, 'this-device', 'Authoritative visible body'],
    [false, 'other-device', 'Captured body'],
    [false, 'local', 'Authoritative visible body'],
    [true, 'this-device', 'Authoritative visible body'],
    [true, 'other-device', 'Captured body'],
    [true, 'local', undefined],
  ])('applies the linked device to an enqueued message (remote %s, %s)', async (remote, device, expected) => {
    seedMessage(null);
    let accepted: AgentInputQueuedMessage | undefined;
    const coordinator = {
      ensureQueueRestored: async () => {},
      getGeneration: () => 0,
      isGenerationCurrent: () => true,
      hasKnownClientId: () => false,
      observeClearBoundary: () => {},
      getProjection: () => ({}),
      enqueue: (_sid: string, item: AgentInputQueuedMessage) => { accepted = item; return {}; },
    } as unknown as AgentInputCoordinator;
    const { enqueue } = createInputEnqueueHarness(coordinator, {
      remote, hydrateAgentReferences: hydrateQueuedAgentReferences, messageLinkDevice: messageLinkDevice(),
    });

    await enqueue({}, 'target-session', linked(device, 'Captured body'));

    expect((accepted?.agentReferences?.[0] as { text?: string }).text).toBe(expected);
  });

  it('attaches current host Bot state without persisting a stale snapshot', async () => {
    rawDb.exec(`
      INSERT INTO bot_profiles (id, display_name, status, attention_reason)
      VALUES ('bot-b', '小柴', 'active', NULL);
      INSERT INTO bot_session_links (bot_id, session_id, role, archived_at)
      VALUES ('bot-b', 'bot-b-main', 'canonical', NULL);
      INSERT INTO bot_runtime_snapshots (bot_id, session_id, status, prepared_at)
      VALUES ('bot-b', 'bot-b-main', 'applied', 100);
    `);
    const href = 'cindy://bot/bot-b';
    const text = `@${href}`;
    const reference = {
      kind: 'bot' as const,
      start: 1,
      end: text.length,
      href,
      botId: 'bot-b',
      name: '旧名字',
    };
    const input = queued();
    input.text = text;
    input.persistedContent = JSON.stringify({ text, agentReferences: [reference] });
    input.agentReferences = [reference];

    const hydrated = await hydrateQueuedAgentReferences(input, {
      isSessionTurnRunning: (sessionId) => sessionId === 'bot-b-main',
    });

    expect(hydrated.agentReferences?.[0]).toMatchObject({
      kind: 'bot',
      botId: 'bot-b',
      name: '小柴',
      hostSnapshot: {
        availability: 'ready',
        activity: 'working',
        activeDelegations: 0,
      },
    });
    expect(JSON.parse(hydrated.persistedContent).agentReferences[0])
      .not.toHaveProperty('hostSnapshot');
  });
});
