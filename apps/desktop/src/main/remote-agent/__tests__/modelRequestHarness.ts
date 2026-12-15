import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { DeviceLinkClient, PROTOCOL_VERSION, REMOTE_AGENT_CHANNEL, type InvokePayload, type LinkOpenPayload } from '@cindy/device-link';
import type { AgentEvent, AgentSessionHandle, UserMessage } from '@cindy/maker-core';
import { BUNDLED_CATALOG, type ProviderView } from '@cindy/model-providers';
import { vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';

import type { RuntimePluginSettings } from '../../../shared/pluginRuntime.js';
import { startBaselineRelay } from '../../../test/transfer-baseline/relay.js';
import { createRuntimePluginControl } from '../../cindy-brain/runtimeControl.js';
import { createToolResultRetention } from '../../cindy-brain/toolResultRetention.js';
import { getActiveCatalog, setActiveCatalog, setXdGatewayModels } from '../../maker-host/active-catalog.js';
import { createAnthropicCompatProxyHost, type AnthropicCompatProxyHostPorts } from '../../maker-host/anthropicCompatProxyHostCore.js';
import { GUEST_ROUTE_HEADER, resetGuestProviderRoutesForTest } from '../../maker-host/guest-provider-route-store.js';
import { bindHostedModelRequests, resetHostedModelRequestsForTest } from '../../maker-host/hosted-model-request-control.js';
import { bindHostedSessionProvider, clearAllSessionProviders } from '../../maker-host/session-provider-store.js';
import { createRemoteModelRequestReviewer } from '../../maker-ipc/remoteModelRequestCore.js';
import { createRuntimeModelRequestProxyPolicy } from '../../maker-ipc/runtimeModelRequestCore.js';
import { RemoteAgentPoller, type RemoteAgentInvoke } from '../controller/poller.js';
import { remoteAgentInvoker } from '../controller/runClient.js';
import { startRemoteAgentSession, type StartRemoteAgentDeps } from '../controller/startRemote.js';
import { createGuestProviderRouteBinder } from '../host/providerAccess.js';
import { createRemoteAgentHost, type HostedStartInput } from '../host/runHost.js';

export const SUPPLIER_API_KEY = 'supplier-api-key-fixture';
export const SUPPLIER_ACCOUNT = 'supplier-account-fixture';
export const MODEL = 'claude-opus-4-8';
export const PROVIDER = 'xd';

const providerViews = () => [{
  ...getActiveCatalog().providers.find(provider => provider.id === PROVIDER)!, connected: true,
}] as unknown as ProviderView[];

export function installModelCatalog(): void {
  setActiveCatalog(BUNDLED_CATALOG);
  setXdGatewayModels([{ id: MODEL, name: MODEL, agents: ['claude-code', 'codex', 'pi'], contextWindow: 200_000 }]);
}

export function resetModelRequestState(): void {
  resetHostedModelRequestsForTest();
  resetGuestProviderRoutesForTest();
  clearAllSessionProviders();
  setXdGatewayModels([]);
  setActiveCatalog(BUNDLED_CATALOG);
}

type RuntimeScreen = Parameters<typeof createRuntimePluginControl>[0]['screen'];
type HostDeps = Parameters<typeof createRemoteAgentHost>[0];
export type RemoteHost = ReturnType<typeof createRemoteAgentHost>;
export type WireRequest = Record<string, unknown> & { op: string };
export type WireForward = (request: WireRequest) => Promise<unknown>;
export type WireIntercept = (request: WireRequest, forward: WireForward) => Promise<unknown>;

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value ?? null)) as T;

export interface UpstreamRequest {
  headers: IncomingHttpHeaders;
  raw: string;
  body: Record<string, unknown>;
}

