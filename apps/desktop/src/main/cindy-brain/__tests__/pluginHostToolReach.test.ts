import { describe, expect, it } from 'vitest';
import { payload, sampleToolArgs, UUID } from './hostToolSamplesFixture.js';
import { GHOST_HOST_TOOL_GROUPS } from '@cindy/plugin-protocol';
import { createXdtHelperMcpServer } from '../../../../../../packages/lizi-mcps/src/lizi_xdtHelperMcpServer.js';

// 测试价值
// - 生产入口与可观察结果：经 hostTools.call 调用真实 helper handler；有效的插件调用
//   必须到达 Host 回调、返回结果或给出明确的不支持错误。
// - 规则依据：plugin-host-tools.md「插件复用 Agent 的同一处理器」；2026-12 盘点发现项目、标签、
//   任务移动与改名在已开放组里仍一律拒绝插件。
// - 现有覆盖缺口：各工具测试只覆盖自己的插件分支，新工具漏接时没有测试会失败。
// - 最小失败输入：插件上下文（无 sessionId）调用 list_projects。
// - tier：unit；只用进程内注册表与替身依赖。单跑约 1.3 秒。

// Preserve the existing settings boundaries for raw provider access, managed
// Pi installation and task-authorized theme files.
const TASK_ONLY_SETTINGS = new Set([
  'list_model_providers', 'get_model_configuration', 'manage_media_guide', 'set_model_configuration',
  'configure_model_provider', 'configure_model_connection', 'manage_custom_routes',
  'get_pi_runtime', 'update_pi_runtime', 'import_theme_package',
]);
const CURRENT_TASK_ONLY = new Set([
  'set_current_session_title', 'create_task_worktree', 'get_shared_task_state', 'create_shared_task_invitation',
  'request_phone_diagnostic_logs',
]);
const pluginContext: Parameters<typeof createXdtHelperMcpServer>[1] = {
  agentKind: 'claude-code', workingDir: '',
  hostCaller: { kind: 'plugin', pluginId: 'reach-test', dataOwnerId: 'owner', ownerGeneration: 1 },
};
pluginContext.getSessionContext = () => pluginContext;

const hostReached = new Error('test Host port reached');
function hostFixture(): Parameters<typeof createXdtHelperMcpServer>[0] {
  // Future optional Host ports are present by default. A sentinel marks the
  // exact point where a real handler hands off to the fake backend.
  const reject = () => {
    const reached = Promise.reject(hostReached);
    reached.catch(() => {}); // Also safe for callbacks that do not await.
    return reached;
  };
  const make = (): unknown => new Proxy(reject, {
    get: (_target, key) => key === 'then' || typeof key === 'symbol' ? undefined : make(),
  });
  // Some handlers redact backend errors. Give them an inert success result so
  // a generic catch cannot be mistaken for successful dispatch.
  const success = async () => ({ fixture: true });
  const overrides = {
    authorizeCall: undefined,
    logger: undefined,
    sessionControl: {
      updateQueuedMessage: reject, cancelQueuedMessage: reject, steerQueuedMessage: reject,
      moveQueuedMessage: reject, holdQueuedMessage: reject, releaseQueueHold: reject,
      steerSession: reject, stopSessionTurn: reject,
      getSessionRuntime: reject, setSessionRuntime: reject, controlSession: reject,
    },
    terminal: { call: success },
    files: { call: success },
    storage: { call: success },
    hostServices: { list: success },
    subscriptionUsage: { read: success, readSession: success },
    providerReads: { call: success },
    providerSharing: { call: success },
    providerSettings: { call: success },
    github: { call: success },
    appSettings: { call: success, navigationDeviceId: () => 'fixture' },
    renameSessions: async ({ changes }) => ({
      ok: true as const,
      changes: changes.map(({ sessionId, title }) => ({
        sessionId, currentTitle: 'Old title', newTitle: title, workingDir: null, updatedAt: '2026-12-01T00:00:00Z',
      })),
    }),
  } satisfies Partial<Parameters<typeof createXdtHelperMcpServer>[0]>;
  return new Proxy({}, {
    get: (_target, key) => (typeof key === 'symbol' || key === 'then' ? undefined
      : Object.hasOwn(overrides, key) ? overrides[key as keyof typeof overrides] : make()),
    has: () => true,
  }) as Parameters<typeof createXdtHelperMcpServer>[0];
}

const INPUTS: Record<string, Record<string, unknown>> = {
  create_project: { name: 'Fixture project' },
  update_project_info: { project_key: 'local:/repo', field: 'notificationsMuted', value: false },
  snooze_sessions: { until: 'indefinite' },
  import_session: { attachment_ref: `handoff:${UUID}` },
  set_session_runtime: { model: 'fixture', expected_generation: 0 },
  set_session_tool_catalog: { method: 'setActiveTools', args: [['fixture']] },
};

describe('plugin Host tool reach', () => {
  it('admits a plugin caller to every tool in a declarable group or reports it unsupported', async () => {
    const server = createXdtHelperMcpServer(hostFixture(), pluginContext);
    const groups = new Set<string>(GHOST_HOST_TOOL_GROUPS);
    const unexpected: string[] = [];
    const checked = (server.hostTools.list?.() ?? []).filter(tool => groups.has(tool.category));
    try {
      for (const { name, category } of checked) {
        const call = async (args: Record<string, unknown>) => payload(await server.hostTools.call(name, args));
        // An unknown key makes the strict registry report the tool's own schema.
        const probe = await call({ reach_probe: true });
        const schema = probe.data?.schema;
        expect(probe.errorCode, name).toBe('INVALID_ARGS');
        expect(schema, name).toMatchObject({ type: 'object' });
        const args = sampleToolArgs(schema!, INPUTS[name]);
        const taskOnly = TASK_ONLY_SETTINGS.has(name) || CURRENT_TASK_ONLY.has(name);
        try {
          let result = await call(args);
          if (name === 'rename_sessions') {
            // The write, not the preview, used to require a caller task.
            expect(result.confirmation_token, name).toBeTypeOf('string');
            result = await call({ ...args, dry_run: false, confirmation_token: result.confirmation_token });
          }
          const expectedRefusal = TASK_ONLY_SETTINGS.has(name) ? 'CAPABILITY_NOT_AVAILABLE' : 'UNSUPPORTED_CAPABILITY';
          const admitted = result.ok === true || result.data?.hint === hostReached.message;
          if (result.errorCode === expectedRefusal || (!taskOnly && admitted)) continue;
          unexpected.push(`${name} (${category}) ${JSON.stringify(args)} → ${JSON.stringify(result)}`);
        } catch (error) {
          if (error !== hostReached || taskOnly) throw new Error(`${name} (${category}) threw for ${JSON.stringify(args)}`, { cause: error });
        }
      }
    } finally { await server.close(); }
    expect(checked.length).toBeGreaterThan(0);
    expect(checked.map(tool => tool.name)).toEqual(expect.arrayContaining([...CURRENT_TASK_ONLY]));
    expect(unexpected).toEqual([]);
  });
});
