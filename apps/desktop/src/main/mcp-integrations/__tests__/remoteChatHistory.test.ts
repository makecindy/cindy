import { describe, expect, it, vi } from 'vitest';
import {
  DeviceLinkError,
  DL_HISTORY_MESSAGES_CHANNEL,
  type InvokeResultPayload,
} from '@cindy/device-link';
import {
  XdtHelperToolRegistry,
  registerGetChatHistoryTool,
  type GetMessagesArgs,
  type HistoryMessage,
  type HistoryPage,
  type XdtHelperHistoryDeps,
} from '@cindy/mcps';

import {
  classifyRemoteHistoryError,
  REMOTE_HISTORY_CONTENT_CHAR_LIMIT,
  readChatHistoryMessages,
} from '../remoteChatHistory';

const baseArgs: GetMessagesArgs = {
  sessionIds: ['session-local'],
  workdir: null,
  fromMs: null,
  toMs: null,
  agentKind: null,
  roles: ['user', 'assistant'],
  includeRewound: false,
  limit: 20,
  cursor: null,
  order: 'desc',
};

const remoteMessage: HistoryMessage = {
  id: 'message-1',
  sessionId: 'session-remote',
  sessionWorkingDir: 'D:\\remote',
  sessionAgentKind: 'codex',
  sessionTitle: 'Remote session',
  role: 'assistant',
  content: 'answer',
  toolUseId: null,
  agentMeta: null,
  createdAt: 500,
  rewindAt: null,
};

const localMessage: HistoryMessage = {
  id: 'local-1',
  sessionId: 'session-local',
  sessionWorkingDir: '/local',
  sessionAgentKind: 'pi',
  sessionTitle: 'Local session',
  role: 'assistant',
  content: 'local answer',
  toolUseId: null,
  agentMeta: null,
  createdAt: 100,
  rewindAt: null,
};

const MIXED_UNREAD_MESSAGE = /单独|再读|separately|separate|individually|on its own|retry/i;
const UNSUPPORTED_HOST_MESSAGE = /不支持|读不了|无法读取|无法|不可|unsupported|not support|cannot|can't|unable|unavailable/i;

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function referencesSession(record: UnknownRecord, qualifiedId: string): boolean {
  const direct = Object.values(record).filter((value): value is string => typeof value === 'string');
  if (direct.includes(qualifiedId)) return true;
  const split = qualifiedId.indexOf('::');
  if (split <= 0 || split >= qualifiedId.length - 2) return false;
  return direct.includes(qualifiedId.slice(0, split)) && direct.includes(qualifiedId.slice(split + 2));
}

function findSessionRecords(value: unknown, qualifiedId: string): UnknownRecord[] {
  const matches: UnknownRecord[] = [];
  const seen = new Set<object>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      if (seen.has(node)) return;
      seen.add(node);
      for (const item of node) visit(item);
      return;
    }
    if (!isRecord(node) || seen.has(node)) return;
    seen.add(node);
    const references = referencesSession(node, qualifiedId);
    if (references) matches.push(node);
    for (const [key, child] of Object.entries(node)) {
      if (!references && key === qualifiedId && isRecord(child)) {
        matches.push({ sessionId: key, ...child });
      }
      visit(child);
    }
  };
  visit(value);
  return matches;
}

function flattenStrings(value: unknown): Array<{ key: string; value: string }> {
  const found: Array<{ key: string; value: string }> = [];
  const seen = new Set<object>();
  const walk = (node: unknown, key: string): void => {
    if (typeof node === 'string') {
      found.push({ key, value: node });
      return;
    }
    if (!node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item, key);
      return;
    }
    for (const [childKey, child] of Object.entries(node)) walk(child, childKey);
  };
  walk(value, '');
  return found;
}

