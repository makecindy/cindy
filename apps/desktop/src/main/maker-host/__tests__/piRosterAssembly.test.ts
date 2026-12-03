import { configureUserDataDir } from '../../userDataPath.js';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os, { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  args: [] as string[],
  env: {} as Record<string, string | undefined>,
  binaryPath: '',
  ripgrepPath: '',
  userDataPath: '',
  remoteByom: false,
}));

vi.mock('../cli-proxy-bridge.js', () => ({
  ensureCliProxyBridge: async () => 'http://127.0.0.1:9876',
}));
vi.mock('../outbound-proxy-resolver.js', () => ({
  resolveDesktopOutboundProxy: async () => null,
}));

// Skill discovery, companion DB runtime, subscription pools, local Ollama preflight,
// and offline Pi binary catalog probing are covered by dedicated suites, not this
// prompt/proxy/remote-probe fixture. Keeping them out avoids pulling localDb /
// usageBroadcaster into collection and prevents spawning `pi --list-models` per case.
vi.mock('../managed-skills.js', () => ({
  listCindyManagedSkills: async () => [],
  cindyManagedSkillRoots: async () => [],
}));
vi.mock('../../skillhub/customizationScanHost', () => ({
  scanLocalCustomizations: async () => ({ items: [], errors: [] }),
}));
vi.mock('../../bot-import/runtime.js', () => ({
  resolveCompanionRuntimeEnvironment: async () => undefined,
}));
vi.mock('../../local-model-runtime/preflight.js', () => ({
  ensureManagedOllamaReadyForSession: async () => undefined,
}));
vi.mock('../../cindy-brain/piSubagentRunnerHost.js', () => ({
  spawnPiSubagentRunner: vi.fn(),
}));
vi.mock('../../i18n.desktop.js', () => ({
  t: (key: string) => key,
}));
vi.mock('../../subscription-accounts/runtime.js', () => ({
  hasConnectedSubscriptionPool: () => false,
}));
vi.mock('../codex-account-auth.desktop.js', () => ({
  codexAccountState: () => ({ authenticated: false }),
  isOpenAiSubscriptionProviderId: () => false,
}));
vi.mock('../subscription-account-auth.js', () => ({
  subscriptionAccountKind: () => null,
  subscriptionAccountState: async () => ({ authenticated: false }),
}));
vi.mock('../generic-oauth.desktop.js', () => ({
  readCachedGenericOAuthAccessToken: () => null,
}));
vi.mock('../subscriptionPoolCatalog.desktop.js', async () => {
  const { getActiveCatalog } = await import('../active-catalog.js');
  return {
    getDesktopProviderModelAccessCatalog: () => getActiveCatalog(),
  };
});
vi.mock('../mcp-tool-approval-policy.js', () => ({
  getDesktopMcpToolApprovalPolicy: () => 'ask',
  getDesktopMcpToolApprovalEvidence: () => undefined,
}));
vi.mock('../pi-managed-package-mutation.js', () => ({
  mutateAuthorizedPiManagedPackage: vi.fn(),
}));
vi.mock('../piNativeProvidersCore.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../piNativeProvidersCore.js')>();
  return {
    ...actual,
    createPiNativeProviderResolver: (
      ports: Parameters<typeof actual.createPiNativeProviderResolver>[0],
    ) =>
      actual.createPiNativeProviderResolver({
        ...ports,
        readPiBundledModels: async () => null,
      }),
  };
});
// Account discovery persistence is outside this runtime/route fixture.
vi.mock('../model-discovery/xai.js', () => ({
  discardXaiModelsDiskCache: vi.fn(async () => {}),
}));

vi.mock('electron', () => ({
  app: {
    getPath: () => state.userDataPath,
  },
}));

vi.mock('../../agent-binaries/index.js', () => ({
  getReadyBinaryPath: () => state.binaryPath,
}));

vi.mock('../runtime-configs.js', () => ({
  getRipgrepBinaryPath: () => state.ripgrepPath,
  // Cache route identities now resolve the real upstream even for local Pi.
  claudeUpstreamEndpoint: () => 'https://upstream.test/v1',
}));

vi.mock('../../mcp-integrations/piEnvironment.desktop.js', () => ({
  getPiExtraSpawnConfig: async () => ({ mcpBridge: null, mcpEnv: {} }),
}));

vi.mock('../auth-adapters.js', () => ({
  desktopClaudeAuthAdapter: { ensureSharedGlobalSkills: async () => undefined },
  desktopCodexAuthAdapter: {},
  readClaudeApiKey: () => 'test-key',
}));

vi.mock('../anthropic-compat-proxy-host.js', () => ({
  getClaudeEndpoint: () => 'http://127.0.0.1:9',
  // This prompt-assembly fixture represents an already-running local proxy.
  isAnthropicCompatProxyHandleReady: () => true,
}));

vi.mock('../claude-native-auth.js', () => ({
  hasClaudeNativeLogin: () => false,
  hasClaudeNativeLoginUnbound: () => false,
}));

vi.mock('../grok-oauth-login.desktop.js', () => ({
  hasGrokOAuthLogin: () => false,
}));

