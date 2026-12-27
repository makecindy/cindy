import { describe, it, expect } from 'vitest';

import type { CatalogModel, ProviderView } from '@cindy/model-providers';

import {
  buildDeviceLinkCreateArgs,
  buildProvisionalRemoteSession,
  resolveDeviceLinkSubmission,
} from '@/features/cc-agent/deviceLinkCreateArgs';

function catalogModel(
  id: string,
  capabilities: Partial<CatalogModel> = {},
): CatalogModel {
  return {
    id,
    name: id,
    group: 'test',
    sortOrder: 0,
    contextWindow: 200_000,
    efforts: [],
    defaultEffort: null,
    supportsFastMode: false,
    status: 'active',
    ...capabilities,
  } as CatalogModel;
}

function deviceProvider(
  id: string,
  connected: boolean,
  modelIds: string[],
  agent: 'claude-code' | 'pi' = 'claude-code',
  capabilities: Partial<CatalogModel> = {},
): ProviderView {
  return {
    id,
    name: id,
    source: 'builtin',
    agents: [agent],
    models: { [agent]: modelIds.map((modelId) => catalogModel(modelId, capabilities)) },
    routing: {
      [agent]: { upstream: 'https://provider.test', authStrategy: 'none' },
    },
    auth: { method: 'oauth' },
    connected,
  } as unknown as ProviderView;
}

