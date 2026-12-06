/**
 * 测试价值
 * - 生产入口与可观察结果：buildSessionContextHeaderModel；组装无悬停移动端任务操作浮层顶部上下文（项目别名、对话态、Harness、自动化、派生、Token 与费用）。
 * - Bug／规则依据：手机端无 hover 悬停卡，通过操作面板顶部上下文头承接被精简的次级任务信息。
 * - 现有覆盖缺口：新增上下文摘要模型尚无行为覆盖。
 * - 最小失败输入：空/未命名标题应走草稿标题回退、零费用与零 Token 不得渲染无效文本、插件页不误显示 Harness。
 * - tier：unit（纯函数，无 IO/DOM）。
 */
import { describe, expect, it } from 'vitest';
import { buildSessionContextHeaderModel } from '@/session/SessionContextHeaderModel';
import type { RemoteSession } from '@/session/types';

const harnessLabels = { cc: 'Claude Code', codex: 'Codex', pi: 'Pi', acp: 'ACP' };

function makeSession(overrides: Partial<RemoteSession> = {}): RemoteSession {
  return {
    id: 'sess-1',
    userId: 'user-1',
    title: 'Fix sidebar defaults',
    status: 'active',
    agentKind: 'codex',
    workspaceKind: 'project',
    model: 'gpt-5',
    effort: 'medium',
    permissionMode: 'default',
    fastMode: false,
    workingDir: '/Users/dash/Code/cindy',
    deviceLinkDeviceId: 'dev-1',
    deviceLinkDeviceName: 'Mac Studio',
    userSendAt: null,
    createdAt: '2026-12-05T00:00:00Z',
    updatedAt: '2026-12-05T01:00:00Z',
    ...overrides,
  };
}

describe('buildSessionContextHeaderModel', () => {
  it('extracts project alias, device name, harness, automation, derived task, tokens, and cost', () => {
    const model = buildSessionContextHeaderModel({
      session: makeSession({
        source: 'scheduler',
        workingDir: '/Users/dash/Code/other-worktree',
        projectDir: '/Users/dash/Code/cindy',
        remoteHostId: 'remote:1',
        taskTeammate: { id: 'bot-1', name: 'Cindy' },
        createdBySession: { kind: 'session', sessionId: 'parent-1', title: 'Daily Audit' },
        totalTokenUsage: 12_500,
        totalCostUsd: 0.42,
      }),
      unnamedTitle: '未命名任务',
      projectAliases: new Map([['dev-1', {
        platform: 'darwin',
        aliases: [
          { projectKey: 'remote:remote%3A1:/Users/dash/Code/other-worktree', alias: '执行目录' },
          { projectKey: 'local:/Users/dash/Code/cindy', alias: '本地同名项目' },
          { projectKey: 'remote:remote%3A1:/Users/dash/Code/cindy', alias: 'Cindy 主仓库' },
        ],
      }]]),
      harnessLabels,
    });

    expect(model).toMatchObject({
      title: 'Fix sidebar defaults',
      deviceId: 'dev-1',
      deviceName: 'Mac Studio',
      projectDir: '/Users/dash/Code/cindy',
      projectName: 'Cindy 主仓库',
      isDialogue: false,
      harnessLabel: 'Codex',
      isAutomation: true,
      teammateName: 'Cindy',
      createdByTitle: 'Daily Audit',
    });
    expect(model.tokensText).toBeTruthy();
    expect(model.costText).toBeTruthy();
  });

  it.each([
    { canonicalDeviceId: undefined, hasCurrentAlias: true, deviceId: 'dev-1', projectName: '旧设备项目' },
    { canonicalDeviceId: 'dev-2', hasCurrentAlias: true, deviceId: 'dev-2', projectName: '当前设备项目' },
    { canonicalDeviceId: 'dev-2', hasCurrentAlias: false, deviceId: 'dev-2', projectName: 'cindy' },
  ])('uses the displayed device alias snapshot for $deviceId (current alias: $hasCurrentAlias)', ({
    canonicalDeviceId, hasCurrentAlias, deviceId, projectName,
  }) => {
    const projectKey = 'local:/Users/dash/Code/cindy';
    expect(buildSessionContextHeaderModel({
      session: makeSession({ canonicalDeviceId }),
      unnamedTitle: '未命名任务',
      harnessLabels,
      projectAliases: new Map([
        ['dev-1', { platform: 'darwin', aliases: [{ projectKey, alias: '旧设备项目' }] }],
        ['dev-2', { platform: 'darwin', aliases: hasCurrentAlias ? [{ projectKey, alias: '当前设备项目' }] : [] }],
      ]),
    })).toMatchObject({ deviceId, projectName });
  });

  it('marks dialogue tasks without workingDir, falls back to unnamed title, and omits zero usage', () => {
    const model = buildSessionContextHeaderModel({
      session: makeSession({
        title: 'New Maker',
        workingDir: '',
        workspaceKind: 'dialogue',
        agentKind: 'cc',
        totalTokenUsage: 0,
        totalCostUsd: 0,
      }),
      unnamedTitle: '未命名任务',
      harnessLabels,
    });

    expect(model).toMatchObject({
      title: '未命名任务',
      projectDir: null,
      projectName: null,
      isDialogue: true,
      harnessLabel: 'Claude Code',
      isAutomation: false,
      tokensText: null,
      costText: null,
    });
  });

  it('omits harness label for plugin-page sessions and uses plugin engine name for ACP plugin sessions', () => {
    const pluginPage = buildSessionContextHeaderModel({
      session: makeSession({ source: 'plugin-page' }),
      unnamedTitle: '未命名任务',
      harnessLabels,
    });
    expect(pluginPage.harnessLabel).toBeNull();

    const acpPlugin = buildSessionContextHeaderModel({
      session: makeSession({
        agentKind: 'acp',
        providerId: 'plugin-engine:antigravity',
      }),
      unnamedTitle: '未命名任务',
      harnessLabels,
      pluginEngineName: 'Antigravity',
    });
    expect(acpPlugin.harnessLabel).toBe('Antigravity');
  });
});
