import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/api/client';
import { createChatServerClient, type ChatActor, type ChatMessage } from '@/chat/chatServerClient';
import {
  CLOUD_SWITCH_TIMEOUT_MS, cloudActorForRow, cloudCompanionMessages, cloudSwitchAfterSetHome, cloudSwitchCandidates,
  cloudSwitchTick, cloudCompanionRows, cloudHomeTargets, type CloudSwitchState,
} from '@/chat/cloudCompanion';
import {
  dedupeMigratedTeammateRows,
  evaluateCompanionHomeMove,
  mergeCompanionHomeRows,
  resolveCompanionHomeTarget,
} from '@/session/companionHomeResolution';
import type { HostedRemoteCollectionItem } from '@/device-link/remoteResources';
import { recordRemoteCollectionReply } from '@/device-link/remoteResourceAvailability';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const row = (botId: string, deviceId: string, kind = 'bot'): HostedRemoteCollectionItem => ({
  key: `${deviceId}:${botId}`, host: { deviceId, deviceName: `Mac ${deviceId}` },
  item: { ref: { collectionId: 'teammates', kind, id: botId }, revision: '1', display: { title: botId }, links: [] },
}) as HostedRemoteCollectionItem;
const actor = (n: number, externalId: string, homeDeviceId: string | null, kind = 'bot'): ChatActor =>
  ({ id: id(n), kind, externalId, name: externalId, avatar: null, homeDeviceId });

