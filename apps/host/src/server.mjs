import { createHostService } from './service.mjs';
/**
 * Loopback HTTP API for the host.
 *
 * Every response is JSON. The listener is bound to 127.0.0.1 by the caller; this
 * module never decides exposure. Read endpoints require the profile bearer token
 * so another local account cannot read task data through a stray request.
 */

import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import fs from 'node:fs';
import path from 'node:path';

import { isAuthorized } from './api-token.mjs';
import { clientErrorMessage } from './client-error.mjs';
import { createIpcError } from '../../desktop/src/shared/ipc-errors.ts';
import { HOST_IM_STATUS_INVALIDATED, isImBindingReadChannel } from '../../desktop/src/shared/imClientControl.ts';
import { createLogger } from '../../desktop/src/main/logger.ts';
import { parseTypedError, typedErrorStatus } from './typed-error.mjs';
import { createWebAuth, isLoopbackRequest, CONNECT_PAGE, CONNECT_SCRIPT } from './web-auth.mjs';
import { buildWebShim } from './web-client-build.mjs';
import { SKILLHUB_LOCAL_STATE_CHANGED, SKILLHUB_PUBLISH_PROGRESS } from '@cindy/maker-shared/host-channel-contract';
import { HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_MANIFEST_PATH, HOST_IPC_PATH_PREFIX, hostIpcPath, isHostGhostMirrorPush } from '@cindy/maker-shared/host-ipc-registry';

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
const HOST_PROMPT_BUFFER_BYTES = 1024 * 1024;
const NATIVE_SKILL_UNINSTALL_PATH = HOST_IPC_PATH_PREFIX + encodeURIComponent('skillhub:uninstall');

function send(response, status, body, extraHeaders = {}) {
  response.writeHead(status, { ...JSON_HEADERS, ...extraHeaders });
  response.end(JSON.stringify(body));
}

/**
 * @param {{
 *   token: string,
 *   probe: () => Promise<unknown> | unknown,
 * }} deps
 */
/** Cookie auth for the bundled web client; the bearer stays the CLI path. */
function isWebAuthorized(request, deps) {
  if (isAuthorized(request.headers.authorization, deps.token)) return true;
  return deps.webAuth.accepts(request.headers.cookie);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
};

/** Serve the prebuilt renderer and inject the host shim before the app entry. */
function serveWebApp(request, response, deps, urlPath) {
  const root = deps.webDir;
  const relative = urlPath === '/' ? '/index.html' : urlPath;
  const file = path.join(root, path.normalize(relative).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(root) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    response.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ error: 'not_found' }));
    return;
  }
  let body = fs.readFileSync(file);
  if (relative === '/index.html') {
    // The shim must run before the app module: it defines window.electronAPI.
    const boot = JSON.stringify(typeof deps.bootValues === 'function' ? deps.bootValues() : (deps.bootValues ?? {})).replace(/</g, '\\u003c');
    const html = body.toString('utf8')
      .replace(/<head([^>]*)>/, `<head$1><script>window.__cindyBoot=${boot};</script><script src="/shim.js"></script>`);
    body = Buffer.from(html, 'utf8');
  }
  response.writeHead(200, {
    'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
    'cache-control': 'no-store',
  });
  if (request?.method === 'HEAD') {
    response.end();
    return;
  }
  response.end(body);
}