function unreadFields(record: UnknownRecord): { errorCode?: string; message?: string } {
  const strings = flattenStrings(record);
  const errorCode = strings.find(({ key, value }) => /code/i.test(key) && /^[A-Z][A-Z0-9_]+$/.test(value))?.value
    ?? strings.find(({ key, value }) =>
      !/^(sessionId|session_id|id|qualifiedId|qualified_id|deviceId|device_id)$/i.test(key)
      && /^[A-Z][A-Z0-9_]+$/.test(value) && value.includes('_'))?.value;
  const message = strings.find(({ key }) => /message|hint|reason|detail|note/i.test(key))?.value
    ?? strings.find(({ key, value }) =>
      !/^(sessionId|session_id|id|qualifiedId|qualified_id|deviceId|device_id|errorCode|error_code|code)$/i.test(key)
      && !/^[A-Z][A-Z0-9_]+$/.test(value))?.value;
  return { errorCode, message };
}

function expectUnreadRecord(value: unknown, qualifiedId: string, messagePattern: RegExp): void {
  const records = findSessionRecords(value, qualifiedId);
  expect(records).toHaveLength(1);
  const { errorCode, message } = unreadFields(records[0]!);
  expect(errorCode).toMatch(/^[A-Z][A-Z0-9_]+$/);
  expect(message).toMatch(messagePattern);
}

function parseToolPayload(result: { content: Array<{ type: string; text?: string }> }): UnknownRecord {
  const block = result.content.find((entry) => entry.type === 'text' && typeof entry.text === 'string');
  if (!block || typeof block.text !== 'string') throw new Error('expected a text payload');
  const parsed: unknown = JSON.parse(block.text);
  if (!isRecord(parsed)) throw new Error('expected an object payload');
  return parsed;
}

function createHistoryToolRegistry(options: {
  readLocal: (args: GetMessagesArgs) => Promise<HistoryPage<HistoryMessage>>;
  invokeRemote?: (deviceId: string, channel: string, args: unknown[]) => Promise<InvokeResultPayload>;
}) {
  const registry = new XdtHelperToolRegistry();
  const history = {
    listWorkdirs: vi.fn(),
    listSessions: vi.fn(),
    searchChatHistory: vi.fn(),
    getMessages: (args: GetMessagesArgs) => readChatHistoryMessages(args, {
      readLocal: options.readLocal,
      ...(options.invokeRemote ? { invokeRemote: options.invokeRemote } : {}),
    }),
  } satisfies XdtHelperHistoryDeps;
  registerGetChatHistoryTool(registry, { history });
  return registry;
}

