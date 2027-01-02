import { expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listBotSkills, saveBotSkill } from '../../../maker-ipc/botSkillStore.js';
import { botSkillSettingsList } from '../../../maker-ipc/botSkillSettingsCore.js';
import type { RemoteActionInvokeRequest } from '@cindy/device-link';
import { BOT_MEMORY_CHANGED } from '../../../../shared/botMemory.js';
import { BOT_SETTINGS_ACTION_ID, type BotSettingsResult } from '../../../../shared/botRemoteSettings.js';
import type { BotModelRoute } from '../../../../shared/botModelChain.js';
import { createIpcError } from '../../../../shared/ipc-errors.js';
import { RemoteResourceRegistryError } from '../../../device-link/remoteResourceRegistry.js';
import { createBotRemoteSettingsHost } from '../botRemoteSettingsHost.js';
import { createBotRemoteSettingsOps, projectBotSettingsProfile, type BotSettingsOpsDeps } from '../botRemoteSettingsOps.js';

const rawProfile = {
  id: 'bot-1',
  name: 'Sora',
  homeDir: '/Users/owner/Library/bots/bot-1',
  lastMessagePreview: 'private',
  lastMessageAt: 1,
  lastMessageRole: 'assistant',
  unreadCount: 3,
  capabilities: { permissions: 'ask', memory: true },
  sessions: [
    { id: 'main', title: 'Main', kind: 'chat', role: 'canonical', updatedAt: 1, status: 'active', runtimeSnapshot: { configured: { workingDir: '/secret' } } },
    { id: 'old', title: 'Old', kind: 'history', role: 'history', updatedAt: 1, status: 'archived' },
    { id: 'lane', title: 'IM lane', kind: 'channel', role: 'channel', updatedAt: 1, status: 'active' },
    { id: 'group', title: 'Group lane', kind: 'group', role: 'group', updatedAt: 1, status: 'active' },
  ],
};

function setup(overrides: { allowed?: boolean; visible?: boolean; ownerCurrent?: () => boolean; deps?: Partial<BotSettingsOpsDeps> } = {}) {
  const deps = {
    readProfile: vi.fn(async () => rawProfile),
    updateProfile: vi.fn(async () => rawProfile),
    setAvatar: vi.fn(async () => rawProfile),
    retryInvitation: vi.fn(async () => undefined),
    lifecycle: vi.fn(async () => ({ botId: 'bot-1', action: 'restart', status: 'active', affected: {} })),
    defaultModelChain: vi.fn(async () => []),
    fillModelGroups: vi.fn(async chain => chain),
    memory: { list: vi.fn(), read: vi.fn(), update: vi.fn(), delete: vi.fn() },
    canonicalSessionId: vi.fn(async () => 'main'),
    capabilities: vi.fn(async () => []),
    personalSkills: vi.fn(async () => []),
    searchHistory: vi.fn(async () => ({ results: [] })),
    channels: {
      im: {
        list: vi.fn(async () => ({ connections: [{ id: 'mine', botId: 'bot-1' }, { id: 'theirs', botId: 'bot-2' }] })),
        remove: vi.fn(async () => ({ connections: [{ id: 'theirs', botId: 'bot-2' }], archivedSessionIds: [] })),
        listGroups: vi.fn(async () => ({ groups: [] })), setGroupActivation: vi.fn(),
        listDiscordChannels: vi.fn(async (id: string) => ({ connectionId: id })), setDiscordChannelAccess: vi.fn(async (id: string) => ({ connectionId: id })), listLanes: vi.fn(async () => ({ lanes: [] })),
        resetLane: vi.fn(), listAdoptable: vi.fn(async () => ({ bots: [] })), adopt: vi.fn(),
      },
      wechat: vi.fn(async () => ({
        getState: () => ({ phase: 'connected', bound: true }),
        getChannelSettings: vi.fn(() => ({
          version: 1, workingDir: '/Users/owner/wechat', workingDirAvailable: true, companionBotId: 'bot-2',
          syncDesktopReplies: true, longTaskProcessingNotice: false,
        })),
        setCompanion: vi.fn(async () => ({
          version: 1, workingDir: '/Users/owner/wechat', workingDirAvailable: true, companionBotId: 'bot-1',
          syncDesktopReplies: true, longTaskProcessingNotice: false,
        })),
        unbind: vi.fn(), cancelAuthorization: vi.fn(),
      })),
      x: { summary: vi.fn(() => ({ available: true, enabled: true, connected: true, companionBotId: 'bot-2' })), setCompanion: vi.fn() },
    },
    voice: { models: vi.fn(() => []), voices: vi.fn(async () => ({ voices: [] })), preference: vi.fn(async () => ({ selection: null, customized: false })), setPreference: vi.fn(async () => ({ selection: null, customized: false })) },
    ...overrides.deps,
  } as unknown as BotSettingsOpsDeps & { updateProfile: ReturnType<typeof vi.fn>; lifecycle: ReturnType<typeof vi.fn>; memory: Record<string, ReturnType<typeof vi.fn>>; voice: Record<string, ReturnType<typeof vi.fn>>; channels: any };
  const host = createBotRemoteSettingsHost({
    owner: () => 'owner-1',
    isOwnerCurrent: overrides.ownerCurrent ? overrides.ownerCurrent : () => true,
    controllerAllowed: () => overrides.allowed ?? true,
    botVisible: async () => overrides.visible ?? true,
    ops: createBotRemoteSettingsOps(deps),
  });
  const call = async (op: string, args?: Record<string, unknown>, botId: string | null = 'bot-1') => {
    const request: RemoteActionInvokeRequest = {
      client: { protocolVersion: 1, primitives: [] },
      collectionId: 'teammates',
      actionId: BOT_SETTINGS_ACTION_ID,
      ...(botId ? { resourceRef: { collectionId: 'teammates', kind: 'bot', id: botId } } : {}),
      input: { v: 1, op, ...(args ? { args } : {}) },
    };
    return (await host.invoke({ controllerDeviceId: 'laptop' }, request)).result as BotSettingsResult<any>;
  };
  return { deps, call, host };
}

