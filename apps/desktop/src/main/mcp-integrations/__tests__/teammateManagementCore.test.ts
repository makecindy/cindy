import { describe, expect, it, vi } from 'vitest';
import type { BotModelRoute } from '../../../shared/botModelChain.js';
import { readExplicitBotModelChain } from '../../maker-host/bot-model-chain-settingsCore.js';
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
      { expectedActorId: 'actor-1' },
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

  it('reports legacy chain-only profiles as overrides using the stored capabilities', async () => {
    const legacyRoute: BotModelRoute = { harness: 'pi', providerId: 'legacy-provider', model: 'legacy-model', effort: 'high', fastMode: false };
    const defaultRoute: BotModelRoute = { harness: 'claude', providerId: null, model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false };
    const { ports } = makePorts({
      readProfile: async (botId) => (botId === 'bot-grok' ? makeProfile({
        capabilities: {
          ...makeProfile().capabilities,
          modelChain: [legacyRoute],
          modelChainOverride: null,
          modelOverride: null,
        },
        modelConfig: { modelChain: [legacyRoute] },
      }) : null),
      readExplicitModelChain: readExplicitBotModelChain,
      readEffectiveModelChain: async (config) => readExplicitBotModelChain(config) ?? [defaultRoute],
    });
    const result = await createTeammateManagementCore(ports).manageProfile({
      callerSessionId: 't1',
      teammateId: 'bot-grok',
      operation: { action: 'get' },
    });
    expect(result).toMatchObject({
      ok: true,
      model: { source: 'override', candidates: [legacyRoute] },
    });
  });

  it('resolves cloud actor aliases before self-deletion and local lifecycle routing', async () => {
    const selfByActorId = makePorts({ readCallerBotLink: async () => ({ botId: 'bot-grok', role: 'canonical' }) });
    const selfCore = createTeammateManagementCore(selfByActorId.ports);
    expect(await selfCore.deleteTeammate({
      callerSessionId: 'task-self',
      teammateId: 'actor-1',
      confirmName: 'Grok',
      keepLocalProject: false,
    })).toMatchObject({ ok: false, errorCode: 'CANNOT_DELETE_SELF' });
    expect(selfByActorId.spies.runLifecycle).not.toHaveBeenCalled();
    expect(selfByActorId.spies.deleteCompanion).not.toHaveBeenCalled();

    const selfReverse = makePorts({ readCallerBotLink: async () => ({ botId: 'actor-1', role: 'canonical' }) });
    expect(await createTeammateManagementCore(selfReverse.ports).deleteTeammate({
      callerSessionId: 'task-self',
      teammateId: 'bot-grok',
      confirmName: 'Grok',
      keepLocalProject: false,
    })).toMatchObject({ ok: false, errorCode: 'CANNOT_DELETE_SELF' });

    const localViaAlias = makePorts({
      readProfile: async (botId) => (botId === 'bot-grok' ? makeProfile({ name: 'Grok Local' }) : null),
    });
    const localViaAliasCore = createTeammateManagementCore(localViaAlias.ports);
    expect(await localViaAliasCore.deleteTeammate({
      callerSessionId: 'task-1',
      teammateId: 'actor-1',
      confirmName: 'Grok',
      keepLocalProject: false,
    })).toMatchObject({ ok: false, errorCode: 'CONFIRM_NAME_MISMATCH' });
    expect(localViaAlias.spies.deleteCompanion).not.toHaveBeenCalled();

    expect(await localViaAliasCore.deleteTeammate({
      callerSessionId: 'task-1',
      teammateId: 'actor-1',
      confirmName: 'Grok Local',
      keepLocalProject: true,
    })).toMatchObject({
      ok: true,
      action: 'deleted',
      scope: 'local',
      teammate_id: 'bot-grok',
      name: 'Grok Local',
    });
    expect(localViaAlias.spies.runLifecycle).toHaveBeenCalledWith(
      expect.objectContaining({ botId: 'bot-grok', action: 'delete', confirmName: 'Grok Local' }),
      expect.any(Function),
      { expectedActorId: 'actor-1' },
    );
    expect(localViaAlias.spies.deleteCompanion).not.toHaveBeenCalled();

    const deletingLocal = makePorts({
      readProfile: async (botId) => (botId === 'bot-grok' ? makeProfile({ status: 'deleting' }) : null),
    });
    expect(await createTeammateManagementCore(deletingLocal.ports).deleteTeammate({
      callerSessionId: 'task-1',
      teammateId: 'actor-1',
      confirmName: 'Grok',
      keepLocalProject: false,
    })).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });
    expect(deletingLocal.spies.deleteCompanion).not.toHaveBeenCalled();
  });

  it('routes shadowed and cloud-only aliases to cloud deletion and ignores disabled cloud snapshots', async () => {
    const shadowedSetup = makePorts();
    shadowedSetup.ports.cloud.isShadowed = (botId) => botId === 'bot-grok';
    const shadowedCore = createTeammateManagementCore(shadowedSetup.ports);
    expect(await shadowedCore.deleteTeammate({
      callerSessionId: 'task-1',
      teammateId: 'actor-1',
      confirmName: 'Grok',
      keepLocalProject: false,
    })).toMatchObject({ ok: true, action: 'deleted', scope: 'cloud', teammate_id: 'bot-grok' });
    expect(shadowedSetup.spies.runLifecycle).not.toHaveBeenCalled();
    expect(shadowedSetup.spies.deleteCompanion).toHaveBeenCalledWith('actor-1', { keepLocalProject: false });
    expect(await shadowedCore.manageProfile({
      callerSessionId: 'task-1',
      teammateId: 'actor-1',
      operation: { action: 'get' },
    })).toMatchObject({ ok: false, errorCode: 'HOME_CONFLICT' });

    const cloudOnlySetup = makePorts();
    const cloudOnlyCore = createTeammateManagementCore(cloudOnlySetup.ports);
    expect(await cloudOnlyCore.deleteTeammate({
      callerSessionId: 'task-1',
      teammateId: 'actor-2',
      confirmName: 'CloudBuddy',
      keepLocalProject: false,
    })).toMatchObject({ ok: true, action: 'deleted', scope: 'cloud', teammate_id: 'bot-remote' });
    expect(cloudOnlySetup.spies.deleteCompanion).toHaveBeenCalledWith('actor-2', { keepLocalProject: false });

    const ambiguousLocalSetup = makePorts();
    ambiguousLocalSetup.ports.cloud.snapshot = () => ({
      enabled: true,
      selfDeviceId: 'mac-1',
      humanActorId: 'human-1',
      actors: [
        { id: 'actor-1', externalId: 'bot-grok', name: 'Grok', avatar: null, homeDeviceId: 'mac-1' },
        { id: 'actor-1-dup', externalId: 'bot-grok', name: 'Grok', avatar: null, homeDeviceId: 'mac-2' },
      ],
      demotedBotIds: [],
    });
    const ambiguousLocalCore = createTeammateManagementCore(ambiguousLocalSetup.ports);
    expect(await ambiguousLocalCore.deleteTeammate({
      callerSessionId: 'task-1',
      teammateId: 'actor-1-dup',
      confirmName: 'Grok',
      keepLocalProject: false,
    })).toMatchObject({ ok: true, action: 'deleted', scope: 'cloud', teammate_id: 'bot-grok' });
    expect(ambiguousLocalSetup.spies.runLifecycle).not.toHaveBeenCalled();
    expect(ambiguousLocalSetup.spies.deleteCompanion).toHaveBeenCalledWith('actor-1-dup', { keepLocalProject: false });

    const collidingActorsSetup = makePorts({ readProfile: async () => null });
    collidingActorsSetup.ports.cloud.snapshot = () => ({
      enabled: true,
      selfDeviceId: 'mac-1',
      humanActorId: 'human-1',
      actors: [
        { id: 'shared-id', externalId: 'bot-first', name: 'First', avatar: null, homeDeviceId: 'mac-2' },
        { id: 'actor-second', externalId: 'shared-id', name: 'Second', avatar: null, homeDeviceId: 'mac-2' },
      ],
      demotedBotIds: [],
    });
    expect(await createTeammateManagementCore(collidingActorsSetup.ports).deleteTeammate({
      callerSessionId: 'task-1',
      teammateId: 'shared-id',
      confirmName: 'Second',
      keepLocalProject: false,
    })).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });
    expect(collidingActorsSetup.spies.deleteCompanion).not.toHaveBeenCalled();

    const collidingLocalSetup = makePorts({
      readProfile: async (botId) => (botId === 'shared-id' ? makeProfile({ id: 'shared-id', name: 'Second' }) : null),
    });
    collidingLocalSetup.ports.cloud.snapshot = () => ({
      enabled: true,
      selfDeviceId: 'mac-1',
      humanActorId: 'human-1',
      actors: [
        { id: 'shared-id', externalId: 'bot-first', name: 'First', avatar: null, homeDeviceId: 'mac-1' },
        { id: 'actor-second', externalId: 'shared-id', name: 'Second', avatar: null, homeDeviceId: 'mac-1' },
      ],
      demotedBotIds: [],
    });
    expect(await createTeammateManagementCore(collidingLocalSetup.ports).deleteTeammate({
      callerSessionId: 'task-1',
      teammateId: 'actor-second',
      confirmName: 'Second',
      keepLocalProject: false,
    })).toMatchObject({ ok: true, action: 'deleted', scope: 'cloud', teammate_id: 'shared-id' });
    expect(collidingLocalSetup.spies.runLifecycle).not.toHaveBeenCalled();
    expect(collidingLocalSetup.spies.deleteCompanion).toHaveBeenCalledWith('actor-second', { keepLocalProject: false });

    let aliasDisabledMidFlight = false;
    const staleAliasSetup = makePorts({
      readProfile: async (botId) => {
        if (botId === 'bot-grok') {
          aliasDisabledMidFlight = true;
          return makeProfile();
        }
        return null;
      },
    });
    staleAliasSetup.ports.cloud.snapshot = () => ({
      enabled: !aliasDisabledMidFlight,
      selfDeviceId: 'mac-1',
      humanActorId: 'human-1',
      actors: [{ id: 'actor-1', externalId: 'bot-grok', name: 'Grok', avatar: null, homeDeviceId: 'mac-1' }],
      demotedBotIds: [],
    });
    expect(await createTeammateManagementCore(staleAliasSetup.ports).deleteTeammate({
      callerSessionId: 'task-1',
      teammateId: 'actor-1',
      confirmName: 'Grok',
      keepLocalProject: false,
    })).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
    expect(staleAliasSetup.spies.runLifecycle).not.toHaveBeenCalled();
    expect(staleAliasSetup.spies.deleteCompanion).not.toHaveBeenCalled();

    const orphanAndDupSetup = makePorts();
    orphanAndDupSetup.ports.cloud.snapshot = () => ({
      enabled: true,
      selfDeviceId: 'mac-1',
      humanActorId: 'human-1',
      actors: [
        { id: 'actor-orphan', externalId: '', name: 'Orphan', avatar: null, homeDeviceId: 'mac-2' },
        { id: 'actor-dup-a', externalId: 'bot-dup', name: 'DupA', avatar: null, homeDeviceId: 'mac-2' },
        { id: 'actor-dup-b', externalId: 'bot-dup', name: 'DupB', avatar: null, homeDeviceId: 'mac-2' },
      ],
      demotedBotIds: [],
    });
    const orphanCore = createTeammateManagementCore(orphanAndDupSetup.ports);
    expect(await orphanCore.deleteTeammate({
      callerSessionId: 'task-1',
      teammateId: 'actor-orphan',
      confirmName: 'Orphan',
      keepLocalProject: false,
    })).toMatchObject({ ok: true, action: 'deleted', scope: 'cloud', teammate_id: 'actor-orphan' });
    expect(orphanAndDupSetup.spies.deleteCompanion).toHaveBeenCalledWith('actor-orphan', { keepLocalProject: false });
    expect(await orphanCore.deleteTeammate({
      callerSessionId: 'task-1',
      teammateId: 'actor-dup-b',
      confirmName: 'DupB',
      keepLocalProject: false,
    })).toMatchObject({ ok: true, action: 'deleted', scope: 'cloud', teammate_id: 'bot-dup' });
    expect(orphanAndDupSetup.spies.deleteCompanion).toHaveBeenCalledWith('actor-dup-b', { keepLocalProject: false });

    const disabledSetup = makePorts();
    disabledSetup.ports.cloud.snapshot = () => ({
      enabled: false,
      selfDeviceId: 'mac-1',
      humanActorId: null,
      actors: [{ id: 'actor-1', externalId: 'bot-grok', name: 'Grok', avatar: null, homeDeviceId: 'mac-1' }],
      demotedBotIds: [],
    });
    const disabledCore = createTeammateManagementCore(disabledSetup.ports);
    expect(await disabledCore.deleteTeammate({
      callerSessionId: 'task-1',
      teammateId: 'actor-1',
      confirmName: 'Grok',
      keepLocalProject: false,
    })).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
    expect(await disabledCore.manageProfile({
      callerSessionId: 'task-1',
      teammateId: 'bot-grok',
      operation: { action: 'get' },
    })).toMatchObject({ ok: true, teammate_id: 'bot-grok', cloud_sync: { cloud_enabled: false, home_device_id: null } });
  });

  it('resolves cloud actor aliases in controlTeammate and blocks self pause/restart via alias', async () => {
    const selfControl = makePorts({ readCallerBotLink: async () => ({ botId: 'bot-grok', role: 'canonical' }) });
    const selfCore = createTeammateManagementCore(selfControl.ports);
    expect(await selfCore.controlTeammate({
      callerSessionId: 'task-self',
      teammateId: 'actor-1',
      operation: { action: 'pause' },
    })).toMatchObject({ ok: false, errorCode: 'CANNOT_CONTROL_SELF' });
    expect(await selfCore.controlTeammate({
      callerSessionId: 'task-self',
      teammateId: 'actor-1',
      operation: { action: 'restart' },
    })).toMatchObject({ ok: false, errorCode: 'CANNOT_CONTROL_SELF' });
    expect(selfControl.spies.runLifecycle).not.toHaveBeenCalled();

    const otherControl = makePorts();
    const otherCore = createTeammateManagementCore(otherControl.ports);
    expect(await otherCore.controlTeammate({
      callerSessionId: 'task-1',
      teammateId: 'actor-1',
      operation: { action: 'set_cloud_sync', enabled: false, clear_cloud: true },
    })).toMatchObject({ ok: true, action: 'set_cloud_sync', teammate_id: 'bot-grok', enabled: false, clear_cloud: true });
    expect(otherControl.spies.setCloudSync).toHaveBeenCalledWith('bot-grok', false, { clearCloud: true });

    let cloudEnabledDuringRead = false;
    const midFlightSelfControl = makePorts({
      readCallerBotLink: async () => ({ botId: 'bot-grok', role: 'canonical' }),
      readProfile: async (botId) => {
        if (!cloudEnabledDuringRead) {
          cloudEnabledDuringRead = true;
          return null;
        }
        return botId === 'bot-grok' ? makeProfile() : null;
      },
    });
    midFlightSelfControl.ports.cloud.snapshot = () => ({
      enabled: cloudEnabledDuringRead,
      selfDeviceId: 'mac-1',
      humanActorId: 'human-1',
      actors: [{ id: 'actor-1', externalId: 'bot-grok', name: 'Grok', avatar: null, homeDeviceId: 'mac-1' }],
      demotedBotIds: [],
    });
    expect(await createTeammateManagementCore(midFlightSelfControl.ports).controlTeammate({
      callerSessionId: 'task-self',
      teammateId: 'actor-1',
      operation: { action: 'pause' },
    })).toMatchObject({ ok: false, errorCode: 'CANNOT_CONTROL_SELF' });
    expect(midFlightSelfControl.spies.runLifecycle).not.toHaveBeenCalled();
  });

  it('rejects mid-flight alias rebinding and revalidates aliases under lifecycle lock', async () => {
    let reboundDuringRead = false;
    const reboundDuringReadSetup = makePorts({
      readProfile: async (botId) => {
        if (botId === 'bot-grok') {
          reboundDuringRead = true;
          return makeProfile();
        }
        return null;
      },
    });
    reboundDuringReadSetup.ports.cloud.snapshot = () => ({
      enabled: true,
      selfDeviceId: 'mac-1',
      humanActorId: 'human-1',
      actors: [
        {
          id: 'actor-1',
          externalId: reboundDuringRead ? 'bot-other' : 'bot-grok',
          name: 'Grok',
          avatar: null,
          homeDeviceId: 'mac-1',
        },
      ],
      demotedBotIds: [],
    });
    expect(await createTeammateManagementCore(reboundDuringReadSetup.ports).deleteTeammate({
      callerSessionId: 'task-1',
      teammateId: 'actor-1',
      confirmName: 'Grok',
      keepLocalProject: false,
    })).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });
    expect(reboundDuringReadSetup.spies.runLifecycle).not.toHaveBeenCalled();
    expect(reboundDuringReadSetup.spies.deleteCompanion).not.toHaveBeenCalled();

    let lateStage = 0;
    const lateReboundSetup = makePorts({
      readProfile: async (botId) => {
        if (botId === 'actor-1') {
          lateStage = 1;
          return null;
        }
        if (botId === 'bot-grok') {
          lateStage = 2;
          return makeProfile();
        }
        return null;
      },
    });
    lateReboundSetup.ports.cloud.snapshot = () => ({
      enabled: lateStage >= 1,
      selfDeviceId: 'mac-1',
      humanActorId: 'human-1',
      actors: [
        {
          id: 'actor-1',
          externalId: lateStage >= 2 ? 'bot-other' : 'bot-grok',
          name: 'Grok',
          avatar: null,
          homeDeviceId: 'mac-1',
        },
      ],
      demotedBotIds: [],
    });
    expect(await createTeammateManagementCore(lateReboundSetup.ports).deleteTeammate({
      callerSessionId: 'task-1',
      teammateId: 'actor-1',
      confirmName: 'Grok',
      keepLocalProject: false,
    })).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });
    expect(lateReboundSetup.spies.runLifecycle).not.toHaveBeenCalled();
    expect(lateReboundSetup.spies.deleteCompanion).not.toHaveBeenCalled();

    let lockStageRebound = false;
    const lockReboundDelete = makePorts({
      runLifecycle: vi.fn(async (req, beforeRun) => {
        lockStageRebound = true;
        await beforeRun();
        return {
          botId: req.botId,
          action: req.action,
          status: 'deleted' as const,
          affected: { sessions: 0, routes: 0, automations: 0, delegations: 0, deliveries: 0, worktrees: 0 },
        };
      }),
    });
    lockReboundDelete.ports.cloud.snapshot = () => ({
      enabled: true,
      selfDeviceId: 'mac-1',
      humanActorId: 'human-1',
      actors: [
        {
          id: 'actor-1',
          externalId: lockStageRebound ? 'bot-other' : 'bot-grok',
          name: 'Grok',
          avatar: null,
          homeDeviceId: 'mac-1',
        },
      ],
      demotedBotIds: [],
    });
    expect(await createTeammateManagementCore(lockReboundDelete.ports).deleteTeammate({
      callerSessionId: 'task-1',
      teammateId: 'actor-1',
      confirmName: 'Grok',
      keepLocalProject: false,
    })).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });

    let movedHomeBeforeLock = false;
    const lockShadowedControl = makePorts({
      runLifecycle: vi.fn(async (req, beforeRun) => {
        movedHomeBeforeLock = true;
        await beforeRun();
        return {
          botId: req.botId,
          action: req.action,
          status: 'paused' as const,
          affected: { sessions: 0, routes: 0, automations: 0, delegations: 0, deliveries: 0, worktrees: 0 },
        };
      }),
    });
    lockShadowedControl.ports.cloud.snapshot = () => ({
      enabled: true,
      selfDeviceId: 'mac-1',
      humanActorId: 'human-1',
      actors: [
        {
          id: 'actor-1',
          externalId: 'bot-grok',
          name: 'Grok',
          avatar: null,
          homeDeviceId: movedHomeBeforeLock ? 'mac-2' : 'mac-1',
        },
      ],
      demotedBotIds: [],
    });
    expect(await createTeammateManagementCore(lockShadowedControl.ports).controlTeammate({
      callerSessionId: 'task-1',
      teammateId: 'actor-1',
      operation: { action: 'pause' },
    })).toMatchObject({ ok: false, errorCode: 'HOME_CONFLICT' });

    let reboundDuringInitialRead = false;
    const initialReadRebound = makePorts({
      readProfile: async (botId) => {
        if (botId === 'actor-1') {
          reboundDuringInitialRead = true;
          return null;
        }
        return botId === 'bot-other' ? makeProfile({ id: 'bot-other', name: 'Other' }) : null;
      },
    });
    initialReadRebound.ports.cloud.snapshot = () => ({
      enabled: true,
      selfDeviceId: 'mac-1',
      humanActorId: 'human-1',
      actors: [
        {
          id: 'actor-1',
          externalId: reboundDuringInitialRead ? 'bot-other' : 'bot-grok',
          name: reboundDuringInitialRead ? 'Other' : 'Grok',
          avatar: null,
          homeDeviceId: 'mac-1',
        },
      ],
      demotedBotIds: [],
    });
    expect(await createTeammateManagementCore(initialReadRebound.ports).controlTeammate({
      callerSessionId: 'task-1',
      teammateId: 'actor-1',
      operation: { action: 'pause' },
    })).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });
    expect(initialReadRebound.spies.runLifecycle).not.toHaveBeenCalled();

    let resolvedAmbiguityDuringDeleteRead = false;
    const initiallyAmbiguousLateDelete = makePorts({
      readProfile: async (botId) => {
        if (botId === 'actor-1') {
          resolvedAmbiguityDuringDeleteRead = true;
          return null;
        }
        return botId === 'bot-other' ? makeProfile({ id: 'bot-other', name: 'Grok' }) : null;
      },
    });
    initiallyAmbiguousLateDelete.ports.cloud.snapshot = () => ({
      enabled: true,
      selfDeviceId: 'mac-1',
      humanActorId: 'human-1',
      actors: resolvedAmbiguityDuringDeleteRead
        ? [{ id: 'actor-1', externalId: 'bot-other', name: 'Grok', avatar: null, homeDeviceId: 'mac-1' }]
        : [
            { id: 'actor-1', externalId: 'bot-grok', name: 'Grok', avatar: null, homeDeviceId: 'mac-1' },
            { id: 'actor-dup', externalId: 'bot-grok', name: 'Grok Dup', avatar: null, homeDeviceId: 'mac-1' },
          ],
      demotedBotIds: [],
    });
    expect(await createTeammateManagementCore(initiallyAmbiguousLateDelete.ports).deleteTeammate({
      callerSessionId: 'task-1',
      teammateId: 'actor-1',
      confirmName: 'Grok',
      keepLocalProject: false,
    })).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });
    expect(initiallyAmbiguousLateDelete.spies.runLifecycle).not.toHaveBeenCalled();
  });
});
