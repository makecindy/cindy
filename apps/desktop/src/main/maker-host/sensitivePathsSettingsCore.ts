import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createSensitivePathMatcher,
  normalizeUserSensitivePathPattern,
  normalizeUserSensitivePathPatterns,
  USER_SENSITIVE_PATH_LIMITS,
} from '@cindy/maker-core';

import type { SensitivePathsWire } from '../../shared/sensitivePaths.js';
import { renameSyncWithRetry, stageExclusiveFileSync } from '../utils/atomicWriteFile.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { readBoundedFileNoFollowSync } from '../utils/readBoundedFile.js';
import { desktopMakerLogger } from './logger-adapter.js';
import { createOverrideSettingsFile } from './override-settings-file.js';

export interface SensitivePathsSettings {
  patterns: string[];
}

export interface SensitivePathRuntimeState {
  patterns: readonly string[];
  unreadable: boolean;
  protectedPatterns?: readonly string[];
}

export type { SensitivePathsWire } from '../../shared/sensitivePaths.js';

const DEFAULTS: SensitivePathsSettings = { patterns: [] };
const MAX_SNAPSHOT_BYTES = 64 * 1024;
const SNAPSHOT_FILE_NAME = 'sensitive-paths-settings.snapshot.json';

function normalize(raw: unknown): SensitivePathsSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('sensitive paths settings must be an object');
  }
  const rawPatterns = (raw as Record<string, unknown>).patterns;
  if (rawPatterns === undefined) return { patterns: [] };
  if (!Array.isArray(rawPatterns)) {
    throw new Error('sensitive paths patterns must be an array');
  }
  for (const entry of rawPatterns) {
    if (typeof entry !== 'string' || !normalizeUserSensitivePathPattern(entry)) {
      throw new Error('sensitive paths pattern entry is invalid');
    }
  }
  return { patterns: normalizeUserSensitivePathPatterns(rawPatterns) };
}

