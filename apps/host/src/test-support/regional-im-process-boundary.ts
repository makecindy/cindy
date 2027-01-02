import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import * as nodeModule from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { isMainThread } from 'node:worker_threads';
import { useSynchronousHooks } from '../loaders/hook-mode.mjs';

type ResolveHookContext = {
  conditions?: string[];
  importAttributes?: Record<string, string>;
  parentURL?: string;
};
type ResolveHookResult = {
  url: string;
  shortCircuit?: boolean;
  format?: string;
};
type NextResolve = (specifier: string, context?: ResolveHookContext) => ResolveHookResult;
type LoadHookContext = {
  conditions?: string[];
  format?: string | null;
  importAttributes?: Record<string, string>;
};
type LoadHookResult = {
  format: string;
  shortCircuit?: boolean;
  source?: string | ArrayBufferView;
};
type NextLoad = (url: string, context?: LoadHookContext) => LoadHookResult;

interface BoundaryControl {
  wecomQueryMode?: 'pending' | 'scanned' | 'success';
  wecomBotId?: string;
  wechatConfirm?: boolean;
  failWecomClose?: boolean;
}

interface SlowFsHookState {
  seed?: number;
  min?: number;
  max?: number;
  first?: number[];
}

export interface BusinessFsWriteSample {
  readonly side: 'host' | 'desktop';
  readonly pid: number;
  readonly kind: 'receipt' | 'secret';
  readonly op: 'writeSync' | 'fsyncSync' | 'writeFileSync' | 'renameSync';
  readonly file: string;
  readonly durationMs: number;
}

const SLOW_FS_MARK = Symbol.for('cindy.testSlowFs');
const rawAppendFileSync = (
  (Reflect.get(fs.appendFileSync, SLOW_FS_MARK) as typeof fs.appendFileSync | undefined)
  ?? fs.appendFileSync
).bind(fs);

function classifyBusinessWritePath(target: unknown): { kind: 'receipt' | 'secret'; file: string } | null {
  if (typeof target !== 'string') return null;
  const base = path.basename(target);
  if (/^regional-im-[a-f0-9]+\.receipts$/.test(base)) {
    return { kind: 'receipt', file: base };
  }
  const normalized = target.replace(/\\/g, '/');
  if (normalized.includes('/safe-storage/') && !base.endsWith('.tmp')) {
    return { kind: 'secret', file: base };
  }
  return null;
}

function preserveSlowFsMark<T extends Function>(wrapped: T, original: T): T {
  if (SLOW_FS_MARK in original) {
    Object.defineProperty(wrapped, SLOW_FS_MARK, { value: Reflect.get(original, SLOW_FS_MARK) });
  }
  return wrapped;
}

