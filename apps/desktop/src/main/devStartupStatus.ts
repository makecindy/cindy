import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CindyRegion } from '@cindy/maker-shared/brand-identity';
import type { DevProfileKind } from './devCliFlags.js';
import type { DesktopRuntimeKind } from './hostDelegationEnv.js';
import { withLocalProfileMigrationStartupBarrier } from './localProfileDataMigration.js';
import { atomicWriteFileSync } from './utils/atomicWriteFile.js';
import {
  readDesktopProcessIdentity,
  type DesktopProcessIdentity,
} from './desktopProcessIdentity.js';

export type DesktopDevMode = 'remote' | 'local' | 'unknown';
export type DesktopDevInstanceState = 'starting' | 'ready' | 'failed';

export interface DesktopDevInstanceRecord {
  schemaVersion: 1;
  worktreeLeaseProtocol?: 1;
  writerAdmissionProtocol?: 1;
  quitRequestProtocol?: 1;
  instanceId: string;
  pid: number;
  rendererPid?: number;
  startedAtMs: number;
  processIdentity?: DesktopProcessIdentity;
  updatedAtMs: number;
  rootDir: string;
  commit: string | null;
  mode: DesktopDevMode;
  region: CindyRegion;
  passive: boolean;
  isolated: boolean;
  isolationIntent?: boolean;
  profileKind?: DevProfileKind;
  runtime?: DesktopRuntimeKind;
  userDataDir: string;
  state: DesktopDevInstanceState;
  failure?: {
    code: string;
    message: string;
    detail?: Record<string, unknown>;
  };
}

export interface BeginDesktopDevInstanceOptions {
  userDataDir: string;
  dbFilePrefix: string;
  rootDir: string;
  commit?: string | null;
  mode?: DesktopDevMode;
  region?: CindyRegion;
  passive: boolean;
  isolated: boolean;
  isolationIntent?: boolean;
  profileKind?: DevProfileKind;
  runtime?: DesktopRuntimeKind;
  pid?: number;
  startedAtMs?: number;
  instanceId?: string;
}

let trackedInstance: { filePath: string; record: DesktopDevInstanceRecord } | null = null;
export function registeredDesktopClientId(): string | undefined {
  return trackedInstance?.record.runtime === 'client' ? trackedInstance.record.instanceId : undefined;
}

let mainWindowReady = false;
let applicationReady = false;
let startupSettled = false;
let startupResult: boolean | undefined;
const startupResultListeners = new Set<(ready: boolean) => void>();
export function observeDesktopStartupResult(listener: (ready: boolean) => void): () => void {
  if (startupResult !== undefined) listener(startupResult);
  else startupResultListeners.add(listener);
  return () => startupResultListeners.delete(listener);
}
function publishDesktopStartupResult(ready: boolean): void {
  startupResult = ready;
  for (const listener of startupResultListeners) {
    try {
      listener(ready);
    } catch {
    }
  }
  startupResultListeners.clear();
}

function atomicWriteJson(filePath: string, value: unknown): void {
  atomicWriteFileSync(filePath, `${JSON.stringify(value)}\n`);
}

