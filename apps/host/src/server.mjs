import { registerTerminalStream } from './ipc/deviceTerminalStreamCore.ts';
import { registerModelProgress } from './ipc/modelProgressCore.ts';
import { randomBytes, verify, createPublicKey } from 'node:crypto';
import { createHostMarketInstallProgressFrame, createHostWallpaperProgressFrame, hostWallpaperProgressHeaders } from '@cindy/maker-shared/host-event-stream';
import { MODEL_CONNECTION_HEADER, MODEL_DOCUMENT_CONTROL, MODEL_DOCUMENT_LIMIT } from '../../desktop/src/shared/officialModelPaging.ts';
import { captureSshTaskRequest } from './ipc-bindings/ssh-task-request.ts';
import { runRegionalControl, runSignedRegionalControl } from './ipc/document-lifetime.ts';
import {
  DOCUMENT_SCOPED_IM_PUSH_CHANNELS,
  REGIONAL_PUSH_CHANNELS,
  WECHAT_AUTHORIZATION_PUSH_CHANNEL,
} from '../../desktop/src/main/im/regionalPushDelivery.ts';
import { parseGuestAdoptionRequest } from '../../desktop/src/shared/guestAdoption.js';
import { createHostService } from './service.mjs';
import { isOwnerScopedHostEvent } from './events.mjs';

import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import fs from 'node:fs';
import path from 'node:path';

import { isAuthorized } from './api-token.mjs';
import { hostPackagedReleaseIdentity } from './runtime-layout.mjs';
import { clientErrorMessage } from './client-error.mjs';
import { DOCUMENT_LIFETIME_CONTROL } from '../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { isHostPreferencePush } from '../../desktop/src/main/hostPluginPushDelivery.js';
import { createIpcError } from '../../desktop/src/shared/ipc-errors.ts';
import { HOST_START_FAILURE_REASONS } from '../../desktop/src/shared/hostStartFailure.ts';
import { hostRemoteTargetCapability } from '../../desktop/src/shared/hostRemoteTargets.ts';
import { HOST_IM_STATUS_INVALIDATED, isNativeImBindingChannel } from '../../desktop/src/shared/imClientControl.ts';
import { createLogger } from '../../desktop/src/main/logger.ts';
import { parseTypedError, typedErrorStatus } from './typed-error.mjs';
import { bindConsentTransport, isConsentPath } from './agent/wave4/privacyConsentCore.js';
import { createWebAuth, isLoopbackRequest, CONNECT_PAGE, CONNECT_SCRIPT } from './web-auth.mjs';
import { buildWebShim } from './web-client-build.mjs';
import {
  HOST_DB_SLIMMING_STARTUP_PROGRESS as dbSlimmingStartup,
  HOST_MIGRATION_PROGRESS as migration,
  HOST_WORKSPACE_MIGRATION_PROGRESS as workspaceMigration,
  SKILLHUB_LOCAL_STATE_CHANGED,
  SKILLHUB_PUBLISH_PROGRESS,
} from '@cindy/maker-shared/host-channel-contract';
import {
  HOST_GIT_WATCH_STREAM_HEADER,
  HOST_GUEST_ADOPTION_CAPABILITY,
  HOST_WINDOW_KEY_HEADER,
  HOST_IPC_CALLER_DOCUMENT_HEADER,
  HOST_IPC_DOCUMENT_POLICY,
  HOST_IPC_MANIFEST_PATH,
  HOST_IPC_PATH_PREFIX,
  HOST_STARTUP_RESUME_CAPABILITY,
  captureTrafficOpenSigningMessage,
  captureTrafficRetireSigningMessage,
  hostIpcPath,
  isCaptureTrafficWindowRole,
  isCompanionCloudChannel,
  isHostGhostMirrorPush,
  validateCaptureTrafficStreams,
} from '@cindy/maker-shared/host-ipc-registry';
import { PROFILE_UPDATE_CHANNEL, PROFILE_UPDATE_BODY_LIMIT } from '@cindy/maker-shared/host-ipc-registry';
import { desktopUploadLimit } from './assembly/appearanceUpload.ts';
import { readControlStopIntent } from './agent/hostStopCore.ts';
import { runHostRequest } from './agent/profile-hold.ts';
import { webRosterEvent } from './plugins/web-roster.ts';

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
const HOST_PROMPT_BUFFER_BYTES = 1024 * 1024;
const HOST_SERVER_KEEP_ALIVE_TIMEOUT_MS = 65_000;
const HOST_SERVER_HEADERS_TIMEOUT_MS = 70_000;
const SHUTDOWN_REQUEST_GRACE_MS = 5_000;
const STOP_WHEN_IDLE_WAIT_MS = 30_000;
const NATIVE_SKILL_UNINSTALL_PATH = HOST_IPC_PATH_PREFIX + encodeURIComponent('skillhub:uninstall');
const CREDENTIAL_SWITCH_PUSH_CHANNELS = new Set([
  'maker:session-credential-switch-applied',
  'maker:session-credential-switch-failed',
]);
const OWNER_UNAVAILABLE_REASON_CODES = new Set([...HOST_START_FAILURE_REASONS, 'HOST_RUNTIME_TRANSITIONING']);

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

const HOST_CONNECT_PAGE_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "script-src-attr 'none'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const HOST_WEB_APP_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'",
  "script-src-attr 'none'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "img-src 'self' data: blob: https: http:",
  "media-src 'self' data: blob: https: http:",
  "font-src 'self' data: https:",
  "connect-src 'self' blob: https: wss:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "frame-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

function serializeBootScript(deps) {
  const boot = JSON.stringify(typeof deps.bootValues === 'function' ? deps.bootValues() : (deps.bootValues ?? {}))
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  return `window.__cindyBoot=${boot};\n`;
}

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
    const html = body.toString('utf8')
      .replace(/<head([^>]*)>/, '<head$1><script src="/boot.js"></script><script src="/shim.js"></script>');
    body = Buffer.from(html, 'utf8');
  }
  response.writeHead(200, {
    'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
    'cache-control': 'no-store',
    'content-security-policy': HOST_WEB_APP_CSP,
  });
  if (request?.method === 'HEAD') {
    response.end();
    return;
  }
  response.end(body);
}

function parseNativeWindowKey(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{59}$/.test(value)) return undefined;
  try {
    const key = createPublicKey({ key: Buffer.from(value, 'base64url'), type: 'spki', format: 'der' });
    if (key.asymmetricKeyType !== 'ed25519' ||
        key.export({ type: 'spki', format: 'der' }).toString('base64url') !== value) return undefined;
    return key;
  } catch { return undefined; }
}

function windowOpenProof(key, instance, streamId, challenge, windowSignal) {
  const approved = new WeakMap();
  const windowKey = challenge && key ? key.export({ type: 'spki', format: 'der' }).toString('base64url') : undefined;
  let generation;
  return {
    windowSignal, windowKey: key,
    authorizeOpen(document, { windowBinding, owner, born }, onRefused) {
      const refuse = code => { onRefused?.(code); return false; };
      if (!challenge) return refuse('WINDOW_PROOF_CHALLENGE_UNAVAILABLE');
      if (windowSignal.aborted) return refuse('WINDOW_PROOF_ABORTED');
      if (!windowBinding) return refuse('WINDOW_BINDING_MISSING');
      if (!owner) return refuse('WINDOW_OWNER_MISSING');
      if (typeof document !== 'string') return refuse('WINDOW_DOCUMENT_MISSING');
      const { version, kind, windowRole, connectionGeneration, ownerStamp, proof } = windowBinding;
      if (version !== 1) return refuse('WINDOW_BINDING_VERSION');
      if (windowBinding.streamId !== streamId) return refuse('WINDOW_BINDING_STREAM_MISMATCH');
      if (windowBinding.documentId !== document) return refuse('WINDOW_BINDING_DOCUMENT_MISMATCH');
      if (ownerStamp?.dataOwnerId !== owner.dataOwnerId || ownerStamp?.ownerGeneration !== owner.ownerGeneration)
        return refuse('WINDOW_BINDING_OWNER_MISMATCH');
      if (!Number.isSafeInteger(connectionGeneration) || connectionGeneration < 1
          || (generation !== undefined && generation !== connectionGeneration))
        return refuse('WINDOW_BINDING_GENERATION_MISMATCH');
      if (typeof proof !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(proof)) return refuse('WINDOW_BINDING_PROOF_MALFORMED');
      if (kind === 'capture-traffic') {
        if (!windowKey) return refuse('CAPTURE_WINDOW_KEY_UNAVAILABLE');
        if (!isCaptureTrafficWindowRole(windowRole)) return refuse('CAPTURE_WINDOW_ROLE_INVALID');
        const streams = validateCaptureTrafficStreams(windowRole, windowBinding.streams);
        if (!streams) return refuse('CAPTURE_WINDOW_STREAMS_INVALID');
        const message = captureTrafficOpenSigningMessage({
          instanceId: instance,
          streamId,
          challenge,
          connectionGeneration,
          documentId: document,
          born,
          owner,
          windowRole,
          streams,
        });
        const signature = Buffer.from(proof, 'base64url');
        if (signature.toString('base64url') !== proof || !verify(null, Buffer.from(message), key, signature))
          return refuse('CAPTURE_WINDOW_SIGNATURE_INVALID');
        approved.set(owner, Object.freeze({ kind: 'capture-traffic', windowRole, connectionGeneration, streams, windowKey }));
        return true;
      }
      if (kind !== undefined) return refuse('WINDOW_BINDING_KIND_INVALID');
      if (!['main', 'secondary'].includes(windowRole)) return refuse('WINDOW_ROLE_INVALID');
      const message = JSON.stringify(['cindy-window-open', version, 2, instance, streamId, challenge,
        connectionGeneration, document, born, owner.dataOwnerId, owner.ownerGeneration, windowRole]);
      const signature = Buffer.from(proof, 'base64url');
      if (signature.toString('base64url') !== proof || !verify(null, Buffer.from(message), key, signature))
        return refuse('WINDOW_SIGNATURE_INVALID');
      approved.set(owner, Object.freeze({ windowRole, connectionGeneration }));
      return true;
    },
    authorizeCaptureRetiring(document, { captureRetireProof, owner, ticket }, expectedRole, expectedConnectionGeneration) {
      if (!challenge || windowSignal.aborted || !captureRetireProof || typeof captureRetireProof !== 'object'
        || !owner || typeof document !== 'string' || typeof ticket !== 'string' || !ticket) return false;
      const { version, kind, windowRole, connectionGeneration, ownerStamp, proof } = captureRetireProof;
      if (version !== 1 || kind !== 'capture-traffic-retire' || windowRole !== expectedRole
        || captureRetireProof.streamId !== streamId || captureRetireProof.documentId !== document
        || ownerStamp?.dataOwnerId !== owner.dataOwnerId || ownerStamp?.ownerGeneration !== owner.ownerGeneration
        || connectionGeneration !== expectedConnectionGeneration
        || (generation !== undefined && generation !== connectionGeneration)
        || typeof proof !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(proof)) return false;
      const message = captureTrafficRetireSigningMessage({
        instanceId: instance,
        streamId,
        challenge,
        connectionGeneration,
        documentId: document,
        ticket,
        owner,
        windowRole,
      });
      const signature = Buffer.from(proof, 'base64url');
      return signature.toString('base64url') === proof && verify(null, Buffer.from(message), key, signature);
    },
    takeWindowBinding(owner) {
      const binding = approved.get(owner);
      approved.delete(owner);
      if (binding) generation = binding.connectionGeneration;
      return binding;
    },
  };
}