it('uses strict personal skill enumeration only for configuration copies and reports completeness', async () => {
  const personalSkills = vi.fn(async (_botId: string, options?: { forConfigSync?: boolean }) => options?.forConfigSync
    ? [{ slug: 'blocked', name: 'Blocked', description: '', updatedAt: '', unreadable: true as const }]
    : []);
  const { call } = setup({ deps: { personalSkills } });
  expect(await call('capabilities.catalog')).toMatchObject({ ok: true, value: { personal: [] } });
  expect(personalSkills).toHaveBeenLastCalledWith('bot-1');
  expect(await call('capabilities.catalog', { forConfigSync: true })).toMatchObject({
    ok: true, value: { personalComplete: false, personal: [{ slug: 'blocked', unreadable: true }] },
  });
  expect(personalSkills).toHaveBeenLastCalledWith('bot-1', { forConfigSync: true });
  personalSkills.mockResolvedValueOnce([]);
  expect(await call('capabilities.catalog', { forConfigSync: true })).toMatchObject({ ok: true, value: { personalComplete: true, personal: [] } });
  expect(await call('capabilities.catalog', { forConfigSync: 'true' })).toMatchObject({ ok: false, code: 'INVALID_PARAMS' });
});

it('retains an unreadable manifest in a strict remote catalog and recovers after the read succeeds', async () => {
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'remote-catalog-'));
  try {
    await saveBotSkill(userDataDir, 'bot-1', { name: 'kpi-check', description: 'Check totals', body: 'Compare totals.' });
    const { call } = setup({ deps: { personalSkills: async (botId, options) => {
      const unreadable = options?.forConfigSync ? new Set<string>() : undefined;
      return botSkillSettingsList(await listBotSkills(userDataDir, botId, true, true, { projectMode: false }, unreadable), unreadable);
    } } });
    const readFile = fs.readFile.bind(fs);
    const denied = vi.spyOn(fs, 'readFile').mockImplementation((...args: Parameters<typeof fs.readFile>) => {
      if (String(args[0]).endsWith(path.join('kpi-check', 'SKILL.md'))) return Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' }));
      return readFile(...args);
    });
    try {
      expect(await call('capabilities.catalog')).toMatchObject({ ok: true, value: { personal: [] } });
      expect(await call('capabilities.catalog', { forConfigSync: true })).toMatchObject({
        ok: true, value: { personalComplete: false, personal: [{ slug: 'kpi-check', unreadable: true }] },
      });
    } finally { denied.mockRestore(); }
    expect(await call('capabilities.catalog', { forConfigSync: true })).toMatchObject({
      ok: true, value: { personalComplete: true, personal: [{ slug: 'kpi-check' }] },
    });
  } finally { await fs.rm(userDataDir, { recursive: true, force: true }); }
});

