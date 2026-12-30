import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { buildUserProvider } from '@cindy/model-providers';
import { CodexAgent } from '../../../../../../packages/maker-core/src/agents/codex/index';
import type { Logger } from '../../../../../../packages/maker-core/src/interfaces/logger';
import type { InstalledGhost } from '../../../shared/ghost';
import type { AgentSwitchSessionRow } from '../../maker-ipc/sessionAgentSwitchHandler';
import type { PluginGatewayPorts } from '../../mcp-integrations/ghost';
import { nativeCodexFallbackModel } from '../codex-custom-context-catalog';
import { prepareCodexGlobalSkillsLinks } from '../codex-global-skills';
import { buildCodexProxySpawnArgs, CODEX_GATEWAY_PROVIDER_ID } from '../codex-gateway-config';

const fixture = vi.hoisted(() => ({ root: '' }));
vi.mock('electron', () => ({
  app: { isPackaged: true, getPath: () => fixture.root, getAppPath: () => fixture.root },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../codex-gateway-config.desktop.js', async importOriginal => ({
  ...await importOriginal<typeof import('../codex-gateway-config.desktop.js')>(),
  buildCodexGatewayBaseUrl: () => 'http://127.0.0.1:9',
}));
vi.mock('../../mcp-integrations/codexEnvironment.desktop.js', () => ({
  hasAttestedCodexDescendantMcpContext: () => false,
  canCodexDescendantCallGhost: async () => false,
  getAttestedCodexDescendantWorkingDir: () => undefined,
}));
vi.mock('../../mcp-integrations/ghost.desktop.js', () => ({ isAgentPluginToolAvailableByInstance: () => false }));
vi.mock('../../maker-ipc/botAuthorizationHost.js', () => ({ isBotAuthorizationSession: async () => false }));

const exec = promisify(execFile);
const binary = process.env.CINDY_CODEX_TEST_BINARY;
const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };
const model = 'gpt-6.3-astra';
const pluginId = 'fixture-audio';
const pluginSkill = 'fixture-plugin-audio';
const skillDescription = 'Compare synthetic audio denoising results against a reference track.';
const pluginRecall = 'Use for offline comparisons of noise reduction algorithms.';
const firstMessage = 'Continue the test session.';
const providerId = 'cprov-fixture';
const sessionId = 'fixture-codex-plugin-recall';

type ResponsesRequest = {
  model: string;
  instructions?: string;
  input: Array<{ role?: string; content?: Array<{ text?: string }> }>;
};