describe('buildDeviceLinkCreateArgs', () => {
  it.each([undefined, '/remote/project'])('carries initial plan mode through creation and provisional UI (%s)', (workingDir) => {
    const args = resolveDeviceLinkSubmission({
      agentKind: 'codex', workingDir, capabilityAgentKind: 'codex', deviceProviders: [],
      candidate: { model: 'gpt-5.4', effort: 'high', permissionMode: 'auto', fastMode: false, planModeEnabled: true },
    });
    expect(args.planMode).toBe(true);
    expect(args).not.toHaveProperty('planModeEnabled');
    const row = buildProvisionalRemoteSession({ sessionId: 'remote', workDir: workingDir ?? '/dialogue/remote', args, nowIso: '2026-10-08T00:00:00Z' });
    expect(row.planModeEnabled).toBe(true);
  });

  it('归属一致核心:workspaceKind 恒为 project(被控端据此挂到项目下,不独立)', () => {
    const args = buildDeviceLinkCreateArgs({
      agentKind: 'cc',
      workingDir: '/host/proj',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      permissionMode: 'acceptEdits',
      fastMode: false,
    });
    expect(args.workspaceKind).toBe('project');
    expect(args.workingDir).toBe('/host/proj');
  });

  it('agentKind 归一到 maker-core 形态:cc → claude-code,codex/pi 保持原值', () => {
    expect(buildDeviceLinkCreateArgs({ agentKind: 'cc', workingDir: '/p', model: 'm', effort: 'medium', permissionMode: 'acceptEdits', fastMode: false }).agentKind).toBe('claude-code');
    expect(buildDeviceLinkCreateArgs({ agentKind: 'codex', workingDir: '/p', model: 'm', effort: 'high', permissionMode: 'auto', fastMode: false }).agentKind).toBe('codex');
    expect(buildDeviceLinkCreateArgs({ agentKind: 'pi', workingDir: '/p', model: 'm', effort: 'high', permissionMode: 'auto', fastMode: false }).agentKind).toBe('pi');
  });

  it('其余字段原样透传(model/effort/permissionMode/fastMode)', () => {
    const args = buildDeviceLinkCreateArgs({
      agentKind: 'codex',
      workingDir: '/host/repo',
      model: 'gpt-5.5',
      effort: 'high',
      permissionMode: 'auto',
      fastMode: true,
    });
    expect(args).toEqual({
      agentKind: 'codex',
      workingDir: '/host/repo',
      workspaceKind: 'project',
      model: 'gpt-5.5',
      effort: 'high',
      permissionMode: 'auto',
      fastMode: true,
    });
  });

  it('无 effort 模型用空串交给被控端准入层', () => {
    const args = buildDeviceLinkCreateArgs({
      agentKind: 'pi',
      workingDir: '/host/repo',
      model: 'qwen3:14b',
      effort: null,
      permissionMode: 'auto',
      fastMode: false,
    });
    expect(args.effort).toBe('');
  });

  it('非空 extraDirs 透传进 args', () => {
    const args = buildDeviceLinkCreateArgs({
      agentKind: 'cc',
      workingDir: '/host/proj',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      permissionMode: 'acceptEdits',
      fastMode: false,
      extraDirs: ['/host/refs', '/host/docs'],
    });
    expect(args.extraDirs).toEqual(['/host/refs', '/host/docs']);
  });

  it('空数组 / 缺省 extraDirs 不出现在 args(payload 干净,被控端只在非空时才校验)', () => {
    const base = {
      agentKind: 'cc' as const,
      workingDir: '/host/proj',
      model: 'm',
      effort: 'medium' as const,
      permissionMode: 'acceptEdits' as const,
      fastMode: false,
    };
    expect('extraDirs' in buildDeviceLinkCreateArgs({ ...base, extraDirs: [] })).toBe(false);
    expect('extraDirs' in buildDeviceLinkCreateArgs({ ...base, extraDirs: undefined })).toBe(false);
    expect('extraDirs' in buildDeviceLinkCreateArgs(base)).toBe(false);
  });

  const base = {
    agentKind: 'codex' as const,
    workingDir: '/host/repo',
    model: 'gpt-5.5',
    effort: 'high' as const,
    permissionMode: 'auto' as const,
    fastMode: false,
  };

  it('非空 providerId 透传进 args(被控端 create 时落 provider_id → 首个请求即按所选来源路由)', () => {
    expect(buildDeviceLinkCreateArgs({ ...base, providerId: 'openai' }).providerId).toBe('openai');
  });

  it('null / 空 / 缺省 providerId 不出现在 args(跟随默认路由 → provider_id 留 NULL,no-break)', () => {
    expect('providerId' in buildDeviceLinkCreateArgs({ ...base, providerId: null })).toBe(false);
    expect('providerId' in buildDeviceLinkCreateArgs({ ...base, providerId: '' })).toBe(false);
    expect('providerId' in buildDeviceLinkCreateArgs(base)).toBe(false);
  });

  it('预生成 id 透传进 args(远程 worktree 流程:与 worktree:create 登记的绑定同 id)', () => {
    const args = buildDeviceLinkCreateArgs({
      ...base,
      id: 'session-preset-1',
      workingDir: '/host/repo/.xdt-worktrees/auto-x1',
    });
    expect(args.id).toBe('session-preset-1');
    expect(args.workingDir).toBe('/host/repo/.xdt-worktrees/auto-x1');
    expect(args.workspaceKind).toBe('project');
  });

  it('缺省 id 不出现在 args(非 worktree 流程由被控端自行生成)', () => {
    expect('id' in buildDeviceLinkCreateArgs(base)).toBe(false);
  });

  describe('无项目目录 = 在该设备上建 standalone dialogue', () => {
    const noDir = {
      agentKind: 'cc' as const,
      model: 'claude-sonnet-4-6',
      effort: 'medium' as const,
      permissionMode: 'acceptEdits' as const,
      fastMode: false,
    };

    it('缺省 workingDir → workspaceKind 为 dialogue,且不带 workingDir 字段', () => {
      const args = buildDeviceLinkCreateArgs(noDir);
      expect(args.workspaceKind).toBe('dialogue');
      expect('workingDir' in args).toBe(false);
    });

    it('空串 / 纯空白 workingDir 同样落到 dialogue(不把脏值当真实路径送去被控端校验)', () => {
      for (const dir of ['', '   ', '\t']) {
        const args = buildDeviceLinkCreateArgs({ ...noDir, workingDir: dir });
        expect(args.workspaceKind).toBe('dialogue');
        expect('workingDir' in args).toBe(false);
      }
    });

    it('归属一致是双向的:两个字段同源派生,不可能出现「带目录却标 dialogue」', () => {
      expect(buildDeviceLinkCreateArgs({ ...noDir, workingDir: '/host/proj' }).workspaceKind).toBe('project');
      expect(buildDeviceLinkCreateArgs(noDir).workspaceKind).toBe('dialogue');
    });

    it('workingDir 末尾带空格时原样传到创建参数（仅用去空白判断是否为空）', () => {
      const args = buildDeviceLinkCreateArgs({ ...noDir, workingDir: '/host/proj ' });
      expect(args.workspaceKind).toBe('project');
      expect(args.workingDir).toBe('/host/proj ');
    });

    it('workingDir 全是空格时仍按没有目录处理（workspaceKind 为 dialogue 且不带 workingDir）', () => {
      const args = buildDeviceLinkCreateArgs({ ...noDir, workingDir: '    ' });
      expect(args.workspaceKind).toBe('dialogue');
      expect('workingDir' in args).toBe(false);
    });

    it('dialogue 也照样透传 extraDirs / providerId(对话同样可带引用目录与指定来源)', () => {
      const args = buildDeviceLinkCreateArgs({
        ...noDir,
        extraDirs: ['/host/refs'],
        providerId: 'anthropic',
      });
      expect(args.workspaceKind).toBe('dialogue');
      expect(args.extraDirs).toEqual(['/host/refs']);
      expect(args.providerId).toBe('anthropic');
    });
  });
});

