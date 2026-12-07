/**
 * Single-container entrypoint for Cindy self-hosted relay (device-link + private Agent-Net).
 *
 * Lifecycle:
 * - Uninitialized data directory: requires SETUP_TOKEN or SETUP_TOKEN_FILE (never prints tokens
 *   to logs), listens on HTTP_HOST:HTTP_PORT with a one-time, token-protected POST setup endpoint
 *   (no web UI; GET requests return 404 except /health). Once claimed by Cindy Desktop, it runs
 *   `relay.mjs init`, writes `agent-net-bootstrap.json` and `docker-config.json`, closes the setup
 *   server permanently, and starts both relay processes.
 * - Initialized data directory (restarts / image upgrades): starts `relay.mjs` and `agent-net.mjs`
 *   directly (the Agent-Net plain-HTTP gateway multiplexes /api/agent-net/* and /api/device-link/*
 *   on HTTP_HOST:HTTP_PORT while preserving trusted reverse-proxy headers).
 */
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { BlockList, isIP } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const SETUP_PATH = '/api/device-link/relay/docker-setup';
export const MIN_SETUP_TOKEN_LENGTH = 16;
const MAX_SETUP_TOKEN_LENGTH = 256;
const MAX_SETUP_BODY_BYTES = 64 * 1024;
const RATE_WINDOW_MS = 5 * 60 * 1000;
const MAX_FAILED_ATTEMPTS = 10;
const MAX_RATE_BUCKETS = 10_000;
const MAX_FORWARDED_HOPS = 8;
const RELAY_READY_TIMEOUT_MS = 15_000;
const SHUTDOWN_GRACE_MS = 10_000;

function log(level, fields) {
  process.stdout.write(`${JSON.stringify({ level, ...fields })}\n`);
}

function sendJson(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(payload)),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  res.end(payload);
}

function parsePort(raw, fallback, name) {
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!/^\d+$/.test(String(raw)) || !Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`INVALID_${name}`);
  }
  return parsed;
}

function plainAddress(address) {
  return /^::ffff:\d{1,3}(?:\.\d{1,3}){3}$/i.test(address) ? address.slice(7) : address;
}

/** Build a trusted-proxy matcher (loopback is always trusted, plus configured IPs/CIDRs). */
export function createTrustedProxyMatcher(entries = []) {
  const list = new BlockList();
  list.addSubnet('127.0.0.0', 8, 'ipv4');
  list.addAddress('::1', 'ipv6');
  for (const raw of entries) {
    const entry = raw.trim();
    if (!entry) continue;
    const [address, prefix, extra] = entry.split('/');
    const family = isIP(address ?? '');
    const bits = prefix === undefined ? undefined : /^\d{1,3}$/.test(prefix) ? Number(prefix) : NaN;
    if (!family || extra !== undefined || Number.isNaN(bits) || (bits !== undefined && bits > (family === 4 ? 32 : 128))) {
      throw new Error('INVALID_TRUSTED_PROXY');
    }
    const type = family === 4 ? 'ipv4' : 'ipv6';
    if (bits === undefined) list.addAddress(address, type);
    else list.addSubnet(address, bits, type);
  }
  return (address) => {
    const family = isIP(address);
    return family !== 0 && list.check(address, family === 4 ? 'ipv4' : 'ipv6');
  };
}

/** Resolve the real client IP for rate limiting, trusting X-Forwarded-For only from trusted proxies. */
export function resolveClientIp(req, isTrustedProxy) {
  const direct = plainAddress(req.socket?.remoteAddress ?? 'unknown');
  if (!isTrustedProxy(direct)) return direct;
  const forwarded = req.headers?.['x-forwarded-for'];
  const header = Array.isArray(forwarded) ? forwarded.join(',') : forwarded;
  if (typeof header !== 'string' || !header.trim()) return direct;
  let client = direct;
  for (const hop of header.split(',').slice(-MAX_FORWARDED_HOPS).reverse()) {
    const address = plainAddress(hop.trim());
    if (!isIP(address)) return client;
    client = address;
    if (!isTrustedProxy(address)) return client;
  }
  return client;
}

function isPlaceholderSetupToken(token) {
  return /^\$\{.*\}$/.test(token)
    || /^(?:replace[-_]?with|change[-_]?me|your[-_]?setup[-_]?token|example[-_]?token)/i.test(token);
}

