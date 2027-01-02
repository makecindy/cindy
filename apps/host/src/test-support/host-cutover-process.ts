import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import * as nodeModule from 'node:module';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { isMainThread } from 'node:worker_threads';
import { useSynchronousHooks } from '../loaders/hook-mode.mjs';

type ResolveHookContext = { conditions?: string[]; importAttributes?: Record<string, string>; parentURL?: string };
type ResolveHookResult = { url: string; shortCircuit?: boolean; format?: string };
type NextResolve = (specifier: string, context?: ResolveHookContext) => ResolveHookResult;
type LoadHookContext = { conditions?: string[]; format?: string | null; importAttributes?: Record<string, string> };
type LoadHookResult = { format: string; shortCircuit?: boolean; source?: string | ArrayBufferView };
type NextLoad = (url: string, context?: LoadHookContext) => LoadHookResult;

const credentialsUrl = new URL('../credentials/store.mjs', import.meta.url).href;
const authFetchUrl = new URL('../auth-fetch.mjs', import.meta.url).href;
const barrierUrl = new URL('../agent/platform-startup-barrier.ts', import.meta.url).href;
const barrierJsUrl = new URL('../agent/platform-startup-barrier.js', import.meta.url).href;
const cutoverUrl = new URL('../agent/production-cutover.ts', import.meta.url).href;
const cutoverJsUrl = new URL('../agent/production-cutover.js', import.meta.url).href;
const VIRTUAL_CUTOVER = 'cindy:host-cutover-process-fixture';
const chromiumProxyUrl = new URL('../chromium-proxy.ts', import.meta.url).href;
const macSystemProxyUrl = new URL('../macos-system-proxy.ts', import.meta.url).href;
const outboundProxyUrl = new URL('../outbound-proxy.ts', import.meta.url).href;
const localAgentServiceUrl = new URL('../../../desktop/src/main/local-agent/serviceCore.ts', import.meta.url).href;
const localAgentServiceJsUrl = new URL('../../../desktop/src/main/local-agent/serviceCore.js', import.meta.url).href;
const VIRTUAL_LOCAL_AGENT_SERVICE = 'cindy:host-local-agent-service-fixture';
const LOCAL_AGENT_CLOSE = process.env.CINDY_HOST_TEST_LOCAL_AGENT_CLOSE;
const VIRTUAL_CHROMIUM_PROXY = 'cindy:host-chromium-proxy-fixture';
const VIRTUAL_MAC_SYSTEM_PROXY = 'cindy:host-mac-system-proxy-fixture';
const PROXY_HELPER = process.env.CINDY_HOST_TEST_PROXY_HELPER;
const agentRuntimeUrl = new URL('../agent/runtime.ts', import.meta.url).href;
const agentRuntimeJsUrl = new URL('../agent/runtime.js', import.meta.url).href;
const VIRTUAL_AGENT_RUNTIME = 'cindy:host-agent-runtime-fixture';
const PI_BACKGROUND_RUN = process.env.CINDY_HOST_TEST_PI_BACKGROUND_RUN;

function eventsFile(): string | undefined {
  const dir = process.env.CINDY_HOST_PROCESS_EVENTS_DIR;
  return dir ? path.join(dir, 'host-process-events.jsonl') : undefined;
}

export function logHostProcessEvent(event: Record<string, unknown>): void {
  const file = eventsFile();
  if (!file) return;
  fs.appendFileSync(file, `${JSON.stringify({ ts: Date.now(), pid: process.pid, ...event })}\n`, 'utf8');
}