describe('buildProvisionalRemoteSession', () => {
  const NOW = '2026-07-30T03:00:00.000Z';
  const project = buildDeviceLinkCreateArgs({
    agentKind: 'codex',
    workingDir: '/peer/proj',
    model: 'gpt-5.4',
    effort: 'high',
    permissionMode: 'plan',
    fastMode: true,
    extraDirs: ['/peer/refs'],
    providerId: 'openai',
  });
  const dialogue = buildDeviceLinkCreateArgs({
    agentKind: 'cc',
    model: 'sonnet',
    effort: 'medium',
    permissionMode: 'default',
    fastMode: false,
  });

  it('workingDir 取被控端 create 响应的 workDir —— 纯对话的运行目录控制端根本猜不到', () => {
    const row = buildProvisionalRemoteSession({
      sessionId: 's-1',
      workDir: '/peer/.cindy/dialogues/s-1',
      args: dialogue,
      nowIso: NOW,
    });
    expect(row.workingDir).toBe('/peer/.cindy/dialogues/s-1');
    expect(row.workspaceKind).toBe('dialogue');
  });

  it('运行配置照抄刚提交的 args,不另推一遍(否则临时行会和对端实际建的不一致)', () => {
    const row = buildProvisionalRemoteSession({
      sessionId: 's-2',
      workDir: '/peer/proj',
      args: project,
      nowIso: NOW,
    });
    expect(row.model).toBe('gpt-5.4');
    expect(row.effort).toBe('high');
    expect(row.permissionMode).toBe('plan');
    expect(row.fastMode).toBe(true);
    expect(row.providerId).toBe('openai');
    expect(row.extraDirs).toEqual(['/peer/refs']);
    expect(row.workspaceKind).toBe('project');
  });

  it('agentKind 转回本机形态(args 里是 maker-core 形态)', () => {
    expect(
      buildProvisionalRemoteSession({ sessionId: 's', workDir: '/w', args: project, nowIso: NOW })
        .agentKind,
    ).toBe('codex');
    expect(
      buildProvisionalRemoteSession({ sessionId: 's', workDir: '/w', args: dialogue, nowIso: NOW })
        .agentKind,
    ).toBe('cc');
    const pi = buildDeviceLinkCreateArgs({
      agentKind: 'pi', model: 'gpt-5.4', effort: 'high', permissionMode: 'auto', fastMode: true,
    });
    expect(
      buildProvisionalRemoteSession({ sessionId: 's', workDir: '/w', args: pi, nowIso: NOW })
        .agentKind,
    ).toBe('pi');
  });

  it('新会话的确定初值:active / 未置顶 / 计数为 0 / 标题与被控端 create 的默认值一致', () => {
    const row = buildProvisionalRemoteSession({
      sessionId: 's-3',
      workDir: '/w',
      args: dialogue,
      nowIso: NOW,
    });
    expect(row.status).toBe('active');
    expect(row.pinnedAt).toBeNull();
    expect(row.clearedAt).toBeNull();
    expect(row.sdkSessionId).toBeNull();
    expect(row.totalTokenUsage).toBe(0);
    expect(row.title).toBe('New Maker');
  });

  it('userSendAt 与被控端新行一致为空:「正在发第一条」交给投影层的首条发送叠加层', () => {
    const row = buildProvisionalRemoteSession({
      sessionId: 's-4',
      workDir: '/w',
      args: dialogue,
      nowIso: NOW,
    });
    expect(row.userSendAt).toBeNull();
    expect(row.createdAt).toBe(NOW);
    expect(row.updatedAt).toBe(NOW);
  });

  it('providerId 缺省(跟随默认路由)时落 null,不留 undefined', () => {
    const row = buildProvisionalRemoteSession({
      sessionId: 's-5',
      workDir: '/w',
      args: dialogue,
      nowIso: NOW,
    });
    expect(row.providerId).toBeNull();
    expect(row.extraDirs).toEqual([]);
  });
});

