import { isCurrentPluginInteraction, runImmediatePluginInteraction } from './pluginInteractionCommandsCore.js';
import { isDeepStrictEqual } from 'node:util';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  getActiveAttachedClientData,
  isIsolatedClientWriteTarget,
  isSameOrDescendantPath,
  resolveAttachedServiceProfile,
} from '../attachedClientDataCore.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { PluginUsageIdentity } from '../../shared/pluginUsage.js';
import { ghostInstallApprovalToken, type GhostInstallApproval } from '../../shared/ghost.js';
import { deliveryNamespaceFields } from '../../shared/pluginIdentity.js';

export function libraryDirectoryStamp(dir: string): string {
  try {
    const stat = lstatSync(dir, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.ino === 0n)
      throwIpcError('PRECONDITION_FAILED', 'Library directory changed');
    return JSON.stringify([realpathSync.native(dir), String(stat.dev), String(stat.ino)]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return JSON.stringify([dir, null]);
    throw error;
  }
}

function physicalDirectoryStamp(dir: string): string {
  try {
    const stat = statSync(dir, { bigint: true });
    if (!stat.isDirectory() || stat.ino === 0n) throwIpcError('PRECONDITION_FAILED', 'Library directory changed');
    return JSON.stringify([realpathSync.native(dir), String(stat.dev), String(stat.ino)]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return JSON.stringify([dir, null]);
    throw error;
  }
}

function verifyRealManagedDirectory(dir: string): void {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(dir, { bigint: true });
  } catch {
    throwIpcError('PRECONDITION_FAILED', 'Library directory changed');
  }
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.ino === 0n || realpathSync.native(dir) !== dir) {
    throwIpcError('PRECONDITION_FAILED', 'Library directory changed');
  }
}

export function captureLibraryPickManagedRoots(readUserDataDir: () => string): {
  getManagedRoots(): string[];
  assertCurrent(): void;
} {
  const resolveRoots = () => {
    const userData = readUserDataDir();
    if (typeof userData !== 'string' || userData.length === 0 || !path.isAbsolute(userData)) {
      throwIpcError('PRECONDITION_FAILED', 'Library directory changed');
    }
    const layout = getActiveAttachedClientData();
    if (!layout) return { layout: null, roots: [userData] };
    const businessRoot = resolveAttachedServiceProfile(userData);
    verifyRealManagedDirectory(businessRoot);
    verifyRealManagedDirectory(layout.root);
    if (
      isSameOrDescendantPath(businessRoot, layout.root)
      || isSameOrDescendantPath(layout.root, businessRoot)
      || !isIsolatedClientWriteTarget(userData, layout)
    ) {
      throwIpcError('PRECONDITION_FAILED', 'Library directory changed');
    }
    const roots = [businessRoot, layout.root];
    if (!roots.includes(userData)) roots.push(userData);
    return { layout, roots };
  };
  const initial = resolveRoots();
  const stampRoot = initial.layout ? libraryDirectoryStamp : physicalDirectoryStamp;
  const initialStamps = initial.roots.map(stampRoot);
  const assertCurrent = () => {
    const current = resolveRoots();
    if (
      current.layout !== initial.layout
      || !isDeepStrictEqual(current.roots, initial.roots)
      || !isDeepStrictEqual(current.roots.map(stampRoot), initialStamps)
    ) {
      throwIpcError('PRECONDITION_FAILED', 'Library directory changed');
    }
  };
  return {
    assertCurrent,
    getManagedRoots() {
      assertCurrent();
      return [...initial.roots];
    },
  };
}

export async function readBoundPluginUsage<T>(input: {
  assertCurrent(): void;
  lock(run: () => Promise<T>): Promise<T>;
  identity(): PluginUsageIdentity | null;
  capture(ghostId: string, revision: string): { identity: PluginUsageIdentity; subjectId: string; historyGeneration: number } | null;
  bind(identity: PluginUsageIdentity, assertCurrent: () => void): Promise<unknown>;
  summary(subjectId: string): Promise<T>;
}) {
  input.assertCurrent();
  const original = input.identity();
  if (!original) throwIpcError('NOT_FOUND', 'Plugin usage identity unavailable');
  const check = () => {
    input.assertCurrent();
    const next = input.identity();
    if (next?.ghostId !== original.ghostId || next.revision !== original.revision || next.stableKey !== original.stableKey)
      throwIpcError('PRECONDITION_FAILED', 'Plugin usage identity changed');
  };
  return input.lock(async () => {
    check();
    let handle = input.capture(original.ghostId, original.revision);
    if (!handle || handle.identity.stableKey !== original.stableKey) {
      await input.bind(original, check);
      check();
      handle = input.capture(original.ghostId, original.revision);
    }
    if (!handle || handle.identity.stableKey !== original.stableKey)
      throwIpcError('PRECONDITION_FAILED', 'Plugin usage unavailable');
    const result = await input.summary(handle.subjectId);
    check();
    const current = input.capture(original.ghostId, original.revision);
    if (current?.subjectId !== handle.subjectId || current.historyGeneration !== handle.historyGeneration ||
        current.identity.stableKey !== original.stableKey)
      throwIpcError('PRECONDITION_FAILED', 'Plugin usage binding changed');
    return result;
  });
}

