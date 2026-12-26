import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ root: '', owner: 'owner-a', warn: vi.fn() }));

vi.mock('electron', () => ({ app: { getPath: () => h.root } }));
vi.mock('../../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: vi.fn(), warn: (...args: unknown[]) => h.warn(...args) }) },
}));
vi.mock('../../ownerScopedStorage.js', () => ({
  ownerScopedImUserDataPath: (...parts: string[]) => path.join(h.root, 'owners', h.owner, ...parts),
}));
vi.mock('../../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (...parts: string[]) => path.join(h.root, 'owners', h.owner, ...parts),
  activeOwnerScopeKey: () => h.owner,
  isAppSessionBoundaryPending: () => false,
}));

import {
  addBotImConnectionRecord,
  archiveBotImTaskRow,
  listBotImConnections,
  listBotImConnectionsForBot,
  personalFeishuReply,
  readBotImConnection,
  removeBotImConnectionRecord,
  removeDelegatedIMessageGroups,
  secretKeyPrefixFor,
  setBotImConnectionDiscordChannelAccess,
  setBotImConnectionFeishuReplySetting,
  setBotImConnectionGroupActivation,
  updateBotImConnectionRecord,
} from '../botImConnectionStore';

const file = () => path.join(h.root, 'owners', h.owner, 'bot-im-connections.json');

