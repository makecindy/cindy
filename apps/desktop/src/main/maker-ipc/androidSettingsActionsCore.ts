import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { captureDirectory, stageLocalFiles } from '../cindy-files/localFileActionsCore.js';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { AndroidAdbPreparationState, AndroidMcpErrorCode, AndroidStatusSummary } from '@cindy/mcps';
import type { AndroidAutomationSettings } from '../savedSettingsProjections.js';
import type { OverrideSettingsState } from '../maker-host/override-settings-file.js';
import { throwIpcError } from '../utils/ipcValidate.js';

type AndroidStatusToolResult =
  | { ok: true; data: AndroidStatusSummary }
  | {
      ok: false;
      errorCode: AndroidMcpErrorCode;
      message: string;
      data?: Record<string, unknown>;
    };

export interface AndroidAutomationHandlerDeps {
  getStatusSummary(): Promise<AndroidStatusToolResult>;
  getSettingsState(): OverrideSettingsState<AndroidAutomationSettings>;
  setDefaultDeviceSerial(serial: string | null): AndroidAutomationSettings | Promise<AndroidAutomationSettings>;
  setAdbPathOverride(path: string | null): AndroidAutomationSettings | Promise<AndroidAutomationSettings>;
  prepareAdb(): Promise<AndroidAdbPreparationState>;
}

function failedAndroidStatus(
  result: Extract<AndroidStatusToolResult, { ok: false }>,
): AndroidStatusSummary {
  const data = result.data ?? {};
  return {
    adb_available: false,
    adb_path: null,
    adb_path_source: typeof data.adb_path_source === 'string'
      ? data.adb_path_source as AndroidStatusSummary['adb_path_source']
      : null,
    version: null,
    devices: [],
    default_device_serial: null,
    configured_default_device_serial: typeof data.configured_default_device_serial === 'string'
      ? data.configured_default_device_serial
      : null,
    issue: result.errorCode,
    error: result.message,
    ...(data.adb_preparation && typeof data.adb_preparation === 'object'
      ? { adb_preparation: data.adb_preparation as AndroidAdbPreparationState }
      : {}),
  };
}

export function normalizeAndroidStatusResult(
  result: AndroidStatusToolResult,
): AndroidStatusSummary {
  return result.ok ? result.data : failedAndroidStatus(result);
}

function readNullableStringField(payload: unknown, key: string): string | null {
  if (!payload || typeof payload !== 'object') {
    throwIpcError('INVALID_PARAMS', 'payload must be an object');
  }
  const value = (payload as Record<string, unknown>)[key];
  if (value === null) return null;
  if (typeof value === 'string') return value.trim() || null;
  throwIpcError('INVALID_PARAMS', `${key} must be a string or null`);
}

export interface AndroidActionLease {
  committed?(): void;
  assertCurrent(): void;
  assertDelivery(): void;
}

const admission = new AsyncLocalStorage<AndroidActionLease>();
export const currentAndroidLease = () => admission.getStore();
export const assertAndroidDispatch = () => admission.getStore()?.assertCurrent();

export function createAndroidSettingsActions(deps: AndroidAutomationHandlerDeps) {
  async function run<T>(lease: AndroidActionLease, perform: () => Promise<T>) {
    lease.assertCurrent();
    let committed = false;
    const value = await admission.run({ ...lease, committed() { committed = true; lease.committed?.(); } }, perform);
    if (committed) lease.assertDelivery();
    else lease.assertCurrent();
    return value;
  }
  return {
    status: (lease: AndroidActionLease) => run(lease, async () => normalizeAndroidStatusResult(await deps.getStatusSummary())),
    prepare: (lease: AndroidActionLease) => run(lease, () => deps.prepareAdb()),
    configure(capture: () => AndroidActionLease, field: 'defaultDeviceSerial' | 'adbPathOverride', payload: unknown) {
      const value = readNullableStringField(payload, field);
      const lease = capture();
      return run(lease, async () => {
        if (field === 'defaultDeviceSerial') await deps.setDefaultDeviceSerial(value);
        else await deps.setAdbPathOverride(value);
        admission.getStore()?.committed?.();
        lease.assertDelivery();
        return deps.getSettingsState();
      });
    },
  };
}

export async function publishAndroidTools(input: {
  root: string; executable: string;
  unpack(write: (relative: string, bytes: Buffer) => void): Promise<void>;
  validate(candidate: string): Promise<void>;
  check(): void;
}) {
  const parent = captureDirectory(path.dirname(input.root));
  const check = () => { input.check(); parent.check(); };
  check();
  fs.mkdirSync(parent.physical, { recursive: true, mode: 0o700 });
  const stage = stageLocalFiles(parent.physical, '.adb-install-');
  try {
    await input.unpack((name, bytes) => { check(); stage.write(name, bytes, 0o755); });
    check();
    const candidate = path.join(stage.root, 'platform-tools', input.executable);
    const identity = fs.lstatSync(candidate, { bigint: true });
    if (!identity.isFile() || identity.nlink !== 1n) throw new Error('Invalid adb candidate');
    await input.validate(candidate);
    check();
    stage.verifyContents();
    const validated = fs.lstatSync(candidate, { bigint: true });
    if (validated.ino !== identity.ino || validated.dev !== identity.dev || validated.ctimeNs !== identity.ctimeNs)
      throw new Error('Android tool changed during validation');
    const previous = fs.lstatSync(input.root, { bigint: true, throwIfNoEntry: false });
    const backup = path.join(parent.physical, '.adb-previous-' + randomUUID());
    if (previous) {
      if (!previous.isDirectory()) throw new Error('Invalid previous Android installation');
      fs.renameSync(input.root, backup);
    }
    try { fs.renameSync(stage.root, input.root); }
    catch (error) {
      if (previous && !fs.existsSync(input.root)) fs.renameSync(backup, input.root);
      throw error;
    }
    admission.getStore()?.committed?.();
  } finally { stage.cleanup(); }
}

export async function withAndroidInstallLock<T>(lockPath: string, check: () => void, operation: () => Promise<T>) {
  check();
  return withCrossProcessLock(lockPath, { label: 'android-platform-tools', waitMs: 90_000, beforeAttempt: check }, status => {
    if (!status.held) throw new Error('Android installation is busy');
    check();
    return operation();
  });
}
