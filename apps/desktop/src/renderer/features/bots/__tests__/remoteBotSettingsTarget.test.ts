import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BOT_MEMORY_CHANGED } from '../../../../shared/botMemory';
import type { BotSettingsOp } from '../../../../shared/botRemoteSettings';
import { extractIpcError } from '../../../utils/ipcError';

const host = vi.hoisted(() => ({ invoke: vi.fn(), deleteWallpaper: vi.fn() }));
vi.mock('../useRemoteBots', () => ({ useRemoteBots: () => [] }));
vi.mock('@/hooks/useAvailableAgents', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/hooks/useAvailableAgents')>()), useAvailableAgents: () => ({ availableVendors: new Set(), loaded: false }) }));

import { createRemoteBotSettingsTarget, remoteBotSettingsPages } from '../remoteBotSettingsTarget';

const profile = (patch: Record<string, unknown> = {}) => ({
  id: 'bot-1', name: 'Sora', description: '', identitySource: 'old soul', userContextSource: '', avatar: '🙂', avatarColor: 'teal',
  status: 'active', skills: [], currentVersion: 1, createdAt: 1, sessions: [],
  capabilities: { harness: 'pi', model: 'm', modelChain: [{ harness: 'pi', model: 'm', providerId: null, effort: '', fastMode: false }], memory: true, permissions: 'ask' },
  ...patch,
});
const ok = (value: unknown) => ({ result: { ok: true, value }, effects: [] });
const refused = (code: string, message: string) => ({ result: { ok: false, code, message }, effects: [] });
const sent = (call = 0) => host.invoke.mock.calls[call][2][0] as { input: { op: BotSettingsOp; args?: Record<string, unknown> }; resourceRef?: { id: string } };
const ALL_OPS = ['caps', 'profile.get', 'profile.update', 'profile.chooseAvatar', 'profile.retryInvitation', 'lifecycle.run', 'models.default',
  'memory.list', 'memory.read', 'memory.update', 'memory.delete', 'capabilities.catalog', 'history.search',
  'voice.models', 'voice.voices', 'voice.preference', 'voice.setPreference',
  'channels.im.list', 'channels.im.remove', 'channels.wechat.get', 'channels.x.get'] as BotSettingsOp[];

function create(ops: BotSettingsOp[] = ALL_OPS) {
  return createRemoteBotSettingsTarget({ deviceId: 'mac', deviceName: 'Studio', botId: 'bot-1', ops: new Set(ops), online: () => true });
}

beforeEach(() => {
  host.invoke.mockReset();
  host.deleteWallpaper.mockReset().mockResolvedValue({});
  vi.stubGlobal('window', { electronAPI: {
    deviceLink: { invoke: host.invoke },
    companionWallpapers: { deleteEntry: host.deleteWallpaper },
  } });
});
afterEach(() => vi.unstubAllGlobals());

it('offers repository recovery only on supporting hosts and sends explicit retry', async () => {
  expect(create().target.projectRepository).toBeUndefined();
  const { target } = create([...ALL_OPS, 'project.repository', 'project.retryRepository']);
  expect(target.pages.has('advanced')).toBe(true);
  host.invoke.mockResolvedValue(ok('ready'));
  expect(await target.projectRepository!('bot-1', true)).toBe('ready');
  expect(sent()).toMatchObject({ input: { op: 'project.retryRepository' }, resourceRef: { id: 'bot-1' } });
  expect(host.invoke.mock.calls[0][0]).toBe('mac');
});

it('applies the host profile after an autosave and sends only what changed', async () => {
  const { target, profiles } = create();
  host.invoke.mockResolvedValueOnce(ok({ profile: profile() }));
  await profiles.load();
  host.invoke.mockResolvedValueOnce(ok({ profile: profile({ description: 'Designer', avatar: '🙂' }) }));
  const next = await target.profile.update('bot-1', { description: 'Designer', capabilities: { memory: false } });
  expect(sent(1)).toMatchObject({ resourceRef: { id: 'bot-1' }, input: { op: 'profile.update', args: { patch: { description: 'Designer', capabilities: { memory: false } } } } });
  expect(next.description).toBe('Designer');
  expect(profiles.get()?.description).toBe('Designer');
});

it('accepts a same-model choice once through a host that declares the operation', async () => {
  const { target, profiles } = create([...ALL_OPS, 'profile.acceptModelSelection']);
  host.invoke.mockResolvedValueOnce(ok({ profile: profile() }));
  await profiles.load();
  host.invoke.mockResolvedValueOnce(ok({ profile: profile({ currentVersion: 2 }) }));
  await target.profile.update('bot-1', { acceptModelSelection: true });
  expect(sent(1).input).toEqual({ v: 1, op: 'profile.acceptModelSelection', args: { patch: {}, expectedVersion: 1 } });
  expect(profiles.get()).not.toHaveProperty('acceptModelSelection');
});

it('recovers a version conflict before draining the requested refresh', async () => {
  const { target, profiles } = create([...ALL_OPS, 'profile.acceptModelSelection']);
  host.invoke.mockResolvedValueOnce(ok({ profile: profile() }));
  await profiles.load();
  let finish!: (result: unknown) => void;
  host.invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const saving = target.profile.update('bot-1', { acceptModelSelection: true });
  const refreshing = profiles.refresh();
  expect(host.invoke).toHaveBeenCalledTimes(2);
  expect(profiles.get()?.currentVersion).toBe(1);
  host.invoke.mockResolvedValueOnce(ok({ profile: profile({ currentVersion: 2 }) }))
    .mockResolvedValueOnce(ok({ profile: profile({ currentVersion: 3 }) }));
  finish(refused('PRECONDITION_FAILED', 'Profile changed'));
  await expect(saving).rejects.toSatisfy(error => extractIpcError(error)?.code === 'PRECONDITION_FAILED');
  expect(sent(2).input.op).toBe('profile.get');
  await expect(refreshing).resolves.toMatchObject({ currentVersion: 3 });
  expect(sent(3).input.op).toBe('profile.get');
  expect(profiles.get()?.currentVersion).toBe(3);
  host.invoke.mockResolvedValueOnce(ok({ profile: profile({ currentVersion: 4 }) }));
  await target.profile.update('bot-1', { acceptModelSelection: true });
  expect(sent(4).input).toMatchObject({ op: 'profile.acceptModelSelection', args: { expectedVersion: 3 } });
});

it('keeps actual model changes usable on older hosts but refuses unsupported same-model acceptance', async () => {
  const { target, profiles } = create();
  host.invoke.mockResolvedValueOnce(ok({ profile: profile() }));
  await profiles.load();
  await expect(target.profile.update('bot-1', { acceptModelSelection: true }))
    .rejects.toSatisfy(error => extractIpcError(error)?.code === 'UNSUPPORTED_CAPABILITY');
  expect(host.invoke).toHaveBeenCalledTimes(1);
  const chain = [{ harness: 'pi' as const, model: 'changed', providerId: null, effort: '', fastMode: false }];
  host.invoke.mockResolvedValueOnce(ok({ profile: profile({ currentVersion: 2 }) }));
  await target.profile.update('bot-1', { acceptModelSelection: true, capabilities: { modelChain: chain, modelChainOverride: chain } });
  expect(sent(1).input.op).toBe('profile.update');
  expect(sent(1).input.args?.patch).not.toHaveProperty('acceptModelSelection');
});

it.each([false, true])('saves model locations and restores defaults on old hosts (accept selection: %s)', async (acceptsSelection) => {
  const { target, profiles } = create(acceptsSelection ? [...ALL_OPS, 'profile.acceptModelSelection'] : ALL_OPS);
  const local = { harness: 'pi' as const, model: 'm', providerId: null, effort: '', fastMode: false };
  const remote = { ...local, agentDeviceId: 'share:one' };
  let saved = profile({ capabilities: { ...local, modelChain: [remote], modelChainOverride: [remote] } });
  host.invoke.mockImplementation(async (_device, _channel, requests) => {
    const { op, args } = requests[0].input;
    if (op === 'profile.get') return ok({ profile: saved });
    const capabilities = args.patch.capabilities;
    if ('agentDeviceId' in capabilities) return refused('INVALID_PARAMS', 'capabilities has an unsupported field');
    saved = profile({ currentVersion: saved.currentVersion + 1, capabilities });
    return ok({ profile: saved });
  });
  await profiles.load();
  for (const [chain, override, location, expectedChain, expectedOverride] of [
    [[local], null, null, [local], null],
    [[remote], [remote], 'share:one', [remote], [remote]],
    [[local, remote], [local, remote], null, [local], [local]],
  ] as const) {
    await target.profile.update('bot-1', { acceptModelSelection: true, capabilities: {
      ...local, agentDeviceId: location, modelChain: [...chain],
      modelChainOverride: override === null ? null : [...override], modelOverride: null,
    } });
    const request = sent(host.invoke.mock.calls.length - 1).input;
    expect(request.op).toBe(acceptsSelection ? 'profile.acceptModelSelection' : 'profile.update');
    expect(request.args?.patch).toMatchObject({ capabilities: { modelChain: chain, modelChainOverride: override } });
    expect((request.args?.patch as { capabilities: object }).capabilities).not.toHaveProperty('agentDeviceId');
    await profiles.refresh();
    expect(profiles.get()?.capabilities.modelChain).toEqual(expectedChain);
    expect(profiles.get()?.capabilities.modelChainOverride).toEqual(expectedOverride);
  }
});

it('rolls an optimistic write back and rejects with the host error when the host refuses it', async () => {
  const { target, profiles } = create();
  host.invoke.mockResolvedValueOnce(ok({ profile: profile() }));
  await profiles.load();
  host.invoke.mockResolvedValueOnce(refused('INVALID_PARAMS', 'Model route unavailable'));
  const write = target.profile.update('bot-1', { name: 'Renamed' });
  expect(profiles.get()?.name).toBe('Renamed');
  await expect(write).rejects.toSatisfy((error) => extractIpcError(error)?.code === 'INVALID_PARAMS');
  expect(profiles.get()?.name).toBe('Sora');
});

it('ignores a read that was overtaken by a write', async () => {
  const { target, profiles } = create();
  host.invoke.mockResolvedValueOnce(ok({ profile: profile() }));
  await profiles.load();
  let release!: (value: unknown) => void;
  host.invoke.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
  const stale = profiles.refresh();
  host.invoke.mockResolvedValueOnce(ok({ profile: profile({ name: 'Renamed' }) }));
  await target.profile.update('bot-1', { name: 'Renamed' });
  release(ok({ profile: profile() }));
  await stale;
  expect(profiles.get()?.name).toBe('Renamed');
});

it('combines refresh requests into one read after the last pending save', async () => {
  const { target, profiles } = create();
  host.invoke.mockResolvedValueOnce(ok({ profile: profile() }));
  await profiles.load();
  const firstWrite = Promise.withResolvers<ReturnType<typeof ok>>();
  const secondWrite = Promise.withResolvers<ReturnType<typeof ok>>();
  const read = Promise.withResolvers<ReturnType<typeof ok>>();
  host.invoke.mockReturnValueOnce(firstWrite.promise).mockReturnValueOnce(secondWrite.promise).mockReturnValueOnce(read.promise);
  const versions: Array<number | undefined> = [];
  const unsubscribe = profiles.subscribe(() => versions.push(profiles.get()?.currentVersion));
  const firstSave = target.profile.update('bot-1', { name: 'First local edit' });
  const firstRefresh = profiles.refresh();
  const secondSave = target.profile.update('bot-1', { name: 'Second local edit' });
  const secondRefresh = profiles.refresh();
  expect(host.invoke).toHaveBeenCalledTimes(3);

  secondWrite.resolve(ok({ profile: profile({ name: 'Second local edit', currentVersion: 3 }) }));
  await secondSave;
  expect(host.invoke).toHaveBeenCalledTimes(3);
  firstWrite.resolve(ok({ profile: profile({ name: 'First local edit', currentVersion: 2 }) }));
  await firstSave;
  await vi.waitFor(() => expect(host.invoke).toHaveBeenCalledTimes(4));
  expect(sent(3).input.op).toBe('profile.get');
  expect(profiles.get()).toMatchObject({ name: 'Second local edit', currentVersion: 3 });

  const recovered = { name: 'Changed on host', currentVersion: 4 };
  read.resolve(ok({ profile: profile(recovered) }));
  await expect(firstRefresh).resolves.toMatchObject(recovered);
  await expect(secondRefresh).resolves.toMatchObject(recovered);
  expect(profiles.get()).toMatchObject(recovered);
  expect(versions.at(-1)).toBe(4);
  expect(host.invoke).toHaveBeenCalledTimes(4);
  unsubscribe();
});

it('retries a deferred read that was overtaken by a newer save', async () => {
  const { target, profiles } = create();
  host.invoke.mockResolvedValueOnce(ok({ profile: profile() }));
  await profiles.load();
  const firstWrite = Promise.withResolvers<ReturnType<typeof ok>>();
  const olderRead = Promise.withResolvers<ReturnType<typeof ok>>();
  const newerWrite = Promise.withResolvers<ReturnType<typeof ok>>();
  const latest = { name: 'Latest host edit', currentVersion: 4 };
  host.invoke.mockReturnValueOnce(firstWrite.promise).mockReturnValueOnce(olderRead.promise)
    .mockReturnValueOnce(newerWrite.promise).mockResolvedValueOnce(ok({ profile: profile(latest) }));

  const firstSave = target.profile.update('bot-1', { name: 'First local edit' });
  const refreshing = profiles.refresh();
  firstWrite.resolve(ok({ profile: profile({ name: 'First local edit', currentVersion: 2 }) }));
  await firstSave;
  await vi.waitFor(() => expect(host.invoke).toHaveBeenCalledTimes(3));
  expect(sent(2).input.op).toBe('profile.get');

  const newerSave = target.profile.update('bot-1', { name: 'Newer local edit' });
  newerWrite.resolve(ok({ profile: profile({ name: 'Newer local edit', currentVersion: 3 }) }));
  await newerSave;
  olderRead.resolve(ok({ profile: profile({ name: 'Stale read', currentVersion: 2 }) }));

  await expect(refreshing).resolves.toMatchObject(latest);
  expect(profiles.get()).toMatchObject(latest);
  expect(host.invoke).toHaveBeenCalledTimes(5);
  expect(sent(4).input.op).toBe('profile.get');
});

function stubAvatarEncoding() {
  vi.stubGlobal('Image', class { async decode() {} });
  vi.stubGlobal('document', { createElement: () => ({
    getContext: () => ({ drawImage() {} }),
    toDataURL: () => 'data:image/jpeg;base64,YWJj',
  }) });
}

it.each(['portrait', 'black cat'])('uses the host version after replacing a cloud fallback with %s', async kind => {
  stubAvatarEncoding();
  const { target, profiles } = create([...ALL_OPS, 'profile.acceptModelSelection']);
  const original = profile();
  const avatar = kind === 'portrait' ? 'cindy-media://blobs/' + 'c'.repeat(64) + '.png' : 'cindy://avatar/live/blackcat';
  const updated = profile({ currentVersion: 2, avatar, identitySource: 'Host identity' });
  host.invoke.mockResolvedValueOnce(ok({ profile: original })).mockResolvedValue(ok({ profile: updated }));
  await profiles.load();
  const saved = kind === 'portrait' ? await target.profile.chooseAvatar('bot-1', 'YWJj')
    : await target.profile.update('bot-1', { avatar });
  const cached = profiles.get();
  await target.profile.update('bot-1', { acceptModelSelection: true });
  expect(sent(2).input).toMatchObject({ op: 'profile.acceptModelSelection', args: { expectedVersion: 2 } });
  const snapshot = { currentVersion: 2, avatar, identitySource: updated.identitySource };
  expect(saved).toMatchObject(snapshot);
  expect(cached).toMatchObject(snapshot);
});

it('accepts same-version host details when the avatar save was uncontested', async () => {
  const { target, profiles } = create();
  profiles.adopt({ profile: profile() });
  const snapshot = { currentVersion: 1, avatar: 'cindy://avatar/live/blackcat', description: 'From host' };
  host.invoke.mockResolvedValueOnce(ok({ profile: profile(snapshot) }));
  await expect(target.profile.update('bot-1', { avatar: snapshot.avatar })).resolves.toMatchObject(snapshot);
  expect(profiles.get()).toMatchObject(snapshot);
});

it.each(['avatar first', 'rename first', 'rename failed', 'older avatar last'] as const)(
  'keeps the configuration paired with its version across overlapping avatar and profile saves (%s)', async order => {
    const { target, profiles } = create([...ALL_OPS, 'profile.acceptModelSelection']);
    const avatar = 'cindy://avatar/live/blackcat';
    const olderAvatar = order === 'older avatar last';
    const latest = {
      currentVersion: 3, name: 'Host name', identitySource: 'Latest identity',
      avatar: olderAvatar ? 'cindy-media://blobs/' + 'd'.repeat(64) + '.png' : avatar,
    };
    const older = { currentVersion: 2, name: 'Earlier name', identitySource: 'Earlier identity' };
    const avatarResult = Promise.withResolvers<unknown>();
    const renameResult = Promise.withResolvers<unknown>();
    profiles.adopt({ profile: profile() });
    host.invoke.mockReturnValueOnce(avatarResult.promise).mockReturnValueOnce(renameResult.promise)
      .mockResolvedValue(ok({ profile: profile(latest) }));
    const choosing = target.profile.update('bot-1', { avatar });
    const renaming = target.profile.update('bot-1', { name: 'Local edit' });
    const confirmAvatar = async () => {
      avatarResult.resolve(ok({ profile: profile(olderAvatar ? { ...older, avatar } : latest) }));
      await expect(choosing).resolves.toMatchObject(latest);
    };
    const confirmRename = async () => {
      if (order === 'rename failed') {
        renameResult.resolve(refused('INVALID_PARAMS', 'Rejected'));
        await expect(renaming).rejects.toSatisfy(error => extractIpcError(error)?.code === 'INVALID_PARAMS');
      } else {
        renameResult.resolve(ok({ profile: profile(olderAvatar ? latest : older) }));
        await expect(renaming).resolves.toMatchObject(order === 'rename first' ? older : latest);
      }
    };
    if (order === 'rename first' || olderAvatar) {
      await confirmRename();
      await confirmAvatar();
    } else {
      await confirmAvatar();
      await confirmRename();
    }
    expect(profiles.get()).toMatchObject(latest);
    await target.profile.update('bot-1', { acceptModelSelection: true });
    expect(sent(2).input).toMatchObject({ op: 'profile.acceptModelSelection', args: { expectedVersion: 3 } });
  },
);

it.each(['success', 'failure'] as const)('preserves a confirmed same-version avatar after a delayed profile %s', async (outcome) => {
  stubAvatarEncoding();
  const { target, profiles } = create();
  const original = profile();
  host.invoke.mockResolvedValueOnce(ok({ profile: original }));
  await profiles.load();
  const delayed = Promise.withResolvers<unknown>();
  host.invoke.mockReturnValueOnce(delayed.promise);
  const pending = target.profile.update('bot-1', { name: 'Renamed' });
  const renameResult = outcome === 'success'
    ? expect(pending).resolves.toMatchObject({ name: 'Renamed', description: 'From host', avatar: '🦊', avatarColor: 'blue' })
    : expect(pending).rejects.toSatisfy((error) => extractIpcError(error)?.code === 'INVALID_PARAMS');
  const confirmed = { ...original, avatar: '🦊', avatarColor: 'blue' };
  host.invoke.mockResolvedValueOnce(ok({ profile: confirmed }));
  await target.profile.chooseAvatar('bot-1', 'YWJj');
  delayed.resolve(outcome === 'success'
    ? ok({ profile: { ...original, name: 'Renamed', description: 'From host' } })
    : refused('INVALID_PARAMS', 'Synthetic failure'));
  await renameResult;
  expect(profiles.get()).toMatchObject({
    avatar: confirmed.avatar, avatarColor: confirmed.avatarColor, currentVersion: original.currentVersion,
    ...(outcome === 'success' ? { name: 'Renamed', description: 'From host' } : { name: original.name }),
  });

  const fresh = { ...confirmed, avatar: '🐱', avatarColor: 'violet' };
  host.invoke.mockResolvedValueOnce(ok({ profile: fresh }));
  await profiles.refresh();
  expect(profiles.get()).toMatchObject({ avatar: fresh.avatar, avatarColor: fresh.avatarColor, currentVersion: original.currentVersion });
});

it('sends long personality and user text as separate requests so none exceeds the invoke input limit', async () => {
  const { target, profiles } = create();
  host.invoke.mockResolvedValueOnce(ok({ profile: profile() }));
  await profiles.load();
  host.invoke.mockResolvedValue(ok({ profile: profile() }));
  const long = '字'.repeat(12_000);
  await target.profile.update('bot-1', { identitySource: long, userContextSource: long, avatarColor: 'blue' });
  const patches = host.invoke.mock.calls.slice(1).map((call) => Object.keys((call[2][0] as { input: { args: { patch: object } } }).input.args.patch));
  expect(patches).toEqual([['avatarColor'], ['identitySource'], ['userContextSource']]);
});

it('hands the memory page the same conflict error the local call raises', async () => {
  const { target } = create();
  host.invoke.mockResolvedValueOnce(refused('PRECONDITION_FAILED', BOT_MEMORY_CHANGED));
  const error = await target.memory.update({ botId: 'bot-1', filename: 'user_a.md', title: 't', body: 'b', expectedUpdatedAt: 'x' }).catch((e) => e);
  expect(extractIpcError(error)).toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(extractIpcError(error)?.message).toContain(BOT_MEMORY_CHANGED);
  expect(sent()).toMatchObject({ resourceRef: { id: 'bot-1' }, input: { op: 'memory.update', args: { filename: 'user_a.md', expectedUpdatedAt: 'x' } } });
});

it('builds the capability lists from the host catalog without the fixed baseline toolsets', async () => {
  const { target } = create();
  host.invoke.mockResolvedValueOnce(ok({
    personal: [{ slug: 'brief', name: 'Brief', description: '', updatedAt: '', enabled: false }],
    entries: {
      skill: [{ id: 'review', name: 'review', description: 'Review', available: true, joined: true }],
      mcp: [{ id: 'm1', name: 'Docs', description: 'http', available: false, joined: false }],
      toolset: [{ id: 'memory', name: 'Memory', description: '', available: true, joined: true }, { id: 'browser', name: 'Browser', description: '', available: true, joined: false }],
    },
  }));
  const catalog = await target.capabilities.load({ id: 'bot-1' } as never, [], () => true);
  expect(catalog.skill).toEqual([
    { id: 'personal:brief', name: 'Brief', available: false, personal: true },
    { id: 'review', name: 'review', description: 'Review', available: true },
  ]);
  expect(catalog.mcp).toEqual([{ id: 'm1', name: 'Docs', description: 'http', available: false }]);
  expect(catalog.toolset?.map((item) => item.id)).toEqual(['browser']);
});

it('cleans up the viewing computer’s remote wallpaper key without re-reading the deleted teammate', async () => {
  const { target } = create();
  host.invoke.mockResolvedValueOnce(ok({ botId: 'bot-1', action: 'delete', status: 'deleted', affected: {} }));
  await target.lifecycle.run({ botId: 'bot-1', action: 'delete', confirmName: 'Sora' });
  expect(host.invoke).toHaveBeenCalledTimes(1);
  expect(host.deleteWallpaper).toHaveBeenCalledWith('remote:mac:bot-1');
});

it('preserves the local wallpaper when the remote host refuses to delete the teammate', async () => {
  const { target } = create();
  host.invoke.mockResolvedValueOnce(refused('PRECONDITION_FAILED', 'Name changed'));
  await expect(target.lifecycle.run({ botId: 'bot-1', action: 'delete', confirmName: 'Sora' })).rejects.toThrow();
  expect(host.deleteWallpaper).not.toHaveBeenCalled();
});

it('exposes supportsKeepLocalProject only when host advertises lifecycle.deleteKeepLocalProject and rejects unnegotiated keepLocalProject delete', async () => {
  const legacy = create(ALL_OPS);
  expect(legacy.target.lifecycle.supportsKeepLocalProject).toBe(false);
  await expect(
    legacy.target.lifecycle.run({ botId: 'bot-1', action: 'delete', confirmName: 'Sora', keepLocalProject: true }),
  ).rejects.toSatisfy((error) => extractIpcError(error)?.code === 'UNSUPPORTED_CAPABILITY');
  expect(host.invoke).not.toHaveBeenCalled();

  const capable = create([...ALL_OPS, 'lifecycle.deleteKeepLocalProject']);
  expect(capable.target.lifecycle.supportsKeepLocalProject).toBe(true);
  host.invoke.mockResolvedValueOnce(ok({ botId: 'bot-1', action: 'delete', status: 'deleted', affected: {} }));
  await capable.target.lifecycle.run({ botId: 'bot-1', action: 'delete', confirmName: 'Sora', keepLocalProject: true });
  expect(host.invoke).toHaveBeenCalledTimes(1);
});

it('never takes credentials and leaves browser sign-in and folder choosing to the teammate computer', async () => {
  const { target } = create();
  const im = target.channels.im!;
  expect(target.channels.canEnterCredentials).toBe(false);
  await expect(im.add({ botId: 'bot-1', channel: 'telegram', token: 'secret', ownerUserId: '1' })).rejects.toSatisfy((error) => extractIpcError(error)?.code === 'PRECONDITION_FAILED');
  await expect(target.channels.wechat!.authorize()).rejects.toBeTruthy();
  await expect(target.channels.wechat!.chooseWorkingDirectory()).rejects.toBeTruthy();
  expect(host.invoke).not.toHaveBeenCalled();
  host.invoke.mockResolvedValueOnce(ok({ channelSettings: { version: 1, workingDir: null, workingDirAvailable: true, companionBotId: 'bot-1' } }));
  await expect(target.channels.wechat!.setCompanion('bot-1')).resolves.toMatchObject({ companionBotId: 'bot-1' });
  expect(sent()).toMatchObject({ resourceRef: { id: 'bot-1' }, input: { op: 'channels.wechat.setCompanion', args: { assign: true } } });
});

it('offers only the pages whose operations the host implements', () => {
  expect([...remoteBotSettingsPages(new Set(ALL_OPS))].sort()).toEqual(['capabilities', 'channels', 'history', 'memory', 'model', 'personality', 'profile', 'voice', 'wallpaper']);
  expect([...remoteBotSettingsPages(new Set<BotSettingsOp>(['caps', 'profile.get', 'profile.update']))].sort()).toEqual(['personality', 'profile', 'wallpaper']);
  expect(remoteBotSettingsPages(new Set(ALL_OPS)).has('advanced')).toBe(false);
});

it('starts again from the host profile, not from the old one, when a later part of a split patch fails after an earlier one was saved', async () => {
  const { target, profiles } = create();
  host.invoke.mockResolvedValueOnce(ok({ profile: profile() }));
  await profiles.load();
  const long = '字'.repeat(12_000);
  host.invoke
    .mockResolvedValueOnce(ok({ profile: profile({ avatarColor: 'blue' }) }))
    .mockResolvedValueOnce(ok({ profile: profile({ avatarColor: 'blue', identitySource: long }) }))
    .mockResolvedValueOnce(refused('INTERNAL', 'Computer went away'))
    .mockResolvedValueOnce(ok({ profile: profile({ avatarColor: 'blue', identitySource: long }) }));
  await expect(target.profile.update('bot-1', { identitySource: long, userContextSource: long, avatarColor: 'blue' }))
    .rejects.toSatisfy((error) => extractIpcError(error)?.code === 'INTERNAL');
  expect(sent(4)).toMatchObject({ input: { op: 'profile.get' } });
  expect(profiles.get()).toMatchObject({ avatarColor: 'blue', identitySource: long, userContextSource: '' });
});