export async function startModelUpstream() {
  const requests: UpstreamRequest[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    requests.push({ headers: req.headers, raw, body: JSON.parse(raw) as Record<string, unknown> });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'message', type: 'message', role: 'assistant', model: MODEL, content: [],
      stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    requests,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

function claudeProxyPorts(upstreamUrl: string, policy: ReturnType<typeof createRuntimeModelRequestProxyPolicy>): AnthropicCompatProxyHostPorts {
  return {
    createRequestSizeController: () => ({ control: async () => null }),
    createAttachmentRecovery: () => null,
    outboundFetch: fetch,
    isOpenAiSubscriptionProviderId: () => false,
    createPiWebSocketRequestPreparer: () => async () => null,
    resolvePiWebSocketUpstream: () => null,
    piWebSocketTransforms: () => [],
    isClaudeSubscriptionProviderId: () => false,
    isXaiSubscriptionProviderId: () => false,
    getPiNativeSubscriptionHandler: () => async () => {},
    getResponsesBridgeHandler: () => null,
    subscriptionRequestAllowsFast: () => false,
    withSubscriptionFastRequestPolicy: (decision: unknown) => decision,
    resolveDesktopOutboundProxy: async () => null,
    claudeUpstreamEndpoint: () => upstreamUrl,
    readSilentEncryptedRetrySettings: () => ({ enabled: false }),
    withRuntimeModelRequestPolicy: policy.withScopedRuntimeModelRequestPolicy,
  } as unknown as AnthropicCompatProxyHostPorts;
}

function eventQueue() {
  const items: AgentEvent[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  const notify = () => { wake?.(); wake = undefined; };
  return {
    push(event: AgentEvent) { items.push(event); notify(); },
    end() { ended = true; notify(); },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (items.length) yield items.shift()!;
        else if (ended) return;
        else await new Promise<void>(resolve => { wake = resolve; });
      }
    },
  };
}

export interface HostedTask {
  input: HostedStartInput;
  history: Array<{ role: string; content: unknown }>;
  statuses: number[];
  replies: string[];
}

export interface SupplierOptions {
  root: string;
  name?: string;
  modelRequests?: boolean;
  trust?: 'owner' | 'guest';
  guestAllowed?: () => boolean;
  routeSupported?: () => boolean;
  requestsPerTurn?: number;
  request?: (messages: HostedTask['history']) => Record<string, unknown>;
  beforeRequest?: (task: HostedTask, index: number) => void | Promise<void>;
  host?: Partial<HostDeps>;
}

export async function createSupplier(options: SupplierOptions) {
  const upstream = await startModelUpstream();
  const tasks: HostedTask[] = [];
  const infos: Array<Record<string, unknown> | undefined> = [];
  const screen = vi.fn<RuntimeScreen>(async (_point, data) => ({
    action: 'transform', ghostId: 'plugin', ghostName: 'plugin',
    request: { ...(data as { request: Record<string, unknown> }).request, system: 'changed by the supplier plugin' },
  }));
  const settings: RuntimePluginSettings = { 'will-model-request': [{ pluginId: 'plugin', onFailure: 'block' }] };
  const control = createRuntimePluginControl({
    readSettings: () => settings, readTaskSettings: () => settings, captureOwner: () => () => true, screen,
  });
  const policy = createRuntimeModelRequestProxyPolicy({
    control: () => control, readSettings: () => settings, readTaskSettings: () => settings,
    retention: createToolResultRetention(), rootDir: path.join(options.root, `${options.name ?? 'supplier'}-retained`),
    readOwnerId: () => 'supplier',
  });
  const proxy = createAnthropicCompatProxyHost(claudeProxyPorts(upstream.url, policy));
  proxy.setClaudeProxySessionIdResolver(id => id);
  let authorized = true;

  const host = createRemoteAgentHost({
    isAgentAvailable: () => true,
    isControllerAuthorized: () => authorized,
    captureOwner: () => 'owner',
    isOwnerCurrent: () => true,
    runsRoot: path.join(options.root, options.name ?? 'supplier'),
    log: { info: (_message, meta) => { infos.push(meta); }, warn() {} },
    ...(options.trust ? { controllerTrust: () => options.trust! } : {}),
    providerAccess: { resolve: async () => PROVIDER, isAllowed: () => true },
    bindOwnerProviderRoute: bindHostedSessionProvider,
    bindGuestProviderRoute: createGuestProviderRouteBinder({
      readProviders: async () => providerViews(),
      guestAccess: () => ({ providerId: PROVIDER, memberId: 'member' }),
      ownerAllowed: () => authorized, providerAllowed: () => true,
      modelAccess: { allows: () => true, read: () => ({ models: null, providerModels: null }) },
    }),
    ...(options.modelRequests === false ? {} : {
      modelRequest: {
        bind: bindHostedModelRequests,
        supportsRoute: options.routeSupported ?? (() => true),
        ...(options.guestAllowed ? { guestAllowed: options.guestAllowed } : {}),
      },
    }),
    startHosted: async (input) => {
      const events = eventQueue();
      const task: HostedTask = { input: input as HostedStartInput, history: [], statuses: [], replies: [] };
      tasks.push(task);
      let running = false;
      const handle: AgentSessionHandle = {
        id: `native-${input.hostSessionId}`,
        agentKind: input.kind,
        model: input.options.model,
        async send(message: UserMessage) {
          running = true;
          task.history.push({ role: 'user', content: message.content });
          try {
            for (let index = 0; index < (options.requestsPerTurn ?? 1); index += 1) {
              await options.beforeRequest?.(task, index);
              const response = await fetch(`${await proxy.resolveClaudeAgentEndpoint()}/v1/messages`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-api-key': SUPPLIER_API_KEY,
                  'x-claude-code-session-id': input.hostSessionId,
                  ...('guestProvider' in input && input.guestProvider ? { [GUEST_ROUTE_HEADER]: input.guestProvider.routeToken } : {}) },
                body: JSON.stringify({
                  model: MODEL, max_tokens: 64, system: 'task instructions', metadata: { user_id: SUPPLIER_ACCOUNT },
                  messages: task.history, ...options.request?.(task.history),
                }),
              });
              task.statuses.push(response.status);
              task.replies.push(await response.text());
            }
          } finally { running = false; }
          events.push({ type: 'done', data: {}, source: input.kind });
        },
        async steer() {},
        async abort() {},
        async setModel() {},
        async close() { events.end(); },
        events: () => events,
        getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
        setInteractionResolver() {},
        isTurnRunning: () => running,
      };
      return handle;
    },
    ...options.host,
  });
  return {
    host, upstream, tasks, screen, infos,
    setAuthorized(next: boolean) { authorized = next; },
    async close() {
      await host.dispose();
      await proxy.disposeAnthropicCompatProxy();
      await upstream.close();
    },
  };
}