async function captureFirstRequest(binaryPath: string): Promise<ResponsesRequest> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-codex-plugin-recall-'));
  fixture.root = root;
  const codexHome = path.join(root, 'codex');
  const repository = path.join(root, 'repo');
  const worktree = path.join(root, 'worktree');
  const snapshot = path.join(root, 'ghost-install-state', 'skill-snapshots', pluginSkill);
  const requests: ResponsesRequest[] = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/responses') {
      res.writeHead(404).end();
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body) as ResponsesRequest);
    const item = {
      type: 'message', role: 'assistant', id: 'msg-fixture',
      content: [{ type: 'output_text', text: 'OK', annotations: [] }],
    };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      { type: 'response.created', response: { id: 'resp-fixture' } },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp-fixture', status: 'completed', output: [item],
        usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 } } },
    ]) {
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    }
    res.end();
  });
  const catalog = await import('../active-catalog.js');
  const routing = await import('../provider-route.js');
  const proxy = await import('../codex-proxy-host.desktop.js');
  const sessions = await import('../session-provider-store.js');
  let agent: CodexAgent | undefined;
  try {
    const { performSessionAgentSwitch } = await import('../../maker-ipc/sessionAgentSwitchHandler.js');
    const { appendPluginMarketDiscoveryPolicy, createGhostGateway } = await import('../../mcp-integrations/ghost.js');
    await fs.mkdir(codexHome);
    await fs.mkdir(snapshot, { recursive: true });
    const skillPath = path.join(snapshot, 'SKILL.md');
    await fs.writeFile(skillPath, `---\nname: ${pluginSkill}\ndescription: ${skillDescription}\n---\n\nUse a reference track.\n`);
    await exec('git', ['init', '--initial-branch=main', repository]);
    await exec('git', ['-C', repository, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-m', 'Initial']);
    await exec('git', ['-C', repository, 'worktree', 'add', '--detach', worktree, 'HEAD']);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    catalog.setCustomProviders([buildUserProvider({
      id: providerId, name: 'Fixture',
      runtimes: { codex: {
        baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
        wireProtocol: 'openai-responses', models: [{ id: model, name: 'Fixture' }],
      } },
    })]);
    routing.setCustomProviderKeyReader(() => 'fixture-key');
    proxy.setCodexProxyAuthInjection('env-key');
    await proxy.ensureCodexProxyReady();
    const spawnArgs = buildCodexProxySpawnArgs(proxy.getCodexProxyEndpoint(), 'env-key');
    await fs.writeFile(path.join(codexHome, 'models_cache.json'), JSON.stringify({ models: [nativeCodexFallbackModel(model)] }));
    await fs.writeFile(path.join(codexHome, 'config.toml'), [
      `model_provider="${CODEX_GATEWAY_PROVIDER_ID}"`, 'cli_auth_credentials_store="ephemeral"',
      'model_catalog_json="models_cache.json"', 'check_for_update_on_startup=false',
      '[analytics]', 'enabled=false',
    ].join('\n'));
    const plugin = {
      manifest: {
        schemaVersion: 3, id: pluginId, kind: 'chip', entry: 'index.html', name: 'Audio fixture', version: '1.3.7',
        description: 'An audio test plugin.', skill: { items: [{ dir: '.', name: pluginSkill, description: skillDescription }] },
        whenToUse: pluginRecall, tools: [{ name: 'compare', description: 'Compare results.' }],
      },
      dir: snapshot, namespace: 'local', namespaceState: 'confirmed', enabled: true, builtin: false,
      approval: { state: 'approved', revision: 'fixture' },
    } satisfies InstalledGhost;
    const gateway = createGhostGateway({
      getGhostManager: () => ({ list: () => [plugin], isInstallationScanComplete: () => true }),
      isGhostAvailableForActiveSession: () => true,
      t: (key: string) => key,
    } as unknown as PluginGatewayPorts);
    agent = new CodexAgent({
      binaryPath, logger, runtimeConfig: {},
      resolveCodexLocalAuthPolicy: routing.captureCodexLocalAuthPolicy,
      getGhostRosterPrompt: ctx => appendPluginMarketDiscoveryPolicy(gateway.getGhostRosterSnapshot(ctx).prompt),
      prepareCodexExtraSpawnConfig: async () => ({
        extraEnv: {}, codexProxyActive: true, codexDefaultModelProviderId: CODEX_GATEWAY_PROVIDER_ID,
        extraArgs: [...spawnArgs,
          '-c', `model_providers.${CODEX_GATEWAY_PROVIDER_ID}.request_max_retries=0`,
          '-c', `model_providers.${CODEX_GATEWAY_PROVIDER_ID}.stream_max_retries=0`],
      }),
      registerCodexSystemPromptForThread: ({ sessionId, threadId, text, ...options }) => {
        proxy.registerComposed(sessionId, threadId, text, options);
      },
      prepareCodexSkills: async home => {
        await prepareCodexGlobalSkillsLinks(home, {
          homeDir: root, managedRoots: [root],
          managedSkills: [{ path: skillPath, claudeCommandName: `cindy-plugin-_ns__local__${pluginId}:${pluginSkill}` }],
        });
      },
      auth: {
        getState: async () => ({ authenticated: true }), triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({
          HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, CODEX_HOME: codexHome, TMPDIR: root,
          OPENAI_API_KEY: '', CODEX_API_KEY: '', XDT_CODEX_API_KEY: 'fixture-key',
          HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1',
          ALL_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost',
        }),
      },
    });
    let handle: Awaited<ReturnType<CodexAgent['startSession']>> | undefined;
    let row: AgentSwitchSessionRow = {
      id: sessionId, agentKind: 'pi', model: 'pi-fixture', providerId: null, status: 'active', remoteHostId: null,
      orcaRole: null, sdkSessionId: null, workingDir: worktree,
    };
    const switched = await performSessionAgentSwitch({
      getSessionRow: async () => row,
      getLiveSession: () => ({ isTurnRunning: () => false }),
      closeSession: async () => {},
      listMessagesForHandoff: async () => [],
      applyAgentSwitchToDb: async (_id, patch) => {
        row = { ...row, ...patch, providerId: patch.providerId ?? null };
      },
      setSessionProvider: sessions.setSessionProvider,
      insertBoundaryMessage: async () => 'fixture-switch',
      applyResumeFallbackAtomically: async () => { throw new Error('Unexpected history resume'); },
      setPendingHandoff: () => {},
      bootstrapSwitchedSession: async id => {
        if (!row.model || !row.workingDir) throw new Error('Switched session has no model or working directory');
        handle = await agent!.startSession({
          sessionId: id, providerId: row.providerId, model: row.model, workingDir: row.workingDir,
          makerMemoryEnabled: false,
        });
      },
      withCloseSuppressed: (_id, run) => run(), log: logger,
    }, {
      sessionId, targetAgentKind: 'codex', providerId, model, applyNow: true,
    });
    expect(switched).toMatchObject({ switched: true, engineReady: true });
    if (!handle) throw new Error('Codex did not start after switching from Pi');
    const codex = handle;
    try {
      const finished = (async () => {
        for await (const event of codex.events()) {
          if (event.type === 'error') throw new Error(JSON.stringify(event));
          if (event.type === 'done') return;
        }
        throw new Error('Native turn ended without completion');
      })();
      await Promise.all([finished, codex.send({ type: 'user', content: firstMessage }, { throwOnStartFailure: true })]);
      expect(requests).toHaveLength(1);
      return requests[0]!;
    } finally {
      await codex.close();
    }
  } finally {
    await agent?.dispose();
    proxy.unregister(sessionId);
    sessions.clearSessionProvider(sessionId);
    await proxy.disposeCodexProxy();
    proxy.clearCodexProxyAuthInjection();
    routing.setCustomProviderKeyReader(() => null);
    catalog.setCustomProviders([]);
    await new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });
    await fs.rm(root, { recursive: true, force: true });
  }
}

