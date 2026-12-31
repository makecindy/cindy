import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID, sign, type KeyObject } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { WebSocket } from 'ws';
import {
  HOST_IPC_CALLER_DOCUMENT_HEADER,
  HOST_IPC_CONTRACT_HEADER,
  HOST_IPC_ENTRIES,
  hostIpcFingerprint,
  hostIpcPath,
  type HostIpcEntry,
} from '@cindy/maker-shared/host-ipc-registry';
import { createHostPlatformRpc } from '@cindy/maker-shared/host-platform-rpc';
import { treeObserverTargetSupported } from '../agent/wave4/maintenanceTreeObserverExecutableCore.js';
import { esmImportSpecifier } from './esm-import-specifier.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import {
  createMaintenanceWindowPickerBridge,
  isMaintenanceDirectoryPickerChannel,
  type MaintenancePickerFrameLike,
  type MaintenancePickerSenderLike,
  type MaintenancePickerWindowLike,
} from '../../../desktop/src/main/localDb/maintenanceWindowPickerAdapterCore.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { LOCAL_PROFILE_DATA_OWNER_ID } from '../../../desktop/src/main/profile/profileRegistryModel.js';
import { MODEL_CONNECTION_HEADER } from '../../../desktop/src/shared/officialModelPaging.js';
import type { SupervisedWindowKeyRelay } from '../agent/wave4/maintenanceSupervisorProcessCore.js';
import { readHostEndpoint, readHostProcessStatus, requestHostStop } from '../control.mjs';
import { ownerDatabasePath } from '../profile-path.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';

const layout = hostRuntimeLayout();
export const LOCAL_OWNER = LOCAL_PROFILE_DATA_OWNER_ID;

export const needsObserver = !treeObserverTargetSupported({ platform: process.platform, arch: process.arch }) && 'requires native process-tree observation';
export const hostDir = fileURLToPath(new URL('../../', import.meta.url));
export const slowFsLoader = fileURLToPath(new URL('../loaders/test-slow-fs.ts', import.meta.url));
export const maintenanceLoader = fileURLToPath(
  new URL('./real-host-maintenance-loader.ts', import.meta.url),
);
export const controlledDrainChild = fileURLToPath(
  new URL('./real-host-controlled-drain-child.ts', import.meta.url),
);

const ENTRY_BY_CHANNEL = new Map<string, HostIpcEntry>(
  HOST_IPC_ENTRIES.map((entry) => [entry.channel, entry]),
);

export const CH_WS_CHOOSE = 'local-db:bots:workspace-migration:choose-target';
export const CH_WS_SCHEDULE = 'local-db:bots:workspace-migration:schedule';
export const CH_WS_RESTART = 'local-db:bots:workspace-migration:restart';
export const CH_WS_STATUS = 'local-db:bots:workspace-migration:status';
export const CH_WS_CANCEL = 'local-db:bots:workspace-migration:cancel';

type HostOwner = { dataOwnerId: string; ownerGeneration: number };

export function assertSlowFsPositiveDelay(t: TestContext, label: string): void {
  if (process.env.CINDY_TEST_SLOW_FS !== '1') return;
  const sample = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as
    | { seed: number; first: number[] }
    | undefined;
  assert.ok(sample, `${label}: missing slow-fs trace`);
  if (process.env.CINDY_TEST_SLOW_FS_SEED) {
    assert.equal(sample.seed, Number(process.env.CINDY_TEST_SLOW_FS_SEED));
  }
  assert.ok(sample.first.some((ms) => ms > 0), `${label}: expected positive slow-fs delay`);
  t.diagnostic(`slow-fs ${label} seed=${sample.seed} samples=${sample.first.length}`);
}

export function realMainArgs(preload: readonly string[] = []): string[] {
  return [
    '--import',
    'tsx',
    '--import',
    './src/loaders/register-raw.mjs',
    '--import',
    esmImportSpecifier(maintenanceLoader),
    ...preload.flatMap(file => ['--import', esmImportSpecifier(file)]),
    ...(process.env.CINDY_TEST_SLOW_FS === '1' ? ['--import', esmImportSpecifier(slowFsLoader)] : []),
    'src/main.ts',
    'serve',
  ];
}

export function controlledChildArgs(): string[] {
  return [
    '--import',
    'tsx',
    '--import',
    './src/loaders/register-raw.mjs',
    ...(process.env.CINDY_TEST_SLOW_FS === '1' ? ['--import', esmImportSpecifier(slowFsLoader)] : []),
    controlledDrainChild,
  ];
}