export interface SessionOptions {
  root: string;
  invoke: RemoteAgentInvoke;
  sessionId?: string;
  plugin?: false | 'allow' | 'skip' | 'block' | 'skip-optimization';
  modelRequests?: boolean;
  permitted?: () => boolean;
  screen?: RuntimeScreen;
  deps?: Partial<StartRemoteAgentDeps>;
}

export const rewriteSystem: RuntimeScreen = async (_point, data) => ({
  action: 'transform', ghostId: 'plugin', ghostName: 'plugin',
  request: { ...(data as { request: Record<string, unknown> }).request, system: 'changed on the task computer' },
});

export function createSession(options: SessionOptions) {
  const screen = vi.fn<RuntimeScreen>(options.screen ?? rewriteSystem);
  let settings: RuntimePluginSettings | undefined = options.plugin === false ? undefined
    : { 'will-model-request': [{ pluginId: 'plugin', onFailure: options.plugin ?? 'allow' }] } as RuntimePluginSettings;
  const unsupported = vi.fn();
  const control = createRuntimePluginControl({
    readSettings: () => settings, readTaskSettings: () => settings, captureOwner: () => () => true, screen,
  });
  const policy = createRuntimeModelRequestProxyPolicy({
    control: () => control, readSettings: () => settings, readTaskSettings: () => settings,
    retention: createToolResultRetention(), rootDir: path.join(options.root, 'session-retained'), readOwnerId: () => 'session',
  });
  const port = createRemoteModelRequestReviewer({
    control: () => control, runPayload: policy.runPayload,
    readSettings: () => settings, readTaskSettings: () => settings,
    hasCompanionPayloadPlugins: () => false, readCompanionPayloadTargets: async () => [], unsupported,
  });
  const workingDir = path.join(options.root, 'project');
  fs.mkdirSync(workingDir, { recursive: true });
  const sessionId = options.sessionId ?? 'task-on-this-computer';
  const startDeps = (extra: Partial<StartRemoteAgentDeps> = {}): StartRemoteAgentDeps => ({
    invoke: options.invoke,
    rgPath: '/usr/bin/false',
    prepareMcp: async () => ({ servers: new Map(), dispose() {} }),
    collectProjectFiles: async () => [],
    isGitRepo: async () => false,
    newId: randomUUID,
    ...(options.modelRequests === false ? {} : {
      modelRequest: { port, isPermitted: options.permitted ?? (() => true) },
    }),
    ...options.deps,
    ...extra,
  });
  return {
    screen, unsupported, sessionId,
    setPlugin(next: RuntimePluginSettings | undefined) { settings = next; },
    startDeps,
    async start() {
      const handle = await startRemoteAgentSession('claude-code', { sessionId, workingDir, model: MODEL, providerId: PROVIDER }, startDeps());
      const events: AgentEvent[] = [];
      const waiting = new Set<() => void>();
      void (async () => {
        for await (const event of handle.events()) {
          events.push(event);
          for (const check of waiting) check();
        }
      })().catch(() => undefined);
      const done = () => events.filter(event => event.type === 'done').length;
      return {
        handle, events,
        async turn(content: string) {
          const target = done() + 1;
          await handle.send({ type: 'user', content });
          if (done() >= target) return;
          await new Promise<void>(resolve => {
            const check = () => { if (done() >= target) { waiting.delete(check); resolve(); } };
            waiting.add(check);
          });
        },
      };
    },
  };
}

