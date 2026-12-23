import { fork, type Serializable } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createRequire } from 'node:module';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import {
  buildSanitizedH2WorkerEnv,
  H2_KEEPALIVE_WORKER_ENV_KEY,
  type H2KeepaliveWorkerProcess,
  type InboundAdmissionCtx,
  type InboundRejection,
} from '@cindy/anthropic-compat-proxy';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { createAnthropicCompatProxyHost, type AnthropicCompatProxyHostPorts } from '../../../desktop/src/main/maker-host/anthropicCompatProxyHostCore.js';
import { CLAUDE_PROVIDER_AUTH_PLACEHOLDER_KEY } from '../../../desktop/src/main/maker-host/claude-gateway-config.js';
import { forgetClaudeSessionRoute } from '../../../desktop/src/main/maker-host/claude-session-route-registry.js';
import { clearClaudeSessionBackgroundActivity } from '../../../desktop/src/main/maker-host/claude-session-background-activity.js';
import { createAttachmentRecoveryService } from '../../../desktop/src/main/maker-host/oversizedAttachmentRecoveryCore.js';
import { authenticatePiProxySession, registerPiProxySession } from '../../../desktop/src/main/maker-host/pi-proxy-session-auth.js';
import { createSilentEncryptedRetryStore } from '../../../desktop/src/main/maker-host/silentEncryptedRetryCore.js';
import { isClaudeSubscriptionProviderId, isXaiSubscriptionProviderId } from '../../../desktop/src/main/maker-host/subscription-account-kind.js';
import type { createSubscriptionFastRequestPolicy } from '../../../desktop/src/main/maker-host/subscriptionFastRequestCore.js';
import type { createAnthropicResponsesBridgeHost } from '../../../desktop/src/main/maker-host/anthropicResponsesBridgeHostCore.js';
import type { createPiSubscriptionWebSocket } from '../../../desktop/src/main/maker-host/piSubscriptionWebSocketCore.js';
import { hostBlobStore, hostMediaIngest, hostMediaJournal } from '../media-store.js';
import { hostOutbound, resolveHostOutboundProxy } from '../outbound.mjs';

type HttpResponse = { headersSent?: boolean; writeHead(status: number, headers: Record<string, string>): unknown; end(body: string): unknown };

function refuseSubscriptionRoute(res: HttpResponse): void {
  if (res.headersSent) return;
  res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ type: 'error', error: { type: 'permission_error', code: 'subscription_route_unavailable',
    message: 'Subscription routes are not available without the Codex runtime in this Cindy Host.' } }));
}

const sameSecret = (candidate: string, expected: string): boolean => {
  const a = Buffer.from(candidate), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

const header = (headers: Readonly<Record<string, string>>, name: string): string | null => {
  const value = headers[name];
  return typeof value === 'string' && value.length > 0 ? value : null;
};

export function forkHostCopilotH2KeepaliveWorker(
  entry: string = hostRuntimeLayout().copilotH2KeepaliveWorker,
): H2KeepaliveWorkerProcess {
  const execArgv = entry.endsWith('.cjs')
    ? ['--max-old-space-size=128']
    : ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href, '--max-old-space-size=128'];
  const child = fork(entry, [], {
    cwd: os.tmpdir(),
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    serialization: 'advanced',
    execArgv,
    env: buildSanitizedH2WorkerEnv(process.env, { [H2_KEEPALIVE_WORKER_ENV_KEY]: '1' }),
  });
  return {
    get pid() {
      return child.pid;
    },
    postMessage(message: unknown) {
      child.send(message as Serializable);
    },
    kill() {
      return child.kill();
    },
    on(event: 'message' | 'exit' | 'error', listener: (...args: never[]) => void) {
      if (event === 'message') {
        child.on('message', listener as (message: unknown) => void);
      } else if (event === 'exit') {
        child.on('exit', listener as (code: number | null, signal?: string | null) => void);
      } else {
        child.on('error', listener as (err: Error) => void);
      }
      return child;
    },
  };
}

