/**
 * 测试价值
 * - 生产入口与可观察结果:`createRemoteBotSettingsTarget`——远程伙伴设置页调用的 profile/memory/capabilities/lifecycle 接口,
 *   以及它们经 `management:settings` 发给伙伴所在电脑的请求与页面看到的结果/错误。
 * - Bug／规则依据:cindy-bots-runtime.md「远程设置」:本机页与远程页同一套组件,自动保存的乐观写入/回滚语义一致;记忆 revision
 *   冲突必须以本机同样的错误形状到达页面;旧主机缺的操作不得出现对应页面。
 * - 现有覆盖缺口:remoteBotSettings.test.tsx 测通用表单页;没有覆盖这条与本机页同形的目标实现。
 * - 最小失败输入:主机拒绝写入;写入在途时的旧读取;超长文本补丁;memory 冲突;只有 profile 操作的旧主机。
 * - tier:unit(假的 deviceLink.invoke,无 DOM)。
 */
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
/** The request a page produced, as the host receives it. */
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

// #10216 unit: the real remote adapter only exposes retry when both operations
// are advertised, and routes the write to the buddy's host through settings.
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

it('rereads a version conflict even when a concurrent refresh was discarded during the first save', async () => {
  const { target, profiles } = create([...ALL_OPS, 'profile.acceptModelSelection']);
  host.invoke.mockResolvedValueOnce(ok({ profile: profile() }));
  await profiles.load();
  let finish!: (result: unknown) => void;
  host.invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const saving = target.profile.update('bot-1', { acceptModelSelection: true });
  host.invoke.mockResolvedValueOnce(ok({ profile: profile({ currentVersion: 2 }) }));
  await profiles.refresh();
  expect(profiles.get()?.currentVersion).toBe(1);
  host.invoke.mockResolvedValueOnce(ok({ profile: profile({ currentVersion: 2 }) }));
  finish(refused('PRECONDITION_FAILED', 'Profile changed'));
  await expect(saving).rejects.toSatisfy(error => extractIpcError(error)?.code === 'PRECONDITION_FAILED');
  expect(profiles.get()?.currentVersion).toBe(2);
  host.invoke.mockResolvedValueOnce(ok({ profile: profile({ currentVersion: 3 }) }));
  await target.profile.update('bot-1', { acceptModelSelection: true });
  expect(sent(4).input).toMatchObject({ op: 'profile.acceptModelSelection', args: { expectedVersion: 2 } });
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

// Unit regression: hosts can declare model selection without accepting its newer
// top-level location mirror. Exercise the production transport against that old
// field boundary, keeping the chain's execution locations in the saved readback.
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
  // 2026-11-26 单模型决定：请求原样发给主机，读回的档案只保留第一条路由。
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

// #8122: desktop profile versions can stay equal when the host writes a name or avatar.
it.each(['success', 'failure'] as const)('preserves a confirmed same-version avatar after a delayed profile %s', async (outcome) => {
  vi.stubGlobal('Image', class { async decode() {} });
  vi.stubGlobal('document', { createElement: () => ({
    getContext: () => ({ drawImage() {} }),
    toDataURL: () => 'data:image/jpeg;base64,YWJj',
  }) });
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
  const long = '字'.repeat(12_000); // 36 KB in UTF-8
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
  // Wallpaper is stored locally in this Desktop profile, so it is always available for remote buddies.
  expect([...remoteBotSettingsPages(new Set(ALL_OPS))].sort()).toEqual(['capabilities', 'channels', 'history', 'memory', 'model', 'personality', 'profile', 'voice', 'wallpaper']);
  expect([...remoteBotSettingsPages(new Set<BotSettingsOp>(['caps', 'profile.get', 'profile.update']))].sort()).toEqual(['personality', 'profile', 'wallpaper']);
  // The Home folder is a path on the teammate's computer: no remote host ever offers it.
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
    // The re-read after the failure: the first two parts are on the computer.
    .mockResolvedValueOnce(ok({ profile: profile({ avatarColor: 'blue', identitySource: long }) }));
  await expect(target.profile.update('bot-1', { identitySource: long, userContextSource: long, avatarColor: 'blue' }))
    .rejects.toSatisfy((error) => extractIpcError(error)?.code === 'INTERNAL');
  expect(sent(4)).toMatchObject({ input: { op: 'profile.get' } });
  expect(profiles.get()).toMatchObject({ avatarColor: 'blue', identitySource: long, userContextSource: '' });
});