export function createHostServer(input) {
  const deps = { ...input, webAuth: input.webAuth ?? createWebAuth() };
  const service = input.service ?? createHostService(deps);
  // One compilation per Host, shared by concurrent page loads. A failed build
  // may be retried after its source/dependency is repaired.
  let shimBuild;
  let stopping = false;
  let ownerPaused = false;
  let ownerDrainGeneration = 0;
  let activeRequests = 0;
  const drainWaiters = new Set();
  const ownerRequests = new Set();
  let logoutFlight;
  let authDrain;
  const ownerRequestUnavailable = () => stopping || ownerPaused || !!logoutFlight || deps.isOwnerReady?.() === false;
  const cancelPendingAuth = () => authDrain ??= Promise.resolve().then(() => deps.cancelPendingAuth?.());
  const unsubscribeSessions = deps.webAuth.onSessionRevoke?.(caller => deps.releaseAuthCaller?.(caller));
  const log = deps.serverLog ?? createLogger('host-server');
  // Only the step and the error's code or name: a message can carry account or sign-in details.
  const signOutStep = (step, run) => {
    const warn = (error) => {
      const code = typeof error?.code === 'string' ? error.code : (error instanceof Error ? error.name : typeof error);
      log.warn('a sign-out step failed; the sign-out continues', { step, error: code });
    };
    try { return Promise.resolve(run()).catch(warn); }
    catch (error) { warn(error); return Promise.resolve(); }
  };
  const logout = () => {
    if (logoutFlight) return logoutFlight;
    ownerDrainGeneration++;
    // The owner boundary's stop comes first (agent/owner-boundary.ts): a turn that fails on the
    // teardown below is an interruption, not an ended turn with an error row. Once begun, the boundary
    // must reach dispose: whatever fails before it, deps.logout() still runs (its runOwnerBoundary
    // disposes the stopped input runtime, which rebuilds it) and the stop is released.
    const releaseStop = deps.beginOwnerBoundaryStop?.() ?? (() => {});
    // Revoke browser streams immediately and drain existing database callers before the owner runtime
    // closes. Concurrent sign-out clicks share a result. As in runOwnerBoundary, each step runs whatever
    // the one before it did: a failed revoke must not leave the platform client open, nor a sign-in in
    // progress that completes after the sign-out. A step that fails is not the logout's failure: the user
    // still signs out, and the logout's own result (or error) is what the caller gets.
    const revoked = signOutStep('revoke web sessions', () => deps.webAuth.clear());
    const closed = signOutStep('close platform client', () => deps.platformClient?.()?.close());
    logoutFlight = Promise.all([revoked, closed])
      .then(() => signOutStep('cancel pending sign-in', () => cancelPendingAuth()))
      .then(() => Promise.all([...ownerRequests])).then(() => deps.logout())
      .finally(() => { releaseStop(); logoutFlight = undefined; });
    return logoutFlight;
  };
  const server = createServer(async (request, response) => {
    activeRequests++;
    const ingressOwnerDrain = ownerDrainGeneration;
    let finishOwnerRequest;
    try {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const isTrustedNativeClient = () => isLoopbackRequest(request) && !request.headers.origin
        && isAuthorized(request.headers.authorization, deps.token)
        && Boolean(deps.instanceId && request.headers['x-cindy-host-instance'] === deps.instanceId);
      const nativeUninstallDrain = request.method === 'POST' && url.pathname === NATIVE_SKILL_UNINSTALL_PATH
        && deps.isNativeSkillDraining?.() && (stopping || ownerPaused || logoutFlight || deps.isOwnerReady?.() === false)
        && isTrustedNativeClient();
      if (stopping && !nativeUninstallDrain) { send(response, 503, { error: 'host_stopping' }, { connection: 'close' }); return; }
      response.setHeader('referrer-policy', 'no-referrer');
      response.setHeader('x-content-type-options', 'nosniff');
      response.setHeader('x-frame-options', 'DENY');
      if (!isLoopbackRequest(request)) { send(response, 403, { error: 'origin_not_allowed' }); return; }
      // An updating Desktop reconnects to the *same* backend. Do not execute a
      // stale client's writes after another Host reuses its address. Existing
      // clients without the optional header retain the original recovery path.
      const expectedInstance = request.headers['x-cindy-host-instance'];
      if (expectedInstance !== undefined) {
        if (!isAuthorized(request.headers.authorization, deps.token)) { send(response, 401, { error: 'unauthorized' }); return; }
        if (!deps.instanceId || expectedInstance !== deps.instanceId) {
          send(response, 409, { error: 'host_instance_changed' }); return;
        }
      }
      if (request.method === 'POST' && url.pathname === '/control/attachment') {
        if (!isAuthorized(request.headers.authorization, deps.token)) { send(response, 401, { error: 'unauthorized' }); return; }
        const health = await deps.probe();
        // Optional routes this build offers beyond the attachment contract. A desktop
        // that sees none keeps its own handlers instead of proxying a route the Host
        // does not have (older Hosts answer 404 to the mirror and composer routes).
        send(response, 200, { protocol: 1, instanceId: deps.instanceId, pid: health.pid,
          ready: health.runtime?.state === 'ready', remoteReady: health.remote?.status === 'online',
          clientHandoffReady: health.clientHandoffReady === true,
          capabilities: ['ghosts-mirrors', 'ghosts-composer-list'] });
        return;
      }
      if (request.method === 'POST' && url.pathname === HOST_IPC_MANIFEST_PATH) {
        if (!isAuthorized(request.headers.authorization, deps.token)) { send(response, 401, { error: 'unauthorized' }); return; }
        // Mismatches were rejected above; the manifest additionally requires the pin.
        if (expectedInstance === undefined) { send(response, 428, { error: 'host_instance_required' }); return; }
        if (!deps.ipcRoute) { send(response, 404, { error: 'not_found' }); return; }
        send(response, 200, deps.ipcRoute.manifest());
        return;
      }
      const cleanSignedOutRelaunchIdleBody = (pathname) => {
        if (pathname === '/api/relaunch/blocking-activity') return { busy: false };
        if (pathname === '/api/relaunch/blocking-summary') return { busy: false, categories: [], companionNames: [] };
        if (pathname === '/api/relaunch/status') {
          return { busy: false, activeTaskCount: 0, hasNonResumableBackgroundWork: false };
        }
        return null;
      };
      const imControl = [
        '/control/telegram', '/control/feishu', '/control/discord',
        '/control/im-client/telegram', '/control/im-client/feishu', '/control/im-client/discord',
      ].includes(url.pathname);
      const ownerRequest = imControl || (url.pathname.startsWith('/api/') && !url.pathname.startsWith('/api/auth/') && url.pathname !== '/api/me')
        || ['/control/platform', '/control/remote', '/events', '/chat', '/sessions', '/plugins'].includes(url.pathname) || url.pathname.startsWith('/sessions/');
      if (ownerRequest) {
        if (!nativeUninstallDrain && (ownerPaused || logoutFlight || deps.isOwnerReady?.() === false)) {
          if (request.method === 'POST' && url.pathname.startsWith('/api/relaunch/')) {
            if (!isWebAuthorized(request, deps)) { send(response, 401, { error: 'unauthorized' }); return; }
            if (!isTrustedNativeClient()) {
              send(response, 403, { error: 'PERMISSION_DENIED', message: '[PERMISSION_DENIED] A trusted desktop renderer is required' });
              return;
            }
            if (!ownerPaused && !logoutFlight && deps.isCleanlySignedOutIdle?.() === true) {
              const idleBody = cleanSignedOutRelaunchIdleBody(url.pathname);
              if (idleBody) { send(response, 200, idleBody); return; }
              send(response, 404, { error: 'not_found' }); return;
            }
            send(response, 409, {
              error: 'owner_runtime_unavailable',
              ...(deps.ownerUnavailableReason?.() ?? { reason: 'HOST_RUNTIME_TRANSITIONING' }),
            });
            return;
          }
          // Why, when the Host can say it (coexistence plan A: its start was refused because a desktop
          // uses this profile): a reason code and a sentence for the window. Older clients read only `error`.
          send(response, 409, { error: 'owner_runtime_unavailable', ...(deps.ownerUnavailableReason?.() ?? {}) }); return;
        }
        const completion = new Promise(resolve => { finishOwnerRequest = resolve; });
        ownerRequests.add(completion);
        finishOwnerRequest = (() => { const complete = finishOwnerRequest;
          return () => { ownerRequests.delete(completion); complete(); }; })();
      }
      if (request.method === 'POST' && url.pathname === '/control/platform') {
        if (!isAuthorized(request.headers.authorization, deps.token)) { send(response, 401, { error: 'unauthorized' }); return; }
        if (!deps.instanceId || expectedInstance !== deps.instanceId) { send(response, 409, { error: 'host_instance_changed' }); return; }
        if (!deps.platformClient?.()) { send(response, 409, { error: 'platform_client_unavailable' }); return; }
        const body = await readJson(request);
        send(response, 200, await deps.platformClient().control(body.action, body.client));
        return;
      }
      if (request.method === 'POST' && url.pathname === '/control/remote') {
        if (!isAuthorized(request.headers.authorization, deps.token)) { send(response, 401, { error: 'unauthorized' }); return; }
        const body = await readJson(request);
        if (body.instanceId !== deps.instanceId || !deps.instanceId) { send(response, 409, { error: 'host_instance_changed' }); return; }
        if (!deps.remoteControl || logoutFlight || deps.isOwnerReady?.() === false) { send(response, 409, { error: 'owner_runtime_unavailable' }); return; }
        send(response, 200, await deps.remoteControl(body.action, body));
        return;
      }
      if (request.method === 'POST' && imControl) {
        const clientCall = url.pathname.startsWith('/control/im-client/');
        const provider = url.pathname.slice(url.pathname.lastIndexOf('/') + 1);
        if (!isAuthorized(request.headers.authorization, deps.token)) { send(response, 401, { error: 'unauthorized' }); return; }
        if (expectedInstance === undefined) { send(response, 428, { error: 'host_instance_required' }); return; }
        const control = deps[`${provider}Control`];
        if (!control) { send(response, 404, { error: 'not_found' }); return; }
        // IM credentials are only accepted from the authenticated local CLI or Main, never a web origin.
        if (request.headers.origin) { send(response, 403, { error: 'origin_not_allowed' }); return; }
        if (clientCall && !isTrustedNativeClient()) { send(response, 403, { error: 'PERMISSION_DENIED' }); return; }
        const ingress = clientCall ? deps.readOwnerStamp?.() : null;
        const holdGeneration = deps.profileHoldGeneration?.();
        const initiallyHeld = Boolean(deps.profileHold?.());
        const matchesOwner = expected => Boolean(ingress?.dataOwnerId && expected?.dataOwnerId === ingress.dataOwnerId
          && expected.ownerGeneration === ingress.ownerGeneration);
        const ownerAdmissionFailure = () => {
          if (clientCall && !matchesOwner(deps.readOwnerStamp?.())) return 'owner_scope_changed';
          if (ownerRequestUnavailable()) return 'owner_runtime_unavailable';
          return null;
        };
        const rejectUnavailableOwner = () => {
          const failure = ownerAdmissionFailure();
          if (!failure) return false;
          send(response, 409, { error: failure });
          return true;
        };
        let body;
        try { body = await readJson(request, clientCall ? 32 * 1024 : 1024); } catch {
          send(response, 400, { error: `invalid_${provider}_request` }); return;
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          send(response, 400, { error: `invalid_${provider}_request` }); return;
        }
        if (clientCall && !matchesOwner(body.owner)) {
          send(response, 409, { error: 'owner_scope_changed' }); return;
        }
        if (rejectUnavailableOwner()) return;
        if (clientCall && typeof body.action === 'string' && body.action.startsWith('official-')) {
          send(response, 501, { error: 'UNSUPPORTED_CAPABILITY' }); return;
        }
        const assertWritable = () => {
          const failure = clientCall ? ownerAdmissionFailure() : null;
          if (failure === 'owner_scope_changed') throw createIpcError('OWNER_CHANGED', 'The active account changed');
          if (failure === 'owner_runtime_unavailable') throw createIpcError('PRECONDITION_FAILED', 'The Host account is not ready');
          if (initiallyHeld || deps.profileHold?.() || deps.profileHoldGeneration?.() !== holdGeneration) {
            throw createIpcError('PRECONDITION_FAILED', 'Profile availability changed');
          }
        };
        try {
          if (!['list', 'channels', 'channel-access', 'official-list'].includes(body.action) &&
              !(clientCall && provider === 'telegram' && body.action === 'list-bindings')) assertWritable();
          const result = await control(body, { nativeClient: Boolean(clientCall), assertWritable });
          if (clientCall && rejectUnavailableOwner()) return;
          send(response, 200, result);
        } catch (error) {
          if (clientCall && rejectUnavailableOwner()) return;
          // Only fixed codes leave this credential ingress.
          const code = parseTypedError(error)?.code;
          const status = code ? typedErrorStatus(code) : null;
          send(response, status ?? 500, { error: status ? code : `${provider}_request_failed` });
        }
        return;
      }
      if (request.method === 'POST' && url.pathname === '/control/stop') {
        if (!isAuthorized(request.headers.authorization, deps.token)) { send(response, 401, { error: 'unauthorized' }); return; }
        const body = await readJson(request);
        if (!deps.instanceId || body.instanceId !== deps.instanceId || typeof deps.requestStop !== 'function') {
          send(response, 409, { error: 'host_instance_changed' }); return;
        }
        response.once('finish', () => deps.requestStop());
        send(response, 202, { stopping: true });
        return;
      }
      if ((ownerPaused || logoutFlight) && ['/web/pair', '/web/session'].includes(url.pathname)) {
        send(response, 409, { error: 'owner_runtime_unavailable' }); return;
      }
      if (request.method === 'POST' && url.pathname === '/web/pair') {
        if (!isAuthorized(request.headers.authorization, deps.token)) { send(response, 401, { error: 'unauthorized' }); return; }
        send(response, 200, { code: deps.webAuth.pair() });
        return;
      }
      if (request.method === 'POST' && url.pathname === '/web/session') {
        const body = await readJson(request);
        // Logout can begin while a request body is arriving.
        if (ownerPaused || logoutFlight) { send(response, 409, { error: 'owner_runtime_unavailable' }); return; }
        const session = deps.webAuth.exchange(body.code);
        if (!session) { send(response, 401, { error: 'pairing_expired' }); return; }
        send(response, 200, { connected: true }, { 'set-cookie': `cindy_host_web=${session}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200` });
        return;
      }
      if ((request.method === 'GET' || request.method === 'HEAD') && (url.pathname === '/connect' || url.pathname === '/connect.js'
        || (url.pathname === '/' && !isWebAuthorized(request, deps)))) {
        const script = url.pathname === '/connect.js';
        response.writeHead(200, { 'content-type': script ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        response.end(request.method === 'HEAD' ? undefined : script ? CONNECT_SCRIPT : CONNECT_PAGE);
        return;
      }

      // Resolve the bundle per request: a desktop build can remove and rebuild it
      // while the host keeps running, and a restart should not be required.
      const webRoot = typeof deps.webDir === 'function' ? deps.webDir() : deps.webDir;
      if (webRoot && (request.method === 'GET' || request.method === 'HEAD')
        && (url.pathname === '/' || url.pathname === '/shim.js' || url.pathname.startsWith('/assets/'))) {
        if (url.pathname === '/shim.js') {
          if (!deps.shimPath || !fs.existsSync(deps.shimPath)) {
            send(response, 404, { error: 'shim_missing' });
            return;
          }
          shimBuild ??= (deps.shimPrebuilt
            ? fs.promises.readFile(deps.shimPath, 'utf8')
            : buildWebShim(deps.shimPath)).catch(error => { shimBuild = undefined; throw error; });
          const shim = await shimBuild;
          response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
          response.end(request.method === 'HEAD' ? undefined : shim);
          return;
        }
        serveWebApp(request, response, { ...deps, webDir: webRoot }, url.pathname);
        return;
      }

      if (request.method === 'POST' && url.pathname.startsWith('/api/')) {
        if (!isWebAuthorized(request, deps)) {
          send(response, 401, { error: 'unauthorized' }); return;
        }
        // A 1 MiB Skill body can expand to six times its size in JSON escapes.
        const skillEdit = url.pathname === hostIpcPath('skillhub:write-file') && isTrustedNativeClient();
        const body = await readJson(request, skillEdit ? 6 * (1024 * 1024 + 32768) + 4096 : undefined);
        if (url.pathname === '/api/auth/logout') {
          const result = await logout();
          send(response, 200, result, { 'set-cookie': 'cindy_host_web=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
          return;
        }
        const caller = deps.webAuth.caller?.(request.headers.cookie)
          ?? (isAuthorized(request.headers.authorization, deps.token) ? `local-api:${deps.instanceId}` : null);
        if (url.pathname.startsWith(HOST_IPC_PATH_PREFIX)) {
          if (!deps.ipcRoute) { send(response, 404, { error: 'not_found' }); return; }
          let channel;
          try { channel = decodeURIComponent(url.pathname.slice(HOST_IPC_PATH_PREFIX.length)); } catch { channel = ''; }
          const imBindingRead = isImBindingReadChannel(channel);
          const trustedNativeClient = isTrustedNativeClient();
          const documentFromUntrusted = (imBindingRead || (expectedInstance !== undefined
            && request.headers[HOST_IPC_CALLER_DOCUMENT_HEADER] !== undefined)) && !trustedNativeClient;
          if (nativeUninstallDrain && body?.args?.[0]?.phase !== 'settle') {
            send(response, 409, { error: 'owner_runtime_unavailable' });
            return;
          }
          const controller = new AbortController();
          const onAborted = () => controller.abort();
          const onClose = () => { if (!response.writableEnded) controller.abort(); };
          request.once('aborted', onAborted);
          response.once('close', onClose);
          // Re-check after wiring listeners in case the client disconnected while
          // readJson() was settling (do not inspect request.destroyed, which Node
          // sets true after normal POST body completion).
          if (request.aborted || response.destroyed || response.closed) controller.abort();
          try {
            const routed = await deps.ipcRoute.handle({
              channel, caller: documentFromUntrusted ? null : caller, headers: request.headers, body,
              signal: controller.signal, trustedNativeClient,
              ...(imBindingRead && trustedNativeClient && {
                ownerRuntimeIsCurrent: () => ingressOwnerDrain === ownerDrainGeneration && !ownerRequestUnavailable(),
              }),
            });
            const finalizeReply = routed.prepareReply && !response.destroyed && await routed.prepareReply();
            if (!response.writableEnded && !response.destroyed) {
              const result = finalizeReply ? finalizeReply() : routed;
              send(response, result.status, result.body);
            }
          } finally {
            request.off('aborted', onAborted);
            response.off('close', onClose);
          }
          return;
        }
        const trustedNativeClient = isTrustedNativeClient();
        const routed = await service(url.pathname, body, { caller, trustedNativeClient });
        if (!response.writableEnded && !response.destroyed) {
          const result = routed.finalizeReply?.() ?? routed;
          send(response, result.status, result.body);
        }
        return;
      }

      if (request.method === 'GET' && url.pathname === '/events') {
        if (!isWebAuthorized(request, deps)) {
          send(response, 401, { error: 'unauthorized' });
          return;
        }
        request.socket?.setNoDelay(true);
        const versioned = url.searchParams.get('protocol') === '2';
        response.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store, no-transform',
          'x-accel-buffering': 'no',
          connection: 'keep-alive',
          ...(versioned ? { 'x-cindy-event-protocol': '2' } : {}),
        });
        const native = isTrustedNativeClient();
        const requestedOwner = request.headers['x-cindy-host-owner'];
        const requestedGeneration = Number(request.headers['x-cindy-host-owner-generation']);
        const writeEvent = (event, live = false) => {
          // Preserve the shared cursor sequence without disclosing a private channel or payload.
          // SkillHub local-state pushes stay visible to web clients but never carry the owner stamp.
          const owner = event.ownerStamp;
          const privateEvent = deps.requiresNativeOwnerEvent?.(event) === true;
          const current = privateEvent && native ? deps.readSessionOwnerStamp?.() : undefined;
          const matchesCurrent = !!current?.dataOwnerId && owner?.dataOwnerId === current.dataOwnerId
            && owner.ownerGeneration === current.ownerGeneration;
          const matchesSubscription = typeof requestedOwner === 'string' && current?.dataOwnerId === requestedOwner
            && current?.ownerGeneration === requestedGeneration;
          if (live && versioned && matchesCurrent && !matchesSubscription && typeof requestedOwner === 'string'
            && Number.isSafeInteger(requestedGeneration)) {
            response.end();
            return;
          }
          const hideOwnerEvent = privateEvent && (
            !matchesCurrent || !matchesSubscription
          );
          const visible = hideOwnerEvent || (!native && event.type === 'plugin_push'
            && (isHostGhostMirrorPush(event.channel) || event.channel === HOST_IM_STATUS_INVALIDATED || event.channel === 'maker:goal:status-changed'
              || event.channel === SKILLHUB_PUBLISH_PROGRESS))
            ? { type: 'host_event_hidden', seq: event.seq }
            : !native && event.type === 'plugin_push' && event.channel === SKILLHUB_LOCAL_STATE_CHANGED
              ? { ...event, ownerStamp: undefined } : event;
          const idLine = event.seq != null ? `id: ${event.seq}\n` : '';
          response.write(`${idLine}data: ${JSON.stringify(visible)}\n\n`);
        };
        response.write(': connected\n\n');
        response.flush?.();

        const sinceHeader = request.headers['last-event-id'];
        const sinceQuery = url.searchParams.get('since') ?? url.searchParams.get('lastEventId') ?? url.searchParams.get('after');
        const sinceVal = sinceHeader ?? sinceQuery;
        if (versioned) {
          const replay = deps.events.replay({ since: sinceVal, runtime: url.searchParams.get('runtime') });
          const { events, ...cursor } = replay;
          response.write(`data: ${JSON.stringify({ type: 'host_stream', phase: 'start', ...cursor })}\n\n`);
          for (const item of events) writeEvent(item);
          response.write(`data: ${JSON.stringify({ type: 'host_stream', phase: 'ready', ...cursor })}\n\n`);
        } else if (sinceVal !== null && sinceVal !== undefined && sinceVal !== '') {
          const sinceSeq = parseInt(sinceVal, 10);
          if (!Number.isNaN(sinceSeq) && typeof deps.events.getEventsSince === 'function') {
            const missed = deps.events.getEventsSince(sinceSeq);
            for (const item of missed) writeEvent(item);
            response.flush?.();
          }
        }

        const unsubscribeNativeProgress = versioned && url.searchParams.get('nativeSkillProgress') === '1'
          && isTrustedNativeClient() ? deps.events.subscribeNativeProgress?.(event => {
            if (response.writableEnded || response.destroyed || response.writableLength > HOST_PROMPT_BUFFER_BYTES
              || !isTrustedNativeClient()) return;
            // Only installation progress belongs on this subscription; other native events never
            // ride it into a window.
            if (!event?.progress || typeof event.progress !== 'object') return;
            // Installation progress carries the initiating owner and is written here, not in the
            // replayable stream. Compare it with the Host's authoritative owner on every frame: a
            // switch or hold must not hand the previous account's skill names and paths to a new
            // owner's connection, and a connection that subscribed for another owner gets nothing.
            // A connection without an owner subscription has no claim to the event either.
            const current = deps.readSessionOwnerStamp?.();
            const stamp = event.ownerStamp;
            if (!current?.dataOwnerId || typeof requestedOwner !== 'string'
              || stamp?.dataOwnerId !== current.dataOwnerId
              || stamp.ownerGeneration !== current.ownerGeneration
              || requestedOwner !== current.dataOwnerId
              || requestedGeneration !== current.ownerGeneration) return;
            response.write('data: ' + JSON.stringify({ ...event, type: 'host_skill_progress' }) + '\n\n');
            response.flush?.();
          }) : undefined;
        const unsubscribe = deps.events.subscribe((event) => {
          if (response.writableEnded) return;
          if (!isWebAuthorized(request, deps)) { response.end(); return; }
          writeEvent(event, true);
          response.flush?.();
        });
        // Confirmations go to one authenticated controller and never enter the
        // replay buffer. Disconnect cancels its pending answers; replay cannot
        // resurrect an old permission dialog.
        const confirmationCaller = deps.webAuth.caller?.(request.headers.cookie)
          ?? (isAuthorized(request.headers.authorization, deps.token) ? `local-api:${deps.instanceId}` : null);
        const disconnectController = confirmationCaller && versioned && url.searchParams.get('confirmations') === '1' ? deps.connectController?.(confirmationCaller, event => {
          if (response.writableEnded || response.destroyed || response.writableLength > HOST_PROMPT_BUFFER_BYTES || !isWebAuthorized(request, deps)) return false;
          const written = response.write(`data: ${JSON.stringify({ type: 'host_prompt', channel: event.channel, payload: event.payload })}\n\n`);
          response.flush?.();
          return written || response.writableLength === 0;
        }) : undefined;
        const keepAlive = setInterval(() => {
          if (response.writableEnded) return;
          if (!isWebAuthorized(request, deps)) { response.end(); return; }
          response.write(': ping\n\n');
        }, 15_000);
        const revoke = deps.webAuth.onRevoke(() => response.end());
        request.on('close', () => {
          disconnectController?.();
          revoke();
          clearInterval(keepAlive);
          unsubscribe();
          unsubscribeNativeProgress?.();
        });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/health') {
        if (!isWebAuthorized(request, deps)) {
          send(response, 200, { status: 'ok', service: 'cindy-host' });
          return;
        }
        const health = await deps.probe();
        // Plugin identities are local diagnostics. Browser pairing does not grant this read.
        const localClient = request.headers.origin === undefined && isAuthorized(request.headers.authorization, deps.token);
        const legacyPluginApprovals = localClient ? deps.legacyPluginApprovals?.() : undefined;
        const pluginChromium = localClient ? deps.pluginChromium?.() : undefined;
        send(response, 200, { ...health,
          ...(legacyPluginApprovals === undefined ? {} : { legacyPluginApprovals }),
          ...(pluginChromium === undefined ? {} : { pluginChromium }),
        });
        return;
      }

      if (request.method === 'POST' && url.pathname === '/chat') {
        if (!isWebAuthorized(request, deps)) {
          send(response, 401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' });
          return;
        }
        await deps.chat(request, response);
        return;
      }

      if (request.method === 'GET' && url.pathname.startsWith('/sessions/') && url.pathname.endsWith('/messages')) {
        if (!isAuthorized(request.headers.authorization, deps.token)) {
          send(response, 401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' });
          return;
        }
        const sessionId = decodeURIComponent(url.pathname.slice('/sessions/'.length, -'/messages'.length));
        const limit = Math.min(Number(url.searchParams.get('limit') ?? 200) || 200, 500);
        send(response, 200, { messages: await deps.history(sessionId, limit) });
        return;
      }

      if ((request.method === 'GET' && (url.pathname === '/sessions' || url.pathname === '/me' || url.pathname === '/plugins'))
        || (request.method === 'POST' && url.pathname === '/logout')) {
        if (!isAuthorized(request.headers.authorization, deps.token)) {
          send(response, 401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' });
          return;
        }
        if (url.pathname === '/me') {
          send(response, 200, await deps.me());
          return;
        }
        if (url.pathname === '/plugins') {
          send(response, 200, deps.listPlugins());
          return;
        }
        if (url.pathname === '/logout') {
          const result = await logout();
          send(response, 200, result);
          return;
        }
        send(response, 200, { sessions: await deps.listSessions() });
        return;
      }

      send(response, 404, { error: 'not_found' });
    } catch (error) {
      if (response.headersSent) {
        response.end();
        return;
      }
      // A typed error whose code is in the shared table answers with its status and code
      // (typed-error.mjs, as the IPC route). The message stays the whole `[CODE] message`: the web
      // client reads the code from the response text (apps/web/shim.js requestHost). Anything else
      // stays the 500 below.
      const typed = parseTypedError(error);
      const status = typed ? typedErrorStatus(typed.code) : null;
      if (typed && status !== null) { send(response, status, { error: typed.code, message: `[${typed.code}] ${typed.message}`, ...(typed.reason && { reason: typed.reason }) }); return; }
      send(response, 500, { error: 'internal_error', message: clientErrorMessage(error) });
    } finally {
      finishOwnerRequest?.();
      activeRequests--;
      if (!activeRequests) {
        for (const resolve of drainWaiters) resolve();
        drainWaiters.clear();
      }
    }
  });
  const platformSockets = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024, perMessageDeflate: false });
  server.on('upgrade', (request, socket, head) => {
    // Native-client channel: no web cookie, cross-origin caller, or unpinned Host.
    if (request.url !== '/control/platform/socket' || stopping || ownerPaused || logoutFlight
      || !isLoopbackRequest(request) || request.headers.origin
      || !isAuthorized(request.headers.authorization, deps.token)
      || !deps.instanceId || request.headers['x-cindy-host-instance'] !== deps.instanceId
      || deps.isOwnerReady?.() === false || !deps.platformClient?.()) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return;
    }
    const bridge = deps.platformClient();
    platformSockets.handleUpgrade(request, socket, head, ws => {
      void bridge.accept(ws).catch(() => ws.terminate());
    });
  });
  server.once('close', () => { for (const socket of platformSockets.clients) socket.terminate(); platformSockets.close(); });
  // Stop accepting new work first. The caller closes SSE connections after the
  // queue and runtime have drained; they do not keep database requests in flight.
  const stopAccepting = async (nativeHandoff) => {
    stopping = true;
    // Reject queued and in-flight platform calls before HTTP drains them.
    deps.platformClient?.()?.close();
    for (const socket of platformSockets.clients) socket.terminate();
    try {
      if (nativeHandoff) await nativeHandoff;
    } finally {
      server.close();
      const drained = activeRequests ? new Promise(resolve => drainWaiters.add(resolve)) : Promise.resolve();
      await Promise.all([cancelPendingAuth(), drained]);
    }
  };
  const freezeOwnerRequests = () => {
    if (!ownerPaused) ownerDrainGeneration++;
    ownerPaused = true;
  };
  const pauseOwnerRequests = () => {
    freezeOwnerRequests();
    deps.platformClient?.()?.close();
    for (const socket of platformSockets.clients) socket.terminate();
    deps.webAuth.clear();
    return Promise.all([cancelPendingAuth(), Promise.allSettled([...ownerRequests])]);
  };
  const resumeOwnerRequests = () => {
    ownerPaused = false;
    authDrain = undefined;
  };
  server.once('close', () => unsubscribeSessions?.());
  return Object.assign(server, { stopAccepting, freezeOwnerRequests, pauseOwnerRequests, resumeOwnerRequests });
}

/** Bound request memory before parsing; aborted requests must not hang forever. */
async function readJson(request, limit = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error('request too large');
    chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
}