describe.skipIf(!binary)('first Codex model request after switching from Pi in a worktree', () => {
  let request: ResponsesRequest;
  let instructions: string;

  beforeAll(async () => {
    request = await captureFirstRequest(binary!);
    instructions = [
      request.instructions,
      ...request.input.flatMap(item => item.role === 'developer' ? item.content?.map(part => part.text) ?? [] : []),
    ].join('\n');
  }, 90_000);

  it('lists the projected skill when the user has not named it', () => {
    expect(request.model).toBe(model);
    expect(request.input.flatMap(item => item.role === 'user' ? item.content ?? [] : []))
      .toContainEqual(expect.objectContaining({ text: firstMessage }));
    const skillList = instructions.match(/<skills_instructions>([\s\S]*?)<\/skills_instructions>/)?.[1];
    expect(skillList).toContain(pluginSkill);
    expect(skillList).toContain('SKILL.md');
  });

  it('includes the projected skill description in the model-visible context', () => {
    expect(instructions.includes(skillDescription), 'The model request is missing the SKILL.md description').toBe(true);
  });

  it('delivers the enabled local plugin’s whenToUse in the outbound roster', () => {
    const roster = instructions.match(/<ghost-roster>([\s\S]*?)<\/ghost-roster>/)?.[1];
    expect(roster).toContain(pluginId);
    expect(roster).toContain(pluginRecall);
  });
});
