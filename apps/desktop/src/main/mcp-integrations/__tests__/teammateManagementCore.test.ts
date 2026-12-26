import { describe, expect, it, vi } from 'vitest';
import {
  createTeammateManagementCore,
  type TeammateManagementCorePorts,
  type TeammateProfileRecord,
} from '../teammateManagementCore.js';

function makeProfile(overrides: Partial<TeammateProfileRecord> = {}): TeammateProfileRecord {
  return {
    id: 'bot-grok',
    name: 'Grok',
    description: 'Research buddy',
    identitySource: 'You are Grok.',
    userContextSource: 'Prefers concise answers.',
    avatar: '🤖',
    avatarColor: '#3b82f6',
    status: 'active',
    currentVersion: 3,
    canonicalSessionId: 'session-grok-main',
    skills: ['web-search'],
    capabilities: {
      memory: true,
      inputHandoff: true,
      skillMode: 'allowlist',
      mcpMode: 'inherit',
      mcpServers: [],
      toolsetMode: 'inherit',
      toolsets: [],
    },
    ...overrides,
  };
}

function makePorts(overrides: Partial<TeammateManagementCorePorts> = {}): {
  ports: TeammateManagementCorePorts;
  spies: Record<string, ReturnType<typeof vi.fn>>;
} {
  const assertTaskActionCurrent = vi.fn(async () => {});
  const runLifecycle = vi.fn(async (req) => ({
    botId: req.botId,
    action: req.action,
    status: (req.action === 'delete' ? 'deleted' : req.action === 'pause' ? 'paused' : 'active') as 'deleted' | 'paused' | 'active',
    affected: { sessions: 1, routes: 0, automations: 0, delegations: 0, deliveries: 0, worktrees: 0 },
  }));
  const updateProfile = vi.fn(async (input) => makeProfile({ ...input, currentVersion: 4 }));
  const setAvatarFromMedia = vi.fn(async ({ botId, avatarUrl, expectedVersion }) =>
    makeProfile({ id: botId, avatar: avatarUrl, currentVersion: expectedVersion }));
  const retryInvitation = vi.fn(async () => {});
  const projectRepository = vi.fn(async () => 'ready' as const);
  const deleteCompanion = vi.fn(async () => ({ ok: true as const }));
  const setCloudSync = vi.fn(async () => ({ ok: true as const }));
  const patchWallpaper = vi.fn(async () => ({}));
  const resetWallpaper = vi.fn(async () => ({}));
  const listCaps = vi.fn(async () => [
    { id: 'github', name: 'GitHub', description: 'GH', available: true, joined: false },
    { id: 'official-skill', name: 'Official', description: 'Official', available: true, joined: true, cindyOfficial: true },
  ]);
  const saveSkill = vi.fn(async () => {});
  const setSkillEnabled = vi.fn(async () => {});
  const deleteSkill = vi.fn(async () => {});
  const restoreStandard = vi.fn(async () => true);
  const setProject = vi.fn(async (_botId, projectId, linked) => [
    { id: projectId, name: 'Repo', path: '/code/repo', linked, available: true },
  ]);
  const memoryUpdate = vi.fn(async (input) => ({
    filename: input.filename,
    type: 'user' as const,
    title: input.title,
    body: input.body,
    updatedAt: '2026-12-17T06:00:00Z',
  }));
  const memoryDelete = vi.fn(async () => {});
  const setVoicePreference = vi.fn(async () => ({ selection: null, sentencePlayback: true }));
  const setGroupActivation = vi.fn(async () => ({ connectionId: 'conn-1', groups: [] }));
  const removeImConnection = vi.fn(async () => ({ connections: [] }));
  const setWechatCompanion = vi.fn(async () => ({ ok: true }));
  const setXCompanion = vi.fn(async () => ({ companionBotId: 'bot-grok' }));

  const ports: TeammateManagementCorePorts = {
    withAccountDataAccess: async (_callerSessionId, op) => op(async () => {}),
    isSharedTask: () => false,
    isCurrentLocalSessionInstance: () => true,
    isChannelLaneNonOwner: () => false,
    readCallerBotLink: async () => null,
    authorizeGroupOwner: async () => ({ assertCurrent: () => {} }),
    assertTaskActionCurrent,
    captureTaskActionSyncGuard: () => () => {},
    readProfile: async (botId) => (botId === 'bot-grok' ? makeProfile() : null),
    updateProfile,
    setAvatarFromMedia,
    retryInvitation,
    runLifecycle,
    projectRepository,
    readEffectiveModelChain: async () => [{ harness: 'claude', model: 'claude-sonnet-4-6', providerId: null, effort: 'medium', fastMode: false }],
    readExplicitModelChain: () => null,
    resolveModelSelections: async () => ({
      ok: true,
      routes: [{ harness: 'codex', model: 'gpt-5', providerId: null, effort: 'high', fastMode: false }],
    }),
    cloud: {
      snapshot: () => ({
        enabled: true,
        selfDeviceId: 'mac-1',
        humanActorId: 'human-1',
        actors: [
          { id: 'actor-1', externalId: 'bot-grok', name: 'Grok', avatar: null, homeDeviceId: 'mac-1' },
          { id: 'actor-2', externalId: 'bot-remote', name: 'CloudBuddy', avatar: null, homeDeviceId: 'mac-2' },
        ],
        demotedBotIds: [],
      }),
      isShadowed: () => false,
      localOnly: () => null,
      deleteCompanion,
      setCloudSync,
    },
    wallpaper: {
      read: () => null,
      patch: patchWallpaper,
      reset: resetWallpaper,
    },
    capabilities: {
      list: listCaps,
      baselineToolsets: new Set(['memory', 'xdt_helper']),
    },
    skills: {
      list: async () => [{ slug: 'daily-brief', name: 'Daily Brief', description: 'Brief', updatedAt: '2026-12-17T00:00:00Z', enabled: true }],
      read: async (_botId, slug) => (slug === 'daily-brief' ? { slug, name: 'Daily Brief', description: 'Brief', body: '# Steps', updatedAt: '2026-12-17T00:00:00Z', enabled: true } : null),
      save: saveSkill,
      setEnabled: setSkillEnabled,
      delete: deleteSkill,
      restoreStandard,
    },
    projects: {
      list: async () => [
        { id: 'a'.repeat(64), name: 'Repo', path: '/code/repo', linked: true, available: true },
        { id: 'b'.repeat(64), name: 'Other', path: '/code/other', linked: false, available: true },
      ],
      set: setProject,
    },
    memory: {
      list: async () => [{ filename: 'user_pref.md', type: 'user', title: 'Pref', preview: 'Short', updatedAt: '2026-12-17T00:00:00Z' }],
      read: async () => ({ filename: 'user_pref.md', type: 'user', title: 'Pref', body: 'Short', updatedAt: '2026-12-17T00:00:00Z' }),
      update: memoryUpdate,
      delete: memoryDelete,
    },
    voice: {
      available: () => true,
      models: () => [{ modelId: 'tts-1' }],
      voices: async () => [{ id: 'alloy' }],
      selfPreference: async () => ({ selection: null, sentencePlayback: false, revision: 'c'.repeat(64) }),
      setPreference: setVoicePreference,
    },
    channels: {
      im: {
        list: async () => ({
          connections: [
            { id: 'conn-1', botId: 'bot-grok', channel: 'feishu', label: 'Feishu', createdAt: 1, status: { kind: 'connected' } } as never,
            { id: 'conn-other', botId: 'bot-other', channel: 'telegram', label: 'TG', createdAt: 1, status: { kind: 'connected' } } as never,
          ],
        }),
        remove: removeImConnection,
        listGroups: async () => ({ connectionId: 'conn-1', groups: [] }),
        setGroupActivation,
        listDiscordChannels: async () => ({ connectionId: 'conn-1', online: true, guilds: [], access: { channels: [] } }),
        setDiscordChannelAccess: async () => ({ connectionId: 'conn-1', online: true, guilds: [], access: { channels: [] } }),
        listLanes: async () => ({ connectionId: 'conn-1', lanes: [] }),
        resetLane: async () => ({ connectionId: 'conn-1', lanes: [] }),
        listAdoptable: async () => ({ bots: [] }),
        adopt: async () => ({ connections: [], addedId: 'conn-2' } as never),
      },
      wechat: () => ({
        getState: () => ({ phase: 'connected', bound: true }),
        getChannelSettings: () => ({ companionBotId: 'bot-grok' }),
        setCompanion: setWechatCompanion,
      }),
      x: {
        summary: () => ({ available: true, enabled: true, connected: true, companionBotId: null }),
        setCompanion: setXCompanion,
      },
    },
    ...overrides,
  };

  return {
    ports,
    spies: {
      assertTaskActionCurrent,
      runLifecycle,
      updateProfile,
      setAvatarFromMedia,
      retryInvitation,
      projectRepository,
      deleteCompanion,
      setCloudSync,
      patchWallpaper,
      resetWallpaper,
      saveSkill,
      setSkillEnabled,
      deleteSkill,
      restoreStandard,
      setProject,
      memoryUpdate,
      memoryDelete,
      setVoicePreference,
      setGroupActivation,
      removeImConnection,
      setWechatCompanion,
      setXCompanion,
    },
  };
}