/**
 * Load the operator-provisioned setup token from SETUP_TOKEN_FILE or SETUP_TOKEN.
 * Tokens are never generated into container logs; obvious unreplaced placeholders are rejected.
 */
export async function resolveSetupToken(env = process.env) {
  const tokenFile = env.SETUP_TOKEN_FILE?.trim();
  if (tokenFile) {
    const raw = (await readFile(tokenFile, 'utf8')).trim();
    if (raw.length < MIN_SETUP_TOKEN_LENGTH || raw.length > MAX_SETUP_TOKEN_LENGTH || isPlaceholderSetupToken(raw)) {
      throw new Error('INVALID_SETUP_TOKEN');
    }
    return { token: raw, source: 'file' };
  }
  const envToken = env.SETUP_TOKEN?.trim() ?? '';
  if (!envToken) {
    throw new Error('SETUP_TOKEN_REQUIRED');
  }
  if (envToken.length < MIN_SETUP_TOKEN_LENGTH || envToken.length > MAX_SETUP_TOKEN_LENGTH || isPlaceholderSetupToken(envToken)) {
    throw new Error('INVALID_SETUP_TOKEN');
  }
  return { token: envToken, source: 'env' };
}

function tokenEquals(expected, provided) {
  if (typeof provided !== 'string' || provided.length === 0) return false;
  const a = createHash('sha256').update(expected).digest();
  const b = createHash('sha256').update(provided).digest();
  return timingSafeEqual(a, b);
}

function isAllowedUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
  if (parsed.protocol === 'https:') return true;
  return parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
}

function isNonEmptyString(value, max = 512) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}

/** Validate the public-only claim payload submitted by Cindy Desktop. */
export function validateClaimPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'BAD_REQUEST', message: 'payload must be an object' };
  }
  const init = raw.init;
  if (!init || typeof init !== 'object' || Array.isArray(init)) {
    return { ok: false, code: 'BAD_REQUEST', message: 'init is required' };
  }
  const requiredFields = [
    'name',
    'relayId',
    'ownerUserId',
    'ownerDeviceId',
    'ownerDeviceName',
    'ownerCredentialHash',
    'ownerPublicKey',
  ];
  for (const field of requiredFields) {
    if (!isNonEmptyString(init[field])) {
      return { ok: false, code: 'BAD_REQUEST', message: `init.${field} is required` };
    }
  }
  if (!init.ownerCert || typeof init.ownerCert !== 'object' || Array.isArray(init.ownerCert)) {
    return { ok: false, code: 'BAD_REQUEST', message: 'init.ownerCert is required' };
  }

  const bootstrap = raw.agentNetBootstrap;
  if (!bootstrap || typeof bootstrap !== 'object' || Array.isArray(bootstrap)) {
    return { ok: false, code: 'BAD_REQUEST', message: 'agentNetBootstrap is required' };
  }
  if (
    bootstrap.networkId !== `private:${init.relayId}`
    || bootstrap.rootPublicKey !== init.ownerPublicKey
    || !isNonEmptyString(bootstrap.name, 128)
    || !bootstrap.ownerCertificate
    || typeof bootstrap.ownerCertificate !== 'object'
    || Array.isArray(bootstrap.ownerCertificate)
  ) {
    return { ok: false, code: 'RELAY_MISMATCH', message: 'agentNetBootstrap does not match init identity' };
  }

  let publicUrl;
  if (raw.publicUrl !== undefined) {
    if (!isAllowedUrl(raw.publicUrl)) {
      return { ok: false, code: 'BAD_REQUEST', message: 'invalid publicUrl' };
    }
    publicUrl = raw.publicUrl.replace(/\/+$/, '');
  }

  let auth;
  if (raw.auth !== undefined && raw.auth !== null) {
    if (typeof raw.auth !== 'object' || Array.isArray(raw.auth)) {
      return { ok: false, code: 'BAD_REQUEST', message: 'invalid auth config' };
    }
    const { issuer, region, peerIssuer, peerRegion } = raw.auth;
    if (!isAllowedUrl(issuer) || !['cn', 'global'].includes(region)) {
      return { ok: false, code: 'BAD_REQUEST', message: 'invalid auth issuer or region' };
    }
    if (peerIssuer !== undefined) {
      if (!isAllowedUrl(peerIssuer) || !['cn', 'global'].includes(peerRegion) || peerRegion === region) {
        return { ok: false, code: 'BAD_REQUEST', message: 'invalid auth peer config' };
      }
    }
    auth = {
      issuer: issuer.replace(/\/+$/, ''),
      region,
      ...(peerIssuer ? { peerIssuer: peerIssuer.replace(/\/+$/, ''), peerRegion } : {}),
    };
  }

  return {
    ok: true,
    value: {
      init: {
        name: init.name,
        relayId: init.relayId,
        ownerUserId: init.ownerUserId,
        ownerDeviceId: init.ownerDeviceId,
        ownerDeviceName: init.ownerDeviceName,
        ownerCredentialHash: init.ownerCredentialHash,
        ownerPublicKey: init.ownerPublicKey,
        ownerCert: init.ownerCert,
      },
      agentNetBootstrap: bootstrap,
      publicUrl,
      auth,
    },
  };
}