export function installBusinessFsWriteObserver(
  side: 'host' | 'desktop',
  onSample: (sample: BusinessFsWriteSample) => void,
): () => void {
  const fsRec = fs as unknown as Record<string, (...args: unknown[]) => unknown>;
  const origOpenSync = fsRec.openSync;
  const origCloseSync = fsRec.closeSync;
  const origWriteSync = fsRec.writeSync;
  const origFsyncSync = fsRec.fsyncSync;
  const origWriteFileSync = fsRec.writeFileSync;
  const origRenameSync = fsRec.renameSync;
  const trackedFds = new Map<number, { kind: 'receipt' | 'secret'; file: string }>();

  fsRec.openSync = preserveSlowFsMark(function openSyncObserver(this: unknown, ...args: unknown[]) {
    const fd = origOpenSync.apply(this, args);
    if (typeof fd === 'number') {
      const classified = classifyBusinessWritePath(args[0]);
      if (classified) trackedFds.set(fd, classified);
    }
    return fd;
  }, origOpenSync);

  fsRec.closeSync = preserveSlowFsMark(function closeSyncObserver(this: unknown, ...args: unknown[]) {
    if (typeof args[0] === 'number') trackedFds.delete(args[0]);
    return origCloseSync.apply(this, args);
  }, origCloseSync);

  fsRec.writeSync = preserveSlowFsMark(function writeSyncObserver(this: unknown, ...args: unknown[]) {
    const fd = typeof args[0] === 'number' ? args[0] : -1;
    const tracked = trackedFds.get(fd);
    if (!tracked) return origWriteSync.apply(this, args);
    const startedAt = performance.now();
    try {
      return origWriteSync.apply(this, args);
    } finally {
      onSample({
        side,
        pid: process.pid,
        kind: tracked.kind,
        op: 'writeSync',
        file: tracked.file,
        durationMs: Number((performance.now() - startedAt).toFixed(3)),
      });
    }
  }, origWriteSync);

  fsRec.fsyncSync = preserveSlowFsMark(function fsyncSyncObserver(this: unknown, ...args: unknown[]) {
    const fd = typeof args[0] === 'number' ? args[0] : -1;
    const tracked = trackedFds.get(fd);
    if (!tracked) return origFsyncSync.apply(this, args);
    const startedAt = performance.now();
    try {
      return origFsyncSync.apply(this, args);
    } finally {
      onSample({
        side,
        pid: process.pid,
        kind: tracked.kind,
        op: 'fsyncSync',
        file: tracked.file,
        durationMs: Number((performance.now() - startedAt).toFixed(3)),
      });
    }
  }, origFsyncSync);

  fsRec.writeFileSync = preserveSlowFsMark(function writeFileSyncObserver(this: unknown, ...args: unknown[]) {
    const tracked = classifyBusinessWritePath(args[0]);
    if (!tracked) return origWriteFileSync.apply(this, args);
    const startedAt = performance.now();
    try {
      return origWriteFileSync.apply(this, args);
    } finally {
      onSample({
        side,
        pid: process.pid,
        kind: tracked.kind,
        op: 'writeFileSync',
        file: tracked.file,
        durationMs: Number((performance.now() - startedAt).toFixed(3)),
      });
    }
  }, origWriteFileSync);

  fsRec.renameSync = preserveSlowFsMark(function renameSyncObserver(this: unknown, ...args: unknown[]) {
    const tracked = classifyBusinessWritePath(args[1]);
    if (!tracked) return origRenameSync.apply(this, args);
    const startedAt = performance.now();
    try {
      return origRenameSync.apply(this, args);
    } finally {
      onSample({
        side,
        pid: process.pid,
        kind: tracked.kind,
        op: 'renameSync',
        file: tracked.file,
        durationMs: Number((performance.now() - startedAt).toFixed(3)),
      });
    }
  }, origRenameSync);

  nodeModule.syncBuiltinESMExports();

  return () => {
    trackedFds.clear();
    fsRec.openSync = origOpenSync;
    fsRec.closeSync = origCloseSync;
    fsRec.writeSync = origWriteSync;
    fsRec.fsyncSync = origFsyncSync;
    fsRec.writeFileSync = origWriteFileSync;
    fsRec.renameSync = origRenameSync;
    nodeModule.syncBuiltinESMExports();
  };
}

function dataDir(): string {
  return process.env.CINDY_HOST_DATA_DIR || process.cwd();
}

function boundaryDir(): string {
  return process.env.CINDY_REGIONAL_BOUNDARY_DIR || dataDir();
}

function logBoundaryEvent(event: Record<string, unknown>): void {
  try {
    const file = path.join(boundaryDir(), 'boundary-events.jsonl');
    rawAppendFileSync(file, `${JSON.stringify({ ts: Date.now(), pid: process.pid, ...event })}\n`, 'utf8');
  } catch {
  }
}

const isBoundaryPreload = process.execArgv.some(arg => arg.includes('regional-im-process-boundary'));

if (isMainThread && isBoundaryPreload) {
  installBusinessFsWriteObserver('host', sample => {
    logBoundaryEvent({ type: 'business_fs_write', ...sample });
  });
  const registerHooks = (nodeModule as unknown as {
    registerHooks?: (hooks: { resolve: typeof resolve; load: typeof load }) => void;
  }).registerHooks;
  if (useSynchronousHooks && registerHooks) {
    registerHooks({ resolve, load });
  } else {
    nodeModule.register(import.meta.url);
  }
}

const queueUrl = new URL('../agent/input-queue.mjs', import.meta.url).href;
const outboundUrl = new URL('../outbound.mjs', import.meta.url).href;
const credentialsUrl = new URL('../credentials/store.mjs', import.meta.url).href;
const authFetchUrl = new URL('../auth-fetch.mjs', import.meta.url).href;
const barrierUrl = new URL('../agent/platform-startup-barrier.ts', import.meta.url).href;
const barrierJsUrl = new URL('../agent/platform-startup-barrier.js', import.meta.url).href;
const cutoverUrl = new URL('../agent/production-cutover.ts', import.meta.url).href;
const cutoverJsUrl = new URL('../agent/production-cutover.js', import.meta.url).href;