describe('readChatHistoryMessages', () => {
  it('keeps ordinary session ids on the local reader', async () => {
    const readLocal = vi.fn(async () => ({ items: [], nextCursor: null, hasMore: false }));
    const invokeRemote = vi.fn();

    const result = await readChatHistoryMessages(baseArgs, { readLocal, invokeRemote });

    expect(result.ok).toBe(true);
    expect(readLocal).toHaveBeenCalledWith(baseArgs);
    expect(invokeRemote).not.toHaveBeenCalled();
  });

  it('forwards every filter and preserves the qualified source identity', async () => {
    const invokeRemote = vi.fn(async (): Promise<InvokeResultPayload> => ({
      ok: true,
      result: {
        items: [remoteMessage],
        nextCursor: { createdAt: 500, id: 'message-1' },
        hasMore: true,
      },
    }));
    const args: GetMessagesArgs = {
      ...baseArgs,
      sessionIds: ['device-a::session-remote'],
      workdir: 'D:\\remote',
      fromMs: 100,
      toMs: 900,
      agentKind: 'codex',
      includeRewound: true,
      cursor: { createdAt: 700, id: 'message-7' },
      order: 'asc',
    };

    const result = await readChatHistoryMessages(args, {
      readLocal: vi.fn(),
      invokeRemote,
    });

    expect(invokeRemote).toHaveBeenCalledWith('device-a', DL_HISTORY_MESSAGES_CHANNEL, [{
      sessionId: 'session-remote',
      workdir: 'D:\\remote',
      fromMs: 100,
      toMs: 900,
      agentKind: 'codex',
      roles: ['user', 'assistant'],
      includeRewound: true,
      limit: 20,
      cursor: { createdAt: 700, id: 'message-7' },
      order: 'asc',
      contentCharLimit: REMOTE_HISTORY_CONTENT_CHAR_LIMIT,
    }]);
    expect(result).toMatchObject({
      ok: true,
      page: {
        items: [{ sessionId: 'device-a::session-remote' }],
        hasMore: true,
      },
    });
  });

  it('preserves structured role content by disabling the source-side text cap', async () => {
    const structuredContent = { type: 'ask_user', question: 'Choose one', options: ['a', 'b'] };
    const invokeRemote = vi.fn(async (): Promise<InvokeResultPayload> => ({
      ok: true,
      result: {
        items: [{ ...remoteMessage, role: 'ask_user', content: structuredContent }],
        nextCursor: null,
        hasMore: false,
      },
    }));

    const result = await readChatHistoryMessages({
      ...baseArgs,
      sessionIds: ['device-a::session-remote'],
      roles: ['ask_user'],
    }, {
      readLocal: vi.fn(),
      invokeRemote,
    });

    expect(invokeRemote).toHaveBeenCalledWith('device-a', DL_HISTORY_MESSAGES_CHANNEL, [
      expect.objectContaining({
        roles: ['ask_user'],
        contentCharLimit: null,
      }),
    ]);
    expect(result).toMatchObject({
      ok: true,
      page: { items: [{ content: structuredContent, sessionId: 'device-a::session-remote' }] },
    });
  });

  it('keeps the cap for plain rows in mixed structured-role queries', async () => {
    const invokeRemote = vi.fn(async (): Promise<InvokeResultPayload> => ({
      ok: true,
      result: { items: [], nextCursor: null, hasMore: false },
    }));

    await readChatHistoryMessages({
      ...baseArgs,
      sessionIds: ['device-a::session-remote'],
      roles: ['user', 'assistant', 'ask_user'],
    }, {
      readLocal: vi.fn(),
      invokeRemote,
    });

    expect(invokeRemote).toHaveBeenCalledWith('device-a', DL_HISTORY_MESSAGES_CHANNEL, [
      expect.objectContaining({
        roles: ['user', 'assistant', 'ask_user'],
        contentCharLimit: REMOTE_HISTORY_CONTENT_CHAR_LIMIT,
      }),
    ]);
  });

  it('keeps the cap for the tool default role set even though it includes structured roles', async () => {
    const invokeRemote = vi.fn(async (): Promise<InvokeResultPayload> => ({
      ok: true,
      result: { items: [], nextCursor: null, hasMore: false },
    }));

    await readChatHistoryMessages({
      ...baseArgs,
      sessionIds: ['device-a::session-remote'],
      roles: ['user', 'assistant', 'ask_user', 'plan_review'],
      rolesDefaulted: true,
    }, {
      readLocal: vi.fn(),
      invokeRemote,
    });

    expect(invokeRemote).toHaveBeenCalledWith('device-a', DL_HISTORY_MESSAGES_CHANNEL, [
      expect.objectContaining({
        roles: ['user', 'assistant', 'ask_user', 'plan_review'],
        contentCharLimit: REMOTE_HISTORY_CONTENT_CHAR_LIMIT,
      }),
    ]);
  });

  it('rejects multi-remote and malformed qualified queries without touching either reader', async () => {
    const readLocal = vi.fn();
    const invokeRemote = vi.fn();
    for (const sessionIds of [
      ['device-a::one', 'device-a::two'],
      ['device-a::'],
    ]) {
      const result = await readChatHistoryMessages(
        { ...baseArgs, sessionIds },
        { readLocal, invokeRemote },
      );
      expect(result).toMatchObject({ ok: false, errorCode: 'REMOTE_UNSUPPORTED_QUERY' });
    }
    expect(readLocal).not.toHaveBeenCalled();
    expect(invokeRemote).not.toHaveBeenCalled();
  });

  it.each([
    ['DEVICE_OFFLINE', 'REMOTE_DEVICE_OFFLINE'],
    ['LINK_NOT_OPEN', 'REMOTE_LINK_REQUIRED'],
    ['BACKPRESSURE', 'DEVICE_LINK_NOT_READY'],
    ['REMOTE_DISABLED', 'REMOTE_DISABLED'],
    ['ACCESS_REVOKED', 'REMOTE_ACCESS_REVOKED'],
    ['CHANNEL_NOT_ALLOWED', 'REMOTE_UNSUPPORTED'],
    ['INVOKE_TIMEOUT', 'REMOTE_TIMEOUT'],
    ['PAYLOAD_TOO_LARGE', 'REMOTE_PAYLOAD_TOO_LARGE'],
  ])('maps %s tunnel failures to %s', async (wireCode, expectedCode) => {
    const result = await readChatHistoryMessages(
      { ...baseArgs, sessionIds: ['device-a::session-remote'] },
      {
        readLocal: vi.fn(),
        invokeRemote: vi.fn(async () => ({
          ok: false,
          error: { code: wireCode, message: 'failed' },
        } as InvokeResultPayload)),
      },
    );
    expect(result).toMatchObject({ ok: false, errorCode: expectedCode });
  });

  it('preserves encoded remote IPC errors and thrown device-link errors', async () => {
    expect(classifyRemoteHistoryError('IPC_ERROR', '[NOT_FOUND] Session does not exist')).toEqual({
      errorCode: 'NOT_FOUND',
      message: 'Session does not exist',
    });

    const result = await readChatHistoryMessages(
      { ...baseArgs, sessionIds: ['device-a::session-remote'] },
      {
        readLocal: vi.fn(),
        invokeRemote: vi.fn(async () => {
          throw new DeviceLinkError('DEVICE_OFFLINE', 'offline');
        }),
      },
    );
    expect(result).toMatchObject({ ok: false, errorCode: 'REMOTE_DEVICE_OFFLINE' });
  });
});

