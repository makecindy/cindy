import { describe, expect, it, vi } from 'vitest';

import { IM_DEFAULT_SETTINGS, type ImDefaultSettingsState } from '../../../../shared/imDefaultSettings';
import type { ImExistingTask } from '../../../../shared/imExistingTasks';
import { changeAllImModels, imDefaultChoice, type ImModelChoice } from '../imChangeAllModels';

const CHOICE: ImModelChoice = {
  agentKind: 'claude-code', model: 'new-model', effort: 'xhigh', providerId: 'provider', agentDeviceId: null, modelGroup: 'route-1',
};
const LABELS = { defaults: 'Defaults', chat: 'Chat', tasks: 'Tasks' };
const TELEGRAM = { channel: 'telegram', name: 'Telegram' } as const;
const WECHAT = { channel: 'wechat', name: 'WeChat' } as const;

const task = (sessionId: string, extra: Partial<ImExistingTask> = {}): ImExistingTask => ({
  sessionId, title: sessionId, channel: 'telegram', personal: true, workspace: null, followsDefault: false, ...extra,
});

function fakeApi({ tasks = [], failing }: { tasks?: ImExistingTask[]; failing?: string } = {}) {
  const defaults = vi.fn(async (_patch: unknown, _channel?: string) => ({}));
  const project = vi.fn(async (workspace: string, _patch: unknown) => {
    if (workspace === failing) throw new Error('offline');
    return {};
  });
  const source = vi.fn(async (_entry: { workspace: string }) => ({ entries: [] }));
  const follow = vi.fn(async (_ids: string[]) => ({ tasks: [], changed: 0 }));
  const api = {
    maker: {
      imDefaultSettingsSet: defaults,
      imDefaultSettingsGet: async () => ({ permissionMode: 'auto' }),
      imExistingTasksList: async () => ({ tasks }),
      imExistingTasksFollowDefault: follow,
    },
    hookControl: {
      get: async () => ({ hook: { workspaces: { own: '/p/own', routed: '/p/routed', plain: '/p/plain', tuned: '/p/tuned' } } }),
      getSharedProjectPrefs: async () => ({ prefs: { prefs: [
        { workspace: 'own', model: 'old', effort: null, agentKind: 'codex', permissionMode: 'ask' },
        { workspace: 'plain', model: null, effort: null, agentKind: null, permissionMode: 'auto' },
        { workspace: 'tuned', model: null, effort: 'high', agentKind: null, permissionMode: null },
        { workspace: 'removed-project', model: 'old', effort: null, agentKind: 'codex', permissionMode: null },
      ] } }),
      getWorkspaceProviderSources: async () => ({ entries: [{ channel: 'shared', teamId: null, workspace: 'routed', providerId: 'x' }] }),
      setSharedProjectPrefs: project,
      setWorkspaceProviderSource: source,
    },
  } as unknown as Parameters<typeof changeAllImModels>[0];
  return { api, defaults, project, source, follow };
}

describe('更换所有 IM 模型', () => {
  it('默认、机器人、单独选过模型的项目和没跟随的已有任务都换，权限不动', async () => {
    const { api, defaults, project, source, follow } = fakeApi({
      tasks: [task('picked'), task('following', { followsDefault: true }), task('official', { personal: false, workspace: 'own' })],
    });

    expect(await changeAllImModels(api, CHOICE, [TELEGRAM], LABELS)).toEqual({ failed: [], unsupported: [], tasks: 3 });

    const route = { agentKind: 'claude-code', modelGroup: 'route-1',
      agents: { 'claude-code': { model: 'new-model', providerId: 'provider', agentDeviceId: null, effort: 'xhigh' } } };
    expect(defaults.mock.calls).toEqual([[route], [route, 'telegram']]);
    expect(project.mock.calls).toEqual(['own', 'routed'].map((name) =>
      [name, { agentKind: 'claude-code', model: 'new-model', effort: 'xhigh' }]));
    expect(source.mock.calls.map(([entry]) => entry.workspace)).toEqual(['own', 'routed']);
    expect(follow.mock.calls).toEqual([[['picked', 'official']]]);
  });

  it('打开时带入正在用的默认模型和路由；还没有可用模型时留空', () => {
    const settings = (model: string): ImDefaultSettingsState => ({
      ...IM_DEFAULT_SETTINGS, isCustomized: false, customizedKeys: [], defaults: IM_DEFAULT_SETTINGS, modelGroup: 'route-1',
      agents: { ...IM_DEFAULT_SETTINGS.agents, 'claude-code': { model, providerId: 'provider', effort: 'xhigh' } },
    });

    expect(imDefaultChoice(settings('new-model'))).toEqual(CHOICE);
    expect(imDefaultChoice(settings(''))).toBeNull();
  });

  it('有项目没换成时说出是哪个，已有任务先不动，以免跟到旧模型上', async () => {
    const { api, project, follow } = fakeApi({ tasks: [task('picked')], failing: 'own' });

    expect(await changeAllImModels(api, CHOICE, [TELEGRAM], LABELS)).toEqual({ failed: ['own'], unsupported: [], tasks: 0 });
    expect(project.mock.calls.map(([name]) => name)).toEqual(['own', 'routed']);
    expect(follow).not.toHaveBeenCalled();
  });

  it('微信用不了的引擎不写进微信，微信里的任务也保持原样', async () => {
    const { api, defaults, follow } = fakeApi({ tasks: [task('wechat-task', { channel: 'wechat' }), task('picked')] });

    expect(await changeAllImModels(api, { ...CHOICE, agentKind: 'pi' }, [WECHAT, TELEGRAM], LABELS))
      .toEqual({ failed: [], unsupported: ['WeChat'], tasks: 1 });
    expect(defaults.mock.calls.map(([, channel]) => channel)).toEqual([undefined, 'telegram']);
    expect(follow.mock.calls).toEqual([[['picked']]]);
  });

  it('账号中途切换时整体中止，不把它记成部分失败，也不再写入', async () => {
    const { api, defaults, project, follow } = fakeApi({ tasks: [task('picked')] });
    let current = true;
    defaults.mockImplementation(async () => { current = false; return {}; });
    const assertCurrent = () => { if (!current) throw new Error('OWNER_CHANGED'); };
    await expect(changeAllImModels(api, CHOICE, [TELEGRAM], LABELS, assertCurrent)).rejects.toThrow('OWNER_CHANGED');
    expect(defaults).toHaveBeenCalledOnce();
    expect(project).not.toHaveBeenCalled();
    expect(follow).not.toHaveBeenCalled();
  });

  it('没配置机器人的渠道没有换默认，那里的个人任务保持原样也不计入结果', async () => {
    const { api, follow } = fakeApi({
      tasks: [
        task('unconfigured-picked', { channel: 'wechat' }),
        task('configured-picked'),
        task('unconfigured-project', { channel: 'wechat', workspace: 'own' }),
      ],
    });

    expect(await changeAllImModels(api, CHOICE, [TELEGRAM], LABELS)).toEqual({ failed: [], unsupported: [], tasks: 2 });
    expect(follow.mock.calls).toEqual([[['configured-picked', 'unconfigured-project']]]);
  });
});