function wallpaperWriter(response, stream, owner) {
  const pending = new Map();
  let blocked = false;
  function write({ current, bytes }) {
    if (!current()) return false;
    blocked = !response.write(bytes);
    return true;
  }
  function flush() {
    blocked = false;
    for (const [registration, downloads] of pending) {
      for (const [download, item] of downloads) {
        downloads.delete(download);
        if (!downloads.size) pending.delete(registration);
        write(item);
        if (blocked) return;
      }
    }
  }
  response.on('drain', flush);
  stream.signal.addEventListener('abort', () => {
    response.off('drain', flush);
    pending.clear();
  }, { once: true });
  return (registration, life, active) => {
    const current = () => {
      try {
        life.assertCurrent();
        return active() && !registration.signal.aborted && registration.document === life.id && stream.current(registration.owner);
      } catch { return false; }
    };
    registration.signal.addEventListener('abort', () => pending.delete(registration), { once: true });
    return payload => {
      if (!current()) return false;
      let bytes;
      try {
        const frame = createHostWallpaperProgressFrame({ streamId: stream.id, documentId: life.id,
          ownerStamp: owner, downloadId: payload.downloadId, progress: payload.progress });
        bytes = 'data: ' + JSON.stringify(frame) + '\n\n';
      } catch { return false; }
      if (!blocked && !response.writableNeedDrain) return write({ current, bytes });
      const downloads = pending.get(registration) ?? new Map();
      if (downloads.size >= 128 && !downloads.has(payload.downloadId)) return false;
      downloads.set(payload.downloadId, { current, bytes });
      pending.set(registration, downloads);
      return true;
    };
  };
}

function marketInstallProgressWriter(response, stream, owner) {
  const pending = new Map();
  let blocked = false;
  function write({ current, bytes }) {
    if (!current()) return false;
    blocked = !response.write(bytes);
    response.flush?.();
    return true;
  }
  function flush() {
    blocked = false;
    for (const [registration, items] of pending) {
      for (const [key, item] of items) {
        items.delete(key);
        if (!items.size) pending.delete(registration);
        write(item);
        if (blocked) return;
      }
    }
  }
  response.on('drain', flush);
  stream.signal.addEventListener('abort', () => {
    response.off('drain', flush);
    pending.clear();
  }, { once: true });
  return (registration, life, active) => {
    const current = () => {
      try {
        life.assertCurrent();
        return active() && !registration.signal.aborted && registration.document === life.id && stream.current(registration.owner);
      } catch { return false; }
    };
    registration.signal.addEventListener('abort', () => pending.delete(registration), { once: true });
    return payload => {
      if (!current()) return false;
      let bytes;
      try {
        const frame = createHostMarketInstallProgressFrame({
          streamId: stream.id,
          documentId: life.id,
          ownerStamp: owner,
          progress: payload,
        });
        bytes = 'data: ' + JSON.stringify(frame) + '\n\n';
      } catch { return false; }
      if (!blocked && !response.writableNeedDrain) return write({ current, bytes });
      const items = pending.get(registration) ?? new Map();
      const key = `${payload.pluginId}\0${payload.deferredFailurePluginName !== undefined ? 'deferred-failure' : 'progress'}`;
      if (items.size >= 128 && !items.has(key)) return false;
      items.set(key, { current, bytes });
      pending.set(registration, items);
      return true;
    };
  };
}