async function fileExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function writeJsonAtomic(filePath, value, mode = 0o600) {
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { mode, flag: 'wx' });
    await rename(tmp, filePath);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.from(chunk);
    size += buf.length;
    if (size > limit) {
      const err = new Error('PAYLOAD_TOO_LARGE');
      err.status = 413;
      throw err;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/** Initialize relay-state.json via relay.mjs init, then persist agent-net bootstrap & docker config. */
export async function applyClaim(options, payload) {
  const { dataDir, nodeExec = process.execPath, relayBundle } = options;
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const statePath = path.join(dataDir, 'relay-state.json');
  if (await fileExists(statePath)) {
    const err = new Error('ALREADY_INITIALIZED');
    err.status = 409;
    throw err;
  }
  const { init, agentNetBootstrap, publicUrl, auth } = payload;
  const initArgs = [
    relayBundle,
    'init',
    '--data',
    dataDir,
    '--name',
    init.name,
    '--owner-user',
    init.ownerUserId,
    '--owner-device',
    init.ownerDeviceId,
    '--owner-device-name',
    init.ownerDeviceName,
    '--owner-credential-hash',
    init.ownerCredentialHash,
    '--relay-id',
    init.relayId,
    '--owner-public-key',
    init.ownerPublicKey,
    '--owner-cert',
    Buffer.from(JSON.stringify(init.ownerCert)).toString('base64url'),
  ];
  try {
    await execFileAsync(nodeExec, initArgs, { timeout: 30_000 });
  } catch (error) {
    const stdout = typeof error?.stdout === 'string' ? error.stdout.trim() : '';
    let parsed;
    try {
      parsed = JSON.parse(stdout.split('\n').pop() ?? '{}');
    } catch {
      parsed = null;
    }
    const err = new Error(parsed?.code === 'ALREADY_INITIALIZED' ? 'ALREADY_INITIALIZED' : 'BAD_REQUEST');
    err.status = parsed?.code === 'ALREADY_INITIALIZED' ? 409 : 400;
    err.detail = typeof parsed?.message === 'string' ? parsed.message : 'relay init failed';
    throw err;
  }

  try {
    await writeJsonAtomic(path.join(dataDir, 'agent-net-bootstrap.json'), agentNetBootstrap, 0o600);
    await writeJsonAtomic(
      path.join(dataDir, 'docker-config.json'),
      {
        ...(publicUrl ? { publicUrl } : {}),
        ...(auth ? { auth } : {}),
      },
      0o600,
    );
  } catch (error) {
    // Roll back relay-state.json if persisting the rest of the claim fails so container stays claimable.
    await rm(statePath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Start the one-time setup HTTP server (no web UI).
 * Rate-limits invalid token attempts per verified client IP (resolving X-Forwarded-For from
 * trusted proxies) without a shared global bucket so third-party probes cannot block the real claim.
 */
export async function startSetupServer(options) {
  const {
    host = '0.0.0.0',
    port = 8080,
    setupToken,
    trustedProxies = [],
    onClaim,
    now = Date.now,
  } = options;

  const isTrustedProxy = createTrustedProxyMatcher(trustedProxies);
  let claiming = false;
  let completed = false;
  const failures = new Map();
  let resolveClaimed;
  const claimed = new Promise((resolve) => {
    resolveClaimed = resolve;
  });

  function sweepExpired(at) {
    for (const [key, bucket] of failures) {
      if (at - bucket.at >= RATE_WINDOW_MS) failures.delete(key);
    }
  }

  function checkRateLimit(key) {
    const at = now();
    const bucket = failures.get(key);
    if (!bucket || at - bucket.at >= RATE_WINDOW_MS) return 0;
    if (bucket.count >= MAX_FAILED_ATTEMPTS) {
      return Math.max(1, Math.ceil((bucket.at + RATE_WINDOW_MS - at) / 1000));
    }
    return 0;
  }

  function recordFailure(key) {
    const at = now();
    const bucket = failures.get(key);
    if (!bucket || at - bucket.at >= RATE_WINDOW_MS) {
      if (!bucket && failures.size >= MAX_RATE_BUCKETS) {
        sweepExpired(at);
        if (failures.size >= MAX_RATE_BUCKETS) {
          const oldest = failures.keys().next().value;
          if (oldest !== undefined) failures.delete(oldest);
        }
      }
      failures.set(key, { at, count: 1 });
    } else {
      bucket.count += 1;
    }
  }

  const server = createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://relay.invalid');
    } catch {
      sendJson(res, 400, { error: { code: 'BAD_REQUEST', message: 'invalid request target' } });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/health') {
      sendJson(res, 200, { status: completed ? 'starting' : 'waiting-for-claim' });
      return;
    }

    // No web UI: every other path or method returns 404.
    if (req.method !== 'POST' || url.pathname !== SETUP_PATH) {
      sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'not found' } });
      return;
    }

    if (completed) {
      sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'not found' } });
      return;
    }

    const clientKey = resolveClientIp(req, isTrustedProxy);
    const retryAfter = checkRateLimit(clientKey);
    if (retryAfter > 0) {
      sendJson(res, 429, { error: { code: 'RATE_LIMITED', message: 'too many failed setup attempts' } }, {
        'retry-after': String(retryAfter),
      });
      return;
    }

    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!tokenEquals(setupToken, bearer)) {
      recordFailure(clientKey);
      sendJson(res, 401, { error: { code: 'SETUP_TOKEN_INVALID', message: 'invalid setup token' } });
      return;
    }

    if (claiming) {
      sendJson(res, 409, { error: { code: 'ALREADY_INITIALIZING', message: 'initialization in progress' } });
      return;
    }
    claiming = true;

    try {
      const rawBytes = await readBody(req, MAX_SETUP_BODY_BYTES);
      let parsed;
      try {
        parsed = JSON.parse(rawBytes.toString('utf8'));
      } catch {
        sendJson(res, 400, { error: { code: 'BAD_REQUEST', message: 'request body must be valid JSON' } });
        return;
      }
      const checked = validateClaimPayload(parsed);
      if (!checked.ok) {
        sendJson(res, 400, { error: { code: checked.code, message: checked.message } });
        return;
      }
      await onClaim(checked.value);
      completed = true;
      let resolved = false;
      const finalizeClaim = () => {
        if (resolved) return;
        resolved = true;
        clearTimeout(fallbackTimer);
        resolveClaimed(checked.value);
      };
      const fallbackTimer = setTimeout(finalizeClaim, 2_000);
      fallbackTimer.unref?.();
      res.once('finish', finalizeClaim);
      res.once('close', finalizeClaim);
      if (!res.destroyed && !res.writableEnded) {
        sendJson(res, 200, { event: 'initialized', relayId: checked.value.init.relayId });
      }
      if (res.destroyed || res.writableFinished) {
        finalizeClaim();
      }
    } catch (error) {
      const status = typeof error?.status === 'number' ? error.status : 500;
      const code = status === 413 ? 'PAYLOAD_TOO_LARGE'
        : status === 409 ? 'ALREADY_INITIALIZED'
        : status === 400 ? 'BAD_REQUEST'
        : 'INTERNAL';
      const message = typeof error?.detail === 'string' ? error.detail : code.toLowerCase();
      sendJson(res, status, { error: { code, message } });
    } finally {
      claiming = false;
    }
  });

  server.headersTimeout = 30_000;
  server.requestTimeout = 30_000;

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  const boundPort = typeof address === 'object' && address ? address.port : port;
  return {
    port: boundPort,
    claimed,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

async function readDockerConfig(dataDir) {
  try {
    const raw = JSON.parse(await readFile(path.join(dataDir, 'docker-config.json'), 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function waitForRelayListening(child, timeoutMs = RELAY_READY_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let settled = false;
    const done = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.off('data', onData);
      child.off('exit', onExit);
      child.off('error', onError);
      fn(arg);
    };
    const timer = setTimeout(() => done(reject, new Error('RELAY_START_TIMEOUT')), timeoutMs);
    const onError = (error) => done(reject, error);
    const onExit = (code) => done(reject, new Error(`RELAY_EXITED_${code ?? 'SIGNAL'}`));
    const onData = (chunk) => {
      const text = chunk.toString('utf8');
      process.stdout.write(text);
      buffer += text;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        try {
          const event = JSON.parse(line);
          if (event.event === 'listening' && typeof event.port === 'number') {
            done(resolve, event.port);
            return;
          }
          if (event.event === 'error') {
            done(reject, new Error(event.code ?? 'RELAY_START_ERROR'));
            return;
          }
        } catch {
          // ignore non-JSON lines
        }
      }
    };
    child.stdout?.on('data', onData);
    child.once('exit', onExit);
    child.once('error', onError);
  });
}

/** Build the CLI arguments for both child processes (exported for unit tests). */
export function buildChildArgs(config) {
  const relayArgs = [
    config.relayBundle,
    'serve',
    '--data',
    config.dataDir,
    '--host',
    '127.0.0.1',
    '--port',
    String(config.legacyPort),
    '--trust-proxy',
  ];
  if (config.publicUrl) relayArgs.push('--public-url', config.publicUrl);

  const agentNetArgs = [
    config.agentNetBundle,
    'serve',
    '--data',
    path.join(config.dataDir, 'agent-net'),
    '--bootstrap',
    path.join(config.dataDir, 'agent-net-bootstrap.json'),
    '--host',
    '127.0.0.1',
    '--port',
    String(config.agentNetPort),
    '--udp-host',
    config.udpHost,
    '--udp-port',
    String(config.udpPort),
    '--legacy-upstream',
    `http://127.0.0.1:${config.legacyPort}`,
    '--gateway-plain-http',
    '--gateway-trust-proxy',
    '--gateway-host',
    config.httpHost,
    '--gateway-port',
    String(config.httpPort),
  ];
  if (config.trustedProxies) agentNetArgs.push('--trusted-proxies', config.trustedProxies);
  if (config.publicUrl) agentNetArgs.push('--public-url', config.publicUrl);
  if (config.stunHost) agentNetArgs.push('--stun-host', config.stunHost);
  if (config.auth?.issuer) {
    agentNetArgs.push('--auth-issuer', config.auth.issuer, '--auth-region', config.auth.region ?? 'global');
    if (config.auth.peerIssuer && config.auth.peerRegion) {
      agentNetArgs.push('--auth-peer-issuer', config.auth.peerIssuer, '--auth-peer-region', config.auth.peerRegion);
    }
  }
  return { relayArgs, agentNetArgs };
}

async function runEntrypoint() {
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const dataDir = path.resolve(process.env.DATA_DIR || '/var/lib/cindy-relay');
  const relayBundle = process.env.RELAY_BUNDLE || path.join(baseDir, 'relay.mjs');
  const agentNetBundle = process.env.AGENT_NET_BUNDLE || path.join(baseDir, 'agent-net.mjs');
  const httpHost = process.env.HTTP_HOST || '0.0.0.0';
  const httpPort = parsePort(process.env.HTTP_PORT, 8080, 'HTTP_PORT');
  const udpHost = process.env.UDP_HOST || '0.0.0.0';
  const udpPort = parsePort(process.env.UDP_PORT, 3479, 'UDP_PORT');
  const legacyPort = parsePort(process.env.LEGACY_PORT, 47820, 'LEGACY_PORT');
  const agentNetPort = parsePort(process.env.AGENT_NET_PORT, 3348, 'AGENT_NET_PORT');
  const trustedProxiesRaw = process.env.TRUSTED_PROXIES?.trim() || undefined;
  const trustedProxyList = trustedProxiesRaw?.split(',').map((entry) => entry.trim()).filter(Boolean) ?? [];
  const stunHost = process.env.STUN_HOST?.trim() || undefined;

  await mkdir(dataDir, { recursive: true, mode: 0o700 });

  const statePath = path.join(dataDir, 'relay-state.json');
  const bootstrapPath = path.join(dataDir, 'agent-net-bootstrap.json');
  const initialized = (await fileExists(statePath)) && (await fileExists(bootstrapPath));

  let shuttingDown = false;

  if (!initialized) {
    const { token: setupToken, source: tokenSource } = await resolveSetupToken(process.env);
    const setupServer = await startSetupServer({
      host: httpHost,
      port: httpPort,
      setupToken,
      trustedProxies: trustedProxyList,
      onClaim: (payload) => applyClaim({ dataDir, relayBundle }, payload),
    });
    log('info', { event: 'setup-ready', tokenSource, listen: `${httpHost}:${setupServer.port}` });
    const stopWaiting = () => {
      shuttingDown = true;
      void setupServer.close().then(() => process.exit(0));
    };
    process.once('SIGTERM', stopWaiting);
    process.once('SIGINT', stopWaiting);

    await setupServer.claimed;
    process.off('SIGTERM', stopWaiting);
    process.off('SIGINT', stopWaiting);
    await setupServer.close();
    if (shuttingDown) return;
    log('info', { event: 'setup-complete', message: 'starting relay and agent-net services' });
  }

  const persisted = await readDockerConfig(dataDir);
  const envPublicUrl = process.env.PUBLIC_URL?.trim();
  const publicUrl = (envPublicUrl || persisted.publicUrl || undefined)?.replace(/\/+$/, '');
  const auth = process.env.AUTH_ISSUER?.trim()
    ? {
        issuer: process.env.AUTH_ISSUER.trim().replace(/\/+$/, ''),
        region: process.env.AUTH_REGION?.trim() || 'global',
        ...(process.env.AUTH_PEER_ISSUER?.trim()
          ? {
              peerIssuer: process.env.AUTH_PEER_ISSUER.trim().replace(/\/+$/, ''),
              peerRegion: process.env.AUTH_PEER_REGION?.trim() || undefined,
            }
          : {}),
      }
    : persisted.auth;

  const { relayArgs, agentNetArgs } = buildChildArgs({
    dataDir,
    relayBundle,
    agentNetBundle,
    httpHost,
    httpPort,
    udpHost,
    udpPort,
    legacyPort,
    agentNetPort,
    trustedProxies: trustedProxiesRaw,
    publicUrl,
    stunHost,
    auth,
  });

  const relayChild = spawn(process.execPath, relayArgs, { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await waitForRelayListening(relayChild);
  } catch (error) {
    relayChild.kill('SIGTERM');
    throw error;
  }
  relayChild.stdout?.pipe(process.stdout);

  const agentNetChild = spawn(process.execPath, agentNetArgs, { stdio: ['ignore', 'inherit', 'inherit'] });

  const shutdown = (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    relayChild.kill('SIGTERM');
    agentNetChild.kill('SIGTERM');
    const force = setTimeout(() => {
      relayChild.kill('SIGKILL');
      agentNetChild.kill('SIGKILL');
      process.exit(exitCode || 1);
    }, SHUTDOWN_GRACE_MS);
    force.unref();
    let remaining = 2;
    const onDone = () => {
      remaining -= 1;
      if (remaining <= 0) {
        clearTimeout(force);
        process.exit(exitCode);
      }
    };
    if (relayChild.exitCode !== null || relayChild.signalCode !== null) remaining -= 1;
    else relayChild.once('exit', onDone);
    if (agentNetChild.exitCode !== null || agentNetChild.signalCode !== null) remaining -= 1;
    else agentNetChild.once('exit', onDone);
    if (remaining <= 0) {
      clearTimeout(force);
      process.exit(exitCode);
    }
  };

  process.once('SIGTERM', () => shutdown(0));
  process.once('SIGINT', () => shutdown(0));

  relayChild.once('exit', (code, signal) => {
    if (shuttingDown) return;
    log('error', { event: 'child-exited', service: 'relay', code, signal });
    shutdown(code || 1);
  });
  agentNetChild.once('exit', (code, signal) => {
    if (shuttingDown) return;
    log('error', { event: 'child-exited', service: 'agent-net', code, signal });
    shutdown(code || 1);
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runEntrypoint().catch((error) => {
    log('error', { event: 'fatal', message: error instanceof Error ? error.message : 'startup failed' });
    process.exitCode = 1;
  });
}