export interface RemoteConnection {
  invoke: RemoteAgentInvoke;
  requests: WireRequest[];
  responses: unknown[];
  close(): Promise<void>;
}

export function observeInvoke(forward: WireForward, intercept?: WireIntercept) {
  const requests: WireRequest[] = [];
  const responses: unknown[] = [];
  const invoke: RemoteAgentInvoke = async (args, options) => {
    options?.preSend?.();
    options?.beforeDispatch?.();
    const request = clone(args[0]) as WireRequest;
    requests.push(request);
    const send: WireForward = async next => {
      const result = await forward(next);
      responses.push(result);
      return result;
    };
    return intercept ? intercept(request, send) : send(request);
  };
  return { requests, responses, invoke };
}

export function connectInProcess(host: RemoteHost, intercept?: WireIntercept, controller = 'task-computer'): RemoteConnection {
  return {
    ...observeInvoke(async request => clone(await host.handle(controller, request)), intercept),
    async close() {},
  };
}

const QUIET = { debug() {}, info() {}, warn() {}, error() {} };

async function connectClients(host: RemoteHost, link: {
  url(deviceId: string): string;
  token(deviceId: string): string;
  authorizationScheme?: string;
  close(): Promise<void>;
}, intercept?: WireIntercept): Promise<RemoteConnection> {
  const client = (deviceId: string) => new DeviceLinkClient({
    getWsUrl: () => link.url(deviceId),
    getToken: async () => link.token(deviceId),
    ...(link.authorizationScheme ? { authorizationScheme: link.authorizationScheme } : {}),
    getHello: () => ({ deviceName: deviceId, platform: 'darwin', appVersion: 'test', remoteControlEnabled: true, busy: false }),
    createWebSocket: (url: string, headers: Record<string, string>) => new WebSocket(url, { headers }) as never,
    logger: QUIET,
  } as unknown as ConstructorParameters<typeof DeviceLinkClient>[0]);
  const supplier = client('supplier-computer');
  const task = client('task-computer');
  supplier.onFrame((envelope) => {
    if (envelope.kind === 'link-open') {
      supplier.sendLinkAccept(envelope.src!, envelope.id!, { appVersion: 'test', allowlistHash: '', capabilities: [] });
      return;
    }
    if (envelope.kind !== 'invoke') return;
    const { channel, args } = envelope.payload as InvokePayload;
    if (channel !== REMOTE_AGENT_CHANNEL) return;
    void host.handle(envelope.src!, args[0]).then(
      result => ({ ok: true as const, result: result ?? null }),
      (error: Error & { code?: string }) => ({ ok: false as const, error: { code: error.code ?? 'IPC_ERROR', message: error.message } }),
    ).then(reply => supplier.sendInvokeResult(envelope.src!, envelope.id!, reply as never)).catch(() => undefined);
  });
  supplier.start();
  task.start();
  await Promise.all([supplier.waitUntilOnline(5_000), task.waitUntilOnline(5_000)]);
  await task.openLink('supplier-computer', {
    controllerName: 'task-computer', protocolVersion: PROTOCOL_VERSION, appVersion: 'test', capabilities: [],
  } satisfies LinkOpenPayload);
  const remote = remoteAgentInvoker('supplier-computer', async (deviceId, channel, args) =>
    task.invoke(deviceId, { channel, args } as InvokePayload, 15_000));
  return {
    ...observeInvoke(request => remote([request]), intercept),
    async close() {
      task.stop();
      supplier.stop();
      await link.close();
    },
  };
}

