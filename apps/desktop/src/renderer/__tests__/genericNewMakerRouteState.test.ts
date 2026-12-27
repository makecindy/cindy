// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const origins = new Map<string, string>();
const localSessionIds = new Set<string>();
const sshHosts = new Map<string, string>();
type BotSession = { id: string; role: 'canonical' | 'history' };
const botSessions = new Map<string, BotSession[]>();
type ModelFields = Record<string, unknown>;
const localModels = new Map<string, ModelFields>();
const remoteSessions = new Map<string, Array<{ id: string } & ModelFields>>();
const intents = new Map<string, Record<string, unknown>>();
vi.mock('@/lib/agentSwitchIntentReader', () => ({
  readAgentSwitchIntent: (id: string) => intents.get(id) ?? null,
}));
vi.mock('@/features/bots/botStore', () => ({
  getBotProfiles: () => [...botSessions].map(([id, sessions]) => ({ id, sessions })),
  canonicalBotSessionId: (bot: { sessions: BotSession[] }) => {
    const canonical = bot.sessions.filter((row) => row.role === 'canonical');
    return canonical.length === 1 ? canonical[0].id : undefined;
  },
}));
vi.mock('@/lib/sessionsStore', () => ({
  sessionsStore: {
    findById: (id: string) =>
      localSessionIds.has(id)
        ? { id, remoteHostId: sshHosts.get(id) ?? null, ...localModels.get(id) }
        : null,
  },
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  getSessionDeviceId: (id: string) => origins.get(id),
  remoteProjectsStore: {
    getDeviceSessions: (deviceId: string) => remoteSessions.get(deviceId) ?? [],
    getMergedRemoteSessions: () => [...remoteSessions.values()].flat(),
    getDeviceList: () => [
      { deviceId: 'computer-a', deviceName: 'Computer A', connected: false },
      { deviceId: 'computer-b', deviceName: 'Computer B', connected: true },
    ],
  },
}));

import { publishComposerOptimisticSelection } from '@/lib/composerOptimisticSelection';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  getLastCreatedTaskWorkspace,
  getLastDeviceTaskWorkspace,
  rememberCreatedTaskWorkspace,
  rememberDeviceTaskWorkspace,
  resolveDeviceSwitchWorkspace,
} from '@/state/lastCreatedTaskWorkspace';
import {
  getRecentDeviceUsage,
  mergeDeviceRecencyMaps,
  recordRecentDeviceUsage,
} from '@/state/recentDeviceUsage';
import { applyPluginEngineDraftRoute, patchDraft } from '@/state/newMakerDraft';
import { __resetStickySessionOriginForTest } from '@/features/device-link/stickySessionOrigin';
import { makeGenericNewMakerRouteState } from '@/features/cc-agent/lib/genericNewMakerRouteState';
import { openNewTaskInProject } from '@/features/cc-agent/lib/newTaskEntry';
import {
  makeNewTaskSecondaryWindowRouteState,
  NEW_TASK_LOCAL_BOOT_DEVICE,
  NEW_TASK_SECONDARY_WINDOW_TARGET,
  parseNewTaskSecondaryWindowTarget,
  resolveNewTaskSecondaryWindowDeviceId,
  resolveNewTaskSecondaryWindowLaunch,
} from '@/features/cc-agent/lib/newTaskSecondaryWindow';
import {
  consumeNewMakerDialogueTargetRequest,
  consumeNewMakerModelInheritanceRequest,
  readNewMakerModelInheritanceRequest,
  readNewMakerDialogueTargetRequest,
} from '@/features/cc-agent/lib/newMakerRouteState';

beforeEach(() => {
  patchDraft({
    deviceLinkDeviceId: null,
    deviceLinkDeviceName: null,
    workingDir: null,
    explicitNoProject: false,
    remoteHostId: null,
  });
  localStorage.clear();
  setDataOwnerGeneration('owner-a');
  origins.clear();
  localSessionIds.clear();
  sshHosts.clear();
  botSessions.clear();
  remoteSessions.clear();
  localModels.clear();
  intents.clear();
  __resetStickySessionOriginForTest();
});