vi.mock('../custom-provider-header-secrets.js', () => ({
  listCustomProvidersWithSecureHeaders: async () => state.remoteByom ? [{
    id: 'shared-loopback', name: 'Shared loopback', auth: { method: 'none' },
    runtimes: { pi: { baseUrl: 'http://127.0.0.1:23425/v1', wireProtocol: 'openai-chat', models: [{ id: 'local-model' }] } },
  }] : [],
}));

vi.mock('../../secrets/providerSecretStore.js', () => ({
  readCustomProviderKey: () => null,
}));

vi.mock('../memory-settings-store.js', () => ({
  readMemorySettings: () => ({ pi: false, maker: false }),
}));

vi.mock('../pi-package-store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../pi-package-store.js')>()),
  resolveManagedPiNativePackagePaths: async () => [],
  resolveManagedPiPackageResources: async () => ({
    extensions: [],
    skills: [],
    promptTemplates: [],
    packageRoots: [],
  }),
}));

vi.mock('../pi-proxy-session-auth.js', () => ({
  registerPiProxySession: () => undefined,
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child() {
      return this;
    },
  }),
}));

// args 经 createTransport → createPiStdioTransport 传递(不在 PiRpcProcess 构造
// 参数里, 自轮 22 起); 测试从 stdio transport 的 opts 捕获 spawn args。
vi.mock('../../../../../../packages/maker-core/src/agents/pi/transport.js', () => ({
  createPiStdioTransport: (opts: { args: string[]; env: Record<string, string | undefined> }) => {
    state.args = opts.args;
    state.env = opts.env;
    return {} as never;
  },
}));

vi.mock('../../../../../../packages/maker-core/src/agents/pi/rpc-client.js', () => ({
  PiRpcProcess: class {
    isClosed = false;

    constructor(_opts: Record<string, unknown>) {}

    async request(cmd: { type: string }): Promise<{ success: boolean; data?: unknown }> {
      if (cmd.type === 'get_state') {
        return {
          success: true,
          data: { sessionFile: '/mock/session.jsonl', model: { contextWindow: 200_000 } },
        };
      }
      return { success: true, data: { entries: [] } };
    }

    send(): void {}

    async close(): Promise<void> {
      this.isClosed = true;
    }
  },
}));

import { buildPiAgent } from '../pi-host.js';
import { setXdGatewayModels } from '../active-catalog.js';

const logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child() {
    return this;
  },
};