it('fails a strict catalog read without publishing a complete empty list', async () => {
  const { call } = setup({ deps: { personalSkills: vi.fn(async () => { throw Object.assign(new Error('Skill directory unreadable'), { errorCode: 'READ_FAILED' }); }) } });
  await expect(call('capabilities.catalog', { forConfigSync: true })).rejects.toMatchObject({ code: 'INTERNAL' });
});

it('lists the implemented operations and refuses unknown ones', async () => {
  const { call } = setup();
  const caps = await call('caps', undefined, null);
  expect(caps).toMatchObject({ ok: true, value: { version: 1 } });
  expect((caps as any).value.ops).toEqual(expect.arrayContaining(['caps', 'profile.get', 'profile.update', 'memory.update', 'lifecycle.run', 'lifecycle.deleteKeepLocalProject']));
  expect(await call('shell.exec')).toMatchObject({ ok: false, code: 'INVALID_PARAMS' });
  const { deps, call: bare } = setup();
  expect(await bare('profile.get', undefined, null)).toMatchObject({ ok: false, code: 'INVALID_PARAMS' });
  expect(deps.readProfile).not.toHaveBeenCalled();
});

it('saves the buddy default from another computer as a single route and exposes the groups to pick from', async () => {
  const route = (model: string) => ({ harness: 'codex', providerId: 'openai', model });
  const setDefaultModelChain = vi.fn(async (chain: unknown[], assertCurrent: () => void) => { assertCurrent(); return chain; });
  const groups = { version: 1, routes: [{ id: 'g1', name: 'Daily' }] };
  const { call } = setup({ deps: { setDefaultModelChain, defaultModelGroups: () => groups } as never });
  expect(await call('caps', undefined, null)).toMatchObject({ ok: true, value: { ops: expect.arrayContaining(['models.setDefault']) } });
  expect(await call('models.default', undefined, null)).toMatchObject({ ok: true, value: { modelChain: [], modelGroups: groups } });

  const saved = await call('models.setDefault', { modelChain: JSON.stringify([route('a'), route('b')]) }, null);
  expect(saved).toMatchObject({ ok: true, value: { modelChain: [expect.objectContaining({ model: 'a' })] } });
  expect(setDefaultModelChain.mock.calls[0][0]).toHaveLength(1);

  setDefaultModelChain.mockClear();
  expect(await call('models.setDefault', { modelChain: [route('a'), { harness: 'nope', model: 'x' }] }, null))
    .toMatchObject({ ok: false, code: 'INVALID_PARAMS' });
  expect(await call('models.setDefault', { modelChain: '{' }, null)).toMatchObject({ ok: false, code: 'INVALID_PARAMS' });
  expect(setDefaultModelChain).not.toHaveBeenCalled();
});

it('does not run anything for a controller that lost authorization or for a hidden teammate', async () => {
  const revoked = setup({ allowed: false });
  expect(await revoked.call('profile.update', { patch: { name: 'x' } })).toMatchObject({ ok: false, code: 'PRECONDITION_FAILED' });
  expect(revoked.deps.updateProfile).not.toHaveBeenCalled();
  const hidden = setup({ visible: false });
  expect(await hidden.call('profile.get')).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  expect(hidden.deps.readProfile).not.toHaveBeenCalled();
});

it('returns reversed model-group save receipts to their original buddies', async () => {
  const route = (modelGroup: string): BotModelRoute => ({ harness: 'codex', model: 'old', providerId: 'openai', effort: '', fastMode: false, modelGroup });
  const firstRoute = route('group-first');
  const secondRoute = route('group-second');
  const firstPicked = { ...firstRoute, model: 'first-model' };
  const secondPicked = { ...secondRoute, model: 'second-model' };
  const firstEntered = Promise.withResolvers<void>();
  const first = Promise.withResolvers<BotModelRoute[]>();
  const { call, deps } = setup({ deps: {
    async fillModelGroups([route]) {
      if (route?.modelGroup === firstRoute.modelGroup) {
        firstEntered.resolve();
        return first.promise;
      }
      return [secondPicked];
    },
    updateProfile: vi.fn(async (input) => input),
  } });
  const select = (id: string, route: BotModelRoute) => call('profile.update', { patch: { capabilities: { modelChainOverride: [route] } } }, id);
  const pending = select('bot-first', firstRoute);
  await firstEntered.promise;
  expect(await select('bot-second', secondRoute)).toMatchObject({ ok: true, value: { profile: { id: 'bot-second', capabilities: { modelChainOverride: [secondPicked] } } } });
  expect(deps.updateProfile).toHaveBeenCalledTimes(1);
  first.resolve([firstPicked]);
  expect(await pending).toMatchObject({ ok: true, value: { profile: { id: 'bot-first', capabilities: { modelChainOverride: [firstPicked] } } } });
  expect(deps.updateProfile.mock.calls.map(([input]) => input.id)).toEqual(['bot-second', 'bot-first']);
});