export function createHostClaudeProxyRuntime(options: {
  profileDir: string;
  gateway: () => { credential?: string | null; endpoint?: string | null } | null | undefined;
  fastRequestPolicy: ReturnType<typeof createSubscriptionFastRequestPolicy>;
  runtimeModelRequestPolicy?: ReturnType<typeof import('../../../desktop/src/main/maker-ipc/runtimeModelRequestCore.js').createRuntimeModelRequestProxyPolicy>;
  isOpenAiSubscriptionProviderId(providerId?: string | null): boolean;
  subscriptions?: {
    bridge: ReturnType<typeof createAnthropicResponsesBridgeHost>;
    piWebSocket: ReturnType<typeof createPiSubscriptionWebSocket>;
  } | null;
  resolveTaskId(sdkSessionId: string): string | null;
}) {
  const owner = activeOwnerScopeKey();
  let closed = false;
  const current = () => !closed && owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending();
  const getUserDataDir = () => { if (!current()) throw new Error('CLAUDE_PROXY_OWNER_CHANGED'); return options.profileDir; };
  const subscriptions = options.subscriptions ?? null;
  const runtimeSecret = randomBytes(32).toString('base64url');
  const gatewaySecret = randomBytes(32).toString('base64url');
  const served = new Set<string>();
  const piRegistrations = new Set<() => void>();

  const rejection: InboundRejection = { status: 401, code: 'inbound_credentials_required',
    message: 'This local proxy only accepts requests from the agents Cindy started.' };
  const authorizeInbound = (ctx: InboundAdmissionCtx): InboundRejection | null => {
    if (!current()) return rejection;
    const piSessionId = header(ctx.headers, 'x-cindy-pi-session-id');
    if (piSessionId) {
      return authenticatePiProxySession(piSessionId, header(ctx.headers, 'x-cindy-pi-session-token')) ? null : rejection;
    }
    const key = header(ctx.headers, 'x-api-key');
    if (!key) return rejection;
    if (sameSecret(key, runtimeSecret)) {
      ctx.headers['x-api-key'] = CLAUDE_PROVIDER_AUTH_PLACEHOLDER_KEY;
      return null;
    }
    const gatewayKey = options.gateway()?.credential;
    if (sameSecret(key, gatewaySecret)) {
      if (!gatewayKey) return rejection;
      ctx.headers['x-api-key'] = gatewayKey;
      return null;
    }
    return gatewayKey && sameSecret(key, gatewayKey) ? null : rejection;
  };

  const silentRetry = createSilentEncryptedRetryStore({ getUserDataDir });
  const recovery = createAttachmentRecoveryService({ getUserDataDir,
    media: { ...hostBlobStore, ...hostMediaIngest, ...hostMediaJournal } });
  const ports: AnthropicCompatProxyHostPorts = {
    createAttachmentRecovery: (...args) => recovery.createAttachmentRecovery(...args),
    createRequestSizeController: (...args) => recovery.createRequestSizeController(...args),
    outboundFetch: (...args) => hostOutbound.outboundFetch(...args),
    resolveDesktopOutboundProxy: (...args) => resolveHostOutboundProxy(...args),
    isOpenAiSubscriptionProviderId: providerId => options.isOpenAiSubscriptionProviderId(providerId),
    isClaudeSubscriptionProviderId: (...args) => isClaudeSubscriptionProviderId(...args),
    isXaiSubscriptionProviderId: (...args) => isXaiSubscriptionProviderId(...args),
    subscriptionRequestAllowsFast: (...args) => options.fastRequestPolicy.subscriptionRequestAllowsFast(...args),
    withSubscriptionFastRequestPolicy: (...args) => options.fastRequestPolicy.withSubscriptionFastRequestPolicy(...args),
    ...(options.runtimeModelRequestPolicy ? {
      withRuntimeModelRequestPolicy: (...args: Parameters<NonNullable<AnthropicCompatProxyHostPorts['withRuntimeModelRequestPolicy']>>) =>
        options.runtimeModelRequestPolicy!.withRuntimeModelRequestPolicy(...args),
    } : {}),
    claudeUpstreamEndpoint: () => (current() ? options.gateway()?.endpoint ?? '' : ''),
    readSilentEncryptedRetrySettings: () => silentRetry.readSilentEncryptedRetrySettings(),
    forkCopilotH2KeepaliveWorker: () => forkHostCopilotH2KeepaliveWorker(),
    ...(subscriptions ? {
      getResponsesBridgeHandler: (...args) => subscriptions.bridge.getResponsesBridgeHandler(...args),
      getPiNativeSubscriptionHandler: (...args) => subscriptions.bridge.getPiNativeSubscriptionHandler(...args),
      resolvePiWebSocketUpstream: (...args) => subscriptions.piWebSocket.resolvePiWebSocketUpstream(...args),
      createPiWebSocketRequestPreparer: (...args) => subscriptions.piWebSocket.createPiWebSocketRequestPreparer(...args),
      piWebSocketTransforms: (...args) => subscriptions.piWebSocket.piWebSocketTransforms(...args),
    } satisfies Partial<AnthropicCompatProxyHostPorts> : {
      getResponsesBridgeHandler: () => ({ handle: async ({ res }) => refuseSubscriptionRoute(res) }),
      getPiNativeSubscriptionHandler: () => async ({ res }) => refuseSubscriptionRoute(res),
      resolvePiWebSocketUpstream: () => null,
      createPiWebSocketRequestPreparer: () => async () => { throw new Error('PI_WEBSOCKET_ROUTE_UNAVAILABLE'); },
      piWebSocketTransforms: () => { throw new Error('PI_WEBSOCKET_ROUTE_UNAVAILABLE'); },
    } satisfies Partial<AnthropicCompatProxyHostPorts>),
    authorizeInbound,
  };
  const proxy = createAnthropicCompatProxyHost(ports);
  proxy.setClaudeProxyGatewayKeyReader(() => (current() ? options.gateway()?.credential || null : null));
  proxy.setClaudeProxyOwnerBoundaryPendingChecker(isAppSessionBoundaryPending);
  proxy.setClaudeProxyOwnerScopeKeyReader(activeOwnerScopeKey);
  proxy.setClaudeProxySessionIdResolver((sdkSessionId) => {
    if (isAppSessionBoundaryPending()) return null;
    const taskId = options.resolveTaskId(sdkSessionId);
    if (taskId) served.add(taskId);
    return taskId;
  });

  return {
    ready: () => proxy.ensureAnthropicCompatProxyReady(),
    isReady: () => proxy.isAnthropicCompatProxyHandleReady(),
    endpoint: () => proxy.getClaudeEndpoint(),
    resolveAgentEndpoint: () => proxy.resolveClaudeAgentEndpoint(),
    piGatewayRequestAgent: proxy.piGatewayRequestAgent,
    inboundSecret: () => runtimeSecret,
    gatewayInboundSecret: () => gatewaySecret,
    registerPiProxySession: ((...args: Parameters<typeof registerPiProxySession>) => {
      if (!current()) throw new Error('CLAUDE_PROXY_OWNER_CHANGED');
      served.add(args[0]);
      const dispose = registerPiProxySession(...args);
      const release = () => { piRegistrations.delete(release); dispose(); };
      piRegistrations.add(release);
      return release;
    }) as typeof registerPiProxySession,
    closeSession(taskId: string) {
      clearClaudeSessionBackgroundActivity(taskId);
    },
    async close() {
      closed = true;
      for (const release of [...piRegistrations]) release();
      await proxy.disposeAnthropicCompatProxy();
      for (const taskId of served) {
        forgetClaudeSessionRoute(taskId);
        clearClaudeSessionBackgroundActivity(taskId);
      }
      served.clear();
    },
  };
}
