import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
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
import { bareAbsoluteImports, esmImportSpecifier } from '../test-support/esm-import-specifier.js';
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
import { requestWorkspaceMove } from '../../../desktop/src/main/workspace-migration/service.js';
import { MODEL_CONNECTION_HEADER } from '../../../desktop/src/shared/officialModelPaging.js';
import {
  createHostMaintenanceSupervisor,
  type SupervisedWindowKeyRelay,
} from '../agent/wave4/maintenanceSupervisorProcessCore.js';
import { readHostEndpoint, readHostProcessStatus, requestHostStop } from '../control.mjs';
import { ownerDatabasePath } from '../profile-path.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const layout = hostRuntimeLayout();
const LOCAL_OWNER = LOCAL_PROFILE_DATA_OWNER_ID;

const needsObserver = !treeObserverTargetSupported({ platform: process.platform, arch: process.arch }) && 'requires native process-tree observation';
const hostDir = fileURLToPath(new URL('../../', import.meta.url));
const slowFsLoader = fileURLToPath(new URL('../loaders/test-slow-fs.ts', import.meta.url));
const maintenanceLoader = fileURLToPath(
  new URL('../test-support/real-host-maintenance-loader.ts', import.meta.url),
);
const controlledDrainChild = fileURLToPath(
  new URL('../test-support/real-host-controlled-drain-child.ts', import.meta.url),
);

const ENTRY_BY_CHANNEL = new Map<string, HostIpcEntry>(
  HOST_IPC_ENTRIES.map((entry) => [entry.channel, entry]),
);

const CH_WS_CHOOSE = 'local-db:bots:workspace-migration:choose-target';
const CH_WS_SCHEDULE = 'local-db:bots:workspace-migration:schedule';
const CH_WS_RESTART = 'local-db:bots:workspace-migration:restart';
const CH_WS_STATUS = 'local-db:bots:workspace-migration:status';
const CH_WS_CANCEL = 'local-db:bots:workspace-migration:cancel';

type HostOwner = { dataOwnerId: string; ownerGeneration: number };