it('does not persist a picked group if the account changes during resolution', async () => {
  let current = true;
  const { call, deps } = setup({ ownerCurrent: () => current, deps: {
    async fillModelGroups(chain) {
      current = false;
      return [...chain];
    },
  } });
  const route = { harness: 'codex', model: 'old', providerId: 'openai', modelGroup: 'host-group' };
  await expect(call('profile.update', { patch: { capabilities: { modelChainOverride: [route] } } })).rejects.toBeInstanceOf(RemoteResourceRegistryError);
  expect(deps.updateProfile).not.toHaveBeenCalled();
});

it('scopes repository status and retry to the authorized buddy', async () => {
  const projectRepository = vi.fn(async () => 'needs-identity');
  const { call } = setup({ deps: { projectRepository } });
  expect(await call('project.repository')).toMatchObject({ ok: true, value: 'needs-identity' });
  await call('project.retryRepository', { workingDir: '/other-buddy' });
  expect(projectRepository.mock.calls).toEqual([
    ['bot-1', false, expect.any(Function)], ['bot-1', true, expect.any(Function)],
  ]);
  projectRepository.mockClear();
  expect(await setup({ allowed: false, deps: { projectRepository } }).call('project.retryRepository'))
    .toMatchObject({ ok: false, code: 'PRECONDITION_FAILED' });
  expect(await setup({ visible: false, deps: { projectRepository } }).call('project.retryRepository'))
    .toMatchObject({ ok: false, code: 'NOT_FOUND' });
  expect(projectRepository).not.toHaveBeenCalled();
  const caps = await setup().call('caps', undefined, null);
  expect(caps).toMatchObject({ ok: true, value: { ops: expect.not.arrayContaining(['project.retryRepository']) } });
});

it('never delivers a result produced after the account changed', async () => {
  let current = true;
  const { call } = setup({ ownerCurrent: () => current, deps: { readProfile: vi.fn(async () => { current = false; return rawProfile; }) } });
  await expect(call('profile.get')).rejects.toBeInstanceOf(RemoteResourceRegistryError);
});

it('reports ready invitation progress independently of the missing main task through profile.get', async () => {
  const { call, deps } = setup({ deps: {
    readProfile: async () => ({ ...rawProfile, invitation: { stage: 'ready' }, canonicalSessionId: undefined, sessions: [] }),
  } });
  const result = await call('profile.get');
  expect(result).toMatchObject({ ok: true, value: { profile: { invitation: { stage: 'ready' }, sessions: [] } } });
  if (result.ok) expect(result.value.profile.canonicalSessionId).toBeUndefined();
  expect(deps.retryInvitation).not.toHaveBeenCalled();
  expect(deps.updateProfile).not.toHaveBeenCalled();
});

it('projects the profile without the Home path, previews, runtime snapshots or hidden lanes', () => {
  const projected = projectBotSettingsProfile(rawProfile) as { sessions: Array<{ id: string }> };
  expect(projected).not.toHaveProperty('homeDir');
  expect(projected).not.toHaveProperty('lastMessagePreview');
  expect(projected).not.toHaveProperty('unreadCount');
  expect(projected.sessions.map((session) => session.id)).toEqual(['main', 'old']);
  expect(JSON.stringify(projected)).not.toContain('/secret');
});