describe('cloud companion rows', () => {
  it('keeps the cloud picture available when its main computer cannot list the companion', () => {
    const avatar = 'https://avatars.example.invalid/cloud.png';
    const rows = cloudCompanionRows([], [{ ...actor(1, 'Sora', 'host'), avatar }]);
    expect(rows[0].item.display.avatar).toEqual({ kind: 'image', value: avatar, fallbackText: 'S' });
  });

  it('prefers live companion rows by host and keeps disk-only rows in order', () => {
    const current = row('bot', 'a');
    const stale = { ...current, item: { ...current.item, revision: 'old' } };
    const live = [current, row('other', 'b')];
    const disk = [row('bot', 'b'), stale, row('third', 'a')];
    expect(mergeCompanionHomeRows(live, disk)).toEqual([...live, disk[0], disk[2]]);
    expect(mergeCompanionHomeRows([], disk)).toBe(disk);
    expect(mergeCompanionHomeRows(live, [])).toBe(live);
    expect(mergeCompanionHomeRows(live, [stale])).toBe(live);
  });

  it('matches a row only to the actor whose main computer is that row\'s computer', () => {
    const actors = [actor(1, 'cindy', 'mac-a'), actor(2, 'lizi', null), actor(3, 'human-x', 'mac-a', 'human')];
    expect(cloudActorForRow(actors, row('cindy', 'mac-a'))?.id).toBe(id(1));
    expect(cloudActorForRow(actors, row('cindy', 'mac-b'))).toBeNull();
    expect(cloudActorForRow(actors, row('lizi', 'mac-a'))).toBeNull();
    expect(cloudActorForRow(actors, row('human-x', 'mac-a'))).toBeNull();
    expect(cloudActorForRow(actors, row('cindy', 'mac-a', 'bot-group'))).toBeNull();
  });

  it('lists each companion once, under its main computer, adding a row for an unlisted main computer', () => {
    const items = [row('cindy', 'mac-a'), row('cindy', 'mac-b'), row('dash', 'mac-b'), row('lizi', 'mac-a'), row('ada', 'mac-a')];
    const actors = [actor(1, 'cindy', 'mac-b'), actor(2, 'dash', 'mac-a'), actor(3, 'lizi', 'mac-c'), actor(4, 'ada', null),
      { ...actor(5, 'mia', 'mac-c'), avatar: '🦊' }];
    const rows = cloudCompanionRows(items, actors, new Map([['mac-a', 'Studio']]));
    expect(rows.map(item => `${item.host.deviceId}:${item.item.ref.id}`))
      .toEqual(['mac-b:cindy', 'mac-a:ada', 'mac-a:dash', 'mac-c:lizi', 'mac-c:mia']);
    expect(rows.find(item => item.item.ref.id === 'dash')?.host.deviceName).toBe('Studio');
    const mia = rows.find(item => item.item.ref.id === 'mia')!;
    expect(mia.host).toEqual({ deviceId: 'mac-c', deviceName: 'Unnamed computer' });
    expect(mia.item.display).toMatchObject({ title: 'mia', avatar: { kind: 'emoji', value: '🦊' } });
    expect(cloudActorForRow(actors, mia)?.id).toBe(id(5));
    expect(cloudCompanionRows(items, []).map(item => item.key)).toEqual(items.map(item => item.key));
  });

  it('hides cached copies of retired cloud companions and keeps other rows', () => {
    const items = [row('retired', 'mac-a'), row('retired', 'mac-b'), row('local', 'mac-a'), row('retired', 'mac-a', 'bot-group')];
    const retired = new Set(['retired']);
    expect(cloudCompanionRows(items, [], undefined, retired)).toEqual(items.slice(2));
    expect(cloudCompanionRows(items, [actor(1, 'retired', 'mac-b')], undefined, retired)).toEqual(items.slice(1));
  });

  it('offers online controllable computers except the current main computer and phones', () => {
    const device = (deviceId: string, canOpen: boolean, platform: string | null = 'darwin') =>
      ({ canOpen, device: { deviceId, name: `Name ${deviceId}`, platform } });
    expect(cloudSwitchCandidates([device('home', true), device('b', true), device('c', false), device('phone', true, 'ios'), device('w', true, 'win32')], 'home'))
      .toEqual([{ deviceId: 'b', name: 'Name b' }, { deviceId: 'w', name: 'Name w' }]);
  });

  it('projects the 1:1 room oldest first with the companion and owner sides', () => {
    const message = (n: number, authorId: string, text: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
      id: id(n), seq: String(n), authorId, author: { kind: authorId === id(1) ? 'bot' : 'human', name: '' }, createdAt: '2026-10-13T00:00:00Z',
      deleted: false, threadRootId: null, content: [{ type: 'text', text }], ...extra });
    const view = cloudCompanionMessages([
      message(12, id(1), 'reply'), message(11, id(9), 'hello'), message(11, id(9), 'hello'),
      message(13, id(9), 'gone', { deleted: true }), message(14, id(9), 'notice', { origin: 'system' }), message(15, id(1), '  '),
    ], id(1));
    expect(view.map(item => [item.text, item.fromCompanion])).toEqual([['hello', false], ['reply', true]]);
  });
  it('keeps attachments beside the text: attachment-only messages stay, captions are not repeated as text, unknown blocks stay out', () => {
    const base = { authorId: id(1), author: { kind: 'bot', name: '' }, createdAt: '2026-10-13T00:00:00Z', deleted: false, threadRootId: null };
    const view = cloudCompanionMessages([
      { ...base, id: id(10), seq: '10', content: [{ type: 'media', mediaId: id(40), caption: 'report.docx' }] },
      { ...base, id: id(11), seq: '11', authorId: id(9), content: [{ type: 'text', text: '〔来自飞书〕\nlook' }, { type: 'media', mediaId: id(41), caption: 'a.png' },
        { type: 'media', mediaId: id(42) }, { type: 'media', caption: 'no-id.png' }, { type: 'widget' }] },
      { ...base, id: id(12), seq: '12', content: [{ type: 'widget' }] },
      { ...base, id: id(13), seq: '13', deleted: true, content: [{ type: 'media', mediaId: id(43), caption: 'gone.png' }] },
    ], id(1));
    expect(view.map(item => ({ id: item.id, text: item.text, names: item.attachments.map(attachment => [attachment.id, attachment.name]) }))).toEqual([
      { id: id(10), text: '', names: [[id(40), 'report.docx']] },
      { id: id(11), text: '〔来自飞书〕\nlook', names: [[id(41), 'a.png'], [id(42), expect.any(String)]] },
    ]);
  });
  it('drops private-protocol image links from the companion\'s reply and keeps everything else', () => {
    const base = { author: { kind: 'bot', name: '' }, createdAt: '2026-10-13T00:00:00Z', deleted: false, threadRootId: null };
    const reply = (n: number, text: string, authorId = id(1)): ChatMessage => ({ ...base, id: id(n), seq: String(n), authorId, content: [{ type: 'text', text }] });
    const hash = 'a'.repeat(64);
    const view = cloudCompanionMessages([
      reply(1, `Here is the frog.\n\n![绿色小青蛙](cindy-media://blobs/${hash}.png)\n\nEnjoy`),
      reply(2, `![x](cindy-media://blobs/${hash}.png)`),
      reply(3, `![web](https://example.com/a.png) [link](cindy-media://x) \`![c](cindy-media://y)\`\n\n\`\`\`\n![d](xdt-image://s/f.png)\n\`\`\``),
      reply(4, `![mine](cindy-media://blobs/${hash}.png)`, id(9)),
    ], id(1));
    expect(view.map(item => item.text)).toEqual([
      'Here is the frog.\n\nEnjoy',
      `![web](https://example.com/a.png) [link](cindy-media://x) \`![c](cindy-media://y)\`\n\n\`\`\`\n![d](xdt-image://s/f.png)\n\`\`\``,
      `![mine](cindy-media://blobs/${hash}.png)`,
    ]);
  });
  it('orders tied cloud messages beyond safe integers after replacing duplicate IDs, without mutating the source', () => {
    const base = { authorId: id(1), author: { kind: 'bot', name: '' }, createdAt: '2026-10-13T00:00:00Z', deleted: false, threadRootId: null };
    const entry = (n: number, seq: string, text: string): ChatMessage => ({
      ...base, id: id(n), seq, content: [{ type: 'text', text }],
    });
    const messages = [
      entry(1, '9007199254740993', 'older copy'),
      entry(2, '9007199254740992', 'first'),
      entry(1, '9007199254740993', 'updated'),
      entry(3, '9007199254740994', 'removed'),
      { ...entry(3, '9007199254740994', 'removed'), deleted: true },
    ].map(message => Object.freeze(message));
    expect(cloudCompanionMessages(Object.freeze(messages), id(1)).map(item => item.text)).toEqual(['first', 'updated']);
  });

  it('orders by message time, so older history uploaded later still appears first', () => {
    const at = (n: number, time: string): ChatMessage => ({ id: id(n), seq: String(n), authorId: id(9), author: { kind: 'human', name: '' },
      createdAt: time, deleted: false, threadRootId: null, content: [{ type: 'text', text: `m${n}` }] });
    const view = cloudCompanionMessages([at(20, '2026-10-14T00:00:00Z'), at(30, '2026-09-01T00:00:00Z')], id(1));
    expect(view.map(item => item.text)).toEqual(['m30', 'm20']);
  });

  it('offers the computers the main computer names, never itself or this phone; an older one too', () => {
    const targets = [{ deviceId: 'home', online: true }, { deviceId: 'phone', online: true }, { deviceId: 'mac', online: true }, { deviceId: 'off', online: false },
      { deviceId: 'old', online: true, outdated: true }];
    expect(cloudHomeTargets(targets, 'home', 'phone').map(target => target.deviceId)).toEqual(['mac', 'old']);
  });
});