function assertSlowFsPositiveDelay(t: TestContext, label: string): void {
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

function realMainArgs(): string[] {
  return [
    '--import',
    'tsx',
    '--import',
    './src/loaders/register-raw.mjs',
    '--import',
    esmImportSpecifier(maintenanceLoader),
    ...(process.env.CINDY_TEST_SLOW_FS === '1' ? ['--import', esmImportSpecifier(slowFsLoader)] : []),
    'src/main.ts',
    'serve',
  ];
}

function controlledChildArgs(): string[] {
  return [
    '--import',
    'tsx',
    '--import',
    './src/loaders/register-raw.mjs',
    ...(process.env.CINDY_TEST_SLOW_FS === '1' ? ['--import', esmImportSpecifier(slowFsLoader)] : []),
    controlledDrainChild,
  ];
}

function dedicatedHostProfile(root: string, name: string): string {
  return path.join(root, name, 'CindyHost', 'global');
}

function buildIsolatedHostEnv(profileDir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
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

async function prepareLocalProfileSession(profileDir: string): Promise<void> {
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

async function waitForRuntimeState(
  profileDir: string,
  instanceId: string,
  wanted: readonly string[],
  timeoutMs = 120_000,
): Promise<{
  running: boolean | null;
  baseUrl?: string;
  instanceId?: string;
  pid?: number;
  runtime?: { state?: string; owner?: string | null; detail?: string };
}> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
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

async function attemptUnkeyedWindowOpen(options: {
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

function createTestWindowKeyRelay(spki: string): SupervisedWindowKeyRelay & {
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

async function connectRealHostClient(options: {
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

function seedLocalBuddyWorkspace(profileDir: string, ownerId: string, botId: string): string {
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

function workspaceJournalFiles(profileDir: string): string[] {
  const migrationsDir = path.join(ownerScopedPath(profileDir, LOCAL_OWNER), 'workspace-migrations');
  return fs.existsSync(migrationsDir)
    ? fs.readdirSync(migrationsDir).filter((name) => name.endsWith('.json')).map((name) => path.join(migrationsDir, name))
    : [];
}

async function launchUnsupervisedRealHost(options: {
  t: TestContext;
  profileDir: string;
  windowSpki: string;
}) {
  const env = buildIsolatedHostEnv(options.profileDir, { CINDY_HOST_WINDOW_IPC: '1' });
  const child: ChildProcess = spawn(process.execPath, realMainArgs(), {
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

test('every loader a spawned Host is told to --import is a file URL or a relative or package specifier', () => {
  assert.deepEqual(bareAbsoluteImports(realMainArgs()), []);
  assert.deepEqual(bareAbsoluteImports(controlledChildArgs()), []);
  assert.match(esmImportSpecifier(maintenanceLoader), /^file:/);
  assert.match(esmImportSpecifier(slowFsLoader), /^file:/);
});

test('unsupervised real apps/host/src/main.ts serves pickers over WS, refuses schedule/restart fail-closed, blocks a cold-start marker while its registrar lives, and keeps holding it after the registrar exits because only a supervisor can prove the old tree is gone', { timeout: 240_000 }, async (context) => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-host-unsupervised-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const profileDir = dedicatedHostProfile(root, 'profile');
  const targetParent = path.join(root, 'ws-target-parent');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(targetParent, { recursive: true, mode: 0o700 });
  await prepareLocalProfileSession(profileDir);

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const first = await launchUnsupervisedRealHost({ t, profileDir, windowSpki: spki });
  const ready = await waitForRuntimeState(profileDir, first.endpoint.instanceId, ['ready']);
  assert.equal(ready.runtime?.state, 'ready');
  assert.equal(ready.runtime?.owner, LOCAL_OWNER);

  const botId = 'bot-unsupervised';
  const sourceWorkspace = seedLocalBuddyWorkspace(profileDir, LOCAL_OWNER, botId);

  const client = await connectRealHostClient({
    t,
    profileDir,
    baseUrl: first.endpoint.baseUrl,
    instanceId: first.endpoint.instanceId,
    privateKey,
    owner: { dataOwnerId: LOCAL_OWNER, ownerGeneration: 0 },
    pickDialog: async () => ({ canceled: false, filePaths: [targetParent] }),
  });

  const pickedTarget = await client.invoke<{ selected: boolean; preview?: { grantId: string; target: string } }>(
    CH_WS_CHOOSE,
    [botId, false],
  );
  assert.equal(pickedTarget.status, 200, JSON.stringify(pickedTarget.body));
  assert.equal(pickedTarget.body.ok, true, JSON.stringify(pickedTarget.body));
  assert.equal(pickedTarget.body.result?.selected, true, JSON.stringify(pickedTarget.body));
  assert.ok(pickedTarget.body.result?.preview?.grantId, JSON.stringify(pickedTarget.body));
  const plannedTarget = pickedTarget.body.result!.preview!.target;

  const wsScheduleRefused = await client.invoke(CH_WS_SCHEDULE, [
    { botId, grantId: pickedTarget.body.result!.preview!.grantId, restartNow: true },
  ]);
  assert.equal(wsScheduleRefused.body.ok, false, JSON.stringify(wsScheduleRefused.body));
  assert.equal(wsScheduleRefused.body.error?.code, 'PRECONDITION_FAILED');
  assert.deepEqual(workspaceJournalFiles(profileDir), []);

  const wsRestart = await client.invoke<{ relaunching: boolean }>(CH_WS_RESTART, [botId]);
  assert.equal(wsRestart.status, 200, JSON.stringify(wsRestart.body));
  assert.equal(wsRestart.body.result?.relaunching, false, JSON.stringify(wsRestart.body));
  assert.equal(first.child.exitCode, null);
  assert.equal(readHostEndpoint(profileDir)?.instanceId, first.endpoint.instanceId);

  await client.close();
  await requestHostStop(profileDir);
  const [firstExit] = await first.exited;
  assert.equal(firstExit, 0);

  const ownerRoot = ownerScopedPath(profileDir, LOCAL_OWNER);
  await requestWorkspaceMove(ownerRoot, botId, plannedTarget, () => {}, undefined, async () => {});
  const [markerPath] = workspaceJournalFiles(profileDir);
  assert.ok(markerPath);
  const markerBytes = fs.readFileSync(markerPath);
  const marker = JSON.parse(markerBytes.toString('utf8')) as { phase: string; processToken: string };
  assert.equal(marker.phase, 'pending');
  assert.match(marker.processToken, /^maintenance-v1:/);

  const second = await launchUnsupervisedRealHost({ t, profileDir, windowSpki: spki });
  const errored = await waitForRuntimeState(profileDir, second.endpoint.instanceId, ['error']);
  assert.equal(errored.runtime?.state, 'error');
  assert.match(String(errored.runtime?.detail ?? ''), /MIGRATION_REQUIRES_MAINTENANCE_PROOF/);
  assert.deepEqual(fs.readFileSync(markerPath), markerBytes);
  assert.equal(fs.existsSync(plannedTarget), false);
  assert.equal(fs.readFileSync(path.join(sourceWorkspace, 'notes.txt'), 'utf8'), 'real-host-workspace-data');

  await requestHostStop(profileDir);
  await second.exited;

  const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await once(gone, 'exit');
  fs.writeFileSync(markerPath, JSON.stringify({
    ...marker,
    pid: gone.pid,
    processToken: marker.processToken.replace(/:[^:]+$/, ':exited-registrar'),
  }));
  const exitedBytes = fs.readFileSync(markerPath);
  const third = await launchUnsupervisedRealHost({ t, profileDir, windowSpki: spki });
  const ready3 = await waitForRuntimeState(profileDir, third.endpoint.instanceId, ['ready', 'error']);
  assert.equal(ready3.runtime?.state, 'ready', JSON.stringify(ready3.runtime));
  assert.deepEqual(fs.readFileSync(markerPath), exitedBytes);
  assert.equal(fs.existsSync(plannedTarget), false);
  assert.equal(fs.lstatSync(sourceWorkspace).isDirectory(), true);
  assert.equal(fs.readFileSync(path.join(sourceWorkspace, 'notes.txt'), 'utf8'), 'real-host-workspace-data');
  await requestHostStop(profileDir);
  await third.exited;
  assertSlowFsPositiveDelay(t, 'unsupervised-real-host');
});

test('supervised real apps/host/src/main.ts migrates workspace across real successor restart via live #17391 probes', { skip: needsObserver, timeout: 240_000 }, async (context) => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-host-ws-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const profileDir = dedicatedHostProfile(root, 'profile');
  const targetParent = path.join(root, 'ws-dest-parent');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(targetParent, { recursive: true, mode: 0o700 });
  await prepareLocalProfileSession(profileDir);

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const owner = { dataOwnerId: LOCAL_OWNER, ownerGeneration: 0 };
  const relay = createTestWindowKeyRelay(spki);
  let probeSuccessorWindow = false;
  let successorWindowProbe:
    | { instanceId: string; runtimeState?: string; challenge: string | null; openStatus: number }
    | { instanceId: string; error: string }
    | null = null;
  const supervisor = createHostMaintenanceSupervisor({
    profileDir,
    ownerId: LOCAL_OWNER,
    args: realMainArgs(),
    cwd: hostDir,
    env: buildIsolatedHostEnv(profileDir),
    windowKeyRelay: relay,
    timeoutMs: 120_000,
    verifyLiveEndpoint: async (endpoint) => {
      if (!probeSuccessorWindow) return true;
      probeSuccessorWindow = false;
      try {
        const ready = await waitForRuntimeState(profileDir, endpoint.instanceId, ['ready']);
        const attempt = await attemptUnkeyedWindowOpen({
          profileDir,
          baseUrl: endpoint.baseUrl,
          instanceId: endpoint.instanceId,
          privateKey,
          owner,
        });
        successorWindowProbe = { instanceId: endpoint.instanceId, runtimeState: ready.runtime?.state, ...attempt };
      } catch (error) {
        successorWindowProbe = { instanceId: endpoint.instanceId, error: String(error) };
      }
      return true;
    },
  });
  t.after(() => supervisor.dispose());

  const host1 = await supervisor.startInitialHost();
  const ready1 = await waitForRuntimeState(profileDir, host1.instanceId, ['ready']);
  assert.equal(ready1.runtime?.state, 'ready');
  assert.equal(relay.boundInstance(), host1.instanceId);

  const botId = 'bot-supervised-move';
  seedLocalBuddyWorkspace(profileDir, LOCAL_OWNER, botId);

  const client1 = await connectRealHostClient({
    t,
    profileDir,
    baseUrl: host1.baseUrl,
    instanceId: host1.instanceId,
    privateKey,
    owner,
    pickDialog: async () => ({ canceled: false, filePaths: [targetParent] }),
  });

  const picked = await client1.invoke<{ selected: boolean; preview?: { grantId: string; target: string } }>(
    CH_WS_CHOOSE,
    [botId, false],
  );
  assert.equal(picked.status, 200);
  assert.equal(picked.body.result?.selected, true);
  const grantId = picked.body.result!.preview!.grantId;
  const expectedTarget = picked.body.result!.preview!.target;

  const scheduled = await client1.invoke<{ status: { phase: string }; relaunching: boolean }>(
    CH_WS_SCHEDULE,
    [{ botId, grantId, restartNow: false }],
  );
  assert.equal(scheduled.status, 200);
  assert.equal(scheduled.body.ok, true);
  assert.equal(scheduled.body.result?.status.phase, 'pending');
  assert.equal(scheduled.body.result?.relaunching, false);

  probeSuccessorWindow = true;
  const restartAccepted = await client1.invoke<{ relaunching: boolean }>(CH_WS_RESTART, [botId]);
  assert.equal(restartAccepted.status, 200, JSON.stringify(restartAccepted));
  assert.equal(restartAccepted.body.ok, true);
  assert.equal(restartAccepted.body.result?.relaunching, true);

  await client1.close();
  const restarted = await supervisor.waitForRestart();
  assert.ok(restarted && restarted.ok, JSON.stringify(restarted));
  if (!restarted || !restarted.ok) return;
  assert.notEqual(restarted.instanceId, host1.instanceId);
  assert.notEqual(restarted.pid, host1.pid);

  assert.deepEqual(successorWindowProbe, {
    instanceId: restarted.instanceId,
    runtimeState: 'ready',
    challenge: null,
    openStatus: 403,
  });
  assert.equal(relay.boundInstance(), restarted.instanceId);

  const ready2 = await waitForRuntimeState(profileDir, restarted.instanceId, ['ready']);
  assert.equal(ready2.runtime?.state, 'ready');
  assert.equal(
    fs.readFileSync(path.join(expectedTarget, 'notes.txt'), 'utf8'),
    'real-host-workspace-data',
  );

  const client2 = await connectRealHostClient({
    t,
    profileDir,
    baseUrl: restarted.baseUrl,
    instanceId: restarted.instanceId,
    privateKey,
    owner,
    pickDialog: async () => ({ canceled: true, filePaths: [] }),
  });
  t.diagnostic(`successor window challenge after ${client2.challengeAttempts} connection attempt(s)`);
  const wsStatus = await client2.invoke<{ phase: string; currentTarget?: string }>(CH_WS_STATUS, [botId]);
  assert.equal(wsStatus.status, 200);
  assert.equal(wsStatus.body.result?.phase, 'completed');
  assert.equal(wsStatus.body.result?.currentTarget, expectedTarget);
  await client2.close();
  assertSlowFsPositiveDelay(t, 'supervised-real-host-workspace');
});

test('supervised real apps/host/src/main.ts restarts a same-buddy cancel-then-reschedule with the new receipt only and consumes it exactly once', { skip: needsObserver, timeout: 240_000 }, async (context) => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-host-resched-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profileDir = dedicatedHostProfile(root, 'profile');
  const firstParent = path.join(root, 'ws-first-parent');
  const secondParent = path.join(root, 'ws-second-parent');
  for (const dir of [profileDir, firstParent, secondParent]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  await prepareLocalProfileSession(profileDir);

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const owner = { dataOwnerId: LOCAL_OWNER, ownerGeneration: 0 };
  const events: Array<{ type: string; [key: string]: unknown }> = [];
  const supervisor = createHostMaintenanceSupervisor({
    profileDir,
    ownerId: LOCAL_OWNER,
    args: realMainArgs(),
    cwd: hostDir,
    env: buildIsolatedHostEnv(profileDir),
    windowKeyRelay: createTestWindowKeyRelay(spki),
    timeoutMs: 120_000,
    onEvent: event => { events.push(event); },
  });
  t.after(() => supervisor.dispose());

  const host1 = await supervisor.startInitialHost();
  assert.equal((await waitForRuntimeState(profileDir, host1.instanceId, ['ready'])).runtime?.state, 'ready');
  const botId = 'bot-supervised-resched';
  seedLocalBuddyWorkspace(profileDir, LOCAL_OWNER, botId);
  let pickedParent = firstParent;
  const client1 = await connectRealHostClient({
    t, profileDir, baseUrl: host1.baseUrl, instanceId: host1.instanceId, privateKey, owner,
    pickDialog: async () => ({ canceled: false, filePaths: [pickedParent] }),
  });
  const scheduleTo = async () => {
    const picked = await client1.invoke<{ selected: boolean; preview?: { grantId: string; target: string } }>(CH_WS_CHOOSE, [botId, false]);
    assert.equal(picked.status, 200, JSON.stringify(picked.body));
    const scheduled = await client1.invoke<{ status: { phase: string } }>(CH_WS_SCHEDULE, [
      { botId, grantId: picked.body.result!.preview!.grantId, restartNow: false },
    ]);
    assert.equal(scheduled.body.result?.status.phase, 'pending', JSON.stringify(scheduled.body));
    return picked.body.result!.preview!.target;
  };

  const replacedTarget = await scheduleTo();
  const cancelled = await client1.invoke<{ phase: string }>(CH_WS_CANCEL, [botId]);
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  pickedParent = secondParent;
  const currentTarget = await scheduleTo();
  assert.notEqual(currentTarget, replacedTarget);
  const registered = events.filter(event => event.type === 'receipt-registered').map(event => String(event.receiptId));
  assert.equal(new Set(registered).size, 2);

  const accepted = await client1.invoke<{ relaunching: boolean }>(CH_WS_RESTART, [botId]);
  assert.equal(accepted.body.result?.relaunching, true, JSON.stringify(accepted.body));
  await client1.close();
  const restarted = await supervisor.waitForRestart();
  assert.ok(restarted?.ok, JSON.stringify(restarted));
  if (!restarted?.ok) return;
  assert.equal((await waitForRuntimeState(profileDir, restarted.instanceId, ['ready'])).runtime?.state, 'ready');

  const client2 = await connectRealHostClient({
    t, profileDir, baseUrl: restarted.baseUrl, instanceId: restarted.instanceId, privateKey, owner,
    pickDialog: async () => ({ canceled: true, filePaths: [] }),
  });
  const status = await client2.invoke<{ phase: string; currentTarget?: string }>(CH_WS_STATUS, [botId]);
  const again = await client2.invoke<{ relaunching: boolean }>(CH_WS_RESTART, [botId]);
  await client2.close();
  const prepared = events.filter(event => event.type === 'restart-prepared').map(event => String(event.receiptId));
  assert.deepEqual(
    {
      successor: restarted.instanceId !== host1.instanceId,
      phase: status.body.result?.phase,
      currentTarget: status.body.result?.currentTarget,
      moved: fs.readFileSync(path.join(currentTarget, 'notes.txt'), 'utf8'),
      replacedTargetUsed: fs.existsSync(replacedTarget),
      prepared,
      secondRestartRelaunched: again.body.result?.relaunching === true,
      inFlight: supervisor.isRestartInFlight(),
      active: supervisor.currentHost()?.instanceId,
    },
    {
      successor: true,
      phase: 'completed',
      currentTarget,
      moved: 'real-host-workspace-data',
      replacedTargetUsed: false,
      prepared: [registered[1]],
      secondRestartRelaunched: false,
      inFlight: false,
      active: restarted.instanceId,
    },
  );
  assertSlowFsPositiveDelay(t, 'supervised-real-host-reschedule');
});

async function awaitFilePresent(filePath: string, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(filePath) && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  return fs.existsSync(filePath);
}

async function awaitCondition(predicate: () => boolean, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  return predicate();
}

function writeEarlyDescendantProbe(options: {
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
    "    fs.writeFileSync(answer, JSON.stringify({ ...identity, nonce: fs.readFileSync(challenge, 'utf8') }));",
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

async function scheduleWorkspaceRestartNow(client: Awaited<ReturnType<typeof connectRealHostClient>>, botId: string) {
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

test('continuous tree observation holds successor while early detached descendant is alive, seals after exit, and fails closed on timeout or observation gap', { skip: needsObserver, timeout: 180_000 }, async (context) => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-host-descendant-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const profileA = dedicatedHostProfile(root, 'profile-hold');
  const targetParentA = path.join(root, 'ws-dest-hold');
  fs.mkdirSync(profileA, { recursive: true, mode: 0o700 });
  fs.mkdirSync(targetParentA, { recursive: true, mode: 0o700 });
  await prepareLocalProfileSession(profileA);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');

  const obsA = path.join(profileA, 'old-descendant-a.json');
  const challengeA = path.join(root, 'challenge-a');
  const answerA = path.join(root, 'answer-a');
  const doneA = path.join(root, 'done-a');
  const probeA = writeEarlyDescendantProbe({
    root,
    observationPath: obsA,
    challengePath: challengeA,
    answerPath: answerA,
    donePath: doneA,
    lifetimeMs: 45_000,
  });
  t.after(async () => {
    fs.rmSync(obsA, { force: true });
    await awaitFilePresent(doneA, 5_000);
  });

  const supervisorA = createHostMaintenanceSupervisor({
    profileDir: profileA,
    ownerId: LOCAL_OWNER,
    args: (generation) =>
      generation === 1
        ? [...controlledChildArgs().slice(0, -1), '--import', esmImportSpecifier(probeA), controlledDrainChild]
        : controlledChildArgs(),
    cwd: hostDir,
    env: buildIsolatedHostEnv(profileA),
    windowPublicKeySpki: spki,
    timeoutMs: 60_000,
  });
  t.after(() => supervisorA.dispose());

  const hostA1 = await supervisorA.startInitialHost();
  await waitForRuntimeState(profileA, hostA1.instanceId, ['ready']);
  seedLocalBuddyWorkspace(profileA, LOCAL_OWNER, 'bot-descendant-a');
  assert.equal(await awaitFilePresent(obsA, 10_000), true);
  const origA = JSON.parse(fs.readFileSync(obsA, 'utf8')) as { parent: number; pid: number };
  assert.equal(origA.parent, hostA1.pid);

  const clientA1 = await connectRealHostClient({
    t,
    profileDir: profileA,
    baseUrl: hostA1.baseUrl,
    instanceId: hostA1.instanceId,
    privateKey,
    owner: { dataOwnerId: LOCAL_OWNER, ownerGeneration: 1 },
    pickDialog: async () => ({ canceled: false, filePaths: [targetParentA] }),
  });
  const targetA = await scheduleWorkspaceRestartNow(clientA1, 'bot-descendant-a');
  await clientA1.close();

  const rootExitedWhileDescendantAlive = await awaitCondition(() => {
    try {
      process.kill(hostA1.pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ESRCH';
    }
  }, 15_000);
  assert.equal(rootExitedWhileDescendantAlive, true);
  assert.equal(supervisorA.isRestartInFlight(), true);
  assert.equal(supervisorA.lastRestartOutcome(), null);
  assert.equal(fs.existsSync(targetA), false);

  fs.rmSync(obsA, { force: true });
  assert.equal(await awaitFilePresent(doneA, 5_000), true);
  const restartA = await supervisorA.waitForRestart();
  assert.ok(restartA && restartA.ok === true, JSON.stringify(restartA));
  if (!restartA || !restartA.ok) return;
  assert.notEqual(restartA.pid, hostA1.pid);
  await waitForRuntimeState(profileA, restartA.instanceId, ['ready']);
  assert.equal(fs.readFileSync(path.join(targetA, 'notes.txt'), 'utf8'), 'real-host-workspace-data');

  const nonceA = randomUUID();
  fs.writeFileSync(challengeA, nonceA);
  const lateReplyA = (await awaitFilePresent(answerA, 500))
    ? (JSON.parse(fs.readFileSync(answerA, 'utf8')) as { pid?: number; nonce?: string })
    : null;
  const lateWriteA = lateReplyA?.nonce === nonceA && lateReplyA.pid === origA.pid;
  assert.equal(lateWriteA, false, 'Old descendant must not write after supervised successor starts');

  const profileB = dedicatedHostProfile(root, 'profile-timeout');
  const targetParentB = path.join(root, 'ws-dest-timeout');
  fs.mkdirSync(profileB, { recursive: true, mode: 0o700 });
  fs.mkdirSync(targetParentB, { recursive: true, mode: 0o700 });
  await prepareLocalProfileSession(profileB);
  const obsB = path.join(profileB, 'old-descendant-b.json');
  const challengeB = path.join(root, 'challenge-b');
  const answerB = path.join(root, 'answer-b');
  const doneB = path.join(root, 'done-b');
  const probeB = writeEarlyDescendantProbe({
    root,
    observationPath: obsB,
    challengePath: challengeB,
    answerPath: answerB,
    donePath: doneB,
    lifetimeMs: 45_000,
  });
  t.after(async () => {
    fs.rmSync(obsB, { force: true });
    await awaitFilePresent(doneB, 5_000);
  });

  const supervisorB = createHostMaintenanceSupervisor({
    profileDir: profileB,
    ownerId: LOCAL_OWNER,
    args: (generation) =>
      generation === 1
        ? [...controlledChildArgs().slice(0, -1), '--import', esmImportSpecifier(probeB), controlledDrainChild]
        : controlledChildArgs(),
    cwd: hostDir,
    env: buildIsolatedHostEnv(profileB),
    windowPublicKeySpki: spki,
    timeoutMs: 60_000,
    exitTimeoutMs: 6_000,
  });
  t.after(() => supervisorB.dispose());

  const hostB1 = await supervisorB.startInitialHost();
  const observerB1 = supervisorB.currentHost()!.observerId;
  await waitForRuntimeState(profileB, hostB1.instanceId, ['ready']);
  seedLocalBuddyWorkspace(profileB, LOCAL_OWNER, 'bot-descendant-b');
  assert.equal(await awaitFilePresent(obsB, 10_000), true);
  const clientB1 = await connectRealHostClient({
    t,
    profileDir: profileB,
    baseUrl: hostB1.baseUrl,
    instanceId: hostB1.instanceId,
    privateKey,
    owner: { dataOwnerId: LOCAL_OWNER, ownerGeneration: 1 },
    pickDialog: async () => ({ canceled: false, filePaths: [targetParentB] }),
  });
  const targetB = await scheduleWorkspaceRestartNow(clientB1, 'bot-descendant-b');
  await clientB1.close();

  const restartB = await supervisorB.waitForRestart();
  assert.ok(restartB && restartB.ok === false, JSON.stringify(restartB));
  if (!restartB || restartB.ok) return;
  assert.match(restartB.error, /Old process tree still active/);
  assert.equal(supervisorB.currentHost(), null);
  const unsealedB = await supervisorB.store.listObserverReceipts(observerB1);
  assert.equal(unsealedB.length, 1);
  assert.equal(fs.existsSync(targetB), false);
  fs.rmSync(obsB, { force: true });
  assert.equal(await awaitFilePresent(doneB, 5_000), true);

  const profileC = dedicatedHostProfile(root, 'profile-gap');
  const targetParentC = path.join(root, 'ws-dest-gap');
  fs.mkdirSync(profileC, { recursive: true, mode: 0o700 });
  fs.mkdirSync(targetParentC, { recursive: true, mode: 0o700 });
  await prepareLocalProfileSession(profileC);

  const unavailableSupervisor = createHostMaintenanceSupervisor({
    profileDir: profileC,
    ownerId: LOCAL_OWNER,
    args: controlledChildArgs(),
    cwd: hostDir,
    env: buildIsolatedHostEnv(profileC),
    windowPublicKeySpki: spki,
    treeObserver: null,
  });
  t.after(() => unavailableSupervisor.dispose());
  await assert.rejects(() => unavailableSupervisor.startInitialHost(), /observer is unavailable/);

  const supervisorC = createHostMaintenanceSupervisor({
    profileDir: profileC,
    ownerId: LOCAL_OWNER,
    args: controlledChildArgs(),
    cwd: hostDir,
    env: buildIsolatedHostEnv(profileC),
    windowPublicKeySpki: spki,
    timeoutMs: 30_000,
  });
  t.after(() => supervisorC.dispose());

  const hostC1 = await supervisorC.startInitialHost();
  const currentC1 = supervisorC.currentHost()!;
  assert.ok(currentC1.helperPid && currentC1.helperPid > 0);
  await waitForRuntimeState(profileC, hostC1.instanceId, ['ready']);
  seedLocalBuddyWorkspace(profileC, LOCAL_OWNER, 'bot-gap');
  const clientC1 = await connectRealHostClient({
    t,
    profileDir: profileC,
    baseUrl: hostC1.baseUrl,
    instanceId: hostC1.instanceId,
    privateKey,
    owner: { dataOwnerId: LOCAL_OWNER, ownerGeneration: 1 },
    pickDialog: async () => ({ canceled: false, filePaths: [targetParentC] }),
  });
  const pickedC = await clientC1.invoke<{ selected: boolean; preview?: { grantId: string } }>(
    CH_WS_CHOOSE,
    ['bot-gap', false],
  );
  const schedC = await clientC1.invoke(CH_WS_SCHEDULE, [
    { botId: 'bot-gap', grantId: pickedC.body.result!.preview!.grantId, restartNow: false },
  ]);
  assert.equal(schedC.status, 200);
  await clientC1.close();

  process.kill(currentC1.helperPid!, 'SIGKILL');
  const restartGap = await supervisorC.restartCurrentHost();
  assert.equal(restartGap.ok, false, JSON.stringify(restartGap));
  const retainedGap = await supervisorC.store.listObserverReceipts(currentC1.observerId);
  assert.equal(retainedGap.length, 1);
  assertSlowFsPositiveDelay(t, 'continuous-tree-observation');
});

test('unreadable workspace journal retains handover receipt, retries same handover after restore, and forgets terminal without re-execution', { skip: needsObserver, timeout: 300_000 }, async (context) => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-host-ledger-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const profileDir = dedicatedHostProfile(root, 'profile');
  const targetParent = path.join(root, 'ws-dest-parent');
  const activityFile = path.join(root, 'maintenance-activity.json');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(targetParent, { recursive: true, mode: 0o700 });
  await prepareLocalProfileSession(profileDir);

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const supervisor = createHostMaintenanceSupervisor({
    profileDir,
    ownerId: LOCAL_OWNER,
    args: (generation) => (generation === 1 ? controlledChildArgs() : realMainArgs()),
    cwd: hostDir,
    env: buildIsolatedHostEnv(profileDir, { CINDY_TEST_MAINT_ACTIVITY_FILE: activityFile }),
    windowPublicKeySpki: spki,
    timeoutMs: 120_000,
  });
  t.after(() => supervisor.dispose());

  const host1 = await supervisor.startInitialHost();
  await waitForRuntimeState(profileDir, host1.instanceId, ['ready']);
  const botId = 'bot-ledger-retain';
  seedLocalBuddyWorkspace(profileDir, LOCAL_OWNER, botId);

  const client1 = await connectRealHostClient({
    t,
    profileDir,
    baseUrl: host1.baseUrl,
    instanceId: host1.instanceId,
    privateKey,
    owner: { dataOwnerId: LOCAL_OWNER, ownerGeneration: 1 },
    pickDialog: async () => ({ canceled: false, filePaths: [targetParent] }),
  });
  const picked = await client1.invoke<{ selected: boolean; preview?: { grantId: string; target: string } }>(
    CH_WS_CHOOSE,
    [botId, false],
  );
  assert.equal(picked.status, 200);
  const grantId = picked.body.result!.preview!.grantId;
  const expectedTarget = picked.body.result!.preview!.target;
  const scheduled = await client1.invoke<{ status: { phase: string }; relaunching: boolean }>(
    CH_WS_SCHEDULE,
    [{ botId, grantId, restartNow: false }],
  );
  assert.equal(scheduled.status, 200);
  assert.equal(scheduled.body.result?.status.phase, 'pending');

  const observer1 = supervisor.currentHost()!.observerId;
  for (const category of ['terminal', 'ghost', 'slot', 'remote'] as const) {
    for (const state of ['unknown', 'busy'] as const) {
      fs.writeFileSync(activityFile, JSON.stringify({ [category]: state }));
      const refused = await client1.invoke(CH_WS_RESTART, [botId]);
      const label = `${category}=${state}: ${JSON.stringify(refused.body)}`;
      assert.equal(refused.body.ok, false, label);
      assert.equal(refused.body.error?.code, 'PRECONDITION_FAILED', label);
      assert.match(refused.body.error?.message ?? '', /maintenance_scope_changed/, label);
      assert.equal(supervisor.isRestartInFlight(), false, label);
      assert.equal(supervisor.currentHost()?.instanceId, host1.instanceId, label);
      assert.equal((await supervisor.store.listObserverReceipts(observer1)).length, 1, label);
    }
  }
  fs.rmSync(activityFile);
  await client1.close();

  const before = await supervisor.store.listObserverReceipts(observer1);
  assert.equal(before.length, 1);
  const markerFiles = workspaceJournalFiles(profileDir);
  assert.equal(markerFiles.length, 1);
  const markerPath = markerFiles[0]!;
  const savedBytes = fs.readFileSync(markerPath);
  const savedMarker = JSON.parse(savedBytes.toString('utf8')) as { id: string; phase: string };
  assert.equal(savedMarker.id, before[0]!.receiptId);
  assert.equal(savedMarker.phase, 'pending');
  assert.equal(fs.existsSync(expectedTarget), false);

  let corruptResult;
  try {
    fs.writeFileSync(markerPath, '{');
    corruptResult = await supervisor.restartCurrentHost();
  } finally {
    fs.writeFileSync(markerPath, savedBytes);
  }
  assert.equal(corruptResult.ok, false, JSON.stringify(corruptResult));
  const afterCorrupt = await supervisor.store.listObserverReceipts(observer1);
  assert.equal(afterCorrupt.length, 1, 'Unreadable workspace journal must retain the handover receipt');
  assert.equal((JSON.parse(fs.readFileSync(markerPath, 'utf8')) as { phase: string }).phase, 'pending');

  const retried = await supervisor.restartCurrentHost();
  assert.equal(retried.ok, true, JSON.stringify(retried));
  if (!retried.ok) return;
  const ready2 = await waitForRuntimeState(profileDir, retried.instanceId, ['ready']);
  assert.equal(ready2.runtime?.state, 'ready');
  assert.equal(
    fs.readFileSync(path.join(expectedTarget, 'notes.txt'), 'utf8'),
    'real-host-workspace-data',
  );
  const observer2 = supervisor.currentHost()!.observerId;
  const postMoveMarker = path.join(expectedTarget, 'after-move-sentinel.txt');
  fs.writeFileSync(postMoveMarker, 'must-not-rerun', 'utf8');

  const third = await supervisor.restartCurrentHost();
  assert.equal(third.ok, true, JSON.stringify(third));
  if (!third.ok) return;
  const ready3 = await waitForRuntimeState(profileDir, third.instanceId, ['ready']);
  assert.equal(ready3.runtime?.state, 'ready');
  assert.equal((await supervisor.store.listObserverReceipts(observer2)).length, 0);
  assert.equal(fs.readFileSync(postMoveMarker, 'utf8'), 'must-not-rerun');
  assert.equal(
    fs.readFileSync(path.join(expectedTarget, 'notes.txt'), 'utf8'),
    'real-host-workspace-data',
  );
  assertSlowFsPositiveDelay(t, 'ledger-retain-and-retry');
});

test('supervised cold start rebinds a registered move that never got a controlled restart to the new Host and runs it exactly once, after next-start scheduling, a refused restart, or a Host crash', { skip: needsObserver, timeout: 600_000 }, async (context) => {
  for (const scenario of ['next-start', 'refused-restart', 'host-crash'] as const) {
    await context.test(scenario, async (sub) => {
      const t = lifoCleanup(sub);
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-host-cold-')));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const profileDir = dedicatedHostProfile(root, 'profile');
      const targetParent = path.join(root, 'ws-dest-parent');
      const activityFile = path.join(root, 'maintenance-activity.json');
      fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(targetParent, { recursive: true, mode: 0o700 });
      await prepareLocalProfileSession(profileDir);
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');

      const registrarSupervisor = createHostMaintenanceSupervisor({
        profileDir,
        ownerId: LOCAL_OWNER,
        args: controlledChildArgs(),
        cwd: hostDir,
        env: buildIsolatedHostEnv(profileDir, { CINDY_TEST_MAINT_ACTIVITY_FILE: activityFile }),
        windowPublicKeySpki: spki,
        timeoutMs: 120_000,
      });
      t.after(() => registrarSupervisor.dispose());
      const host1 = await registrarSupervisor.startInitialHost();
      await waitForRuntimeState(profileDir, host1.instanceId, ['ready']);
      const botId = `bot-cold-${scenario}`;
      const sourceWorkspace = seedLocalBuddyWorkspace(profileDir, LOCAL_OWNER, botId);
      const client = await connectRealHostClient({
        t,
        profileDir,
        baseUrl: host1.baseUrl,
        instanceId: host1.instanceId,
        privateKey,
        owner: { dataOwnerId: LOCAL_OWNER, ownerGeneration: 1 },
        pickDialog: async () => ({ canceled: false, filePaths: [targetParent] }),
      });
      const picked = await client.invoke<{ selected: boolean; preview?: { grantId: string; target: string } }>(
        CH_WS_CHOOSE,
        [botId, false],
      );
      assert.equal(picked.status, 200, JSON.stringify(picked.body));
      const expectedTarget = picked.body.result!.preview!.target;
      if (scenario === 'refused-restart') fs.writeFileSync(activityFile, JSON.stringify({ terminal: 'busy' }));
      const scheduled = await client.invoke<{ status: { phase: string } }>(CH_WS_SCHEDULE, [
        { botId, grantId: picked.body.result!.preview!.grantId, restartNow: scenario === 'refused-restart' },
      ]);
      t.diagnostic(`${scenario} schedule reply ${JSON.stringify({ status: scheduled.status, body: scheduled.body })}`);
      assert.equal(registrarSupervisor.isRestartInFlight(), false);
      assert.equal(registrarSupervisor.currentHost()?.instanceId, host1.instanceId);
      const [markerPath] = workspaceJournalFiles(profileDir);
      assert.ok(markerPath);
      const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as { phase: string; processToken: string };
      assert.equal(marker.phase, 'pending');
      assert.match(marker.processToken, /^maintenance-v1:/);
      await client.close();

      if (scenario === 'host-crash') {
        const crashedPid = registrarSupervisor.currentHost()!.pid;
        process.kill(crashedPid, 'SIGKILL');
        assert.equal(await awaitCondition(() => {
          try {
            process.kill(crashedPid, 0);
            return false;
          } catch {
            return true;
          }
        }), true);
      }
      await registrarSupervisor.dispose();
      fs.rmSync(activityFile, { force: true });
      assert.equal((JSON.parse(fs.readFileSync(markerPath, 'utf8')) as { phase: string }).phase, 'pending');
      assert.equal(fs.existsSync(expectedTarget), false);

      async function coldStart() {
        const retired: Array<{ receipt: string; exit: string }> = [];
        const recovered: Array<{ receipt: string; exit: string }> = [];
        const supervisor = createHostMaintenanceSupervisor({
          profileDir,
          ownerId: LOCAL_OWNER,
          args: realMainArgs(),
          cwd: hostDir,
          env: buildIsolatedHostEnv(profileDir),
          windowPublicKeySpki: spki,
          timeoutMs: 120_000,
          onEvent(event) {
            if (event.type === 'leftover-receipts-retired') retired.push(...(event.receipts as typeof retired));
            if (event.type === 'leftover-receipts-recovered') recovered.push(...(event.receipts as typeof recovered));
          },
        });
        t.after(() => supervisor.dispose());
        const host = await supervisor.startInitialHost();
        const status = await waitForRuntimeState(profileDir, host.instanceId, ['ready', 'error']);
        return { supervisor, status, retired, recovered };
      }

      const second = await coldStart();
      assert.equal(second.status.runtime?.state, 'ready', JSON.stringify(second.status.runtime));
      t.diagnostic(`${scenario} recovered ${JSON.stringify(second.recovered.map(entry => entry.exit))}`);
      assert.deepEqual(second.recovered.map(entry => entry.exit), ['observed']);
      assert.deepEqual(second.retired, []);
      assert.deepEqual(Object.keys(second.recovered[0]!).sort(), ['exit', 'receipt']);
      assert.equal((JSON.parse(fs.readFileSync(markerPath, 'utf8')) as { phase: string }).phase, 'completed');
      assert.equal(fs.readFileSync(path.join(expectedTarget, 'notes.txt'), 'utf8'), 'real-host-workspace-data');
      assert.equal(fs.lstatSync(sourceWorkspace).isSymbolicLink(), true);
      fs.writeFileSync(path.join(expectedTarget, 'after-move.txt'), 'kept', 'utf8');
      const settled = fs.readFileSync(markerPath);
      await second.supervisor.dispose();

      const third = await coldStart();
      assert.equal(third.status.runtime?.state, 'ready', JSON.stringify(third.status.runtime));
      assert.deepEqual(fs.readFileSync(markerPath), settled);
      assert.equal(fs.readFileSync(path.join(expectedTarget, 'after-move.txt'), 'utf8'), 'kept');
      assert.deepEqual(third.recovered, []);
      assert.deepEqual(third.retired.map(entry => entry.exit), ['observed']);
      await third.supervisor.dispose();
    });
  }
});

test('a cold start holds a crashed registration while a surviving descendant may still write the source, keeps controlled restarts working meanwhile, and recovers it with that write after a full reboot', { skip: needsObserver, timeout: 300_000 }, async (context) => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-host-survivor-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profileDir = dedicatedHostProfile(root, 'profile');
  const targetParent = path.join(root, 'ws-dest-parent');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(targetParent, { recursive: true, mode: 0o700 });
  await prepareLocalProfileSession(profileDir);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const botId = 'bot-cold-survivor';
  const sourceWorkspace = path.join(ownerScopedPath(profileDir, LOCAL_OWNER), 'bots', botId, 'workspace');
  const observationPath = path.join(root, 'survivor.json');
  const challengePath = path.join(root, 'survivor-challenge');
  const donePath = path.join(root, 'survivor-done');
  const probe = writeEarlyDescendantProbe({
    root,
    observationPath,
    challengePath,
    answerPath: path.join(sourceWorkspace, 'late-write.json'),
    donePath,
    lifetimeMs: 240_000,
  });
  t.after(async () => {
    fs.rmSync(observationPath, { force: true });
    await awaitFilePresent(donePath, 5_000);
  });
  const firstBoot = { machineId: 'survivor-machine', bootId: 'os-boot:first' };

  const registrarSupervisor = createHostMaintenanceSupervisor({
    profileDir,
    ownerId: LOCAL_OWNER,
    args: (generation) =>
      generation === 1
        ? [...controlledChildArgs().slice(0, -1), '--import', esmImportSpecifier(probe), controlledDrainChild]
        : controlledChildArgs(),
    cwd: hostDir,
    env: buildIsolatedHostEnv(profileDir),
    machine: firstBoot,
    windowPublicKeySpki: spki,
    timeoutMs: 120_000,
    maintenanceExitTimeoutMs: 3_000,
  });
  t.after(() => registrarSupervisor.dispose());
  const host1 = await registrarSupervisor.startInitialHost();
  await waitForRuntimeState(profileDir, host1.instanceId, ['ready']);
  assert.equal(seedLocalBuddyWorkspace(profileDir, LOCAL_OWNER, botId), sourceWorkspace);
  assert.equal(await awaitFilePresent(observationPath, 10_000), true);
  const survivor = JSON.parse(fs.readFileSync(observationPath, 'utf8')) as { parent: number; pid: number };
  assert.equal(survivor.parent, host1.pid);
  const client = await connectRealHostClient({
    t,
    profileDir,
    baseUrl: host1.baseUrl,
    instanceId: host1.instanceId,
    privateKey,
    owner: { dataOwnerId: LOCAL_OWNER, ownerGeneration: 1 },
    pickDialog: async () => ({ canceled: false, filePaths: [targetParent] }),
  });
  const picked = await client.invoke<{ selected: boolean; preview?: { grantId: string; target: string } }>(
    CH_WS_CHOOSE,
    [botId, false],
  );
  assert.equal(picked.status, 200, JSON.stringify(picked.body));
  const expectedTarget = picked.body.result!.preview!.target;
  const scheduled = await client.invoke<{ status: { phase: string } }>(CH_WS_SCHEDULE, [
    { botId, grantId: picked.body.result!.preview!.grantId, restartNow: false },
  ]);
  assert.equal(scheduled.status, 200, JSON.stringify(scheduled.body));
  const [markerPath] = workspaceJournalFiles(profileDir);
  assert.ok(markerPath);
  await client.close();
  process.kill(host1.pid, 'SIGKILL');
  assert.equal(await awaitCondition(() => {
    try {
      process.kill(host1.pid, 0);
      return false;
    } catch {
      return true;
    }
  }), true);
  await registrarSupervisor.dispose();
  process.kill(survivor.pid, 0);
  const markerBytes = fs.readFileSync(markerPath);
  assert.equal((JSON.parse(markerBytes.toString('utf8')) as { phase: string }).phase, 'pending');

  async function coldStart(machine: { machineId: string; bootId: string; bootStartedAtMs?: number }) {
    const retired: Array<{ receipt: string; exit: string }> = [];
    const recovered: Array<{ receipt: string; exit: string }> = [];
    const held: Array<{ receipt: string; exit: string }> = [];
    const supervisor = createHostMaintenanceSupervisor({
      profileDir,
      ownerId: LOCAL_OWNER,
      args: realMainArgs(),
      cwd: hostDir,
      env: buildIsolatedHostEnv(profileDir),
      machine,
      windowPublicKeySpki: spki,
      timeoutMs: 120_000,
      onEvent(event) {
        if (event.type === 'leftover-receipts-retired') retired.push(...(event.receipts as typeof retired));
        if (event.type === 'leftover-receipts-recovered') recovered.push(...(event.receipts as typeof recovered));
        if (event.type === 'leftover-receipts-held') held.push(...(event.receipts as typeof held));
      },
    });
    t.after(() => supervisor.dispose());
    const host = await supervisor.startInitialHost();
    const status = await waitForRuntimeState(profileDir, host.instanceId, ['ready', 'error']);
    return { supervisor, status, retired, recovered, held };
  }

  const sameBoot = await coldStart(firstBoot);
  assert.equal(sameBoot.status.runtime?.state, 'ready', JSON.stringify(sameBoot.status.runtime));
  assert.deepEqual([sameBoot.retired, sameBoot.recovered], [[], []]);
  assert.deepEqual(sameBoot.held.map(entry => entry.exit), ['pending']);
  assert.deepEqual(fs.readFileSync(markerPath), markerBytes);
  assert.equal(fs.existsSync(expectedTarget), false);
  const nonce = randomUUID();
  fs.writeFileSync(challengePath, nonce);
  const lateWrite = path.join(sourceWorkspace, 'late-write.json');
  assert.equal(await awaitFilePresent(lateWrite, 10_000), true);
  assert.equal(fs.lstatSync(sourceWorkspace).isDirectory(), true);
  const restarted = await sameBoot.supervisor.restartCurrentHost();
  assert.equal(restarted.ok, true, JSON.stringify(restarted));
  if (!restarted.ok) return;
  const restartedStatus = await waitForRuntimeState(profileDir, restarted.instanceId, ['ready', 'error']);
  assert.equal(restartedStatus.runtime?.state, 'ready', JSON.stringify(restartedStatus.runtime));
  assert.deepEqual(fs.readFileSync(markerPath), markerBytes);
  assert.equal(fs.existsSync(expectedTarget), false);
  await sameBoot.supervisor.dispose();

  fs.rmSync(observationPath, { force: true });
  assert.equal(await awaitFilePresent(donePath, 10_000), true);
  const rebooted = { ...firstBoot, bootId: 'os-boot:second', bootStartedAtMs: Date.now() };
  const afterReboot = await coldStart(rebooted);
  assert.equal(afterReboot.status.runtime?.state, 'ready', JSON.stringify(afterReboot.status.runtime));
  assert.deepEqual(afterReboot.recovered.map(entry => entry.exit), ['full-boot']);
  assert.deepEqual([afterReboot.retired, afterReboot.held], [[], []]);
  assert.equal((JSON.parse(fs.readFileSync(markerPath, 'utf8')) as { phase: string }).phase, 'completed');
  assert.equal(fs.readFileSync(path.join(expectedTarget, 'notes.txt'), 'utf8'), 'real-host-workspace-data');
  assert.equal((JSON.parse(fs.readFileSync(path.join(expectedTarget, 'late-write.json'), 'utf8')) as { nonce: string }).nonce, nonce);
  assert.equal(fs.lstatSync(sourceWorkspace).isSymbolicLink(), true);
  const settled = fs.readFileSync(markerPath);
  await afterReboot.supervisor.dispose();

  const again = await coldStart(rebooted);
  assert.equal(again.status.runtime?.state, 'ready', JSON.stringify(again.status.runtime));
  assert.deepEqual(again.retired.map(entry => entry.exit), ['observed']);
  assert.deepEqual([again.recovered, again.held], [[], []]);
  assert.deepEqual(fs.readFileSync(markerPath), settled);
  await again.supervisor.dispose();
});

test('a supervised cold start beside an orphaned Host that still holds the profile lease neither retires its pending record nor becomes a second writer', { skip: needsObserver, timeout: 300_000 }, async (context) => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-host-orphan-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profileDir = dedicatedHostProfile(root, 'profile');
  const targetParent = path.join(root, 'ws-dest-parent');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(targetParent, { recursive: true, mode: 0o700 });
  await prepareLocalProfileSession(profileDir);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');

  const orphanSupervisor = createHostMaintenanceSupervisor({
    profileDir,
    ownerId: LOCAL_OWNER,
    args: controlledChildArgs(),
    cwd: hostDir,
    env: buildIsolatedHostEnv(profileDir),
    windowPublicKeySpki: spki,
    timeoutMs: 120_000,
  });
  t.after(() => orphanSupervisor.dispose());
  const orphan = await orphanSupervisor.startInitialHost();
  await waitForRuntimeState(profileDir, orphan.instanceId, ['ready']);
  const botId = 'bot-orphan-lease';
  const sourceWorkspace = seedLocalBuddyWorkspace(profileDir, LOCAL_OWNER, botId);
  const client = await connectRealHostClient({
    t,
    profileDir,
    baseUrl: orphan.baseUrl,
    instanceId: orphan.instanceId,
    privateKey,
    owner: { dataOwnerId: LOCAL_OWNER, ownerGeneration: 1 },
    pickDialog: async () => ({ canceled: false, filePaths: [targetParent] }),
  });
  const picked = await client.invoke<{ selected: boolean; preview?: { grantId: string; target: string } }>(
    CH_WS_CHOOSE,
    [botId, false],
  );
  assert.equal(picked.status, 200, JSON.stringify(picked.body));
  const expectedTarget = picked.body.result!.preview!.target;
  const scheduled = await client.invoke(CH_WS_SCHEDULE, [
    { botId, grantId: picked.body.result!.preview!.grantId, restartNow: false },
  ]);
  assert.equal(scheduled.status, 200, JSON.stringify(scheduled.body));
  await client.close();
  const observer = orphanSupervisor.currentHost()!.observerId;
  const leftover = await orphanSupervisor.store.listObserverReceipts(observer);
  assert.equal(leftover.length, 1);
  const [markerPath] = workspaceJournalFiles(profileDir);
  assert.ok(markerPath);
  const markerBytes = fs.readFileSync(markerPath);
  const ledgerPath = path.join(orphanSupervisor.evidenceDir, 'maintenance-generations.json');
  const ledgerBytes = fs.readFileSync(ledgerPath);

  const retired: unknown[] = [];
  const coldSupervisor = createHostMaintenanceSupervisor({
    profileDir,
    ownerId: LOCAL_OWNER,
    args: realMainArgs(),
    cwd: hostDir,
    env: buildIsolatedHostEnv(profileDir),
    windowPublicKeySpki: spki,
    timeoutMs: 60_000,
    onEvent(event) {
      if (event.type === 'leftover-receipts-retired') retired.push(event);
    },
  });
  t.after(() => coldSupervisor.dispose());
  const attempt = await coldSupervisor.startInitialHost().then(
    host => ({ ok: true as const, host }),
    (error: unknown) => ({ ok: false as const, error: String(error) }),
  );
  t.diagnostic(`cold start beside orphan: ${JSON.stringify(attempt)}`);
  assert.equal(attempt.ok, false, JSON.stringify(attempt));
  assert.deepEqual(retired, []);
  assert.equal(readHostEndpoint(profileDir)?.instanceId, orphan.instanceId);
  assert.equal(coldSupervisor.currentHost(), null);
  assert.deepEqual(fs.readFileSync(markerPath), markerBytes);
  assert.deepEqual(fs.readFileSync(ledgerPath), ledgerBytes);
  assert.equal(fs.existsSync(expectedTarget), false);
  assert.equal(fs.lstatSync(sourceWorkspace).isDirectory(), true);
  assert.equal((JSON.parse(markerBytes.toString('utf8')) as { phase: string }).phase, 'pending');
  await coldSupervisor.dispose();
  assert.equal(readHostEndpoint(profileDir)?.instanceId, orphan.instanceId);
});