describe('readChatHistoryMessages mixed local and remote sessions', () => {
  it.each([
    ['local then remote', ['session-local', 'device-a::session-remote']],
    ['remote then local', ['device-a::session-remote', 'session-local']],
  ] as const)('reads the local session and reports the remote one unread (%s)', async (_label, sessionIds) => {
    const localPage = {
      items: [{ ...localMessage }],
      nextCursor: { createdAt: 100, id: 'local-1' },
      hasMore: true,
    };
    const readLocal = vi.fn(async () => localPage);
    const invokeRemote = vi.fn();
    const args: GetMessagesArgs = {
      ...baseArgs,
      sessionIds: [...sessionIds],
      workdir: '/local',
      fromMs: 100,
      toMs: 900,
      agentKind: 'codex',
      roles: ['user', 'assistant'],
      includeRewound: true,
      limit: 7,
      cursor: { createdAt: 50, id: 'message-5' },
      order: 'asc',
    };

    const result = await readChatHistoryMessages(args, { readLocal, invokeRemote });

    expect(result).toMatchObject({ ok: true, page: localPage });
    expect(readLocal).toHaveBeenCalledTimes(1);
    expect(readLocal).toHaveBeenCalledWith({ ...args, sessionIds: ['session-local'] });
    expect(invokeRemote).not.toHaveBeenCalled();
    expectUnreadRecord(result, 'device-a::session-remote', MIXED_UNREAD_MESSAGE);
  });

  it.each([
    ['local then remote', ['shared-task', 'device-a::shared-task']],
    ['remote then local', ['device-a::shared-task', 'shared-task']],
  ] as const)('reads only the local record when local and remote ids share the same session id (%s)', async (_label, sessionIds) => {
    const localPage = {
      items: [{ ...localMessage, id: 'shared-local-row', sessionId: 'shared-task', content: 'local shared answer' }],
      nextCursor: null,
      hasMore: false,
    };
    const readLocal = vi.fn(async () => localPage);
    const invokeRemote = vi.fn();

    const result = await readChatHistoryMessages(
      { ...baseArgs, sessionIds: [...sessionIds] },
      { readLocal, invokeRemote },
    );

    if (!result.ok) throw new Error(`expected mixed query to succeed, got ${result.errorCode}`);
    expect(result.page.items).toHaveLength(1);
    expect(result.page.items[0]).toMatchObject({
      id: 'shared-local-row',
      sessionId: 'shared-task',
      content: 'local shared answer',
    });
    expect(readLocal).toHaveBeenCalledTimes(1);
    expect(readLocal).toHaveBeenCalledWith({ ...baseArgs, sessionIds: ['shared-task'] });
    expect(invokeRemote).not.toHaveBeenCalled();
    expectUnreadRecord(result, 'device-a::shared-task', MIXED_UNREAD_MESSAGE);
  });

  it('never asks the local reader for the bare session id of a remote session', async () => {
    const readLocal = vi.fn(async (args: GetMessagesArgs) => ({
      items: (args.sessionIds ?? []).map((id) => ({
        ...localMessage,
        id: `row-${id}`,
        sessionId: id,
        content: `content for ${id}`,
      })),
      nextCursor: null,
      hasMore: false,
    }));
    const invokeRemote = vi.fn();

    const result = await readChatHistoryMessages(
      { ...baseArgs, sessionIds: ['local-a', 'device-b::local-b'] },
      { readLocal, invokeRemote },
    );

    if (!result.ok) throw new Error(`expected mixed query to succeed, got ${result.errorCode}`);
    expect(result.page.items.map((item) => item.sessionId)).toEqual(['local-a']);
    expect(result.page.items.map((item) => item.content)).toEqual(['content for local-a']);
    expect(readLocal).toHaveBeenCalledTimes(1);
    expect(readLocal).toHaveBeenCalledWith({ ...baseArgs, sessionIds: ['local-a'] });
    expect(invokeRemote).not.toHaveBeenCalled();
    expectUnreadRecord(result, 'device-b::local-b', MIXED_UNREAD_MESSAGE);
  });

  it('keeps reading local sessions and marks every remote id unread in mixed queries', async () => {
    const localPage = { items: [{ ...localMessage }], nextCursor: null, hasMore: false };
    const readLocal = vi.fn(async () => localPage);
    const invokeRemote = vi.fn();

    const result = await readChatHistoryMessages(
      { ...baseArgs, sessionIds: ['device-a::one', 'session-local', 'device-b::two'] },
      { readLocal, invokeRemote },
    );

    expect(result).toMatchObject({ ok: true, page: localPage });
    expect(readLocal).toHaveBeenCalledWith({
      ...baseArgs,
      sessionIds: ['session-local'],
    });
    expect(invokeRemote).not.toHaveBeenCalled();
    expectUnreadRecord(result, 'device-a::one', MIXED_UNREAD_MESSAGE);
    expectUnreadRecord(result, 'device-b::two', MIXED_UNREAD_MESSAGE);
  });

  it('reads local sessions and marks remote ones unread on hosts without a remote reader', async () => {
    const localPage = { items: [{ ...localMessage }], nextCursor: null, hasMore: false };
    const readLocal = vi.fn(async () => localPage);

    const result = await readChatHistoryMessages(
      { ...baseArgs, sessionIds: ['session-local', 'device-b::remote-b'] },
      { readLocal },
    );

    expect(result).toMatchObject({ ok: true, page: localPage });
    expect(readLocal).toHaveBeenCalledWith({ ...baseArgs, sessionIds: ['session-local'] });
    const records = findSessionRecords(result, 'device-b::remote-b');
    expect(records).toHaveLength(1);
    const { errorCode, message } = unreadFields(records[0]!);
    expect(errorCode).toMatch(/^[A-Z][A-Z0-9_]+$/);
    expect(errorCode === 'REMOTE_UNSUPPORTED' || UNSUPPORTED_HOST_MESSAGE.test(message ?? '')).toBe(true);
  });

  it('keeps malformed qualified ids as errors instead of reading them as local ids', async () => {
    const readLocal = vi.fn();
    const invokeRemote = vi.fn();

    for (const sessionIds of [['session-local', 'device-a::'], ['device-a::', 'session-local']]) {
      const result = await readChatHistoryMessages(
        { ...baseArgs, sessionIds },
        { readLocal, invokeRemote },
      );
      expect(result.ok).toBe(false);
      expect(readLocal).not.toHaveBeenCalled();
      expect(invokeRemote).not.toHaveBeenCalled();
    }
  });
});