describe('switching the main computer', () => {
  const target = { deviceId: 'mac-b', name: 'Studio' };

  it('waits after a successful compare-and-set and reports a conflict with the winning computer', () => {
    expect(cloudSwitchAfterSetHome(target, { ok: true, homeDeviceId: 'mac-b' }, 5)).toEqual({ phase: 'waiting', target, since: 5 });
    expect(cloudSwitchAfterSetHome(target, { ok: false, homeDeviceId: 'mac-c' }, 5)).toEqual({ phase: 'conflict', homeDeviceId: 'mac-c' });
    expect(cloudSwitchAfterSetHome(target, { ok: false, homeDeviceId: 'mac-b' }, 5).phase).toBe('waiting');
  });

  it('opens the companion once the new computer lists it in a fresh read, and times out otherwise', () => {
    const waiting: CloudSwitchState = { phase: 'waiting', target, since: 1000 };
    const others = [row('cindy', 'mac-a'), row('dash', 'mac-b')];
    const fresh = () => true;
    expect(cloudSwitchTick(waiting, others, 'cindy', 1000 + CLOUD_SWITCH_TIMEOUT_MS - 1, fresh)).toEqual({ state: waiting, arrived: null });
    expect(cloudSwitchTick(waiting, others, 'cindy', 1000 + CLOUD_SWITCH_TIMEOUT_MS, fresh)).toEqual({ state: { phase: 'timeout', target }, arrived: null });
    const arrived = row('cindy', 'mac-b');
    expect(cloudSwitchTick(waiting, [...others, arrived], 'cindy', 2000, () => false)).toEqual({ state: waiting, arrived: null });
    expect(cloudSwitchTick(waiting, [...others, arrived], 'cindy', 2000, fresh)).toEqual({ state: { phase: 'idle' }, arrived });
    const idle: CloudSwitchState = { phase: 'idle' };
    expect(cloudSwitchTick(idle, [arrived], 'cindy', 2000, fresh)).toEqual({ state: idle, arrived: null });
  });
});