it('writes only the fields the settings pages edit, and never a permission change', async () => {
  const { deps, call } = setup();
  const saved = await call('profile.update', { patch: { description: 'Designer', capabilities: { memory: false, mcpServers: ['a'] } } });
  expect(saved.ok).toBe(true);
  expect(deps.updateProfile).toHaveBeenCalledWith({ id: 'bot-1', description: 'Designer', capabilities: { memory: false, mcpServers: ['a'] } });
  for (const patch of [{ capabilities: { permissions: 'trusted' } }, { hidden: true }, { enabled: false }, {}, 'x']) {
    expect(await call('profile.update', { patch })).toMatchObject({ ok: false, code: 'INVALID_PARAMS' });
  }
  expect(deps.updateProfile).toHaveBeenCalledTimes(1);
});

it('accepts the unchanged model through the versioned selection operation, leaving ordinary updates unchanged', async () => {
  const { deps, call } = setup();
  expect(await call('profile.acceptModelSelection', { patch: {}, expectedVersion: 3 })).toMatchObject({ ok: true });
  expect(deps.updateProfile).toHaveBeenCalledWith({ id: 'bot-1', acceptSavedModelSelectionVersion: 3 });
  for (const expectedVersion of [undefined, 0, -1, 1.5, '3']) {
    expect(await call('profile.acceptModelSelection', { patch: {}, expectedVersion })).toMatchObject({ ok: false, code: 'INVALID_PARAMS' });
  }
  expect(await call('profile.acceptModelSelection', { patch: { capabilities: { permissions: 'trusted' } }, expectedVersion: 3 }))
    .toMatchObject({ ok: false, code: 'INVALID_PARAMS' });
  expect(deps.updateProfile).toHaveBeenCalledTimes(1);
});

it.each(['profile.update', 'profile.acceptModelSelection'])('preserves remote primary/fallback locations through %s', async (op) => {
  const { deps, call } = setup();
  const local = { harness: 'codex', providerId: 'openai', model: 'same-model', effort: '', fastMode: false };
  const remote = { ...local, agentDeviceId: 'share:one' };
  for (const [agentDeviceId, modelChain] of [['share:one', [remote, local]], [null, [local, remote]]] as const) {
    const capabilities = { agentDeviceId, modelChain, modelChainOverride: modelChain };
    expect(await call(op, { patch: { capabilities }, expectedVersion: 3 })).toMatchObject({ ok: true });
    expect(deps.updateProfile).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'bot-1', capabilities }));
  }
});

it('rejects malformed execution locations and still requires separate permission confirmation', async () => {
  const { deps, call } = setup();
  for (const agentDeviceId of [true, {}, '', '../other', 'x'.repeat(129)]) {
    expect(await call('profile.update', { patch: { capabilities: { agentDeviceId } } }))
      .toMatchObject({ ok: false, code: 'INVALID_PARAMS' });
  }
  expect(await call('profile.update', { patch: { capabilities: { agentDeviceId: 'device-two', permissions: 'trusted' } } }))
    .toMatchObject({ ok: false, code: 'INVALID_PARAMS' });
  expect(deps.updateProfile).not.toHaveBeenCalled();
});

it('lets the page see a memory revision conflict and hides unexpected failures', async () => {
  const conflict = setup({ deps: { memory: { update: vi.fn(async () => { throw createIpcError('PRECONDITION_FAILED', BOT_MEMORY_CHANGED); }) } as never } });
  expect(await conflict.call('memory.update', { filename: 'user_a.md', title: 't', body: 'b', expectedUpdatedAt: '2026-01-01T00:00:00Z' }))
    .toEqual({ ok: false, code: 'PRECONDITION_FAILED', message: BOT_MEMORY_CHANGED });
  const broken = setup({ deps: { readProfile: vi.fn(async () => { throw new Error('/Users/owner/secret.db is locked'); }) } });
  await expect(broken.call('profile.get')).rejects.toMatchObject({ code: 'INTERNAL', message: 'Settings operation failed' });
});

it('restricts lifecycle operations to the ones the settings page offers', async () => {
  const { deps, call } = setup();
  expect(await call('lifecycle.run', { action: 'pause' })).toMatchObject({ ok: false, code: 'INVALID_PARAMS' });
  expect(await call('lifecycle.run', { action: 'delete', confirmName: 'Sora', keepTaskHistory: true, worktreeDisposition: 'retain' })).toMatchObject({ ok: true });
  expect(deps.lifecycle).toHaveBeenCalledWith(
    { botId: 'bot-1', action: 'delete', confirmName: 'Sora', worktreeDisposition: 'retain', keepTaskHistory: true },
    expect.any(Function),
  );
});