describe('readChatHistoryMessages mixed-query regressions', () => {
  it('keeps pure local results free of mixed-query fields', async () => {
    const localPage = { items: [], nextCursor: null, hasMore: false };
    const result = await readChatHistoryMessages(baseArgs, {
      readLocal: vi.fn(async () => localPage),
      invokeRemote: vi.fn(),
    });

    expect(result).toEqual({ ok: true, page: localPage });
    expect(Object.keys(result).sort()).toEqual(['ok', 'page']);
  });

  it('keeps single-remote queries rejected when the host has no remote reader', async () => {
    const readLocal = vi.fn();
    const result = await readChatHistoryMessages(
      { ...baseArgs, sessionIds: ['device-a::session-remote'] },
      { readLocal },
    );

    expect(result).toMatchObject({ ok: false, errorCode: 'REMOTE_UNSUPPORTED' });
    expect(readLocal).not.toHaveBeenCalled();
  });

  it('keeps local results and reports the remote session unavailable when the remote reader is stopped', async () => {
    const localPage = { items: [{ ...localMessage }], nextCursor: null, hasMore: false };
    const readLocal = vi.fn(async () => localPage);
    const invokeRemote = vi.fn();

    const result = await readChatHistoryMessages(
      { ...baseArgs, sessionIds: ['session-local', 'device-a::session-remote'] },
      { readLocal, invokeRemote, available: () => false },
    );

    expect(result).toMatchObject({ ok: true, page: localPage });
    expect(readLocal).toHaveBeenCalledWith({ ...baseArgs, sessionIds: ['session-local'] });
    expect(invokeRemote).not.toHaveBeenCalled();
    const records = findSessionRecords(result, 'device-a::session-remote');
    expect(records).toHaveLength(1);
    const { errorCode, message } = unreadFields(records[0]!);
    expect(errorCode).toBe('REMOTE_UNSUPPORTED');
    expect(message).toMatch(UNSUPPORTED_HOST_MESSAGE);
  });
});