export async function captureLibrarySelection<T>(readBinding: () => Promise<T>, rootFor: (record: T) => string, check: () => void) {
  check();
  const record = await readBinding();
  check();
  const root = rootFor(record);
  const stamp = libraryDirectoryStamp(root);
  function assertRecord(current: T) {
    if (!isDeepStrictEqual(record, current) || root !== rootFor(current))
      throwIpcError('PRECONDITION_FAILED', 'Plugin library binding changed');
  }
  function assertRoot(resolved = root) {
    if (libraryDirectoryStamp(resolved) !== stamp) throwIpcError('PRECONDITION_FAILED', 'Plugin library directory changed');
  }
  return {
    assertRecord, assertRoot,
    async assertCurrent() {
      const current = await readBinding();
      check();
      assertRecord(current);
      assertRoot();
    },
  };
}

interface LegacyLibraryReattachSource {
  fromId: string;
  toId: string;
  oldLocation: 'default' | 'custom';
  provenance: 'uninstalled' | 'unknown';
}

export function legacyLibraryReattachSelection(
  expected: LegacyLibraryReattachSource,
  target: { assertCurrent(): Promise<void> },
  source: { assertCurrent(): Promise<void> },
) {
  return async (candidate: LegacyLibraryReattachSource) => {
    if (candidate.fromId !== expected.fromId || candidate.toId !== expected.toId ||
        candidate.oldLocation !== expected.oldLocation || candidate.provenance !== expected.provenance) {
      throwIpcError('PRECONDITION_FAILED', 'Plugin library source changed');
    }
    await target.assertCurrent();
    await source.assertCurrent();
  };
}

export type LibraryGrantResult = 'granted' | 'not-granted' | 'superseded';
export type LibraryGrantWriter = (root: string | null, assertWriteAllowed: () => void) => Promise<LibraryGrantResult>;

export async function refreshPluginLibraryGrant(root: string | null, write: LibraryGrantWriter, assertCurrent: () => void) {
  assertCurrent();
  const result = await write(root, assertCurrent);
  assertCurrent();
  return result;
}

export function captureLibraryRelocationReceipt(input: {
  assertTrusted(): void;
  caller(): readonly unknown[];
  target(): { dir: string; approval: GhostInstallApproval; enabled: boolean } | null | undefined;
}) {
  const readTarget = () => {
    const ghost = input.target();
    return ghost ? [ghost.dir, ghostInstallApprovalToken(ghost.approval), ghost.enabled, deliveryNamespaceFields(ghost)] : null;
  };
  const caller = input.caller();
  const target = readTarget();
  return () => {
    input.assertTrusted();
    if (!isDeepStrictEqual(input.caller(), caller) || !isDeepStrictEqual(readTarget(), target)) {
      throwIpcError('PERMISSION_DENIED', 'Plugin library caller or authorization changed');
    }
  };
}

export async function finishLibraryRelocation(result: { ok: boolean; message?: string },
  dispose: () => Promise<void>, refresh: () => Promise<void>, onCleanupFailure: (error: unknown) => void,
) {
  if (!result.ok) return { ok: false, message: result.message };
  try {
    await dispose();
    if (isCurrentPluginInteraction()) await refresh();
  } catch (error) {
    onCleanupFailure(error);
  }
  return { ok: true };
}

export function withCapturedLibraryLock<T>(assertCurrent: () => void, lock: (run: () => Promise<T>) => Promise<T>,
  run: (check: () => void) => Promise<T>, completionGuard?: (result: T) => (() => void) | undefined) {
  assertCurrent();
  return lock(async () => {
    assertCurrent();
    const result = await run(assertCurrent);
    (completionGuard?.(result) ?? assertCurrent)();
    return result;
  });
}

export async function settleLibraryDelete<T>(write: () => void, receipt: () => void, operation: () => Promise<T>) {
  const result = await runImmediatePluginInteraction(write, operation);
  if (result && typeof result === 'object' && 'ok' in result && result.ok === true) receipt();
  else write();
  return result;
}

export function confirmLibraryDelete<Selection>(input: {
  write(): void;
  caller(): string;
  assertTrusted(): void;
  target(): string | null;
  authorization(): { approval: { state: string }; enabled: boolean } | null | undefined;
  selection(): Promise<Selection>;
  confirm(): Promise<boolean>;
  begin(): () => void;
  remove(target: string, selection: Selection): Promise<{ ok: boolean; message?: string }>;
}) {
  input.assertTrusted();
  const caller = input.caller();
  const target = input.target();
  if (target === null) throwIpcError('PRECONDITION_FAILED', 'Library 对应的 Plugin 或账号已变化，请重新确认删除');
  const original = input.authorization();
  const approved = original?.approval.state === 'approved';
  const enabled = original?.enabled;
  const check = () => {
    if (input.target() !== target)
      throwIpcError('PRECONDITION_FAILED', 'Library 对应的 Plugin 或账号已变化，请重新确认删除');
    input.write();
  };
  const receipt = () => {
    input.assertTrusted();
    if (input.caller() !== caller) throwIpcError('PERMISSION_DENIED', 'Plugin library caller changed');
    if (approved) {
      const current = input.authorization();
      if (current?.approval.state !== 'approved' || (enabled && !current.enabled))
        throwIpcError('PERMISSION_DENIED', 'Plugin library authorization changed');
    }
  };
  return settleLibraryDelete(check, receipt, async () => {
    const selection = await input.selection();
    check();
    const confirmed = await input.confirm();
    check();
    if (!confirmed) return { ok: false as const, cancelled: true as const };
    const release = input.begin();
    try {
      const result = await input.remove(target, selection);
      return result.ok ? { ok: true as const } : { ok: false as const, cancelled: false as const, message: result.message };
    } finally {
      release();
    }
  });
}