describe('Agent 在另一台电脑运行', () => {
  const NOW = '2026-10-09T03:00:00.000Z';
  const candidate = {
    model: 'c-model',
    effort: 'high' as const,
    permissionMode: 'default' as const,
    fastMode: false,
  };
  const agentComputerCatalog = [deviceProvider('c-open', true, ['c-model'])];

  it('agentDeviceId 交给被控电脑,来源按那台电脑的目录解析', () => {
    const args = resolveDeviceLinkSubmission({
      agentKind: 'cc',
      workingDir: '/peer/proj',
      candidate,
      deviceProviders: agentComputerCatalog,
      capabilityAgentKind: 'claude-code',
      agentDeviceId: 'device-c',
    });
    expect(args.agentDeviceId).toBe('device-c');
    expect(args.providerId).toBe('c-open');
    expect(args.model).toBe('c-model');
  });

  it('Agent 在被控电脑本身时不带这个字段(旧被控电脑与原有调用不变)', () => {
    for (const agentDeviceId of [undefined, null, '']) {
      const args = resolveDeviceLinkSubmission({
        agentKind: 'cc',
        candidate,
        deviceProviders: agentComputerCatalog,
        capabilityAgentKind: 'claude-code',
        agentDeviceId,
      });
      expect('agentDeviceId' in args).toBe(false);
    }
  });

  it('临时行就带上 Agent 所在电脑;不带时不出现这个字段', () => {
    const remote = buildDeviceLinkCreateArgs({
      agentKind: 'cc',
      model: 'c-model',
      effort: 'high',
      permissionMode: 'default',
      fastMode: false,
      agentDeviceId: 'device-c',
    });
    expect(
      buildProvisionalRemoteSession({ sessionId: 's-6', workDir: '/w', args: remote, nowIso: NOW })
        .agentDeviceId,
    ).toBe('device-c');
    const plain = buildDeviceLinkCreateArgs({
      agentKind: 'cc',
      model: 'b-model',
      effort: 'high',
      permissionMode: 'default',
      fastMode: false,
    });
    expect(
      'agentDeviceId' in
        buildProvisionalRemoteSession({ sessionId: 's-7', workDir: '/w', args: plain, nowIso: NOW }),
    ).toBe(false);
  });
});