export async function connectForwardingRelay(host: RemoteHost, intercept?: WireIntercept): Promise<RemoteConnection> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const sockets = new Map<string, WebSocket>();
  server.on('connection', (socket, request) => {
    const deviceId = request.url!.slice(1);
    sockets.set(deviceId, socket);
    socket.on('message', (bytes) => {
      const envelope = JSON.parse(bytes.toString()) as { kind: string; dst?: string };
      const answer = (value: Record<string, unknown>) => socket.send(JSON.stringify({ v: PROTOCOL_VERSION, ...value }));
      if (envelope.kind === 'hello') {
        answer({ kind: 'hello-ack', payload: { deviceId, userId: 'account', serverProtocolVersion: PROTOCOL_VERSION } });
      } else if (envelope.kind === 'ping') answer({ kind: 'pong' });
      else sockets.get(envelope.dst ?? '')?.send(JSON.stringify({ ...envelope, src: deviceId }));
    });
  });
  const { port } = server.address() as AddressInfo;
  return connectClients(host, {
    url: deviceId => `ws://127.0.0.1:${port}/${deviceId}`,
    token: () => 'fixture',
    async close() {
      for (const socket of sockets.values()) socket.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  }, intercept);
}

export async function connectSelfHostedRelay(host: RemoteHost, intercept?: WireIntercept): Promise<RemoteConnection> {
  const relay = await startBaselineRelay('supplier-computer', [
    { deviceId: 'task-computer', deviceName: 'task-computer', platform: 'darwin' },
  ]);
  return connectClients(host, {
    url: () => relay.wsUrl,
    token: deviceId => relay.credentials.get(deviceId)!,
    authorizationScheme: 'CindyRelay',
    close: relay.close,
  }, intercept);
}

export function streamItems(connection: RemoteConnection): Array<Record<string, unknown>> {
  const runs = new Map<string, { data: Buffer; end: number }>();
  for (const response of connection.responses) {
    const polled = (response as { runs?: Array<{ runId: string; from?: number; cursor: number; data?: string }> } | null)?.runs;
    if (!Array.isArray(polled)) continue;
    for (const run of polled) {
      if (!run.data) continue;
      const bytes = Buffer.from(run.data, 'base64');
      const seen = runs.get(run.runId) ?? { data: Buffer.alloc(0), end: run.cursor - bytes.length };
      const fresh = run.cursor - seen.end;
      if (fresh > 0) runs.set(run.runId, { data: Buffer.concat([seen.data, bytes.subarray(bytes.length - fresh)]), end: run.cursor });
    }
  }
  return [...runs.values()].flatMap(run => run.data.toString('utf8').split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as Record<string, unknown>));
}

export function modelRequestItems(connection: RemoteConnection) {
  return streamItems(connection).filter(item => item.t === 'request'
    && (item.request as { type?: string }).type === 'model-request') as Array<{
      requestId: string; request: { requestId: string; generation: string; budgetMs: number; body: { data: string; bytes: number } };
    }>;
}

export function pollerFor(invoke: RemoteAgentInvoke): RemoteAgentPoller {
  return new RemoteAgentPoller(invoke);
}

export function temporaryRoot(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-model-request-')));
}