const VIRTUAL_QUEUE = 'cindy:regional-im-fixture-queue';
const VIRTUAL_OUTBOUND = 'cindy:regional-im-fixture-outbound';
const VIRTUAL_BARRIER = 'cindy:regional-im-fixture-barrier';
const VIRTUAL_CUTOVER = 'cindy:regional-im-fixture-cutover';
const VIRTUAL_WECOM_SDK = 'cindy:regional-im-fixture-wecom-sdk';
const VIRTUAL_DINGTALK_SDK = 'cindy:regional-im-fixture-dingtalk-sdk';

export function resolve(specifier: string, context: ResolveHookContext, next: NextResolve): ResolveHookResult {
  if (specifier === '@wecom/aibot-node-sdk') {
    return { url: VIRTUAL_WECOM_SDK, shortCircuit: true };
  }
  if (specifier === 'dingtalk-stream') {
    return { url: VIRTUAL_DINGTALK_SDK, shortCircuit: true };
  }
  if (context.parentURL && specifier.startsWith('.')) {
    const requested = new URL(specifier, context.parentURL).href;
    if (requested === credentialsUrl || requested === authFetchUrl) {
      return { url: import.meta.url, shortCircuit: true };
    }
    if (requested === queueUrl) {
      return { url: VIRTUAL_QUEUE, shortCircuit: true };
    }
    if (requested === outboundUrl && context.parentURL !== VIRTUAL_OUTBOUND) {
      return { url: VIRTUAL_OUTBOUND, shortCircuit: true };
    }
    if (requested === barrierUrl || requested === barrierJsUrl) {
      return { url: VIRTUAL_BARRIER, shortCircuit: true };
    }
    if ((requested === cutoverUrl || requested === cutoverJsUrl) && context.parentURL !== VIRTUAL_CUTOVER) {
      return { url: VIRTUAL_CUTOVER, shortCircuit: true };
    }
  }
  return next(specifier, context);
}