describe('last successful new task takes precedence over the viewed task', () => {
  const remote = { deviceId: 'computer-a', deviceName: 'A', remoteHostId: null, workingDir: '/project' };

  it('recalls the same computer and base project from another task or from Settings', () => {
    rememberCreatedTaskWorkspace('owner-a', { ...remote, workingDir: '/project/.cindy-worktrees/task' });
    origins.set('task-b', 'computer-b');
    for (const route of ['/cc-agent/task-b', '/settings', '/cc-agent/new']) {
      expect(makeGenericNewMakerRouteState(route)).toEqual({ workspacePrompt: 'generic', restoreLastCreatedWorkspace: true });
      expect(getLastCreatedTaskWorkspace('owner-a')).toEqual(remote);
    }
    setDataOwnerGeneration('owner-b');
    expect(makeGenericNewMakerRouteState('/settings')).toEqual({ workspacePrompt: 'generic' });
  });

  it.each([
    { ...remote, workingDir: null },
    { deviceId: null, deviceName: null, remoteHostId: 'ssh-host', workingDir: '/srv/project' },
    { deviceId: null, deviceName: null, remoteHostId: null, workingDir: null },
  ])('replaces the previous device and project together with %o', workspace => {
    rememberCreatedTaskWorkspace('owner-a', remote);
    rememberCreatedTaskWorkspace('owner-a', workspace);
    expect(getLastCreatedTaskWorkspace('owner-a')).toEqual(workspace);
  });

  it('ignores a damaged record instead of applying a partial target', () => {
    rememberCreatedTaskWorkspace('owner-a', remote);
    localStorage.setItem(localStorage.key(0)!, JSON.stringify({ workingDir: '/wrong-computer' }));
    expect(getLastCreatedTaskWorkspace('owner-a')).toBeNull();
  });
});

describe('per-device workspace memory when switching computers in new task', () => {
  it('remembers each computer’s last selected project independently and collapses managed worktrees', () => {
    rememberDeviceTaskWorkspace('owner-a', null, {
      remoteHostId: null,
      workingDir: '/local/cindy/.cindy-worktrees/task-1',
    });
    rememberDeviceTaskWorkspace('owner-a', 'studio-a', {
      remoteHostId: null,
      workingDir: '/studio/app/',
    });
    rememberDeviceTaskWorkspace('owner-a', 'win-b', {
      remoteHostId: null,
      workingDir: 'C:\\Work\\Game\\',
    });

    expect(resolveDeviceSwitchWorkspace('owner-a', null)).toEqual({
      workingDir: '/local/cindy',
      remoteHostId: null,
      explicitNoProject: false,
    });
    expect(resolveDeviceSwitchWorkspace('owner-a', 'studio-a')).toEqual({
      workingDir: '/studio/app',
      remoteHostId: null,
      explicitNoProject: false,
    });
    expect(resolveDeviceSwitchWorkspace('owner-a', 'win-b')).toEqual({
      workingDir: 'C:/Work/Game',
      remoteHostId: null,
      explicitNoProject: false,
    });
    expect(resolveDeviceSwitchWorkspace('owner-b', 'studio-a')).toEqual({
      workingDir: null,
      remoteHostId: null,
      explicitNoProject: true,
    });
  });

  it('remembers explicit dialogue on one computer without overwriting another computer’s project', () => {
    rememberDeviceTaskWorkspace('owner-a', 'studio-a', { remoteHostId: null, workingDir: '/studio/app' });
    rememberDeviceTaskWorkspace('owner-a', null, { remoteHostId: null, workingDir: null });

    expect(resolveDeviceSwitchWorkspace('owner-a', null, '/local/default')).toEqual({
      workingDir: null,
      remoteHostId: null,
      explicitNoProject: true,
    });
    expect(resolveDeviceSwitchWorkspace('owner-a', 'studio-a')).toEqual({
      workingDir: '/studio/app',
      remoteHostId: null,
      explicitNoProject: false,
    });
  });

  it('falls back to the local default directory or legacy lastCreatedTaskWorkspace when a computer has no per-device entry', () => {
    expect(resolveDeviceSwitchWorkspace('owner-a', null, '/local/default')).toEqual({
      workingDir: '/local/default',
      remoteHostId: null,
      explicitNoProject: false,
    });
    expect(resolveDeviceSwitchWorkspace('owner-a', 'studio-new', '/local/default')).toEqual({
      workingDir: null,
      remoteHostId: null,
      explicitNoProject: true,
    });

    localStorage.setItem(
      'cindy:lastCreatedTaskWorkspace:v1:owner-a',
      JSON.stringify({
        deviceId: 'studio-legacy',
        deviceName: 'Legacy Studio',
        remoteHostId: null,
        workingDir: '/legacy/repo',
      }),
    );
    expect(getLastDeviceTaskWorkspace('owner-a', 'studio-legacy')).toEqual({
      remoteHostId: null,
      workingDir: '/legacy/repo',
    });
  });

  it('preserves SSH remoteHostId only for local computer entries and ignores damaged per-device records', () => {
    rememberDeviceTaskWorkspace('owner-a', null, { remoteHostId: 'ssh-dev', workingDir: '/srv/app' });
    rememberDeviceTaskWorkspace('owner-a', 'studio-a', { remoteHostId: 'ssh-dev', workingDir: '/studio/app' });
    expect(getLastDeviceTaskWorkspace('owner-a', null)).toEqual({
      remoteHostId: 'ssh-dev',
      workingDir: '/srv/app',
    });
    expect(getLastDeviceTaskWorkspace('owner-a', 'studio-a')).toEqual({
      remoteHostId: null,
      workingDir: '/studio/app',
    });

    localStorage.setItem(
      'cindy:lastDeviceTaskWorkspace:v1:owner-a',
      JSON.stringify({
        local: { remoteHostId: 'ssh-without-dir', workingDir: null },
        'device:studio-a': { remoteHostId: 'illegal-ssh', workingDir: '/studio/app' },
      }),
    );
    expect(getLastDeviceTaskWorkspace('owner-a', null)).toBeNull();
    expect(getLastDeviceTaskWorkspace('owner-a', 'studio-a')).toBeNull();
  });
});

