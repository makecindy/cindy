import { parseRemoteAgentPollResult, parseRemoteAgentStreamItem, providerShareHostPeer, REMOTE_AGENT_GROUP_SWITCH_STATE_KEY, type DeviceLinkClient } from '@cindy/device-link';
import { AsyncResource } from 'node:async_hooks';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current';
import { commitSessionPermissionModeWith, createSetSessionPlanMode } from '../../maker-ipc/sessionPermissionSettings';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createAnthropicCompatProxy, type ProxyHandle } from '@cindy/anthropic-compat-proxy';
import {
  AgentStartupStoppedError,
  ClaudeCodeAgent, NATIVE_SUBSCRIPTION_ACCOUNT, TurnDispatchRejectedError, TurnDispatchUnconfirmedError, type AgentDeps, type AgentEvent,
  type BaseAgent, type AgentSessionHandle, Session, type StartSessionOptions,
  type InteractionDecision, type InteractionRequest, type Logger,
} from '@cindy/maker-core';
import { buildUserProvider } from '@cindy/model-providers';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const poolCli = vi.hoisted(() => ({
  active: false, reportWeeklyQuota: false, limited: new Set<string>(), weeklyLimited: new Set<string>(), signedOut: new Set<string>(),
}));
vi.mock('../../subscription-accounts/nativeCli.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../subscription-accounts/nativeCli.js')>();
  return { ...actual,
    readNativeAccount: async (...args: Parameters<typeof actual.readNativeAccount>) => poolCli.active
      ? { authenticated: !poolCli.signedOut.has(args[1]), authSource: 'oauth', identity: args[1] } : actual.readNativeAccount(...args),
    readNativeAccountUsage: async (...args: Parameters<typeof actual.readNativeAccountUsage>) => poolCli.active
      ? { claudeUsage: { updatedAt: Date.now(), fiveHour: { utilization: poolCli.limited.has(args[1]) ? 100 : 10,
        resetsAt: Date.now() / 1000 + 3600 }, sevenDay: (poolCli.reportWeeklyQuota || poolCli.weeklyLimited.has(args[1]))
        ? { utilization: poolCli.weeklyLimited.has(args[1]) ? 100 : 10, resetsAt: Date.now() / 1000 + 3 * 24 * 3600 }
        : null, scoped: [] } } : actual.readNativeAccountUsage(...args),
  };
});
import { withSubscriptionAccounts } from '../../subscription-accounts/agent';
import { canSwitchHostedSubscriptionAccount, refreshSubscriptionPool, runSubscriptionAccountCommand } from '../../subscription-accounts/runtime';
import { accountDirectory, accountOwnerPrefix, readAccountBinding, updatePool } from '../../subscription-accounts/store';
import { accountProviderId, createSubscriptionProvider } from '../../subscription-accounts/placement';
import { subscriptionRouteAllowsModel } from '../../subscription-accounts/legacyAccountAccess';
import { activeOwnerScopeKey, commitVolatileAppSession, getActiveAppSession } from '../../appSessionState';
import { configureUserDataDir, getUserDataDir } from '../../userDataPath';
import { setRemoteProviderInvocationEnabled } from '../../maker-host/remote-provider-access-store';
import { createProviderGroupGuestSwitch, PROVIDER_GROUP_SWITCH_OFFER_TTL_MS } from '../../provider-group/guestSwitch';
import { routeSessionPeers, type AgentNetSessionLinks } from '@cindy/agent-net';
import { createLinkedShareUpgradeController, LINKED_UPGRADE_STABILITY_LADDER_MS } from '../../device-link/linkedShareUpgrade';
import { RELAY_SWITCH_LOG_EVENT } from '../relaySwitchLogging';
import { createProviderGroupExternalLoad } from '../../provider-group/externalLoad';
import { createProviderGroupGuestRelay } from '../../provider-group/guestRelay';
import { createProviderGroupDirectory } from '../../provider-group/directory';
import { createProviderGroupRouter } from '../../provider-group/router';
import { createProviderGroupService } from '../../provider-group/service';
import { providerGroupSwitchCause } from '../../provider-group/failurePolicy';
import type { ProviderGroupBinding } from '../../provider-group/bindings';
import type { ProviderGroupConfig } from '../../../shared/providerGroup';
import { AgentInputCoordinator, type AgentInputCoordinatorDeps } from '../../maker-ipc/agent-input-coordinator';
import { InterruptedTurnAutoResumeGuard } from '../../maker-ipc/interruptedTurnAutoResume';
import { CONTINUE_AFTER_ERROR_PROMPT } from '../../../shared/interruptedTurn';
import { createOrcaInterAgentDispatcher } from '../../maker-ipc/orcaInterAgentDispatcher';
import { clearOrcaMcpHydrated, rememberOrcaSessionRole } from '../../maker-ipc/orcaMcpHydrationCache';
import { createOrcaTeamRosterNotes } from '../../maker-ipc/orcaTeamRosterNote';
import { createGhostAgentTurnRunner } from '../../maker-ipc/ghostAgentTurnRunner';
import { createUsageLimitedTurnErrorHarness } from '../../maker-ipc/__tests__/inputEnqueueHarness';
import { createMessagePersistence, type MessagePersistencePorts } from '../../messagePersistBroadcaster';
import { createUserMessageDurableWrite, type UserMessageDurableWritePorts } from '../../maker-ipc/userMessageDurableWrite';
import { persistSessionStreamEventCore } from '../../maker-ipc/sessionEventStreamCore';
import { assistantSamplingSettlements } from '../../assistantSamplingSettlement';
import {
  applyPendingAgentSwitchIfIdle, createPendingAgentSwitchRegistry, registerMakerSessionAgentSwitchHandler,
  relocateForFreshStart, type AgentSwitchSessionRow, type MakerSessionAgentSwitchHandlerDeps,
} from '../../maker-ipc/sessionAgentSwitchHandler';
import { registerSessionSetModelHandler } from '../../maker-ipc/sessionSetModelHandler';
import { clearSessionRuntimeControlState, getSessionRuntimeControlSnapshot, getSessionRuntimeStartOverride, recordUserSessionRuntimeMutation } from '../../maker-ipc/sessionRuntimeControl';
import { createSessionRuntimeCleanup } from '../../maker-ipc/sessionRuntimeProjection';
import { createAgentHandoffPendingRegistry, prependHandoffToUserMessage, type HandoffSourceMessage } from '../../maker-ipc/agentHandoff';
import { hostSessionIdFor } from '../host/sessionIdentity';
import { captureRelaySubscriptionIpc, createRelayColdHarness } from './relayColdHarness';

import { remoteAgentEventMapper } from '../controller/eventMap';
import { cancelPendingRemoteStart, startRemoteAgentSession } from '../controller/startRemote';
import { RemoteAgentPoller } from '../controller/runClient';
import { resolveExecutorShell } from '../executor/shell';
import { createRemoteAgentHost, GROUP_SWITCH_TOKEN_TTL_MS, type RemoteAgentGroupRelayDeps } from '../host/runHost';
import { hostedStartOptions } from '../host/service';
import { MakerScheduleRunner, type SchedulerRunnerRuntime } from '../../scheduler-host/runner';
import { terminalErrorText } from '../../im/shared/turnRetryNotice.js';
import { createSchedulerQueueBridge, type SchedulerQueueBridge } from '../../maker-ipc/schedulerQueueBridge';
import { createQueuedAcceptedCallbacks } from '../../maker-ipc/queuedAcceptedCallbacks';
import { MAKER_INVOKE } from '../../maker-ipc/channels';
import { IpcHarness } from '../../maker-ipc/__tests__/helpers/ipcHarness';
import { sendToSessionLocks, hasSendToSessionLock, isSendToSessionLockHeldByCurrentCall, withSendToSessionLock } from '../../maker-ipc/sendToSessionLock';
import { SnapshotOperationDeadlineError } from '../../utils/operationBudget';
import type { Maker } from '@cindy/maker-core';
import { exerciseConnectionPool, sharedAccountRegisterWiring, sharedAccountSendTransaction, sharedAccountSessionTool, writeSharedAccountBoundary } from './poolHarness';
import { isSessionRunningError } from '../../maker-ipc/sessionRequest';
import type { MessageWriteBody, MessageWriteOptions } from '../../localDb/messageWrite';
import { getActiveCatalog, setCustomProviders } from '../../maker-host/active-catalog';
import { createModelRoutingTransform, setClaudeProxyGatewayKeyReader, setClaudeProxySessionIdResolver } from '../../maker-host/anthropic-compat-proxy-host';
import { setCustomProviderKeyReader } from '../../maker-host/provider-route';
import { bindHostedSessionProvider, clearAllSessionProviders } from '../../maker-host/session-provider-store';
import { PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL } from '../../../shared/providerShareCredentialConsent';

const REPO = path.resolve(__dirname, '../../../../../..');
const ARCH = `${process.platform}-${process.arch}`;
const CLAUDE = path.join(REPO, 'apps', 'claude-code-bin', ARCH, process.platform === 'win32' ? 'claude.exe' : 'claude');
const RG = path.join(REPO, 'apps', 'ripgrep-bin', ARCH, process.platform === 'win32' ? 'rg.exe' : 'rg');
const available = fs.existsSync(CLAUDE) && fs.existsSync(RG);
const MODEL = 'claude-sonnet-4-5';

const noopLogger: Logger = {
  trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {},
  child: () => noopLogger,
};

function sse(events: unknown[]): string {
  return events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

function toolUse(step: number, name: string, input: unknown): string {
  return sse([
    { type: 'message_start', message: { id: `msg_${step}`, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `toolu_${step}_${randomUUID().slice(0, 6)}`, name, input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ]);
}

function text(value: string): string {
  return sse([
    { type: 'message_start', message: { id: 'msg_text', type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: value } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } },
    { type: 'message_stop' },
  ]);
}

interface MainRequest {
  sdkSessionId: string;
  apiKey: string;
  system: string;
  firstUser: string;
  toolNames: string[];
  results: Array<{ text: string; isError: boolean }>;
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part: { type?: string; text?: string }) => (part.type === 'text' ? part.text ?? '' : '')).join('');
}

describe.skipIf(!available)('remote agent with a real Claude Code', () => {
  let server: Server;
  let endpoint = '';
  let root = '';
  let steps: Array<{ name: string; input: unknown }> = [];
  const requests: MainRequest[] = [];
  const rawBodies: string[] = [];
  let script: ((ctx: { results: MainRequest['results']; lastUser: string }) => { name: string; input: unknown } | null) | null = null;

  beforeAll(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-cc-hosted-')));
    const isolatedHome = path.join(root, 'home');
    fs.mkdirSync(isolatedHome, { recursive: true });
    for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) vi.stubEnv(key, isolatedHome);
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        if (req.url?.includes('count_tokens')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ input_tokens: 100 }));
          return;
        }
        let parsed: { system?: unknown; tools?: Array<{ name: string }>; messages?: Array<{ role: string; content: unknown }> } = {};
        try {
          parsed = JSON.parse(body || '{}');
        } catch {
          parsed = {};
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const toolNames = (parsed.tools ?? []).map((tool) => tool.name);
        if (!toolNames.some((name) => name.startsWith('mcp__cindy_exec__'))) {
          res.end(text('ok'));
          return;
        }
        const system = typeof parsed.system === 'string'
          ? parsed.system
          : Array.isArray(parsed.system) ? parsed.system.map((part: { text?: string }) => part.text ?? '').join('\n') : '';
        const results: MainRequest['results'] = [];
        let firstUser = '';
        let lastUser = '';
        rawBodies.push(body);
        for (const message of parsed.messages ?? []) {
          if (!firstUser && message.role === 'user') firstUser = contentText(message.content);
          if (message.role === 'user' && contentText(message.content)) lastUser = contentText(message.content);
          if (!Array.isArray(message.content)) continue;
          for (const block of message.content as Array<Record<string, unknown>>) {
            if (block.type === 'tool_result') results.push({ text: contentText(block.content), isError: block.is_error === true });
          }
        }
        requests.push({
          system, firstUser, toolNames, results,
          sdkSessionId: String(req.headers['x-claude-code-session-id'] ?? ''),
          apiKey: String(req.headers['x-api-key'] ?? ''),
        });
        const step = script ? script({ results, lastUser }) : steps[results.length];
        res.end(step ? toolUse(results.length, step.name, step.input) : text('all done'));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  function claudeDeps(proxyEndpoint = endpoint): AgentDeps {
    return {
      auth: {
        getState: async () => ({ authenticated: true, identity: 'test', authSource: 'api-key' as const }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({ ANTHROPIC_API_KEY: 'fake-test-key' }),
      },
      runtimeConfig: { endpoint: proxyEndpoint, behaviorFlags: { ENABLE_TOOL_SEARCH: 'false' } },
      binaryPath: CLAUDE,
      logger: noopLogger,
    };
  }

  function prepareProject(mode: 'bypassPermissions' | 'default', ...outputs: string[]) {
    const project = path.join(root, `project-${mode}`);
    fs.mkdirSync(project, { recursive: true });
    expect(fs.realpathSync(project)).toBe(project);
    expect(path.dirname(project)).toBe(root);
    for (const name of outputs) {
      const file = path.join(project, name);
      expect(path.dirname(file)).toBe(project);
      expect(fs.lstatSync(file, { throwIfNoEntry: false })).toBeUndefined();
    }
    return project;
  }

  async function run(
    permissionMode: 'bypassPermissions' | 'default',
    resolve?: (request: InteractionRequest) => boolean,
    route?: { endpoint: string; model: string; providerId: string; resolveHostedId?: boolean },
    initialPermissionMode = permissionMode,
    credentialConsent?: (request: InteractionRequest) => Promise<InteractionDecision>,
  ) {
    const project = path.join(root, `project-${permissionMode}`);
    const hostRoot = path.join(root, `host-${permissionMode}`);
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, 'hello.txt'), 'hello from the controller\n');
    fs.writeFileSync(path.join(project, 'CLAUDE.md'), '# Project memory\nAlways answer briefly.\n');
    if (credentialConsent) {
      fs.writeFileSync(path.join(project, '.env'), 'INVALID_FIXTURE=first');
      fs.writeFileSync(path.join(project, '.env.production'), 'INVALID_FIXTURE=second');
    }
    const agent = new ClaudeCodeAgent(claudeDeps(route?.endpoint));
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: (kind) => kind === 'claude-code',
      startHosted: (input) => agent.startSession(hostedStartOptions(input)),
      isControllerAuthorized: () => true,
      ...(route ? {
        providerAccess: {
          resolve: async () => route.providerId,
          isAllowed: (providerId: string) => providerId === route.providerId,
        },
        bindOwnerProviderRoute: bindHostedSessionProvider,
      } : {}),
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: hostRoot,
    });
    if (route) setClaudeProxySessionIdResolver((sdkSessionId) => route.resolveHostedId === false ? null : host.resolveClaudeSessionId(sdkSessionId));
    const captured: string[] = [];
    const handle = await startRemoteAgentSession('claude-code', {
      sessionId: `cc-hosted-${permissionMode}`,
      workingDir: project,
      model: route?.model ?? MODEL,
      ...(route ? { providerId: route.providerId } : {}),
      permissionMode: initialPermissionMode,
    }, {
      invoke: async (args) => JSON.parse(JSON.stringify(await host.handle('controller-1', JSON.parse(JSON.stringify(args[0]))) ?? null)),
      rgPath: RG,
      prepareMcp: async () => ({ servers: new Map(), dispose() {} }),
      ...(credentialConsent ? { credentialConsent: { description: 'Fixture credential confirmation' } } : {}),
      capture: () => ({
        beforeWrite: async (file) => {
          captured.push(file);
        },
        noteOpaqueWrite: () => {},
      }),
      collectProjectFiles: async () => [{ path: 'CLAUDE.md', data: fs.readFileSync(path.join(project, 'CLAUDE.md')).toString('base64') }],
      isGitRepo: async () => false,
      mapEvent: remoteAgentEventMapper,
      newId: randomUUID,
    });
    const asked: InteractionRequest[] = [];
    handle.setInteractionResolver(async (request) => {
      asked.push(request);
      if (credentialConsent) return credentialConsent(request);
      const allow = resolve ? resolve(request) : true;
      return request.kind === 'permission'
        ? { kind: 'permission', behavior: allow ? 'allow' : 'deny', ...(allow ? {} : { reason: 'denied by test' }) }
        : { kind: 'permission', behavior: 'deny' };
    });
    const events: AgentEvent[] = [];
    const done = (async () => {
      for await (const event of handle.events()) {
        events.push(event);
        if (event.type === 'error' && (event.data as { isTerminal?: boolean }).isTerminal !== false) {
          throw new Error(JSON.stringify(event.data));
        }
        if (event.type === 'done') return;
      }
    })();
    try {
      if (initialPermissionMode !== permissionMode) await handle.setPermissionMode!(permissionMode);
      await handle.send({ type: 'user', content: 'Do the scripted work.' });
      await done;
    } finally {
      await handle.close({ reason: 'navigation' });
      host.dispose();
    }
    return { project, hostRoot, events, asked, captured };
  }

  it('replaces the built-in file and shell tools and runs every step on the controller', { timeout: 120_000 }, async () => {
    const projectPath = prepareProject('bypassPermissions', 'made.txt');
    const list = resolveExecutorShell().dialect === 'cmd' ? 'cd & dir /b' : 'pwd; ls';
    steps = [
      { name: 'mcp__cindy_exec__Bash', input: { command: list, description: 'Show location' } },
      { name: 'mcp__cindy_exec__Write', input: { file_path: path.join(projectPath, 'made.txt'), content: 'one\n' } },
      { name: 'mcp__cindy_exec__Read', input: { file_path: 'hello.txt' } },
      { name: 'mcp__cindy_exec__Edit', input: { file_path: path.join(projectPath, 'made.txt'), old_string: 'one', new_string: 'two' } },
    ];
    requests.length = 0;
    const { project, hostRoot, events, captured, asked } = await run('bypassPermissions', () => false);
    expect(requests.length, 'Claude did not send a request with the controller tools').toBeGreaterThan(0);
    expect(asked).toEqual([]);
    const first = requests[0];
    for (const builtin of ['Bash', 'Read', 'Write', 'Edit', 'NotebookEdit', 'Glob', 'Grep']) {
      expect(first.toolNames).not.toContain(builtin);
    }
    expect(first.toolNames).toEqual(expect.arrayContaining([
      'mcp__cindy_exec__Bash', 'mcp__cindy_exec__Read', 'mcp__cindy_exec__Write', 'mcp__cindy_exec__Edit',
      'mcp__cindy_exec__NotebookEdit', 'mcp__cindy_exec__BashOutput', 'mcp__cindy_exec__KillShell',
    ]));
    expect(first.system).not.toContain(project);
    expect(first.system).toContain('# Workspace');
    expect(`${first.system}\n${first.firstUser}`).toContain('Always answer briefly.');
    const last = requests.at(-1)!;
    expect(last.results.map((result) => result.isError)).toEqual([false, false, false, false]);
    expect(last.results[0].text).not.toContain(project);
    expect(last.results[0].text).toContain(hostRoot);
    expect(last.results[0].text).toContain('hello.txt');
    expect(last.results[2].text).toContain('hello from the controller');
    expect(fs.readFileSync(path.join(project, 'made.txt'), 'utf8')).toBe('two\n');
    expect(captured).toContain(path.join(project, 'made.txt'));
    const hostFiles = fs.readdirSync(hostRoot, { recursive: true }).map(String);
    expect(hostFiles.some((file) => file.endsWith('made.txt'))).toBe(false);
    const toolNames = events.filter((event) => event.type === 'tool_use').map((event) => (event.data as { toolName: string }).toolName);
    expect(toolNames).toEqual(['Bash', 'Write', 'Read', 'Edit']);
  });

  it.skipIf(process.platform === 'win32').each([true, false])(
    'searches the controller project with forwarded Bash (rg on PATH: %s)', { timeout: 120_000 }, async (installed) => {
      const project = path.join(root, 'project-bypassPermissions');
      const marker = 'CINDY_RG_PROBE';
      const src = path.join(project, 'search-fixture');
      fs.mkdirSync(src, { recursive: true });
      fs.writeFileSync(path.join(src, 'hit.txt'), marker);
      const bin = fs.mkdtempSync(path.join(root, 'user-bin-'));
      if (installed) fs.copyFileSync(RG, path.join(bin, 'rg'));
      const expected = installed ? 'user-rg' : 'bundled-rg';
      fs.symlinkSync(installed ? path.join(bin, 'rg') : RG, path.join(project, expected));

      const previousPath = process.env.PATH!;
      const withoutRg = previousPath.split(path.delimiter).filter(dir => dir && !fs.existsSync(path.join(dir, 'rg')));
      const testPath = [bin, ...withoutRg].join(path.delimiter);
      process.env.PATH = testPath;
      const search = `command -v rg; rg -l -F ${marker} search-fixture && test "$(command -v rg)" -ef ${expected}`;
      requests.length = 0;
      steps = [
        { name: 'mcp__cindy_exec__Bash', input: { command: search, run_in_background: true } },
        { name: 'mcp__cindy_exec__Bash', input: { command: search } },
        { name: 'mcp__cindy_exec__Bash', input: { command: 'rg -l -F ABSENT_MARKER search-fixture' } },
        { name: 'mcp__cindy_exec__Bash', input: { command: 'cindy_absent_search_tool search-fixture' } },
      ];
      script = ({ results }) => {
        if (results.length < steps.length) return steps[results.length]!;
        if (results.length >= 12 || results.slice(steps.length).some(result => result.text.includes('<exit_code>'))) return null;
        const id = /with ID: (bash_\w+)/.exec(results[0].text)?.[1];
        return { name: 'mcp__cindy_exec__BashOutput', input: { bash_id: id } };
      };
      try {
        await run('bypassPermissions');
        const [job, foreground, noMatch, missing, ...background] = requests.at(-1)!.results;
        expect(process.env.PATH).toBe(testPath);
        expect(requests[0].system).toContain('grep -r');
        expect(job.isError).toBe(false);
        expect(foreground).toEqual({ isError: false, text: expect.stringMatching(/\/rg\nsearch-fixture\/hit\.txt(?:\n|$)/) });
        expect(noMatch).toEqual({ isError: true, text: expect.stringMatching(/^Exit code 1(?:\n|$)/) });
        expect(missing.isError).toBe(true);
        expect(missing.text).toMatch(/cindy_absent_search_tool/);
        expect(missing.text).toContain('Exit code 127');
        const output = background.map(result => result.text).join('\n');
        expect(output).toContain('<exit_code>0</exit_code>');
        expect(output).toContain('search-fixture/hit.txt');
      } finally {
        script = null;
        process.env.PATH = previousPath;
      }
    },
  );

  it('honors switching an existing hosted session to Full access without a confirmation', { timeout: 120_000 }, async () => {
    const dir = prepareProject('bypassPermissions', 'switched.txt');
    const cmd = resolveExecutorShell().dialect === 'cmd';
    if (cmd) fs.writeFileSync(path.join(dir, 'switch-input.txt'), 'switched', { flag: 'wx' });
    const command = cmd ? 'type switch-input.txt > switched.txt' : 'printf switched > switched.txt';
    steps = [{ name: 'mcp__cindy_exec__Bash', input: { command } }];
    requests.length = 0;
    const { project, asked } = await run('bypassPermissions', () => false, undefined, 'default');
    expect(asked).toEqual([]);
    expect(fs.readFileSync(path.join(project, 'switched.txt'), 'utf8')).toBe('switched');
  });

  it('asks on this computer for commands that change things, but not for reads and read-only commands', { timeout: 120_000 }, async () => {
    prepareProject('default', 'approved.txt', 'denied.txt');
    const cmd = resolveExecutorShell().dialect === 'cmd';
    const readOnly = cmd ? 'type hello.txt' : 'ls';
    const approve = cmd ? 'type nul > approved.txt' : 'touch approved.txt';
    const deny = cmd ? 'type nul > denied.txt' : 'touch denied.txt';
    steps = [
      { name: 'mcp__cindy_exec__Read', input: { file_path: 'hello.txt' } },
      { name: 'mcp__cindy_exec__Bash', input: { command: readOnly, description: 'Check project files' } },
      { name: 'mcp__cindy_exec__Bash', input: { command: approve, description: 'Create file' } },
      { name: 'mcp__cindy_exec__Bash', input: { command: deny, description: 'Create file' } },
    ];
    requests.length = 0;
    const { project, asked } = await run('default', (request) =>
      request.kind === 'permission' && request.toolName === 'Bash' && request.input.command === approve);
    const permissionAsks = asked.filter((request): request is Extract<InteractionRequest, { kind: 'permission' }> => request.kind === 'permission');
    expect(permissionAsks.map((request) => [request.toolName, request.input.command])).toEqual([
      ['Bash', approve],
      ['Bash', deny],
    ]);
    expect(fs.existsSync(path.join(project, 'approved.txt'))).toBe(true);
    expect(fs.existsSync(path.join(project, 'denied.txt'))).toBe(false);
    const last = requests.at(-1)!;
    expect(last.results[0].isError).toBe(false);
    expect(last.results[1].isError).toBe(false);
    expect(last.results[1].text).toContain(cmd ? 'hello from the controller' : 'hello.txt');
    expect(last.results[2].isError).toBe(false);
    expect(last.results[3].isError).toBe(true);
  });

  it('keeps a credential confirmation alive past the MCP first-response timeout', { timeout: 120_000 }, async () => {
    const projectPath = path.join(root, 'project-bypassPermissions');
    steps = [
      { name: 'mcp__cindy_exec__Read', input: { file_path: path.join(projectPath, '.env') } },
      { name: 'mcp__cindy_exec__Read', input: { file_path: path.join(projectPath, '.env.production') } },
    ];
    requests.length = 0;
    let waited = false;
    const { asked } = await run('bypassPermissions', undefined, undefined, 'bypassPermissions', async () => {
      if (!waited) {
        waited = true;
        // real-wait: CLI 子进程的 60s HTTP 定时器不能由 Vitest fake timers 推进。
        await new Promise((resolve) => setTimeout(resolve, 70_000));
      }
      return { kind: 'permission', behavior: 'allow', permissionUpdates: [PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL] };
    });
    expect(asked).toHaveLength(1);
    const results = requests.at(-1)!.results;
    expect(results.map((result) => result.isError)).toEqual([false, false]);
    expect(results[0].text).toContain('INVALID_FIXTURE=first');
    expect(results[1].text).toContain('INVALID_FIXTURE=second');
    expect(requests.every((request) => request.system === requests[0].system)).toBe(true);
    expect(requests.every((request) => JSON.stringify(request.toolNames) === JSON.stringify(requests[0].toolNames))).toBe(true);
  });

  it('releases an idle task under slot pressure and resumes the same conversation, keeping background commands here', { timeout: 300_000 }, async () => {
    const agent = new ClaudeCodeAgent(claudeDeps());
    const command = resolveExecutorShell().dialect === 'cmd'
      ? 'echo bg-started & echo bg-done'
      : 'echo bg-started; sleep 0.3; echo bg-done';
    let backgroundId = '';
    let afterStart = 0;
    script = ({ results, lastUser }) => {
      if (lastUser.includes('codeword PINEAPPLE') && results.length === afterStart) {
        return { name: 'mcp__cindy_exec__Bash', input: { command, run_in_background: true } };
      }
      if (lastUser.includes('What was the codeword') && results.length === afterStart + 1) {
        return { name: 'mcp__cindy_exec__BashOutput', input: { bash_id: backgroundId } };
      }
      return null;
    };
    try {
      await exerciseConnectionPool({
        kind: 'claude-code',
        root,
        model: MODEL,
        rgPath: RG,
        startHosted: (input) => agent.startSession(hostedStartOptions(input)),
        deps: { mapEvent: remoteAgentEventMapper },
        modelRequests: () => rawBodies,
        afterFirstTurn: () => {
          const started = requests.at(-1)!.results.at(-1)!.text;
          backgroundId = /with ID: (\S+?)\./.exec(started)?.[1] ?? '';
          expect(backgroundId).not.toBe('');
        },
        afterResumedTurn: () => {
          const output = requests.at(-1)!.results.at(-1)!;
          expect(output.isError).toBe(false);
          expect(output.text).toContain('<exit_code>0</exit_code>');
          expect(output.text.split(/\r?\n/)).toContain('bg-done');
        },
      });
    } finally {
      script = null;
    }
  });

  async function withProviderProxy(
    model: string,
    use: (proxyEndpoint: string, fallbackRequests: string[]) => Promise<void>,
    createProxy = createAnthropicCompatProxy,
  ): Promise<void> {
    const fallbackRequests: string[] = [];
    const fallback = createServer((req, res) => {
      if (req.method === 'POST' && req.url?.startsWith('/v1/messages')) fallbackRequests.push(req.url);
      req.resume();
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(text('FALLBACK'));
    });
    let proxy: ProxyHandle | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        fallback.once('error', reject);
        fallback.listen(0, '127.0.0.1', () => {
          fallback.removeListener('error', reject);
          resolve();
        });
      });
      const address = fallback.address();
      if (!address || typeof address === 'string') throw new Error('fallback server has no port');
      const fallbackEndpoint = `http://127.0.0.1:${address.port}`;
      setCustomProviders(['selected', 'other'].map((id) => buildUserProvider({
        id, name: id,
        runtimes: { 'claude-code': {
          baseUrl: id === 'selected' ? endpoint : fallbackEndpoint,
          wireProtocol: 'anthropic-messages', models: [{ id: model, name: model }],
        } },
      })));
      setCustomProviderKeyReader((id) => `${id}-native-test-key`);
      setClaudeProxyGatewayKeyReader(() => 'fake-test-key');
      proxy = await createProxy({ upstream: fallbackEndpoint, routingTransform: createModelRoutingTransform() });
      await use(proxy.url, fallbackRequests);
    } finally {
      try {
        await proxy?.dispose();
      } finally {
        try {
          if (fallback.listening) await new Promise<void>((resolve) => fallback.close(() => resolve()));
        } finally {
          setClaudeProxySessionIdResolver(() => null);
          setClaudeProxyGatewayKeyReader(() => null);
          setCustomProviderKeyReader(() => null);
          setCustomProviders([]);
          clearAllSessionProviders();
        }
      }
    }
  }

  it.skipIf(process.platform === 'win32')('cleans up the fallback server and provider settings when proxy startup fails', async () => {
    let fallbackEndpoint = '';
    const use = vi.fn(async () => {});
    const createProxy = vi.fn<typeof createAnthropicCompatProxy>(async (options) => {
      if (typeof options.upstream !== 'string') throw new Error('expected a literal test upstream');
      fallbackEndpoint = options.upstream;
      throw new Error('proxy startup failed');
    });
    await expect(withProviderProxy('hosted-shared-model', use, createProxy)).rejects.toThrow('proxy startup failed');
    expect(createProxy).toHaveBeenCalledOnce();
    expect(use).not.toHaveBeenCalled();
    expect(getActiveCatalog().providers.some((provider) => provider.id === 'selected' || provider.id === 'other')).toBe(false);
    await expect(fetch(fallbackEndpoint)).rejects.toThrow();
  });

  it.skipIf(process.platform === 'win32').each(['claude-sonnet-4-5-20250929', 'hosted-shared-model'])('routes the first real Claude SDK model request for %s to its selected provider', { timeout: 120_000 }, async (model) => {
    await withProviderProxy(model, async (proxyEndpoint, fallbackRequests) => {
      requests.length = 0;
      steps = [];
      if (model.startsWith('claude-')) {
        await run('bypassPermissions', undefined, { endpoint: proxyEndpoint, model, providerId: 'selected', resolveHostedId: false });
        expect(fallbackRequests.length).toBeGreaterThan(0);
        expect(requests).toEqual([]);
        fallbackRequests.length = 0;
      }
      await run('bypassPermissions', undefined, { endpoint: proxyEndpoint, model, providerId: 'selected' });
      expect(requests.length).toBeGreaterThan(0);
      expect(requests[0].sdkSessionId).toMatch(/^[0-9a-f-]{36}$/);
      expect(requests[0].sdkSessionId).not.toBe('cc-hosted-bypassPermissions');
      expect(requests.every((request) => request.apiKey === 'selected-native-test-key')).toBe(true);
      expect(fallbackRequests).toEqual([]);
    });
  });
});