export function load(url: string, context: LoadHookContext, next: NextLoad): LoadHookResult {
  if (url === VIRTUAL_QUEUE) {
    return {
      format: 'module',
      shortCircuit: true,
      source: `
        import { createInputQueue as production } from ${JSON.stringify(queueUrl)};
        import { createFakeMaker } from ${JSON.stringify(new URL('./input-queue-maker.mjs', import.meta.url).href)};
        export * from ${JSON.stringify(queueUrl)};
        export function createInputQueue(deps) {
          const maker = createFakeMaker();
          return production({ ...deps, getMaker: () => maker,
            getTaskRuntimePlugins: () => undefined, admitLocalRoute: async () => undefined });
        }
      `,
    };
  }
  if (url === VIRTUAL_OUTBOUND) {
    return {
      format: 'module',
      shortCircuit: true,
      source: `
        import {
          resolveHostOutboundProxy as realResolve,
          createHostWebSocketAgent as realWsAgent,
          hostOutbound as realHostOutbound,
        } from ${JSON.stringify(outboundUrl)};
        import { syntheticOutboundFetch } from ${JSON.stringify(import.meta.url)};
        export const resolveHostOutboundProxy = realResolve;
        export const createHostWebSocketAgent = realWsAgent;
        export const hostOutbound = {
          ...realHostOutbound,
          outboundFetch: syntheticOutboundFetch,
          guardedOutboundFetch: syntheticOutboundFetch,
          admittedOutboundFetch: syntheticOutboundFetch,
          admittedOutboundUndiciFetch: admit => (input, init) => syntheticOutboundFetch(input, init, admit),
          outboundUndiciFetch: syntheticOutboundFetch,
        };
      `,
    };
  }
  if (url === VIRTUAL_BARRIER) {
    return {
      format: 'module',
      shortCircuit: true,
      source: `
        export { acquireDesktopStartupBarrier, captureSingletonLock } from ${JSON.stringify(import.meta.url)};
      `,
    };
  }
  if (url === VIRTUAL_CUTOVER) {
    return {
      format: 'module',
      shortCircuit: true,
      source: `
        export * from ${JSON.stringify(cutoverUrl)};
        import {
          captureCutoverStartup as realCapture,
          openProductionCutover as realOpen,
          listenForCutoverClient,
        } from ${JSON.stringify(cutoverUrl)};
        import { admitHostProfile } from ${JSON.stringify(new URL('../agent/handover-admission.ts', import.meta.url).href)};
        import { CLIENT_REGISTRY_DIRECTORY } from ${JSON.stringify(new URL('../../../desktop/src/main/host-cutover-launch.ts', import.meta.url).href)};
        import { bootNamed } from ${JSON.stringify(new URL('./boot-identity.ts', import.meta.url).href)};
        import { join } from 'node:path';
        export async function captureCutoverStartup(profile, requested, windows) {
          const snapshot = await realCapture(profile, requested, windows);
          if (snapshot && !('linux' in snapshot) && !('windows' in snapshot)) {
            const testBoot = bootNamed(process.env.CINDY_HOST_TEST_BOOT_ID || 'next-boot-for-test');
            return { ...snapshot, before: new Map(), boot: { ...snapshot.boot, boot: testBoot }, quietSinceBoot: true };
          }
          return snapshot;
        }
        export async function startHostProfileCutover(profile, startup, drizzle, held, releaseServiceLease) {
          const cutover = await realOpen(profile, startup, undefined, async () => new Map())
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
              try { await stopProxy(); } finally { if (opening) await (await opening)(); }
            },
            async finishCleanShutdown(removeEndpoint) {
              if (!cutover || !('checkpoint' in cutover) || cutover.signal.aborted) return;
              removeEndpoint?.();
              await cutover.checkpoint();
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
  if (url === VIRTUAL_WECOM_SDK) {
    return {
      format: 'module',
      shortCircuit: true,
      source: `
        export { FixtureWecomWSClient as WSClient } from ${JSON.stringify(import.meta.url)};
      `,
    };
  }
  if (url === VIRTUAL_DINGTALK_SDK) {
    return {
      format: 'module',
      shortCircuit: true,
      source: `
        export { FixtureDingTalkClient as DWClient, FIXTURE_TOPIC_ROBOT as TOPIC_ROBOT, FIXTURE_TOPIC_CARD as TOPIC_CARD } from ${JSON.stringify(import.meta.url)};
      `,
    };
  }
  return next(url, context);
}

function readControl(): BoundaryControl {
  try {
    const raw = fs.readFileSync(path.join(boundaryDir(), 'boundary-control.json'), 'utf8');
    return JSON.parse(raw) as BoundaryControl;
  } catch {
    return {};
  }
}

export async function acquireDesktopStartupBarrier(): Promise<{
  readonly signal: AbortSignal;
  assertCurrent(): void;
  release(): Promise<void>;
}> {
  const lifetime = new AbortController();
  return {
    signal: lifetime.signal,
    assertCurrent() {
      if (lifetime.signal.aborted) throw new Error('Startup barrier released');
    },
    async release() {
      lifetime.abort();
    },
  };
}

export function captureSingletonLock(): () => boolean {
  return () => true;
}

export class SafeStorageUnavailableError extends Error {}

function credFilePath(dir?: string): string {
  return path.join(dir || dataDir(), 'fixture-credentials.json');
}

function loadCredRecords(dir?: string): Record<string, string> {
  try {
    const raw = fs.readFileSync(credFilePath(dir), 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? parsed as Record<string, string> : {};
  } catch {
    return {};
  }
}

function saveCredRecords(dir: string | undefined, records: Record<string, string>): void {
  const file = credFilePath(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(records, null, 2), 'utf8');
}

export async function createCredentialStore(options: { userDataDir?: string } = {}) {
  const dir = options.userDataDir || dataDir();
  const { serializeAuthSessionRecord } = await import('@cindy/auth-client');
  const { AUTH_SESSION_KEY } = await import('../../../desktop/src/main/authCredentialKeys.ts');
  const initial = loadCredRecords(dir);
  if (!initial[AUTH_SESSION_KEY]) {
    const realm = process.env.CINDY_HOST_REGION === 'global' ? 'global' : 'cn';
    initial[AUTH_SESSION_KEY] = serializeAuthSessionRecord(realm, 'fixture-refresh-regional');
    saveCredRecords(dir, initial);
  }
  return {
    read(key: string): string | null {
      const records = loadCredRecords(dir);
      return Object.prototype.hasOwnProperty.call(records, key) ? records[key] : null;
    },
    write(key: string, value: string): void {
      const records = loadCredRecords(dir);
      records[key] = value;
      saveCredRecords(dir, records);
      logBoundaryEvent({ type: 'cred_write', key });
    },
    remove(key: string): void {
      const records = loadCredRecords(dir);
      delete records[key];
      saveCredRecords(dir, records);
      logBoundaryEvent({ type: 'cred_remove', key });
    },
    encrypt(value: string): string {
      return `fixture-enc:${Buffer.from(String(value), 'utf8').toString('base64')}`;
    },
    decrypt(token: string): string {
      if (typeof token !== 'string' || !token.startsWith('fixture-enc:')) {
        throw new Error('Invalid fixture encrypted secret');
      }
      return Buffer.from(token.slice('fixture-enc:'.length), 'base64').toString('utf8');
    },
  };
}

export const createPreparedLinuxCredentialStore = (options: { userDataDir?: string } = {}) =>
  createCredentialStore(options);

export async function hostAuthFetch(
  input: string | URL | Request,
  _init?: RequestInit,
  beforeDispatch?: () => void,
): Promise<Response> {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  const ownerId = process.env.CINDY_HOST_OWNER || 'regional-proc-owner';
  const membership = {
    id: ownerId,
    kind: 'personal',
    role: 'owner',
    displayName: 'Regional Fixture',
    email: null,
    orgId: null,
    orgName: null,
  };
  if (url.origin === 'https://fixture.invalid') {
    if (url.pathname === '/api/auth/refresh') {
      beforeDispatch?.();
      return Response.json({ accessToken: 'fixture-access-token', refreshToken: 'fixture-refresh-regional', membership });
    }
    if (url.pathname === '/api/me') {
      beforeDispatch?.();
      return Response.json({ membership, passportId: 'fixture-passport-regional', identities: [membership] });
    }
  }
  throw new Error(`Unexpected authentication request in regional fixture: ${url.href}`);
}

let wecomQrSeq = 0;
let wechatQrSeq = 0;

function abortError(): Error {
  return Object.assign(new Error('aborted'), { name: 'AbortError' });
}

function waitOrAbort(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function syntheticOutboundFetch(
  input: string | URL | Request,
  init: RequestInit = {},
  beforeDispatch?: () => void,
): Promise<Response> {
  beforeDispatch?.();
  init?.signal?.throwIfAborted?.();
  const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const parsed = new URL(href);
  logBoundaryEvent({ type: 'outbound_fetch', origin: parsed.origin, pathname: parsed.pathname });

  if (parsed.origin === 'https://work.weixin.qq.com' && parsed.pathname === '/ai/qc/generate') {
    wecomQrSeq += 1;
    const scode = `proc-sc-${wecomQrSeq}`;
    return Response.json({
      errcode: 0,
      data: { scode, auth_url: `https://work.weixin.qq.com/qr/${scode}` },
    });
  }

  if (parsed.origin === 'https://work.weixin.qq.com' && parsed.pathname === '/ai/qc/query_result') {
    const control = readControl();
    const mode = control.wecomQueryMode || 'pending';
    if (mode === 'scanned') {
      return Response.json({ errcode: 0, data: { status: 'scanned' } });
    }
    if (mode === 'success') {
      const botId = control.wecomBotId || 'proc-qr-bot';
      return Response.json({
        errcode: 0,
        data: { status: 'success', bot_info: { botid: botId, secret: 'proc-qr-secret' } },
      });
    }
    return Response.json({ errcode: 0, data: { status: 'waiting' } });
  }

  if (parsed.origin === 'https://ilinkai.weixin.qq.com' && parsed.pathname === '/ilink/bot/get_bot_qrcode') {
    wechatQrSeq += 1;
    return Response.json({
      qrcode: `proc-wx-${wechatQrSeq}`,
      qrcode_img_content: `https://ilinkai.weixin.qq.com/qr/proc-${wechatQrSeq}`,
    });
  }

  if (parsed.origin === 'https://ilinkai.weixin.qq.com' && parsed.pathname === '/ilink/bot/get_qrcode_status') {
    const control = readControl();
    if (control.wechatConfirm) {
      return Response.json({
        status: 'confirmed',
        bot_token: 'proc-wx-token',
        ilink_bot_id: 'proc-wx-bot',
        ilink_user_id: 'proc-wx-user',
        baseurl: 'https://ilinkai.weixin.qq.com',
      });
    }
    await waitOrAbort(80, init?.signal);
    return Response.json({ status: 'wait' });
  }

  if (parsed.origin === 'https://ilinkai.weixin.qq.com' && parsed.pathname === '/ilink/bot/getupdates') {
    await waitOrAbort(30_000, init?.signal);
    return Response.json({ ret: 0, msgs: [], get_updates_buf: '' });
  }

  if (parsed.origin === 'https://ilinkai.weixin.qq.com' && parsed.pathname === '/ilink/bot/getconfig') {
    return Response.json({ ret: 0, typing_ticket: '' });
  }

  throw new Error(`Unexpected external outbound fetch in regional fixture: ${href}`);
}

