import { describe, expect, it } from 'vitest';
import {
  GHOST_HOST_CAPABILITIES_PROTOCOL_VERSION,
  buildGhostHostCapabilities,
  deriveGhostSessionContext,
  deriveGhostSessionTaskKind,
  toGhostSessionContextSnapshot,
} from '../hostCapabilities.js';

describe('hostCapabilities protocol contracts', () => {
  it.each([
    '/profile/device-share-workspaces/5dae147a-fd24-468d-b9ab-e38ad5169064/',
    'C:\\profile\\device-share-workspaces\\5dae147a-fd24-468d-b9ab-e38ad5169064\\.cindy-device-share',
    '/profile/device-share-workspaces/5DAE147A-FD24-768D-B9AB-E38AD5169064/sub',
    '/profile/device-share-workspaces/00000000-0000-0000-0000-000000000000',
    '/profile/device-share-workspaces/ffffffff-ffff-ffff-ffff-ffffffffffff/sub',
  ])('redacts shared staging paths from snapshots and fallbacks at %s', workingDir => {
    const redacted = { session_id: 's', workdir: null, workdir_is_local: false, workdir_is_read_only: true };
    expect(deriveGhostSessionContext('s', null, { workingDir, remoteHostId: null, workdirIsReadOnly: false })).toEqual(redacted);
    expect(deriveGhostSessionContext('s', workingDir, null)).toEqual(redacted);
  });

  it.each([
    '/profile/device-share-workspaces/5dae147a-fd24-468d-b9ab-e38ad5169064-copy/src',
    '/work/device-share-workspaces/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/src',
    '/work/device-share-workspaces/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/src',
  ])('preserves local projects without a valid staging ID at %s', workingDir => {
    expect(deriveGhostSessionContext('s', null, { workingDir, remoteHostId: null, workdirIsReadOnly: false })).toEqual({
      session_id: 's', workdir: workingDir, workdir_is_local: true, workdir_is_read_only: false,
    });
  });

  it('describes shared paths as remote read-only data and never exposes the local staging directory', () => {
    const placeholder = '/profile/device-share-workspaces/5dae147a-fd24-468d-b9ab-e38ad5169064';
    const snapshot = { workingDir: placeholder, remoteHostId: null, workdirIsReadOnly: false };
    expect(deriveGhostSessionContext('s', null, snapshot)).toEqual({
      session_id: 's', workdir: null, workdir_is_local: false, workdir_is_read_only: true,
    });
    expect(deriveGhostSessionContext('s', null, { ...snapshot,
      sharedWorkspace: { projectRoot: '/repo', workingDir: '/repo/task', platform: 'linux' } })).toEqual({
      session_id: 's', workdir: '/repo/task', workdir_is_local: false, workdir_is_read_only: true,
      shared_workspace: { project_root: '/repo', platform: 'linux' },
    });
  });

  it('classifies task kinds from session source, orca role, and companion link', () => {
    expect(deriveGhostSessionTaskKind({ source: 'desktop' })).toBe('chat');
    expect(deriveGhostSessionTaskKind({ source: 'feishu' })).toBe('im');
    expect(deriveGhostSessionTaskKind({ source: 'slack' })).toBe('im');
    expect(deriveGhostSessionTaskKind({ source: 'wechat' })).toBe('im');
    expect(deriveGhostSessionTaskKind({ source: 'scheduler' })).toBe('scheduler');
    expect(deriveGhostSessionTaskKind({ source: 'learn' })).toBe('learn');
    expect(deriveGhostSessionTaskKind({ source: 'plugin' })).toBe('plugin_task');
    expect(deriveGhostSessionTaskKind({ source: 'plugin-page' })).toBe('plugin_task');
    expect(deriveGhostSessionTaskKind({ source: 'bot' })).toBe('companion');
    expect(deriveGhostSessionTaskKind({ source: 'desktop', isCompanion: true })).toBe('companion');
    expect(deriveGhostSessionTaskKind({ source: 'desktop', orcaRole: 'lead' })).toBe('orca_lead');
    expect(deriveGhostSessionTaskKind({ source: 'bot', orcaRole: 'worker', isCompanion: true })).toBe('orca_worker');
  });

  it('derives unified read-only session context with fail-closed defaults and full snapshot fields', () => {
    expect(deriveGhostSessionContext(null, '/proj', null)).toEqual({
      session_id: null,
      workdir: '/proj',
      workdir_is_local: false,
      workdir_is_read_only: true,
    });

    const input = toGhostSessionContextSnapshot(
      {
        workingDir: '/repo',
        remoteHostId: null,
        workspaceKind: 'project',
        status: 'active',
        source: 'desktop',
        orcaRole: null,
        titleSource: 'user',
        pinnedAt: 1733100000000,
        hiddenAt: null,
        worktreePath: '/repo/.worktrees/feat',
        hasTags: true,
        isCompanion: false,
      },
      { workdirIsReadOnly: false, goalActive: true },
    );

    expect(deriveGhostSessionContext('s1', null, input)).toEqual({
      session_id: 's1',
      workdir: '/repo',
      workdir_is_local: true,
      workdir_is_read_only: false,
      goal_active: true,
      workspace_kind: 'project',
      task_kind: 'chat',
      has_tags: true,
      title_customized: true,
      pinned: true,
      archived: false,
      hidden: false,
      has_worktree: true,
    });

    const untagged = toGhostSessionContextSnapshot(
      {
        workingDir: '/repo',
        remoteHostId: 'ssh-box',
        workspaceKind: 'dialogue',
        status: 'archived',
        source: 'feishu',
        orcaRole: null,
        titleSource: 'auto',
        pinnedAt: null,
        hiddenAt: 1733100000000,
        worktreePath: null,
        hasTags: false,
        isCompanion: false,
      },
      { workdirIsReadOnly: true, goalActive: false },
    );

    expect(deriveGhostSessionContext('s2', null, untagged)).toEqual({
      session_id: 's2',
      workdir: '/repo',
      workdir_is_local: false,
      workdir_is_read_only: true,
      workspace_kind: 'dialogue',
      task_kind: 'im',
      has_tags: false,
      title_customized: false,
      pinned: false,
      archived: true,
      hidden: true,
      has_worktree: false,
    });
  });

  it('adds optional remote device identity and keeps remote workdir non-local without changing local output', () => {
    expect(deriveGhostSessionContext('remote-session', null, null, 'device-b')).toEqual({
      session_id: 'remote-session',
      device_id: 'device-b',
      workdir: null,
      workdir_is_local: false,
      workdir_is_read_only: true,
    });
    expect(deriveGhostSessionContext('remote-session', null, {
      workingDir: '/remote/repo', remoteHostId: null, workdirIsReadOnly: false, goalActive: true,
    }, 'device-b')).toEqual({
      session_id: 'remote-session',
      device_id: 'device-b',
      workdir: '/remote/repo',
      workdir_is_local: false,
      workdir_is_read_only: true,
    });
    expect(deriveGhostSessionContext('local-session', null, null)).toEqual({
      session_id: 'local-session',
      workdir: null,
      workdir_is_local: false,
      workdir_is_read_only: true,
    });
  });

  it('builds Tier 0 host capabilities scoped strictly to declared hostTools groups', () => {
    const result = buildGhostHostCapabilities({
      hostVersion: '0.1.150',
      hostKind: 'headless',
      surfaces: {
        card: true,
        mcpApps: true,
        nativeUi: false,
        pick: false,
        form: false,
        mobileRelay: true,
      },
      features: {
        'task.autoRenameGuard': false,
        'task.contextSnapshot': true,
        'scheduler.dedicatedSession': true,
        'scheduler.modelGroup': true,
        'scheduler.prTrigger': true,
        'models.publicPrices': false,
        'models.remoteRoutes': false,
        'tasks.hiddenTasks': false,
        'tasks.pluginDefaultModel': false,
        'card.liveSlots': true,
        'card.taskArchive': true,
        'card.copyLink': true,
      },
      manifest: { agent: { hostTools: ['scheduler', 'computer'] } },
      catalogServices: [
        { group: 'scheduler', server: 'cindy_scheduler', available: true, tools: ['schedule_create', 'schedule_list'] },
        { group: 'computer', server: 'cindy_computer', available: false, reason: 'unsupported', tools: ['click'] },
        { group: 'ssh', server: 'cindy_ssh', available: true, tools: ['ssh_exec'] },
      ],
    });

    expect(result).toEqual({
      ok: true,
      protocolVersion: GHOST_HOST_CAPABILITIES_PROTOCOL_VERSION,
      hostVersion: '0.1.150',
      hostKind: 'headless',
      surfaces: {
        card: true,
        mcpApps: true,
        nativeUi: false,
        pick: false,
        form: false,
        mobileRelay: true,
      },
      features: {
        'task.autoRenameGuard': false,
        'task.contextSnapshot': true,
        'scheduler.dedicatedSession': true,
        'scheduler.modelGroup': true,
        'scheduler.prTrigger': true,
        'models.byokPluginRelay': false,
        'card.taskPr': false,
        'plugin.selfUpdate': false,
        'models.publicPrices': false,
        'models.remoteRoutes': false,
        'tasks.hiddenTasks': false,
        'tasks.pluginDefaultModel': false,
        'card.liveSlots': true,
        'card.taskArchive': true,
        'card.copyLink': true,
      },
      hostTools: [
        { group: 'scheduler', server: 'cindy_scheduler', available: true, tools: ['schedule_create', 'schedule_list'] },
        { group: 'computer', server: 'cindy_computer', available: false, reason: 'unsupported', tools: [] },
      ],
    });
    expect(result.hostTools.some((entry) => entry.group === 'ssh')).toBe(false);
    const features = { ...result.features, 'card.taskPr': true, 'plugin.selfUpdate': true };
    expect(buildGhostHostCapabilities({ ...result, features }).features['plugin.selfUpdate']).toBe(false);
    expect(buildGhostHostCapabilities({ ...result, hostKind: 'desktop', features }).features['plugin.selfUpdate']).toBe(true);
    expect(buildGhostHostCapabilities({ ...result, features }).features['card.taskPr']).toBe(false);
    expect(buildGhostHostCapabilities({ ...result, hostKind: 'desktop', features }).features['card.taskPr']).toBe(true);
    expect(buildGhostHostCapabilities({
      ...result, hostKind: 'desktop', features, surfaces: { ...result.surfaces, card: false },
    }).features['card.taskPr']).toBe(false);
  });
});