export function dedicatedHostProfile(root: string, name: string): string {
  return path.join(root, name, 'CindyHost', 'global');
}

export function buildIsolatedHostEnv(profileDir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const homeDir = path.join(profileDir, 'home');
  const appDataDir = path.dirname(path.dirname(profileDir));
  assert.equal(dedicatedHostProfile(path.dirname(appDataDir), path.basename(appDataDir)), profileDir);
  const importSource = path.join(appDataDir, 'legacy-import');
  fs.mkdirSync(importSource, { recursive: true, mode: 0o700 });
  const endpointsDir = path.join(profileDir, 'endpoints');
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(appDataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(endpointsDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(endpointsDir, 'endpoint.global.json'),
    JSON.stringify({
      authApiBaseUrl: 'https://fixture.invalid',
      modelAccessApiBaseUrl: 'https://fixture.invalid',
      deviceLinkApiBaseUrl: 'https://fixture.invalid',
    }),
    { mode: 0o600 },
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
    APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: path.join(homeDir, 'config'),
    XDG_CACHE_HOME: path.join(homeDir, 'cache'),
    XDG_DATA_HOME: path.join(homeDir, 'data'),
    CINDY_HOST_DATA_DIR: profileDir,
    CINDY_HOST_APP_DATA_DIR: appDataDir,
    CINDY_TEST_MAINT_IMPORT_SOURCE: importSource,
    CINDY_HOST_ENDPOINT_DIR: endpointsDir,
    CINDY_HOST_KEYRING_APPLICATION: `cindy-maint-real-${randomUUID()}`,
    CINDY_HOST_PORT: '0',
    XDT_DEVICE_ID_OVERRIDE: `cindy-maint-real-${randomUUID()}`,
    XDT_DISABLE_MODELS_FETCH: '1',
    CINDY_HOST_REGION: 'global',
    GIT_NO_LAZY_FETCH: '1',
    ...extra,
  };
  for (const key of ['CINDY_HOST_OWNER', 'CINDY_HOST_OWNER_KEY', 'NODE_OPTIONS', 'NODE_PATH']) {
    delete env[key];
  }
  return env;
}

export async function prepareLocalProfileSession(profileDir: string): Promise<void> {
  fs.mkdirSync(ownerScopedPath(profileDir, LOCAL_OWNER), { recursive: true, mode: 0o700 });
  const opened = await openOwnerDatabase({
    userDataDir: profileDir,
    ownerId: LOCAL_OWNER,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  opened.db.close();
  fs.writeFileSync(
    path.join(profileDir, 'app-session.json'),
    JSON.stringify({ activeMode: 'local' }),
    { mode: 0o600 },
  );
}

export const REAL_HOST_STEP_TIMEOUT_MS = 180_000;
export const REAL_HOST_TEST_TIMEOUT_MS = 360_000;
const HOST_LOG_TAIL_BYTES = 4_000;

function readHostLogTail(profileDir: string): string {
  try {
    const file = path.join(profileDir, 'host-background.log');
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, 'r');
    try {
      const length = Math.min(size, HOST_LOG_TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, size - length);
      return buffer.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '(no host-background.log)';
  }
}

function listSpawnedHosts(): Map<number, string> | null {
  const hosts = new Map<number, string>();
  let output = '';
  try {
    output = execFileSync('ps', ['-axo', 'pid=,ppid=,stat=,command='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  } catch {
    return null;
  }
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!match || Number(match[2]) !== process.pid || match[3]!.startsWith('Z') || !(match[4]!.includes('src/main.ts') || match[4]!.includes(controlledDrainChild))) continue;
    hosts.set(Number(match[1]), match[3]!);
  }
  return hosts;
}

export function watchRealHost(t: TestContext, profileDir: string, label: string) {
  const timings: string[] = [];
  return async function step<T>(
    name: string,
    work: (signal: AbortSignal) => Promise<T>,
    { pollMs = 500, watchRunning = false }: { pollMs?: number; watchRunning?: boolean } = {},
  ): Promise<T> {
    const before = new Set(listSpawnedHosts()?.keys());
    const started = new Set<number>(watchRunning ? before : []);
    const began = Date.now();
    let timer: NodeJS.Timeout | undefined;
    const exited = new Promise<never>((_, reject) => {
      timer = setInterval(() => {
        const now = listSpawnedHosts();
        if (!now) return;
        for (const pid of now.keys()) if (!before.has(pid)) started.add(pid);
        for (const pid of started) {
          if (!now.has(pid)) reject(new Error(`Host process ${pid} exited while "${name}" was still waiting`));
        }
      }, pollMs);
    });
    exited.catch(() => undefined);
    const abort = new AbortController();
    const pending = work(abort.signal);
    pending.catch(() => undefined);
    try {
      const result = await Promise.race([pending, exited]);
      const ms = Date.now() - began;
      timings.push(`${name} ${ms}ms`);
      t.diagnostic(`${label}: ${name} took ${ms}ms`);
      return result;
    } catch (error) {
      const ms = Date.now() - began;
      timings.push(`${name} ${ms}ms (failed)`);
      throw new Error(
        `${label}: "${name}" failed after ${ms}ms: ${error instanceof Error ? error.message : String(error)}\n`
          + `steps so far: ${timings.join('; ')}\n`
          + `host processes still running: ${[...(listSpawnedHosts()?.keys() ?? [])].join(', ') || 'none'}\n`
          + `--- host-background.log (last ${HOST_LOG_TAIL_BYTES} bytes) ---\n${readHostLogTail(profileDir)}`,
        { cause: error },
      );
    } finally {
      if (timer) clearInterval(timer);
      abort.abort();
    }
  };
}

export async function waitForRuntimeState(
  profileDir: string,
  instanceId: string,
  wanted: readonly string[],
  timeoutMs = REAL_HOST_STEP_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<{
  running: boolean | null;
  baseUrl?: string;
  instanceId?: string;
  pid?: number;
  runtime?: { state?: string; owner?: string | null; detail?: string };
}> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error(`Stopped waiting for Host ${instanceId} state in [${wanted.join(',')}]`);
    const status = await readHostProcessStatus(profileDir);
    if (
      status.running === true &&
      'instanceId' in status &&
      status.instanceId === instanceId &&
      'runtime' in status &&
      typeof status.runtime?.state === 'string' &&
      wanted.includes(status.runtime.state)
    ) {
      return status;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  const last = await readHostProcessStatus(profileDir);
  throw new Error(
    `Timed out waiting for Host ${instanceId} state in [${wanted.join(',')}], got ${JSON.stringify(last)}`,
  );
}

interface SimFrame extends MaintenancePickerFrameLike {
  parent: unknown;
  detached: boolean;
  url: string;
  destroyed: boolean;
}
interface SimSender extends MaintenancePickerSenderLike {
  mainFrame: SimFrame | null;
  destroyed: boolean;
}
interface SimWindow extends MaintenancePickerWindowLike<SimSender> {
  id: number;
  webContents: SimSender;
  destroyed: boolean;
}

function makeSimulatedBrowserWindow(id: number, url: string): {
  win: SimWindow;
  sender: SimSender;
  frame: SimFrame;
} {
  const frame: SimFrame = {
    parent: null,
    detached: false,
    url,
    destroyed: false,
    isDestroyed() {
      return this.destroyed;
    },
  };
  const sender: SimSender = {
    mainFrame: frame,
    destroyed: false,
    isDestroyed() {
      return this.destroyed;
    },
  };
  const win: SimWindow = {
    id,
    webContents: sender,
    destroyed: false,
    isDestroyed() {
      return this.destroyed;
    },
  };
  return { win, sender, frame };
}

function makeDocumentIdV7(ms = Date.now()): string {
  const tsHex = ms.toString(16).padStart(12, '0');
  const rand = randomBytes(10);
  rand[0] = (rand[0]! & 0x0f) | 0x70;
  rand[2] = (rand[2]! & 0x3f) | 0x80;
  const r = rand.toString('hex');
  return `${tsHex.slice(0, 8)}-${tsHex.slice(8, 12)}-${r.slice(0, 4)}-${r.slice(4, 8)}-${r.slice(8, 20)}`;
}

function readHostToken(profileDir: string): string {
  return fs.readFileSync(path.join(profileDir, 'host-api-token'), 'utf8').trim();
}

async function openWindowEventStream(options: {
  token: string;
  baseUrl: string;
  instanceId: string;
  owner: HostOwner;
}) {
  const streamId = randomUUID();
  const abortController = new AbortController();
  const response = await fetch(`${options.baseUrl}/events?protocol=2&confirmations=1`, {
    method: 'GET',
    headers: {
      authorization: `Bearer ${options.token}`,
      'x-cindy-host-instance': options.instanceId,
      [MODEL_CONNECTION_HEADER]: streamId,
      'x-cindy-host-owner': options.owner.dataOwnerId,
      'x-cindy-host-owner-generation': String(options.owner.ownerGeneration),
    },
    signal: abortController.signal,
  });
  assert.equal(response.status, 200);
  const challenge = response.headers.get('x-cindy-window-challenge');
  const close = async () => {
    abortController.abort();
    await response.body?.cancel().catch(() => undefined);
  };
  return { streamId, abortController, response, challenge, close };
}

async function requestWindowDocumentOpen(options: {
  token: string;
  baseUrl: string;
  instanceId: string;
  streamId: string;
  challenge: string;
  privateKey: KeyObject;
  owner: HostOwner;
}): Promise<{ documentId: string; status: number; body: { ok?: boolean; result?: string; error?: unknown } }> {
  const born = Date.now();
  const documentId = makeDocumentIdV7(born);
  const proofMessage = JSON.stringify([
    'cindy-window-open',
    1,
    2,
    options.instanceId,
    options.streamId,
    options.challenge,
    1,
    documentId,
    born,
    options.owner.dataOwnerId,
    options.owner.ownerGeneration,
    'main',
  ]);
  const proof = sign(null, Buffer.from(proofMessage), options.privateKey).toString('base64url');
  const response = await fetch(`${options.baseUrl}${hostIpcPath(DOCUMENT_LIFETIME_CONTROL)}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${options.token}`,
      'x-cindy-host-instance': options.instanceId,
      [HOST_IPC_CALLER_DOCUMENT_HEADER]: documentId,
      [MODEL_CONNECTION_HEADER]: options.streamId,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      operation: 'open',
      owner: options.owner,
      born,
      windowBinding: {
        version: 1,
        streamId: options.streamId,
        documentId,
        connectionGeneration: 1,
        ownerStamp: options.owner,
        windowRole: 'main',
        proof,
      },
    }),
  });
  const body = (await response.json()) as { ok?: boolean; result?: string; error?: unknown };
  return { documentId, status: response.status, body };
}

export async function attemptUnkeyedWindowOpen(options: {
  profileDir: string;
  baseUrl: string;
  instanceId: string;
  privateKey: KeyObject;
  owner: HostOwner;
}): Promise<{ challenge: string | null; openStatus: number }> {
  const token = readHostToken(options.profileDir);
  const stream = await openWindowEventStream({ token, ...options });
  try {
    const opened = await requestWindowDocumentOpen({
      token,
      baseUrl: options.baseUrl,
      instanceId: options.instanceId,
      streamId: stream.streamId,
      challenge: stream.challenge ?? '',
      privateKey: options.privateKey,
      owner: options.owner,
    });
    return { challenge: stream.challenge, openStatus: opened.status };
  } finally {
    await stream.close();
  }
}

async function reconnectUntilWindowChallenge(options: {
  token: string;
  baseUrl: string;
  instanceId: string;
  owner: HostOwner;
  timeoutMs?: number;
}) {
  const deadline = Date.now() + (options.timeoutMs ?? 30_000);
  let attempts = 0;
  while (true) {
    attempts += 1;
    const stream = await openWindowEventStream(options);
    if (stream.challenge) return { ...stream, challenge: stream.challenge, attempts };
    await stream.close();
    if (Date.now() >= deadline) {
      throw new Error(`Host ${options.instanceId} never issued a window challenge after ${attempts} attempts`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

export function createTestWindowKeyRelay(spki: string): SupervisedWindowKeyRelay & {
  boundInstance(): string | null;
} {
  let bound: string | null = null;
  let revision = 0;
  let waiters: Array<() => void> = [];
  const bump = () => {
    revision += 1;
    const pending = waiters;
    waiters = [];
    for (const wake of pending) wake();
  };
  return {
    keyFor: (instanceId, activeInstanceId) =>
      bound !== null && instanceId === bound && instanceId === activeInstanceId ? spki : null,
    revision: () => revision,
    waitForChange(seen, signal) {
      if (seen !== revision || signal.aborted) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const done = () => {
          waiters = waiters.filter((entry) => entry !== done);
          signal.removeEventListener('abort', done);
          resolve();
        };
        waiters.push(done);
        signal.addEventListener('abort', done, { once: true });
      });
    },
    hostVerified({ previousInstanceId, instanceId }) {
      bound = previousInstanceId === null || previousInstanceId === bound ? instanceId : null;
      bump();
    },
    hostRestartFailed() {
      bound = null;
      bump();
    },
    boundInstance: () => bound,
  };
}

export async function connectRealHostClient(options: {
  t: TestContext;
  profileDir: string;
  baseUrl: string;
  instanceId: string;
  privateKey: KeyObject;
  owner: HostOwner;
  pickDialog: () => Promise<{ canceled: boolean; filePaths: string[] }>;
  autoConfirm?: boolean;
}) {
  const token = readHostToken(options.profileDir);
  const main = makeSimulatedBrowserWindow(1001, 'https://app.cindy.local/index.html');
  const senderMap = new Map<MaintenancePickerSenderLike, SimWindow>([[main.sender, main.win]]);

  const pickerBridge = createMaintenanceWindowPickerBridge({
    readOwner: () => ({
      ownerId: options.owner.dataOwnerId,
      ownerGeneration: options.owner.ownerGeneration,
    }),
    isBoundaryPending: () => false,
    resolveMainWindow: () => main.win,
    isSecondaryWindow: () => false,
    isTrustedWindow: () => true,
    isMainShellUrl: (url) => url === 'https://app.cindy.local/index.html',
    windowFromSender: (sender) => senderMap.get(sender) ?? null,
    showOpenDialog: async () => options.pickDialog(),
    resolveTitle: () => 'Choose Workspace Target',
  });

  const events = await reconnectUntilWindowChallenge({
    token,
    baseUrl: options.baseUrl,
    instanceId: options.instanceId,
    owner: options.owner,
  });
  const { streamId, abortController, response: eventsResponse, challenge } = events;

  const confirmPromises: Promise<void>[] = [];
  let documentId = '';
  const reader = eventsResponse.body?.getReader();
  const decoder = new TextDecoder();
  let sseBuffer = '';
  const readLoop = (async () => {
    if (!reader) return;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        sseBuffer += decoder.decode(value, { stream: true });
        let splitIdx = sseBuffer.indexOf('\n\n');
        while (splitIdx !== -1) {
          const frame = sseBuffer.slice(0, splitIdx);
          sseBuffer = sseBuffer.slice(splitIdx + 2);
          splitIdx = sseBuffer.indexOf('\n\n');
          const dataLine = frame
            .split('\n')
            .find((line) => line.startsWith('data: '));
          if (!dataLine) continue;
          const event = JSON.parse(dataLine.slice(6)) as {
            type?: string;
            channel?: string;
            payload?: { requestId?: string; document?: string };
          };
          if (
            options.autoConfirm !== false &&
            event.type === 'plugin_push' &&
            event.channel === 'ghosts:confirm-request' &&
            event.payload?.requestId
          ) {
            const reqId = event.payload.requestId;
            confirmPromises.push(
              fetch(`${options.baseUrl}/api/ghosts/confirm/resolve`, {
                method: 'POST',
                headers: {
                  authorization: `Bearer ${token}`,
                  'x-cindy-host-instance': options.instanceId,
                  [HOST_IPC_CALLER_DOCUMENT_HEADER]: documentId,
                  [MODEL_CONNECTION_HEADER]: streamId,
                  'content-type': 'application/json',
                },
                body: JSON.stringify({ requestId: reqId, confirmed: true }),
              }).then(() => undefined),
            );
          }
        }
      }
    } catch {
    }
  })();

  const opened = await requestWindowDocumentOpen({
    token,
    baseUrl: options.baseUrl,
    instanceId: options.instanceId,
    streamId,
    challenge,
    privateKey: options.privateKey,
    owner: options.owner,
  });
  documentId = opened.documentId;
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  assert.ok(typeof opened.body.result === 'string' && opened.body.result.length > 0, JSON.stringify(opened.body));
  const documentTicket = opened.body.result;

  const wsUrl = options.baseUrl.replace(/^http:/, 'ws:') + '/control/platform/socket';
  const ws = new WebSocket(wsUrl, {
    headers: {
      authorization: `Bearer ${token}`,
      'x-cindy-host-instance': options.instanceId,
    },
    followRedirects: false,
    maxPayload: 32 * 1024 * 1024,
    perMessageDeflate: false,
  });
  const peerId = `peer-${randomUUID()}`;
  const identityReady = Promise.withResolvers<void>();
  const platformRpc = createHostPlatformRpc(ws, {
    assertCurrent: () => {
      if (abortController.signal.aborted) throw new Error('PLATFORM_OWNER_CHANGED');
    },
    execute: async (value, signal) => {
      if (!value || typeof value !== 'object') throw new Error('PLATFORM_OPERATION_INVALID');
      const op = value as Record<string, unknown>;
      if (op.method === 'identity') {
        assert.equal(op.ownerId, options.owner.dataOwnerId);
        identityReady.resolve();
        return { protocol: 1, id: peerId, pid: process.pid, frozen: false };
      }
      if (op.method === 'maintenance.chooseDirectory') {
        return pickerBridge.handlePlatformRequest(
          op,
          { ownerId: options.owner.dataOwnerId, ownerGeneration: options.owner.ownerGeneration },
          signal,
        );
      }
      throw new Error(`Unsupported platform method ${String(op.method)}`);
    },
  });
  ws.on('error', () => {});
  await identityReady.promise;

  const close = async () => {
    abortController.abort();
    platformRpc.close();
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.terminate();
    }
    await platformRpc.whenDrained();
    await Promise.allSettled([readLoop, ...confirmPromises]);
  };
  options.t.after(close);

  async function invoke<T = Record<string, unknown>>(
    channel: string,
    args: readonly unknown[] = [],
  ): Promise<{ status: number; body: { ok?: boolean; result?: T; error?: { code?: string; message?: string } } }> {
    const entry = ENTRY_BY_CHANNEL.get(channel);
    assert.ok(entry, `Missing HOST_IPC_ENTRIES registration for ${channel}`);
    const run = async () => {
      const response = await fetch(`${options.baseUrl}${hostIpcPath(channel)}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'x-cindy-host-instance': options.instanceId,
          [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry),
          [HOST_IPC_CALLER_DOCUMENT_HEADER]: documentId,
          [MODEL_CONNECTION_HEADER]: streamId,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          args,
          owner: options.owner,
          documentTicket,
        }),
      });
      const body = (await response.json()) as {
        ok?: boolean;
        result?: T;
        error?: { code?: string; message?: string };
      };
      return { status: response.status, body };
    };
    if (isMaintenanceDirectoryPickerChannel(channel)) {
      return pickerBridge.withDocumentWindow(
        { sender: main.sender, senderFrame: main.frame },
        { id: documentId, signal: abortController.signal },
        run,
      );
    }
    return run();
  }

  return { token, streamId, documentId, challengeAttempts: events.attempts, invoke, close };
}

export function seedLocalBuddyWorkspace(profileDir: string, ownerId: string, botId: string): string {
  const db = new Database(ownerDatabasePath(profileDir, ownerId));
  try {
    const now = Date.now();
    db.prepare(
      `INSERT OR REPLACE INTO bot_profiles (id, display_name, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)`,
    ).run(botId, 'RealHostBuddy', now, now);
  } finally {
    db.close();
  }
  const workspaceDir = path.join(ownerScopedPath(profileDir, ownerId), 'bots', botId, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(workspaceDir, 'notes.txt'), 'real-host-workspace-data', 'utf8');
  return workspaceDir;
}

export function workspaceJournalFiles(profileDir: string): string[] {
  const migrationsDir = path.join(ownerScopedPath(profileDir, LOCAL_OWNER), 'workspace-migrations');
  return fs.existsSync(migrationsDir)
    ? fs.readdirSync(migrationsDir).filter((name) => name.endsWith('.json')).map((name) => path.join(migrationsDir, name))
    : [];
}

export async function launchUnsupervisedRealHost(options: {
  t: TestContext;
  profileDir: string;
  windowSpki: string;
  preload?: readonly string[];
  env?: NodeJS.ProcessEnv;
}) {
  const env = buildIsolatedHostEnv(options.profileDir, { CINDY_HOST_WINDOW_IPC: '1', ...options.env });
  const child: ChildProcess = spawn(process.execPath, realMainArgs(options.preload), {
    cwd: hostDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let logs = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    logs = (logs + chunk.toString('utf8')).slice(-8000);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    logs = (logs + chunk.toString('utf8')).slice(-8000);
  });
  child.on('message', (packet: unknown) => {
    if (
      packet &&
      typeof packet === 'object' &&
      (packet as { type?: string }).type === 'cindy-window-ready-v1' &&
      typeof (packet as { instanceId?: string }).instanceId === 'string'
    ) {
      child.send?.({
        type: 'cindy-window-key-v1',
        instanceId: (packet as { instanceId: string }).instanceId,
        spki: options.windowSpki,
      });
    }
  });
  const exited = once(child, 'exit');
  exited.catch(() => undefined);
  options.t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        await requestHostStop(options.profileDir);
      } catch {
        child.kill('SIGTERM');
      }
      await exited;
    }
  });
  await new Promise<void>((resolve, reject) => {
    const onData = () => {
      if (logs.includes('cindy-host listening on ')) {
        child.stdout?.off('data', onData);
        resolve();
      }
    };
    child.stdout?.on('data', onData);
    child.once('exit', (code, signal) => {
      reject(new Error(`Unsupervised Host exited early (code=${code} signal=${signal}): ${logs}`));
    });
  });
  const endpoint = readHostEndpoint(options.profileDir);
  assert.ok(endpoint?.instanceId && endpoint.baseUrl);
  return { child, exited, endpoint, getLogs: () => logs };
}

export async function awaitFilePresent(filePath: string, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(filePath) && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  return fs.existsSync(filePath);
}

export async function awaitCondition(predicate: () => boolean, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  return predicate();
}

export function publishProbeChallenge(challengePath: string, nonce: string): void {
  const staged = `${challengePath}.tmp`;
  fs.writeFileSync(staged, nonce);
  fs.renameSync(staged, challengePath);
}

export function writeEarlyDescendantProbe(options: {
  root: string;
  observationPath: string;
  challengePath: string;
  answerPath: string;
  donePath: string;
  lifetimeMs: number;
}): string {
  const probePath = path.join(options.root, `early-descendant-probe-${randomUUID().slice(0, 8)}.mjs`);
  const childCode = [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    'const [start, challenge, answer, done, lifetime] = process.argv.slice(1);',
    'const identity = { parent: process.ppid, pid: process.pid };',
    'fs.writeFileSync(start, JSON.stringify(identity));',
    'const deadline = Date.now() + Number(lifetime);',
    'const check = setInterval(() => {',
    '  if (Date.now() > deadline || !fs.existsSync(start)) {',
    '    clearInterval(check);',
    "    if (fs.existsSync(path.dirname(done))) fs.writeFileSync(done, 'closed');",
    '    return;',
    '  }',
    '  if (fs.existsSync(challenge) && !fs.existsSync(answer)) {',
    "    const staged = done + '.answer.tmp';",
    "    fs.writeFileSync(staged, JSON.stringify({ ...identity, nonce: fs.readFileSync(challenge, 'utf8') }));",
    '    fs.renameSync(staged, answer);',
    '  }',
    '}, 25);',
  ].join('\n');
  fs.writeFileSync(
    probePath,
    [
      "import { spawn } from 'node:child_process';",
      `const writer = spawn(process.execPath, ${JSON.stringify([
        '-e',
        childCode,
        options.observationPath,
        options.challengePath,
        options.answerPath,
        options.donePath,
        String(options.lifetimeMs),
      ])}, { stdio: 'ignore', env: {}, windowsHide: true });`,
      'writer.unref();',
      '',
    ].join('\n'),
  );
  return probePath;
}

export async function scheduleWorkspaceRestartNow(client: Awaited<ReturnType<typeof connectRealHostClient>>, botId: string) {
  const picked = await client.invoke<{ selected: boolean; preview?: { grantId: string; target: string } }>(
    CH_WS_CHOOSE,
    [botId, false],
  );
  assert.equal(picked.status, 200, JSON.stringify(picked.body));
  assert.ok(picked.body.result?.preview?.grantId, JSON.stringify(picked.body));
  const scheduled = await client.invoke<{ status: { phase: string }; relaunching: boolean }>(CH_WS_SCHEDULE, [
    { botId, grantId: picked.body.result!.preview!.grantId, restartNow: true },
  ]);
  assert.equal(scheduled.status, 200, JSON.stringify(scheduled.body));
  assert.equal(scheduled.body.result?.status.phase, 'pending', JSON.stringify(scheduled.body));
  assert.equal(scheduled.body.result?.relaunching, true, JSON.stringify(scheduled.body));
  return picked.body.result!.preview!.target;
}