export async function resolveHostOutboundProxy(): Promise<null> {
  return null;
}

export async function createHostWebSocketAgent(): Promise<undefined> {
  return undefined;
}

export const hostOutbound = {
  outboundFetch: syntheticOutboundFetch,
  guardedOutboundFetch: syntheticOutboundFetch,
};

let liveWecomSockets = 0;

export class FixtureWecomWSClient extends EventEmitter {
  readonly options: { botId?: string; secret?: string };
  isConnected = false;

  constructor(options: { botId?: string; secret?: string } = {}) {
    super();
    this.options = options;
  }

  connect(): void {
    if (this.isConnected) return;
    this.isConnected = true;
    liveWecomSockets += 1;
    logBoundaryEvent({ type: 'wecom_socket_connect', botId: this.options.botId ?? null, live: liveWecomSockets });
    queueMicrotask(() => {
      if (!this.isConnected) return;
      this.emit('connected');
      this.emit('authenticated');
    });
  }

  disconnect(): void {
    if (!this.isConnected) return;
    this.isConnected = false;
    liveWecomSockets = Math.max(0, liveWecomSockets - 1);
    const slowFs = Reflect.get(globalThis, SLOW_FS_MARK) as SlowFsHookState | undefined;
    logBoundaryEvent({
      type: 'wecom_socket_disconnect',
      botId: this.options.botId ?? null,
      live: liveWecomSockets,
      ...(slowFs ? { slowFsSeed: slowFs.seed, slowFsSamples: slowFs.first?.length ?? 0 } : {}),
    });
    this.emit('disconnected', 'client_disconnect');
  }