export function readHostProcessEvents(dir: string): Array<Record<string, unknown>> {
  const file = path.join(dir, 'host-process-events.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
}

function loopbackTarget(args: unknown[]): string | null {
  const [first, second] = args;
  if (typeof first === 'string' && !/^\d+$/.test(first)) return null;
  const options = (first && typeof first === 'object' ? first : { port: first, host: second }) as { path?: string; host?: string };
  if (options.path) return null;
  const host = options.host ?? 'localhost';
  return ['localhost', '127.0.0.1', '::1'].includes(host) ? null : host;
}

function installLoopbackOnlyNetwork(): void {
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardedConnect(this: net.Socket, ...args: unknown[]) {
    const host = loopbackTarget(args);
    if (host !== null) {
      logHostProcessEvent({ type: 'blocked_connect', host });
      process.nextTick(() => this.destroy(Object.assign(new Error(`fixture blocked outbound connection to ${host}`), { code: 'ECONNREFUSED' })));
      return this;
    }
    return (connect as (...values: unknown[]) => net.Socket).apply(this, args);
  } as typeof net.Socket.prototype.connect;
}

const COMPANION_OFFER = `${path.sep}bots${path.sep}.initial-companion`;
const COMPANION_WORKSPACE = `${path.sep}bots${path.sep}cindy-default${path.sep}workspace`;

async function waitForCompanionGate(gate: string): Promise<void> {
  while (!fs.existsSync(gate)) {
    // real-wait: the parent test opens this gate only after the Host acknowledged its stop request.
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function observeDefaultCompanion(): void {
  const promises = fs.promises as unknown as Record<'access' | 'lstat' | 'rm', (...args: unknown[]) => Promise<unknown>>;
  const access = promises.access;
  const lstat = promises.lstat;
  const gate = process.env.CINDY_HOST_TEST_COMPANION_GATE;
  let gated = false;
  promises.access = function (this: unknown, ...args: unknown[]) {
    if (String(args[0]).endsWith(COMPANION_OFFER)) logHostProcessEvent({ type: 'companion_offer_probe', at: Date.now() });
    return access.apply(this, args);
  };
  const slowRemoval = process.env.CINDY_HOST_TEST_SLOW_REMOVAL;
  if (slowRemoval) {
    const remove = promises.rm;
    promises.rm = async function (this: unknown, ...args: unknown[]) {
      const folders = String(args[0]).split(path.sep);
      if (folders.includes(slowRemoval) && /^[\da-f-]{36}$/.test(folders.at(-1)!)) {
        logHostProcessEvent({ type: 'task_removal_waiting' });
        // real-wait: hold a real task removal open while the parent test stops this Host.
        await new Promise(resolve => setTimeout(resolve, 2_000));
      }
      return remove.apply(this, args);
    };
  }
  promises.lstat = async function (this: unknown, ...args: unknown[]) {
    if (gate && !gated && String(args[0]).endsWith(COMPANION_WORKSPACE)) {
      gated = true;
      logHostProcessEvent({ type: 'companion_gate_waiting', at: Date.now() });
      await waitForCompanionGate(gate);
      logHostProcessEvent({ type: 'companion_gate_released', at: Date.now() });
    }
    return lstat.apply(this, args);
  };
  syncBuiltinESMExports();
}

if (isMainThread && process.execArgv.some(arg => arg.includes('host-cutover-process'))) {
  const slowFs = (globalThis as Record<symbol, unknown>)[Symbol.for('cindy.testSlowFs')] as { seed?: number } | undefined;
  logHostProcessEvent({ type: 'process_boot', slowFsSeed: slowFs?.seed ?? null });
  installLoopbackOnlyNetwork();
  observeDefaultCompanion();
  const registerHooks = (nodeModule as unknown as {
    registerHooks?: (hooks: { resolve: typeof resolve; load: typeof load }) => void;
  }).registerHooks;
  if (useSynchronousHooks && registerHooks) registerHooks({ resolve, load });
  else nodeModule.register(import.meta.url);
}

export function resolve(specifier: string, context: ResolveHookContext, next: NextResolve): ResolveHookResult {
  if (context.parentURL && specifier.startsWith('.')) {
    const requested = new URL(specifier, context.parentURL).href;
    if (requested === credentialsUrl || requested === authFetchUrl || requested === barrierUrl || requested === barrierJsUrl)
      return { url: import.meta.url, shortCircuit: true };
    if ((requested === cutoverUrl || requested === cutoverJsUrl) && context.parentURL !== VIRTUAL_CUTOVER)
      return { url: VIRTUAL_CUTOVER, shortCircuit: true };
    if (LOCAL_AGENT_CLOSE && (requested === localAgentServiceUrl || requested === localAgentServiceJsUrl))
      return { url: VIRTUAL_LOCAL_AGENT_SERVICE, shortCircuit: true };
    if (PI_BACKGROUND_RUN && (requested === agentRuntimeUrl || requested === agentRuntimeJsUrl))
      return { url: VIRTUAL_AGENT_RUNTIME, shortCircuit: true };
    if (PROXY_HELPER && context.parentURL.split('?')[0] === outboundProxyUrl) {
      if (requested === chromiumProxyUrl) return { url: VIRTUAL_CHROMIUM_PROXY, shortCircuit: true };
      if (requested === macSystemProxyUrl) return { url: VIRTUAL_MAC_SYSTEM_PROXY, shortCircuit: true };
    }
  }
  return next(specifier, context);
}

export function load(url: string, context: LoadHookContext, next: NextLoad): LoadHookResult | Promise<LoadHookResult> {
  if (PROXY_HELPER && url.split('?')[0] === cutoverUrl) {
    const withProcessTable = (loaded: LoadHookResult): LoadHookResult => {
      const source = Buffer.from(loaded.source as string | Uint8Array).toString('utf8');
      return /^export (?:async )?function userProcessTable\b/m.test(source) ? { ...loaded, source }
        : { ...loaded, source: source + '\nexport { userProcessTable };\n' };
    };
    const loaded = next(url, context) as LoadHookResult | Promise<LoadHookResult>;
    return loaded instanceof Promise ? loaded.then(withProcessTable) : withProcessTable(loaded);
  }
  if (url === VIRTUAL_CHROMIUM_PROXY) return { format: 'module', shortCircuit: true, source: `
    export * from ${JSON.stringify(chromiumProxyUrl)};
    import { createChromiumProxyHelper as create } from ${JSON.stringify(chromiumProxyUrl)};
    const assets = ${PROXY_HELPER};
    export const createChromiumProxyHelper = options => create({ ...options, assets: () => assets });
  ` };
  if (url === VIRTUAL_MAC_SYSTEM_PROXY) return { format: 'module', shortCircuit: true, source: `
    export * from ${JSON.stringify(macSystemProxyUrl)};
    export const readScutilProxyOutput = async () => '<dictionary> {\\n  ProxyAutoConfigEnable : 1\\n  ProxyAutoConfigURLString : http://127.0.0.1:9/proxy.pac\\n}\\n';
  ` };
  if (url === VIRTUAL_LOCAL_AGENT_SERVICE) return { format: 'module', shortCircuit: true, source: `
    export * from ${JSON.stringify(localAgentServiceUrl)};
    import { startLocalAgentService as start } from ${JSON.stringify(localAgentServiceUrl)};
    import { logHostProcessEvent } from ${JSON.stringify(import.meta.url)};
    const closing = {
      async slow(close) { await new Promise(resolve => setTimeout(resolve, 400)); await close(); },
      async fail() { throw new Error('fixture local agent close failed'); },
      stuck: () => new Promise(() => {}),
    }[${JSON.stringify(LOCAL_AGENT_CLOSE)}];
    export async function startLocalAgentService(...args) {
      const server = await start(...args);
      return { ...server, close() {
        logHostProcessEvent({ type: 'local_agent_closing' });
        return closing(() => server.close());
      } };
    }
  ` };
  if (url === VIRTUAL_AGENT_RUNTIME) return { format: 'module', shortCircuit: true, source: `
    export * from ${JSON.stringify(agentRuntimeUrl)};
    import { createHostAgentGraph as create } from ${JSON.stringify(agentRuntimeUrl)};
    import { homedir } from 'node:os';
    import { join } from 'node:path';
    import { createHarnessWithPlaceholderRipgrep, startPiBackgroundRun } from ${JSON.stringify(new URL('./pi-background-run.ts', import.meta.url).href)};
    import { logHostProcessEvent } from ${JSON.stringify(import.meta.url)};
    export function createHostAgentGraph(options) {
      const harnessRoot = createHarnessWithPlaceholderRipgrep(join(homedir(), 'harnesses'));
      const graph = create({ ...options, harnessRoot, piBinaryPath: process.execPath });
      startPiBackgroundRun(graph.instances.pi, options.userDataDir, ${JSON.stringify(PI_BACKGROUND_RUN)})
        .catch(error => logHostProcessEvent({ type: 'pi_run_failed', error: String(error?.stack ?? error) }));
      return graph;
    }
  ` };
  if (url !== VIRTUAL_CUTOVER) return next(url, context);
  return {
    format: 'module',
    shortCircuit: true,
    source: `
      export * from ${JSON.stringify(cutoverUrl)};
      import { captureCutoverStartup as realCapture, openProductionCutover as realOpen, listenForCutoverClient } from ${JSON.stringify(cutoverUrl)};
      import { admitHostProfile } from ${JSON.stringify(new URL('../agent/handover-admission.ts', import.meta.url).href)};
      import { CLIENT_REGISTRY_DIRECTORY } from ${JSON.stringify(new URL('../../../desktop/src/main/host-cutover-launch.ts', import.meta.url).href)};
      import { bootNamed, windowsPortsNamed } from ${JSON.stringify(new URL('./boot-identity.ts', import.meta.url).href)};
      import { join } from 'node:path';
      ${PROXY_HELPER ? `import { userProcessTable } from ${JSON.stringify(cutoverUrl)};` : ''}
      import { acquireDesktopStartupBarrier, logHostProcessEvent } from ${JSON.stringify(import.meta.url)};
      import { createLogger } from ${JSON.stringify(new URL('../../../desktop/src/main/logger.ts', import.meta.url).href)};
      const taskLog = message => { if (process.env.CINDY_HOST_TEST_TASK_LOG) createLogger('maker/s:' + process.env.CINDY_HOST_TEST_TASK_LOG).info(message); };
      const realProcesses = ${PROXY_HELPER ? 'userProcessTable' : 'null'};
      const above = (rows, pid) => {
        const chain = [];
        for (let at = pid; rows.has(at) && !chain.includes(at); at = rows.get(at).parent) chain.push(at);
        return chain;
      };
      const startedHere = (rows, pid) => pid !== process.pid && above(rows, pid).includes(process.pid);
      const ownProcesses = rows => new Map([...rows].filter(([pid]) => above(rows, process.pid).includes(pid) || startedHere(rows, pid)));
      const inventory = async profile => {
        if (!realProcesses) return new Map();
        const rows = ownProcesses(await realProcesses(profile));
        logHostProcessEvent({ type: 'process_check', desktop: [...rows].filter(([pid, row]) => row.desktop && startedHere(rows, pid)).length });
        return rows;
      };
      export async function captureCutoverStartup(profile, requested, windows) {
        const boot = process.env.CINDY_HOST_TEST_BOOT_ID || 'next-boot-for-test';
        const gate = process.platform === 'win32' ? { enabled: true, ports: windowsPortsNamed(boot, acquireDesktopStartupBarrier) } : windows;
        logHostProcessEvent({ type: 'cutover_starting' });
        const snapshot = await realCapture(profile, requested, gate);
        if (snapshot && !('linux' in snapshot) && !('windows' in snapshot)) {
          const booted = process.env.CINDY_HOST_TEST_BOOTED_AT_NS;
          return { ...snapshot, before: realProcesses ? ownProcesses(snapshot.before) : new Map(),
            boot: { ...snapshot.boot, boot: bootNamed(boot) },
            quietSinceBoot: !booted || BigInt(snapshot.revision) < BigInt(booted) };
        }
        return snapshot;
      }
      export async function startHostProfileCutover(profile, startup, drizzle, held, releaseServiceLease) {
        const cutover = await realOpen(profile, startup, undefined, () => inventory(profile))
          .catch(error => { releaseServiceLease(); throw error; });
        const occupancy = await admitHostProfile(profile, drizzle, cutover?.cutover, held).catch(async error => {
          try { await cutover?.release(); } finally { releaseServiceLease(); }
          throw error;
        });
        const bind = cutover && 'bindSharedTaskRetirement' in cutover && cutover.bindSharedTaskRetirement;
        const lease = occupancy.admission;
        const runtimeAdmission = lease ?? occupancy.attachedAdmission;
        let opening;
        return {
          admission: lease,
          runtimeAdmission,
          bindSharedTaskRetirement: bind && lease ? (current) => bind(lease, current) : undefined,
          signal: cutover?.signal,
          clientRegistry(directory) { return occupancy.admission ? join(directory, CLIENT_REGISTRY_DIRECTORY) : directory; },
          listen(endpoint, token, lost) {
            opening = listenForCutoverClient(occupancy.admission, endpoint, token, async () => cutover.clientBarrier, lost);
            return opening;
          },
          async drainClients(stopProxy) {
            taskLog('running');
            try { await stopProxy(); } finally { if (opening) await (await opening)(); }
          },
          async finishCleanShutdown(removeEndpoint) {
            if (!cutover || !('checkpoint' in cutover) || cutover.signal.aborted) return;
            removeEndpoint?.();
            await cutover.checkpoint();
            taskLog('process exited');
            await cutover.finishClean(() => { try { occupancy.release(); } finally { releaseServiceLease(); } });
          },
          async closeAfterShutdown(release) {
            try { await cutover?.release(); } finally { release(); }
          },
          release() {
            try { void cutover?.release(); } finally { occupancy.release(); }
          },
        };
      }
    `,
  };
}

export async function acquireDesktopStartupBarrier(profile: string) {
  const lifetime = new AbortController();
  const { observeProfileSingleton } = await import('../agent/profile-coexistence.js');
  const holder = spawn(process.execPath, ['--eval', "process.once('disconnect', () => {})"],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: { PATH: process.env.PATH } });
  holder.unref();
  holder.channel!.unref();
  observeProfileSingleton(profile, holder, lifetime.signal, () => true);
  return {
    signal: lifetime.signal,
    assertCurrent() { if (lifetime.signal.aborted) throw new Error('Startup barrier released'); },
    async release() {
      lifetime.abort();
      if (holder.connected) holder.disconnect();
    },
  };
}

export function captureSingletonLock(): () => boolean {
  return () => true;
}

export class SafeStorageUnavailableError extends Error {}

function credentialFile(dir: string): string {
  return path.join(dir, 'fixture-credentials.json');
}

function readCredentials(dir: string): Record<string, string> {
  try {
    const parsed = JSON.parse(fs.readFileSync(credentialFile(dir), 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' ? parsed as Record<string, string> : {};
  } catch {
    return {};
  }
}

function writeCredentials(dir: string, records: Record<string, string>): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(credentialFile(dir), JSON.stringify(records), 'utf8');
}

export async function createCredentialStore(options: { userDataDir?: string } = {}) {
  const dir = options.userDataDir || process.env.CINDY_HOST_DATA_DIR || '';
  const { serializeAuthSessionRecord } = await import('@cindy/auth-client');
  const { AUTH_SESSION_KEY } = await import('../../../desktop/src/main/authCredentialKeys.ts');
  const initial = readCredentials(dir);
  if (!initial[AUTH_SESSION_KEY]) {
    initial[AUTH_SESSION_KEY] = serializeAuthSessionRecord(process.env.CINDY_HOST_REGION === 'global' ? 'global' : 'cn', 'fixture-refresh');
    writeCredentials(dir, initial);
  }
  return {
    read(key: string): string | null {
      const records = readCredentials(dir);
      return Object.prototype.hasOwnProperty.call(records, key) ? records[key] : null;
    },
    write(key: string, value: string): void {
      writeCredentials(dir, { ...readCredentials(dir), [key]: value });
    },
    remove(key: string): void {
      const records = readCredentials(dir);
      delete records[key];
      writeCredentials(dir, records);
    },
    encrypt(value: string): string {
      return `fixture-enc:${Buffer.from(String(value), 'utf8').toString('base64')}`;
    },
    decrypt(token: string): string {
      if (typeof token !== 'string' || !token.startsWith('fixture-enc:')) throw new Error('Invalid fixture encrypted secret');
      return Buffer.from(token.slice('fixture-enc:'.length), 'base64').toString('utf8');
    },
  };
}

export const createPreparedLinuxCredentialStore = (options: { userDataDir?: string } = {}) => createCredentialStore(options);

const firstOwner = process.env.CINDY_HOST_OWNER || 'host-process-owner';

function signedInOwner(credential: unknown): string {
  return /^(?:Bearer )?fixture-(?:access-token|refresh)-of-(.+)$/.exec(String(credential))?.[1] ?? firstOwner;
}

function credentialsOf(ownerId: string) {
  const suffix = ownerId === firstOwner ? '' : `-of-${ownerId}`;
  return { accessToken: `fixture-access-token${suffix}`, refreshToken: `fixture-refresh${suffix}` };
}

export async function hostAuthFetch(input: string | URL | Request, init?: RequestInit, beforeDispatch?: () => void): Promise<Response> {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  const sent = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
  const signingIn = url.pathname === '/api/auth/email/verify-code';
  const ownerId = signingIn ? String(sent.email ?? sent.identifier).split('@')[0]
    : signedInOwner(url.pathname === '/api/me' ? new Headers(init?.headers).get('authorization') : sent.refreshToken);
  const membership = { id: ownerId, kind: 'personal', role: 'owner', displayName: 'Host Fixture', email: null, orgId: null, orgName: null };
  if (url.origin === 'https://fixture.invalid' && url.pathname === '/api/auth/refresh') {
    beforeDispatch?.();
    return Response.json({ ...credentialsOf(ownerId), membership });
  }
  if (url.origin === 'https://fixture.invalid' && url.pathname === '/api/me') {
    beforeDispatch?.();
    return Response.json({ membership, passportId: 'fixture-passport', identities: [membership] });
  }
  if (url.origin === 'https://fixture.invalid' && url.pathname === '/api/auth/providers') {
    return Response.json({ region: process.env.CINDY_HOST_REGION === 'global' ? 'global' : 'cn', attribution: 'email', email: true, phone: false, social: [] });
  }
  if (url.origin === 'https://fixture.invalid' && url.pathname === '/api/auth/email/request-code') return Response.json({ status: 'sent' });
  if (url.origin === 'https://fixture.invalid' && signingIn) {
    beforeDispatch?.();
    return Response.json({ status: 'ok', ...credentialsOf(ownerId), membership: { ...membership, passportId: `fixture-passport-of-${ownerId}` } });
  }
  logHostProcessEvent({ type: 'blocked_auth_request', origin: url.origin });
  throw new Error(`Unexpected authentication request in Host process fixture: ${url.origin}`);
}