describe('recentDeviceUsage', () => {
  it('isolates recorded timestamps per owner, stays monotonic, and ignores invalid inputs', () => {
    recordRecentDeviceUsage('owner-a', 'mac-mini', 1000);
    recordRecentDeviceUsage('owner-a', 'mac-mini', 500);
    recordRecentDeviceUsage('owner-a', 'studio', 2000);
    recordRecentDeviceUsage('owner-b', 'other-pc', 3000);
    recordRecentDeviceUsage(null, 'ignored', 4000);
    recordRecentDeviceUsage('owner-a', '   ', 4000);
    recordRecentDeviceUsage('owner-a', 'bad-ts', 0);

    expect(getRecentDeviceUsage('owner-a')).toEqual({
      'mac-mini': 1000,
      studio: 2000,
    });
    expect(getRecentDeviceUsage('owner-b')).toEqual({ 'other-pc': 3000 });
    expect(getRecentDeviceUsage(null)).toEqual({});
  });

  it('caps stored devices to the 64 most recent entries and falls back on malformed JSON', () => {
    for (let i = 1; i <= 70; i += 1) {
      recordRecentDeviceUsage('owner-a', `dev-${i}`, i * 100);
    }
    const stored = getRecentDeviceUsage('owner-a');
    expect(Object.keys(stored)).toHaveLength(64);
    expect(stored['dev-1']).toBeUndefined();
    expect(stored['dev-6']).toBeUndefined();
    expect(stored['dev-7']).toBe(700);
    expect(stored['dev-70']).toBe(7000);

    localStorage.setItem('cindy:recentDeviceUsage:v1:owner-a', '{broken');
    expect(getRecentDeviceUsage('owner-a')).toEqual({});
  });

  it('merges explicit usage and remote session activity by taking the latest timestamp per device', () => {
    expect(
      mergeDeviceRecencyMaps(
        { 'mac-mini': 1000, studio: 5000 },
        { 'mac-mini': 4000, 'cloud-box': 2000, invalid: -1 },
        null,
      ),
    ).toEqual({
      'mac-mini': 4000,
      studio: 5000,
      'cloud-box': 2000,
    });
  });
});