describe('resolveDeviceLinkSubmission', () => {
  const AGENT = 'claude-code' as const;
  const candidate = {
    model: 'claude-sonnet-4-6',
    effort: 'medium' as const,
    permissionMode: 'default' as const,
    fastMode: false,
  };

  it('仍然有效的显式来源原样保留', () => {
    const args = resolveDeviceLinkSubmission({
      agentKind: 'cc',
      workingDir: '/peer/proj',
      candidate: { ...candidate, providerId: 'anthropic' },
      deviceProviders: [deviceProvider('anthropic', true, ['claude-sonnet-4-6'])],
      capabilityAgentKind: AGENT,
    });
    expect(args.providerId).toBe('anthropic');
    expect(args.workspaceKind).toBe('project');
    expect(args.workingDir).toBe('/peer/proj');
  });

  it('被控端已断开时保留显式连接，交给被控端校验而不改用其他账号', () => {
    const args = resolveDeviceLinkSubmission({
      agentKind: 'cc',
      candidate: { ...candidate, providerId: 'stale-source' },
      deviceProviders: [deviceProvider('anthropic', true, ['claude-sonnet-4-6'])],
      capabilityAgentKind: AGENT,
    });
    expect(args.providerId).toBe('stale-source');
  });

  it('来源仍在但已不提供当前模型时仍保留账号身份', () => {
    const args = resolveDeviceLinkSubmission({
      agentKind: 'cc',
      candidate: { ...candidate, providerId: 'other' },
      deviceProviders: [
        deviceProvider('other', true, ['some-other-model']),
        deviceProvider('anthropic', true, ['claude-sonnet-4-6']),
      ],
      capabilityAgentKind: AGENT,
    });
    expect(args.providerId).toBe('other');
  });

  it('没有任何来源提供模型时也不丢弃显式账号', () => {
    const args = resolveDeviceLinkSubmission({
      agentKind: 'cc',
      candidate: { ...candidate, providerId: 'stale-source' },
      deviceProviders: [deviceProvider('other', true, ['some-other-model'])],
      capabilityAgentKind: AGENT,
    });
    expect(args.providerId).toBe('stale-source');
  });

  it('目录尚未加载完时仍保留显式账号', () => {
    const args = resolveDeviceLinkSubmission({
      agentKind: 'cc',
      candidate: { ...candidate, providerId: 'anything' },
      deviceProviders: [],
      capabilityAgentKind: AGENT,
    });
    expect(args.providerId).toBe('anything');
  });

  it('提交前按选中来源清掉已知无 effort 模型的旧档位', () => {
    const args = resolveDeviceLinkSubmission({
      agentKind: 'pi',
      candidate: { ...candidate, model: 'qwen3:14b', effort: 'medium', providerId: 'ollama' },
      deviceProviders: [deviceProvider('ollama', true, ['qwen3:14b'], 'pi', { effortsUnknown: false })],
      capabilityAgentKind: 'pi',
    });
    expect(args.effort).toBe('');
  });

  it('提交前把选中来源已失效的 effort 校准到该来源默认档位', () => {
    const args = resolveDeviceLinkSubmission({
      agentKind: 'pi',
      candidate: { ...candidate, model: 'qwen3:14b', effort: 'medium', providerId: 'ollama' },
      deviceProviders: [deviceProvider('ollama', true, ['qwen3:14b'], 'pi', {
        efforts: ['low', 'high'], defaultEffort: 'high',
      })],
      capabilityAgentKind: 'pi',
    });
    expect(args.effort).toBe('high');
  });

  it('提交前无默认档位时回落到选中来源当前档位列表首项', () => {
    const args = resolveDeviceLinkSubmission({
      agentKind: 'pi',
      candidate: { ...candidate, model: 'qwen3:14b', effort: 'medium', providerId: 'ollama' },
      deviceProviders: [deviceProvider('ollama', true, ['qwen3:14b'], 'pi', { efforts: ['low', 'high'] })],
      capabilityAgentKind: 'pi',
    });
    expect(args.effort).toBe('low');
  });

  it('提交前失效的默认档位也回落到当前列表首项', () => {
    const args = resolveDeviceLinkSubmission({
      agentKind: 'pi',
      candidate: { ...candidate, model: 'qwen3:14b', effort: 'medium', providerId: 'ollama' },
      deviceProviders: [deviceProvider('ollama', true, ['qwen3:14b'], 'pi', {
        efforts: ['low', 'high'], defaultEffort: 'medium',
      })],
      capabilityAgentKind: 'pi',
    });
    expect(args.effort).toBe('low');
  });

  it('提交前保留选中来源合法档位，不受同名无档位来源或默认值影响', () => {
    const args = resolveDeviceLinkSubmission({
      agentKind: 'pi',
      candidate: { ...candidate, model: 'qwen3:14b', effort: 'medium', providerId: 'reasoning' },
      deviceProviders: [
        deviceProvider('plain', true, ['qwen3:14b'], 'pi'),
        deviceProvider('reasoning', true, ['qwen3:14b'], 'pi', {
          efforts: ['medium', 'high'], defaultEffort: 'high',
        }),
      ],
      capabilityAgentKind: 'pi',
    });
    expect(args.providerId).toBe('reasoning');
    expect(args.effort).toBe('medium');
  });

  it('提交前只按选中来源的当前能力校准，不使用其他同名来源支持的旧档位', () => {
    const args = resolveDeviceLinkSubmission({
      agentKind: 'pi',
      candidate: { ...candidate, model: 'qwen3:14b', effort: 'medium', providerId: 'updated' },
      deviceProviders: [
        deviceProvider('other', true, ['qwen3:14b'], 'pi', { efforts: ['medium', 'high'] }),
        deviceProvider('updated', true, ['qwen3:14b'], 'pi', {
          efforts: ['low', 'high'], defaultEffort: 'high',
        }),
      ],
      capabilityAgentKind: 'pi',
    });
    expect(args.providerId).toBe('updated');
    expect(args.effort).toBe('high');
  });

  it('未指定来源时按解析出的默认来源校准失效档位', () => {
    const args = resolveDeviceLinkSubmission({
      agentKind: 'pi',
      candidate: { ...candidate, model: 'qwen3:14b', effort: 'medium', providerId: null },
      deviceProviders: [deviceProvider('ollama', true, ['qwen3:14b'], 'pi', {
        efforts: ['low', 'high'], defaultEffort: 'high',
      })],
      capabilityAgentKind: 'pi',
    });
    expect(args.providerId).toBe('ollama');
    expect(args.effort).toBe('high');
  });

  it.each<{ efforts: CatalogModel['efforts'] }>([
    { efforts: [] },
    { efforts: ['low', 'high'] },
  ])('档位能力未知时保留候选档位 (%j)', ({ efforts }) => {
    const args = resolveDeviceLinkSubmission({
      agentKind: 'pi',
      candidate: { ...candidate, model: 'qwen3:14b', effort: 'medium', providerId: 'ollama' },
      deviceProviders: [deviceProvider('ollama', true, ['qwen3:14b'], 'pi', {
        efforts, defaultEffort: 'high', effortsUnknown: true,
      })],
      capabilityAgentKind: 'pi',
    });
    expect(args.effort).toBe('medium');
  });

  it.each(['medium', 'high'])('旧主机空档位表缺少能力标记时保留候选档位 (%s)', (effort) => {
    const args = resolveDeviceLinkSubmission({
      agentKind: 'pi',
      candidate: { ...candidate, model: 'qwen3:14b', effort, providerId: 'ollama' },
      deviceProviders: [deviceProvider('ollama', true, ['qwen3:14b'], 'pi')],
      capabilityAgentKind: 'pi',
    });
    expect(args.effort).toBe(effort);
  });

  it.each(['missing-provider', 'missing-model'])('缺少选中来源或模型时不使用其他来源校准 (%s)', (providerId) => {
    const args = resolveDeviceLinkSubmission({
      agentKind: 'pi',
      candidate: { ...candidate, model: 'qwen3:14b', effort: 'medium', providerId },
      deviceProviders: [
        deviceProvider('missing-model', true, ['different-model'], 'pi'),
        deviceProvider('other', true, ['qwen3:14b'], 'pi', { efforts: ['low', 'high'] }),
      ],
      capabilityAgentKind: 'pi',
    });
    expect(args.providerId).toBe(providerId);
    expect(args.effort).toBe('medium');
  });

  it('无项目目录 → dialogue,且不把 workingDir 塞进 payload(转调派生未被绕过)', () => {
    const args = resolveDeviceLinkSubmission({
      agentKind: 'codex',
      candidate: { ...candidate, providerId: null },
      deviceProviders: [deviceProvider('anthropic', true, ['claude-sonnet-4-6'])],
      capabilityAgentKind: AGENT,
      extraDirs: ['/peer/ref'],
      id: 'preset-id',
    });
    expect(args.workspaceKind).toBe('dialogue');
    expect('workingDir' in args).toBe(false);
    expect(args.agentKind).toBe('codex');
    expect(args.extraDirs).toEqual(['/peer/ref']);
    expect(args.id).toBe('preset-id');
  });

  it('同一组候选值:发送路径与建目标路径的输出必须完全一致', () => {
    const shared = {
      agentKind: 'cc' as const,
      workingDir: '/peer/proj',
      extraDirs: ['/peer/ref'],
      deviceProviders: [deviceProvider('anthropic', true, ['claude-sonnet-4-6'])],
      capabilityAgentKind: AGENT,
    };
    const fromSend = resolveDeviceLinkSubmission({
      ...shared,
      candidate: { ...candidate, providerId: 'stale-source' },
    });
    const fromGoal = resolveDeviceLinkSubmission({
      ...shared,
      candidate: { ...candidate, providerId: 'stale-source' },
    });
    expect(fromGoal).toEqual(fromSend);
    expect(fromSend.providerId).toBe('stale-source');
  });

  it('被控电脑插件引擎新建任务：走唯一入口组装 acp 参数，且乐观临时行保持 agentKind=acp', () => {
    const args = resolveDeviceLinkSubmission({
      agentKind: 'cc',
      id: 'remote-acp-1',
      workingDir: '/peer/proj',
      extraDirs: ['/local/ignored'],
      writableDirs: ['/local/writable-ignored'],
      agentDeviceId: 'device-c',
      candidate: {
        model: 'claude-sonnet-4-6',
        effort: 'medium',
        permissionMode: 'plan',
        fastMode: true,
        planModeEnabled: true,
        providerId: 'anthropic',
      },
      deviceProviders: [deviceProvider('anthropic', true, ['claude-sonnet-4-6'])],
      capabilityAgentKind: AGENT,
      pluginEngine: {
        providerId: 'acp-plugin:agy-plugin:agy',
        model: '',
        effort: 'high',
        permissionMode: 'bypassPermissions',
      },
    });
    expect(args).toEqual({
      agentKind: 'acp',
      id: 'remote-acp-1',
      workingDir: '/peer/proj',
      workspaceKind: 'project',
      model: 'default',
      effort: 'high',
      permissionMode: 'bypassPermissions',
      fastMode: false,
      providerId: 'acp-plugin:agy-plugin:agy',
    });
    const provisional = buildProvisionalRemoteSession({
      sessionId: 'remote-acp-1',
      workDir: '/peer/proj',
      args,
      nowIso: '2026-11-21T05:00:00.000Z',
    });
    expect(provisional.agentKind).toBe('acp');
    expect(provisional.providerId).toBe('acp-plugin:agy-plugin:agy');
    expect(provisional.model).toBe('default');
    expect(provisional.effort).toBe('high');
    expect(provisional.permissionMode).toBe('bypassPermissions');
    expect(provisional.fastMode).toBe(false);
    expect(provisional.planModeEnabled).toBe(false);
    expect('agentDeviceId' in provisional).toBe(false);
  });
});
