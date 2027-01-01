import { describe, expect, it } from 'vitest';
import { payload, sampleToolArgs, UUID } from './hostToolSamplesFixture.js';
import { GHOST_HOST_TOOL_GROUPS } from '@cindy/plugin-protocol';
import { createXdtHelperMcpServer } from '../../../../../../packages/lizi-mcps/src/lizi_xdtHelperMcpServer.js';

const TASK_ONLY_SETTINGS = new Set([
  'list_model_providers', 'get_model_configuration', 'manage_media_guide', 'set_model_configuration',
  'configure_model_provider', 'configure_model_connection', 'manage_custom_routes',
  'get_pi_runtime', 'update_pi_runtime', 'import_theme_package', 'list_app_actions', 'run_app_action',
]);
const CURRENT_TASK_ONLY = new Set([
  'set_current_session_title', 'create_task_worktree', 'list_worktree_sparse_profiles', 'hibernate_task_worktree', 'get_shared_task_state', 'create_shared_task_invitation',
  'request_phone_diagnostic_logs', 'list_dispatched_tasks',
]);
const pluginContext: Parameters<typeof createXdtHelperMcpServer>[1] = {
  agentKind: 'claude-code', workingDir: '',
  hostCaller: { kind: 'plugin', pluginId: 'reach-test', dataOwnerId: 'owner', ownerGeneration: 1 },
};
pluginContext.getSessionContext = () => pluginContext;

const hostReached = new Error('test Host port reached');
function hostFixture(): Parameters<typeof createXdtHelperMcpServer>[0] {
  const reject = () => {
    const reached = Promise.reject(hostReached);
    reached.catch(() => {});
    return reached;
  };
  const make = (): unknown => new Proxy(reject, {
    get: (_target, key) => key === 'then' || typeof key === 'symbol' ? undefined : make(),
  });
  const success = async () => ({ fixture: true });
  const overrides = {
    authorizeCall: undefined,
    logger: undefined,
    withInputAttempt: run => run(),
    sessionControl: {
      updateQueuedMessage: reject, cancelQueuedMessage: reject, steerQueuedMessage: reject,
      moveQueuedMessage: reject, holdQueuedMessage: reject, releaseQueueHold: reject,
      steerSession: reject, stopSessionTurn: reject,
      getSessionRuntime: reject, setSessionRuntime: reject, controlSession: reject,
    },
    terminal: { call: success },
    files: { call: success },
    storage: { call: success },
    hostServices: { list: success, listDevices: async () => ({ devices: [], crossDeviceAvailable: true }) },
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
        const probe = await call({ reach_probe: true });
        const schema = probe.data?.schema;
        expect(probe.errorCode, name).toBe('INVALID_ARGS');
        expect(schema, name).toMatchObject({ type: 'object' });
        const args = sampleToolArgs(schema!, INPUTS[name]);
        const taskOnly = TASK_ONLY_SETTINGS.has(name) || CURRENT_TASK_ONLY.has(name);
        try {
          let result = await call(args);
          if (name === 'rename_sessions') {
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