describe('Chat Server client for companions', () => {
  it('reads the capability only from a human /me and keeps valid actors', async () => {
    const request = vi.fn(async (path: string): Promise<unknown> => path === '/me'
      ? { actor: { id: id(9), kind: 'human' }, deviceId: 'phone', capabilities: { companionHome: true } }
      : [{ id: id(1), kind: 'bot', externalId: 'cindy', name: 'Cindy', avatar: null, homeDeviceId: 'mac-a' },
        { id: 'not-an-id', kind: 'bot', externalId: 'x', name: 'X', avatar: null, homeDeviceId: null },
        { id: id(2), kind: 'bot', externalId: 'old', name: 'Old', avatar: null, homeDeviceId: 'mac-a', disabled: true }]);
    const client = createChatServerClient(request as never);
    await expect(client.capabilities()).resolves.toEqual({ companionHome: true });
    await expect(client.actors()).resolves.toEqual([{ id: id(1), kind: 'bot', externalId: 'cindy', name: 'Cindy', avatar: null, homeDeviceId: 'mac-a' }]);
    request.mockResolvedValueOnce({
      actor: { id: id(9), kind: 'human' },
      deviceId: 'phone',
      capabilities: { companionHome: true, companionDeleteDisposition: 1 },
    });
    await expect(client.capabilities()).resolves.toEqual({ companionHome: true, companionDeleteDisposition: true });
    request.mockResolvedValueOnce({ actor: { id: id(9), kind: 'human' } });
    await expect(client.capabilities()).resolves.toEqual({ companionHome: false });
  });

  it('reads the profile snapshot as the companion, and only a complete one counts', async () => {
    const request = vi.fn(async (): Promise<unknown> => [{ key: 'companion.profile.v1',
      value: { name: 'Cindy', description: '', soul: '', systemPrompt: '', user: '' } }]);
    const client = createChatServerClient(request as never);
    await expect(client.hasProfileSnapshot(id(1))).resolves.toBe(true);
    expect(request).toHaveBeenLastCalledWith('/preferences?key=companion.profile.v1', 'GET', undefined, id(1));
    request.mockResolvedValueOnce([{ key: 'companion.memory.v1:a.md', value: { content: 'x' } }]);
    await expect(client.hasProfileSnapshot(id(1))).resolves.toBe(false);
    request.mockResolvedValueOnce([{ key: 'companion.profile.v1', value: null }]);
    await expect(client.hasProfileSnapshot(id(1))).resolves.toBe(false);
    request.mockResolvedValueOnce([{ key: 'companion.profile.v1', value: { name: 'Cindy' } }]);
    await expect(client.hasProfileSnapshot(id(1))).resolves.toBe(false);
  });

  it('finds a profile too large for the preferences in the companion store, and none on an older server', async () => {
    const complete = { name: 'Cindy', description: '', soul: '', systemPrompt: '', user: '' };
    const request = vi.fn(async (path: string): Promise<unknown> => (path.startsWith('/preferences') ? []
      : { key: 'companion.profile.v1', revision: 1, deleted: false, value: complete }));
    const client = createChatServerClient(request as never);
    await expect(client.hasProfileSnapshot(id(1))).resolves.toBe(true);
    expect(request).toHaveBeenLastCalledWith('/companion-store/entry?key=companion.profile.v1', 'GET', undefined, id(1));
    request.mockImplementation(async (path: string) => (path.startsWith('/preferences') ? []
      : { key: 'companion.profile.v1', revision: 1, deleted: false, blob: true }));
    await expect(client.hasProfileSnapshot(id(1))).resolves.toBe(true);
    request.mockImplementation(async (path: string) => {
      if (path.startsWith('/preferences')) return [];
      throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
    });
    await expect(client.hasProfileSnapshot(id(1))).resolves.toBe(false);
    request.mockImplementation(async (path: string) => {
      if (path.startsWith('/preferences')) return [];
      throw Object.assign(new Error('UNAVAILABLE'), { status: 503 });
    });
    await expect(client.hasProfileSnapshot(id(1))).rejects.toThrow('UNAVAILABLE');
  });

  it('sends compare-and-set and returns a typed conflict', async () => {
    const request = vi.fn().mockResolvedValueOnce({ id: id(1), homeDeviceId: 'mac-b' })
      .mockRejectedValueOnce(new ApiError('HOME_DEVICE_CONFLICT', 409, 'conflict', { homeDeviceId: 'mac-c' }))
      .mockRejectedValueOnce(new ApiError('HOME_DEVICE_CONFLICT', 409, 'conflict'))
      .mockRejectedValueOnce(new ApiError('FORBIDDEN', 403, 'no'));
    const client = createChatServerClient(request);
    await expect(client.setHome(id(1), 'mac-b', 'mac-a')).resolves.toEqual({ ok: true, homeDeviceId: 'mac-b' });
    expect(request).toHaveBeenCalledWith(`/actors/${id(1)}`, 'PATCH', { homeDeviceId: 'mac-b', expectedHomeDeviceId: 'mac-a' });
    await expect(client.setHome(id(1), 'mac-b', 'mac-a')).resolves.toEqual({ ok: false, homeDeviceId: 'mac-c' });
    await expect(client.setHome(id(1), 'mac-b', 'mac-a')).resolves.toEqual({ ok: false, homeDeviceId: null });
    await expect(client.setHome(id(1), 'mac-b', 'mac-a')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('resolves the companion room, falling back to the desktop\'s name-keyed operation', async () => {
    const request = vi.fn().mockRejectedValueOnce(new ApiError('OPERATION_CONFLICT', 409, 'conflict'))
      .mockResolvedValueOnce({ id: id(5) });
    const hash = vi.fn(async () => 'abcdef0123456789');
    const client = createChatServerClient(request);
    await expect(client.companionRoom(id(1), ' Cindy ', hash)).resolves.toBe(id(5));
    const body = { kind: 'direct', name: 'Cindy', participants: [id(1)], sourceId: id(1) };
    expect(request.mock.calls).toEqual([
      ['/conversations', 'POST', { operationId: `companion-room:${id(1)}`, ...body }],
      ['/conversations', 'POST', { operationId: `companion-room:${id(1)}:abcdef012345`, ...body }],
    ]);
    expect(hash).toHaveBeenCalledWith('Cindy');
  });

  it('pages the direct room history without the group filter', async () => {
    const page = Array.from({ length: 100 }, (_, n) => ({ id: id(300 - n), seq: String(300 - n) }));
    const request = vi.fn().mockResolvedValueOnce(page).mockResolvedValueOnce([{ id: id(1), seq: '1' }]);
    const client = createChatServerClient(request);
    const first = await client.history(id(5));
    expect(first.before).toBe('201');
    expect(request).toHaveBeenLastCalledWith(`/conversations/${id(5)}/messages?limit=100`);
    await expect(client.history(id(5), first.before)).resolves.toMatchObject({ before: null });
    expect(request).toHaveBeenLastCalledWith(`/conversations/${id(5)}/messages?limit=100&before=201`);
  });

  it('dedupes migrated teammate rows sharing botId and conversation session while keeping independent bots separate', () => {
    const withChat = (botId: string, deviceId: string, sessionId: string, timestamp: number): HostedRemoteCollectionItem => ({
      ...row(botId, deviceId),
      item: {
        ref: { collectionId: 'teammates', kind: 'bot', id: botId },
        revision: '1',
        display: { title: botId, timestamp },
        links: [{ rel: 'conversation', target: { kind: 'session', sessionId } }],
      },
    });
    const rows = dedupeMigratedTeammateRows([
      withChat('bot-moved', 'old-mac', 'sess-shared', 100),
      withChat('bot-moved', 'new-mini', 'sess-shared', 200),
      withChat('cindy-default', 'old-mac', 'sess-a', 100),
      withChat('cindy-default', 'new-mini', 'sess-b', 200),
    ], (host) => host.deviceId === 'new-mini');
    expect(rows.map((item) => `${item.host.deviceId}:${item.item.ref.id}`)).toEqual([
      'new-mini:bot-moved',
      'old-mac:cindy-default',
      'new-mini:cindy-default',
    ]);
  });

  it('resolves migrated companion home from cloud actors or online teammate rows even when opened by sessionId alone', () => {
    const withChat = (botId: string, deviceId: string, sessionId: string, timestamp: number): HostedRemoteCollectionItem => ({
      ...row(botId, deviceId),
      item: {
        ref: { collectionId: 'teammates', kind: 'bot', id: botId },
        revision: '1',
        display: { title: botId, timestamp },
        links: [{ rel: 'conversation', target: { kind: 'session', sessionId } }],
      },
    });
    const staleOld = withChat('bot-1', 'old-mac', 'sess-old', 100);
    const liveNew = withChat('bot-1', 'new-mini', 'sess-new', 200);
    expect(resolveCompanionHomeTarget({
      sessionId: 'sess-old',
      cloudSupported: true,
      cloudActors: [actor(1, 'bot-1', 'new-mini')],
      teammateRows: [staleOld, liveNew],
      isDeviceOnline: (deviceId) => deviceId === 'new-mini',
    })).toEqual({
      deviceId: 'new-mini',
      deviceName: 'Mac new-mini',
      botId: 'bot-1',
      sessionId: 'sess-new',
    });

    const migratedSameSession = withChat('bot-local', 'new-mini', 'sess-same', 200);
    expect(resolveCompanionHomeTarget({
      sessionId: 'sess-same',
      cloudSupported: false,
      cloudActors: [],
      teammateRows: [withChat('bot-local', 'old-mac', 'sess-same', 100), migratedSameSession],
      isDeviceOnline: (deviceId) => deviceId === 'new-mini',
    })).toEqual({
      deviceId: 'new-mini',
      deviceName: 'Mac new-mini',
      botId: 'bot-local',
      sessionId: 'sess-same',
    });
  });

  it('only prefers matching current replies until the next connection, revocation or cloud move', () => {
    const conversation = (deviceId: string, sessionId: string, at: number): HostedRemoteCollectionItem => {
      const entry = row('writer', deviceId);
      entry.item.display.timestamp = at;
      entry.item.links = [{ rel: 'conversation', target: { kind: 'session', sessionId } }];
      return entry;
    };
    const old = conversation('old', 'same', 300);
    const live = conversation('live', 'same', 200);
    const other = conversation('other', 'different', 400);
    recordRemoteCollectionReply([old], 3);
    recordRemoteCollectionReply([live, other], 4);
    const input = {
      sessionId: 'same', cloudSupported: false, cloudActors: [], teammateRows: [old, live, other],
      isDeviceOnline: () => true, connection: { status: 'online', connectionEpoch: 4, getPresenceAvailability: () => true },
    };
    expect(resolveCompanionHomeTarget(input)?.deviceId).toBe('live');
    expect(resolveCompanionHomeTarget({ ...input, isDeviceRevoked: id => id === 'live' })?.deviceId).toBe('old');
    expect(resolveCompanionHomeTarget({ ...input, cloudSupported: true, cloudActors: [actor(1, 'writer', 'other')] }))
      .toMatchObject({ deviceId: 'other', sessionId: 'different' });
    expect(resolveCompanionHomeTarget({ ...input, connection: { ...input.connection, getPresenceAvailability: id => id !== 'live' } })?.deviceId).toBe('old');
    input.connection.connectionEpoch++;
    expect(resolveCompanionHomeTarget(input)?.deviceId).toBe('old');
    const next = conversation('live', 'same', 100);
    recordRemoteCollectionReply([next], 5);
    expect(resolveCompanionHomeTarget({ ...input, teammateRows: [old, next] })?.deviceId).toBe('live');
    expect(resolveCompanionHomeTarget({ ...input, teammateRows: [old, { ...next }] })?.deviceId).toBe('old');
  });

  it('preserves a live session when only its listed alias is stale', () => {
    expect(evaluateCompanionHomeMove({
      linkedDeviceId: 'current',
      listedDeviceId: 'current',
      listedCanonicalDeviceId: 'retired',
      targetDeviceId: 'current',
      knownOnTarget: true,
      canonicalizeDeviceId: id => id ?? null,
    })).toEqual({ movedAcrossDevices: false, canonicalOriginDeviceId: 'current' });
  });

  it('canonicalizes the origin device before deciding that a companion moved across computers', () => {
    expect(evaluateCompanionHomeMove({
      linkedDeviceId: 'retired-mac',
      listedDeviceId: 'retired-mac',
      listedCanonicalDeviceId: 'relinked-mac',
      targetDeviceId: 'relinked-mac',
      knownOnTarget: false,
      canonicalizeDeviceId: (deviceId) => (deviceId === 'retired-mac' ? 'relinked-mac' : deviceId ?? null),
    })).toEqual({
      movedAcrossDevices: false,
      canonicalOriginDeviceId: 'relinked-mac',
    });

    expect(evaluateCompanionHomeMove({
      linkedDeviceId: 'retired-mac',
      targetDeviceId: 'relinked-mac',
      knownOnTarget: false,
      canonicalizeDeviceId: (deviceId) => (deviceId === 'retired-mac' ? 'relinked-mac' : deviceId ?? null),
    })).toEqual({
      movedAcrossDevices: false,
      canonicalOriginDeviceId: 'relinked-mac',
    });

    expect(evaluateCompanionHomeMove({
      linkedDeviceId: 'old-mac',
      listedDeviceId: 'new-mini',
      listedCanonicalDeviceId: 'new-mini',
      targetDeviceId: 'new-mini',
      knownOnTarget: false,
      canonicalizeDeviceId: (deviceId) => deviceId ?? null,
    })).toEqual({
      movedAcrossDevices: true,
      canonicalOriginDeviceId: 'old-mac',
    });
  });
});