describe('get_chat_history mixed local and remote links', () => {
  it.each([
    ['local then remote', ['session-local', 'device-a::session-remote']],
    ['remote then local', ['device-a::session-remote', 'session-local']],
  ] as const)('returns the local history and reports the remote session unread (%s)', async (_label, sessionIds) => {
    const localPage = { items: [{ ...localMessage }], nextCursor: null, hasMore: false };
    const readLocal = vi.fn(async () => localPage);
    const invokeRemote = vi.fn();
    const registry = createHistoryToolRegistry({ readLocal, invokeRemote });

    const result = await registry.call('get_chat_history', { session_ids: [...sessionIds], limit: 20 });

    expect(result.isError).toBeFalsy();
    const payload = parseToolPayload(result);
    expect(payload.ok).toBe(true);
    expect(payload.messages).toEqual([
      expect.objectContaining({ sessionId: 'session-local', content: 'local answer', role: 'assistant' }),
    ]);
    expect(payload.sessions).toEqual({
      'session-local': expect.objectContaining({ title: 'Local session', agentKind: 'pi', workingDir: '/local' }),
    });
    expect(readLocal).toHaveBeenCalledTimes(1);
    expect(readLocal).toHaveBeenCalledWith(expect.objectContaining({ sessionIds: ['session-local'] }));
    expect(invokeRemote).not.toHaveBeenCalled();
    expectUnreadRecord(payload, 'device-a::session-remote', MIXED_UNREAD_MESSAGE);
  });

  it.each([
    ['local then remote', ['shared-task', 'device-a::shared-task']],
    ['remote then local', ['device-a::shared-task', 'shared-task']],
  ] as const)('returns only the local session when local and remote ids share the same id (%s)', async (_label, sessionIds) => {
    const localPage = {
      items: [{ ...localMessage, id: 'shared-local-row', sessionId: 'shared-task', content: 'local shared answer' }],
      nextCursor: null,
      hasMore: false,
    };
    const readLocal = vi.fn(async () => localPage);
    const invokeRemote = vi.fn();
    const registry = createHistoryToolRegistry({ readLocal, invokeRemote });

    const result = await registry.call('get_chat_history', { session_ids: [...sessionIds] });

    expect(result.isError).toBeFalsy();
    const payload = parseToolPayload(result);
    expect(payload.ok).toBe(true);
    expect(payload.messages).toEqual([
      expect.objectContaining({ sessionId: 'shared-task', content: 'local shared answer' }),
    ]);
    expect(payload.sessions).toEqual({
      'shared-task': expect.objectContaining({ title: 'Local session' }),
    });
    expect(readLocal).toHaveBeenCalledTimes(1);
    expect(readLocal).toHaveBeenCalledWith(expect.objectContaining({ sessionIds: ['shared-task'] }));
    expect(invokeRemote).not.toHaveBeenCalled();
    expectUnreadRecord(payload, 'device-a::shared-task', MIXED_UNREAD_MESSAGE);
  });

  it('returns the local history and marks remote sessions unread on hosts without remote history support', async () => {
    const localPage = { items: [{ ...localMessage }], nextCursor: null, hasMore: false };
    const readLocal = vi.fn(async () => localPage);
    const registry = createHistoryToolRegistry({ readLocal });

    const result = await registry.call('get_chat_history', {
      session_ids: ['device-a::session-remote', 'session-local'],
    });

    expect(result.isError).toBeFalsy();
    const payload = parseToolPayload(result);
    expect(payload.ok).toBe(true);
    expect(payload.messages).toEqual([
      expect.objectContaining({ sessionId: 'session-local', content: 'local answer' }),
    ]);
    expect(readLocal).toHaveBeenCalledTimes(1);
    expect(readLocal).toHaveBeenCalledWith(expect.objectContaining({ sessionIds: ['session-local'] }));
    const records = findSessionRecords(payload, 'device-a::session-remote');
    expect(records).toHaveLength(1);
    const { errorCode, message } = unreadFields(records[0]!);
    expect(errorCode).toMatch(/^[A-Z][A-Z0-9_]+$/);
    expect(errorCode === 'REMOTE_UNSUPPORTED' || UNSUPPORTED_HOST_MESSAGE.test(message ?? '')).toBe(true);
  });

  it('keeps pure local get_chat_history payloads unchanged and adds no mixed-query fields', async () => {
    const localPage = { items: [{ ...localMessage }], nextCursor: null, hasMore: false };
    const readLocal = vi.fn(async () => localPage);
    const invokeRemote = vi.fn();
    const registry = createHistoryToolRegistry({ readLocal, invokeRemote });

    const result = await registry.call('get_chat_history', { session_ids: ['session-local'] });

    expect(result.isError).toBeFalsy();
    const payload = parseToolPayload(result);
    expect(payload.ok).toBe(true);
    expect(Object.keys(payload).sort()).toEqual(['hasMore', 'messages', 'nextCursor', 'ok', 'query', 'sessions']);
    expect(payload.messages).toEqual([
      expect.objectContaining({ sessionId: 'session-local', content: 'local answer' }),
    ]);
    expect(payload.nextCursor).toBeNull();
    expect(payload.hasMore).toBe(false);
    expect(readLocal).toHaveBeenCalledTimes(1);
    expect(invokeRemote).not.toHaveBeenCalled();
  });
});