function readJson(filePath: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function updateExternalStartupStatus(
  state: 'window-ready' | 'ready' | 'failed',
  detail: Record<string, unknown>,
): void {
  const statusPath = process.env.XDT_DESKTOP_DEV_STARTUP_STATUS_FILE;
  if (!statusPath) return;

  try {
    const currentState = readJson(statusPath)?.state;
    const canTransition =
      state === 'window-ready'
        ? currentState === 'pending'
        : currentState === 'pending' || currentState === 'window-ready';
    if (!canTransition) return;
    atomicWriteJson(statusPath, { state, pid: process.pid, at: Date.now(), ...detail });
  } catch {
  }
}

function updateTrackedInstance(
  state: DesktopDevInstanceState,
  failure?: DesktopDevInstanceRecord['failure'],
): void {
  if (!trackedInstance) return;
  const record: DesktopDevInstanceRecord = {
    ...trackedInstance.record,
    state,
    updatedAtMs: Date.now(),
    ...(failure ? { failure } : {}),
  };
  try {
    atomicWriteJson(trackedInstance.filePath, record);
    trackedInstance.record = record;
  } catch {
  }
}

export async function beginDesktopDevInstance(
  options: BeginDesktopDevInstanceOptions,
): Promise<() => void> {
  mainWindowReady = false;
  applicationReady = false;
  startupSettled = false;
  startupResult = undefined;
  const pid = options.pid ?? process.pid;
  const startedAtMs = options.startedAtMs ?? Date.now();
  const record: DesktopDevInstanceRecord = {
    schemaVersion: 1,
    worktreeLeaseProtocol: 1,
    writerAdmissionProtocol: 1,
    instanceId: options.instanceId ?? randomUUID(),
    pid,
    startedAtMs,
    updatedAtMs: startedAtMs,
    rootDir: path.resolve(options.rootDir),
    commit: options.commit ?? null,
    mode: options.mode ?? 'unknown',
    region: options.region ?? 'global',
    passive: options.passive,
    isolated: options.isolated,
    ...(options.isolationIntent !== undefined ? { isolationIntent: options.isolationIntent } : {}),
    ...(options.profileKind !== undefined ? { profileKind: options.profileKind } : {}),
    ...(options.runtime !== undefined ? { runtime: options.runtime } : {}),
    userDataDir: path.resolve(options.userDataDir),
    state: 'starting',
  };
  const filePath = path.join(record.userDataDir, '.dev-instances', `${pid}.json`);

  try {
    await withLocalProfileMigrationStartupBarrier(record.userDataDir, options.dbFilePrefix, () => {
      atomicWriteJson(filePath, record);
      trackedInstance = { filePath, record };
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    markDesktopDevStartupFailed('INSTANCE_REGISTRATION_FAILED', message, {
      phase: 'instance-registration',
    });
    throw error;
  }

  void readDesktopProcessIdentity(pid)
    .then((identity) => {
      const current = trackedInstance;
      if (!identity || current?.record.instanceId !== record.instanceId) return;
      if (readJson(filePath)?.instanceId !== record.instanceId) return;
      const updated = { ...current.record, processIdentity: identity };
      atomicWriteJson(filePath, updated);
      trackedInstance = { filePath, record: updated };
    })
    .catch(() => {
    });

  return () => {
    if (trackedInstance?.record.instanceId === record.instanceId) trackedInstance = null;
    try {
      if (readJson(filePath)?.instanceId === record.instanceId) {
        fs.rmSync(filePath, { force: true });
      }
    } catch {
    }
  };
}

function settleDesktopDevReadyIfPossible(): void {
  if (startupSettled || !mainWindowReady || !applicationReady) return;
  startupSettled = true;
  updateTrackedInstance('ready');
  updateExternalStartupStatus('ready', {
    instance: trackedInstance?.record ?? null,
  });
  publishDesktopStartupResult(true);
}

export function enableDesktopDevQuitRequests(quit: () => void): () => void {
  const instance = trackedInstance;
  if (!instance) return () => {};
  const { record, filePath } = instance;
  const requestPath = path.join(path.dirname(filePath), `${record.pid}-${record.instanceId}.quit`);
  let consumed = false;
  const check = () => {
    if (consumed || trackedInstance?.record.instanceId !== record.instanceId) return;
    const request = readJson(requestPath);
    if (request?.action !== 'quit' || request.instanceId !== record.instanceId || request.pid !== record.pid
      || typeof request.expiresAt !== 'number' || request.expiresAt < Date.now()
      || request.expiresAt > Date.now() + 30_000) return;
    consumed = true;
    quit();
  };
  fs.watchFile(requestPath, { persistent: false, interval: 250 }, check);
  instance.record = { ...instance.record, quitRequestProtocol: 1 };
  updateTrackedInstance(instance.record.state);
  return () => {
    consumed = true;
    fs.unwatchFile(requestPath, check);
    try { fs.rmSync(requestPath, { force: true }); } catch { }
  };
}

export function markDesktopDevWindowReady(rendererPid?: number): void {
  if (startupSettled) return;
  if (trackedInstance && Number.isSafeInteger(rendererPid) && rendererPid! > 0) {
    trackedInstance.record = { ...trackedInstance.record, rendererPid };
  }
  mainWindowReady = true;
  updateExternalStartupStatus('window-ready', {
    instance: trackedInstance?.record ?? null,
  });
  settleDesktopDevReadyIfPossible();
}

export function markDesktopDevReady(): void {
  if (startupSettled) return;
  applicationReady = true;
  settleDesktopDevReadyIfPossible();
}

type DesktopDevAuthState = {
  isAuthenticated: boolean;
  user: unknown | null;
};

export function recordDesktopDevAuthStartupResult(
  initialState: DesktopDevAuthState,
  pendingCompletion: Promise<DesktopDevAuthState> | null,
  readCurrentState: () => DesktopDevAuthState,
): void {
  if (initialState.isAuthenticated && initialState.user !== null) return;
  if (pendingCompletion === null) {
    markDesktopDevReady();
    return;
  }

  void pendingCompletion.then(
    () => {
      const currentState = readCurrentState();
      if (!currentState.isAuthenticated || currentState.user === null) markDesktopDevReady();
    },
    (err) => {
      markDesktopDevStartupFailed(
        'AUTH_INIT_FAILED',
        err instanceof Error ? err.message : String(err),
        { phase: 'auth:initialize:late' },
      );
    },
  );
}

export function recordDesktopDevLocalDbStartupResult(result: {
  ready: boolean;
  error?: { code: string; message: string };
}): void {
  if (result.ready) {
    markDesktopDevReady();
  } else if (result.error) {
    markDesktopDevStartupFailed(result.error.code, result.error.message, {
      phase: 'local-db:ensure-ready',
    });
  }
}

export function markDesktopDevStartupFailed(
  code: string,
  message: string,
  detail?: Record<string, unknown>,
): void {
  if (startupSettled) return;
  startupSettled = true;
  const failure = { code, message, ...(detail ? { detail } : {}) };
  updateTrackedInstance('failed', failure);
  updateExternalStartupStatus('failed', { code, message, ...(detail ? { detail } : {}) });
  publishDesktopStartupResult(false);
}