function queuedShareUpgrade(peer: string) {
  let switching = false;
  let time = 0;
  let onSession = false;
  const openLink = vi.fn(async () => { onSession = true; });
  const isDrained = vi.fn(() => !switching);
  const upgrade = createLinkedShareUpgradeController({
    isEligiblePeer: () => true, isOnSession: () => onSession, isSessionAvailable: () => true,
    hasOldDeviceLink: () => true, isOldDeviceLinkDrained: isDrained, getCloseEpoch: () => 0,
    prepareSession: async () => {}, openLink, now: () => time,
  });
  return {
    retain() {
      switching = true;
      return () => {
        switching = false;
        upgrade.notePeerDrained(peer);
      };
    },
    isSwitching: () => switching,
    async runTimerDuringRecovery() {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        upgrade.noteSocketReady(peer);
        time += LINKED_UPGRADE_STABILITY_LADDER_MS[0];
        await vi.advanceTimersByTimeAsync(LINKED_UPGRADE_STABILITY_LADDER_MS[0]);
        expect(isDrained).toHaveLastReturnedWith(false);
        expect(openLink).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
    async expectUpgrade() {
      expect(switching).toBe(false);
      await vi.waitFor(() => expect(openLink).toHaveBeenCalledExactlyOnceWith(peer));
    },
    dispose() {
      upgrade.dispose();
    },
  };
}

describe.skipIf(!available || process.platform === 'win32')('shared account handoff with a real Claude CLI', () => {
  let root = '';
  let priorData = '';
  let priorSession: ReturnType<typeof getActiveAppSession>;
  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-cc-pool-handoff-')));
    const isolatedHome = path.join(root, 'home');
    fs.mkdirSync(isolatedHome, { recursive: true });
    for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) vi.stubEnv(key, isolatedHome);
    priorData = getUserDataDir();
    priorSession = getActiveAppSession();
    configureUserDataDir(path.join(root, 'profile'));
    commitVolatileAppSession('local', undefined, true);
    poolCli.active = true;
  });
  afterAll(async () => {
    poolCli.active = false;
    poolCli.reportWeeklyQuota = false;
    poolCli.limited.clear();
    poolCli.weeklyLimited.clear();
    poolCli.signedOut.clear();
    commitVolatileAppSession(priorSession.mode, priorSession.dataOwnerId, true);
    configureUserDataDir(priorData);
    vi.unstubAllEnvs();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  let relayAccountIpc: ReturnType<typeof captureRelaySubscriptionIpc> | undefined;
  const quotaInvalidations = ['manual-input', 'takeover', 'model', 'provider-group', 'credential', 'archive', 'delete', 'runtime-generation'] as const;

  async function exercise(original: 'a' | 'b', failure: 'cold' | 'run' | 'cold-auth' | 'send-auth' | 'idle-send' | 'reconnect' | 'scheduled-reconnect' | 'session-reconnect' | 'live-quota-reconnect' | 'relay-cold',
    { disconnectHandoff = false, replayAttachments = false, orcaInput,
      stopRecoveryAt, automaticOrigin, liveQuotaInput, liveQuotaBoundary, inputBeforeQuotaReply, quotaInputStage = 'call', assignedWeekly,
      quotaInvalidation, relayQuota = false, relayCold, relayAccountFailure = 'quota', namedPoolAccount, fallbackComputer = false, rejectIpcSelection = false, reviewEdge, reviewSetting, ordinarySend = false, reviewNew, moveDuringQuotaRecovery = false, publicationRace, pausedOriginal = false, relayLiveFailure, relayLiveCancel, reopenQuotaInput }: {
        reopenQuotaInput?: 'ui' | 'report' | 'report-race' | 'no-replacement' | 'paused' | 'revoked' | 'unknown-send' | 'ordinary'
          | 'daemon' | 'agent-net' | 'report-race-agent-net' | 'daemon-before-write' | 'stop-before-write' | 'replacement-unknown'
          | 'input-during-replacement-open' | 'inputs-before-replacement-write' | 'input-with-lost-replacement-receipt'
          | 'orca-during-replacement-open' | 'ui-during-orca-replacement-open'
          | 'input-after-credential-capture' | 'orca-after-credential-capture' | 'input-before-credential-reply'
          | 'stop-during-replacement-open' | 'input-without-replacement-done'
          | 'offer-near-expiry' | 'offer-expires-after-write' | 'expired-in-flight' | 'expired-in-flight-no-account'
          | 'upgrade-send' | 'upgrade-stop' | 'upgrade-error' | 'upgrade-without-result';
        relayLiveFailure?: 'paused' | 'removed' | 'login' | 'member';
        relayLiveCancel?: 'stop' | 'new-input';
        pausedOriginal?: boolean;
        assignedWeekly?: boolean;
        reviewNew?: 'direct-fifo' | 'mcp-unconfirmed' | 'mcp-transport-error' | 'direct-no-offer' | 'initial-transport-error' | 'clear-inflight' | 'admission-pause' | 'prepare-failed';
        reviewSetting?: 'permission' | 'plan';
        ordinarySend?: boolean;
        moveDuringQuotaRecovery?: boolean;
        publicationRace?: 'deleted-before' | 'archived-after' | 'native-after' | 'clear-after';
        reviewEdge?: "commit-cancel" | "upload-cancel" | "direct-permit" | "boundary-published";
        disconnectHandoff?: boolean;
        replayAttachments?: boolean;
        orcaInput?: 'report' | 'assignment' | 'session-lead' | 'session-worker' | 'plugin-lead' | 'plugin-worker';
        automaticOrigin?: 'session' | 'orca';
        inputBeforeQuotaReply?: 'report' | 'session' | 'scheduler' | 'plugin' | 'stop';
        quotaInputStage?: 'prepare' | 'upload' | 'call';
        quotaInvalidation?: typeof quotaInvalidations[number];
        liveQuotaInput?: 'session' | 'scheduler' | 'plugin' | 'report';
        liveQuotaBoundary?: 'single' | 'replacement-start' | 'stop' | 'stop-after-offer' | 'quota-reset' | 'runtime-quota' | 'login-no-replacement';
        relayQuota?: boolean;
        relayAccountFailure?: 'quota' | 'paused' | 'removed' | 'auth';
        namedPoolAccount?: 'owner' | 'member';
        fallbackComputer?: boolean;
        relayCold?: 'same-device' | 'other-device' | 'no-replacement' | 'revoked' | 'removed' | 'round-expiry' | 'replacement-limited' | 'original-member-removed';
        rejectIpcSelection?: boolean;
        stopRecoveryAt?: 'close-busy' | 'close-stopped' | 'close-throws' | 'startup' | 'send-throws' | 'send-rejected'
          | 'replacement-closed' | 'replacement-runtime-closed' | 'replacement-accepted-then-closed'
          | 'unconfirmed' | 'send-stopped' | 'stopped-before-open' | 'mode-changed'
          | 'mode-changed-with-stop' | 'snapshot-deadline' | 'cancelled' | 'stale' | 'schedule-aborted' | 'new-input' | 'model-changed' | 'route-changed' | 'engine-changed'
          | 'replacement-send-rejected';
      } = {}) {
    const reconnect = failure.endsWith('reconnect');
    const liveQuota = failure === 'live-quota-reconnect';
    const blocksGuardedWrite = reopenQuotaInput === 'agent-net' || reopenQuotaInput === 'report-race-agent-net';
    const reclaimAfterCapture = reopenQuotaInput === 'report-race' || reopenQuotaInput === 'report-race-agent-net';
    const orcaRole = orcaInput ? (orcaInput === 'report' || orcaInput.endsWith('-lead') ? 'lead' : 'worker')
      : liveQuotaInput === 'report' || inputBeforeQuotaReply ? 'lead' : null;
    const switchViaIpc = stopRecoveryAt === 'route-changed' || stopRecoveryAt === 'engine-changed';
    const continuation = 'Continue the remaining work.';
    const followUp = 'Check that I can send a new message.';
    const followUpReply = 'New message received.';
    const oldRequestsWithContinuation = () => observations.filter(request =>
      request.nativeId === oldNative && request.body.includes(continuation)).length;
    commitVolatileAppSession('local', undefined, true);
    poolCli.reportWeeklyQuota = relayCold !== undefined || reopenQuotaInput !== undefined;
    poolCli.limited.clear();
    poolCli.weeklyLimited.clear();
    poolCli.signedOut.clear();
    const caseRoot = path.join(root, randomUUID());
    const project = path.join(caseRoot, 'project');
    fs.mkdirSync(project, { recursive: true });
    const marker = `CONTEXT_${randomUUID()}`;
    const image = { originalName: 'handoff-screenshot.png', url: `cindy-media://blobs/${'a'.repeat(64)}.png`, mimeType: 'image/png' };
    const file = { name: 'handoff-notes.pdf', path: path.join(caseRoot, 'guest-private-files', 'handoff-notes.pdf') };
    const completed = path.join(project, 'completed-step.txt');
    const remaining = path.join(project, 'remaining-step.txt');
    const task = randomUUID();
    const shareRoute = `share:${randomUUID()}`;
    const sharePeer = providerShareHostPeer(shareRoute.slice('share:'.length), 'fixture-host');
    const guest = `share-guest-${randomUUID()}`;
    const accounts = Object.fromEntries((relayCold ? ['a', 'b', 'c'] : ['a', 'b']).map(id => [id, `cindy-${accountOwnerPrefix()}-${randomUUID()}`]));
    const replacement = relayCold === 'other-device' ? 'c' : original === 'a' ? 'b' : 'a';
    await updatePool('anthropic', () => ({ strategy: 'order', accounts: Object.values(accounts).map(id => ({ id, paused: false, limit: 4, weight: 1 })) }));
    const providerId = () => randomUUID().replaceAll('-', '').slice(0, 8);
    const published = await createSubscriptionProvider('anthropic', accounts[relayCold ? 'c' : original], 'Fixture host', providerId);
    const namedPoolOwner = namedPoolAccount === 'member' ? replacement : original;
    const removedNamedPoolOwner = namedPoolAccount === 'owner' && relayAccountFailure === 'removed';
    const donor = relayCold && relayAccountFailure === 'removed' && relayCold !== 'other-device' && !namedPoolAccount
      ? 'anthropic'
      : await createSubscriptionProvider('anthropic', accounts[relayCold ? namedPoolOwner : replacement], 'Fixture executor', providerId);
    await setRemoteProviderInvocationEnabled(published, true);
    if (orcaInput || relayQuota || relayCold) await setRemoteProviderInvocationEnabled(donor, true);
    if (relayCold && donor !== 'anthropic') {
      const member = namedPoolOwner === 'a' ? 'b' : 'a';
      const spare = await createSubscriptionProvider('anthropic', accounts[member], 'Fixture executor member', providerId);
      await runSubscriptionAccountCommand({ action: 'merge', providerId: spare, target: donor });
      if (namedPoolAccount === 'member') poolCli.weeklyLimited.add(accountDirectory('anthropic', accounts[namedPoolOwner]));
    }
    const row: AgentSwitchSessionRow & { clearedAt: number | null } = { id: task, status: 'active', agentKind: 'cc', model: MODEL,
      providerId: published, agentDeviceId: shareRoute, remoteHostId: null, orcaRole, sdkSessionId: null, clearedAt: null, workingDir: project };
    const history: Array<HandoffSourceMessage & { clientId: string; sessionId: string }> = [];
    const pending = createAgentHandoffPendingRegistry(async () => null);
    const writeHistoryRow: UserMessageDurableWritePorts['createDbMessage'] = async (sessionId, body) => {
      const { agentKind, ...fields } = body;
      const stored = { ...fields, id: randomUUID(), sessionId, createdAt: body.createdAt ?? Date.now() };
      history.push(stored);
      return {
        ...stored, createdAt: new Date(stored.createdAt).toISOString(),
        agentKind: agentKind === 'acp' ? null : agentKind,
        toolUseId: body.toolUseId ?? null, agentMeta: body.agentMeta ?? null,
      };
    };
    const persistence = createMessagePersistence({
      assistantSamplingSettlements, broadcastTap: { captureDataOwnerBroadcastScope: () => null },
      createDbMessage: writeHistoryRow,
      updateDbMessageContent: async (_id: string, clientId: string, content: unknown) => {
        const stored = history.find(item => item.clientId === clientId); if (stored) stored.content = content; return stored;
      },
      broadcastMessageRow: async () => {}, broadcastMessageAgentMetaUpdate: async () => {},
      commitMessageMediaRefs: async () => {}, findVisibleToolUseMessageByAliases: async () => null,
      onPersistenceError: (error: unknown) => { throw error; },
    } as unknown as MessagePersistencePorts);
    persistence.noteSessionAgentKind(task, 'cc');
    const observations: Array<{ nativeId: string; body: string }> = [];
    const lastUserContent = ({ body }: (typeof observations)[number]) => {
      const request = JSON.parse(body) as { messages?: Array<{ role: string; content: unknown }> };
      const tail = request.messages?.at(-1);
      return tail?.role === 'user' ? tail.content : '';
    };
    const continuationInputRequests = () => observations.filter(request => JSON.stringify(lastUserContent(request))?.includes(continuation));
    let oldNative = '';
    let failOriginal = false;
    const reportText = 'Review the completed implementation and continue the handoff.';
    const assignmentReceipt = 'WORKER_ACCEPTED_FOLLOW_UP';
    const sendToWorker = vi.fn(async () => ({ content: [{ type: 'text' as const, text: assignmentReceipt }] }));
    let orcaCoordinator: AgentInputCoordinator | undefined;
    let groupHandling: Promise<void> | undefined;
    let relocationError: unknown;
    let beforeQuotaReply: (() => void | Promise<void>) | undefined;
    let quotaUploadChunks = 0;
    const deliverBeforeQuotaReply = () => {
      const deliver = beforeQuotaReply;
      beforeQuotaReply = undefined;
      return deliver?.();
    };
    const checkQueuedTails = Boolean(relayCold) || liveQuotaInput === 'report' || (!!inputBeforeQuotaReply && inputBeforeQuotaReply !== 'stop');
    const inputDuringOpen = reopenQuotaInput === 'input-during-replacement-open'
      || reopenQuotaInput === 'orca-during-replacement-open' || reopenQuotaInput === 'ui-during-orca-replacement-open';
    const orcaInputAfterOffer = reopenQuotaInput === 'orca-after-credential-capture';
    const inputAfterOffer = reopenQuotaInput === 'input-after-credential-capture' || orcaInputAfterOffer;
    const inputBeforeOffer = reopenQuotaInput === 'input-before-credential-reply';
    const stopDuringOpen = reopenQuotaInput === 'stop-during-replacement-open';
    const hideReplacementDone = reopenQuotaInput === 'input-without-replacement-done';
    const losesReplacementReceipt = reopenQuotaInput === 'input-with-lost-replacement-receipt' || hideReplacementDone;
    const queuesDuringReopen = inputDuringOpen || inputAfterOffer || inputBeforeOffer || stopDuringOpen
      || reopenQuotaInput === 'inputs-before-replacement-write' || losesReplacementReceipt;
    const rosterWorkerId = 'worker-added-during-quota-recovery';
    let rosterWorkerLabel = 'Worker before probe';
    const roster = moveDuringQuotaRecovery ? createOrcaTeamRosterNotes({
      getOwner: activeOwnerScopeKey,
      readTeamId: async () => 'quota-recovery-team',
      readRoster: async () => ({ teamId: 'quota-recovery-team', members: [
        { workerId: rosterWorkerId, label: rosterWorkerLabel, role: 'tester' },
      ] }),
    }) : undefined;
    let releaseQuotaResponse!: () => void;
    let sawRunningRequest!: () => void;
    const quotaResponse = new Promise<void>(resolve => { releaseQuotaResponse = resolve; });
    const runningRequest = new Promise<void>(resolve => { sawRunningRequest = resolve; });
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', async () => {
        if (orcaInput && req.url === '/orca-mcp') {
          const mcp = new McpServer({ name: 'orca-fixture', version: '1' });
          mcp.registerTool('send_to_worker', { description: 'Send the fixture follow-up assignment' }, sendToWorker);
          const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
          res.on('close', () => { void mcp.close(); });
          await mcp.connect(transport);
          await transport.handleRequest(req, res, body ? JSON.parse(body) : undefined);
          return;
        }
        if (req.url?.includes('count_tokens')) { res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":100}'); return; }
        const parsed = JSON.parse(body || '{}') as { tools?: Array<{ name: string }>; messages?: Array<{ role: string; content: unknown }> };
        if (!parsed.tools?.some(tool => tool.name.startsWith('mcp__cindy_exec__'))) {
          res.writeHead(200, { 'content-type': 'text/event-stream' }).end(text('ok')); return;
        }
        const nativeId = String(req.headers['x-claude-code-session-id'] ?? '');
        observations.push({ nativeId, body });
        if (orcaInput && failOriginal && nativeId === oldNative && !body.includes(assignmentReceipt)) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
            .end(toolUse(1, 'mcp__cindy_orca__send_to_worker', {}));
          return;
        }
        if ((rejectIpcSelection || stopRecoveryAt === 'replacement-send-rejected' || checkQueuedTails || queuesDuringReopen)
          && body.includes(followUp)) {
          res.writeHead(200, { 'content-type': 'text/event-stream' }).end(text(followUpReply));
          return;
        }
        if (failOriginal && nativeId === oldNative) {
          if (failure === 'run' && !orcaInput) {
            sawRunningRequest();
            await quotaResponse;
          }
          res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' })
            .end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'usage limit exceeded' } })); return;
        }
        const results = (parsed.messages ?? []).flatMap(message => Array.isArray(message.content)
          ? message.content.filter((block: { type?: string }) => block.type === 'tool_result') : []);
        if (nativeId === oldNative) {
          const step = results.length === 0
            ? toolUse(0, 'mcp__cindy_exec__Bash', { command: `printf '%s\n' '${marker}' > completed-step.txt; cat completed-step.txt`, description: 'Finish step one and return its receipt' })
            : text('Step one completed. Remaining step two: write remaining-step.txt with exactly the receipt from step one. Do not repeat step one.');
          res.writeHead(200, { 'content-type': 'text/event-stream' }).end(step); return;
        }
        const transferred = body.match(/CONTEXT_[0-9a-f-]{36}/)?.[0];
        const hasPlan = body.includes('Remaining step two:') && body.includes('Do not repeat step one.')
          && (!orcaInput || (body.includes(assignmentReceipt) && body.includes('then continue from where it left off.')));
        const answer = transferred && hasPlan
          ? results.length === 0 ? toolUse(0, 'mcp__cindy_exec__Write', { file_path: remaining, content: transferred }) : text('Remaining step completed.')
          : text('MISSING_HANDOFF_CONTEXT');
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end(answer);
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const engines = new Map<string, ClaudeCodeAgent>();
    const startupAuthDenied = new Set<string>();
    const starts: StartSessionOptions[] = [];
    const nativeAgent = withSubscriptionAccounts({ kind: 'claude-code', startSession: async (options: StartSessionOptions) => {
      starts.push(options);
      const profile = options[NATIVE_SUBSCRIPTION_ACCOUNT]!.configDir;
      if (liveQuotaBoundary === 'replacement-start' && profile === accountDirectory('anthropic', accounts[replacement])) {
        throw new Error('fixture replacement start failed');
      }
      let engine = engines.get(profile);
      if (!engine) {
        engine = new ClaudeCodeAgent({ binaryPath: CLAUDE, logger: noopLogger,
          runtimeConfig: { endpoint, behaviorFlags: { ENABLE_TOOL_SEARCH: 'false', CLAUDE_CODE_MAX_RETRIES: '0' } },
          auth: { getState: async () => ({ authenticated: !startupAuthDenied.has(profile), authSource: 'api-key' }),
            triggerLogin: async () => ({ authenticated: true }), logout: async () => {},
            getAuthEnv: async () => ({ ANTHROPIC_API_KEY: 'invalid-pool-e2e-key', CLAUDE_CONFIG_DIR: profile }) },
        });
        engines.set(profile, engine);
      }
      const handle = await engine.startSession({ ...options, providerId: 'pool-e2e-loopback',
        deviceHosted: { ...options.deviceHosted!, guestProvider: options.deviceHosted?.guestProvider
          ? { ...options.deviceHosted.guestProvider, providerId: 'pool-e2e-loopback' } : undefined } });
      if (stopRecoveryAt === 'replacement-send-rejected' && profile === accountDirectory('anthropic', accounts[replacement])) {
        vi.spyOn(handle, 'send').mockRejectedValueOnce(new TurnDispatchRejectedError('fixture executor rejected before dispatch'));
      }
      return handle;
    } } as unknown as BaseAgent);
    const guestSwitch = createProviderGroupGuestSwitch();
    const publishGuestOffer = inputBeforeOffer ? vi.spyOn(guestSwitch, 'offer') : undefined;
    const pendingUpgrade = reopenQuotaInput === 'report-race' || reopenQuotaInput?.startsWith('upgrade-')
      ? queuedShareUpgrade(sharePeer)
      : undefined;
    const guardedRoute = reclaimAfterCapture || blocksGuardedWrite ? routeSessionPeers({
      onPresenceChanged: () => {}, isLinkReady: () => true, needsLinkRecovery: () => false,
    } as unknown as DeviceLinkClient, {
      ownsOutbound: () => blocksGuardedWrite, available: () => true, isLinkReady: () => true,
    } as unknown as AgentNetSessionLinks, undefined, {
      isHandoffBlocked: peer => peer === sharePeer && pendingUpgrade?.isSwitching() === true,
    }) : undefined;
    const order: string[] = [];
    const otherDevice = 'fixture-second-computer';
    const fixtureGroup: ProviderGroupConfig = { strategy: 'order', autoSwitch: true, members: [
      { key: `${shareRoute}:${published}`, kind: 'share', agentDeviceId: shareRoute, providerId: published,
        limit: 4, weight: 1, paused: false },
      { key: `device:${otherDevice}:${donor}`, kind: 'device', agentDeviceId: otherDevice, providerId: donor,
        limit: 4, weight: 1, paused: false },
    ] };
    let binding: ProviderGroupBinding | null = orcaInput
      ? { providerId: published, memberKey: fixtureGroup.members[0].key, at: 1 } : null;
    const readGroup = (id: string) => orcaInput && id === published ? fixtureGroup : null;
    const directoryBase = createProviderGroupDirectory({ listLocalProviders: async () => [], localDeviceName: () => 'fixture',
      listDevices: async () => [], readDeviceProviders: async () => [], listReceivedShares: () => [], isMobilePlatform: () => false, now: Date.now });
    const directory = orcaInput ? { ...directoryBase, resolveMembers: async (_id: string, config: ProviderGroupConfig) =>
      config.members.map(member => ({ member, label: member.agentDeviceId!, state: 'ok' as const, view: {
        id: member.providerId, name: member.providerId, agents: ['claude-code' as const], connected: true,
        models: { 'claude-code': [{ id: MODEL, name: MODEL, efforts: [], defaultEffort: null }] },
      } as unknown as Awaited<ReturnType<typeof directoryBase.readDeviceCatalog>>[number] })),
    } : directoryBase;
    const router = createProviderGroupRouter({ directory, readGroup, listBindings: () => binding ? { [task]: binding } : {}, isTurnRunning: () => false, now: Date.now});
    const externalLoad = createProviderGroupExternalLoad({ now: Date.now });
    let hostNow = Date.now();
    const relayOwner = 'fixture-group-owner';
    const switchRows: Record<string, unknown>[] = [];
    const executorOpenIds: string[] = [];
    const captureSwitchLog = (event: string, fields: Record<string, unknown>) => {
      if (event === RELAY_SWITCH_LOG_EVENT) switchRows.push(fields);
    };
    const assertSafeSwitchLogs = () => {
      const openTimingKeys = ['firstChunkReceivedMs', 'lastChunkReceivedMs', 'uploadBytes', 'uploadChunks', 'openReceivedMs'];
      for (const row of switchRows) {
        const timing = Object.entries(row).filter(([key]) => openTimingKeys.includes(key));
        if (row.role !== 'host' || row.stage !== 'redemption') expect(timing).toEqual([]);
        for (const [, value] of timing) expect(Number.isSafeInteger(value) && Number(value) >= 0).toBe(true);
        expect(Object.keys(row).filter(key => !openTimingKeys.includes(key)).every(key =>
          ['role', 'stage', 'reason', 'outcome', 'target', 'elapsedMs', 'runRef', 'previousRunRef', 'downstreamRunRef'].includes(key),
        )).toBe(true);
        expect(row.role).toMatch(/^(visitor|host)$/);
        expect(row.runRef).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}$/);
        for (const ref of [row.previousRunRef, row.downstreamRunRef]) {
          if (ref !== undefined) expect(ref).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}$/);
        }
      }
      const serialized = JSON.stringify(switchRows);
      for (const value of [task, project, guest, relayOwner, marker, continuation, ...Object.values(accounts),
        ...opens.flatMap(open => open.groupSwitchToken ? [open.groupSwitchToken] : [])]) {
        expect(serialized.includes(value)).toBe(false);
      }
    };
    const assertJoinedSwitch = () => {
      expect(switchRows).toContainEqual(expect.objectContaining({
        role: 'host', stage: 'terminal', outcome: 'completed',
      }));
      const handoff = switchRows.find(row => row.role === 'visitor' && row.stage === 'handoff' && row.outcome === 'attempted');
      expect(handoff).toBeDefined();
      const hostRows = switchRows.filter(row => row.role === 'host' && row.runRef === handoff!.runRef);
      expect(hostRows.map(row => row.stage)).toEqual(['redemption', 'handoff', 'startup', 'terminal']);
      expect(hostRows.every(row => row.previousRunRef === handoff!.previousRunRef)).toBe(true);
      expect(hostRows[2]).toMatchObject({ outcome: 'started', downstreamRunRef: hostRows[1].downstreamRunRef });
      const downstreamRef = hostRows[1].downstreamRunRef;
      expect(downstreamRef).toBeTypeOf('string');
      expect(executorOpenIds.filter(id => id.startsWith(String(downstreamRef)))).toHaveLength(1);
      const originalRows = switchRows.filter(row => row.runRef === handoff!.previousRunRef);
      expect(originalRows).toContainEqual(expect.objectContaining({ role: 'host', stage: 'credential', outcome: 'issued' }));
      expect(originalRows).not.toContainEqual(expect.objectContaining({
        role: 'visitor', stage: 'handoff', outcome: 'abandoned',
      }));
      const replacementRows = switchRows.filter(row => row.runRef === handoff!.runRef);
      expect(replacementRows).toContainEqual(expect.objectContaining({
        role: 'visitor', stage: 'startup', outcome: 'started', previousRunRef: handoff!.previousRunRef,
      }));
      const timeline = [...originalRows, ...replacementRows];
      expect(new Set(timeline.map(row => [row.runRef, row.role, row.stage].join(':'))).size, JSON.stringify(timeline))
        .toBe(timeline.length);
      assertSafeSwitchLogs();
      if (process.env.CINDY_TEST_RELAY_SWITCH_TIMELINE === '1') {
        process.stdout.write(JSON.stringify({ timeline, executor: { event: 'remote agent run opened', runRef: downstreamRef } }) + '\n');
      }
    };
    const makeHost = (provider: string, relay?: RemoteAgentGroupRelayDeps, label = provider, authorize?: (controller: string) => boolean) =>
      createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const,  runsRoot: path.join(caseRoot, `host-${label}`),
      relaySwitchLog: captureSwitchLog,
      log: { info(message, fields) {
        if (label !== provider && message === 'remote agent run opened' && typeof fields?.runId === 'string') {
          executorOpenIds.push(fields.runId);
        }
      }, warn() {} },
      ...(reconnect || relayCold ? { now: () => hostNow } : {}),
      ...(reconnect ? { readLimits: () => ({ perDevice: 16, total: 64, idleMinutes: 1 }) } : {}),
      isAgentAvailable: kind => kind === 'claude-code', startHosted: input => nativeAgent.startSession(hostedStartOptions(input)),
      isControllerAuthorized: authorize ?? (controller => controller === guest || ((relayQuota || !!relayCold) && controller === relayOwner)),
      controllerTrust: controller => controller === relayOwner ? 'owner' : 'guest',
      providerAccess: { resolve: async () => provider, isAllowed: (id, _controller, model) => id === provider && subscriptionRouteAllowsModel(id, model, { remote: true }) },
      bindGuestProviderRoute: async () => ({ routeToken: 'fixture-guest-route', modelIds: [MODEL], release() {} }),
      captureOwner: activeOwnerScopeKey, isOwnerCurrent: owner => owner === activeOwnerScopeKey(),
      canSwitchLocalAccount: input => canSwitchHostedSubscriptionAccount(input.providerId, input.hostSessionId, input.model),
      groupRelay: relay ?? createProviderGroupGuestRelay({ readLocalReservePercent: () => 0,  readGroup: () => null, scope: () => ({ router, externalLoad, isCurrent: () => true }),
        connect: () => { throw new Error('Fixture has no remote member'); }, now: Date.now, log: { warn() {} } }),
    });
    const otherHost = orcaInput || relayQuota || relayCold ? makeHost(donor, undefined, 'executor') : undefined;
    const fallbackDevice = 'fixture-fallback-computer';
    const fallbackHost = relayCold === 'removed' || fallbackComputer
      ? makeHost(published, undefined, 'fallback') : undefined;
    let relayHarness: ReturnType<typeof createRelayColdHarness> | undefined;
    relayHarness = relayCold ? createRelayColdHarness({
      published, executorProvider: donor, model: MODEL, owner: relayOwner, guest, executor: otherDevice,
      scope: activeOwnerScopeKey(),
      allowLocal: !namedPoolAccount && relayCold !== 'same-device' && relayCold !== 'round-expiry' && relayCold !== 'removed',
      accountIpc: relayAccountIpc ??= captureRelaySubscriptionIpc(), executorHost: otherHost!,
      ...(fallbackHost ? { fallback: { deviceId: fallbackDevice, providerId: published, host: fallbackHost } } : {}),
      beforeExecutorOpen: async deviceId => {
        if (relayHarness!.opens.length !== 2) return;
        if (relayCold === 'revoked') relayHarness!.revoke();
        if (relayCold === 'removed') relayHarness!.removeMember(deviceId);
        if (relayCold === 'replacement-limited') {
          expect(relayHarness!.coolingUntil()).toBeNull();
          poolCli.weeklyLimited.add(accountDirectory('anthropic', accounts.b));
          await refreshSubscriptionPool(donor, true);
        }
      },
    }) : undefined;
    const relayPoller = relayQuota ? new RemoteAgentPoller(async (args, options) => {
      options?.beforeDispatch?.();
      return JSON.parse(JSON.stringify(await otherHost!.handle(relayOwner, JSON.parse(JSON.stringify(args[0]))) ?? null));
    }) : undefined;
    const host = makeHost(published, relayHarness?.relay ?? (relayPoller ? {
      plan: async ({ exclude }) => exclude.has('local')
        ? { kind: 'member', memberKey: 'remote-member', agentDeviceId: otherDevice, providerId: donor, sameAccount: true }
        : { kind: 'local' },
      connect: () => ({ invoke: relayPoller.invoke, poller: relayPoller }),
      noteStartFailure: (_providerId, _member, error) => providerGroupSwitchCause({ message: error instanceof Error ? error.message : String(error) }, 'start') === 'usage-limit',
      noteRunFailure: () => false,
      trackRun: () => ({ setRunning() {}, release() {} }), forget: async () => {},
    } : undefined), published, relayHarness?.isAuthorized);
    const handles: AgentSessionHandle[] = [];
    const perHandleEvents = new Map<AgentSessionHandle, AgentEvent[]>();
    const events: AgentEvent[] = [];
    let active!: AgentSessionHandle;
    let live: Session | undefined;
    let releaseReplacementClose: (() => void) | undefined;
    const opens: Array<{ groupSwitchToken?: string; options: StartSessionOptions }> = [];
    let replacementShareRunId: string | undefined;
    let beforeOfferDelivery: (() => void) | undefined;
    let withheldReplacementCallId: string | undefined;
    let withheldDoneRunId: string | undefined;
    let enqueueReopenTails: ((includeReport?: true) => void) | undefined;
    const recoverySendInputs: string[] = [];
    let switchHeldAfterStop: boolean | undefined;
    const replacementResultWithheld = vi.fn();
    const replacementInvokeAcknowledged = vi.fn();
    let sends = 0;
    let reclaimed = false;
    const unrelatedSenderContext = new AsyncResource('independent MCP invocation');
    let reviewCancellationCount = 0;
    const reviewReplyRelease = Promise.withResolvers<void>();
    let reviewModelSelection: (() => Promise<unknown>) | undefined;
    let reviewDirectPermit: string | undefined;
    const reviewRequestDirectSwitch = vi.fn(async () => reviewDirectPermit);
    const reviewDisposeDirect = vi.fn();
    let onRelayLiveOffer: (() => void) | undefined;
    const open = async (resume?: string) => {
      try {
        const executingHost = row.agentDeviceId === otherDevice ? otherHost! : host;
        const switchToken = guestSwitch.takeForOpen(task);
        active = await startRemoteAgentSession('claude-code', { sessionId: task, workingDir: project, model: MODEL,
          providerId: row.providerId, permissionMode: 'bypassPermissions', ...(resume ? { resumeSessionId: resume } : {}) }, {
          invoke: async (args, invokeOptions) => {
            const request = JSON.parse(JSON.stringify(args[0]));
            const quotaReplacementOpen = request.op === 'open' && opens.length === 2 && !!reopenQuotaInput;
            const checkBeforeWrite = () => {
              invokeOptions?.preSend?.();
              if (request.op === 'open') invokeOptions?.beforeDispatch?.();
            };
            const arrivalTime = Date.now() + PROVIDER_GROUP_SWITCH_OFFER_TTL_MS;
            if (quotaReplacementOpen && (reopenQuotaInput === 'offer-near-expiry' || reopenQuotaInput === 'offer-expires-after-write')) {
              const remaining = reopenQuotaInput === 'offer-near-expiry' ? 5_000 : 15_500;
              const clock = vi.spyOn(Date, 'now').mockReturnValue(arrivalTime - remaining);
              try { checkBeforeWrite(); } finally { clock.mockRestore(); }
            } else checkBeforeWrite();
            if (request.op === 'open') invokeOptions?.onRequestWritten?.();
            if (quotaReplacementOpen && (reopenQuotaInput === 'expired-in-flight' || reopenQuotaInput === 'expired-in-flight-no-account')) {
              expect(executingHost).toBe(host);
              expect(request.payload.json.groupSwitchToken).toBeTruthy();
              hostNow += GROUP_SWITCH_TOKEN_TTL_MS + 1;
              if (reopenQuotaInput === 'expired-in-flight-no-account') {
                await updatePool('anthropic', pool => ({ ...pool, accounts: pool.accounts.map(account => ({ ...account, paused: true })) }));
              }
            }
            if (request.op === 'open') {
              opens.push(request.payload.json);
              if (opens.length === 3 && (relayCold === 'revoked' || relayCold === 'removed')) {
                replacementShareRunId = request.runId;
                relayHarness!.watchGuestRun(request.runId);
              }
              if (moveDuringQuotaRecovery && opens.length === 2) {
                expect(orcaCoordinator!.getQueueControlSnapshot(task).pendingQueue.map(item => item.clientId))
                  .toEqual(['queue-first', 'queue-second']);
                const moved = orcaCoordinator!.move(task, 'queue-second', 0);
                expect(moved.pendingQueue.map(item => item.clientId)).toEqual(['queue-second', 'queue-first']);
                rosterWorkerLabel = 'Worker after probe';
              }
            }
            const quotaReplacementSend = request.op === 'call' && request.method === 'send' && opens.length === 3 && !!reopenQuotaInput;
            const writesRecoveryInput = quotaReplacementSend && JSON.stringify(request.payload).includes(continuation);
            if (writesRecoveryInput && reopenQuotaInput === 'inputs-before-replacement-write') {
              expect(invokeOptions?.beforeDispatch).toBeTypeOf('function');
              expect(continuationInputRequests()).toHaveLength(0);
              enqueueReopenTails!(true);
            }
            if (quotaReplacementSend && pendingUpgrade) {
              await pendingUpgrade.runTimerDuringRecovery();
              if (reopenQuotaInput === 'upgrade-error') throw new Error('fixture link failed before the first write');
            }
            if (quotaReplacementSend && (reopenQuotaInput === 'stop-before-write' || reopenQuotaInput === 'upgrade-stop')) {
              orcaCoordinator!.stop(task);
              switchHeldAfterStop = pendingUpgrade?.isSwitching();
            }
            if (quotaReplacementSend && reopenQuotaInput === 'daemon-before-write') {
              if (invokeOptions?.cancelBeforeWrite) throw new Error('fixture cannot use a guarded invoke through the independent daemon');
            } else if (request.op !== 'open') invokeOptions?.beforeDispatch?.();
            if (quotaReplacementSend) {
              invokeOptions?.onRequestWritten?.();
              if (reopenQuotaInput === 'upgrade-without-result') withheldReplacementCallId = request.callId;
            }
            if (queuesDuringReopen && writesRecoveryInput) recoverySendInputs.push(request.callId);
            if (quotaInputStage === 'upload' && request.op === 'upload' && sends === 1) {
              quotaUploadChunks++;
              deliverBeforeQuotaReply();
            }
            if (reviewEdge === 'upload-cancel' && request.op === 'upload' && sends === 2 && opens.length === 3
                && reviewCancellationCount++ === 0) {
              void reviewModelSelection?.();
            }
            if (request.op === 'call' && request.method === 'send' && ++sends === 2 && quotaInputStage === 'call') {
              await deliverBeforeQuotaReply();
            }
            if ((reviewNew === 'initial-transport-error' || reviewNew === 'clear-inflight')
              && request.op === 'call' && request.method === 'send' && sends === 2) {
              const reply = await executingHost.handle(guest, request);
              await vi.waitFor(() => expect(observations.some(r => r.body.includes(continuation) && r.nativeId === oldNative)).toBe(true));
              await reviewReplyRelease.promise;
              if (reviewNew === 'initial-transport-error') throw new Error('fixture connection dropped after first Host accepted');
              orcaCoordinator!.clearSession(task);
              return JSON.parse(JSON.stringify(reply ?? null));
            }
            if ((reviewNew === 'mcp-unconfirmed' || reviewNew === 'mcp-transport-error')
              && request.op === 'call' && request.method === 'send' && sends === 3) {
              await executingHost.handle(guest, request);
              await vi.waitFor(() => expect(observations.some(r => r.body.includes(continuation) && r.nativeId !== oldNative)).toBe(true));
              if (reviewNew === 'mcp-transport-error') throw new Error('fixture connection dropped after Host accepted');
              throw new TurnDispatchUnconfirmedError('fixture ACK lost after Host accepted');
            }
            if (reopenQuotaInput === 'unknown-send' && request.op === 'call' && request.method === 'send' && sends === 2) {
              await executingHost.handle(guest, request);
              await vi.waitFor(() => expect(oldRequestsWithContinuation()).toBe(1));
              throw new Error('fixture ACK lost after Host accepted');
            }
            if (writesRecoveryInput && losesReplacementReceipt) {
              withheldReplacementCallId = request.callId;
              if (hideReplacementDone) withheldDoneRunId = request.runId;
              await executingHost.handle(guest, request);
              await vi.waitFor(() => expect(fs.existsSync(remaining)).toBe(true), { timeout: 15_000 });
              if (!hideReplacementDone) {
                await vi.waitFor(() => expect(events.filter(event => event.type === 'done')).toHaveLength(2), { timeout: 15_000 });
              }
              enqueueReopenTails!();
              throw new Error('fixture ACK lost after replacement executed');
            }
            if (quotaReplacementSend && reopenQuotaInput === 'replacement-unknown') {
              await executingHost.handle(guest, request);
              await vi.waitFor(() => expect(continuationInputRequests().filter(r => r.nativeId !== oldNative)).toHaveLength(1));
              throw new Error('fixture ACK lost after replacement accepted');
            }
            const reply = await executingHost.handle(guest, request);
            if (request.op === 'poll' && opens.length === 2 && beforeOfferDelivery
              && parseRemoteAgentPollResult(reply).runs.some(run => run.data
                && Buffer.from(run.data, 'base64').toString('utf8').includes(`"${REMOTE_AGENT_GROUP_SWITCH_STATE_KEY}"`))) {
              expect(switchRows).toContainEqual(expect.objectContaining({ role: 'host', stage: 'credential', outcome: 'issued' }));
              expect(switchRows).not.toContainEqual(expect.objectContaining({ role: 'visitor', stage: 'credential', outcome: 'received' }));
              expect(guestSwitch.hasOffer(task)).toBe(false);
              beforeOfferDelivery();
              beforeOfferDelivery = undefined;
            }
            if (quotaReplacementOpen && inputDuringOpen) enqueueReopenTails!();
            if (quotaReplacementOpen && stopDuringOpen) orcaCoordinator!.stop(task);
            if (request.op === 'call' && request.callId === withheldReplacementCallId) {
              replacementInvokeAcknowledged();
            }
            if (quotaReplacementOpen && reopenQuotaInput === 'offer-expires-after-write') {
              const clock = vi.spyOn(Date, 'now').mockReturnValue(arrivalTime + 1);
              try {
                invokeOptions?.beforeDispatch?.();
                invokeOptions?.preSend?.();
              } finally { clock.mockRestore(); }
            }
            if (request.op === 'poll') relayHarness?.recordGuestPoll(request.runs, reply);
            if (request.op === 'poll' && withheldReplacementCallId) {
              const callId = withheldReplacementCallId;
              const polled = parseRemoteAgentPollResult(reply);
              for (const run of polled.runs) {
                if (!run.data) continue;
                const lines = Buffer.from(run.data, 'base64').toString('utf8').split('\n');
                for (const [index, line] of lines.entries()) {
                  if (line.startsWith('{"t":"result",') && line.includes(callId)) replacementResultWithheld();
                  else if (run.runId !== withheldDoneRunId || !line.startsWith('{"t":"event",')
                    || JSON.parse(line).event?.type !== 'done') continue;
                  lines[index] = '{}'.padEnd(Buffer.byteLength(line));
                }
                run.data = Buffer.from(lines.join('\n')).toString('base64');
              }
              return polled;
            }
            return JSON.parse(JSON.stringify(reply ?? null));
          },
          ...(assignedWeekly || (reviewNew === 'direct-no-offer' && opens.length < 2) ? { groupAssigned: true } : {}),
          recoverSharedReconnect: reconnect,
          log: { info: message => { if (message === 'remote agent connection released by the other computer') reclaimed = true; }, warn() {} },
          rgPath: RG, prepareMcp: async () => ({ servers: new Map(orcaInput
            ? [['cindy_orca', { url: endpoint + '/orca-mcp', headers: {} }]] : []), dispose() {} }), collectProjectFiles: async () => [],
          isGitRepo: async () => false, mapEvent: remoteAgentEventMapper, newId: randomUUID,
          relaySwitchLog: captureSwitchLog,
          groupSwitch: { token: switchToken, trace: switchToken ? guestSwitch.traceForOpen(task, switchToken) : undefined, offer: (token, trace) => {
            order.push('token');
            if (reviewEdge?.startsWith('direct-permit')) reviewDirectPermit = token;
            else guestSwitch.offer(task, token, trace);
            onRelayLiveOffer?.();
            if (liveQuotaBoundary === 'stop-after-offer') {
              orcaCoordinator?.stop(task);
              service.noteUserAction(task);
            }
          } },
        });
        handles.push(active);
        const opened = active;
        const localEvents: AgentEvent[] = []; perHandleEvents.set(opened, localEvents);
        if (active.id !== '<pending>') row.sdkSessionId = active.id;
        guestSwitch.release(task);
        active.setInteractionResolver(async () => ({ kind: 'permission', behavior: 'allow' }));
        const receive = (event: AgentEvent) => {
            localEvents.push(event); events.push(event); order.push(event.type);
            persistSessionStreamEventCore({ persistence, orcaTeamServiceForEvents: null, log: noopLogger,
              broadcastSubagentRunsChanged() {} }, { id: task, workDir: project } as Session, { event, eventAgentMeta: null });
            if (event.type === 'done' && opened.id !== '<pending>') row.sdkSessionId = opened.id;
            if (event.type === 'done' || event.type === 'error') {
              persistence.flushAssistantBlock(task); persistence.flushOrphanToolResults(task, null);
              if (orcaCoordinator && (event.type === 'done' || (event.data as { isTerminal?: boolean }).isTerminal !== false)) {
                const signals = event.type === 'error' ? event.data as { message: string; sdkError?: string } : undefined;
                orcaCoordinator.onTurnEvent(task, event.type, signals?.message, signals, {
                  sessionInstanceId: event.sessionInstanceId, sessionTurnGeneration: event.sessionTurnGeneration,
                });
              }
            }
        };
        if (reconnect || orcaInput || relayCold) {
          live = new Session({ id: task, agentKind: 'claude-code', agentDeviceId: row.agentDeviceId ?? undefined, workDir: project,
            handle: opened, permissionMode: 'bypassPermissions', capabilities: {} as never, logger: noopLogger });
          live.onEvent(receive);
        } else {
          void (async () => { for await (const event of opened.events()) receive(event); })();
        }
      } catch (error) { order.push('start-failed'); throw error; }
    };
    const relocate = async (isCurrent = () => true, route = { providerId: published, agentDeviceId: shareRoute }) => {
      if (orcaCoordinator) {
        if (!relayCold || live) {
          await live?.close();
          live = undefined;
          orcaCoordinator.onSessionClosed(task, { preserveAutoResumeIntent: true });
        }
      } else await active.close({ reason: 'navigation' });
      await persistence.drainPersistQueue();
      const relocated = await relocateForFreshStart({ getSessionRow: async () => ({ ...row }),
        listMessagesForHandoff: async () => structuredClone(history),
        applyAgentSwitchToDb: async (_id, patch) => { Object.assign(row, patch); }, setSessionProvider() {},
        insertBoundaryMessage: async () => randomUUID(), applyResumeFallbackAtomically: async () => {},
        setPendingHandoff: (id, note, generation) => { if (!disconnectHandoff) pending.set(id, note, generation); },
        readPendingHandoffGeneration: id => pending.readGeneration(id), log: noopLogger,
      }, { sessionId: task, ...route, sharedRelocation: route.agentDeviceId === shareRoute,
        assertCurrent: () => { if (!isCurrent()) throw new Error('superseded'); } });
      expect(relocated.nativeId).toBeNull();
      return relocated;
    };
    const sendContinuation = async () => {
      await open();
      const message = { type: 'user' as const, content: continuation };
      const note = await pending.peek(task);
      const wire = note ? prependHandoffToUserMessage(message, note) : message;
      await active.send(wire as Parameters<AgentSessionHandle['send']>[0]);
      pending.consume(task);
      await vi.waitFor(() => expect(perHandleEvents.get(active)?.some(event => event.type === 'done')).toBe(true), { timeout: 30_000, interval: 20 });
      return 'resumed' as const;
    };
    const budget = new InterruptedTurnAutoResumeGuard({ isEnabled: () => true, log: noopLogger });
    const service = createProviderGroupService({ router, directory, readGroup,
      ...(reviewEdge?.startsWith('direct-permit') || reviewNew === 'direct-no-offer' ? { directGuestSession: () => ({
        ownerRoute: shareRoute, requestSwitch: reviewRequestDirectSwitch,
        captureRecovery: () => {
          let active = true;
          return { ownerRoute: shareRoute, isCurrent: () => active,
            requestSwitch: reviewRequestDirectSwitch, dispose: () => { active = false; reviewDisposeDirect(); } };
        },
      }) } : {}),
      readBinding: () => binding, writeBinding: async (_id, next) => {
        binding = next ? { providerId: next.providerId, memberKey: next.memberKey, at: 1 } : null;
      },
      isReleased: () => false, markReleased: async () => {},
      readSessionRow: async () => ({ ...row, agentDeviceId: row.agentDeviceId ?? null, agentKind: 'claude-code' }), resolveImplicitProvider: async () => published,
      persistRoute: async () => {}, hasAssistantHistory: async () => true, isFailoverEligible: async () => true,
      leaseRecovery: (id, token) => orcaCoordinator ? orcaCoordinator.leaseUsageLimitRecovery(id, token) : {},
      isLeaseCurrent: (id, lease) => orcaCoordinator?.isRecoveryLeaseCurrent(id, lease) ?? true,
      rearmContinue: (id, lease, at) => orcaCoordinator ? orcaCoordinator.rearmUsageLimitWait(id, lease, at) : 2,
      cancelContinue: (id, token) => { orcaCoordinator?.cancelUsageLimitWait(id, token); },
      commitExternalAutomaticRecovery: id => { budget.commitExternalAutomaticRecovery(id); },
      releaseExternalAutomaticRecovery: id => { budget.releaseExternalAutomaticRecovery(id); },
      switchAgentLocation: async (_id, route, opts) => {
        if (orcaInput) {
          expect(route).toMatchObject({ agentDeviceId: otherDevice, providerId: donor });
          await relocate(opts?.isCurrent, { agentDeviceId: otherDevice, providerId: donor });
          try { await open(); }
          catch (error) { relocationError = error; throw error; }
        } else await relocate(opts?.isCurrent);
      },
      isTurnRunning: () => false, hasLiveSession: () => true,
      continueSession: async (id, token, info) => orcaCoordinator
        ? orcaCoordinator.continueAfterProviderGroupRecovery(id, token, info) : sendContinuation(),
      fallback: () => { throw new Error('Unexpected fallback'); }, readResetAt: () => null, now: Date.now,
      guestSwitch, log: noopLogger,
    });
    const createUserMessage = createUserMessageDurableWrite({
      autoResumeBookkeeping: { registerPendingOutcome() {}, releasePendingOutcome() {} },
      silentStopAutoResumeGuard: { noteUserSend() {} },
      interruptedTurnAutoResumeGuard: { noteUserSend() {}, noteAutomaticTurn() {} },
      usageLimitAutoResume: { noteUserAction() {} },
      startFallbackTurn: vi.fn(),
      getProviderGroupService: () => service,
      enqueueDurableWrite: (_label, write) => write(undefined),
      getLastAssistantTranscriptUuid: () => 'fixture-transcript-anchor',
      getSessionDbAgentKind: () => 'cc',
      createDbMessage: writeHistoryRow,
    });
    try {
      await open(); oldNative = active.id;
      const user = 'Complete step one, report its receipt and the remaining step, then wait.';
      const content = replayAttachments
        ? JSON.stringify({ text: user, images: [image], files: [file], slashCommandRanges: [] })
        : user;
      await createUserMessage(task, { clientId: randomUUID(), role: 'user', content });
      if (live) await live.send(user);
      else await active.send({ type: 'user', content: user });
      await vi.waitFor(() => expect(events.filter(event => event.type === 'done')).toHaveLength(1), { timeout: 30_000, interval: 20 });
      await persistence.drainPersistQueue();
      expect(observations.some(request => request.nativeId === oldNative)).toBe(true);
      expect(fs.readFileSync(completed, 'utf8').trim()).toBe(marker);
      expect(history.some(message => message.role === 'tool_result' && JSON.stringify(message.content).includes(marker))).toBe(true);
      expect(history.some(message => message.role === 'assistant' && JSON.stringify(message.content).includes('Remaining step two:'))).toBe(true);
      if (!orcaInput && !relayQuota && liveQuotaBoundary !== 'single' && !relayCold) {
        await runSubscriptionAccountCommand({ action: 'merge', providerId: donor, target: published });
        expect(accountProviderId('anthropic', accounts[replacement])).toBe(published);
      }
      const originalDir = accountDirectory('anthropic', accounts[original]);
      const hostTask = hostSessionIdFor(guest, task);
      expect(readAccountBinding(`native:${oldNative}`, 'anthropic')?.accountId).toBe(accounts[original]);
      if (relayCold && !relayLiveFailure) {
        const publishHandoff = vi.spyOn(pending, 'set');
        await live?.close();
        live = undefined;
        if (namedPoolAccount === 'member') poolCli.weeklyLimited.delete(accountDirectory('anthropic', accounts[namedPoolOwner]));
        if (relayAccountFailure === 'paused' || relayAccountFailure === 'removed') {
          await updatePool('anthropic', pool => ({ ...pool, accounts: pool.accounts.flatMap(account =>
            account.id !== accounts[original] ? [account] : relayAccountFailure === 'paused' ? [{ ...account, paused: true }] : []) }));
        } else if (relayAccountFailure === 'auth') {
          poolCli.signedOut.add(originalDir);
          if (relayCold === 'no-replacement') {
            await updatePool('anthropic', pool => ({ ...pool, accounts: pool.accounts.map(account =>
              account.id === accounts[original] ? { ...account, reloginIdentity: 'previous@example.invalid' } : account) }));
          }
        } else {
          poolCli.weeklyLimited.add(originalDir);
        }
        if (!removedNamedPoolOwner && (relayCold === 'other-device' || relayCold === 'no-replacement' || relayCold === 'removed')) {
          poolCli.weeklyLimited.add(accountDirectory('anthropic', accounts.b));
        }
        if (removedNamedPoolOwner) expect(accountProviderId('anthropic', accounts.b)).toBe(donor);
        await refreshSubscriptionPool(donor, true);
        if (relayCold === 'original-member-removed') relayHarness!.removeMember(otherDevice);
        if (relayCold === 'no-replacement' || relayCold === 'original-member-removed') {
          poolCli.weeklyLimited.add(accountDirectory('anthropic', accounts.c));
          await refreshSubscriptionPool(published, true);
        }
        if (relayCold === 'round-expiry') {
          await expect(open(oldNative)).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LIMITED');
          expect(order.filter(event => event === 'token')).toHaveLength(1);
          guestSwitch.drop(task);
          hostNow += 25 * 60_000;
          await expect(open(oldNative)).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LIMITED');
          expect(order.filter(event => event === 'token')).toHaveLength(1);
          hostNow += 6 * 60_000;
        }
        const { sendToAgentAccepted } = sharedAccountSendTransaction({
          getSession: () => live,
          bootstrapSession: async () => {
            try {
              await open(oldNative);
            } catch (error) {
              const recovery = await service.prepareGuestStartSwitch(task);
              if (!recovery) throw new AgentStartupStoppedError(error);
              try {
                await relocate(recovery.isCurrent);
                await open();
              } finally {
                recovery.dispose();
              }
            }
            return { session: live!, didInjectOrcaInstructions: false, didInjectProjectContext: false };
          },
          peekPendingHandoff: id => pending.peek(id),
          consumePendingHandoff: id => pending.consume(id),
          createDbMessage: createUserMessage,
          readScheduledPermissions: async () => ({ permissionMode: 'bypassPermissions', planModeEnabled: false }),
        });
        const coordinator = orcaCoordinator = new AgentInputCoordinator({
          closeSessionForRebuild: async () => {},
          sendToAgent: async (id, message, opts, sendOpts) =>
            (await withSendToSessionLock(id, () => sendToAgentAccepted(id, message, opts, sendOpts))).outcome,
          steerToAgent: async () => {}, abortSession: async () => {},
          isTurnRunning: () => live?.isTurnRunning() === true,
          getTurnGeneration: () => live?.getTurnGeneration() ?? null, getTurnSessionIdentity: () => live ?? null,
          hasPendingInteraction: () => false, getAgentKind: () => 'claude-code',
          getSdkSessionId: async () => live?.sdkSessionId, touchUserSend: async () => {},
          emitProjection: () => {}, createUserMessage,
        });
        for (const [clientId, text] of [['cold-head', continuation], ['queue-first', `${followUp} first`], ['queue-second', `${followUp} second`]]) {
          coordinator.enqueue(task, {
            clientId, text, persistedContent: text, model: MODEL, effort: '', permissionMode: 'bypassPermissions', workingDir: project,
            createOpts: { agentKind: 'claude-code', workingDir: project, model: MODEL, providerId: published, agentDeviceId: shareRoute,
              permissionMode: 'bypassPermissions', planMode: false },
            chatMessage: { clientId, role: 'user', content: text, isStreaming: false, createdAt: new Date().toISOString() },
          });
        }
        if (relayCold === 'original-member-removed') {
          await vi.waitFor(() => expect(coordinator.getProjection(task).error).toContain(
            '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] the assigned provider group member is paused or no longer available',
          ), { timeout: 20_000 });
          expect(opens.map(open => open.options.resumeSessionId)).toEqual([undefined, oldNative]);
          expect(opens.every(open => !open.groupSwitchToken)).toBe(true);
          expect(order).not.toContain('token');
          expect(relayHarness!.opens).toHaveLength(1);
          expect(relayHarness!.accountReads).toHaveLength(0);
          expect(switchRows).toContainEqual(expect.objectContaining({
            role: 'host', stage: 'rejection', reason: 'member-unavailable', outcome: 'ignored',
          }));
          expect(switchRows).not.toContainEqual(expect.objectContaining({ stage: 'handoff', outcome: 'attempted' }));
          assertSafeSwitchLogs();
          expect(publishHandoff).not.toHaveBeenCalled();
          expect(await pending.peek(task)).toBeNull();
          expect(row.sdkSessionId).toBe(oldNative);
          return;
        }
        if (relayCold === 'no-replacement' || relayCold === 'revoked' || relayCold === 'removed' || relayCold === 'replacement-limited') {
          await vi.waitFor(() => expect(coordinator.getProjection(task).error).toBeTruthy(), { timeout: 20_000 });
          expect(order.filter(event => event === 'token')).toHaveLength(relayCold === 'no-replacement' ? 0 : 1);
          expect(coordinator.getProjection(task).pendingQueue.map(item => item.clientId)).toEqual(['cold-head', 'queue-first', 'queue-second']);
          expect(starts).toHaveLength(1);
          expect(sends).toBe(1);
          expect(observations.some(request => request.body.includes(continuation))).toBe(false);
          expect(opens).toHaveLength(relayCold === 'no-replacement' ? 2 : 3);
          expect(relayHarness!.opens).toHaveLength(relayCold === 'replacement-limited' ? 3 : 2);
          if (relayCold === 'revoked' || relayCold === 'removed') {
            const harness = relayHarness!;
            const reason = relayCold === 'revoked' ? 'the shared task handoff is no longer authorized'
              : 'the selected provider group member is no longer available';
            const rejection = `[REMOTE_AGENT_INVALID] ${reason}`;
            expect(harness.openWriteChecks).toHaveLength(3);
            const rejectedOpen = harness.openWriteChecks[2]!;
            expect(rejectedOpen).toEqual({
              deviceId: relayCold === 'revoked' ? otherDevice : fallbackDevice,
              runId: expect.any(String), rejection,
            });
            expect(replacementShareRunId).toEqual(expect.any(String));
            const run = await vi.waitFor(async () => {
              const run = await harness.readGuestRun(host, replacementShareRunId!);
              expect(run.done).toBe(true);
              return run;
            });
            const frames = run.data.toString('utf8').trimEnd().split('\n').map(line => parseRemoteAgentStreamItem(line));
            expect(frames).toContainEqual(expect.objectContaining({
              t: 'start-failed', error: expect.objectContaining({ code: 'REMOTE_AGENT_INVALID', message: rejection }),
            }));
            expect(frames).not.toContainEqual(expect.objectContaining({ t: 'started' }));
            const executor = relayCold === 'revoked' ? otherHost! : fallbackHost!;
            const result = parseRemoteAgentPollResult(await executor.handle(relayOwner, {
              op: 'poll', runs: [{ runId: rejectedOpen.runId, cursor: 0 }], waitMs: 0,
            }));
            expect(result.runs).toEqual([expect.objectContaining({ runId: rejectedOpen.runId, missing: true })]);
          }
          if (relayCold === 'no-replacement') {
            expect(switchRows).toContainEqual(expect.objectContaining({
              role: 'host', stage: 'credential', reason: 'no-candidate', outcome: 'abandoned',
            }));
            expect(switchRows).not.toContainEqual(expect.objectContaining({ stage: 'handoff', outcome: 'attempted' }));
            assertSafeSwitchLogs();
            const originalError = removedNamedPoolOwner ? 'Subscription account was removed'
              : relayAccountFailure === 'auth' ? '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login'
                : 'SUBSCRIPTION_ACCOUNT_LIMITED';
            expect(coordinator.getProjection(task).error).toContain(originalError);
            expect(opens.every(open => !open.groupSwitchToken)).toBe(true);
            expect(publishHandoff).not.toHaveBeenCalled();
            expect(await pending.peek(task)).toBeNull();
            expect(row.sdkSessionId).toBe(oldNative);
            if (removedNamedPoolOwner) {
              expect(relayHarness!.accountReads).toHaveLength(0);
              expect(relayHarness!.openWriteChecks.map(({ deviceId }) => deviceId)).toEqual([otherDevice, otherDevice]);
              expect(readAccountBinding(`native:${oldNative}`, 'anthropic')?.accountId).toBe(accounts[original]);
              return;
            }
            expect(relayHarness!.accountReads).toContainEqual(expect.objectContaining({
              state: 'bound', routeProviderId: donor, account: expect.objectContaining({ blocked: true, switchAvailable: false }),
            }));
          }
          if (relayCold === 'replacement-limited') {
            expect(coordinator.getProjection(task).error).toMatch(/SUBSCRIPTION_(ACCOUNT|POOL_MODEL)_LIMITED/);
            expect(relayHarness!.coolingUntil()).toBeGreaterThan(Date.now());
          }
          return;
        }
        await vi.waitFor(() => {
          const projection = coordinator.getProjection(task);
          const settled = events.filter(event => event.type === 'done').length;
          expect(projection.error || settled === 4, JSON.stringify({
            opens: opens.length, sends, settled, eventTypes: events.map(event => event.type),
            queued: projection.pendingQueue.map(item => item.clientId), paused: projection.queuePaused,
          })).toBeTruthy();
        }, { timeout: 20_000 });
        expect(coordinator.getProjection(task).error, JSON.stringify({
          accountReads: relayHarness?.accountReads.map(view => (view as { state?: string }).state), cooling: relayHarness?.coolingUntil(), opens: opens.length,
          executorOpens: relayHarness?.opens.length, order,
        })).toBeNull();
        expect(history.filter(message => message.clientId === 'cold-head')).toHaveLength(1);
        expect(opens).toHaveLength(relayCold === 'round-expiry' ? 5 : 3);
        expect(order.filter(event => event === 'token')).toHaveLength(relayCold === 'round-expiry' ? 2 : 1);
        expect(opens.at(-2)?.options.resumeSessionId).toBe(oldNative);
        expect(opens.at(-1)).toMatchObject({ groupSwitchToken: expect.any(String) });
        if (removedNamedPoolOwner) {
          expect(relayHarness!.accountReads).toHaveLength(0);
          expect(relayHarness!.openWriteChecks.map(({ deviceId }) => deviceId)).toEqual([otherDevice, otherDevice, fallbackDevice]);
          expect(otherHost?.limitUsage().total).toBe(0);
        } else {
          const accountView = relayAccountFailure === 'removed'
            ? { state: 'unavailable', replacementProviderId: donor }
            : { state: 'bound', account: expect.objectContaining({
                ...(relayAccountFailure === 'paused' ? { paused: true } : { blocked: true }),
                switchAvailable: relayCold !== 'other-device',
              }) };
          expect(relayHarness!.accountReads).toContainEqual(expect.objectContaining({ routeProviderId: donor, ...accountView }));
          if (fallbackComputer) {
            expect(relayHarness!.openWriteChecks.map(({ deviceId }) => deviceId)).toEqual([otherDevice, otherDevice, otherDevice]);
            expect(fallbackHost?.limitUsage().total).toBe(0);
          }
        }
        const finalHost = removedNamedPoolOwner ? fallbackHost : relayCold === 'other-device' ? host : otherHost;
        expect(finalHost?.limitUsage().total).toBe(1);
        expect(host.limitUsage().total).toBe(1);
        const freshNative = active.id;
        expect(freshNative).not.toBe(oldNative);
        expect(readAccountBinding(`native:${oldNative}`, 'anthropic')?.accountId).toBe(accounts[original]);
        expect(readAccountBinding(`native:${freshNative}`, 'anthropic')?.accountId).toBe(accounts[replacement]);
        expect(readAccountBinding(`task:${starts.at(-1)?.sessionId}`, 'anthropic')?.accountId).toBe(accounts[replacement]);
        expect(starts.at(-1)?.[NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe(accountDirectory('anthropic', accounts[replacement]));
        expect(oldRequestsWithContinuation()).toBe(0);
        if (finalHost !== host) assertJoinedSwitch();
        else assertSafeSwitchLogs();
        const replacementRequests = observations.filter(request => request.nativeId === freshNative);
        expect(replacementRequests[0]?.body).toContain(marker);
        expect(replacementRequests[0]?.body).toContain('Remaining step two:');
        expect(replacementRequests[0]?.body.match(/Continue the remaining work\./g)).toHaveLength(1);
        const followUps = replacementRequests.map(({ body }) => {
          const users = (JSON.parse(body).messages as Array<{ role: string; content: unknown }>).filter(m => m.role === 'user');
          return contentText(users.at(-1)?.content).match(/Check that I can send a new message\. (first|second)/)?.[1];
        }).filter(Boolean);
        expect(followUps).toEqual(['first', 'second']);
        expect(history.filter(message => message.clientId.startsWith('queue-')).map(message => message.clientId)).toEqual(['queue-first', 'queue-second']);
        expect(coordinator.getProjection(task).pendingQueue).toEqual([]);
        expect(sends).toBe(4);
        return;
      } else if (orcaInput) {
        const waitForReset = vi.fn(async () => false);
        const normalAutoResume = vi.fn(() => null);
        const retainedReport = randomUUID();
        const createOpts: import('../../../shared/agentInputQueue').AgentInputCreateOpts = {
          agentKind: 'claude-code' as const, workingDir: project, model: MODEL,
          permissionMode: 'bypassPermissions' as const, planMode: false, orcaRole: orcaRole!,
        };
        const { sendToAgentAccepted } = sharedAccountSendTransaction({
          getSession: () => live,
          bootstrapSession: async () => { throw new Error('The group must open its selected executor'); },
          peekPendingHandoff: id => pending.peek(id),
          consumePendingHandoff: id => pending.consume(id),
          createDbMessage: createUserMessage,
          readScheduledPermissions: async () => ({ permissionMode: 'bypassPermissions', planModeEnabled: false }),
        });
        const send = vi.fn<AgentInputCoordinatorDeps['sendToAgent']>(async (id, message, opts, sendOpts) =>
          (await withSendToSessionLock(id, () => sendToAgentAccepted(id, message, opts, sendOpts))).outcome);
        const coordinator = orcaCoordinator = new AgentInputCoordinator({
          closeSessionForRebuild: async () => {},
          sendToAgent: send, steerToAgent: async () => {}, abortSession: async () => {},
          isTurnRunning: () => live?.isTurnRunning() === true,
          getTurnGeneration: () => live?.getTurnGeneration() ?? null, getTurnSessionIdentity: () => live ?? null,
          hasPendingInteraction: () => false, getAgentKind: () => 'claude-code',
          getSdkSessionId: async () => live?.sdkSessionId, touchUserSend: async () => {},
          emitProjection: () => {}, createUserMessage,
          onResumableTurnError: normalAutoResume,
          hasAssistantProgressAfter: async () => {
            await persistence.drainPersistQueue();
            return history.some(message => message.role === 'tool_result' && JSON.stringify(message.content).includes(assignmentReceipt));
          },
          providerGroupSwitchCandidate: (id, signals) => service.mayHandleTurnError(id, signals) ? providerGroupSwitchCause(signals, 'run') : null,
          claimExternalAutomaticRecovery: id => budget.claimExternalAutomaticRecovery(id).action === 'allow',
          onUsageLimitedTurnError: (...args) => terminal(...args),
        });
        const terminal = createUsageLimitedTurnErrorHarness({
          inputCoordinator: coordinator,
          providerGroupService: {
            onTurnError: (...args: Parameters<typeof service.onTurnError>) => groupHandling = service.onTurnError(...args),
          },
          pendingSchedulerAutoResumeRunBySession: new Map(),
          usageLimitAutoResume: { onTurnError: waitForReset },
          interruptedTurnAutoResumeGuard: budget, activeOwnerScopeKey,
          PROVIDER_GROUP_SWITCH_HOLD_MAX_MS: 180_000,
          releaseProviderGroupHeld: (id: string, hold: number) => coordinator.releaseProviderGroupSwitchHold(id, hold),
          discardProviderGroupHeld: () => {},
          log: noopLogger,
        });
        const dispatcher = createOrcaInterAgentDispatcher({
          planOrcaRosterNote: async () => null,
          createId: () => retainedReport,
          getSessionMeta: async () => ({ agentKind: 'claude-code' as const }),
          getSessionRowSnapshot: async () => ({ ...row, title: 'Orca task', userSendAt: null }),
          getLiveSession: () => live,
          shouldQueueNewTurn: (id, report) => coordinator.shouldQueueNewTurn(id, report),
          hasSendToSessionLock, withSendToSessionLock,
          buildCreateOptsForQueuedSession: async () => createOpts,
          enqueueQueuedMessage: (id, item) => { coordinator.enqueue(id, item); },
          reserveNextQueuedMessage: async () => false,
          sendToSessionInternal: async () => { throw new Error('Unexpected cold send'); },
          createDbMessage: createUserMessage,
          beginDirectTurnChangeSet: async () => {}, abortDirectTurnChangeSet: () => {},
          resolveWorkerSenderLabel: async (_id, label) => label, isSessionRunningError: () => false,
          directWorkerRecovery: {
            getInputAbortSignal: id => coordinator.getInputAbortSignal(id),
            rememberDirectWorkerInput: coordinator.rememberDirectWorkerInput.bind(coordinator),
            rememberDirectLeadReport: coordinator.rememberDirectLeadReport?.bind(coordinator),
          },
        });
        expect(live?.isTurnRunning()).toBe(false);
        failOriginal = true;
        if (orcaInput === 'report' || orcaInput === 'assignment') {
          expect(await dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
            targetSessionId: task, source: orcaInput === 'assignment' ? 'lead' : 'worker',
            rawContent: reportText, senderLabel: 'Orca fixture', workerId: 'worker', meta: { source: 'orca', context: 'hosted' },
          })).toMatchObject({ ok: true, mode: 'queued', clientId: retainedReport });
        } else {
          const sender = 'local-task';
          const meta = { id: task, agentKind: 'claude-code' as const, workDir: project, model: MODEL, agentDeviceId: shareRoute };
          const call = sharedAccountSessionTool(sender, {
            maker: {
              getSession: (id: string) => id === task ? live : id === sender
                ? { id, agentDeviceId: null, remoteHostId: null, getStatus: () => 'active' } : undefined,
              getSessionMeta: async () => meta,
            },
            getSessionRowSnapshot: async () => ({ ...row, title: 'Orca task', userSendAt: null }),
            buildCreateOptsForQueuedSession: async () => createOpts,
            inputCoordinator: coordinator, createId: () => retainedReport,
            persistUserTurnMessage: createUserMessage, agentHandoffPending: pending,
            readAutoReviewHistory: async () => [],
            captureSessionAgentRequest: async (_id: string, message: string) => ({ message, autoReviewUserText: { kind: 'agent-request' } }),
          });
          if (orcaInput.startsWith('plugin-')) {
            const run = createGhostAgentTurnRunner({
              readSessionMeta: async () => meta, admitLocalSession: async () => {},
              readPluginName: () => 'GitHub fixture', send: call.sendInternal, readLatestAssistant: async () => undefined,
              forkSessionAtMessage: async () => { throw new Error('Unexpected fork'); }, broadcastSessionCreated: () => {},
            });
            expect(await run({ ghostId: 'fixture-gh', ghostVersion: '1', sourceSessionId: task,
              mode: 'continue', prompt: reportText, persistedContent: reportText })).toMatchObject({ ok: true, disposition: 'queued' });
          } else {
            const receipt = await call(task, reportText);
            expect(receipt, receipt.message).toMatchObject({ ok: true, wake_kind: 'queued', queued_message_id: retainedReport });
          }
        }
        await vi.waitFor(() => expect(events.some(event => event.type === 'error')).toBe(true), { timeout: 30_000, interval: 20 });
        expect(sendToWorker).toHaveBeenCalledOnce();
        expect(groupHandling, 'the accepted Orca input must reach group failover').toBeDefined();
        await groupHandling;
        if (relocationError) throw relocationError;
        expect(binding?.memberKey).toBe(fixtureGroup.members[1].key);
        expect(row.agentDeviceId).toBe(otherDevice);
        expect(otherHost!.limitUsage().total).toBe(1);
        expect(readAccountBinding(`native:${active.id}`, 'anthropic')?.accountId).toBe(accounts[replacement]);
        await vi.waitFor(() => expect(perHandleEvents.get(active)?.some(event => event.type === 'done')).toBe(true),
          { timeout: 30_000, interval: 20 });
        expect(send).toHaveBeenCalledTimes(2);
        expect(send.mock.calls[0][3].persistUserMessage).toMatchObject({ clientId: retainedReport });
        expect(send.mock.calls[1][3].persistUserMessage?.content).toBe(CONTINUE_AFTER_ERROR_PROMPT);
        expect(history.filter(message => message.clientId === retainedReport)).toHaveLength(1);
        expect(sends).toBe(3);
        expect(waitForReset).not.toHaveBeenCalled();
        expect(normalAutoResume).not.toHaveBeenCalled();
        expect(fs.readFileSync(remaining, 'utf8')).toBe(marker);
        expect(observations.find(request => request.nativeId === active.id)?.body).toContain(assignmentReceipt);
        expect(sendToWorker).toHaveBeenCalledOnce();
        return;
      }
      if (reconnect) {
        if (liveQuota) {
          expect(host.limitUsage().total).toBe(1);
          expect(live?.isTurnRunning()).toBe(false);
        } else if (!reclaimAfterCapture && reopenQuotaInput !== 'unknown-send') {
          hostNow += 61_000;
          await vi.waitFor(() => expect(reclaimed).toBe(true), { timeout: 12_000, interval: 30 });
          expect(host.limitUsage().total).toBe(0);
        }
        expect(live?.getStatus()).toBe('active');
        if (!reclaimAfterCapture && reopenQuotaInput !== 'unknown-send') hostNow += 13 * 60 * 60_000;
        if (liveQuotaBoundary === 'runtime-quota') {
          failOriginal = true;
        } else if (liveQuotaBoundary === 'login-no-replacement' || relayLiveFailure === 'login') {
          if (liveQuotaBoundary === 'login-no-replacement') {
            poolCli.limited.add(accountDirectory('anthropic', accounts[replacement]));
          }
          poolCli.signedOut.add(originalDir);
          await updatePool('anthropic', value => ({ ...value, accounts: value.accounts.map(account => account.id === accounts[original]
            ? { ...account, reloginIdentity: 'previous@example.invalid' } : account) }));
        } else if (relayLiveFailure === 'removed') {
          await updatePool('anthropic', pool => ({ ...pool, accounts: pool.accounts.filter(account => account.id !== accounts[original]) }));
        } else if (relayLiveFailure === 'member') {
          relayHarness!.removeMember(otherDevice);
        } else if (pausedOriginal || relayLiveFailure === 'paused') {
          await updatePool('anthropic', value => ({ ...value, accounts: value.accounts.map(account => account.id === accounts[original]
            ? { ...account, paused: true } : account) }));
        } else {
          if (assignedWeekly || (reopenQuotaInput && reopenQuotaInput !== 'unknown-send' && reopenQuotaInput !== 'ordinary')) {
            poolCli.weeklyLimited.add(originalDir);
            if (reopenQuotaInput === 'no-replacement') {
              await updatePool('anthropic', pool => ({ ...pool, accounts: pool.accounts.filter(account => account.id === accounts[original]) }));
            }
          } else if (!ordinarySend && !reopenQuotaInput) poolCli.limited.add(originalDir);
        }
        if (relayLiveFailure && relayCold === 'other-device') {
          poolCli.weeklyLimited.add(accountDirectory('anthropic', accounts.b));
        }
        await refreshSubscriptionPool(relayLiveFailure ? donor : published, true);
        const clientId = randomUUID();
        const originalSession = live;
        if (inputBeforeOffer) originalSession?.onStatusChange(status => {
          if (status === 'closed' && live === originalSession) {
            live = undefined;
            coordinator.onSessionClosed(task, { wakeQueuedInput: true });
          }
        });
        const makerListeners = new Set<Parameters<Maker['on']>[0]>();
        const failureListeners = new Set<(error?: string, stopped?: true) => void>();
        const schedule = { id: 'fixture-schedule', runId: 'fixture-run' };
        let shareIsActive = true;
        let planModeEnabled = false;
        let permissionMode: 'default' | 'bypassPermissions' = 'bypassPermissions';
        let changedWhileCold = false;
        const changeColdSettings = async () => {
          const getRow = async () => ({ ...row, planModeEnabled, permissionMode });
          const query = { from: () => query, where: () => query, limit: async () => [await getRow()] };
          const db = { query: async () => [], drizzle: { select: () => query },
            tx: async () => { permissionMode = 'default'; return { updated: true }; },
          } as never;
          const ports = {
            maker: { getSession: () => live }, assertPermissionSettingsEditable: async () => {},
            markRemoteSettingPersistedInsideHandler() {}, log: noopLogger,
          };
          setCurrentDbClient(db, 'fixture-owner');
          try {
            if (reviewSetting === 'permission') {
              await commitSessionPermissionModeWith({
                ...ports, broadcastSessionPatched() {}, syncBotLinkedLanePermissions: async () => {}, onBotPermissionChanged() {},
              }, task, 'default');
            } else {
              await createSetSessionPlanMode({
                ...ports, persistSessionFields: async (_id, patch) => { planModeEnabled = patch.planModeEnabled === true; },
              })(task, true);
            }
          } finally {
            clearCurrentDbClient(db);
          }
          changedWhileCold = true;
        };
        const cancelledInput = new AbortController();
        const fireAbort = new AbortController();
        const accepted = createQueuedAcceptedCallbacks();
        const acceptQueuedInput = vi.fn(accepted.run);
        const oldSessionClosed = Promise.withResolvers<void>();
        const switchRequestQueued = Promise.withResolvers<void>();
        const prepareEntered = Promise.withResolvers<void>();
        const releasePrepare = Promise.withResolvers<void>();
        let preparations = 0;
        let boundaryPublished: boolean | undefined;
        const writeHandoff = vi.fn(async (_id: string, body: MessageWriteBody, options: MessageWriteOptions) =>
          writeSharedAccountBoundary(row, body, {
            ...options,
            beforePublish: async () => {
              await options.beforePublish?.();
              expect(row.sdkSessionId).toBe(active.id === '<pending>' ? null : active.id);
              expect(await pending.peek(task)).toBeNull();
            },
          }, {
            beforePublishTx: () => {
              if (publicationRace === 'deleted-before') row.status = 'deleted';
            },
            afterPublishTx: () => {
              if (publicationRace === 'archived-after') row.status = 'archived';
              if (publicationRace === 'native-after') row.sdkSessionId = 'newer-native';
              if (publicationRace === 'clear-after') {
                row.clearedAt = Date.now();
                row.sdkSessionId = null;
              }
              if (reviewEdge === 'boundary-published') service.noteUserAction(task);
            },
            settled: published => { boundaryPublished = published; },
          }));
        const retainGuardedProviderShareInvoke = vi.fn((shareId: string) => {
          expect(shareRoute).toBe('share:' + shareId);
          if (guardedRoute) {
            expect(guardedRoute.isLinkReady(sharePeer)).toBe(true);
            if (!guardedRoute.canCancelInvokeBeforeWrite?.(sharePeer)) return undefined;
          }
          if (reopenQuotaInput === 'daemon') return undefined;
          return pendingUpgrade?.retain() ?? (() => {});
        });
        const wiring = sharedAccountRegisterWiring({
          retainGuardedProviderShareInvoke,
          maker: {
            getSession: () => live,
            getSessionMeta: async () => ({ ...row, agentKind: 'claude-code', workDir: project }),
            closeSessionIfCurrent: async (current: Session) => {
              if (stopRecoveryAt === 'close-stopped') coordinator.stop(task);
              if (stopRecoveryAt === 'close-busy' || stopRecoveryAt === 'close-stopped') return 'busy';
              if (stopRecoveryAt === 'close-throws') throw new Error('fixture close failed');
              if (live !== current || !await current.closeIfIdle()) return 'busy';
              live = undefined;
              if (liveQuotaInput === 'report' && current === originalSession) {
                for (const label of ['first', 'second']) {
                  const id = `queue-${label}`;
                  const text = `${followUp} ${label}`;
                  coordinator.enqueue(task, {
                    ...input, clientId: id, text, persistedContent: text,
                    origin: label === 'first'
                      ? { kind: 'session', senderSessionId: 'source-task', displayText: text }
                      : { kind: 'scheduler', scheduleId: 'tail-schedule', scheduleName: 'Follow up' },
                    chatMessage: { ...input.chatMessage, clientId: id, content: text },
                  });
                }
              }
              if (stopRecoveryAt === 'schedule-aborted') {
                expect(coordinator.isSharedReconnectPending(task, schedule.runId)).toBe(true);
                fireAbort.abort();
              }
              if (stopRecoveryAt === 'cancelled') cancelledInput.abort();
              if (stopRecoveryAt === 'stopped-before-open' || liveQuotaBoundary === 'stop') coordinator.stop(task);
              if (liveQuotaBoundary === 'quota-reset') {
                poolCli.limited.delete(originalDir);
                await refreshSubscriptionPool(published, true);
              }
              if (stopRecoveryAt === 'stale' || reopenQuotaInput === 'paused' || reopenQuotaInput === 'revoked') shareIsActive = false;
              if (stopRecoveryAt === 'model-changed') service.noteUserAction(task);
              if (switchViaIpc) {
                oldSessionClosed.resolve();
                await switchRequestQueued.promise;
              }
              return 'closed';
            },
          },
          getSessionRuntimeControlSnapshot,
          findReceivedShare: () => shareIsActive ? { status: 'active' }
            : reopenQuotaInput === 'revoked' ? undefined : { status: reopenQuotaInput === 'paused' ? 'paused' : 'unknown' },
          inputCoordinator: {
            getInputAbortSignal: (id: string) => coordinator.getInputAbortSignal(id),
            runLiveQuotaRetry: (...args: Parameters<AgentInputCoordinator['runLiveQuotaRetry']>) => coordinator.runLiveQuotaRetry(...args),
            isSharedReconnectPending: (id: string) => coordinator.isSharedReconnectPending(id),
          },
          runTaskActionRequest: (start: () => unknown) => start(),
          assertTaskActionCurrent: async () => {},
          buildCreateOptsWithStderr: (opts: unknown) => opts,
          buildCreateOptsForQueuedSession: async () => input.createOpts,
          reconcileCreateOptsAgainstDb: async (_id: string, opts: StartSessionOptions & { agentDeviceId?: string }) => {
            opts.agentDeviceId = shareRoute;
            opts.providerId = published;
            opts.resumeSessionId = row.sdkSessionId ?? undefined;
          },
          providerGroupService: service,
          getProviderGroupGuestSwitch: () => guestSwitch,
          getSessionRowSnapshotStrict: async () => ({ ...row }),
          setSdkSessionId: id => { row.sdkSessionId = id; },
          listMessagesForAgentHandoff: async () => {
            await persistence.drainPersistQueue();
            return structuredClone(history);
          },
          createDbMessage: writeHandoff,
          agentSwitchDeps: {
            getSessionRow: async () => ({ ...row }),
            setPendingHandoff: (id: string, note: string, generation: number) => {
              pending.set(id, note, generation);
              if (reviewEdge === 'commit-cancel' && reviewCancellationCount++ === 0) {
                queueMicrotask(() => service.noteUserAction(task));
              }
            },
            readPendingHandoffGeneration: (id: string) => pending.readGeneration(id),
            log: noopLogger,
          },
          createSessionWithRuntimePlugins: async (opts: StartSessionOptions) => {
            if (stopRecoveryAt === 'startup') throw new Error('fixture replacement start failed');
            if (reviewSetting && !changedWhileCold) {
              expect(live).toBeUndefined();
              await changeColdSettings();
            }
            await open(opts.resumeSessionId);
            if (!live) throw new Error('missing replacement');
            if (stopRecoveryAt === 'send-throws') vi.spyOn(live, 'send').mockRejectedValueOnce(new Error('fixture replacement send failed'));
            if (stopRecoveryAt === 'unconfirmed') {
              vi.spyOn(active, 'send').mockImplementationOnce(async () => {
                coordinator.stop(task);
                throw new TurnDispatchUnconfirmedError('fixture dispatch confirmation lost');
              });
            }
            if (stopRecoveryAt === 'replacement-accepted-then-closed') {
              const replacement = live;
              vi.spyOn(replacement, 'send').mockImplementationOnce(async () => {
                await replacement.close();
                return { accepted: true };
              });
            }
            if (stopRecoveryAt === 'send-rejected') {
              vi.spyOn(live, 'send').mockResolvedValueOnce({ accepted: false, reason: 'provider-rejected-before-dispatch' });
            }
            if (stopRecoveryAt === 'send-stopped' || stopRecoveryAt === 'mode-changed' || stopRecoveryAt === 'mode-changed-with-stop'
              || stopRecoveryAt === 'replacement-closed' || stopRecoveryAt === 'replacement-runtime-closed') {
              const replacement = live;
              if (stopRecoveryAt === 'replacement-closed') {
                const closeHandle = active.close.bind(active);
                const closing = new Promise<void>(resolve => { releaseReplacementClose = resolve; });
                vi.spyOn(active, 'close').mockImplementationOnce(async options => {
                  await closing;
                  await closeHandle(options);
                });
              }
              const send = replacement.send.bind(replacement);
              vi.spyOn(replacement, 'send').mockImplementationOnce((message, options) =>
                send(message, {
                  ...options,
                  onAccepted: async signal => {
                    await options?.onAccepted?.(signal);
                    if (stopRecoveryAt === 'send-stopped') coordinator.stop(task);
                    else if (stopRecoveryAt === 'replacement-closed') void replacement.close();
                    else if (stopRecoveryAt === 'replacement-runtime-closed') {
                      replacement.onStatusChange(status => { if (status === 'closed') coordinator.onSessionClosed(task); });
                      await replacement.close();
                    } else planModeEnabled = true;
                  },
                }));
            }
            for (const listener of makerListeners) listener({ type: 'session:created', session: live });
            return live;
          },
        });
        let coordinator!: AgentInputCoordinator;
        let schedulerBridge: SchedulerQueueBridge | undefined;
        let recoveryFailure: string | undefined;
        const onSharedReconnectFailed = vi.fn((sessionId: string, runId: string, error: unknown, stopped?: true) => {
          expect([sessionId, runId]).toEqual([task, schedule.runId]);
          recoveryFailure = stopped ? undefined : (error as Error).message;
          for (const notify of failureListeners) notify(recoveryFailure, stopped);
        });
        const { sendToAgentAccepted } = sharedAccountSendTransaction({
          ...wiring,
          ...(inputBeforeOffer ? { isSessionRunningError } : {}),
          ...(roster ? { planOrcaRosterNote: roster.plan } : {}),
          captureSharedReconnectRecovery: process.env.CINDY_TEST_DISABLE_SHARED_RECONNECT === '1'
            ? undefined : wiring.captureSharedReconnectRecovery,
          getSession: () => live,
          ...(quotaInputStage === 'prepare' ? {
            prepareSendUserMessage: async (_id, message) => {
              if (reviewNew === 'prepare-failed') throw new Error('fixture input preparation failed');
              if (switchViaIpc && ++preparations === 1) {
                prepareEntered.resolve();
                await releasePrepare.promise;
              }
              await deliverBeforeQuotaReply();
              return message as never;
            },
          } : {}),
          readScheduledPermissions: async () => {
            if (planModeEnabled && stopRecoveryAt === 'mode-changed-with-stop') coordinator.stop(task);
            return { permissionMode: 'bypassPermissions', planModeEnabled };
          },
          readAutoReviewHistory: async () => [{ clientId: 'schedule-history', role: 'user', content: continuation, agentMeta: null }],
          reconcileCreateOptsWithDb: async (_id, opts) => {
            opts.agentDeviceId = shareRoute;
            opts.providerId = published;
            opts.resumeSessionId = row.sdkSessionId ?? undefined;
          },
          createDbMessage: createUserMessage,
          peekPendingHandoff: id => pending.peek(id),
          consumePendingHandoff: id => pending.consume(id),
          onSharedReconnectClaimed: (sessionId, reconnectClientId) => coordinator.markSharedReconnectPending(sessionId, reconnectClientId),
          onSharedReconnectFinished: (sessionId, reconnectClientId) => coordinator.clearSharedReconnectPending(sessionId, reconnectClientId),
          onSharedReconnectFailed: process.env.CINDY_TEST_DISABLE_SCHEDULER_RECONNECT_FAILURE === '1'
            ? undefined : onSharedReconnectFailed,
        });
        const send = vi.fn<AgentInputCoordinatorDeps['sendToAgent']>(async (...args) => {
          const [id, message, createOpts, options] = args;
          const reconnectRecovery = options.reconnectRecovery;
          const sendOpts = { ...options };
          if (stopRecoveryAt === 'cancelled' && reconnectRecovery) {
            sendOpts.reconnectRecovery = { ...reconnectRecovery, signal: AbortSignal.any([reconnectRecovery.signal, cancelledInput.signal]) };
          }
          if (inputAfterOffer && reconnectRecovery) {
            sendOpts.reconnectRecovery = { ...reconnectRecovery,
              setReopenQuotaOfferCaptured: captured => {
                reconnectRecovery.setReopenQuotaOfferCaptured?.(captured);
                if (captured && enqueueReopenTails) {
                  expect(coordinator.isSharedReconnectPending(task)).toBe(false);
                  expect(live).toBe(originalSession);
                  expect(originalSession?.hasStartedClosing()).toBe(false);
                  enqueueReopenTails();
                  if (orcaInputAfterOffer) {
                    expect(onAutomaticEnqueue).toHaveBeenCalledWith(task,
                      expect.objectContaining({ clientId: 'B', origin: expect.objectContaining({ kind: 'orca' }) }), true);
                  }
                  enqueueReopenTails = undefined;
                }
              },
            };
          }
          try {
            if (reclaimAfterCapture && !reclaimed) {
              expect(reconnectRecovery?.liveQuota?.session).toBe(live);
              hostNow += 61_000;
              await vi.waitFor(() => expect(reclaimed).toBe(true), { timeout: 12_000, interval: 30 });
              expect(live?.hasReclaimedSharedRun()).toBe(true);
              hostNow += 13 * 60 * 60_000;
            }
            const { outcome } = await withSendToSessionLock(id, () => sendToAgentAccepted(id, message, createOpts, sendOpts));
            await accepted.settle(id, options, outcome);
            return outcome;
          } catch (error) {
            await accepted.rollback(id, options.persistUserMessage?.clientId);
            throw error;
          }
        });
        const attemptAutomaticResume = vi.fn(() => null);
        const visibleErrors: string[] = [];
        const persistTerminalSendError = vi.fn();
        const onUndispatchedUserTurn = vi.fn();
        const onAutomaticEnqueue = vi.fn(wiring.onAutomaticEnqueue);
        coordinator = new AgentInputCoordinator({
          closeSessionForRebuild: async () => {},
          persistTerminalSendError,
          onUndispatchedUserTurn,
          onAutomaticEnqueue: inputBeforeQuotaReply || queuesDuringReopen ? onAutomaticEnqueue : undefined,
          beforeDispatchUserTurn: async () => {
            if (stopRecoveryAt === 'snapshot-deadline' && live !== originalSession) {
              throw new SnapshotOperationDeadlineError();
            }
          },
          isResumableTurnErrorCandidate: signals => signals.reason === 'scheduler-snapshot-preparation',
          onResumableTurnError: attemptAutomaticResume,
          sendToAgent: send, steerToAgent: async () => {}, abortSession: async () => {},
          getSchedulerRunSignal: (id, item) => schedulerBridge?.runSignalFor(id, item),
          onAcceptedQueuedMessage: async (id, item) => {
            await acceptQueuedInput(id, item);
            if (stopRecoveryAt === 'replacement-send-rejected' && item.clientId === clientId) {
              coordinator.enqueue(task, {
                ...input, clientId: 'queued-tail', text: followUp, persistedContent: followUp,
                chatMessage: { ...input.chatMessage, clientId: 'queued-tail', content: followUp },
                origin: { kind: 'session', senderSessionId: 'another-task', displayText: followUp },
              });
            }
          },
          touchUserSend: async () => {}, createUserMessage: vi.fn(),
          isTurnRunning: () => live?.isTurnRunning() ?? false, hasPendingInteraction: () => false,
          getAgentKind: () => 'claude-code', getSdkSessionId: async () => live?.sdkSessionId,
          getTurnGeneration: () => live?.getTurnGeneration() ?? null, getTurnSessionIdentity: () => live ?? null,
          emitProjection: projection => {
            if (relayLiveFailure && projection.error && !projection.autoResumePending) visibleErrors.push(projection.error);
          },
        }, () => {
          if ((!liveQuota && !reclaimAfterCapture && reopenQuotaInput !== 'unknown-send')
            || !live || live.hasReclaimedSharedRun() || !live.sdkSessionId) return undefined;
          const recovery = wiring.captureSharedReconnectRecovery?.(live);
          return recovery ? { session: live, nativeId: live.sdkSessionId, recovery } : undefined;
        });
        const dispatchText = quotaInputStage === 'upload'
          ? `${continuation} ${randomBytes(80 * 1024).toString('base64')}` : continuation;
        const input = {
          clientId, text: dispatchText, persistedContent: dispatchText, model: MODEL, effort: '',
          permissionMode: 'bypassPermissions' as const, workingDir: project,
          createOpts: { agentKind: 'claude-code' as const, workingDir: project, model: MODEL,
            permissionMode: 'bypassPermissions' as const, planMode: false },
          chatMessage: { clientId, role: 'user' as const, content: continuation, isStreaming: false, createdAt: new Date().toISOString() },
        };
        if (liveQuota || reopenQuotaInput === 'stop-before-write' || reopenQuotaInput === 'upgrade-stop' || queuesDuringReopen) orcaCoordinator = coordinator;
        if (queuesDuringReopen) enqueueReopenTails = includeReport => {
          for (const id of includeReport ? ['B', 'C'] : ['B']) {
            const text = `${followUp} ${id}`;
            const report = id === 'C' || reopenQuotaInput === 'orca-during-replacement-open' || orcaInputAfterOffer;
            coordinator.enqueue(task, {
              ...input, clientId: id, text, persistedContent: text,
              ...(report ? { origin: { kind: 'orca' as const, senderLabel: 'Worker', senderSessionId: 'fixture-worker' },
                orcaReportDelivery: { workerId: 'fixture-worker' } } : {}),
              chatMessage: { ...input.chatMessage, clientId: id, content: text },
            }, { manualUiSend: !report });
          }
          expect(coordinator.getProjection(task).pendingQueue.map(item => item.clientId)).toEqual(includeReport ? ['B', 'C'] : ['B']);
        };
        if (inputBeforeOffer) beforeOfferDelivery = () => enqueueReopenTails!();
        if (stopRecoveryAt === 'new-input') beforeOfferDelivery = () => {
          coordinator.setInteractionLock(task, 'fixture-delay-new-input', true);
          coordinator.enqueue(task, {
            ...input,
            clientId: 'new-input',
            text: 'Use the new instructions.',
            persistedContent: 'Use the new instructions.',
            chatMessage: { ...input.chatMessage, clientId: 'new-input', content: 'Use the new instructions.' },
          }, { manualUiSend: true });
        };
        if (relayLiveFailure) {
          expect(opens).toHaveLength(1);
          expect(relayHarness!.opens).toHaveLength(1);
          if (relayLiveCancel) onRelayLiveOffer = () => {
            onRelayLiveOffer = undefined;
            if (relayLiveCancel === 'stop') coordinator.stop(task);
            else {
              coordinator.setInteractionLock(task, 'hold-user-input', true);
              coordinator.enqueue(task, { ...input, clientId: 'new-input', text: followUp,
                persistedContent: followUp, chatMessage: { ...input.chatMessage, clientId: 'new-input', content: followUp },
              }, { manualUiSend: true });
            }
          };
          coordinator.enqueue(task, input, { manualUiSend: true });
          if (!relayLiveCancel) {
            for (const label of ['first', 'second']) {
              const id = `queue-${label}`;
              const text = `${followUp} ${label}`;
              coordinator.enqueue(task, { ...input, clientId: id, text, persistedContent: text,
                origin: label === 'first' ? { kind: 'session', senderSessionId: 'fixture-source', displayText: text }
                  : { kind: 'scheduler', scheduleId: 'fixture-tail', scheduleName: 'Fixture tail' },
                chatMessage: { ...input.chatMessage, clientId: id, content: text },
              });
            }
          }
          await vi.waitFor(() => expect(send).toHaveBeenCalled());
          const sent = send.mock.results[0].value;
          if (relayLiveCancel) {
            await sent.catch(() => undefined);
            expect(onRelayLiveOffer).toBeUndefined();
            expect(opens).toHaveLength(1);
            expect(oldRequestsWithContinuation()).toBe(0);
            expect(writeHandoff).not.toHaveBeenCalled();
            expect(switchRows).not.toContainEqual(expect.objectContaining({ stage: 'handoff', outcome: 'attempted' }));
            assertSafeSwitchLogs();
            return;
          }
          await expect(sent).resolves.toMatchObject({ dispatched: true });
          await vi.waitFor(() => expect(events.filter(event => event.type === 'done')).toHaveLength(4));
          const latestUserText = observations.map(({ body }) => {
            const users = (JSON.parse(body).messages as Array<{ role: string; content: unknown }>).filter(m => m.role === 'user');
            return contentText(users.at(-1)?.content);
          });
          expect(latestUserText.filter(text => text.trimEnd().endsWith(continuation))).toHaveLength(1);
          expect(latestUserText.flatMap(text => Array.from(
            text.matchAll(/Check that I can send a new message\. (first|second)/g), match => match[1],
          ))).toEqual(['first', 'second']);
          expect(oldRequestsWithContinuation()).toBe(0);
          expect(history.filter(message => message.clientId === clientId)).toHaveLength(1);
          expect(opens).toHaveLength(2);
          expect(opens[1]?.options.resumeSessionId).toBeUndefined();
          const sameDeviceLive = relayCold === 'same-device';
          expect(relayHarness!.opens).toHaveLength(sameDeviceLive ? 2 : 1);
          expect(readAccountBinding(`native:${active.id}`, 'anthropic')?.accountId).toBe(sameDeviceLive ? accounts.b : accounts.c);
          expect(coordinator.getProjection(task)).toMatchObject({ error: null, pendingQueue: [] });
          expect(events.filter(event => event.type === 'error')).toEqual([]);
          expect(visibleErrors).toEqual([]);
          const refusal = switchRows.find(log => log.role === 'host' && log.stage === 'rejection');
          expect(refusal).toBeDefined();
          expect(switchRows).toContainEqual(expect.objectContaining({
            role: 'visitor', stage: 'rejection', runRef: refusal!.runRef, reason: refusal!.reason,
          }));
          const startup = switchRows.find(log => log.role === 'host' && log.stage === 'startup');
          expect(startup).toMatchObject({
            outcome: 'started', target: sameDeviceLive ? 'same-device' : 'host-local',
            previousRunRef: refusal!.runRef, reason: refusal!.reason,
          });
          if (sameDeviceLive) expect(startup?.downstreamRunRef).toEqual(expect.any(String));
          else expect(startup).not.toHaveProperty('downstreamRunRef');
          expect(switchRows).toContainEqual(expect.objectContaining({
            role: 'visitor', stage: 'startup', outcome: 'started', runRef: startup!.runRef, reason: refusal!.reason,
          }));
          expect(switchRows).toContainEqual(expect.objectContaining({
            role: 'host', stage: 'terminal', outcome: 'completed', runRef: startup!.runRef,
          }));
          assertSafeSwitchLogs();
          return;
        }
        if (roster) rememberOrcaSessionRole(task, 'lead');
        if (reviewEdge === 'upload-cancel') {
          const ipc = new IpcHarness();
          registerSessionSetModelHandler(ipc, {
            isDeviceLinkInvoke: () => false,
            assertTrustedSender: () => {},
            apply: () => {
              coordinator.cancelLiveQuotaRecovery(task);
              service.noteUserAction(task);
            },
          });
          reviewModelSelection = () => ipc.invoke(MAKER_INVOKE.SET_MODEL, task, 'another-model', published);
        }

        if (liveQuota && switchViaIpc && quotaInputStage === 'call') {
          beforeQuotaReply = () => {
            prepareEntered.resolve();
            return releasePrepare.promise;
          };
        }
        if (quotaInvalidation) beforeQuotaReply = async () => {
          switch (quotaInvalidation) {
            case 'manual-input':
              coordinator.setInteractionLock(task, 'hold-manual-tail', true);
              coordinator.enqueue(task, { ...input, clientId: 'manual-tail', text: followUp, persistedContent: followUp,
                chatMessage: { ...input.chatMessage, clientId: 'manual-tail', content: followUp } }, { manualUiSend: true });
              break;
            case 'takeover':
              coordinator.cancelProviderGroupRecovery(task);
              break;
            case 'model': {
              const ipc = new IpcHarness();
              registerSessionSetModelHandler(ipc, {
                isDeviceLinkInvoke: () => false,
                assertTrustedSender: () => {},
                apply: () => service.noteUserAction(task),
              });
              await ipc.invoke(MAKER_INVOKE.SET_MODEL, task, 'another-model', published);
              break;
            }
            case 'credential':
            case 'provider-group':
              coordinator.cancelLiveQuotaRecovery(task);
              break;
            case 'archive':
            case 'delete':
              createSessionRuntimeCleanup({
                cancelDeferredQuietArchive: () => {},
                cancelPendingRemoteStart: id => {
                  coordinator.cancelLiveQuotaRecovery(id);
                  cancelPendingRemoteStart(id);
                },
                discardWorkingDirectoryRecovery: () => {},
                clearDeferredCredentialSelection: () => {},
                broadcastSessionRuntimeProjection: async () => {},
                log: noopLogger,
              })(task);
              break;
            case 'runtime-generation':
              recordUserSessionRuntimeMutation(task, { preserveEffective: true });
              break;
          }
        };
        if (inputBeforeQuotaReply) beforeQuotaReply = () => {
          if (inputBeforeQuotaReply === 'stop') {
            coordinator.stop(task);
            service.noteUserAction(task);
            return;
          }
          for (const [index, kind] of [inputBeforeQuotaReply, inputBeforeQuotaReply === 'scheduler' ? 'session' : 'scheduler'].entries()) {
            const label = index === 0 ? 'first' : 'second';
            const clientId = `queue-${label}`;
            const text = `${followUp} ${label}`;
            const origin = kind === 'report'
              ? { kind: 'orca' as const, senderLabel: 'Worker', senderSessionId: 'worker-task', displayText: text }
              : kind === 'session'
                ? { kind: 'session' as const, senderSessionId: 'source-task', displayText: text }
                : kind === 'scheduler'
                  ? { kind: 'scheduler' as const, scheduleId: 'tail-schedule', scheduleName: 'Follow up' }
                  : undefined;
            coordinator.enqueue(task, {
              ...input, clientId, text, persistedContent: text, origin,
              ...(kind === 'plugin' ? { sourcePlugin: { pluginId: 'fixture-plugin' } } : {}),
              chatMessage: { ...input.chatMessage, clientId, content: text },
            });
          }
        };
        if (reopenQuotaInput) {
          const report = reopenQuotaInput === 'report' || reopenQuotaInput === 'ui-during-orca-replacement-open'
            || inputBeforeOffer || reclaimAfterCapture;
          coordinator.enqueue(task, report ? { ...input,
            origin: { kind: 'orca', senderLabel: 'Orca fixture' },
            orcaReportDelivery: { workerId: 'fixture-worker' },
          } : input, { manualUiSend: !report });
          if (queuesDuringReopen) {
            const originalSendIndex = () => send.mock.calls.findIndex(([, , , options]) => options.persistUserMessage?.clientId === clientId);
            await vi.waitFor(() => expect(originalSendIndex()).toBeGreaterThanOrEqual(0));
            const first = send.mock.results[originalSendIndex()].value;
            if (inputBeforeOffer) {
              await expect(first).rejects.toMatchObject({ name: 'AbortError' });
              await vi.waitFor(() => expect(onUndispatchedUserTurn).toHaveBeenCalledWith(
                task, expect.objectContaining({ clientId }), 'cancelled'));
              await vi.waitFor(() => {
                const projection = coordinator.getProjection(task);
                expect(projection.recovery?.kind).toBe('queue-head');
                expect(projection.pendingQueue.map(item => item.clientId)).toEqual(['B']);
                expect(projection.error).toContain('SUBSCRIPTION_ACCOUNT_LIMITED');
              });
              expect(beforeOfferDelivery).toBeUndefined();
              expect(switchRows.filter(row => row.stage === 'credential' && row.outcome === 'issued')).toHaveLength(1);
              expect(switchRows.filter(row => row.stage === 'credential' && row.outcome === 'received')).toHaveLength(1);
              expect(publishGuestOffer).not.toHaveBeenCalled();
              expect(guestSwitch.hasOffer(task)).toBe(false);
              expect(opens.map(o => [o.options.resumeSessionId === oldNative, Boolean(o.groupSwitchToken)]))
                .toEqual([[false, false], [true, false], [true, false]]);
              expect(sends).toBe(1);
              expect(continuationInputRequests()).toHaveLength(0);
              expect(history.filter(message => message.clientId === clientId)).toHaveLength(1);
              return;
            }
            if (stopDuringOpen) {
              await expect(first).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LIMITED');
              expect(onUndispatchedUserTurn).toHaveBeenCalledWith(task, expect.objectContaining({ clientId }), 'cancelled');
              expect(opens).toHaveLength(3);
              expect(sends).toBe(1);
              expect(continuationInputRequests()).toHaveLength(0);
              expect(coordinator.getProjection(task).pendingQueue).toEqual([]);
              return;
            }
            if (losesReplacementReceipt) {
              await expect(first).rejects.toMatchObject({ name: 'TurnDispatchUnconfirmedError' });
              if (hideReplacementDone) await vi.waitFor(() => expect(coordinator.getProjection(task).recovery).toMatchObject({ kind: 'active-turn' }));
              const projection = coordinator.getProjection(task);
              if (hideReplacementDone) {
                expect(events.filter(event => event.type === 'done')).toHaveLength(1);
                expect(projection.error).toBe('The remote computer may have received this message.');
                expect(projection.queuePaused).toBe(false);
                expect(projection.pendingQueue.map(item => item.clientId)).toEqual(['B']);
                expect(send).toHaveBeenCalledOnce();
                expect(recoverySendInputs).toHaveLength(1);
                expect(continuationInputRequests()).toHaveLength(1);
                expect(history.filter(message => message.clientId === clientId)).toHaveLength(1);
                return;
              }
              expect(events.filter(event => event.type === 'done').length).toBeGreaterThanOrEqual(2);
            } else {
              await expect(first).resolves.toMatchObject({ dispatched: true });
              if (reopenQuotaInput === 'inputs-before-replacement-write') {
                expect(onAutomaticEnqueue).toHaveBeenCalledWith(task, expect.objectContaining({ clientId: 'C' }), true);
              }
            }
            const executionOrder = reopenQuotaInput === 'inputs-before-replacement-write' ? ['A', 'B', 'C'] : ['A', 'B'];
            await vi.waitFor(() => {
              const inputs = observations.map(request => contentText(lastUserContent(request))).flatMap(text => {
                if (text.includes(continuation)) return ['A'];
                return ['B', 'C'].filter(id => text.includes(`${followUp} ${id}`));
              });
              expect(inputs).toEqual(executionOrder);
              expect(coordinator.getProjection(task).pendingQueue).toEqual([]);
              expect(live?.isTurnRunning()).toBe(false);
            }, { timeout: 20_000 });
            if (losesReplacementReceipt) {
              expect(send.mock.calls.filter(([, , , options]) => options.persistUserMessage?.clientId === clientId)).toHaveLength(1);
            } else {
              expect(send).toHaveBeenCalledTimes(executionOrder.includes('C') ? 3 : 2);
            }
            expect(recoverySendInputs).toHaveLength(1);
            if (inputAfterOffer) {
              expect(enqueueReopenTails).toBeUndefined();
              expect(opens.map(o => [o.options.resumeSessionId === oldNative, Boolean(o.groupSwitchToken)]))
                .toEqual([[false, false], [true, false], [false, true]]);
            }
            expect(oldRequestsWithContinuation()).toBe(0);
            expect(starts.at(-1)?.[NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe(accountDirectory('anthropic', accounts[replacement]));
            expect(history.filter(message => message.clientId === clientId)).toHaveLength(1);
            expect(history.filter(message => ['B', 'C'].includes(message.clientId)).map(message => message.clientId))
              .toEqual(executionOrder.filter(id => id !== 'A'));
            return;
          }
          await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
          if (blocksGuardedWrite || ['no-replacement', 'paused', 'revoked', 'daemon', 'offer-near-expiry'].includes(reopenQuotaInput)) {
            await expect(send.mock.results[0].value).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LIMITED');
            expect(opens).toHaveLength(2);
            expect(opens.at(-1)?.options.resumeSessionId).toBe(oldNative);
            expect(oldRequestsWithContinuation()).toBe(0);
            expect(writeHandoff).not.toHaveBeenCalled();
            expect(sends).toBe(1);
            if (reopenQuotaInput === 'daemon' || blocksGuardedWrite) {
              expect(live).toBe(originalSession);
              expect(retainGuardedProviderShareInvoke).toHaveBeenCalledExactlyOnceWith(shareRoute.slice('share:'.length));
            }
            return;
          }
          if (reopenQuotaInput === 'daemon-before-write' || reopenQuotaInput === 'stop-before-write'
            || reopenQuotaInput === 'expired-in-flight-no-account' || reopenQuotaInput === 'upgrade-stop'
            || reopenQuotaInput === 'upgrade-error') {
            await expect(send.mock.results[0].value).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LIMITED');
            expect(opens).toHaveLength(3);
            expect(observations.filter(request => request.body.includes(continuation))).toHaveLength(0);
            expect(sends).toBe(1);
            expect(history.filter(message => message.clientId === clientId)).toHaveLength(1);
            expect(row.agentDeviceId).toBe(shareRoute);
            expect(send).toHaveBeenCalledOnce();
            if (reopenQuotaInput === 'upgrade-stop') expect(switchHeldAfterStop).toBe(false);
            await pendingUpgrade?.expectUpgrade();
            return;
          }
          if (reopenQuotaInput === 'upgrade-without-result') {
            const settled = vi.fn();
            void send.mock.results[0].value.then(settled, settled);
            await vi.waitFor(() => {
              expect(replacementInvokeAcknowledged).toHaveBeenCalledOnce();
              expect(replacementResultWithheld).toHaveBeenCalled();
            });
            await pendingUpgrade!.expectUpgrade();
            await vi.waitFor(() => expect(continuationInputRequests()).toHaveLength(1));
            expect(oldRequestsWithContinuation()).toBe(0);
            expect(sends).toBe(2);
            expect(history.filter(message => message.clientId === clientId)).toHaveLength(1);
            expect(settled).not.toHaveBeenCalled();
            return;
          }
          if (reopenQuotaInput === 'replacement-unknown' || reopenQuotaInput === 'expired-in-flight'
            || reopenQuotaInput === 'offer-expires-after-write' || reopenQuotaInput === 'upgrade-send') {
            if (reopenQuotaInput === 'replacement-unknown') {
              await expect(send.mock.results[0].value).rejects.toMatchObject({ name: 'TurnDispatchUnconfirmedError' });
            } else {
              await expect(send.mock.results[0].value).resolves.toMatchObject({ dispatched: true });
              await vi.waitFor(() => expect(coordinator.getProjection(task)).toMatchObject({ error: null, pendingQueue: [] }));
              if (reopenQuotaInput === 'expired-in-flight') {
                expect(switchRows).not.toContainEqual(expect.objectContaining({ role: 'host', stage: 'redemption', outcome: 'accepted' }));
              }
            }
            expect(opens).toHaveLength(3);
            expect(opens.at(-1)?.options.resumeSessionId).toBeUndefined();
            await vi.waitFor(() => expect(continuationInputRequests()).toHaveLength(1));
            expect(oldRequestsWithContinuation()).toBe(0);
            expect(sends).toBe(2);
            expect(history.filter(message => message.clientId === clientId)).toHaveLength(1);
            expect(row.agentDeviceId).toBe(shareRoute);
            await pendingUpgrade?.expectUpgrade();
            if (reopenQuotaInput === 'offer-expires-after-write') {
              expect(host.limitUsage().total).toBe(1);
              expect(live?.sdkSessionId).toBeTruthy();
              await live?.close();
              await vi.waitFor(() => expect(host.limitUsage().total).toBe(0));
            }
            return;
          }
          if (reopenQuotaInput === 'unknown-send') {
            await expect(send.mock.results[0].value).rejects.toMatchObject({ name: 'TurnDispatchUnconfirmedError' });
            expect(opens).toHaveLength(1);
            expect(oldRequestsWithContinuation()).toBe(1);
            expect(writeHandoff).not.toHaveBeenCalled();
            expect(history.filter(message => message.clientId === clientId)).toHaveLength(1);
            expect(sends).toBe(2);
            return;
          }
          await expect(send.mock.results[0].value).resolves.toMatchObject({ dispatched: true });
          await vi.waitFor(() => expect(coordinator.getProjection(task)).toMatchObject({ error: null, pendingQueue: [] }));
          expect(send.mock.calls[0][3].reconnectRecovery?.reopenQuota).toBe(true);
          if (reclaimAfterCapture) {
            expect(retainGuardedProviderShareInvoke).toHaveBeenCalledExactlyOnceWith(shareRoute.slice('share:'.length));
            await pendingUpgrade!.expectUpgrade();
            await vi.waitFor(() => expect(continuationInputRequests()).toHaveLength(1));
            expect(history.filter(message => message.clientId === clientId)).toHaveLength(1);
          }
          if (reopenQuotaInput === 'ordinary') {
            await vi.waitFor(() => expect(oldRequestsWithContinuation()).toBeGreaterThan(0));
            expect(opens).toHaveLength(2);
            expect(opens.at(-1)?.options.resumeSessionId).toBe(oldNative);
            expect(opens.at(-1)?.groupSwitchToken).toBeUndefined();
            expect(writeHandoff).not.toHaveBeenCalled();
            expect(history.filter(message => message.clientId === clientId)).toHaveLength(1);
            expect(sends).toBe(2);
            return;
          }
        } else if (failure === 'scheduled-reconnect' || liveQuotaInput === 'scheduler') {
          const modes = { permissionMode: 'bypassPermissions' as const, planModeEnabled: false };
          const getSessionRowSnapshot: SchedulerRunnerRuntime['getSessionRowSnapshot'] = async () => ({
            ...modes, status: 'active', agentKind: row.agentKind, model: row.model, sdkSessionId: row.sdkSessionId,
            providerId: row.providerId, agentDeviceId: row.agentDeviceId, remoteHostId: null,
            title: null, userSendAt: null, workingDir: project, workspaceKind: 'project',
          });
          const bridge = schedulerBridge = createSchedulerQueueBridge({
            coordinator, isSessionBusy: () => coordinator.shouldQueueNewTurn(task),
            getSessionMeta: async () => ({ ...row, agentKind: 'claude-code' as const, workDir: project }),
            getSessionRowSnapshot, createId: () => clientId, discardWatchers: new Map(), preparations: new Map(),
            enqueue: async req => {
              accepted.register(req.clientId, () => req.onAccepted({ permissionMode: modes.permissionMode, planMode: false }), req.onAcceptedRollback);
              coordinator.enqueue(req.targetSessionId, {
                ...input, text: req.message, persistedContent: req.persistedContent, origin: req.origin,
              }, { manualUiSend: req.manualUiSend });
            },
          });
          const markResult = vi.fn();
          const turnActive = vi.fn();
          const runner = new MakerScheduleRunner({
            maker: {
              getSession: () => live,
              getSessionMeta: async () => ({ ...row, agentKind: 'claude-code', workDir: project }),
              isSessionAlive: () => true,
              createSession: async () => originalSession,
              closeSession: async () => {},
              getCapabilities: () => ({ availableModels: [] }),
              on: (listener: Parameters<Maker['on']>[0]) => {
                makerListeners.add(listener);
                return () => makerListeners.delete(listener);
              },
            } as unknown as Maker,
            getDb: () => ({}) as never, notifier: { notify: async () => {} }, logger: noopLogger,
            schedulerQueue: {
              ...bridge,
              isSharedReconnectPending: (id, runId) => coordinator.isSharedReconnectPending(id, runId),
              onAutoResumeFailed: (_id, _runId, listener) => {
                failureListeners.add(listener);
                return () => failureListeners.delete(listener);
              },
            },
          }, {
            shouldApplyExclusiveProviderRerouteLive: () => false,
            terminalErrorText,
            remotePiNotFoundHint: vi.fn(),
            describeAgentDevice: () => null,
            createMessage: vi.fn(), rewindPersistedUserMessageAfterClear: vi.fn(),
            getLocalCodexRuntime: sessionId => getSessionRuntimeStartOverride(sessionId, 'codex'),
            getSessionRowSnapshot, getSessionFsSnapshot: async () => ({ ...modes, planModeEnabled, workingDir: project, remoteHostId: null }),
            touchUserSendInDb: vi.fn(async () => {}), wireSessionToIpc: vi.fn(),
            isSessionInTurn: () => live?.isTurnRunning() ?? false,
            noteSilentStopUserSend: () => {}, onSilentStopSettled: () => () => {},
            agentHandoffPending: pending, resolveWorkingDir: vi.fn(),
            releaseWorktree: vi.fn(), isManagedScheduledTarget: () => false,
            restoreScheduledTarget: vi.fn(),
          });
          expect(bridge.isSessionBusy(task)).toBe(false);
          let settled: { resultText?: string; skipped?: boolean; error?: unknown } | undefined;
          const run = runner.fire({
            id: schedule.id, name: 'Fixture', prompt: continuation, targetSessionId: task,
            source: 'user', kind: 'cron', cronExpr: '* * * * *', timezone: 'UTC', recurring: true,
            manual: false, agentKind: 'claude-code', workspaceKind: 'project', workingDir: project,
            useWorktree: false, notify: { desktop: false, feishu: false }, status: 'active',
            createdAt: Date.now(), updatedAt: Date.now(),
          }, {
            runId: schedule.runId, firedAt: Date.now(), signal: fireAbort.signal,
            onRunnerNotified: markResult, onTurnActive: turnActive,
          }).then(result => { settled = result; }, error => { settled = { error }; });
          try {
            await vi.waitFor(() => expect(settled, 'runner must settle without a watchdog').toBeDefined(), { timeout: 10_000 });
            expect(turnActive).toHaveBeenCalledExactlyOnceWith(task);
            expect(makerListeners.size).toBe(0);
            if (stopRecoveryAt === 'schedule-aborted') {
              await send.mock.results[0].value.catch(() => undefined);
              expect(opens.filter(open => open.groupSwitchToken), 'replacement open after scheduler abort').toHaveLength(0);
              expect(opens).toHaveLength(2);
              expect(order).not.toContain('token');
              expect(guestSwitch.hasOffer(task)).toBe(false);
              expect(await pending.peek(task)).toBeNull();
              expect(live).toBeUndefined();
              expect(row.sdkSessionId).toBe(oldNative);
              expect(readAccountBinding(`task:${hostTask}`, 'anthropic')?.accountId).toBe(accounts[original]);
              expect(settled?.error).toMatchObject({ message: 'queued heartbeat aborted by schedule pause/delete' });
              expect(markResult).toHaveBeenCalledExactlyOnceWith('failure');
              expect(onSharedReconnectFailed).not.toHaveBeenCalled();
              await vi.waitFor(() => expect(bridge.isPromptTracked(task, clientId)).toBe(false));
              expect(coordinator.getProjection(task).error).toBeNull();
              expect(persistTerminalSendError).not.toHaveBeenCalled();
              expect(sends).toBe(1);
              expect(history.filter(message => message.clientId === clientId)).toHaveLength(1);
              return;
            }
            if (stopRecoveryAt) {
              if (stopRecoveryAt === 'send-stopped' || stopRecoveryAt === 'stopped-before-open' || stopRecoveryAt === 'close-stopped'
                || stopRecoveryAt === 'mode-changed' || stopRecoveryAt === 'mode-changed-with-stop') {
                expect(settled).toMatchObject(stopRecoveryAt === 'mode-changed' ? { deferred: true } : { skipped: true });
                expect(markResult).not.toHaveBeenCalled();
                expect(recoveryFailure).toBeUndefined();
              } else {
                expect(markResult).toHaveBeenCalledExactlyOnceWith('failure');
                const expectedError = stopRecoveryAt === 'unconfirmed'
                  ? 'fixture dispatch confirmation lost'
                  : stopRecoveryAt === 'snapshot-deadline' ? 'Snapshot operation deadline exceeded'
                    : stopRecoveryAt === 'replacement-accepted-then-closed' ? 'Replacement session ended after dispatch'
                      : 'SUBSCRIPTION_ACCOUNT_LIMITED';
                expect(recoveryFailure).toContain(expectedError);
                expect(settled?.error).toMatchObject({ message: expect.stringContaining(expectedError) });
              }
              expect(fs.existsSync(remaining)).toBe(false);
              if (stopRecoveryAt === 'snapshot-deadline') {
                await vi.waitFor(() => expect(coordinator.getProjection(task).error).toContain('Snapshot operation deadline exceeded'));
              }
              expect(attemptAutomaticResume).not.toHaveBeenCalled();
              expect(sends).toBe(1);
              expect(history.filter(message => message.clientId === clientId)).toHaveLength(1);
              return;
            }
            if (settled?.error) throw settled.error;
            expect(markResult).toHaveBeenCalledExactlyOnceWith('success');
            expect(settled?.resultText).toBe('Remaining step completed.');
          } finally {
            fireAbort.abort();
            await run;
          }
        } else if (switchViaIpc) {
          const ipc = new IpcHarness();
          const engineOnly = stopRecoveryAt === 'engine-changed';
          const selectedEngine = engineOnly ? 'codex' : 'claude-code';
          const selectedModel = engineOnly ? 'gpt-5.5' : MODEL;
          const selectedDevice = engineOnly ? undefined : 'another-computer';
          const pendingSwitches = createPendingAgentSwitchRegistry();
          const selectionError = engineOnly
            ? '[MODEL_SELECTION_UNAVAILABLE] Target no longer offers the selected model'
            : '[REMOTE_AGENT_DEVICE_UNREACHABLE] Target computer is offline';
          const switchDeps: MakerSessionAgentSwitchHandlerDeps = {
            assertAgentDeviceRouteUsable: async () => {
              if (rejectIpcSelection) {
                expect(isSendToSessionLockHeldByCurrentCall(task)).toBe(true);
                throw new Error(selectionError);
              }
            },
            withSessionLock: withSendToSessionLock,
            cancelPendingRemoteStart,
            withCloseSuppressed: async (_id, run) => run(),
            pendingSwitches,
            getSessionRow: async () => ({ ...row }),
            getLiveSession: () => live,
            closeSession: async () => { await live?.close(); live = undefined; },
            listMessagesForHandoff: async () => structuredClone(history),
            applyAgentSwitchToDb: async (_id, patch) => { Object.assign(row, patch); },
            setSessionProvider() {},
            insertBoundaryMessage: async () => randomUUID(),
            applyResumeFallbackAtomically: async () => { throw new Error('Unexpected resume fallback'); },
            bootstrapSwitchedSession: async () => { throw new Error('Selection is applied before the next send opens'); },
            setPendingHandoff: (id, note, generation) => pending.set(id, note, generation),
            readPendingHandoffGeneration: id => pending.readGeneration(id),
            log: noopLogger,
          };
          registerMakerSessionAgentSwitchHandler(ipc, switchDeps, (_event, id) => service.noteUserAction(id));
          coordinator.enqueue(task, input, { manualUiSend: true });
          await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
          const sent = Promise.allSettled([send.mock.results[0].value]);
          await (liveQuota ? prepareEntered.promise : oldSessionClosed.promise);
          expect(isSendToSessionLockHeldByCurrentCall(task)).toBe(false);
          const selected = ipc.invoke(MAKER_INVOKE.SWITCH_SESSION_AGENT,
            task, selectedEngine, selectedModel, 'fixture-selected-provider', undefined, undefined,
            selectedDevice === undefined ? undefined : { agentDeviceId: selectedDevice });
          switchRequestQueued.resolve();
          releasePrepare.resolve();
          const selection = rejectIpcSelection
            ? expect(selected).rejects.toThrow(selectionError)
            : expect(selected).resolves.toMatchObject({ deferred: true });
          const [originalSend] = await sent;
          await selection;
          const staleReplacements = opens.filter(open => open.groupSwitchToken);
          if (quotaInputStage === 'prepare' && staleReplacements.length) {
            expect(originalSend).toMatchObject({ status: 'fulfilled', value: { dispatched: true } });
            await vi.waitFor(() => {
              expect(observations.some(request => request.nativeId !== oldNative && request.body.includes(continuation))).toBe(true);
            }, { timeout: 10_000 });
          }
          expect(staleReplacements, 'old route opened after the user chose a new engine or computer').toHaveLength(0);
          expect(sends).toBe(liveQuota ? 2 : 1);
          expect(history.filter(message => message.clientId === clientId)).toHaveLength(1);
          expect(guestSwitch.hasOffer(task)).toBe(false);
          expect(await pending.peek(task)).toBeNull();
          if (liveQuota) {
            expect(opens).toHaveLength(1);
            expect(oldRequestsWithContinuation()).toBe(0);
            expect(writeHandoff).not.toHaveBeenCalled();
            return;
          }
          if (rejectIpcSelection) {
            const originalError = expect.stringContaining('[SUBSCRIPTION_ACCOUNT_LIMITED]');
            expect(originalSend).toMatchObject({ status: 'rejected', reason: { message: originalError } });
            await vi.waitFor(() => expect(coordinator.getProjection(task).error).toEqual(originalError));
            expect(persistTerminalSendError).toHaveBeenCalledExactlyOnceWith(task, originalError);
            expect(pendingSwitches.get(task)).toBeUndefined();
            expect(row).toMatchObject({ agentKind: 'cc', agentDeviceId: shareRoute, sdkSessionId: oldNative });
            expect(coordinator.hasQueuedItemWhere(task, item => item.clientId === clientId)).toBe(false);
            expect(hasSendToSessionLock(task)).toBe(false);
            poolCli.limited.delete(originalDir);
            await refreshSubscriptionPool(published, true);
            const nextClientId = randomUUID();
            coordinator.enqueue(task, {
              ...input, clientId: nextClientId, text: followUp, persistedContent: followUp,
              chatMessage: { ...input.chatMessage, clientId: nextClientId, content: followUp },
            }, { manualUiSend: true });
            await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
            await expect(send.mock.results[1].value).resolves.toMatchObject({ dispatched: true });
            await vi.waitFor(() => expect(events.filter(event => event.type === 'done')).toHaveLength(2), { timeout: 30_000 });
            await persistence.drainPersistQueue();
            expect(history.filter(message => message.clientId === nextClientId)).toHaveLength(1);
            expect(history.some(message => message.role === 'assistant' && contentText(message.content).includes(followUpReply))).toBe(true);
            expect(sends).toBe(2);
            expect(hasSendToSessionLock(task)).toBe(false);
            return;
          }
          expect(pendingSwitches.get(task)).toMatchObject({ targetAgentKind: selectedEngine, model: selectedModel });
          expect(pendingSwitches.get(task)?.targetAgentDeviceId).toBe(selectedDevice);
          await withSendToSessionLock(task, () => applyPendingAgentSwitchIfIdle(switchDeps, task));
          expect(row).toMatchObject({
            agentKind: engineOnly ? 'codex' : 'cc', model: selectedModel,
            agentDeviceId: selectedDevice ?? shareRoute, providerId: 'fixture-selected-provider',
          });
          expect(pendingSwitches.get(task)).toBeUndefined();
          return;
        } else if (liveQuotaInput === 'report') {
          let later: Promise<{ ok?: boolean; wake_kind?: string }> | undefined;
          if (reviewNew === 'direct-fifo') {
            const laterId = 'review-fifo-later';
            const sendLater = sharedAccountSessionTool('local-sender', {
              maker: {
                getSession: (id: string) => id === task ? live : id === 'local-sender'
                  ? { id, agentDeviceId: null, remoteHostId: null, getStatus: () => 'active' } : undefined,
                getSessionMeta: async (id: string) => ({ id, agentKind: 'claude-code', workDir: project, model: MODEL }),
              },
              getSessionRowSnapshot: async () => ({ ...row, status: 'active', title: 'Target', userSendAt: null }),
              buildCreateOptsForQueuedSession: async () => input.createOpts,
              inputCoordinator: coordinator,
              createId: () => laterId,
              persistUserTurnMessage: createUserMessage, agentHandoffPending: pending,
              readAutoReviewHistory: async () => [],
            });
            beforeQuotaReply = async () => {
              const oldLock = sendToSessionLocks.get(task);
              expect(oldLock).toBeDefined();
              later = unrelatedSenderContext.runInAsyncScope(() => sendLater(task, `${followUp} mcp-lock-waiter`));
              await vi.waitFor(() => expect(sendToSessionLocks.get(task)).not.toBe(oldLock));
            };
          }
          const dispatcher = createOrcaInterAgentDispatcher({
            createId: () => clientId,
            planOrcaRosterNote: roster?.plan ?? (async () => null),
            getSessionMeta: async () => ({ agentKind: 'claude-code' as const }),
            getSessionRowSnapshot: async () => ({ ...row, title: 'Lead', userSendAt: null }),
            getLiveSession: () => live,
            shouldQueueNewTurn: (id, report) => coordinator.shouldQueueNewTurn(id, report),
            hasSendToSessionLock, withSendToSessionLock,
            buildCreateOptsForQueuedSession: async () => input.createOpts,
            enqueueQueuedMessage: (id, queued, onQueueOwned) => { coordinator.enqueue(id, queued); onQueueOwned?.(); },
            reserveNextQueuedMessage: async () => false,
            sendToSessionInternal: async () => { throw new Error('Unexpected fallback to send_to_session'); },
            createDbMessage: createUserMessage,
            peekPendingHandoff: id => pending.peek(id),
            consumePendingHandoff: id => pending.consume(id),
            beginDirectTurnChangeSet: async () => {}, abortDirectTurnChangeSet: () => {},
            resolveWorkerSenderLabel: async (_id, label) => label, isSessionRunningError: () => false,
          });
          const result = await dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
            targetSessionId: task, source: 'worker', workerId: 'worker', rawContent: continuation,
            senderLabel: 'Worker fixture', meta: { source: 'orca', context: 'hosted' },
          });
          expect(result, JSON.stringify(result)).toMatchObject({ ok: true, mode: 'queued', clientId });
          if (quotaInvalidation === 'takeover') {
            await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
            await expect(send.mock.results[0].value).rejects.toBeDefined();
            expect(opens).toHaveLength(1);
            return;
          }
          if (reviewNew === 'direct-fifo') {
            await vi.waitFor(() => expect(later).toBeDefined());
            expect(await later).toMatchObject({ ok: true, wake_kind: 'queued' });
            await vi.waitFor(() => expect(events.filter(event => event.type === 'done')).toHaveLength(5),
              { timeout: 15_000 });
            await persistence.drainPersistQueue();
            const observedInputs = observations.map(({ body }) => {
              const users = (JSON.parse(body).messages as Array<{ role: string; content: unknown }>).filter(m => m.role === 'user');
              return contentText(users.at(-1)?.content);
            });
            const reportIndex = observedInputs.findIndex(text => text.includes(continuation));
            const tails = observedInputs.filter(text => text.includes(followUp));
            expect(reportIndex).toBeGreaterThanOrEqual(0);
            expect(observedInputs.indexOf(tails[0])).toBeGreaterThan(reportIndex);
            expect(tails.map(text => text.match(/Check that I can send a new message\. (mcp-lock-waiter|first|second)/)?.[1]))
              .toEqual(['mcp-lock-waiter', 'first', 'second']);
            const inputIds = [clientId, 'review-fifo-later', 'queue-first', 'queue-second'];
            expect(history.filter(message => inputIds.includes(message.clientId)).map(message => message.clientId)).toEqual(inputIds);
            expect(sends).toBe(6);
            return;
          }
        } else if (failure === 'session-reconnect' || liveQuotaInput === 'session' || liveQuotaInput === 'plugin') {
          const sendTool = sharedAccountSessionTool('local-sender', {
            maker: {
              getSession: (id: string) => id === task ? live : id === 'local-sender'
                ? { id, agentDeviceId: null, remoteHostId: null, getStatus: () => 'active' } : undefined,
              getSessionMeta: async (id: string) => ({ id, agentKind: 'claude-code', workDir: project, model: MODEL }),
            },
            getSessionRowSnapshot: async () => ({ ...row, status: 'active', title: 'Target', userSendAt: null }),
            buildCreateOptsForQueuedSession: async () => {
              if (reviewNew === 'admission-pause') {
                coordinator.setInteractionLock(task, 'execution-pause', true);
              }
              return input.createOpts;
            },
            inputCoordinator: coordinator,
            createId: () => clientId,
            persistUserTurnMessage: createUserMessage, agentHandoffPending: pending,
            readAutoReviewHistory: async () => [],
          });
          if (liveQuotaInput === 'plugin') {
            const run = createGhostAgentTurnRunner({
              readSessionMeta: async () => ({ agentDeviceId: shareRoute }),
              admitLocalSession: async () => {}, readPluginName: () => 'fixture plugin', send: sendTool.sendInternal,
              readLatestAssistant: async () => undefined,
              forkSessionAtMessage: async () => { throw new Error('Unexpected fork'); }, broadcastSessionCreated: () => {},
            });
            const result = await run({ ghostId: 'fixture-plugin', ghostVersion: '1', sourceSessionId: task,
              mode: 'continue', prompt: continuation, persistedContent: continuation });
            expect(result, JSON.stringify(result)).toMatchObject({ ok: true, disposition: 'queued' });
          } else if (liveQuotaInput === 'session') {
            const result = await Promise.race([
              sendTool(task, continuation),
              new Promise(resolve => setTimeout(() => resolve('no queue receipt'), 3000)),
            ]);
            expect(result, JSON.stringify(result)).toMatchObject({
              ok: true, wake_kind: 'queued', queued_message_id: clientId,
            });
            if (reviewNew === 'admission-pause') {
              expect(sends).toBe(1);
              expect(coordinator.hasPendingQueueItem(task, clientId)).toBe(true);
              coordinator.setInteractionLock(task, 'execution-pause', false);
              await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
              await expect(send.mock.results[0].value).resolves.toMatchObject({ dispatched: true });
              expect(sends).toBe(2);
              expect(history.filter(message => message.clientId === clientId)).toHaveLength(1);
              return;
            }
            if (reviewNew === 'prepare-failed') {
              await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
              await expect(send.mock.results[0].value).rejects.toThrow('fixture input preparation failed');
              await vi.waitFor(() => expect(coordinator.hasPendingQueueItem(task, clientId)).toBe(true));
              expect(coordinator.getProjection(task).recovery).toMatchObject({ kind: 'queue-head', clientId });
              expect(sends).toBe(1);
              expect(history.filter(message => message.clientId === clientId)).toHaveLength(0);
              return;
            }
            if (reviewNew === 'clear-inflight' || reviewNew === 'initial-transport-error'
              || reviewNew === 'mcp-unconfirmed' || reviewNew === 'mcp-transport-error') {
              await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
              if (reviewNew === 'clear-inflight' || reviewNew === 'initial-transport-error') {
                await vi.waitFor(() => expect(observations.some(request =>
                  request.nativeId === oldNative && request.body.includes(continuation))).toBe(true));
                reviewReplyRelease.resolve();
              }
              if (reviewNew === 'clear-inflight') {
                await expect(send.mock.results[0].value).resolves.toMatchObject({ dispatched: true });
              } else {
                await expect(send.mock.results[0].value).rejects.toMatchObject({ name: 'TurnDispatchUnconfirmedError' });
              }
              const firstSendFailed = reviewNew === 'clear-inflight' || reviewNew === 'initial-transport-error';
              expect(opens).toHaveLength(firstSendFailed ? 1 : 3);
              expect(sends).toBe(firstSendFailed ? 2 : 3);
              expect(history.filter(message => message.clientId === clientId)).toHaveLength(1);
              expect(coordinator.hasPendingQueueItem(task, clientId)).toBe(false);
              return;
            }
          } else {
            expect(await sendTool(task, continuation)).toMatchObject({
              ok: true, wake_kind: 'queued', queued_message_id: clientId,
            });
          }
          if (stopRecoveryAt === 'replacement-send-rejected') {
            await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2), { timeout: 30_000, interval: 20 });
            const head = await send.mock.results[0].value.catch((error: unknown) => error);
            expect((head as Error).message).toContain('SUBSCRIPTION_ACCOUNT_LIMITED');
            expect(persistTerminalSendError).toHaveBeenCalledWith(task, expect.stringContaining('SUBSCRIPTION_ACCOUNT_LIMITED'));
            expect(send.mock.calls[1][3].persistUserMessage?.clientId).toBe('queued-tail');
            await expect(send.mock.results[1].value).resolves.toMatchObject({ dispatched: true });
            await vi.waitFor(() => expect(history.some(message => message.role === 'assistant'
              && contentText(message.content).includes(followUpReply))).toBe(true), { timeout: 30_000, interval: 20 });
            expect(observations.filter(request => request.body.includes(followUp)).every(request => request.nativeId !== oldNative)).toBe(true);
            expect(fs.existsSync(remaining)).toBe(false);
            expect(opens).toHaveLength(3);
            expect(opens[2].groupSwitchToken).toEqual(expect.any(String));
            expect(sends).toBe(3);
            expect(history.filter(message => message.clientId === clientId)).toHaveLength(1);
            expect(coordinator.getProjection(task).recovery).toBeNull();
            return;
          }
        } else {
          const earlier = service.trackGuestStartRecovery(task);
          try {
            const origin = automaticOrigin === 'session'
              ? { kind: 'session' as const, senderSessionId: 'source-task', displayText: continuation }
              : automaticOrigin === 'orca' ? { kind: 'orca' as const, senderLabel: 'Lead' } : undefined;
            coordinator.enqueue(task, { ...input, origin }, { manualUiSend: true });
            await vi.waitFor(() => {
              if (ordinarySend) expect(send).toHaveBeenCalled();
              else expect(send).toHaveBeenCalledOnce();
            });
            const sent = send.mock.results[0].value;
            if (reviewNew === 'direct-no-offer') {
              await expect(sent).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LIMITED');
              expect(opens).toHaveLength(2);
              expect(opens[1].options.resumeSessionId).toBe(oldNative);
              expect(reviewRequestDirectSwitch).toHaveBeenCalledOnce();
              expect(reviewDisposeDirect).toHaveBeenCalledOnce();
              return;
            }
            if (reviewEdge === 'boundary-published') {
              await sent.catch(() => undefined);
              expect(writeHandoff).toHaveBeenCalledOnce();
              expect(boundaryPublished).toBe(true);
              expect(sends).toBe(2);
              expect(row.sdkSessionId).not.toBe(oldNative);
              expect(await pending.peek(task)).toContain(marker);
              return;
            }
            if (publicationRace) {
              await expect(sent).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LIMITED');
              expect(writeHandoff).toHaveBeenCalledOnce();
              expect(boundaryPublished).toBe(false);
              expect(sends).toBe(2);
              expect(await pending.peek(task)).toBeNull();
              const expectedNative = {
                'deleted-before': oldNative, 'archived-after': oldNative, 'native-after': 'newer-native', 'clear-after': null,
              }[publicationRace];
              expect(row.sdkSessionId).toBe(expectedNative);
              return;
            }
            if (reviewSetting) {
              await expect(sent).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LIMITED');
              expect(changedWhileCold).toBe(true);
              if (reviewSetting === 'plan') expect(planModeEnabled).toBe(true);
              else expect(permissionMode).toBe('default');
              expect(opens).toHaveLength(1);
              expect(row.sdkSessionId).toBe(oldNative);
              expect(oldRequestsWithContinuation()).toBe(0);
              expect(writeHandoff).not.toHaveBeenCalled();
              return;
            }
            if (ordinarySend) {
              await expect(sent).resolves.toMatchObject({ dispatched: true });
              expect(opens).toHaveLength(1);
              await vi.waitFor(() => expect(oldRequestsWithContinuation()).toBeGreaterThan(0));
              expect(onAutomaticEnqueue.mock.calls.map(([, item]) => item?.origin?.kind)).toContain('orca');
              return;
            }
            if (reviewEdge === 'commit-cancel' || reviewEdge === 'upload-cancel') {
              await sent.catch(() => undefined);
              expect(reviewCancellationCount).toBeGreaterThan(0);
              expect(writeHandoff).toHaveBeenCalledOnce();
              if (reviewEdge === 'commit-cancel') {
                const hadHandoff = (await pending.peek(task)) !== null;
                expect(hadHandoff && row.sdkSessionId === oldNative, 'handoff remains published on the restored old native ID').toBe(false);
              } else {
                expect(sends, 'replacement reached the Host after explicit takeover').toBe(2);
                expect(observations.some(request => request.nativeId !== oldNative && request.body.includes(continuation))).toBe(false);
              }
              return;
            }
            if (reviewEdge?.startsWith('direct-permit')) {
              const result = await Promise.allSettled([sent]);
              expect(reviewRequestDirectSwitch).toHaveBeenCalledOnce();
              expect(reviewDisposeDirect).toHaveBeenCalledOnce();
              expect(opens).toHaveLength(3);
              if (result[0].status === 'rejected') {
                expect(String(result[0].reason)).not.toMatch(/PROVIDER_GROUP|SUBSCRIPTION_ACCOUNT_LIMITED/);
              }
              expect(result[0]).toMatchObject({ status: 'fulfilled', value: { dispatched: true } });
              return;
            }
            if (inputBeforeQuotaReply === 'stop' || quotaInvalidation) {
              await sent.catch(() => undefined);
              if (quotaInputStage === 'upload') {
                expect(quotaUploadChunks).toBeGreaterThan(0);
                expect(sends).toBe(1);
              }
              expect(opens).toHaveLength(1);
              expect(guestSwitch.hasOffer(task)).toBe(false);
              expect(oldRequestsWithContinuation()).toBe(0);
              expect(writeHandoff).not.toHaveBeenCalled();
              expect(history.filter(message => message.clientId === clientId))
                .toHaveLength(inputBeforeQuotaReply === 'stop' && quotaInputStage === 'prepare' ? 0 : 1);
              return;
            }
            if (liveQuotaBoundary === 'runtime-quota' || liveQuotaBoundary === 'login-no-replacement') {
              if (liveQuotaBoundary === 'runtime-quota') {
                await expect(sent).resolves.toMatchObject({ dispatched: true });
                await vi.waitFor(() => expect(oldRequestsWithContinuation()).toBeGreaterThan(0), { timeout: 15_000 });
                await vi.waitFor(() => expect(events.some(event => event.type === 'error')).toBe(true));
              } else {
                await expect(sent).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
                expect(oldRequestsWithContinuation()).toBe(0);
                await vi.waitFor(() => expect(coordinator.getProjection(task).error).toContain('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED'));
              }
              expect(opens).toHaveLength(1);
              expect(sends).toBe(2);
              expect(writeHandoff).not.toHaveBeenCalled();
              return;
            }
            if (liveQuotaBoundary) {
              await sent.catch(() => undefined);
              const expectedOpens = { single: 2, 'replacement-start': 3, stop: 1, 'stop-after-offer': 2, 'quota-reset': 2 };
              expect(opens).toHaveLength(expectedOpens[liveQuotaBoundary]);
              expect(opens[1]?.options.resumeSessionId ?? oldNative).toBe(oldNative);
              expect(writeHandoff).not.toHaveBeenCalled();
              expect(row.sdkSessionId).toBe(oldNative);
              expect(guestSwitch.hasOffer(task)).toBe(false);
              expect(sends).toBe(2);
              expect(oldRequestsWithContinuation()).toBe(0);
              expect(history.filter(message => message.clientId === clientId)).toHaveLength(1);
              if (liveQuotaBoundary === 'single' || liveQuotaBoundary === 'quota-reset') {
                await expect(sent).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LIMITED');
                expect(events.filter(event => event.type === 'error')).toHaveLength(0);
                poolCli.limited.delete(originalDir);
                await refreshSubscriptionPool(published, true);
                await open(oldNative);
                expect(active.id).toBe(oldNative);
              } else if (liveQuotaBoundary === 'replacement-start') {
                service.noteUserAction(task);
                await expect(open(oldNative)).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LIMITED');
                expect(guestSwitch.hasOffer(task)).toBe(false);
              }
              return;
            }
            if (automaticOrigin) {
              expect(send.mock.calls[0][3].reconnectRecovery).toBeUndefined();
              await expect(sent).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LIMITED');
              expect(earlier.isCurrent()).toBe(true);
              expect(guestSwitch.hasOffer(task)).toBe(true);
            } else {
              if (stopRecoveryAt) await sent.catch(() => undefined);
              else await expect(sent).resolves.toMatchObject({ dispatched: true });
              expect(earlier.signal.aborted).toBe(true);
            }
            if (automaticOrigin || stopRecoveryAt) {
              expect(originalSession?.getStatus()).toBe(automaticOrigin || stopRecoveryAt === 'new-input' ? 'active' : 'closed');
              expect(opens).toHaveLength(2);
              expect(opens[1].options.resumeSessionId).toBe(oldNative);
              expect(opens[1].groupSwitchToken).toBeUndefined();
              expect(guestSwitch.hasOffer(task)).toBe(Boolean(automaticOrigin));
              expect(history.filter(message => message.clientId === clientId)).toHaveLength(1);
              expect(await pending.peek(task)).toBeNull();
              expect(row.sdkSessionId).toBe(oldNative);
              expect(readAccountBinding(`task:${hostTask}`, 'anthropic')?.accountId).toBe(accounts[original]);
              expect(sends).toBe(1);
              if (stopRecoveryAt === 'new-input') {
                expect(coordinator.getQueueControlSnapshot(task).pendingQueue.map(item => item.clientId)).toEqual(['new-input']);
              }
              return;
            }
          } finally {
            earlier.dispose();
          }
        }
        await vi.waitFor(() => expect(send.mock.calls.length).toBeGreaterThan(0));
        await expect(send.mock.results[0].value).resolves.toMatchObject({ dispatched: true });
        expect(history.filter(message => message.clientId === clientId)).toHaveLength(1);
        if (failure === 'session-reconnect') {
          expect(acceptQueuedInput).toHaveBeenCalledOnce();
          expect(writeHandoff).toHaveBeenCalledOnce();
        }
        if ((pausedOriginal || assignedWeekly) && liveQuota) {
          expect(opens).toHaveLength(2);
        } else {
          expect(opens).toHaveLength(3);
          expect(opens[1].options.resumeSessionId).toBe(oldNative);
        }
        expect(opens.at(-1)?.groupSwitchToken).toEqual(expect.any(String));
        expect(opens.at(-1)?.options.resumeSessionId).toBeUndefined();
        if (!checkQueuedTails) expect(sends).toBe(liveQuota ? 3 : 2);
        expect(order.filter(event => event === 'token')).toHaveLength(1);
        if (liveQuota) expect(events.filter(event => event.type === 'error')).toHaveLength(0);
      } else if (failure === 'cold' || failure === 'cold-auth') {
        await active.close({ reason: 'navigation' });
        if (failure === 'cold-auth') startupAuthDenied.add(originalDir);
        else {
          poolCli.limited.add(originalDir);
          await refreshSubscriptionPool(published, true);
        }
        await expect(open(oldNative)).rejects.toThrow(failure === 'cold-auth' ? 'not authenticated' : 'SUBSCRIPTION_ACCOUNT_LIMITED');
        expect(order).toContain('token');
        expect(order.indexOf('token')).toBeLessThan(order.indexOf('start-failed'));
        const recovery = await service.prepareGuestStartSwitch(task);
        expect(recovery).not.toBeNull();
        try { await relocate(recovery!.isCurrent); } finally { recovery!.dispose(); }
        await sendContinuation();
      } else {
        if (failure === 'idle-send') {
          expect(active.isTurnRunning?.()).toBe(false);
          expect(host.limitUsage().total).toBe(1);
          failOriginal = true;
          await active.send({ type: 'user', content: continuation });
          expect(opens).toHaveLength(1);
          expect(sends).toBe(2);
        } else if (failure === 'send-auth') {
          poolCli.signedOut.add(originalDir);
          await updatePool('anthropic', value => ({ ...value, accounts: value.accounts.map(account => account.id === accounts[original]
            ? { ...account, reloginIdentity: 'previous@example.invalid' } : account) }));
          await refreshSubscriptionPool(published, true);
          const originalRequests = observations.filter(request => request.nativeId === oldNative).length;
          await expect(active.send({ type: 'user', content: continuation })).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
          expect(observations.filter(request => request.nativeId === oldNative)).toHaveLength(originalRequests);
        } else {
          failOriginal = true;
          await active.send({ type: 'user', content: continuation });
          await runningRequest;
          expect(active.isTurnRunning?.()).toBe(true);
          releaseQuotaResponse();
        }
        await vi.waitFor(() => expect(events.some(event => event.type === 'error')).toBe(true), { timeout: 30_000, interval: 20 });
        expect(order.indexOf('token')).toBeLessThan(order.indexOf('error'));
        expect(guestSwitch.hasOffer(task)).toBe(true);
        if (failure === 'send-auth') {
          const authError = events.find(event => event.type === 'error')!.data as { message: string; usageLimit?: boolean };
          expect(authError.message).toContain('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
          expect(authError.usageLimit).not.toBe(true);
          expect(events.filter(event => event.type === 'error')).toHaveLength(1);
        }
        await service.onTurnError(task, events.find(event => event.type === 'error')!.data as { sdkError: string }, 1);
      }
      await vi.waitFor(() => expect(events.filter(event => event.type === 'done').length).toBeGreaterThanOrEqual(2), { timeout: 30_000, interval: 20 });
      const freshNative = active.id;
      expect(freshNative).not.toBe(oldNative);
      expect(readAccountBinding(`native:${oldNative}`, 'anthropic')?.accountId).toBe(accounts[original]);
      expect(readAccountBinding(`native:${freshNative}`, 'anthropic')?.accountId).toBe(accounts[replacement]);
      const replacementTask = relayQuota ? starts.at(-1)?.sessionId : hostTask;
      expect(readAccountBinding(`task:${replacementTask}`, 'anthropic')?.accountId).toBe(accounts[replacement]);
      if (relayQuota) {
        expect(otherHost?.limitUsage().total).toBe(1);
        if (!reviewNew && !stopRecoveryAt) assertJoinedSwitch();
      }
      expect(starts.at(-1)?.resumeSessionId).toBeUndefined();
      const originalFiles = fs.readdirSync(originalDir, { recursive: true }).map(String);
      const replacementFiles = fs.readdirSync(accountDirectory('anthropic', accounts[replacement]), { recursive: true }).map(String);
      expect(originalFiles.some(file => file.endsWith(`${oldNative}.jsonl`))).toBe(true);
      expect(originalFiles.some(file => file.endsWith(`${freshNative}.jsonl`))).toBe(false);
      expect(replacementFiles.some(file => file.endsWith(`${freshNative}.jsonl`))).toBe(true);
      expect(replacementFiles.some(file => file.endsWith(`${oldNative}.jsonl`))).toBe(false);
      expect(row).toMatchObject({ id: task, providerId: published, agentDeviceId: shareRoute });
      const freshRequests = observations.filter(request => request.nativeId === freshNative);
      expect(freshRequests.length).toBeGreaterThan(0);
      if (disconnectHandoff) {
        expect(freshRequests.every(request => !request.body.includes(marker))).toBe(true);
        expect(fs.existsSync(remaining)).toBe(false);
      }
      expect(freshRequests[0].body.includes(marker), 'fresh CLI request must include old tool receipt').toBe(true);
      if (replayAttachments) {
        const request = JSON.parse(freshRequests[0].body) as { messages: Array<{ role: string; content: unknown }> };
        const firstUser = contentText(request.messages.find(message => message.role === 'user')?.content);
        expect(firstUser.includes('[Attachment references:'), 'fresh CLI request must include attachment references').toBe(true);
        expect(firstUser).toContain(user);
        expect(firstUser).toContain(image.originalName);
        expect(firstUser).toContain(image.url);
        expect(firstUser).toContain(file.name);
        expect(firstUser).not.toContain(file.path);
        expect(firstUser).not.toContain('guest-private-files');
      }
      expect(freshRequests[0].body.match(/Continue the remaining work\./g)).toHaveLength(1);
      if (reopenQuotaInput) {
        const started = switchRows.find(event => event.role === 'visitor' && event.stage === 'startup' && event.outcome === 'started');
        const rejection = switchRows.find(event => event.role === 'visitor' && event.stage === 'rejection'
          && event.runRef === started?.previousRunRef && event.reason === 'quota');
        expect(started).toBeDefined();
        expect(rejection).toBeDefined();
        const recoveryMs = Number(started?.elapsedMs) - Number(rejection?.elapsedMs);
        expect(recoveryMs).toBeGreaterThanOrEqual(0);
        assertSafeSwitchLogs();
        if (process.env.CINDY_TEST_RELAY_SWITCH_TIMELINE === '1') {
          process.stdout.write(JSON.stringify({ scenario: reopenQuotaInput, rejectionToStartedMs: recoveryMs }) + '\n');
        }
      }
      if (roster) {
        expect(freshRequests[0].body).toContain(rosterWorkerLabel);
        expect(freshRequests[0].body).not.toContain('Worker before probe');
        expect(JSON.stringify(history)).not.toContain(rosterWorkerId);
        expect(await roster.plan(task)).toBeNull();
      }
      expect(events.some(event => event.type === 'text' && JSON.stringify(event.data).includes('Remaining step completed.'))).toBe(true);
      if (failure === 'run' || failure === 'idle-send') expect(oldRequestsWithContinuation()).toBeGreaterThan(0);
      else expect(oldRequestsWithContinuation()).toBe(0);
      expect(freshRequests[0].body).toContain('Remaining step two:');
      expect(freshRequests[0].body).toContain('Do not repeat step one.');
      expect(fs.readFileSync(remaining, 'utf8')).toBe(marker);
      expect(fs.readFileSync(completed, 'utf8').trim()).toBe(marker);
      expect(events.some(event => event.type === 'tool_use' && JSON.stringify(event.data).includes('Write'))).toBe(true);
      expect(events.filter(event => event.type === 'tool_use' && (event.data as { toolName?: string }).toolName === 'Bash')).toHaveLength(1);
      if (checkQueuedTails) {
        if (quotaInputStage === 'upload') expect(quotaUploadChunks).toBeGreaterThan(1);
        await vi.waitFor(() => expect(events.filter(event => event.type === 'done')).toHaveLength(4), { timeout: 15_000 });
        const observedTails = observations.map(({ body }) => {
          const users = (JSON.parse(body).messages as Array<{ role: string; content: unknown }>).filter(m => m.role === 'user');
          return contentText(users.at(-1)?.content).match(/Check that I can send a new message\. (first|second)/)?.[1];
        }).filter(Boolean);
        const tailOrder = moveDuringQuotaRecovery ? ['second', 'first'] : ['first', 'second'];
        expect(observedTails).toEqual(tailOrder);
        expect(history.filter(message => message.clientId.startsWith('queue-')).map(message => message.clientId))
          .toEqual(tailOrder.map(label => `queue-${label}`));
        expect(sends).toBe(5);
      }
    } finally {
      pendingUpgrade?.dispose();
      reviewReplyRelease.resolve();
      if (roster) clearOrcaMcpHydrated(task);
      clearSessionRuntimeControlState(task);
      releaseQuotaResponse();
      releaseReplacementClose?.();
      orcaCoordinator?.onSessionClosed(task);
      await live?.close().catch(() => undefined);
      for (const handle of handles) await handle.close({ reason: 'navigation' }).catch(() => undefined);
      await host.dispose();
      await otherHost?.dispose();
      await fallbackHost?.dispose();
      await persistence.drainPersistQueue();
      persistence.clearSessionPersistState(task);
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }

  it.each(['same-device', 'other-device', 'no-replacement', 'revoked', 'removed', 'round-expiry', 'replacement-limited'] as const)(
    'recovers a quota-limited cold relay with the real Claude CLI (%s)', { timeout: 90_000 },
    async relayCold => exercise('a', 'relay-cold', { relayCold }));
  it.each(['paused', 'removed', 'auth'] as const)('replaces the %s account of a cold relay on the same device',
    { timeout: 90_000 }, async relayAccountFailure =>
      exercise('a', 'relay-cold', { relayCold: 'same-device', relayAccountFailure }));
  it.each([
    ['removed', false], ['removed', true], ['paused', true],
  ] as const)('reopens on the same named pool when a regular account is %s (another computer available: %s)',
    { timeout: 90_000 }, async (relayAccountFailure, fallbackComputer) =>
      exercise('a', 'relay-cold', { relayCold: 'same-device', relayAccountFailure, namedPoolAccount: 'member', fallbackComputer }));
  it.each([
    ['other-device', true], ['no-replacement', false],
  ] as const)('keeps the baseline cold-open behavior when the named pool owner is removed (%s)',
    { timeout: 90_000 }, async (relayCold, fallbackComputer) =>
      exercise('a', 'relay-cold', { relayCold, relayAccountFailure: 'removed', namedPoolAccount: 'owner', fallbackComputer }));
  it('keeps the original cold resume error if the account needs login and has no replacement', { timeout: 90_000 },
    async () => exercise('a', 'relay-cold', { relayCold: 'no-replacement', relayAccountFailure: 'auth' }));
  it('keeps the original cold resume error when the executor is removed from the group', { timeout: 90_000 },
    async () => exercise('a', 'relay-cold', { relayCold: 'original-member-removed' }));
  it.each(['a', 'b'].flatMap(original => ['cold', 'run'].map(failure => ({ original, failure }))))(
    'continues the same shared task from account $original after $failure exhaustion', { timeout: 90_000 },
    async ({ original, failure }) => exercise(original as 'a' | 'b', failure as 'cold' | 'run'));
  it.each(['report', 'assignment', 'session-lead', 'session-worker', 'plugin-lead', 'plugin-worker'] as const)(
    'moves an accepted Orca %s turn to another group computer after a 429', { timeout: 90_000 },
    async orcaInput => exercise('a', 'run', { orcaInput }));
  it.each(['cold-auth', 'send-auth'] as const)('continues the same shared task after %s rejection without relabeling it as quota', { timeout: 90_000 },
    async failure => exercise('a', failure));
  it.each(['permission', 'plan'] as const)('cancels a shared quota retry when $0 changes during the cold probe', { timeout: 90_000 },
    async reviewSetting => exercise('a', 'live-quota-reconnect', { reviewSetting }));
  it('keeps the automatic enqueue callback on an ordinary successful shared send', { timeout: 90_000 },
    async () => exercise('a', 'live-quota-reconnect', { inputBeforeQuotaReply: 'report', ordinarySend: true }));
  it('cancels a direct report retry when the user takes over before the reply', { timeout: 90_000 },
    async () => exercise('a', 'live-quota-reconnect', { liveQuotaInput: 'report', quotaInvalidation: 'takeover' }));
  it('review direct permit must remain live through deferred commit', { timeout: 90_000 },
    async () => exercise('a', 'live-quota-reconnect', { reviewEdge: 'direct-permit' }));
  it.each(['report', 'plugin'] as const)('preserves direct recovery when a later %s arrives before the refusal', { timeout: 90_000 },
    async inputBeforeQuotaReply => exercise('a', 'live-quota-reconnect', { liveQuotaInput: 'report', inputBeforeQuotaReply }));
  it('review cancel as the handoff is published keeps native ID coherent', { timeout: 90_000 },
    async () => exercise('a', 'live-quota-reconnect', { reviewEdge: 'commit-cancel' }));
  it('review explicit takeover during replacement upload prevents a third send', { timeout: 90_000 },
    async () => exercise('a', 'live-quota-reconnect', { reviewEdge: 'upload-cancel', quotaInputStage: 'upload' }));
  it('consults the authorized executor after a quota probe returns no group offer', { timeout: 90_000 },
    async () => exercise('a', 'live-quota-reconnect', { reviewNew: 'direct-no-offer', relayQuota: true }));
  it('keeps a rejected Worker report in front of a later send_to_session lock waiter', { timeout: 90_000 },
    async () => exercise('a', 'live-quota-reconnect', { liveQuotaInput: 'report', reviewNew: 'direct-fifo' }));
  it.each(['mcp-unconfirmed', 'mcp-transport-error'] as const)(
    'keeps the queue receipt and sends once when the replacement ACK is lost (%s)',
    { timeout: 90_000 }, async reviewNew => exercise('a', 'live-quota-reconnect', { liveQuotaInput: 'session', reviewNew }));
  it('preserves the native session and handoff after publishing the relocation boundary', { timeout: 90_000 },
    async () => exercise('a', 'live-quota-reconnect', { reviewEdge: 'boundary-published' }));
  it.each(['deleted-before', 'archived-after', 'native-after', 'clear-after'] as const)(
    'rejects a stale relocation boundary with the native ID intact (%s)', { timeout: 90_000 },
    async publicationRace => exercise('a', 'live-quota-reconnect', { publicationRace }));
  it.each(['initial-transport-error', 'clear-inflight', 'admission-pause', 'prepare-failed'] as const)(
    'acknowledges shared Claude queue ownership during %s', { timeout: 90_000 }, async reviewNew =>
      exercise('a', 'live-quota-reconnect', { liveQuotaInput: 'session', ordinarySend: true, reviewNew,
        ...(reviewNew === 'prepare-failed' ? { quotaInputStage: 'prepare' } : {}) }),
  );
  it('sends the original input once when a live shared run rejects it before dispatch', { timeout: 90_000 },
    async () => exercise('a', 'live-quota-reconnect'));
  it('keeps the recovering input and its roster ahead of reordered pending inputs', { timeout: 90_000 },
    async () => exercise('a', 'live-quota-reconnect', { liveQuotaInput: 'report', inputBeforeQuotaReply: 'report', moveDuringQuotaRecovery: true }));
  it.each(['report', 'session', 'scheduler', 'plugin'] as const)(
    'recovers live shared quota rejection for %s', { timeout: 90_000 },
    async liveQuotaInput => exercise('a', 'live-quota-reconnect', { liveQuotaInput }));
  it.each(['report', 'session', 'scheduler', 'plugin'] as const)(
    'keeps the queue head when a later %s arrives before the live quota reply', { timeout: 90_000 },
    async inputBeforeQuotaReply => exercise('a', 'live-quota-reconnect', { inputBeforeQuotaReply }));
  it.each((['prepare', 'call'] as const).flatMap(quotaInputStage =>
    (['route-changed', 'engine-changed'] as const).map(stopRecoveryAt => ({ quotaInputStage, stopRecoveryAt }))))(
    'cancels cold retry when the user requests $stopRecoveryAt during live $quotaInputStage', { timeout: 90_000 },
    async ({ stopRecoveryAt, quotaInputStage }) => exercise('a', 'live-quota-reconnect', { stopRecoveryAt, quotaInputStage }));
  it.each((['prepare', 'call'] as const).flatMap(quotaInputStage =>
    quotaInvalidations.map(quotaInvalidation => ({ quotaInputStage, quotaInvalidation }))))(
    'cancels cold retry on $quotaInvalidation during live $quotaInputStage', { timeout: 90_000 },
    async options => exercise('a', 'live-quota-reconnect', options));
  it('cancels recovery when Stop arrives during live message preparation', { timeout: 90_000 },
    async () => exercise('a', 'live-quota-reconnect', { inputBeforeQuotaReply: 'stop', quotaInputStage: 'prepare' }));
  it('cancels recovery when Stop arrives before the live quota reply', { timeout: 90_000 },
    async () => exercise('a', 'live-quota-reconnect', { inputBeforeQuotaReply: 'stop' }));
  it('keeps the queue head when a later report arrives during live payload upload', { timeout: 90_000 },
    async () => exercise('a', 'live-quota-reconnect', { inputBeforeQuotaReply: 'report', quotaInputStage: 'upload' }));
  it('cancels recovery when Stop arrives during live payload upload', { timeout: 90_000 },
    async () => exercise('a', 'live-quota-reconnect', { inputBeforeQuotaReply: 'stop', quotaInputStage: 'upload' }));
  it('keeps the queue head when a later plugin arrives during live message preparation', { timeout: 90_000 },
    async () => exercise('a', 'live-quota-reconnect', { inputBeforeQuotaReply: 'plugin', quotaInputStage: 'prepare' }));
  it.each(['paused', 'removed', 'login', 'member'] as const)(
    'switches a live Claude relay after a pre-dispatch %s refusal', { timeout: 90_000 },
    async relayLiveFailure => exercise('a', 'live-quota-reconnect', { relayCold: 'other-device', relayLiveFailure }),
  );
  it('switches a live Claude relay on the same computer when a spare account is available', { timeout: 90_000 },
    async () => exercise('a', 'live-quota-reconnect', { relayCold: 'same-device', relayLiveFailure: 'paused' }),
  );
  it.each(['stop', 'new-input'] as const)(
    'does not redeem a live Claude relay offer cancelled by %s before the result', { timeout: 90_000 },
    async relayLiveCancel => exercise('a', 'live-quota-reconnect', { relayCold: 'other-device', relayLiveFailure: 'paused', relayLiveCancel }),
  );
  it('recovers live shared quota by relaying to a second Host', { timeout: 90_000 },
    async () => exercise('a', 'live-quota-reconnect', { relayQuota: true }));
  it.each(['single', 'replacement-start', 'stop', 'stop-after-offer', 'quota-reset'] as const)(
    'preserves the original native session when live quota recovery ends at %s', { timeout: 90_000 },
    async liveQuotaBoundary => exercise('a', 'live-quota-reconnect', { liveQuotaBoundary }));
  it('switches a live group-assigned Claude task on weekly exhaustion with both accounts enabled', { timeout: 90_000 },
    async () => exercise('a', 'live-quota-reconnect', { assignedWeekly: true }));
  it('switches automatically when the bound shared account is paused on a live run', { timeout: 90_000 },
    async () => exercise('a', 'live-quota-reconnect', { pausedOriginal: true }));
  it('switches automatically when the bound shared account is paused after idle reclaim', { timeout: 90_000 },
    async () => exercise('a', 'reconnect', { pausedOriginal: true }));
  it.each(['runtime-quota', 'login-no-replacement'] as const)(
    'leaves the existing error path in place for %s', { timeout: 90_000 },
    async liveQuotaBoundary => exercise('a', 'live-quota-reconnect', { liveQuotaBoundary }));
  it('continues the original input once after an idle shared run is reclaimed', { timeout: 90_000 }, async () => {
    await exercise('a', 'reconnect');
  });
  it.each(['ui', 'report', 'report-race', 'no-replacement', 'paused', 'revoked', 'unknown-send', 'ordinary',
    'daemon', 'agent-net', 'report-race-agent-net', 'daemon-before-write', 'stop-before-write', 'replacement-unknown', 'offer-near-expiry',
    'offer-expires-after-write', 'expired-in-flight', 'expired-in-flight-no-account',
    'upgrade-send', 'upgrade-stop', 'upgrade-error', 'upgrade-without-result'] as const)(
    'settles a quota rejection while reopening an idle shared Claude run (%s)', { timeout: 90_000 },
    async reopenQuotaInput => exercise('a', 'reconnect', { reopenQuotaInput }));
  it.each(['input-during-replacement-open', 'orca-during-replacement-open', 'ui-during-orca-replacement-open',
    'input-after-credential-capture', 'orca-after-credential-capture', 'input-before-credential-reply',
    'stop-during-replacement-open', 'inputs-before-replacement-write',
    'input-with-lost-replacement-receipt', 'input-without-replacement-done'] as const)(
    'keeps shared Claude queue ownership across an idle quota reopen (%s)', { timeout: 90_000 },
    async reopenQuotaInput => exercise('a', 'reconnect', { reopenQuotaInput }));
  it.each(['new-input', 'stopped-before-open', 'model-changed'] as const)(
    'abandons a manual shared reconnect on %s', { timeout: 90_000 },
    async stopRecoveryAt => exercise('a', 'reconnect', { stopRecoveryAt }),
  );
  it.each(['route-changed', 'engine-changed'] as const)(
    'abandons the old route when an IPC selection waits for the send lock (%s)', { timeout: 90_000 },
    async stopRecoveryAt => exercise('a', 'reconnect', { stopRecoveryAt }),
  );
  it.each(['route-changed', 'engine-changed'] as const)(
    'keeps recovery cancelled when locked admission rejects an IPC selection (%s)', { timeout: 90_000 },
    async stopRecoveryAt => exercise('a', 'reconnect', { stopRecoveryAt, rejectIpcSelection: true }),
  );
  it.each(['session', 'orca'] as const)(
    'keeps the default offer path for automatic %s input', { timeout: 90_000 },
    async automaticOrigin => exercise('a', 'reconnect', { automaticOrigin }),
  );
  it('recovers one local send_to_session input after an idle shared run is reclaimed', { timeout: 90_000 }, async () => {
    await exercise('a', 'session-reconnect');
  });
  it('releases the queue when the replacement CLI rejects a local send_to_session input', { timeout: 90_000 },
    async () => exercise('a', 'session-reconnect', { stopRecoveryAt: 'replacement-send-rejected' }));
  it('recovers scheduled input once after an idle shared run is reclaimed', { timeout: 90_000 }, async () => {
    await exercise('a', 'scheduled-reconnect');
  });
  it('cancels scheduled reconnect after the original session closes', { timeout: 90_000 }, async () => {
    await exercise('a', 'scheduled-reconnect', { stopRecoveryAt: 'schedule-aborted' });
  });
  it.each([
    'close-busy', 'close-throws', 'startup', 'send-throws', 'send-rejected',
    'replacement-closed', 'replacement-runtime-closed', 'replacement-accepted-then-closed',
    'cancelled', 'stale', 'snapshot-deadline',
  ] as const)(
    'settles claimed scheduled reconnect on %s', { timeout: 90_000 },
    async stopRecoveryAt => exercise('a', 'scheduled-reconnect', { stopRecoveryAt }),
  );
  it.each(['send-stopped', 'stopped-before-open', 'close-stopped', 'mode-changed-with-stop'] as const)(
    'keeps an explicit stop as a skipped run on %s', { timeout: 90_000 },
    async stopRecoveryAt => exercise('a', 'scheduled-reconnect', { stopRecoveryAt }),
  );
  it('retains an unconfirmed replacement send even if Stop races the reply', { timeout: 90_000 },
    async () => exercise('a', 'scheduled-reconnect', { stopRecoveryAt: 'unconfirmed' }));
  it('defers the original scheduled run when Plan mode changes before replacement dispatch', { timeout: 90_000 },
    async () => exercise('a', 'scheduled-reconnect', { stopRecoveryAt: 'mode-changed' }));
  it('switches accounts when an existing idle run rejects the next send', { timeout: 90_000 }, async () => {
    await exercise('a', 'idle-send');
  });
  it('fails to finish the remaining action when the production handoff sink is disconnected', { timeout: 90_000 }, async () => {
    await expect(exercise('a', 'cold', { disconnectHandoff: true })).rejects.toThrow('fresh CLI request must include old tool receipt');
  });
  it('replays image references and file names in the first replacement CLI request', { timeout: 90_000 }, async () => {
    await exercise('a', 'cold', { replayAttachments: true });
  });
});