  async disconnectAndWait(): Promise<void> {
    const control = readControl();
    if (control.failWecomClose) {
      throw new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED');
    }
    this.disconnect();
  }

  async sendMessage(): Promise<{ errcode: number }> { return { errcode: 0 }; }
  async replyStream(): Promise<{ errcode: number }> { return { errcode: 0 }; }
  async replyStreamNonBlocking(): Promise<{ errcode: number }> { return { errcode: 0 }; }
  async replyMedia(): Promise<{ errcode: number }> { return { errcode: 0 }; }
  async sendMediaMessage(): Promise<{ errcode: number }> { return { errcode: 0 }; }
  async updateTemplateCard(): Promise<{ errcode: number }> { return { errcode: 0 }; }
  async replyWelcome(): Promise<{ errcode: number }> { return { errcode: 0 }; }
  async uploadMedia(): Promise<{ media_id: string }> { return { media_id: 'fixture-media' }; }
}

export const FIXTURE_TOPIC_ROBOT = '/v1.0/im/bot/messages/get';
export const FIXTURE_TOPIC_CARD = '/v1.0/card/instances/callback';

export class FixtureDingTalkClient {
  readonly config: Record<string, unknown>;
  connected = false;
  registered = false;

  constructor(config: Record<string, unknown> = {}) {
    this.config = { autoReconnect: false, ...config };
  }

  registerCallbackListener(): void {}

  async connect(): Promise<void> {
    this.connected = true;
    this.registered = true;
    logBoundaryEvent({ type: 'dingtalk_connect' });
  }

  async waitForRegistration(): Promise<void> {
    this.registered = true;
  }

  disconnect(): void {
    this.connected = false;
    this.registered = false;
    logBoundaryEvent({ type: 'dingtalk_disconnect' });
  }

  socketCallBackResponse(): void {}
}