export function createHostServer(input) {
  const deps = { ...input, webAuth: input.webAuth ?? createWebAuth() };
  const readNativeWindowKey = () => (typeof deps.nativeWindowPublicKey === 'function'
    ? deps.nativeWindowPublicKey() : deps.nativeWindowPublicKey) ?? deps.resolveNativeWindowPublicKey?.();
  const service = input.service ?? createHostService(deps);
  let shimBuild;
  let stopping = false;
  let ownerPaused = false;
  let ownerDrainGeneration = 0;
  let activeRequests = 0;
  let finishRequestDrain;
  const waitingStops = new Set();
  const settleWaitingStops = () => {
    if (activeRequests > waitingStops.size) return;
    for (const settle of [...waitingStops]) settle(true);
  };
  const otherRequestsSettled = (waitMs = STOP_WHEN_IDLE_WAIT_MS) => new Promise(resolve => {
    const settle = idle => {
      clearTimeout(timer);
      waitingStops.delete(settle);
      resolve(idle);
    };
    const bounded = Number.isFinite(waitMs)
      ? Math.max(0, Math.min(STOP_WHEN_IDLE_WAIT_MS, Math.floor(waitMs)))
      : STOP_WHEN_IDLE_WAIT_MS;
    const timer = setTimeout(() => settle(false), bounded);
    waitingStops.add(settle);
    settleWaitingStops();
  });
  const tasksRunning = async () => deps.isCleanlySignedOutIdle?.() !== true
    && (await deps.relaunchActivity?.blockingActivity())?.busy !== false;
  let stopFlight;
  const ownerRequests = new Set();
  const ensureReadyFlights = new Set();
  const documentStreams = new Map();
  let nativeEventStreams = 0;
  let hadNativeClient = false;
  let platformSockets;
  const hasNativeClient = () => nativeEventStreams > 0 || documentStreams.size > 0 || (platformSockets?.clients.size ?? 0) > 0;
  const notifyNativeClientChanged = () => {
    const connected = hasNativeClient();
    if (connected === hadNativeClient) return;
    hadNativeClient = connected;
    deps.onNativeClientChanged?.(connected);
  };
  const retireStreams = () => { for (const stream of documentStreams.values()) stream.retire(); };
  let logoutFlight;
  let logoutGeneration = 0;
  let authDrain;
  const ownerRequestUnavailable = () => stopping || ownerPaused || !!logoutFlight || deps.isOwnerReady?.() === false;
  const cancelPendingAuth = () => authDrain ??= Promise.resolve().then(() => deps.cancelPendingAuth?.());
  const unsubscribeSessions = deps.webAuth.onSessionRevoke?.(caller => deps.releaseAuthCaller?.(caller));
  const unsubscribeWindowKey = deps.onNativeWindowKeyChange?.(() => {
    for (const stream of documentStreams.values()) stream.checkWindowKey?.();
  });
  const log = deps.serverLog ?? createLogger('host-server');
  const preAdmissionWarnNow = deps.now ?? Date.now;
  const preAdmissionWarnWindowMs = deps.preAdmissionWarnWindowMs ?? 30_000;
  const preAdmissionWarnMaxEntries = deps.preAdmissionWarnMaxEntries ?? 64;
  const preAdmissionWarnState = new Map();
  const logPreAdmissionRefusal = (stage, reason) => {
    const key = `${stage}:${reason}`;
    const now = preAdmissionWarnNow();
    const state = preAdmissionWarnState.get(key);
    if (state && now - state.lastAt < preAdmissionWarnWindowMs) {
      state.suppressed += 1;
      preAdmissionWarnState.delete(key);
      preAdmissionWarnState.set(key, state);
      return;
    }
    const suppressed = state?.suppressed ?? 0;
    if (state) {
      preAdmissionWarnState.delete(key);
    } else if (preAdmissionWarnState.size >= preAdmissionWarnMaxEntries) {
      for (const [entryKey, entry] of preAdmissionWarnState) {
        if (now - entry.lastAt >= preAdmissionWarnWindowMs) preAdmissionWarnState.delete(entryKey);
      }
      while (preAdmissionWarnState.size >= preAdmissionWarnMaxEntries) {
        preAdmissionWarnState.delete(preAdmissionWarnState.keys().next().value);
      }
    }
    preAdmissionWarnState.set(key, { lastAt: now, suppressed: 0 });
    log.warn('request rejected before admission', { stage, reason, ...(suppressed > 0 ? { suppressed } : {}) });
  };
  let replyFinalizerWarnAt = 0;
  let replyFinalizerSuppressed = 0;
  const warnReplyFinalizerFailure = (stage, delivered, error) => {
    const now = Date.now();
    if (now - replyFinalizerWarnAt < 30_000) {
      replyFinalizerSuppressed += 1;
      return;
    }
    const suppressed = replyFinalizerSuppressed;
    replyFinalizerWarnAt = now;
    replyFinalizerSuppressed = 0;
    const code = typeof error?.code === 'string' && /^[A-Z0-9_.-]{1,64}$/i.test(error.code)
      ? error.code
      : (error instanceof Error ? error.name : typeof error);
    log.warn('ipc reply finalizer failed', { stage, delivered, code, ...(suppressed > 0 ? { suppressed } : {}) });
  };
  const ownerRuntimeReason = (unavailable, fallback) => {
    if (ownerPaused) return 'OWNER_PAUSED';
    if (logoutFlight) return 'LOGOUT_IN_PROGRESS';
    const reason = unavailable?.reason;
    return typeof reason === 'string' && OWNER_UNAVAILABLE_REASON_CODES.has(reason) ? reason : fallback;
  };
  const signOutStep = (step, run) => {
    const warn = (error) => {
      const code = typeof error?.code === 'string' ? error.code : (error instanceof Error ? error.name : typeof error);
      log.warn('a sign-out step failed; the sign-out continues', { step, error: code });
    };
    try { return Promise.resolve(run()).catch(warn); }
    catch (error) { warn(error); return Promise.resolve(); }
  };
  const logout = (body, source, response) => {
    try {
      const hasSharedField = Boolean(body && typeof body === 'object'
        && (Object.hasOwn(body, 'sharedExecutionConfirmed') || Object.hasOwn(body, 'sharedExecutionReceipt')));
      if (logoutFlight && !hasSharedField) return logoutFlight;
      deps.authorizeLogout?.(body, source);
    } catch (error) {
      const code = error?.code === 'RUNNING_TURNS_CONFIRMATION_REQUIRED' ? error.code : 'AUTH_FLOW_SUPERSEDED';
      send(response, 409, { error: code });
      return;
    }
    if (logoutFlight) return logoutFlight;
    const releaseStop = deps.beginOwnerBoundaryStop?.() ?? (() => {});
    ownerDrainGeneration++;
    retireStreams();
    logoutGeneration++;
    const revoked = signOutStep('revoke web sessions', () => deps.webAuth.clear());
    const closed = signOutStep('close platform client', () => deps.platformClient?.()?.close());
    logoutFlight = Promise.all([revoked, closed])
      .then(() => signOutStep('cancel pending sign-in', () => cancelPendingAuth()))
      .then(() => Promise.all([...ownerRequests, ...ensureReadyFlights])).then(() => deps.logout())
      .finally(() => { releaseStop(); logoutFlight = undefined; });
    return logoutFlight;
  };
  const server = createServer(async (request, response) => {
    activeRequests++;
    const ingressOwnerDrain = ownerDrainGeneration;
    let finishOwnerRequest;
    try {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const loginRequest = url.pathname.startsWith('/api/auth/accounts/add/') && !url.pathname.endsWith('/captcha-url');
      const loginEpoch = loginRequest ? deps.authAccounts?.loginEpoch?.() : undefined;
      const isTrustedNativeClient = () => isLoopbackRequest(request) && !request.headers.origin
        && isAuthorized(request.headers.authorization, deps.token)
        && Boolean(deps.instanceId && request.headers['x-cindy-host-instance'] === deps.instanceId);
      const nativeDocument = () => isTrustedNativeClient() && request.headers.origin === undefined
        && request.headers.cookie === undefined && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress);
      const streamId = request.headers[MODEL_CONNECTION_HEADER];
      const documentStream = documentStreams.get(streamId);
      const accountWindow = () => {
        const document = request.headers[HOST_IPC_CALLER_DOCUMENT_HEADER];
        if (!document || !nativeDocument() || !documentStream || ingressOwnerDrain !== ownerDrainGeneration) return;
        const owner = deps.readSessionOwnerStamp?.();
        if (!owner?.dataOwnerId || owner.dataOwnerId !== request.headers['x-cindy-host-owner']
          || String(owner.ownerGeneration) !== request.headers['x-cindy-host-owner-generation']
          || !documentStream.current(owner)) return;
        const life = deps.ipcRoute?.authenticatedDocument?.(streamId, document, owner);
        if (life?.windowBinding?.windowRole === 'main' && life.windowBinding.kind !== 'capture-traffic') return life.signal;
      };
      const windowKeyHeader = request.headers[HOST_WINDOW_KEY_HEADER];
      if (windowKeyHeader !== undefined) {
        const windowKey = parseNativeWindowKey(windowKeyHeader);
        if (!windowKey) {
          logPreAdmissionRefusal('window_key', 'WINDOW_KEY_INVALID');
          send(response, 403, { error: 'PERMISSION_DENIED' });
          return;
        }
        if (isTrustedNativeClient() && typeof deps.bindNativeWindowKey === 'function' && !deps.bindNativeWindowKey(windowKey)) {
          logPreAdmissionRefusal('window_key', 'WINDOW_KEY_BIND_REJECTED');
          send(response, 403, { error: 'PERMISSION_DENIED' });
          return;
        }
      }
      const migrationPath = url.pathname === migration.path || url.pathname === migration.bind
        || url.pathname === workspaceMigration.path || url.pathname === workspaceMigration.bind
        || url.pathname === dbSlimmingStartup.path || url.pathname === dbSlimmingStartup.bind
        || url.pathname === dbSlimmingStartup.cancel;
      const migrationHeader = request.headers[migration.header] !== undefined
        || request.headers[workspaceMigration.header] !== undefined
        || request.headers[dbSlimmingStartup.header] !== undefined;
      if (migrationPath || migrationHeader) {
        if (!migrationPath || !isTrustedNativeClient() || stopping || ownerPaused || logoutFlight) {
          send(response, 403, { error: 'PERMISSION_DENIED' }); return;
        }
        if (!deps.migrationProgress) { send(response, 404, { error: 'not_found' }); return; }
        await deps.migrationProgress.serve(request, response, url.pathname, deps.isStartupSettled);
        return;
      }
      const nativeUninstallDrain = request.method === 'POST' && url.pathname === NATIVE_SKILL_UNINSTALL_PATH
        && deps.isNativeSkillDraining?.() && (stopping || ownerPaused || logoutFlight || deps.isOwnerReady?.() === false)
        && isTrustedNativeClient();
      if (stopping && !nativeUninstallDrain) { send(response, 503, { error: 'host_stopping' }, { connection: 'close' }); return; }
      response.setHeader('referrer-policy', 'no-referrer');
      response.setHeader('x-content-type-options', 'nosniff');
      response.setHeader('x-frame-options', 'DENY');
      if (!isLoopbackRequest(request)) { send(response, 403, { error: 'origin_not_allowed' }); return; }
      const expectedInstance = request.headers['x-cindy-host-instance'];
      if (expectedInstance !== undefined) {
        if (!isAuthorized(request.headers.authorization, deps.token)) { send(response, 401, { error: 'unauthorized' }); return; }
        if (!deps.instanceId || expectedInstance !== deps.instanceId) {
          send(response, 409, { error: 'host_instance_changed' }); return;
        }
      }
      if (url.pathname === '/api/auth/enter-local' || url.pathname === '/api/auth/exit-local') {
        const remote = request.socket.remoteAddress;
        if (request.method !== 'POST' || !isTrustedNativeClient() || request.headers.origin !== undefined ||
            request.headers.cookie !== undefined || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) {
          send(response, 403, { error: 'PERMISSION_DENIED' }); return;
        }
        if (!deps.localMode) { send(response, 501, { error: 'UNSUPPORTED_CAPABILITY' }); return; }
        const ingressLogout = logoutGeneration;
        const assertLive = () => {
          if (stopping || logoutFlight || logoutGeneration !== ingressLogout || request.aborted || response.destroyed
            || (deps.isStartupSettled?.() !== true && deps.isStartupRetrying?.() !== true))
            throw createIpcError('PRECONDITION_FAILED', 'Host is unavailable');
        };
        const action = url.pathname === '/api/auth/enter-local' ? 'enter-local' : 'exit-local';
        const body = await readJson(request, 512);
        assertLive();
        const ticketId = value => typeof value === 'string' && /^[a-zA-Z0-9-]{1,128}$/.test(value);
        const shape = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body).sort().join(',') : '';
        const source = body?.source;
        const issuing = (shape === 'source,window' || shape === 'source,stream,window') && ticketId(body.window)
          && (body.stream === undefined || ticketId(body.stream)) && !!source && typeof source === 'object'
          && Object.keys(source).sort().join(',') === 'dataOwnerId,mode,ownerGeneration';
        const confirming = shape === 'committed,window' && ticketId(body.committed) && ticketId(body.window);
        if (!issuing && !confirming && (shape !== 'document' || !ticketId(body.document))) {
          send(response, 400, { error: 'INVALID_PARAMS' }); return;
        }
        if (confirming) {
          const state = await deps.localMode.confirm(body.committed, body.window);
          assertLive();
          send(response, 200, { instance: deps.instanceId, document: body.window, committed: true, state });
          return;
        }
        if (ownerPaused || ingressOwnerDrain !== ownerDrainGeneration) {
          send(response, 409, { error: 'PRECONDITION_FAILED' }); return;
        }
        if (issuing) {
          const owner = deps.readSessionOwnerStamp?.();
          if (!owner) { send(response, 409, { error: 'PRECONDITION_FAILED' }); return; }
          const window = owner.dataOwnerId && body.stream !== undefined
            ? deps.ipcRoute?.authenticatedDocument?.(body.stream, body.window, owner) ?? null : null;
          if (owner.dataOwnerId ? (!window || window.windowBinding?.kind === 'capture-traffic') : action !== 'enter-local') {
            send(response, 403, { error: 'PERMISSION_DENIED' }); return;
          }
          const ticket = await deps.localMode.issue(window, body.window, action, { ...source });
          assertLive();
          send(response, 200, { instance: deps.instanceId, document: body.window, ticket: ticket.id });
          return;
        }
        const document = deps.localMode.captureDocument(body.document);
        const check = () => { assertLive(); document.assertCurrent(); };
        check();
        document.pin?.();
        const state = action === 'enter-local'
          ? await deps.localMode.enterLocal(check) : await deps.localMode.exitLocal(check);
        check();
        send(response, 200, { instance: deps.instanceId, document: body.document, state });
        return;
      }
      if (request.method === 'POST' && url.pathname === MODEL_DOCUMENT_CONTROL) {
        if (!isTrustedNativeClient()) { send(response, 403, { error: 'unauthorized' }); return; }
        const { connection, documents, sequence } = await readJson(request, 8192);
        const ok = typeof connection === 'string' && Array.isArray(documents) && documents.length <= MODEL_DOCUMENT_LIMIT
          && documents.every(id => typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id)) && Number.isSafeInteger(sequence) && sequence > 0
          && deps.officialModelPages?.control(connection, documents, sequence);
        send(response, ok ? 200 : 409, { ok: !!ok });
        return;
      }
      if (request.method === 'POST' && url.pathname === '/control/attachment') {
        if (!isAuthorized(request.headers.authorization, deps.token)) { send(response, 401, { error: 'unauthorized' }); return; }
        let declared = [];
        let hasDeclaredCapabilities = false;
        try {
          const body = await readJson(request, 4 * 1024);
          if (Array.isArray(body?.capabilities)) {
            declared = body.capabilities;
            hasDeclaredCapabilities = true;
          }
        } catch {}
        const startupResume = typeof deps.declareStartupResume === 'function';
        const guestAdoption = typeof deps.ensureLocalDbReady === 'function';
        if (startupResume && declared.includes(HOST_STARTUP_RESUME_CAPABILITY)) deps.declareStartupResume();
        if (hasDeclaredCapabilities) deps.onClientAttachment?.(declared.includes(HOST_GUEST_ADOPTION_CAPABILITY));
        const health = await deps.probe();
        const release = deps.release ?? hostPackagedReleaseIdentity();
        send(response, 200, { protocol: 1, instanceId: deps.instanceId, pid: health.pid,
          ...(release && typeof release.version === 'string' && release.version ? { version: release.version } : {}),
          ...(release && typeof release.commit === 'string' && release.commit ? { commit: release.commit } : {}),
          ...(release && typeof release.region === 'string' && release.region ? { region: release.region } : {}),
          ready: health.runtime?.state === 'ready', remoteReady: health.remote?.status === 'online',
          clientHandoffReady: health.clientHandoffReady === true,
          capabilities: ['ghosts-mirrors', 'ghosts-composer-list', 'ghosts-roster-sync',
            hostRemoteTargetCapability('device'), hostRemoteTargetCapability('share'),
            ...(startupResume ? [HOST_STARTUP_RESUME_CAPABILITY] : []),
            ...(guestAdoption ? [HOST_GUEST_ADOPTION_CAPABILITY] : [])] });
        return;
      }
      if (request.method === 'POST' && url.pathname === HOST_IPC_MANIFEST_PATH) {
        if (!isAuthorized(request.headers.authorization, deps.token)) { send(response, 401, { error: 'unauthorized' }); return; }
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
      const deletionControl = deps.ipcRoute?.deletionReplies && nativeDocument() && documentStream &&
        url.pathname === hostIpcPath(DOCUMENT_LIFETIME_CONTROL) && request.method === 'POST';
      const consent = request.method === 'POST' && isConsentPath(url.pathname) && nativeDocument() && !!readNativeWindowKey();
      const signedOutConsent = consent && deps.isCleanlySignedOutIdle?.() === true;
      const localDbEnsureReady = request.method === 'POST' && url.pathname === '/api/local-db/ensure-ready' && isTrustedNativeClient();
      if (ownerRequest) {
        if (!nativeUninstallDrain && (ownerPaused || logoutFlight || (!deletionControl && !signedOutConsent && !localDbEnsureReady && deps.isOwnerReady?.() === false))) {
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
            const unavailable = deps.ownerUnavailableReason?.();
            logPreAdmissionRefusal('owner_admission', ownerRuntimeReason(unavailable, 'HOST_RUNTIME_TRANSITIONING'));
            send(response, 409, {
              error: 'owner_runtime_unavailable',
              ...(unavailable ?? { reason: 'HOST_RUNTIME_TRANSITIONING' }),
            });
            return;
          }
          const unavailable = deps.ownerUnavailableReason?.();
          logPreAdmissionRefusal('owner_admission', ownerRuntimeReason(unavailable, 'OWNER_NOT_READY'));
          send(response, 409, { error: 'owner_runtime_unavailable', ...(unavailable ?? {}) }); return;
        }
        const completion = new Promise(resolve => { finishOwnerRequest = resolve; });
        const bucket = localDbEnsureReady ? ensureReadyFlights : ownerRequests;
        bucket.add(completion);
        finishOwnerRequest = (() => { const complete = finishOwnerRequest;
          return () => { bucket.delete(completion); complete(); }; })();
      }
      if (url.pathname === '/api/im/regional-handover' && deps.regionalHandover) {
        const document = request.headers[HOST_IPC_CALLER_DOCUMENT_HEADER];
        if (request.method !== 'POST' || !nativeDocument() || !documentStream) {
          send(response, 403, { error: 'PERMISSION_DENIED' }); return;
        }
        const endpoint = deps.regionalHandover();
        if (!endpoint) { send(response, 409, { error: 'PRECONDITION_FAILED' }); return; }
        const controller = new AbortController();
        response.once('close', () => controller.abort());
        let body;
        try { body = await readJson(request, 8192); } catch {
          send(response, 403, { error: 'PERMISSION_DENIED' }); return;
        }
        const current = () => deps.regionalHandover() === endpoint;
        const life = !response.destroyed && nativeDocument() && documentStream.current(body?.owner)
          && deps.ipcRoute?.authenticatedDocument(streamId, document, body.owner);
        if (!life) { send(response, 403, { error: 'PERMISSION_DENIED' }); return; }
        try {
          if (endpoint.controlV2 !== undefined) {
            const key = documentStream.windowKey;
            await runSignedRegionalControl(endpoint, expectedInstance, documentStream, life, key, body, controller.signal,
              () => current() && key === readNativeWindowKey(), result => send(response, 200, result));
            return;
          }
          await runRegionalControl(endpoint, expectedInstance, documentStream, life, body, controller.signal, current,
            result => send(response, 200, { instance: expectedInstance, document, operationId: body.operationId, result }));
        } catch (error) {
          if (response.destroyed) return;
          if (error?.code === 'PERMISSION_DENIED') send(response, 403, { error: 'PERMISSION_DENIED' });
          else send(response, 409, { error: 'PRECONDITION_FAILED' });
        }
        return;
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
        send(response, 200, await runHostRequest(() => deps.remoteControl(body.action, body)));
        return;
      }
      if (request.method === 'POST' && imControl) {
        const clientCall = url.pathname.startsWith('/control/im-client/');
        const provider = url.pathname.slice(url.pathname.lastIndexOf('/') + 1);
        if (!isAuthorized(request.headers.authorization, deps.token)) { send(response, 401, { error: 'unauthorized' }); return; }
        if (expectedInstance === undefined) { send(response, 428, { error: 'host_instance_required' }); return; }
        const control = deps[`${provider}Control`];
        if (!control) { send(response, 404, { error: 'not_found' }); return; }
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
          const code = parseTypedError(error)?.code;
          const status = code ? typedErrorStatus(code) : null;
          send(response, status ?? 500, { error: status ? code : `${provider}_request_failed` });
        }
        return;
      }
      if (deps.maintenanceControl && request.method === 'POST' && url.pathname === '/control/maintenance-restart') {
        if (!isTrustedNativeClient()) { send(response, 403, { error: 'maintenance_forbidden' }); return; }
        const ingress = deps.readOwnerStamp?.();
        const currentOwner = () => {
          const current = deps.readOwnerStamp?.();
          return Boolean(ingress?.dataOwnerId && current?.dataOwnerId === ingress.dataOwnerId
            && current.ownerGeneration === ingress.ownerGeneration && !ownerRequestUnavailable()
            && ownerDrainGeneration === ingressOwnerDrain);
        };
        if (!currentOwner()) { send(response, 409, { error: 'owner_runtime_unavailable' }); return; }
        const body = await readJson(request, 1024);
        const replyAccepted = onCommitted => {
          response.writeHead(202, JSON_HEADERS);
          onCommitted();
          response.end(JSON.stringify({ accepted: true }));
        };
        const result = await deps.maintenanceControl(body, deps.instanceId, response, currentOwner, replyAccepted);
        if (response.headersSent) return;
        if (!result || !currentOwner()) { send(response, 409, { error: 'maintenance_scope_changed' }); return; }
        send(response, result.status, result.body);
        return;
      }
      if (request.method === 'POST' && url.pathname === '/control/stop') {
        if (!isAuthorized(request.headers.authorization, deps.token)) { send(response, 401, { error: 'unauthorized' }); return; }
        const body = await readJson(request);
        if (!deps.instanceId || body.instanceId !== deps.instanceId || typeof deps.claimStop !== 'function') {
          send(response, 409, { error: 'host_instance_changed' }); return;
        }
        const intent = readControlStopIntent(body);
        if (!intent.ok) { send(response, 400, { error: intent.error }); return; }
        if (body.unlessBusy === true && await tasksRunning()) {
          send(response, 409, { error: 'host_tasks_running' }); return;
        }
        if (body.whenIdle === true) {
          const idleWaitMs = typeof body.idleWaitMs === 'number' && Number.isFinite(body.idleWaitMs)
            ? body.idleWaitMs : STOP_WHEN_IDLE_WAIT_MS;
          if (!await otherRequestsSettled(idleWaitMs)) {
            send(response, 409, { error: 'host_requests_active' }); return;
          }
          if (body.unlessBusy === true && await tasksRunning()) {
            send(response, 409, { error: 'host_tasks_running' }); return;
          }
        }
        if (response.destroyed || response.closed) return;
        const claim = deps.claimStop(intent.intent);
        if (claim.status === 'conflict') { send(response, 409, { error: 'stop_intent_conflict' }); return; }
        if (claim.status === 'stopping') { send(response, 503, { error: 'host_stopping' }, { connection: 'close' }); return; }
        response.once('finish', claim.start);
        response.once('close', claim.withdraw);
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
        if (ownerPaused || logoutFlight) { send(response, 409, { error: 'owner_runtime_unavailable' }); return; }
        const session = deps.webAuth.exchange(body.code);
        if (!session) { send(response, 401, { error: 'pairing_expired' }); return; }
        send(response, 200, { connected: true }, { 'set-cookie': `cindy_host_web=${session}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200` });
        return;
      }
      if ((request.method === 'GET' || request.method === 'HEAD') && (url.pathname === '/connect' || url.pathname === '/connect.js'
        || (url.pathname === '/' && !isWebAuthorized(request, deps)))) {
        const script = url.pathname === '/connect.js';
        response.writeHead(200, {
          'content-type': script ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          ...(script ? {} : { 'content-security-policy': HOST_CONNECT_PAGE_CSP }),
        });
        response.end(request.method === 'HEAD' ? undefined : script ? CONNECT_SCRIPT : CONNECT_PAGE);
        return;
      }

      const readWebRoot = () => (typeof deps.webDir === 'function' ? deps.webDir() : deps.webDir);
      if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/boot.js') {
        const bearer = isAuthorized(request.headers.authorization, deps.token);
        const cookieAuth = !bearer && deps.webAuth.accepts(request.headers.cookie);
        const fetchSite = request.headers['sec-fetch-site'];
        if (!bearer && !cookieAuth) {
          send(response, 401, { error: 'unauthorized' });
          return;
        }
        if (cookieAuth ? fetchSite !== 'same-origin' : (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none')) {
          send(response, 403, { error: 'origin_not_allowed' });
          return;
        }
        if (!readWebRoot()) {
          send(response, 404, { error: 'not_found' });
          return;
        }
        response.writeHead(200, {
          'content-type': 'text/javascript; charset=utf-8',
          'cache-control': 'no-store',
          'cross-origin-resource-policy': 'same-origin',
          'vary': 'Sec-Fetch-Site, Origin, Cookie',
        });
        response.end(request.method === 'HEAD' ? undefined : serializeBootScript(deps));
        return;
      }
      if ((request.method === 'GET' || request.method === 'HEAD')
        && (url.pathname === '/' || url.pathname === '/shim.js' || url.pathname.startsWith('/assets/'))) {
        const webRoot = readWebRoot();
        if (webRoot) {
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
      }

      if (request.method === 'POST' && url.pathname.startsWith('/api/')) {
        if (!isWebAuthorized(request, deps)) {
          send(response, 401, { error: 'unauthorized' }); return;
        }
        const skillEdit = url.pathname === hostIpcPath('skillhub:write-file') && isTrustedNativeClient();
        const sshTaskRequest = deps.sshTaskPort && isTrustedNativeClient()
          && ['/api/sessions/create', '/api/input/enqueue'].includes(url.pathname);
        const runSshTask = sshTaskRequest ? captureSshTaskRequest(
          () => deps.readSessionOwnerStamp?.(),
          () => request.aborted || response.destroyed,
        ) : undefined;
        const avatarEdit = (url.pathname === hostIpcPath(PROFILE_UPDATE_CHANNEL)
          || url.pathname === hostIpcPath('maker:chat-server:manage')) && isTrustedNativeClient();
        const pluginAppCall = ['plugin-ui:views', 'plugin-ui:actions'].some(name => url.pathname === hostIpcPath(name)) && isTrustedNativeClient();
        const body = await readJson(request, desktopUploadLimit(url.pathname, isTrustedNativeClient)
          ?? (avatarEdit ? PROFILE_UPDATE_BODY_LIMIT : skillEdit ? 6 * (1024 * 1024 + 32768) + 4096
            : pluginAppCall ? 4 * 1024 * 1024 + 65536 : undefined));
        if (deletionControl && deps.isOwnerReady?.() === false &&
            body?.operation !== 'retire' && body?.operation !== 'release') {
          logPreAdmissionRefusal('deletion_admission', ownerRuntimeReason(deps.ownerUnavailableReason?.(), 'OWNER_NOT_READY'));
          send(response, 409, { error: 'owner_runtime_unavailable' }); return;
        }
        if (url.pathname === '/api/auth/logout') {
          const flight = logout(body, accountWindow(), response);
          if (!flight) return;
          const result = await flight;
          send(response, 200, result, { 'set-cookie': 'cindy_host_web=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
          return;
        }
        if (url.pathname === '/api/local-db/ensure-ready') {
          if (!isTrustedNativeClient()) { send(response, 403, { error: 'PERMISSION_DENIED' }); return; }
          if (typeof deps.ensureLocalDbReady !== 'function') { send(response, 404, { error: 'not_found' }); return; }
          const userId = typeof body?.userId === 'string' ? body.userId : '';
          if (!userId) { send(response, 400, { error: 'invalid_user_id' }); return; }
          const guestAdoption = body?.guestAdoption === undefined ? undefined : parseGuestAdoptionRequest(body.guestAdoption);
          if (guestAdoption === null) { send(response, 400, { error: 'invalid_guest_adoption_request' }); return; }
          const streamProgress = typeof request.headers.accept === 'string'
            && request.headers.accept.toLowerCase().includes('application/x-ndjson');
          if (!streamProgress) {
            const result = await deps.ensureLocalDbReady({ ownerId: userId, guestAdoption });
            if (!response.writableEnded && !response.destroyed) send(response, 200, result);
            return;
          }
          response.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' });
          let result;
          try {
            result = await deps.ensureLocalDbReady({ ownerId: userId, guestAdoption }, (progress) => {
              if (response.writableEnded || response.destroyed) return;
              response.write(`${JSON.stringify({ type: 'progress', ...progress })}\n`);
              response.flush?.();
            });
          } catch (error) {
            result = { ready: false, error: { code: 'DB_INIT_FAILED', message: error instanceof Error ? error.message : String(error) } };
          }
          if (!response.writableEnded && !response.destroyed) response.end(`${JSON.stringify({ type: 'result', result })}\n`);
          return;
        }
        const caller = deps.webAuth.caller?.(request.headers.cookie)
          ?? (isAuthorized(request.headers.authorization, deps.token) ? `local-api:${deps.instanceId}` : null);
        if (url.pathname.startsWith(HOST_IPC_PATH_PREFIX)) {
          if (!deps.ipcRoute) { send(response, 404, { error: 'not_found' }); return; }
          let channel;
          try { channel = decodeURIComponent(url.pathname.slice(HOST_IPC_PATH_PREFIX.length)); } catch { channel = ''; }
          let windowProofReason;
          const refuseWindowProof = (stage, reason) => {
            logPreAdmissionRefusal(stage, reason);
            send(response, 403, { error: 'window_proof_denied' });
            return true;
          };
          const windowProofRefused = () => {
            if (body?.windowRole !== undefined) return refuseWindowProof('window_role', 'WINDOW_ROLE_ASSERTED');
            if (body?.windowBinding !== undefined) {
              if (channel !== DOCUMENT_LIFETIME_CONTROL) return refuseWindowProof('window_binding', 'WINDOW_BINDING_CHANNEL');
              if (body.operation !== 'open') return refuseWindowProof('window_binding', 'WINDOW_BINDING_OPERATION');
              if (!nativeDocument()) return refuseWindowProof('window_binding', 'WINDOW_BINDING_NOT_NATIVE_DOCUMENT');
              if (!documentStream?.current(body.owner)) return refuseWindowProof('window_binding', 'WINDOW_BINDING_STREAM_NOT_CURRENT');
              if (!documentStream.authorizeOpen(request.headers[HOST_IPC_CALLER_DOCUMENT_HEADER], body,
                reason => { windowProofReason = reason; })) {
                return refuseWindowProof('window_binding', windowProofReason ?? 'WINDOW_BINDING_PROOF_INVALID');
              }
            }
            if (body?.captureRetireProof !== undefined) {
              if (channel !== DOCUMENT_LIFETIME_CONTROL) return refuseWindowProof('capture_retire', 'CAPTURE_RETIRE_CHANNEL');
              if (body.operation !== 'mark-retiring') return refuseWindowProof('capture_retire', 'CAPTURE_RETIRE_OPERATION');
              if (!nativeDocument()) return refuseWindowProof('capture_retire', 'CAPTURE_RETIRE_NOT_NATIVE_DOCUMENT');
              if (!documentStream?.current(body.owner)) return refuseWindowProof('capture_retire', 'CAPTURE_RETIRE_STREAM_NOT_CURRENT');
            }
            return false;
          };
          if (windowProofRefused()) return;
          const imBindingCall = isNativeImBindingChannel(channel);
          const trustedNativeClient = isTrustedNativeClient();
          const documentFromUntrusted = (imBindingCall || isCompanionCloudChannel(channel) || (expectedInstance !== undefined
            && request.headers[HOST_IPC_CALLER_DOCUMENT_HEADER] !== undefined)) && !trustedNativeClient;
          if (nativeUninstallDrain && body?.args?.[0]?.phase !== 'settle') {
            logPreAdmissionRefusal('ipc_uninstall_drain', stopping ? 'HOST_STOPPING'
              : ownerRuntimeReason(deps.ownerUnavailableReason?.(), 'OWNER_NOT_READY'));
            send(response, 409, { error: 'owner_runtime_unavailable' });
            return;
          }
          const controller = new AbortController();
          const replyCleanup = [];
          const replyOutcome = { delivered: false };
          const confirming = deps.ipcRoute.deletionReplies && nativeDocument() && documentStream &&
            channel === 'auth:account-deletion:confirm';
          const excludeSelf = () => { finishOwnerRequest?.(); finishOwnerRequest = undefined; };
          const cleanup = () => {
            for (const release of replyCleanup.splice(0)) {
              try {
                release(replyOutcome);
              } catch (error) {
                warnReplyFinalizerFailure('reply-cleanup', replyOutcome.delivered, error);
              }
            }
          };
          let replySettled = false;
          let replySent = false;
          let expectDelivered = false;
          let threw = false;
          let flushTimeout;
          let resolveReply;
          const replySocket = response.socket;
          const replyFlushTimeoutMs =
            Number.isFinite(deps.replyFlushTimeoutMs) && deps.replyFlushTimeoutMs > 0
              ? deps.replyFlushTimeoutMs
              : 10_000;
          const replyFinished = new Promise(resolve => { resolveReply = resolve; });
          const settleReply = (delivered) => {
            if (replySettled) return;
            replySettled = true;
            replyOutcome.delivered = delivered;
            clearTimeout(flushTimeout);
            if (confirming) {
              clearTimeout(timeout);
              documentStream.signal.removeEventListener('abort', onAborted);
            }
            request.off('aborted', onAborted);
            response.off('close', onClose);
            response.off('finish', onFinish);
            response.off('error', onError);
            replySocket?.off('error', onError);
            replySocket?.off('close', onClose);
            try {
              cleanup();
            } finally {
              resolveReply();
            }
          };
          const onFinish = () => {
            settleReply(
              expectDelivered &&
              !controller.signal.aborted &&
              !request.aborted &&
              !response.destroyed &&
              !response.errored &&
              !replySocket?.destroyed &&
              !replySocket?.errored &&
              response.writableFinished === true,
            );
          };
          const onError = () => {
            controller.abort();
            settleReply(false);
          };
          const onAborted = () => {
            controller.abort();
            if (replySent) settleReply(false);
          };
          const onClose = () => {
            if (!response.writableFinished || replySocket?.errored || response.errored) {
              controller.abort();
              if (replySent) settleReply(false);
            }
          };
          request.once('aborted', onAborted);
          response.once('close', onClose);
          response.once('error', onError);
          replySocket?.once('error', onError);
          replySocket?.once('close', onClose);
          if (request.aborted || response.destroyed || response.closed) controller.abort();
          const timeout = confirming && setTimeout(() => { controller.abort(); response.destroy(); }, 120_000);
          if (confirming) {
            controller.signal.addEventListener('abort', () => {
              excludeSelf();
              settleReply(false);
            }, { once: true });
            documentStream.signal.addEventListener('abort', onAborted, { once: true });
          }
          try {
            if (consent) {
              const key = readNativeWindowKey();
              bindConsentTransport(controller.signal, {
                key, instance: deps.instanceId, signedOut: signedOutConsent,
                active: () => !stopping && !ownerPaused && !logoutFlight && ingressOwnerDrain === ownerDrainGeneration &&
                  !response.destroyed && !response.writableEnded && nativeDocument() && key === readNativeWindowKey() &&
                  (signedOutConsent ? deps.isCleanlySignedOutIdle?.() === true : deps.isOwnerReady?.() === true),
              });
            }
            const routed = await deps.ipcRoute.handle({
              channel, caller: documentFromUntrusted ? null : caller, headers: request.headers, body,
              signal: controller.signal, trustedNativeClient,
              ...(documentStream && (channel === DOCUMENT_LIFETIME_CONTROL || (deps.ipcRoute.documentPolicy ?? HOST_IPC_DOCUMENT_POLICY)
                .requiresDocumentConnection(channel, Array.isArray(body?.args) ? body.args : undefined)) && nativeDocument() && {
                documentStream,
                ...((confirming || deletionControl) && { deletionTransport: {
                  connected: () => nativeDocument() && !response.destroyed && !response.writableEnded &&
                    !controller.signal.aborted && ingressOwnerDrain === ownerDrainGeneration && documentStream.connected(),
                  next: () => {
                    const active = deps.readSessionOwnerStamp?.();
                    return active?.dataOwnerId === null && active.ownerGeneration === body.owner.ownerGeneration + 1;
                  },
                  excludeSelf,
                } }),
                assertCallerAuthorized() {
                  if (!nativeDocument() || controller.signal.aborted || !documentStream.current(body.owner))
                    throw createIpcError('PERMISSION_DENIED', 'Window connection changed');
                },
              }),
              ...(trustedNativeClient && { platformClient: deps.platformClient?.() }),
              onReplyFinished: release => {
                if (replySettled || (confirming && controller.signal.aborted)) {
                  try {
                    release(replyOutcome);
                  } catch (error) {
                    warnReplyFinalizerFailure('reply-register', replyOutcome.delivered, error);
                  }
                } else replyCleanup.push(release);
              },
              ...(imBindingCall && trustedNativeClient && {
                ownerRuntimeIsCurrent: () => ingressOwnerDrain === ownerDrainGeneration && !ownerRequestUnavailable(),
              }),
            });
            const finalizeReply = routed.prepareReply && !response.destroyed && await routed.prepareReply();
            if (!response.writableEnded && !response.destroyed && response.socket?.destroyed !== true) {
              const result = finalizeReply ? finalizeReply() : routed;
              if (routed.consumeReply && result.body.ok) {
                const bytes = JSON.stringify(result.body);
                if (!routed.consumeReply()) {
                  expectDelivered = false;
                  send(response, 409, { error: 'owner_runtime_unavailable' });
                  replySent = true;
                } else {
                  expectDelivered = true;
                  if (replyCleanup.length > 0) response.once('finish', onFinish);
                  response.writeHead(result.status, JSON_HEADERS);
                  response.end(bytes);
                  replySent = true;
                }
              } else {
                expectDelivered = result.status >= 200 && result.status < 300 && result.body?.ok === true;
                if (expectDelivered && replyCleanup.length > 0) response.once('finish', onFinish);
                send(response, result.status, result.body);
                replySent = true;
              }
            }
          } catch (error) {
            threw = true;
            throw error;
          } finally {
            if (!threw && replySent && expectDelivered && replyCleanup.length > 0 && !replySettled) {
              if (
                replySocket?.errored ||
                replySocket?.destroyed ||
                response.errored ||
                response.destroyed ||
                response.closed ||
                request.aborted ||
                controller.signal.aborted
              ) {
                settleReply(false);
              } else if (response.writableFinished) {
                onFinish();
              } else {
                flushTimeout = setTimeout(() => {
                  controller.abort();
                  settleReply(false);
                  response.destroy();
                }, replyFlushTimeoutMs);
                flushTimeout.unref?.();
                await replyFinished;
              }
            }
            if (!replySettled) settleReply(false);
          }
          return;
        }
        const trustedNativeClient = isTrustedNativeClient();
        const confirmationDocument = (url.pathname === '/api/ghosts/confirm/resolve' || url.pathname === '/api/ghosts/install-consent/resolve')
          && (request.headers[HOST_IPC_CALLER_DOCUMENT_HEADER] !== undefined || streamId !== undefined);
        const resolveDocumentConfirmation = confirmationDocument
          ? (kind, requestId, confirmed, cancel = false, defer = false) => {
              const doc = request.headers[HOST_IPC_CALLER_DOCUMENT_HEADER];
              if (!nativeDocument() || !documentStream || typeof doc !== 'string' || !doc) return false;
              return documentStream.resolveConfirmation(doc, kind, requestId, confirmed, cancel, defer);
            }
          : undefined;
        if (loginRequest && isTrustedNativeClient() && loginEpoch !== deps.authAccounts?.loginEpoch?.()) {
          send(response, 409, { error: 'AUTH_FLOW_SUPERSEDED' });
          return;
        }
        const routed = await service(url.pathname, body, { caller, trustedNativeClient, runSshTask, resolveDocumentConfirmation,
          accountWindow: url.pathname.startsWith('/api/auth/accounts/') ? accountWindow() : undefined });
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
        const subscription = deps.readSessionOwnerStamp?.();
        const connected = versioned && nativeDocument() && url.searchParams.get('confirmations') === '1'
          && !!subscription?.dataOwnerId && subscription.dataOwnerId === request.headers['x-cindy-host-owner']
          && String(subscription.ownerGeneration) === request.headers['x-cindy-host-owner-generation']
          && typeof streamId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(streamId);
        if (documentStream) { send(response, 409, { error: 'duplicate_connection' }); return; }
        const key = readNativeWindowKey();
        let windowChallengeRefusal;
        if (connected) {
          if (ownerRequestUnavailable()) windowChallengeRefusal = ownerRuntimeReason(deps.ownerUnavailableReason?.(), 'OWNER_NOT_READY');
          else if (!deps.connectController) windowChallengeRefusal = 'WINDOW_STREAM_CONNECT_CONTROLLER_UNAVAILABLE';
          else if (!deps.ipcRoute?.authenticatedDocument) windowChallengeRefusal = 'WINDOW_STREAM_DOCUMENT_REGISTRY_UNAVAILABLE';
          else if (!(key?.type === 'public' && key.asymmetricKeyType === 'ed25519')) windowChallengeRefusal = 'WINDOW_STREAM_KEY_UNAVAILABLE';
          else if (!(url.searchParams.getAll('protocol').length === 1 && url.searchParams.getAll('confirmations').length === 1))
            windowChallengeRefusal = 'WINDOW_STREAM_CONFIRMATION_PROTOCOL_INVALID';
          if (windowChallengeRefusal) logPreAdmissionRefusal('window_stream', windowChallengeRefusal);
        }
        const challenge = connected && !windowChallengeRefusal ? randomBytes(32).toString('base64url') : undefined;
        const progressHeaders = hostWallpaperProgressHeaders(url.searchParams, !!challenge);
        response.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store, no-transform',
          'x-accel-buffering': 'no',
          connection: 'keep-alive',
          ...progressHeaders,
          ...(challenge && { 'x-cindy-window-challenge': challenge }),
          ...(versioned ? { 'x-cindy-event-protocol': '2' } : {}),
        });
        const native = isTrustedNativeClient();
        const webOwnerAtSubscribe = native ? undefined : subscription;
        const requestedOwner = request.headers['x-cindy-host-owner'];
        const requestedGeneration = Number(request.headers['x-cindy-host-owner-generation']);
        const gitWatchStream = request.headers[HOST_GIT_WATCH_STREAM_HEADER];
        const modelConnection = request.headers[MODEL_CONNECTION_HEADER];
        const disconnectModelPages = native && versioned && typeof modelConnection === 'string'
          && /^[0-9a-f-]{36}$/.test(modelConnection) && typeof requestedOwner === 'string' && Number.isSafeInteger(requestedGeneration)
          ? deps.officialModelPages?.connect(modelConnection, { dataOwnerId: requestedOwner || null, ownerGeneration: requestedGeneration }) : undefined;
        if (disconnectModelPages) response.once('close', disconnectModelPages);
        const disconnectGitWatch = native && versioned && typeof requestedOwner === 'string'
          && Number.isSafeInteger(requestedGeneration) && typeof gitWatchStream === 'string'
          && /^[a-f0-9-]{36}$/.test(gitWatchStream)
          ? deps.connectGitWatch?.(gitWatchStream, { dataOwnerId: requestedOwner, ownerGeneration: requestedGeneration })
          : undefined;
        const disconnectSearch = native && versioned && url.searchParams.get('projectSearch') === '1' && typeof requestedOwner === 'string'
          && Number.isSafeInteger(requestedGeneration) && typeof gitWatchStream === 'string'
          && /^[a-f0-9-]{36}$/.test(gitWatchStream)
          ? deps.connectProjectSearch?.(gitWatchStream, { dataOwnerId: requestedOwner, ownerGeneration: requestedGeneration }, batch => {
            if (response.destroyed || response.writableEnded || !isWebAuthorized(request, deps)) return false;
            if (response.writableLength > HOST_PROMPT_BUFFER_BYTES) { response.end(); return false; }
            response.write(`data: ${JSON.stringify({ type: 'project_search', streamId: gitWatchStream, batch })}\n\n`);
            return true;
          }) : undefined;
        const regionalSlot = Symbol();
        const pendingRegional = new Map();
        const writeEvent = (hostEvent, live = false) => {
          const event = native ? hostEvent : webRosterEvent(hostEvent);
          if (live && event[regionalSlot]) {
            const pending = pendingRegional.get(event[regionalSlot]);
            if (pending?.current()) {
              response.write('id: ' + event.seq + '\ndata: ' + JSON.stringify({ ...pending.frame, seq: event.seq }) + '\n\n');
              pending.sent = true;
              return;
            }
          }
          const memberStream = event.type === 'orca_worker_changed' && versioned && native
            && request.headers['x-cindy-orca-index'] === '1';
          const memberOwner = memberStream && deps.workerChangeOwner?.(event, {
            dataOwnerId: requestedOwner, ownerGeneration: requestedGeneration,
          });
          const owner = event.ownerStamp;
          const scopedEvent = isOwnerScopedHostEvent(event);
          const credentialSwitchEvent = event.type === 'plugin_push'
            && CREDENTIAL_SWITCH_PUSH_CHANNELS.has(event.channel);
          const scopedWebEvent = (scopedEvent || credentialSwitchEvent) && !native;
          const preference = (event.type === 'plugin_push' && isHostPreferencePush(event.channel))
            || event.type === 'new_maker_worktree_branch_changed'
            || event.type === 'new_maker_defaults_changed';
          const privateEvent = preference || scopedEvent || credentialSwitchEvent || deps.requiresNativeOwnerEvent?.(event) === true
            || (event.type === 'plugin_push' && event.channel === 'maker:companion-cloud:changed');
          const sessionEvent = event.sessionAction === true && (event.type === 'session_changed' || event.type === 'message_created');
          const current = (privateEvent && (native || scopedWebEvent)) || sessionEvent ? deps.readSessionOwnerStamp?.() : undefined;
          const matchesCurrent = !!current?.dataOwnerId && owner?.dataOwnerId === current.dataOwnerId
            && owner.ownerGeneration === current.ownerGeneration;
          const matchesSubscription = scopedWebEvent
            ? webOwnerAtSubscribe?.dataOwnerId === current?.dataOwnerId && webOwnerAtSubscribe?.ownerGeneration === current?.ownerGeneration
            : typeof requestedOwner === 'string' && current?.dataOwnerId === requestedOwner
              && current?.ownerGeneration === requestedGeneration;
          if (live && versioned && matchesCurrent && !matchesSubscription && (scopedWebEvent
            || (typeof requestedOwner === 'string' && Number.isSafeInteger(requestedGeneration)))) {
            response.end();
            return;
          }
          const hideOwnerEvent = (privateEvent && (!matchesCurrent || !matchesSubscription))
            || (sessionEvent && (!matchesCurrent || (native ? !matchesSubscription
              : webOwnerAtSubscribe?.dataOwnerId !== owner?.dataOwnerId
                || webOwnerAtSubscribe?.ownerGeneration !== owner?.ownerGeneration)));
          const hideGitWatchEvent = event.gitWatchStream !== undefined && (!disconnectGitWatch || event.gitWatchStream !== gitWatchStream);
          const visible = event.type === 'host_model_progress' || event.type === 'host_wallpaper_progress' || event.type === 'host_market_install_progress'
            || (event.type === 'plugin_push' && DOCUMENT_SCOPED_IM_PUSH_CHANNELS.has(event.channel))
            || (event.type === 'plugin_push' && event.channel === WECHAT_AUTHORIZATION_PUSH_CHANNEL)
            || (deps.regionalHandover && event.type === 'plugin_push' && REGIONAL_PUSH_CHANNELS.has(event.channel))
            || (preference && !nativeDocument()) || (memberStream && !memberOwner) || hideOwnerEvent || hideGitWatchEvent || (!native && event.type === 'plugin_push'
            && (isHostGhostMirrorPush(event.channel) || event.channel === HOST_IM_STATUS_INVALIDATED || event.channel === 'maker:goal:status-changed'
              || event.channel === SKILLHUB_PUBLISH_PROGRESS || event.channel === 'worktree:create-progress'))
            ? { type: 'host_event_hidden', seq: event.seq }
            : memberOwner ? { ...event, ownerStamp: memberOwner }
            : !native && (scopedEvent || credentialSwitchEvent || sessionEvent || (event.type === 'plugin_push' && event.channel === SKILLHUB_LOCAL_STATE_CHANGED))
              ? { ...event, ownerStamp: undefined, sessionAction: undefined } : event;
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
            if (!event?.progress || typeof event.progress !== 'object') return;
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
        let onDisconnectStream;
        let onRevokeStream;
        const unsubscribe = deps.events.subscribe((event) => {
          if (response.writableEnded) return;
          if (!isWebAuthorized(request, deps)) { onRevokeStream?.(); response.end(); return; }
          writeEvent(event, true);
          response.flush?.();
        });
        const confirmationCaller = deps.webAuth.caller?.(request.headers.cookie)
          ?? (isAuthorized(request.headers.authorization, deps.token) ? `local-api:${deps.instanceId}` : null);
        const sendPrompt = event => {
          if (response.writableEnded || response.destroyed || response.writableLength > HOST_PROMPT_BUFFER_BYTES || !isWebAuthorized(request, deps)) return false;
          const written = response.write(`data: ${JSON.stringify({ type: 'host_prompt', channel: event.channel, payload: event.payload })}\n\n`);
          response.flush?.();
          return written || response.writableLength === 0 ||
            (event.channel === 'ghosts:live-screen-view' && event.payload?.retire === true) || event.channel === 'plugin-ui:action';
        };
        const pluginUiFrames = versioned && url.searchParams.get('pluginUi') === '1' && isTrustedNativeClient();
        const disconnectController = confirmationCaller && versioned && url.searchParams.get('confirmations') === '1'
          ? deps.connectController?.(confirmationCaller, sendPrompt) : undefined;
        if (connected && disconnectController?.registerDocument && requestedOwner && Number.isSafeInteger(requestedGeneration)) {
          const controller = new AbortController();
          const windows = new AbortController();
          const owner = { dataOwnerId: requestedOwner, ownerGeneration: requestedGeneration };
          const registeredDocuments = new Map();
          let transportDisconnected = false;
          let streamRevoked = false;
          onRevokeStream = () => { streamRevoked = true; };
          const disconnectStream = () => {
            if (transportDisconnected) return;
            transportDisconnected = true;
            if (documentStreams.get(streamId) === stream) {
              documentStreams.delete(streamId);
              notifyNativeClientChanged();
            }
            registeredDocuments.clear();
            controller.abort();
          };
          onDisconnectStream = disconnectStream;
          const stream = {
            id: streamId, signal: controller.signal,
            ...windowOpenProof(key, deps.instanceId, streamId, challenge, AbortSignal.any([controller.signal, windows.signal])),
            isTransportDisconnectOnly() {
              return transportDisconnected && !streamRevoked && !stopping && !logoutFlight && !windows.signal.aborted;
            },
            retire() {
              streamRevoked = true;
              registeredDocuments.clear();
              controller.abort();
            },
            checkWindowKey() {
              if (key && key !== readNativeWindowKey()) windows.abort();
            },
            connected() {
              return !controller.signal.aborted && documentStreams.get(streamId) === stream && nativeDocument()
                && !response.destroyed && !response.writableEnded && !stopping && !ownerPaused && !logoutFlight
                && ingressOwnerDrain === ownerDrainGeneration;
            },
            current(stamp) {
              stream.checkWindowKey();
              const active = deps.readSessionOwnerStamp?.();
              if (active?.dataOwnerId !== requestedOwner || active.ownerGeneration !== requestedGeneration) {
                windows.abort();
                return false;
              }
              return stream.connected() && !ownerRequestUnavailable()
                && stamp?.dataOwnerId === requestedOwner && stamp.ownerGeneration === requestedGeneration;
            },
            resolveConfirmation(document, kind, requestId, confirmed, cancel = false, defer = false) {
              if (typeof document !== 'string' || !document || !stream.current(owner)) return false;
              const handle = registeredDocuments.get(document);
              if (!handle) return false;
              return cancel
                ? (typeof handle.cancel === 'function' ? handle.cancel(kind, requestId) : false)
                : handle.resolve(kind, requestId, confirmed, defer);
            },
            registerDocument(document) {
              if (!stream.current(owner)) return false;
              const life = deps.ipcRoute?.authenticatedDocument?.(streamId, document, owner);
              if ((challenge || deps.regionalHandover) && !life) return false;
              const isCaptureTraffic = life?.windowBinding?.kind === 'capture-traffic';
              const deliver = isCaptureTraffic
                ? () => false
                : event => {
                    if (!stream.current(owner)) return false;
                    const sent = sendPrompt({ ...event, payload: { ...event.payload, document, ownerStamp: owner, streamId } });
                    if (!sent && event.channel === 'ghosts:live-screen-view' && event.payload?.retire) response.destroy();
                    return sent;
                  };
              if (life?.windowBinding) {
                deliver.retireWindow = life.retire;
                if (isCaptureTraffic) {
                  deliver.bindCaptureTrafficWindow = (registration, active) => {
                    life.assertCurrent();
                    if (
                      registration.document !== document
                      || !stream.current(registration.owner)
                      || !life.windowBinding.windowKey
                    ) {
                      throw new Error('Window changed');
                    }
                    return Object.freeze({
                      windowRole: life.windowBinding.windowRole,
                      connectionGeneration: life.windowBinding.connectionGeneration,
                      streams: life.windowBinding.streams,
                      windowKey: life.windowBinding.windowKey,
                      isRetiring: () => active() && life.isCaptureRetiring?.() === true,
                      wasStreamDisconnectOnly: () => life.wasStreamDisconnectOnly?.() === true,
                      assertActive() {
                        if (!active()) throw new Error('Window changed');
                        life.assertCurrent();
                      },
                    });
                  };
                } else {
                  deliver.bindWindow = (registration, active) => {
                    life.assertCurrent();
                    if (registration.document !== document || !stream.current(registration.owner)) throw new Error('Window changed');
                    registerModelProgress(response, stream, registration, life, active);
                    return Object.freeze({ ...life.windowBinding,
                      ...(progress && { sendWallpaperProgress: progress(registration, life, active) }),
                      sendMarketInstallProgress: marketProgress(registration, life, active) });
                  };
                }
              }
              if (life && !isCaptureTraffic) registerTerminalStream(response, stream, life, owner, () => isWebAuthorized(request, deps));
              if (pluginUiFrames && !isCaptureTraffic) {
                deliver.pluginUi = frame => {
                  if (!stream.current(owner) || !isWebAuthorized(request, deps) || response.writableEnded || response.destroyed
                    || response.writableLength > HOST_PROMPT_BUFFER_BYTES) return false;
                  try { life?.assertCurrent(); } catch { return false; }
                  response.write(`data: ${JSON.stringify({ type: 'host_plugin_ui', document, streamId, ownerStamp: owner,
                    epoch: frame.epoch, updates: frame.updates })}\n\n`);
                  response.flush?.();
                  return true;
                };
              }
              if ((deps.regionalHandover || life) && !isCaptureTraffic) {
                const canDeliverRegional = (channel, targetDoc, targetStamp) => {
                  try { life.assertCurrent(); } catch { return false; }
                  const allowedChannel = (!!deps.regionalHandover?.()
                    && (REGIONAL_PUSH_CHANNELS.has(channel) || channel === WECHAT_AUTHORIZATION_PUSH_CHANNEL))
                    || DOCUMENT_SCOPED_IM_PUSH_CHANNELS.has(channel);
                  return allowedChannel
                    && targetDoc === document && stream.current(targetStamp) && isWebAuthorized(request, deps)
                    && response.writableLength <= HOST_PROMPT_BUFFER_BYTES;
                };
                deliver.canDeliverRegional = canDeliverRegional;
                deliver.regional = frame => {
                  const current = () => frame.type === 'plugin_push'
                    && canDeliverRegional(frame.channel, frame.document, frame.ownerStamp);
                  if (!current()) return false;
                  const key = Symbol();
                  const pending = { current, sent: false, frame: { type: frame.type, channel: frame.channel, ownerStamp: owner,
                    payload: { document, streamId, value: frame.payload } } };
                  pendingRegional.set(key, pending);
                  try {
                    deps.events.publish({ type: 'host_event_hidden', [regionalSlot]: key });
                    return pending.sent;
                  } finally { pendingRegional.delete(key); }
                };
              }
              try {
                const handle = disconnectController.registerDocument(document, deliver);
                if (!handle) {
                  deliver.retireWindow?.();
                  return handle;
                }
                registeredDocuments.set(document, handle);
                const retireOriginal = handle.retire;
                handle.retire = () => {
                  if (registeredDocuments.get(document) === handle) registeredDocuments.delete(document);
                  retireOriginal();
                };
                return handle;
              } catch (error) {
                deliver.retireWindow?.();
                throw error;
              }
            },
          };
          const progress = progressHeaders['x-cindy-wallpaper-progress'] === '1' && wallpaperWriter(response, stream, owner);
          const marketProgress = marketInstallProgressWriter(response, stream, owner);
          documentStreams.set(streamId, stream);
          notifyNativeClientChanged();
          response.once('close', disconnectStream);
        }
        let countedNativeStream = native;
        if (countedNativeStream) {
          nativeEventStreams += 1;
          notifyNativeClientChanged();
        }
        const releaseNativeStream = () => {
          if (!countedNativeStream) return;
          countedNativeStream = false;
          nativeEventStreams -= 1;
          notifyNativeClientChanged();
        };
        response.once('close', releaseNativeStream);
        const keepAlive = setInterval(() => {
          if (response.writableEnded) return;
          if (!isWebAuthorized(request, deps)) { onRevokeStream?.(); response.end(); return; }
          response.write(': ping\n\n');
        }, 15_000);
        const revoke = deps.webAuth.onRevoke(() => { onRevokeStream?.(); response.end(); });
        request.on('close', () => {
          releaseNativeStream();
          onDisconnectStream?.();
          disconnectSearch?.();
          disconnectGitWatch?.();
          disconnectController?.();
          revoke();
          clearInterval(keepAlive);
          unsubscribe();
          unsubscribeNativeProgress?.();
        });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/health') {
        const relay = deps.ownsRelayConnection?.() ? { relay: true } : {};
        if (!isWebAuthorized(request, deps)) {
          send(response, 200, { status: 'ok', service: 'cindy-host', ...relay });
          return;
        }
        const health = await deps.probe();
        const localClient = request.headers.origin === undefined && isAuthorized(request.headers.authorization, deps.token);
        const release = localClient ? (deps.release ?? hostPackagedReleaseIdentity()) : undefined;
        const rawLoginSession = localClient
          ? (typeof deps.loginSession === 'function' ? deps.loginSession() : deps.loginSession)
          : undefined;
        const legacyPluginApprovals = localClient ? deps.legacyPluginApprovals?.() : undefined;
        const pluginChromium = localClient ? deps.pluginChromium?.() : undefined;
        send(response, 200, { ...health, ...relay,
          ...(release && typeof release.version === 'string' && release.version ? { version: release.version } : {}),
          ...(release && typeof release.commit === 'string' && release.commit ? { commit: release.commit } : {}),
          ...(release && typeof release.region === 'string' && release.region && health.region === undefined ? { region: release.region } : {}),
          ...(typeof rawLoginSession === 'string' && rawLoginSession ? { loginSession: rawLoginSession } : {}),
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
          const body = await readJson(request);
          const flight = logout(body, accountWindow(), response);
          if (!flight) return;
          const result = await flight;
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
      const typed = parseTypedError(error);
      const status = typed ? typedErrorStatus(typed.code) : null;
      if (typed && status !== null) { send(response, status, { error: typed.code, message: `[${typed.code}] ${typed.message}`, ...(typed.reason && { reason: typed.reason }) }); return; }
      send(response, 500, { error: 'internal_error', message: clientErrorMessage(error) });
    } finally {
      finishOwnerRequest?.();
      activeRequests--;
      settleWaitingStops();
      if (!activeRequests) finishRequestDrain?.();
    }
  });
  server.keepAliveTimeout = HOST_SERVER_KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = HOST_SERVER_HEADERS_TIMEOUT_MS;
  platformSockets = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024, perMessageDeflate: false });
  server.on('upgrade', (request, socket, head) => {
    if (request.headers[migration.header] !== undefined || request.url !== '/control/platform/socket' || stopping || ownerPaused || logoutFlight
      || !isLoopbackRequest(request) || request.headers.origin
      || !isAuthorized(request.headers.authorization, deps.token)
      || !deps.instanceId || request.headers['x-cindy-host-instance'] !== deps.instanceId
      || deps.isOwnerReady?.() === false || !deps.platformClient?.()) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return;
    }
    const bridge = deps.platformClient();
    platformSockets.handleUpgrade(request, socket, head, ws => {
      notifyNativeClientChanged();
      ws.once('close', notifyNativeClientChanged);
      void bridge.accept(ws).catch(() => ws.terminate());
    });
  });
  server.once('close', () => { for (const socket of platformSockets.clients) socket.terminate(); platformSockets.close(); });
  const waitForRequests = (graceMs = SHUTDOWN_REQUEST_GRACE_MS) => {
    if (!activeRequests) return true;
    return new Promise(resolve => {
      const finish = drained => {
        clearTimeout(timer);
        finishRequestDrain = undefined;
        resolve(drained);
      };
      const timer = setTimeout(() => finish(activeRequests === 0), graceMs);
      finishRequestDrain = () => finish(true);
    });
  };
  const stopServer = async (nativeHandoff, options) => {
    stopping = true;
    retireStreams();
    deps.migrationProgress?.finish();
    deps.platformClient?.()?.close();
    for (const socket of platformSockets.clients) socket.terminate();
    const rawGrace = options?.requestGraceMs;
    const graceMs = typeof rawGrace === 'number' && Number.isFinite(rawGrace) && rawGrace >= 0
      ? rawGrace
      : SHUTDOWN_REQUEST_GRACE_MS;
    const cutAfter = options?.cutRequestsAfterMs;
    const cut = cutAfter === undefined ? undefined : setTimeout(() => server.closeAllConnections(), cutAfter);
    let drained = false;
    try {
      if (nativeHandoff) await nativeHandoff;
    } finally {
      server.close();
      [, drained] = await Promise.all([cancelPendingAuth(), waitForRequests(graceMs)]).finally(() => clearTimeout(cut));
    }
    return Object.freeze({ drained });
  };
  const stopAccepting = (nativeHandoff, options) => stopFlight ??= stopServer(nativeHandoff, options);
  const freezeOwnerRequests = () => {
    if (!ownerPaused) ownerDrainGeneration++;
    ownerPaused = true;
    retireStreams();
    deps.migrationProgress?.finish();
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
  server.once('close', () => {
    unsubscribeSessions?.();
    unsubscribeWindowKey?.();
  });
  return Object.assign(server, { stopAccepting, freezeOwnerRequests, pauseOwnerRequests, resumeOwnerRequests, hasNativeClient });
}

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