describe('bot im connection store', () => {
  beforeEach(() => {
    h.root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-im-connections-'));
    h.owner = 'owner-a';
    h.warn.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(h.root, { recursive: true, force: true });
  });

  it('starts empty and never exposes credentials in the record file', async () => {
    expect(listBotImConnections()).toEqual([]);
    const record = await addBotImConnectionRecord(
      { botId: 'bot-a', channel: 'telegram' },
      { now: () => 10, id: () => 'a1b2c3d4e5f6' },
    );
    expect(record).toEqual({
      id: 'a1b2c3d4e5f6',
      botId: 'bot-a',
      channel: 'telegram',
      createdAt: 10,
      botContextId: null,
    });
    const raw = fs.readFileSync(file(), 'utf8');
    expect(raw).not.toMatch(/token|secret/i);
    expect(secretKeyPrefixFor(record.id)).toBe('bot-im-a1b2c3d4e5f6-');
    expect(secretKeyPrefixFor(record.id)).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('keeps the Feishu service, records the platform id once connected, and lists per bot', async () => {
    await addBotImConnectionRecord(
      { botId: 'bot-a', channel: 'feishu', service: 'lark' },
      { now: () => 1, id: () => 'aaaaaaaaaaaa' },
    );
    await addBotImConnectionRecord(
      { botId: 'bot-b', channel: 'telegram' },
      { now: () => 2, id: () => 'bbbbbbbbbbbb' },
    );
    expect(readBotImConnection('aaaaaaaaaaaa')?.service).toBe('lark');
    const updated = await updateBotImConnectionRecord('aaaaaaaaaaaa', { botContextId: 'cli_x' });
    expect(updated?.botContextId).toBe('cli_x');
    expect(listBotImConnectionsForBot('bot-a').map((r) => r.id)).toEqual(['aaaaaaaaaaaa']);
    expect(listBotImConnections().map((r) => r.id)).toEqual(['aaaaaaaaaaaa', 'bbbbbbbbbbbb']);
  });

  it('removes a record and ignores ids that do not match the id shape', async () => {
    await addBotImConnectionRecord({ botId: 'bot-a', channel: 'telegram' }, { id: () => 'cccccccccccc' });
    expect(await removeBotImConnectionRecord('not-an-id')).toBeNull();
    expect(await removeBotImConnectionRecord('cccccccccccc')).toMatchObject({ id: 'cccccccccccc' });
    expect(listBotImConnections()).toEqual([]);
    expect(readBotImConnection('cccccccccccc')).toBeNull();
  });

  it('drops malformed entries written by hand', async () => {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(
      file(),
      JSON.stringify({
        connections: {
          dddddddddddd: { botId: 'bot-a', channel: 'telegram', createdAt: 5, botContextId: null },
          'bad id': { botId: 'bot-a', channel: 'telegram' },
          eeeeeeeeeeee: { botId: 'bot-a', channel: 'slack' },
        },
      }),
    );
    expect(listBotImConnections().map((r) => r.id)).toEqual(['dddddddddddd']);
  });

  it('keeps per-group activation on the record and drops anything but chatId → always', async () => {
    await addBotImConnectionRecord({ botId: 'bot-a', channel: 'telegram' }, { id: () => '111111111111' });
    expect((await setBotImConnectionGroupActivation('111111111111', '-1001', 'always'))?.groupActivation).toEqual({
      '-1001': 'always',
    });
    await setBotImConnectionGroupActivation('111111111111', '-1002', 'always');
    expect(readBotImConnection('111111111111')?.groupActivation).toEqual({ '-1001': 'always', '-1002': 'always' });
    await setBotImConnectionGroupActivation('111111111111', '-1001', 'mention');
    expect(readBotImConnection('111111111111')?.groupActivation).toEqual({ '-1002': 'always' });
    await setBotImConnectionGroupActivation('111111111111', '-1002', 'mention');
    expect(readBotImConnection('111111111111')?.groupActivation).toBeUndefined();
    expect(await setBotImConnectionGroupActivation('nope', '-1', 'always')).toBeNull();

    fs.writeFileSync(
      file(),
      JSON.stringify({
        connections: {
          '222222222222': {
            botId: 'bot-a',
            channel: 'telegram',
            createdAt: 5,
            botContextId: '9',
            groupActivation: { '-1': 'always', '-2': 'mention', abc: 'always', '-3': 'nope' },
          },
        },
      }),
    );
    expect(readBotImConnection('222222222222')?.groupActivation).toEqual({ '-1': 'always' });
  });

  it('keeps a Discord channel allowlist only on Discord records, drops junk ids, and treats missing as closed', async () => {
    const guildId = '200000000000000001';
    const channelId = '300000000000000001';
    await addBotImConnectionRecord({ botId: 'bot-a', channel: 'telegram' }, { id: () => '111111111111' });
    fs.writeFileSync(
      file(),
      JSON.stringify({
        connections: {
          '333333333333': {
            botId: 'bot-a', channel: 'discord', createdAt: 5, botContextId: '9',
            discordChannelAccess: { channels: [{ guildId, channelId, allowMembers: true }, { guildId: 'x', channelId }] },
          },
          '444444444444': {
            botId: 'bot-a', channel: 'telegram', createdAt: 5, botContextId: '9',
            discordChannelAccess: { channels: [{ guildId, channelId }] },
          },
          '555555555555': { botId: 'bot-a', channel: 'discord', createdAt: 5, botContextId: '9' },
        },
      }),
    );
    expect(readBotImConnection('333333333333')?.discordChannelAccess).toEqual({
      channels: [{ guildId, channelId, allowMembers: true }],
    });
    expect(readBotImConnection('444444444444')?.discordChannelAccess).toBeUndefined();
    expect(readBotImConnection('555555555555')?.discordChannelAccess).toBeUndefined();

    expect((await setBotImConnectionDiscordChannelAccess('555555555555', { channels: [{ guildId, channelId }] }))?.discordChannelAccess)
      .toEqual({ channels: [{ guildId, channelId }] });
    expect(
      (await setBotImConnectionDiscordChannelAccess('555555555555', {
        channels: [{ guildId, channelId }],
        guilds: [{ guildId, enabled: false, mode: 'selected' }, { guildId: '200000000000000002', enabled: true, mode: 'all', allowMembers: true }],
      }))?.discordChannelAccess,
    ).toEqual({
      channels: [],
      guilds: [
        { guildId, enabled: false, mode: 'selected', savedChannels: [{ channelId }] },
        { guildId: '200000000000000002', enabled: true, mode: 'all', allowMembers: true },
      ],
    });
    expect(await setBotImConnectionDiscordChannelAccess('444444444444', { channels: [{ guildId, channelId }] })).toBeNull();
    expect(await setBotImConnectionDiscordChannelAccess('nope', { channels: [] })).toBeNull();
  });

  it('isolates Feishu preferences by account and connection and merges simultaneous writes', async () => {
    const change = (id: string, setting: 'progressCard' | 'reactions', enabled: boolean) =>
      setBotImConnectionFeishuReplySetting({ id, setting, enabled });
    expect(personalFeishuReply()).toBeUndefined();
    await change('personal', 'progressCard', false);
    const { id } = await addBotImConnectionRecord({ botId: 'bot-a', channel: 'feishu' });
    expect(readBotImConnection(id)?.feishuReply).toBeUndefined();
    expect(personalFeishuReply()).toEqual({ progressCard: false });
    h.owner = 'owner-b';
    expect(personalFeishuReply()).toBeUndefined();
    h.owner = 'owner-a';
    expect(personalFeishuReply()).toEqual({ progressCard: false });
    for (const target of [id, 'personal']) {
      const read = () => target === id ? readBotImConnection(id)?.feishuReply : personalFeishuReply();
      await Promise.all([change(target, 'progressCard', false), change(target, 'reactions', false)]);
      expect(read()).toEqual({ progressCard: false, reactions: false });
      await change(target, 'progressCard', true);
      expect(read()).toEqual({ reactions: false });
      await change(target, 'reactions', true);
      expect(read()).toBeUndefined();
    }
    await change(id, 'reactions', false);
    expect(personalFeishuReply()).toBeUndefined();
    expect(readBotImConnection(id)?.feishuReply).toEqual({ reactions: false });
  });

  it('stores only explicit opt-outs for Feishu connections', async () => {
    const { id } = await addBotImConnectionRecord({ botId: 'bot-a', channel: 'feishu' });
    const other = await addBotImConnectionRecord({ botId: 'bot-a', channel: 'telegram' });
    const change = (id: string, enabled: boolean) =>
      setBotImConnectionFeishuReplySetting({ id, setting: 'progressCard', enabled });
    expect(await change(id, false)).toBe(true);
    expect(readBotImConnection(id)?.feishuReply).toEqual({ progressCard: false });
    expect(fs.readFileSync(file(), 'utf8')).toContain('"progressCard": false');
    await change(id, true);
    expect(readBotImConnection(id)).not.toHaveProperty('feishuReply');
    expect(fs.readFileSync(file(), 'utf8')).not.toContain('feishuReply');
    expect(await change(other.id, false)).toBe(false);
    expect(await change('nope', false)).toBe(false);
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8'));
    raw.connections[id].feishuReply = { progressCard: 'no', reactions: 0 };
    raw.connections[other.id].feishuReply = { progressCard: false };
    fs.writeFileSync(file(), JSON.stringify(raw));
    expect(readBotImConnection(id)).not.toHaveProperty('feishuReply');
    expect(readBotImConnection(other.id)).not.toHaveProperty('feishuReply');
  });

  it('does not save a Feishu setting if the writer loses access while acquiring the lock', async () => {
    const { id } = await addBotImConnectionRecord({ botId: 'bot-a', channel: 'feishu' });
    const before = fs.readFileSync(file(), 'utf8');
    const check = vi.fn<() => void>(() => { throw new Error('owner changed'); }).mockImplementationOnce(() => undefined);
    await expect(setBotImConnectionFeishuReplySetting({ id, setting: 'reactions', enabled: false }, check)).rejects.toThrow('owner changed');
    expect(fs.readFileSync(file(), 'utf8')).toBe(before);
  });

  it('persists row archives atomically per connection without changing its binding', async () => {
    const record = await addBotImConnectionRecord({ botId: 'bot-a', channel: 'feishu' }, { id: () => 'aaaaaaaaaaaa' });
    await Promise.all([archiveBotImTaskRow(record, 'session-main'), archiveBotImTaskRow(record, 'session-topic')]);
    expect(readBotImConnection(record.id)).toMatchObject({
      botId: 'bot-a', channel: 'feishu', botContextId: null,
      archivedTaskRows: { 'session-main': expect.any(Number), 'session-topic': expect.any(Number) },
    });
    expect(JSON.parse(fs.readFileSync(file(), 'utf8')).connections[record.id].archivedTaskRows)
      .toEqual(readBotImConnection(record.id)?.archivedTaskRows);
    h.owner = 'owner-b';
    expect(readBotImConnection(record.id)).toBeNull();
  });

  it('is scoped per data owner', async () => {
    await addBotImConnectionRecord({ botId: 'bot-a', channel: 'telegram' }, { id: () => 'ffffffffffff' });
    h.owner = 'owner-b';
    expect(listBotImConnections()).toEqual([]);
  });

  it.each(['count', 'bytes'] as const)('reserves connection settings space when archive %s capacity is reached', async (limit) => {
    const first = await addBotImConnectionRecord({ botId: 'bot-a', channel: 'feishu' }, { id: () => 'aaaaaaaaaaaa' });
    const second = await addBotImConnectionRecord({ botId: 'bot-b', channel: 'telegram' }, { id: () => 'bbbbbbbbbbbb' });
    const document = JSON.parse(fs.readFileSync(file(), 'utf8'));
    const count = limit === 'count' ? 512 : 330;
    for (const [index, id] of [first.id, second.id].entries()) {
      document.connections[id].archivedTaskRows = Object.fromEntries(Array.from({ length: count / 2 }, (_, i) => [
        `s-${index}-${i}${limit === 'bytes' ? '-'.repeat(185) : ''}`, 1,
      ]));
    }
    fs.writeFileSync(file(), JSON.stringify(document, null, 2));
    const before = fs.readFileSync(file(), 'utf8');
    await expect(archiveBotImTaskRow(first, 'new-session')).rejects.toThrow(/ARCHIVE_CAPACITY_REACHED/);
    expect(fs.readFileSync(file(), 'utf8')).toBe(before);
    await addBotImConnectionRecord({ botId: 'bot-c', channel: 'telegram' }, { id: () => 'cccccccccccc' });
    await setBotImConnectionGroupActivation(second.id, '-1001', 'always');
    expect(readBotImConnection(second.id)?.groupActivation).toEqual({ '-1001': 'always' });
    expect(listBotImConnections()).toHaveLength(3);
    const obsolete = Object.fromEntries(Object.keys(document.connections[first.id].archivedTaskRows)
      .slice(0, limit === 'count' ? 1 : count / 2).map((id) => [id, 1]));
    await archiveBotImTaskRow(second, 'new-session', [{ connection: first, cutoffs: obsolete }]);
    const archives = readBotImConnection(first.id)?.archivedTaskRows;
    for (const id of Object.keys(obsolete)) expect(archives?.[id]).toBeUndefined();
    expect(readBotImConnection(second.id)?.archivedTaskRows).toEqual({
      ...document.connections[second.id].archivedTaskRows, 'new-session': expect.any(Number),
    });
  });

  it('serializes concurrent archives at the owner-wide limit', async () => {
    const record = await addBotImConnectionRecord({ botId: 'bot-a', channel: 'feishu' }, { id: () => 'aaaaaaaaaaaa' });
    const document = JSON.parse(fs.readFileSync(file(), 'utf8'));
    document.connections[record.id].archivedTaskRows = Object.fromEntries(Array.from({ length: 511 }, (_, i) => [`existing-${i}`, 1]));
    fs.writeFileSync(file(), JSON.stringify(document));
    const results = await Promise.allSettled([archiveBotImTaskRow(record, 'new-a'), archiveBotImTaskRow(record, 'new-b')]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect(Object.keys(readBotImConnection(record.id)?.archivedTaskRows ?? {})).toHaveLength(512);
  });

  it('reclaims only observed obsolete cutoffs and preserves a concurrent rearchive', async () => {
    const record = await addBotImConnectionRecord({ botId: 'bot-a', channel: 'feishu' }, { id: () => 'aaaaaaaaaaaa' });
    const document = JSON.parse(fs.readFileSync(file(), 'utf8'));
    document.connections[record.id].archivedTaskRows = { obsolete: 1, rearchived: 2, dormant: 1 };
    fs.writeFileSync(file(), JSON.stringify(document));
    await archiveBotImTaskRow(record, 'new-session', [{ connection: record, cutoffs: { obsolete: 1, rearchived: 1 } }]);
    expect(readBotImConnection(record.id)?.archivedTaskRows).toEqual({
      rearchived: 2, dormant: 1, 'new-session': expect.any(Number),
    });
  });

  it('preserves another connection whose binding changed during reclamation lookup', async () => {
    const first = await addBotImConnectionRecord({ botId: 'bot-a', channel: 'feishu' }, { id: () => 'aaaaaaaaaaaa' });
    const second = await addBotImConnectionRecord({ botId: 'bot-b', channel: 'telegram' }, { id: () => 'bbbbbbbbbbbb' });
    await archiveBotImTaskRow(first, 'old-session');
    const observed = readBotImConnection(first.id)!;
    await updateBotImConnectionRecord(first.id, { botContextId: 'new-binding' });
    await archiveBotImTaskRow(second, 'new-session', [{ connection: observed, cutoffs: observed.archivedTaskRows! }]);
    expect(readBotImConnection(first.id)?.archivedTaskRows).toEqual(observed.archivedTaskRows);
    expect(readBotImConnection(second.id)?.archivedTaskRows?.['new-session']).toEqual(expect.any(Number));
  });

  it('preserves a same-millisecond rearchive while reclaiming an older observation', async () => {
    const at = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(at);
    const record = await addBotImConnectionRecord({ botId: 'bot-a', channel: 'feishu' }, { id: () => 'aaaaaaaaaaaa' });
    await archiveBotImTaskRow(record, 'rearchived', [], { messageId: 'message', generation: '111111111111' });
    const observed = readBotImConnection(record.id)!;
    await archiveBotImTaskRow(observed, 'rearchived', [], { messageId: 'message', generation: '222222222222' });
    await archiveBotImTaskRow(readBotImConnection(record.id)!, 'new-session', [
      { connection: observed, cutoffs: observed.archivedTaskRows! },
    ], { messageId: null, generation: '333333333333' });
    expect(readBotImConnection(record.id)?.archivedTaskRows).toEqual({ rearchived: at, 'new-session': at });
    expect(readBotImConnection(record.id)?.archivedTaskActivity).toEqual({
      rearchived: { messageId: 'message', generation: '222222222222' },
      'new-session': { messageId: null, generation: '333333333333' },
    });
  });

  it.each(['cutoff', 'generation', 'messageId'] as const)('does not overwrite a newer target with a stale %s observation', async (changed) => {
    const at = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(at);
    const record = await addBotImConnectionRecord({ botId: 'bot-a', channel: 'feishu' }, { id: () => 'aaaaaaaaaaaa' });
    const activity = { messageId: 'first', generation: '111111111111' };
    await archiveBotImTaskRow(record, 'target', [], activity);
    const observed = readBotImConnection(record.id)!;
    if (changed === 'cutoff') now.mockReturnValue(at + 1);
    const winningActivity = {
      messageId: changed === 'messageId' ? 'second' : activity.messageId,
      generation: changed === 'generation' ? '222222222222' : activity.generation,
    };
    const winner = await archiveBotImTaskRow(observed, 'target', [], winningActivity);
    expect(winner?.archivedTaskActivity?.target).toEqual(winningActivity);
    const before = fs.readFileSync(file(), 'utf8');
    now.mockReturnValue(at + 2);
    const late = await archiveBotImTaskRow(observed, 'target', [], { messageId: 'stale', generation: '333333333333' });
    expect(late).toEqual(winner);
    expect(fs.readFileSync(file(), 'utf8')).toBe(before);
  });

  it('normalizes only valid activity anchors with a corresponding numeric cutoff', async () => {
    const record = await addBotImConnectionRecord({ botId: 'bot-a', channel: 'feishu' }, { id: () => 'aaaaaaaaaaaa' });
    const document = JSON.parse(fs.readFileSync(file(), 'utf8'));
    const activity = { messageId: 'message', generation: '111111111111' };
    const anchors = {
      valid: activity, empty: { ...activity, messageId: '' }, spaces: { ...activity, messageId: ' ' },
      long: { ...activity, messageId: 'x'.repeat(257) }, wrongType: { ...activity, messageId: 1 },
      badGeneration: { ...activity, generation: 'not-a-nonce' }, missing: { messageId: 'message' },
      nullMessage: { ...activity, messageId: null }, orphan: activity, badCutoff: activity,
    };
    document.connections[record.id].archivedTaskRows = { ...Object.fromEntries(Object.keys(anchors)
      .filter((id) => id !== 'orphan').map((id) => [id, 100])), badCutoff: 'invalid' };
    document.connections[record.id].archivedTaskActivity = anchors;
    fs.writeFileSync(file(), JSON.stringify(document));
    expect(readBotImConnection(record.id)?.archivedTaskActivity).toEqual({
      valid: activity, nullMessage: { ...activity, messageId: null },
    });
    await setBotImConnectionGroupActivation(record.id, '-1001', 'always');
    expect(JSON.parse(fs.readFileSync(file(), 'utf8')).connections[record.id].archivedTaskActivity)
      .toEqual(readBotImConnection(record.id)?.archivedTaskActivity);
  });

  it('cleans activity anchors with matching cutoffs and clears them for legacy archive writes', async () => {
    const record = await addBotImConnectionRecord({ botId: 'bot-a', channel: 'feishu' }, { id: () => 'aaaaaaaaaaaa' });
    const activity = { messageId: null, generation: '111111111111' };
    await archiveBotImTaskRow(record, 'obsolete', [], activity);
    await archiveBotImTaskRow(readBotImConnection(record.id)!, 'dormant', [], activity);
    const observed = readBotImConnection(record.id)!;
    await archiveBotImTaskRow(observed, 'new-session', [
      { connection: observed, cutoffs: { obsolete: observed.archivedTaskRows!.obsolete } },
    ], activity);
    const cleaned = readBotImConnection(record.id)!;
    expect(Object.keys(cleaned.archivedTaskRows!).sort()).toEqual(['dormant', 'new-session']);
    expect(Object.keys(cleaned.archivedTaskActivity!).sort()).toEqual(['dormant', 'new-session']);
    await archiveBotImTaskRow(cleaned, 'dormant');
    expect(readBotImConnection(record.id)?.archivedTaskRows?.dormant).toEqual(expect.any(Number));
    expect(readBotImConnection(record.id)?.archivedTaskActivity).toEqual({ 'new-session': activity });
  });

  it('includes activity anchors in the byte budget and rolls back both maps on rejection', async () => {
    const record = await addBotImConnectionRecord({ botId: 'bot-a', channel: 'feishu' }, { id: () => 'aaaaaaaaaaaa' });
    const document = JSON.parse(fs.readFileSync(file(), 'utf8'));
    const ids = Array.from({ length: 200 }, (_, i) => `existing-${i}`);
    const activity = { messageId: 'x'.repeat(256), generation: '111111111111' };
    document.connections[record.id].archivedTaskRows = Object.fromEntries(ids.map((id) => [id, 1]));
    document.connections[record.id].archivedTaskActivity = Object.fromEntries(ids.map((id) => [id, activity]));
    fs.writeFileSync(file(), JSON.stringify(document, null, 2));
    const observed = readBotImConnection(record.id)!;
    const before = fs.readFileSync(file(), 'utf8');
    expect(Buffer.byteLength(before)).toBeGreaterThan(64 * 1024);
    expect(Buffer.byteLength(JSON.stringify(observed.archivedTaskRows))).toBeLessThan(64 * 1024);
    await expect(archiveBotImTaskRow(observed, 'new-session', [], activity)).rejects.toThrow('ARCHIVE_CAPACITY_REACHED');
    expect(fs.readFileSync(file(), 'utf8')).toBe(before);
    await archiveBotImTaskRow(observed, 'new-session', [
      { connection: observed, cutoffs: Object.fromEntries(ids.slice(0, 80).map((id) => [id, 1])) },
    ], activity);
    const cleaned = readBotImConnection(record.id)!;
    expect(Object.keys(cleaned.archivedTaskRows!)).toHaveLength(121);
    expect(Object.keys(cleaned.archivedTaskActivity!)).toHaveLength(121);
    expect(cleaned.archivedTaskActivity?.[ids[0]]).toBeUndefined();
    expect(cleaned.archivedTaskActivity?.['new-session']).toEqual(activity);
  });

  it('keeps valid prototype-named task ids as ordinary archive entries', async () => {
    const record = await addBotImConnectionRecord({ botId: 'bot-a', channel: 'feishu' }, { id: () => 'aaaaaaaaaaaa' });
    const activity = { messageId: null, generation: '111111111111' };
    await archiveBotImTaskRow(record, '__proto__', [], activity);
    await archiveBotImTaskRow(record, 'constructor', [], activity);
    const archived = readBotImConnection(record.id)?.archivedTaskRows;
    expect(Object.hasOwn(archived ?? {}, '__proto__')).toBe(true);
    expect(archived?.['__proto__']).toEqual(expect.any(Number));
    expect(archived?.constructor).toEqual(expect.any(Number));
    expect(readBotImConnection(record.id)?.archivedTaskActivity?.['__proto__']).toEqual(activity);
    expect(readBotImConnection(record.id)?.archivedTaskActivity?.constructor).toEqual(activity);
  });

  it('does not treat inherited activity fields as anchors for legacy prototype-named rows', async () => {
    const record = await addBotImConnectionRecord({ botId: 'bot-a', channel: 'feishu' }, { id: () => 'aaaaaaaaaaaa' });
    const document = JSON.parse(fs.readFileSync(file(), 'utf8'));
    const activity = { messageId: 'message', generation: '111111111111' };
    document.connections[record.id].archivedTaskRows = Object.fromEntries([
      ['constructor', 1], ['__proto__', 1], ['other', 1],
    ]);
    document.connections[record.id].archivedTaskActivity = { other: activity };
    fs.writeFileSync(file(), JSON.stringify(document));
    const observed = readBotImConnection(record.id)!;
    await archiveBotImTaskRow(observed, 'new-session', [{ connection: observed, cutoffs: { constructor: 1 } }], activity);
    const cleaned = readBotImConnection(record.id)!;
    expect(Object.hasOwn(cleaned.archivedTaskRows!, 'constructor')).toBe(false);
    expect(Object.hasOwn(cleaned.archivedTaskRows!, '__proto__')).toBe(true);
    expect(Object.hasOwn(cleaned.archivedTaskActivity!, '__proto__')).toBe(false);
    await archiveBotImTaskRow(observed, '__proto__', [], activity);
    expect(readBotImConnection(record.id)?.archivedTaskActivity?.['__proto__']).toEqual(activity);
    expect(readBotImConnection(record.id)?.archivedTaskActivity?.other).toEqual(activity);
  });

  it('preserves bot-im-connections.json, blocks writes during transient read errors, and recovers once readable', async () => {
    const saved = await addBotImConnectionRecord(
      { botId: 'bot-a', channel: 'discord' },
      { now: () => 10, id: () => 'a1b2c3d4e5f6' },
    );
    const target = file();
    const before = fs.readFileSync(target, 'utf8');

    h.owner = 'owner-b';
    expect(listBotImConnections()).toEqual([]);
    h.owner = 'owner-a';

    const origReadFileSync = fs.readFileSync.bind(fs);
    let failRead = true;
    const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, opts?: unknown) => {
      if (failRead && p === target) {
        throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
      }
      return origReadFileSync(p, opts as never);
    }) as typeof fs.readFileSync);

    try {
      expect(listBotImConnections()).toEqual([]);
      expect(fs.existsSync(target)).toBe(true);
      expect(origReadFileSync(target, 'utf8')).toBe(before);

      await expect(addBotImConnectionRecord({ botId: 'bot-b', channel: 'telegram' }, { id: () => 'b2c3d4e5f6a1' }))
        .rejects.toThrow(/unreadable/);
      await expect(updateBotImConnectionRecord(saved.id, { botContextId: 'ctx-1' }))
        .rejects.toThrow(/unreadable/);
      await expect(setBotImConnectionGroupActivation(saved.id, '-1001', 'always'))
        .rejects.toThrow(/unreadable/);
      await expect(setBotImConnectionDiscordChannelAccess(saved.id, { channels: [] }))
        .rejects.toThrow(/unreadable/);
      await expect(setBotImConnectionFeishuReplySetting({ id: 'personal', setting: 'reactions', enabled: false }))
        .rejects.toThrow(/unreadable/);
      await expect(removeBotImConnectionRecord(saved.id))
        .rejects.toThrow(/unreadable/);
      expect(origReadFileSync(target, 'utf8')).toBe(before);

      failRead = false;
      expect(listBotImConnections().map((r) => r.id)).toEqual([saved.id]);
      expect(readBotImConnection(saved.id)?.channel).toBe('discord');
    } finally {
      readSpy.mockRestore();
    }
  });

  it('refuses to skip delegated iMessage group cleanup while bot-im-connections.json is unreadable and cleans up once readable', async () => {
    await expect(removeDelegatedIMessageGroups('bot-guest')).resolves.toBeUndefined();
    const record = await addBotImConnectionRecord(
      { botId: 'bot-owner', channel: 'imessage' },
      { now: () => 10, id: () => 'a1b2c3d4e5f6' },
    );
    const target = file();
    const doc = JSON.parse(fs.readFileSync(target, 'utf8'));
    const chat = 'iMessage;+;chat123';
    doc.connections[record.id].iMessageGroupRoutes = {
      [chat]: { botId: 'bot-guest', revision: '111111111111', authorization: 'a'.repeat(64), replyMode: 'always' },
    };
    fs.writeFileSync(target, JSON.stringify(doc, null, 2), 'utf8');
    const before = fs.readFileSync(target, 'utf8');

    h.owner = 'owner-b';
    expect(listBotImConnections()).toEqual([]);
    h.owner = 'owner-a';

    const origRead = fs.readFileSync.bind(fs);
    let failRead = true;
    const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, opts?: unknown) => {
      if (failRead && p === target) {
        throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
      }
      return origRead(p, opts as never);
    }) as typeof fs.readFileSync);

    try {
      await expect(removeDelegatedIMessageGroups('bot-guest')).rejects.toThrow(/unreadable/);
      expect(origRead(target, 'utf8')).toBe(before);

      failRead = false;
      await removeDelegatedIMessageGroups('bot-guest');
      expect(readBotImConnection(record.id)?.iMessageGroupRoutes).toBeUndefined();
    } finally {
      readSpy.mockRestore();
    }
  });

  it('does not skip delegated group cleanup when the file turns unreadable right after the check', async () => {
    const record = await addBotImConnectionRecord(
      { botId: 'bot-owner', channel: 'imessage' },
      { now: () => 10, id: () => 'a1b2c3d4e5f6' },
    );
    const target = file();
    const doc = JSON.parse(fs.readFileSync(target, 'utf8'));
    doc.connections[record.id].iMessageGroupRoutes = {
      'iMessage;+;chat123': { botId: 'bot-guest', revision: '111111111111', authorization: 'a'.repeat(64), replyMode: 'always' },
    };
    fs.writeFileSync(target, JSON.stringify(doc, null, 2), 'utf8');
    expect(readBotImConnection(record.id)?.iMessageGroupRoutes).toBeDefined();

    const origStat = fs.statSync.bind(fs);
    let calls = 0;
    const statSpy = vi.spyOn(fs, 'statSync').mockImplementation(((p: fs.PathLike, opts?: unknown) => {
      if (p === target && ++calls > 1) throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
      return origStat(p, opts as never);
    }) as typeof fs.statSync);
    try {
      await expect(removeDelegatedIMessageGroups('bot-guest')).rejects.toThrow(/unreadable/);
    } finally {
      statSpy.mockRestore();
    }
    await removeDelegatedIMessageGroups('bot-guest');
    expect(readBotImConnection(record.id)?.iMessageGroupRoutes).toBeUndefined();
  });

  it('keeps corrupt bot-im-connections.json intact, refuses writes, avoids leaking contents in logs, and recovers once repaired', async () => {
    const target = file();
    const secretSentinel = 'bot-secret-sentinel-9f8e7d6c';
    const corrupt = `{"connections": ${secretSentinel}`;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, corrupt, 'utf8');

    expect(listBotImConnections()).toEqual([]);
    expect(fs.readFileSync(target, 'utf8')).toBe(corrupt);
    expect(fs.readdirSync(path.dirname(target))).toEqual(['bot-im-connections.json']);
    expect(JSON.stringify(h.warn.mock.calls)).not.toContain(secretSentinel);

    const addErr = await addBotImConnectionRecord({ botId: 'bot-a', channel: 'telegram' }, { id: () => 'a1b2c3d4e5f6' })
      .catch((error: unknown) => String(error));
    expect(addErr).toMatch(/unreadable/);
    expect(addErr).not.toContain(secretSentinel);
    await expect(updateBotImConnectionRecord('a1b2c3d4e5f6', { botContextId: 'ctx-1' }))
      .rejects.toThrow(/unreadable/);
    await expect(removeBotImConnectionRecord('a1b2c3d4e5f6'))
      .rejects.toThrow(/unreadable/);
    await expect(removeDelegatedIMessageGroups('bot-a')).resolves.toBeUndefined();
    expect(fs.readFileSync(target, 'utf8')).toBe(corrupt);

    fs.writeFileSync(
      target,
      JSON.stringify({
        connections: {
          a1b2c3d4e5f6: { botId: 'bot-a', channel: 'telegram', createdAt: 10, botContextId: null },
        },
      }),
      'utf8',
    );
    expect(listBotImConnections().map((r) => r.id)).toEqual(['a1b2c3d4e5f6']);
  });
});