function samePattern(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function requirePattern(input: unknown): string {
  const pattern = normalizeUserSensitivePathPattern(input);
  if (!pattern) throwIpcError('INVALID_PARAMS', 'sensitive path pattern is empty or invalid');
  return pattern;
}

function protectedPatternsFor(userDataDir: string): string[] {
  const escaped = userDataDir.replace(/\\/g, '/').replace(/\/+$/, '').replace(/[[\]*?{}]/g, (char) => `[${char}]`);
  return [`${escaped}/sensitive-paths-settings*`];
}

function snapshotFilePath(userDataDir: string): string {
  return path.join(userDataDir, SNAPSHOT_FILE_NAME);
}

function readSnapshotPatterns(userDataDir: string): string[] | null {
  const file = snapshotFilePath(userDataDir);
  try {
    const bytes = readBoundedFileNoFollowSync(file, MAX_SNAPSHOT_BYTES);
    if (bytes === null) return null;
    const parsed: unknown = JSON.parse(bytes.toString('utf8'));
    return normalize(parsed).patterns;
  } catch {
    return null;
  }
}

function writeSnapshotPatterns(userDataDir: string, patterns: readonly string[]): boolean {
  const file = snapshotFilePath(userDataDir);
  let temporary: string | null = null;
  try {
    fs.mkdirSync(userDataDir, { recursive: true });
    temporary = stageExclusiveFileSync(file, JSON.stringify({ patterns }), 0o600);
    renameSyncWithRetry(temporary, file, true);
    temporary = null;
    return true;
  } catch {
    if (temporary) {
      try {
        fs.rmSync(temporary, { force: true });
      } catch (cleanupError) {
        void cleanupError;
      }
    }
    return false;
  }
}

export function createSensitivePathsSettingsStore(ports: { getUserDataDir: () => string }) {
  const log = desktopMakerLogger.child('sensitive-paths-settings-store');
  const store = createOverrideSettingsFile<SensitivePathsSettings>({
    filePath: () => path.join(ports.getUserDataDir(), 'sensitive-paths-settings.json'),
    defaults: DEFAULTS,
    normalize,
    log,
    label: 'sensitive paths',
    preserveUnreadableFile: true,
    logLoadedValue: false,
    logReadErrorDetails: false,
    validateOverrides: (overrides) => {
      normalize(overrides);
    },
  });

  let lastUserDataDir: string | null = null;
  let lastReadable: string[] | null = null;
  let lastSnapshotKey: string | null = null;

  function syncScope(userDataDir: string): void {
    if (lastUserDataDir === userDataDir) return;
    lastUserDataDir = userDataDir;
    lastReadable = null;
    lastSnapshotKey = null;
  }

  function rememberReadable(userDataDir: string, patterns: readonly string[], forceSnapshot = false): void {
    syncScope(userDataDir);
    lastReadable = [...patterns];
    const key = JSON.stringify(patterns);
    if (key === lastSnapshotKey) return;
    if (!forceSnapshot && patterns.length === 0 && !fs.existsSync(snapshotFilePath(userDataDir))) {
      lastSnapshotKey = key;
      return;
    }
    if (writeSnapshotPatterns(userDataDir, patterns)) {
      lastSnapshotKey = key;
    }
  }

  function fallbackPatterns(userDataDir: string): string[] | null {
    syncScope(userDataDir);
    if (lastReadable !== null) return [...lastReadable];
    const snapshot = readSnapshotPatterns(userDataDir);
    if (snapshot !== null) {
      lastReadable = [...snapshot];
      lastSnapshotKey = JSON.stringify(snapshot);
      return [...snapshot];
    }
    return null;
  }

  function resolveUserDataDirSafe(): string | null {
    try {
      return ports.getUserDataDir();
    } catch {
      return null;
    }
  }

  function wire(patterns: readonly string[], unreadable: boolean): SensitivePathsWire {
    return {
      patterns: [...patterns],
      unreadable,
      maxPatterns: USER_SENSITIVE_PATH_LIMITS.maxPatterns,
      maxPatternLength: USER_SENSITIVE_PATH_LIMITS.maxPatternLength,
    };
  }

  function readRuntimePatterns(userDataDir: string | null): SensitivePathRuntimeState {
    if (!userDataDir) {
      return { patterns: lastReadable ? [...lastReadable] : [], unreadable: false };
    }
    syncScope(userDataDir);
    try {
      store.invalidateIfChanged();
      const patterns = store.read().patterns;
      if (store.isUnreadable()) {
        const fallback = fallbackPatterns(userDataDir);
        return fallback !== null
          ? { patterns: fallback, unreadable: false }
          : { patterns: [], unreadable: true };
      }
      rememberReadable(userDataDir, patterns, fs.existsSync(path.join(userDataDir, 'sensitive-paths-settings.json')));
      return { patterns: [...patterns], unreadable: false };
    } catch {
      log.warn('sensitive paths settings read failed');
      const fallback = fallbackPatterns(userDataDir);
      return fallback !== null
        ? { patterns: fallback, unreadable: false }
        : { patterns: [], unreadable: true };
    }
  }

  function readSensitivePathRuntime(): SensitivePathRuntimeState {
    const userDataDir = resolveUserDataDirSafe();
    const state = readRuntimePatterns(userDataDir);
    return userDataDir ? { ...state, protectedPatterns: protectedPatternsFor(userDataDir) } : state;
  }

  function readSensitivePathPatterns(): string[] {
    return [...readSensitivePathRuntime().patterns];
  }

  function readSensitivePathsWire(): SensitivePathsWire {
    const userDataDir = ports.getUserDataDir();
    syncScope(userDataDir);
    store.invalidateIfChanged();
    const patterns = store.read().patterns;
    if (store.isUnreadable()) {
      const fallback = fallbackPatterns(userDataDir);
      return wire(fallback ?? [], true);
    }
    rememberReadable(userDataDir, patterns, fs.existsSync(path.join(userDataDir, 'sensitive-paths-settings.json')));
    return wire(patterns, false);
  }

  async function addSensitivePath(input: unknown): Promise<SensitivePathsWire> {
    const pattern = requirePattern(input);
    const userDataDir = ports.getUserDataDir();
    const next = await store.updateAtomic((current) => {
      if (current.value.patterns.some((existing) => samePattern(existing, pattern))) {
        rememberReadable(userDataDir, current.value.patterns, true);
        return null;
      }
      if (current.value.patterns.length >= USER_SENSITIVE_PATH_LIMITS.maxPatterns) {
        throwIpcError('INVALID_PARAMS', 'too many sensitive path patterns');
      }
      return { patterns: [...current.value.patterns, pattern] };
    }, {
      afterLockedWrite: (updated) => rememberReadable(userDataDir, updated.patterns, true),
    });
    log.info('sensitive path added', { count: next.patterns.length });
    return wire(next.patterns, false);
  }

  async function removeSensitivePath(input: unknown): Promise<SensitivePathsWire> {
    const pattern = requirePattern(input);
    const userDataDir = ports.getUserDataDir();
    const next = await store.updateAtomic((current) => {
      const remaining = current.value.patterns.filter((existing) => !samePattern(existing, pattern));
      return remaining.length === current.value.patterns.length ? null : { patterns: remaining };
    }, {
      afterLockedWrite: (updated) => rememberReadable(userDataDir, updated.patterns, fs.existsSync(snapshotFilePath(userDataDir))),
    });
    log.info('sensitive path removed', { count: next.patterns.length });
    return wire(next.patterns, false);
  }

  function readSensitivePathFilter(): ((target: string) => boolean) | undefined {
    const runtime = readSensitivePathRuntime();
    if (runtime.unreadable) return () => true;
    if (runtime.patterns.length === 0) return undefined;
    const matcher = createSensitivePathMatcher(runtime.patterns, {
      homeDir: os.homedir(),
      platform: process.platform,
      realPath: (target) => {
        try {
          return fs.realpathSync.native(target);
        } catch {
          return null;
        }
      },
    });
    return (target: string) => matcher.matchesUserPath(path.resolve(target));
  }

  return {
    readSensitivePathRuntime,
    readSensitivePathPatterns,
    readSensitivePathsWire,
    readSensitivePathFilter,
    addSensitivePath,
    removeSensitivePath,
  };
}