describe('buildPiAgent roster prompt assembly', () => {
  // File-level temp root with per-case subdirectories keeps every case isolated
  // without running synchronous `rmSync` trees inside `afterEach`.
  let suiteRoot = '';
  let caseIndex = 0;
  let root = '';
  let workingDir = '';

  beforeAll(() => {
    suiteRoot = mkdtempSync(path.join(tmpdir(), 'pi-roster-assembly-'));
    state.binaryPath = path.join(suiteRoot, 'pi');
    state.ripgrepPath = path.join(suiteRoot, 'rg');
    writeFileSync(state.ripgrepPath, 'fake managed ripgrep');
  });

  beforeEach(() => {
    state.remoteByom = false;
    state.args = [];
    state.env = {};
    root = path.join(suiteRoot, `case-${++caseIndex}`);
    vi.spyOn(os, 'homedir').mockReturnValue(root);
    vi.stubEnv('PI_CODING_AGENT_DIR', path.join(root, 'native-pi-home'));
    mkdirSync(process.env.PI_CODING_AGENT_DIR!, { recursive: true });
    writeFileSync(path.join(process.env.PI_CODING_AGENT_DIR!, 'AGENTS.md'), 'host global context canary');
    workingDir = path.join(root, 'workspace');
    state.userDataPath = path.join(root, 'user-data');
    configureUserDataDir(state.userDataPath);
    mkdirSync(workingDir, { recursive: true });
    mkdirSync(state.userDataPath, { recursive: true });
    setXdGatewayModels([{
      id: 'm',
      name: 'M',
      contextWindow: 200_000,
      agents: ['pi'],
      perAgent: { pi: { wireProtocol: 'openai-responses' } },
    }]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    setXdGatewayModels([]);
  });

  afterAll(() => {
    if (suiteRoot) {
      rmSync(suiteRoot, { recursive: true, force: true });
    }
  });

  // #9148, unit: real Desktop factory -> native provider resolver -> PiAgent
  // must carry the SSH probe. Previously only xAI forwarding was wired; absent
  // hooks would keep reachable BYOM statically blocked. No native RPC/SSH claimed.
  it('passes the selected remote BYOM to the execution-host reachability probe', async () => {
    state.remoteByom = true;
    const probe = vi.fn(async () => false);
    const transport = vi.fn();
    const agent = buildPiAgent({ logger, probeRemotePiProviderEndpoint: probe, getRemotePiTransport: transport,
      capabilityAdditions: { availableModels: [{ id: 'local-model', displayName: 'Local', contextWindow: 200_000,
        efforts: [], defaultEffort: null }] } });
    try {
      await expect(agent!.startSession({ sessionId: 'remote-probe-wiring', workingDir,
        model: 'local-model', providerId: 'shared-loopback', remoteHostId: 'shared-network-host' }))
        .rejects.toThrow('[REMOTE_LOCAL_ONLY_PROVIDER]');
      expect(probe).toHaveBeenCalledExactlyOnceWith('shared-network-host', 'http://127.0.0.1:23425/v1');
      expect(transport).not.toHaveBeenCalled();
    } finally { await agent!.dispose(); }
  });

  // GUI launch has no shell proxy. The bridge transport tests cover PAC/CONNECT;
  // this unit test checks the environment that actually reaches the Pi executable.
  it.each([undefined, 'http://explicit.example:3128'])('starts Pi with the system or explicit HTTPS proxy (%s)', async explicit => {
    for (const key of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy']) {
      vi.stubEnv(key, undefined);
    }
    vi.stubEnv('HTTPS_PROXY', explicit);
    vi.stubEnv('NO_PROXY', 'intranet.example');
    const agent = buildPiAgent({ logger })!;
    let handle: Awaited<ReturnType<typeof agent.startSession>> | undefined;
    try {
      handle = await agent.startSession({ sessionId: 'proxy-session', workingDir, model: 'm' });
      expect(state.env.HTTPS_PROXY).toBe(explicit ?? 'http://127.0.0.1:9876');
      if (!explicit) expect(state.env.https_proxy).toBe(state.env.HTTPS_PROXY);
      expect(state.env.NO_PROXY?.split(',')).toEqual(expect.arrayContaining(['intranet.example', 'localhost', '127.0.0.1', '::1']));
      expect(state.env.HTTP_PROXY).toBeUndefined();
      expect(process.env.HTTPS_PROXY).toBe(explicit);
    } finally {
      await handle?.close();
      await agent.dispose();
    }
  });

  it('respects the host casing rules for the proxy and bypass list passed to Pi', async () => {
    for (const key of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy']) {
      vi.stubEnv(key, undefined);
    }
    vi.stubEnv('Https_Proxy', 'https://explicit.example:443');
    vi.stubEnv('No_Proxy', 'intranet.example');
    const isWindows = process.platform === 'win32';
    const agent = buildPiAgent({ logger })!;
    let handle: Awaited<ReturnType<typeof agent.startSession>> | undefined;
    try {
      handle = await agent.startSession({ sessionId: 'proxy-casing', workingDir, model: 'm' });
      expect(state.env.HTTPS_PROXY).toBe(isWindows ? 'https://explicit.example:443' : 'http://127.0.0.1:9876');
      expect(state.env.NO_PROXY?.split(',').includes('intranet.example')).toBe(isWindows);
    } finally {
      await handle?.close();
      await agent.dispose();
    }
  });

  it.each(['default', 'override', 'tilde'])('forwards roster and %s user context through real PiAgent startup', async (source) => {
    if (source !== 'override') {
      const defaultHome = path.join(root, '.pi', 'agent');
      mkdirSync(defaultHome, { recursive: true });
      writeFileSync(path.join(defaultHome, 'AGENTS.md'), 'host global context canary');
      vi.stubEnv('PI_CODING_AGENT_DIR', source === 'tilde' ? '~/.pi/agent' : undefined);
    }
    const getGhostRosterPrompt = vi.fn(({ workingDir: cwd }: { workingDir?: string }) =>
      cwd ? '<ghost-roster>\n{"id":"art"}\n</ghost-roster>' : '',
    );
    const agent = buildPiAgent({
      logger,
      getGhostRosterPrompt,
      capabilityAdditions: {
        availableModels: [
          {
            id: 'm',
            displayName: 'M',
            contextWindow: 200_000,
            efforts: [],
            defaultEffort: null,
            cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
            maxOutputTokens: 64_000,
          },
        ],
      },
    });
    expect(agent).not.toBeNull();

    let handle: Awaited<ReturnType<NonNullable<typeof agent>['startSession']>> | undefined;
    try {
      handle = await agent!.startSession({
        sessionId: 'roster-session',
        workingDir,
        model: 'm',
      });
      const promptIndex = state.args.indexOf('--append-system-prompt');
      expect(promptIndex).toBeGreaterThan(-1);
      const prompt = readFileSync(state.args[promptIndex + 1]!, 'utf8');
      expect(prompt).toContain(
        '<ghost-roster>\n{"id":"art"}\n</ghost-roster>',
      );
      // Production startup must carry the shared plan guidance once, while keeping
      // Pi's MCP gateway instructions and native prompt. Previously Pi missed plans.
      expect(prompt.match(/## User-facing plans/gu)).toHaveLength(1);
      expect(prompt).toContain('Name the real action and visible result instead.');
      expect(prompt).toContain('cindy_mcp_list_tools');
      expect(prompt).not.toContain('## Skill source precedence');
      expect(state.args).not.toContain('--system-prompt');
      expect(getGhostRosterPrompt).toHaveBeenCalledWith({ workingDir });
      expect(readFileSync(path.join(state.env.PI_CODING_AGENT_DIR!, 'AGENTS.md'), 'utf8'))
        .toBe('host global context canary');
    } finally {
      await handle?.close();
      await agent!.dispose();
    }
  });
});