describe('without a previous creation, new task inherits the current task computer', () => {
  it.each([
    '/cc-agent/task-a',
    '/cc-agent/orca/task-a',
    '/cc-agent/files/task-a',
    '/bots/remote/computer-a/bot-a',
  ])('inherits the task computer from %s, including an offline computer', (path) => {
    origins.set('task-a', 'computer-a');
    const state = makeGenericNewMakerRouteState(path);
    expect(state.workspacePrompt).toBe('generic');
    expect(readNewMakerDialogueTargetRequest(state)).toMatchObject({
      deviceId: 'computer-a',
      deviceName: 'Computer A',
      preserveWorkspaceIfSameDevice: true,
    });
  });

  it('follows the newly viewed task instead of the previous draft computer', () => {
    origins.set('task-a', 'computer-a');
    origins.set('task-b', 'computer-b');
    makeGenericNewMakerRouteState('/cc-agent/task-a');
    expect(
      readNewMakerDialogueTargetRequest(makeGenericNewMakerRouteState('/cc-agent/task-b')),
    ).toMatchObject({ deviceId: 'computer-b', deviceName: 'Computer B' });
  });

  it('returns to this computer from a local task', () => {
    localSessionIds.add('local-task');
    expect(
      readNewMakerDialogueTargetRequest(makeGenericNewMakerRouteState('/cc-agent/local-task')),
    ).toMatchObject({ deviceId: null, deviceName: null, preserveWorkspaceIfSameDevice: true });
  });

  it('inherits explicit remote bot ownership before the session list loads', () => {
    expect(
      readNewMakerDialogueTargetRequest(
        makeGenericNewMakerRouteState('/bots/remote/computer-a/bot-a'),
      ),
    ).toMatchObject({ deviceId: 'computer-a' });
  });

  it('follows remote bot, local canonical bot, then local history navigation', () => {
    botSessions.set('bot-local', [
      { id: 'local-task', role: 'canonical' },
      { id: 'old-task', role: 'history' },
    ]);
    expect(
      readNewMakerDialogueTargetRequest(
        makeGenericNewMakerRouteState('/bots/remote/computer-a/bot-a'),
      ),
    ).toMatchObject({ deviceId: 'computer-a' });
    expect(
      readNewMakerDialogueTargetRequest(makeGenericNewMakerRouteState('/bots/bot-local')),
    ).toMatchObject({ deviceId: null });
    expect(localSessionIds.size).toBe(0);
    for (const path of ['/bots/bot-local/session/local-task', '/bots/bot-local/history/old-task']) {
      expect(readNewMakerDialogueTargetRequest(makeGenericNewMakerRouteState(path))).toMatchObject({
        deviceId: null,
      });
    }
  });

  it.each(['/cc-agent/task-a', '/cc-agent/orca/task-a', '/cc-agent/files/task-a'])(
    'uses execution provenance rather than cache presence on %s',
    (path) => {
      expect(makeGenericNewMakerRouteState(path)).toEqual({ workspacePrompt: 'generic' });
      localSessionIds.add('task-a');
      sshHosts.set('task-a', 'ssh-a');
      expect(makeGenericNewMakerRouteState(path)).toEqual({ workspacePrompt: 'generic' });
      sshHosts.delete('task-a');
      expect(readNewMakerDialogueTargetRequest(makeGenericNewMakerRouteState(path))).toMatchObject({
        deviceId: null,
      });
      localSessionIds.clear();
      botSessions.set('bot-a', [{ id: 'task-a', role: 'canonical' }]);
      expect(readNewMakerDialogueTargetRequest(makeGenericNewMakerRouteState(path))).toMatchObject({
        deviceId: null,
      });
      localSessionIds.add('task-a');
      sshHosts.set('task-a', 'ssh-b');
      expect(makeGenericNewMakerRouteState(path)).toEqual({ workspacePrompt: 'generic' });
    },
  );

  it.each(['session', 'history'])('requires matching Bot ownership on a %s route', (kind) => {
    const path = `/bots/bot-a/${kind}/task-a`;
    localSessionIds.add('task-a');
    origins.set('task-a', 'computer-a');
    botSessions.set('bot-b', [{ id: 'task-a', role: 'canonical' }]);
    botSessions.set('bot-a', []);
    expect(makeGenericNewMakerRouteState(path)).toEqual({ workspacePrompt: 'generic' });
    localSessionIds.clear();
    origins.clear();
    botSessions.set('bot-a', [
      { id: 'task-a', role: kind === 'session' ? 'canonical' : 'history' },
    ]);
    expect(readNewMakerDialogueTargetRequest(makeGenericNewMakerRouteState(path))).toMatchObject({
      deviceId: null,
    });
    botSessions.delete('bot-a');
    expect(makeGenericNewMakerRouteState(path)).toEqual({ workspacePrompt: 'generic' });
  });

  it('keeps remote ownership during a reconnect instead of falling back locally', () => {
    origins.set('task-a', 'computer-a');
    makeGenericNewMakerRouteState('/cc-agent/task-a');
    origins.clear();
    expect(
      readNewMakerDialogueTargetRequest(makeGenericNewMakerRouteState('/cc-agent/task-a')),
    ).toMatchObject({ deviceId: 'computer-a' });
  });

  it('preserves the draft until a cold-start task origin is known', () => {
    expect(makeGenericNewMakerRouteState('/cc-agent/task-a')).toEqual({
      workspacePrompt: 'generic',
    });
    origins.set('task-a', 'computer-a');
    expect(
      readNewMakerDialogueTargetRequest(makeGenericNewMakerRouteState('/cc-agent/task-a')),
    ).toMatchObject({ deviceId: 'computer-a' });
  });

  it.each([
    '/cc-agent/new',
    '/cc-agent/scheduled',
    '/cc-agent/orca/new',
    '/settings',
    '/plugins',
    '/bots',
    '/bots/roster',
    '/bots/remote',
    '/bots/unknown',
    '/bots/bot-a/direct/thread-a',
  ])('preserves the draft when no task is active at %s', (path) => {
    expect(makeGenericNewMakerRouteState(path)).toEqual({ workspacePrompt: 'generic' });
  });

  it('consumes the inherited target once so history does not override later user choices', () => {
    origins.set('task-a', 'computer-a');
    const state = makeGenericNewMakerRouteState('/cc-agent/task-a');
    expect(consumeNewMakerDialogueTargetRequest(state)).toEqual({ workspacePrompt: 'generic' });
    expect(readNewMakerDialogueTargetRequest(state)).not.toBeNull();
  });

  it('routes to the local computer once after preselecting a local plugin engine', () => {
    rememberCreatedTaskWorkspace('owner-a', {
      deviceId: 'computer-a',
      deviceName: 'Computer A',
      remoteHostId: null,
      workingDir: '/remote/project',
    });
    expect(applyPluginEngineDraftRoute({ providerId: 'acp-plugin:dsh:dsh', modelId: 'default' })).toBe(true);
    const first = makeGenericNewMakerRouteState('/cc-agent/task-a');
    expect(first.restoreLastCreatedWorkspace).toBeUndefined();
    expect(readNewMakerDialogueTargetRequest(first)).toMatchObject({
      deviceId: null,
      deviceName: null,
      preserveWorkspaceIfSameDevice: true,
      keepSelectedModel: true,
    });
    expect(makeGenericNewMakerRouteState('/cc-agent/task-a')).toEqual({
      workspacePrompt: 'generic',
      restoreLastCreatedWorkspace: true,
    });
  });

  it('derives the secondary-window bootDevice hint consistently with generic new-task routing', () => {
    origins.set('remote-task', 'computer-a');
    localSessionIds.add('local-task');

    expect(resolveNewTaskSecondaryWindowDeviceId('/cc-agent/remote-task')).toBe('computer-a');
    expect(resolveNewTaskSecondaryWindowDeviceId('/cc-agent/local-task')).toBe(NEW_TASK_LOCAL_BOOT_DEVICE);
    expect(resolveNewTaskSecondaryWindowDeviceId('/settings')).toBeUndefined();

    rememberCreatedTaskWorkspace('owner-a', {
      deviceId: 'computer-a',
      deviceName: 'Computer A',
      remoteHostId: null,
      workingDir: '/remote/project',
    });
    expect(resolveNewTaskSecondaryWindowDeviceId('/cc-agent/remote-task')).toBeUndefined();

    expect(applyPluginEngineDraftRoute({ providerId: 'acp-plugin:dsh:dsh', modelId: 'default' })).toBe(true);
    expect(resolveNewTaskSecondaryWindowDeviceId('/cc-agent/remote-task')).toBe(NEW_TASK_LOCAL_BOOT_DEVICE);
    expect(resolveNewTaskSecondaryWindowDeviceId('/cc-agent/remote-task')).toBeUndefined();
  });

  it('preserves transient remote draft target and workspace across secondary windows without cross-device leakage', () => {
    patchDraft({
      deviceLinkDeviceId: 'computer-a',
      deviceLinkDeviceName: 'Computer A',
      workingDir: '/remote/app',
      explicitNoProject: false,
    });

    for (const route of ['/cc-agent/new', '/settings']) {
      const launch = resolveNewTaskSecondaryWindowLaunch(route);
      expect(launch.bootDeviceId).toBe('computer-a');
      const parsed = parseNewTaskSecondaryWindowTarget(launch.bootSession);
      expect(parsed).toEqual({
        workingDir: '/remote/app',
        deviceName: 'Computer A',
      });
      const routeState = makeNewTaskSecondaryWindowRouteState(launch.bootDeviceId ?? null, parsed ?? undefined);
      expect(routeState.workspacePrompt).toBe('generic');
      expect(readNewMakerDialogueTargetRequest(routeState)).toMatchObject({
        deviceId: 'computer-a',
        deviceName: 'Computer A',
        preserveWorkspaceIfSameDevice: true,
        workingDir: '/remote/app',
      });
    }

    origins.set('remote-a-task', 'computer-a');
    const sameDeviceLaunch = resolveNewTaskSecondaryWindowLaunch('/cc-agent/remote-a-task');
    expect(sameDeviceLaunch.bootDeviceId).toBe('computer-a');
    expect(parseNewTaskSecondaryWindowTarget(sameDeviceLaunch.bootSession)).toEqual({
      workingDir: '/remote/app',
      deviceName: 'Computer A',
    });

    origins.set('remote-b-task', 'computer-b');
    const otherDeviceLaunch = resolveNewTaskSecondaryWindowLaunch('/cc-agent/remote-b-task');
    expect(otherDeviceLaunch).toEqual({
      bootSession: NEW_TASK_SECONDARY_WINDOW_TARGET,
      bootDeviceId: 'computer-b',
    });

    patchDraft({
      deviceLinkDeviceId: 'computer-a',
      deviceLinkDeviceName: 'Computer A',
      workingDir: null,
      explicitNoProject: true,
    });
    const remoteDialogueLaunch = resolveNewTaskSecondaryWindowLaunch('/cc-agent/new');
    expect(remoteDialogueLaunch.bootDeviceId).toBe('computer-a');
    const remoteDialogueHint = parseNewTaskSecondaryWindowTarget(remoteDialogueLaunch.bootSession);
    expect(remoteDialogueHint).toEqual({
      explicitNoProject: true,
      deviceName: 'Computer A',
    });
    expect(
      readNewMakerDialogueTargetRequest(
        makeNewTaskSecondaryWindowRouteState(remoteDialogueLaunch.bootDeviceId ?? null, remoteDialogueHint ?? undefined),
      ),
    ).toMatchObject({
      deviceId: 'computer-a',
      deviceName: 'Computer A',
      preserveWorkspaceIfSameDevice: true,
      explicitNoProject: true,
    });

    localSessionIds.add('local-task');
    const toLocalLaunch = resolveNewTaskSecondaryWindowLaunch('/cc-agent/local-task');
    expect(toLocalLaunch.bootDeviceId).toBe(NEW_TASK_LOCAL_BOOT_DEVICE);
    const toLocalHint = parseNewTaskSecondaryWindowTarget(toLocalLaunch.bootSession);
    expect(toLocalHint).toEqual({ resetWorkspace: true });
    const toLocalRequest = readNewMakerDialogueTargetRequest(
      makeNewTaskSecondaryWindowRouteState(toLocalLaunch.bootDeviceId ?? null, toLocalHint ?? undefined),
    );
    expect(toLocalRequest).toMatchObject({ deviceId: null, deviceName: null });
    expect(toLocalRequest?.preserveWorkspaceIfSameDevice).toBeUndefined();

    rememberCreatedTaskWorkspace('owner-a', {
      deviceId: null,
      deviceName: null,
      remoteHostId: null,
      workingDir: '/local/last',
    });
    expect(resolveNewTaskSecondaryWindowLaunch('/cc-agent/new')).toEqual({
      bootSession: NEW_TASK_SECONDARY_WINDOW_TARGET,
      bootDeviceId: undefined,
    });

    expect(parseNewTaskSecondaryWindowTarget('/cc-agent/new/other')).toBeNull();
    expect(parseNewTaskSecondaryWindowTarget('/cc-agent/new-session')).toBeNull();
    expect(
      readNewMakerDialogueTargetRequest(
        makeNewTaskSecondaryWindowRouteState(NEW_TASK_LOCAL_BOOT_DEVICE, {
          workingDir: '/remote/app',
          explicitNoProject: true,
        }),
      ),
    ).toEqual(
      expect.objectContaining({
        deviceId: null,
        deviceName: null,
        preserveWorkspaceIfSameDevice: true,
      }),
    );
  });
});