it('keeps "not provided" and "reset to default" apart when a voice preference is written', async () => {
  const { deps, call } = setup();
  await call('voice.setPreference', { sentencePlayback: false });
  expect(deps.voice.setPreference).toHaveBeenLastCalledWith('bot-1', undefined, false);
  await call('voice.setPreference', { selection: null, sentencePlayback: null });
  expect(deps.voice.setPreference).toHaveBeenLastCalledWith('bot-1', null, null);
  (deps.voice.models as unknown as ReturnType<typeof vi.fn>).mockImplementation(() => { throw new Error('key sk-secret rejected'); });
  expect(await call('voice.models', undefined, null)).toEqual({ ok: false, code: 'PRECONDITION_FAILED', message: 'Voice conversation is unavailable.' });
});

it('lets a teammate page manage only its own Discord connection channel allowlist', async () => {
  const { deps, call } = setup();
  const access = { channels: [{ guildId: '200000000000000001', channelId: '300000000000000001', allowMembers: true }] };
  expect(await call('channels.im.listDiscordChannels', { id: 'theirs' })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  expect(await call('channels.im.setDiscordChannelAccess', { id: 'theirs', access })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  expect(deps.channels.im.listDiscordChannels).not.toHaveBeenCalled();
  expect(deps.channels.im.setDiscordChannelAccess).not.toHaveBeenCalled();

  expect(await call('channels.im.setDiscordChannelAccess', { id: 'mine', access })).toMatchObject({ ok: true, value: { connectionId: 'mine' } });
  expect(deps.channels.im.setDiscordChannelAccess).toHaveBeenCalledWith('mine', access);
  expect(await call('channels.im.listDiscordChannels', { id: 'mine' })).toMatchObject({ ok: true, value: { connectionId: 'mine' } });
  expect(await call('channels.im.setDiscordChannelAccess', { id: 'mine', access: 'all' })).toMatchObject({ ok: false });
});

it('limits messaging-platform operations to this teammate and keeps the WeChat folder path home', async () => {
  const { deps, call } = setup();
  expect(await call('channels.im.remove', { id: 'theirs' })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  expect(await call('channels.im.listGroups', { id: 'theirs' })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  expect(deps.channels.im.remove).not.toHaveBeenCalled();
  expect(await call('channels.im.remove', { id: 'mine' })).toMatchObject({ ok: true, value: { connections: [] } });
  expect(await call('channels.im.list')).toMatchObject({ ok: true, value: { connections: [{ id: 'mine' }] } });
  expect(await call('channels.wechat.setCompanion', { assign: false })).toMatchObject({ ok: false, code: 'PRECONDITION_FAILED' });
  expect(await call('channels.wechat.unbind')).toMatchObject({ ok: false, code: 'PRECONDITION_FAILED' });
  const wechat = await call('channels.wechat.get');
  expect(wechat).toMatchObject({ ok: true, value: { channelSettings: { companionBotId: 'bot-2', workingDir: null } } });
  expect(wechat).not.toMatchObject({ ok: true, value: { channelSettings: { syncDesktopReplies: true } } });
  expect(wechat).not.toMatchObject({ ok: true, value: { channelSettings: { longTaskProcessingNotice: false } } });
  const unassigned = await call('channels.wechat.setCompanion', { assign: false }, 'bot-2');
  expect(unassigned).toMatchObject({ ok: true, value: { channelSettings: { companionBotId: 'bot-1', workingDir: null } } });
  expect(unassigned).not.toMatchObject({ ok: true, value: { channelSettings: { longTaskProcessingNotice: false } } });
  expect(await call('channels.x.setCompanion', { assign: false, expectedBotId: 'bot-2' })).toMatchObject({ ok: false, code: 'PRECONDITION_FAILED' });
  expect(deps.channels.x.setCompanion).not.toHaveBeenCalled();
  expect(await call('channels.im.add', { token: 'x' })).toMatchObject({ ok: false, code: 'INVALID_PARAMS' });
});

it('answers the retired follow-up setting as off without advertising it', async () => {
  const { call } = setup();
  const caps = await call('caps', undefined, null);
  expect(caps.ok && caps.value.ops).not.toContain('autonomy.get');
  expect(await call('autonomy.get', undefined, null)).toEqual({ ok: true, value: { schedulerBotId: null, isCustomized: false, defaults: { schedulerBotId: null } } });
  for (const op of ['autonomy.set', 'autonomy.reset'] as const) {
    expect(await call(op, { schedulerBotId: 'bot-2' }, null)).toMatchObject({ ok: false, code: 'UNSUPPORTED_CAPABILITY' });
  }
});

it('refuses the retired routine operations without advertising them', async () => {
  const { call } = setup();
  const caps = await call('caps', undefined, null);
  expect(caps.ok && (caps.value.ops as string[]).filter(op => op.startsWith('routines.'))).toEqual([]);
  expect(await call('routines.list')).toMatchObject({ ok: false, code: 'UNSUPPORTED_CAPABILITY' });
  expect(await call('routines.sources', undefined, null)).toMatchObject({ ok: false, code: 'UNSUPPORTED_CAPABILITY' });
  expect(await call('routines.save', { input: { name: 'Digest', prompt: 'Summarise', enabled: true, triggers: [] } })).toMatchObject({ ok: false, code: 'UNSUPPORTED_CAPABILITY' });
});

it('projects iMessage connections only to controllers that advertise the channel', async () => {
  const { deps, call } = setup();
  deps.channels.im.list.mockResolvedValue({ connections: [
    { id: 'legacy', botId: 'bot-1', channel: 'telegram' },
    { id: 'local-bridge', botId: 'bot-1', channel: 'imessage' },
  ] } as never);
  expect(await call('channels.im.list')).toMatchObject({ ok: true, value: { connections: [{ id: 'legacy' }] } });
  expect(await call('channels.im.list', { supportedChannels: ['telegram', 'imessage'] })).toMatchObject({
    ok: true, value: { connections: [{ id: 'legacy' }, { id: 'local-bridge' }] },
  });
});

it('serves per-group companion settings operations with strict validation and bot visibility checks', async () => {
  const groupId = '11111111-1111-4111-8111-111111111111';
  const entry = {
    settings: {
      projectMode: 'follow' as const,
      projectDir: null,
      modelRoute: null,
      systemPrompt: 'Keep answers concise.',
      allowGuestMemory: true,
      whoCanAsk: 'all' as const,
      trustedMemberIds: [],
      guestPermission: 'read-only-project' as const,
      idleGuestLimitEnabled: false,
      idleGuestLimitMax: 5,
    },
    runtime: { consecutiveGuestReplies: 0, guestPaused: false, lastOwnerSeq: null },
  };
  const view = { ...entry, effectiveProjectDir: '/repos/cindy', availableProjects: [{ path: '/repos/cindy', name: 'cindy' }] };
  const groupSettings = {
    list: vi.fn(async () => ({ 'bot-1': entry })),
    get: vi.fn(async () => view),
    set: vi.fn(async (_groupId: string, _botId: string, patch: Record<string, unknown>) => ({
      ...view,
      settings: { ...view.settings, ...patch },
    })),
    resumeGuests: vi.fn(async () => view),
  };
  const { call } = setup({ deps: { groupSettings } });

  const caps = await call('caps', undefined, null);
  expect(caps.ok && caps.value.ops).toEqual(expect.arrayContaining([
    'groupSettings.list',
    'groupSettings.get',
    'groupSettings.set',
    'groupSettings.resumeGuests',
  ]));

  expect(await call('groupSettings.list', { groupId: 'not-a-uuid' }, null)).toMatchObject({ ok: false, code: 'INVALID_PARAMS' });
  expect(await call('groupSettings.list', { groupId }, null)).toEqual({ ok: true, value: { 'bot-1': entry } });
  expect(await call('groupSettings.get', { groupId })).toEqual({ ok: true, value: view });
  expect(await call('groupSettings.set', { groupId, patch: { unknownField: true } })).toMatchObject({ ok: false, code: 'INVALID_PARAMS' });
  expect(await call('groupSettings.set', { groupId, patch: { systemPrompt: 'Updated' } })).toMatchObject({
    ok: true,
    value: { settings: { systemPrompt: 'Updated' } },
  });
  expect(await call('groupSettings.resumeGuests', { groupId })).toEqual({ ok: true, value: view });

  const hidden = setup({ visible: false, deps: { groupSettings } });
  expect(await hidden.call('groupSettings.get', { groupId })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  expect(await hidden.call('groupSettings.set', { groupId, patch: { allowGuestMemory: false } })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
});