describe('teammateManagementCore', () => {
  it('deletes a local teammate after verifying confirm_name and enforces self-delete refusal', async () => {
    const { ports, spies } = makePorts();
    const core = createTeammateManagementCore(ports);

    const mismatch = await core.deleteTeammate({
      callerSessionId: 'task-1',
      teammateId: 'bot-grok',
      confirmName: 'WrongName',
      keepLocalProject: false,
    });
    expect(mismatch).toMatchObject({ ok: false, errorCode: 'CONFIRM_NAME_MISMATCH' });
    expect(spies.runLifecycle).not.toHaveBeenCalled();

    const deleted = await core.deleteTeammate({
      callerSessionId: 'task-1',
      teammateId: 'bot-grok',
      confirmName: 'Grok',
      keepLocalProject: true,
    });
    expect(deleted).toMatchObject({ ok: true, action: 'deleted', scope: 'local', keep_local_project: true });
    expect(spies.runLifecycle).toHaveBeenCalledWith(
      expect.objectContaining({
        botId: 'bot-grok',
        action: 'delete',
        confirmName: 'Grok',
        keepLocalProject: true,
        keepTaskHistory: true,
        worktreeDisposition: 'retain',
      }),
      expect.any(Function),
    );
    expect(spies.assertTaskActionCurrent).toHaveBeenCalled();

    const selfCore = createTeammateManagementCore({
      ...ports,
      readCallerBotLink: async () => ({ botId: 'bot-grok', role: 'canonical' }),
    });
    const selfDelete = await selfCore.deleteTeammate({
      callerSessionId: 'session-grok-main',
      teammateId: 'bot-grok',
      confirmName: 'Grok',
      keepLocalProject: false,
    });
    expect(selfDelete).toMatchObject({ ok: false, errorCode: 'CANNOT_DELETE_SELF' });
  });

  it('deletes a cloud-only companion when not hosted locally', async () => {
    const { ports, spies } = makePorts();
    const core = createTeammateManagementCore(ports);

    const res = await core.deleteTeammate({
      callerSessionId: 'task-1',
      teammateId: 'bot-remote',
      confirmName: 'CloudBuddy',
      keepLocalProject: false,
    });
    expect(res).toMatchObject({ ok: true, action: 'deleted', scope: 'cloud', teammate_id: 'bot-remote' });
    expect(spies.deleteCompanion).toHaveBeenCalledWith('bot-remote', { keepLocalProject: false });
  });

  it('controls lifecycle, cloud sync, and project repository while blocking self pause/restart', async () => {
    const { ports, spies } = makePorts();
    const core = createTeammateManagementCore(ports);

    expect(await core.controlTeammate({ callerSessionId: 't1', teammateId: 'bot-grok', operation: { action: 'pause' } }))
      .toMatchObject({ ok: true, action: 'pause' });
    expect(await core.controlTeammate({ callerSessionId: 't1', teammateId: 'bot-grok', operation: { action: 'resume' } }))
      .toMatchObject({ ok: true, action: 'resume' });
    expect(await core.controlTeammate({ callerSessionId: 't1', teammateId: 'bot-grok', operation: { action: 'restart' } }))
      .toMatchObject({ ok: true, action: 'restart' });
    expect(await core.controlTeammate({ callerSessionId: 't1', teammateId: 'bot-grok', operation: { action: 'retry_invitation' } }))
      .toMatchObject({ ok: true, action: 'retry_invitation' });
    expect(spies.retryInvitation).toHaveBeenCalledWith('bot-grok');

    expect(await core.controlTeammate({
      callerSessionId: 't1',
      teammateId: 'bot-grok',
      operation: { action: 'set_cloud_sync', enabled: false, clear_cloud: true },
    })).toMatchObject({ ok: true, action: 'set_cloud_sync', enabled: false, clear_cloud: true });
    expect(spies.setCloudSync).toHaveBeenCalledWith('bot-grok', false, { clearCloud: true });

    spies.assertTaskActionCurrent.mockClear();
    expect(await core.controlTeammate({
      callerSessionId: 't1',
      teammateId: 'bot-grok',
      operation: { action: 'project_repository' },
    })).toMatchObject({ ok: true, action: 'project_repository' });
    expect(spies.assertTaskActionCurrent).not.toHaveBeenCalled();

    const selfCore = createTeammateManagementCore({
      ...ports,
      readCallerBotLink: async () => ({ botId: 'bot-grok', role: 'canonical' }),
    });
    expect(await selfCore.controlTeammate({ callerSessionId: 's1', teammateId: 'bot-grok', operation: { action: 'pause' } }))
      .toMatchObject({ ok: false, errorCode: 'CANNOT_CONTROL_SELF' });
    expect(await selfCore.controlTeammate({ callerSessionId: 's1', teammateId: 'bot-grok', operation: { action: 'restart' } }))
      .toMatchObject({ ok: false, errorCode: 'CANNOT_CONTROL_SELF' });
  });

  it('reads and updates profile, model, switches, and wallpaper with optimistic version locking', async () => {
    const { ports, spies } = makePorts();
    const core = createTeammateManagementCore(ports);

    const read = await core.manageProfile({ callerSessionId: 't1', teammateId: 'bot-grok', operation: { action: 'get' } });
    expect(read).toMatchObject({
      ok: true,
      teammate_id: 'bot-grok',
      profile: { name: 'Grok', version: 3 },
      memory: { enabled: true },
      input_handoff: true,
    });

    const stale = await core.manageProfile({
      callerSessionId: 't1',
      teammateId: 'bot-grok',
      operation: { action: 'update', expected_version: 2, name: 'Grok 2' },
    });
    expect(stale).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });

    const updated = await core.manageProfile({
      callerSessionId: 't1',
      teammateId: 'bot-grok',
      operation: {
        action: 'update',
        expected_version: 3,
        name: 'Grok 2',
        model_chain: [{ id: 'codex:gpt-5', effort: 'high' }],
        memory_enabled: false,
        input_handoff: false,
        wallpaper: { wallpaper_id: 'paper', wallpaper_overlay: 0.4 },
      },
    });
    expect(updated).toMatchObject({ ok: true, action: 'updated', version: 4 });
    expect(spies.updateProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'bot-grok',
        name: 'Grok 2',
        acceptSavedModelSelectionVersion: 3,
        capabilities: expect.objectContaining({ memory: false, inputHandoff: false }),
      }),
      3,
    );
    expect(spies.patchWallpaper).toHaveBeenCalledWith('bot-grok', { wallpaperId: 'paper', wallpaperOverlay: 0.4 }, expect.any(Function));

    await core.manageProfile({
      callerSessionId: 't1',
      teammateId: 'bot-grok',
      operation: { action: 'update', expected_version: 3, wallpaper: { follow_app: true } },
    });
    expect(spies.resetWallpaper).toHaveBeenCalled();
  });

  it('forwards the avatar precondition and stops before wallpaper changes on conflict', async () => {
    const { ports, spies } = makePorts();
    spies.updateProfile.mockRejectedValueOnce(Object.assign(new Error('Avatar changed'), { code: 'PRECONDITION_FAILED' }));
    const result = await createTeammateManagementCore(ports).manageProfile({
      callerSessionId: 't1',
      teammateId: 'bot-grok',
      operation: {
        action: 'update', expected_version: 3, avatar: '🦊', expected_avatar: '🐼',
        name: 'New name', wallpaper: { follow_app: true },
      },
    });
    expect(spies.updateProfile).toHaveBeenCalledWith({
      id: 'bot-grok', avatar: '🦊', expectedAvatar: '🐼', name: 'New name',
    }, 3);
    expect(result).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });
    expect(spies.resetWallpaper).not.toHaveBeenCalled();
  });

  it('applies a managed cindy-media avatar URL through setAvatarFromMedia without calling updateProfile', async () => {
    const avatarUrl = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    const { ports, spies } = makePorts();
    const core = createTeammateManagementCore(ports);
    const result = await core.manageProfile({
      callerSessionId: 't1',
      teammateId: 'bot-grok',
      operation: {
        action: 'update',
        expected_version: 3,
        avatar: avatarUrl,
        expected_avatar: '🤖',
      },
    });
    expect(result).toMatchObject({ ok: true, action: 'updated', version: 3 });
    expect(spies.setAvatarFromMedia).toHaveBeenCalledWith({
      callerSessionId: 't1',
      botId: 'bot-grok',
      avatarUrl,
      expectedVersion: 3,
      expectedAvatar: '🤖',
      assertCurrent: expect.any(Function),
    });
    expect(spies.updateProfile).not.toHaveBeenCalled();
  });

  it('updates a managed avatar first and forwards its resulting version to remaining profile fields', async () => {
    const avatarUrl = `cindy-media://blobs/${'b'.repeat(64)}.jpg`;
    const { ports, spies } = makePorts();
    spies.setAvatarFromMedia.mockResolvedValueOnce(makeProfile({ avatar: avatarUrl, currentVersion: 4 }));
    spies.updateProfile.mockResolvedValueOnce(makeProfile({ avatar: avatarUrl, name: 'Grok 2', currentVersion: 5 }));
    const result = await createTeammateManagementCore(ports).manageProfile({
      callerSessionId: 't1',
      teammateId: 'bot-grok',
      operation: {
        action: 'update',
        expected_version: 3,
        avatar: avatarUrl,
        expected_avatar: '🤖',
        name: 'Grok 2',
        model_chain: [{ id: 'codex:gpt-5', effort: 'high' }],
      },
    });
    expect(result).toMatchObject({ ok: true, action: 'updated', version: 5 });
    expect(spies.setAvatarFromMedia).toHaveBeenCalledTimes(1);
    expect(spies.updateProfile).toHaveBeenCalledWith(
      {
        id: 'bot-grok',
        acceptSavedModelSelectionVersion: 4,
        name: 'Grok 2',
        capabilities: expect.objectContaining({
          modelChainOverride: expect.any(Array),
          modelOverride: null,
        }),
      },
      4,
    );
  });

  it('stops before profile or wallpaper edits when setAvatarFromMedia rejects', async () => {
    const avatarUrl = `cindy-media://blobs/${'c'.repeat(64)}.webp`;
    const { ports, spies } = makePorts();
    spies.setAvatarFromMedia.mockRejectedValueOnce(Object.assign(new Error('No access'), { code: 'PERMISSION_DENIED' }));
    const result = await createTeammateManagementCore(ports).manageProfile({
      callerSessionId: 't1',
      teammateId: 'bot-grok',
      operation: {
        action: 'update',
        expected_version: 3,
        avatar: avatarUrl,
        name: 'Should not save',
        wallpaper: { follow_app: true },
      },
    });
    expect(result).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(spies.updateProfile).not.toHaveBeenCalled();
    expect(spies.resetWallpaper).not.toHaveBeenCalled();
  });

  it('keeps the existing updateProfile path when managed avatar URL is unchanged', async () => {
    const avatarUrl = `cindy-media://blobs/${'d'.repeat(64)}.png`;
    const { ports, spies } = makePorts({
      readProfile: async () => makeProfile({ avatar: avatarUrl, currentVersion: 3 }),
    });
    const result = await createTeammateManagementCore(ports).manageProfile({
      callerSessionId: 't1',
      teammateId: 'bot-grok',
      operation: {
        action: 'update',
        expected_version: 3,
        avatar: avatarUrl,
        name: 'Same avatar',
      },
    });
    expect(result).toMatchObject({ ok: true, action: 'updated', version: 4 });
    expect(spies.setAvatarFromMedia).not.toHaveBeenCalled();
    expect(spies.updateProfile).toHaveBeenCalledWith(
      { id: 'bot-grok', avatar: avatarUrl, name: 'Same avatar' },
      3,
    );
  });

  it('manages capabilities, personal skills (including enable/disable), projects, memory, voice, and channels', async () => {
    const { ports, spies } = makePorts();
    const core = createTeammateManagementCore(ports);

    expect(await core.manageCapabilities({
      callerSessionId: 't1',
      teammateId: 'bot-grok',
      operation: { action: 'set_capability', kind: 'toolset', id: 'memory', joined: false },
    })).toMatchObject({ ok: false, errorCode: 'CAPABILITY_NOT_SELECTABLE' });

    expect(await core.manageCapabilities({
      callerSessionId: 't1',
      teammateId: 'bot-grok',
      operation: { action: 'set_capability', kind: 'toolset', id: 'github', joined: true },
    })).toMatchObject({ ok: true, id: 'github', joined: true });

    expect(await core.manageCapabilities({
      callerSessionId: 't1',
      teammateId: 'bot-grok',
      operation: { action: 'set_skill_enabled', slug: 'daily-brief', enabled: false },
    })).toMatchObject({ ok: true, slug: 'daily-brief', enabled: false });
    expect(spies.setSkillEnabled).toHaveBeenCalledWith('bot-grok', 'daily-brief', false);

    expect(await core.manageCapabilities({
      callerSessionId: 't1',
      teammateId: 'bot-grok',
      operation: { action: 'set_project', project_id: 'b'.repeat(64), linked: true },
    })).toMatchObject({ ok: true, action: 'linked' });

    expect(await core.manageMemory({
      callerSessionId: 't1',
      teammateId: 'bot-grok',
      operation: { action: 'delete', filename: 'user_pref.md', expected_updated_at: '2026-12-17T00:00:00Z' },
    })).toMatchObject({ ok: true, action: 'deleted' });

    expect(await core.manageVoice({
      callerSessionId: 't1',
      teammateId: 'bot-grok',
      request: { action: 'apply', revision: 'c'.repeat(64), sentencePlayback: true },
    })).toMatchObject({ ok: true, teammate_id: 'bot-grok' });
    expect(spies.setVoicePreference).toHaveBeenCalled();

    const foreignConn = await core.manageChannels({
      callerSessionId: 't1',
      teammateId: 'bot-grok',
      operation: { action: 'remove_connection', connection_id: 'conn-other' },
    });
    expect(foreignConn).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });

    expect(await core.manageChannels({
      callerSessionId: 't1',
      teammateId: 'bot-grok',
      operation: { action: 'set_group_activation', connection_id: 'conn-1', chat_id: 'invalid-id', mode: 'always' },
    })).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });

    expect(await core.manageChannels({
      callerSessionId: 't1',
      teammateId: 'bot-grok',
      operation: { action: 'set_group_activation', connection_id: 'conn-1', chat_id: '-100123456', mode: 'always' },
    })).toMatchObject({ ok: true, action: 'updated' });
    expect(spies.setGroupActivation).toHaveBeenCalledWith('conn-1', '-100123456', 'always');

    expect(await core.manageChannels({
      callerSessionId: 't1',
      teammateId: 'bot-grok',
      operation: { action: 'set_x_companion', assigned: true },
    })).toMatchObject({ ok: true, action: 'updated', assigned: true });
    expect(spies.setXCompanion).toHaveBeenCalledWith('bot-grok', null);
  });

  it('denies shared tasks and non-owner channel lanes', async () => {
    const sharedCore = createTeammateManagementCore(makePorts({ isSharedTask: () => true }).ports);
    expect(await sharedCore.manageProfile({ callerSessionId: 's1', teammateId: 'bot-grok', operation: { action: 'get' } }))
      .toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });

    const laneCore = createTeammateManagementCore(makePorts({ isChannelLaneNonOwner: () => true }).ports);
    expect(await laneCore.deleteTeammate({ callerSessionId: 's1', teammateId: 'bot-grok', confirmName: 'Grok', keepLocalProject: false }))
      .toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
  });
});