describe('new task inherits the current task model', () => {
  const opus = {
    agentKind: 'cc',
    model: 'claude-opus-4',
    providerId: 'anthropic',
    effort: 'high',
    fastMode: false,
  };

  it('preserves the target project when carrying a model through the project entry', () => {
    localSessionIds.add('task-a');
    localModels.set('task-a', opus);
    const navigate = vi.fn();
    openNewTaskInProject(navigate, { workingDir: '/project' }, '/cc-agent/task-a');
    expect(navigate).toHaveBeenCalledWith('/cc-agent/new', {
      state: expect.objectContaining({
        workspaceTargetRequest: expect.objectContaining({ workingDir: '/project', deviceId: null }),
        modelInheritanceRequest: expect.objectContaining({ model: opus.model, taskDeviceId: null }),
      }),
    });
  });

  it('does not replace an explicit plugin engine selection with the viewed model', () => {
    localSessionIds.add('task-a');
    localModels.set('task-a', opus);
    expect(applyPluginEngineDraftRoute({ providerId: 'acp-plugin:dsh:dsh', modelId: 'default' })).toBe(true);
    const state = makeGenericNewMakerRouteState('/cc-agent/task-a');
    expect(readNewMakerModelInheritanceRequest(state)).toBeNull();
    expect(readNewMakerDialogueTargetRequest(state)?.deviceId).toBeNull();
  });

  it('keeps the model request alongside last workspace restoration', () => {
    localSessionIds.add('task-a');
    localModels.set('task-a', opus);
    rememberCreatedTaskWorkspace('owner-a', {
      deviceId: null, deviceName: null, remoteHostId: null, workingDir: '/project',
    });
    const state = makeGenericNewMakerRouteState('/cc-agent/task-a');
    expect(state.restoreLastCreatedWorkspace).toBe(true);
    expect(readNewMakerModelInheritanceRequest(state)?.model).toBe(opus.model);
    expect(consumeNewMakerModelInheritanceRequest(state)).toEqual({
      workspacePrompt: 'generic', restoreLastCreatedWorkspace: true,
    });
  });

  it('carries the local task model, provider, effort, fast and agent computer', () => {
    localSessionIds.add('local-task');
    localModels.set('local-task', { ...opus, fastMode: 'ultrafast', agentDeviceId: 'computer-b' });
    expect(
      readNewMakerModelInheritanceRequest(makeGenericNewMakerRouteState('/cc-agent/local-task')),
    ).toMatchObject({
      vendor: 'cc',
      model: 'claude-opus-4',
      providerId: 'anthropic',
      effort: 'high',
      fastMode: 'ultrafast',
      agentDeviceId: 'computer-b',
      taskDeviceId: null,
      remoteHostId: null,
    });
  });

  it('shows what the task composer shows: pending switch intent over the running route', () => {
    localSessionIds.add('local-task');
    localModels.set('local-task', {
      ...opus,
      runtimeEffective: {
        agentKind: 'claude-code',
        model: 'claude-sonnet-4',
        providerId: 'xd',
        effort: 'low',
        fastMode: false,
      },
    });
    expect(
      readNewMakerModelInheritanceRequest(makeGenericNewMakerRouteState('/cc-agent/local-task')),
    ).toMatchObject({ vendor: 'cc', model: 'claude-sonnet-4', providerId: 'xd', effort: 'low' });

    intents.set('local-task', {
      target: 'codex',
      model: 'gpt-5.5',
      providerId: null,
      effort: 'medium',
      fastMode: true,
      agentDeviceId: null,
    });
    expect(
      readNewMakerModelInheritanceRequest(makeGenericNewMakerRouteState('/cc-agent/local-task')),
    ).toMatchObject({
      vendor: 'codex',
      model: 'gpt-5.5',
      providerId: null,
      effort: 'medium',
      fastMode: true,
      agentDeviceId: null,
    });
  });

  it('tags a remote-computer task with its computer so only that computer applies it', () => {
    origins.set('task-a', 'computer-a');
    remoteSessions.set('computer-a', [{ id: 'task-a', ...opus, agentKind: 'pi', effort: '' }]);
    const state = makeGenericNewMakerRouteState('/cc-agent/task-a');
    expect(readNewMakerDialogueTargetRequest(state)).toMatchObject({ deviceId: 'computer-a' });
    expect(readNewMakerModelInheritanceRequest(state)).toMatchObject({
      vendor: 'pi',
      model: 'claude-opus-4',
      effort: null,
      taskDeviceId: 'computer-a',
      remoteHostId: null,
    });
  });

  it('carries the optimistic remote switch the composer shows before the mirror catches up', () => {
    origins.set('task-a', 'computer-a');
    remoteSessions.set('computer-a', [{ id: 'task-a', ...opus }]);
    const optimistic = {
      model: 'claude-sonnet-4',
      providerId: 'xd',
      effort: 'low' as const,
      fastMode: true,
    };
    const unpublish = publishComposerOptimisticSelection('task-a', optimistic);
    expect(
      readNewMakerModelInheritanceRequest(makeGenericNewMakerRouteState('/cc-agent/task-a')),
    ).toMatchObject({ vendor: 'cc', ...optimistic, taskDeviceId: 'computer-a' });
    const newer = { ...optimistic, model: 'claude-haiku-4' };
    const unpublishNewer = publishComposerOptimisticSelection('task-a', newer);
    unpublish();
    expect(
      readNewMakerModelInheritanceRequest(makeGenericNewMakerRouteState('/cc-agent/task-a')),
    ).toMatchObject({ model: 'claude-haiku-4' });
    unpublishNewer();
    expect(
      readNewMakerModelInheritanceRequest(makeGenericNewMakerRouteState('/cc-agent/task-a')),
    ).toMatchObject({ model: 'claude-opus-4', providerId: 'anthropic', effort: 'high' });
  });

  it('tags an SSH task with its host and ignores controller-local switch intents', () => {
    localSessionIds.add('ssh-task');
    sshHosts.set('ssh-task', 'ssh-a');
    localModels.set('ssh-task', { ...opus, agentKind: 'codex', model: 'gpt-5.5', providerId: 'openai' });
    intents.set('ssh-task', { target: 'claude-code', model: 'other', providerId: null });
    const state = makeGenericNewMakerRouteState('/cc-agent/ssh-task');
    expect(readNewMakerDialogueTargetRequest(state)).toBeNull();
    expect(readNewMakerModelInheritanceRequest(state)).toMatchObject({
      vendor: 'codex',
      model: 'gpt-5.5',
      agentDeviceId: null,
      taskDeviceId: null,
      remoteHostId: 'ssh-a',
    });
  });

  it.each(['/cc-agent/new', '/bots/bot-a/session/task-a', '/settings'])(
    'carries no model from %s',
    (path) => {
      localSessionIds.add('task-a');
      localModels.set('task-a', opus);
      botSessions.set('bot-a', [{ id: 'task-a', role: 'canonical' }]);
      expect(readNewMakerModelInheritanceRequest(makeGenericNewMakerRouteState(path))).toBeNull();
    },
  );

  it('carries no model until the task row is known, and consumes it once', () => {
    origins.set('task-a', 'computer-a');
    expect(
      readNewMakerModelInheritanceRequest(makeGenericNewMakerRouteState('/cc-agent/task-a')),
    ).toBeNull();
    remoteSessions.set('computer-a', [{ id: 'task-a', ...opus }]);
    const state = makeGenericNewMakerRouteState('/cc-agent/task-a');
    const consumed = consumeNewMakerModelInheritanceRequest(state);
    expect(readNewMakerModelInheritanceRequest(consumed)).toBeNull();
    expect(readNewMakerDialogueTargetRequest(consumed)).not.toBeNull();
    expect(
      readNewMakerModelInheritanceRequest(makeGenericNewMakerRouteState('/cc-agent/task-a'))
        ?.requestId,
    ).not.toBe(readNewMakerModelInheritanceRequest(state)?.requestId);
  });
});
