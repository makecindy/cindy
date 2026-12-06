import { validateAdditionalSettingsOverrides } from '../../shared/settingsEditableCatalog.js';
/**
 * compaction-settings-store —— 原生压缩设置，按 owner 隔离。
 *
 * 文件:
 *   <userData>/compaction-settings.json       { "claudeCodeAutoCompactPct": 90 }
 *   <userData>/pi-compaction-settings.json    { "piAutoCompactPct": 90 }
 *   <userData>/codex-compaction-settings.json { "serverEnabled": false }
 *
 * 两个 agent 使用独立 override 文件，恢复其中一个默认值不会覆盖另一个设置；Codex
 * 不读这两份设置。
 *
 * 默认 90 —— Claude Code 与 Pi 对齐 Codex 的 90% 口径。范围固定 50–95，写入和读取都 clamp + round。
 * 同步 R/W —— 文件极小，Electron main 已是 background，不会卡 renderer 主线程。
 */

import fs from 'node:fs';
import path from 'node:path';

import { desktopMakerLogger } from './logger-adapter.js';
import {
  createOverrideSettingsFile,
  portableOverrideSettings,
  type OverrideSettingsState,
} from './override-settings-file.js';
import { hasCommittedOwner, ownerScopedPath as ownerScopedUserDataPath } from '../ownerContext.js';
import { atomicWriteFileSync } from '../utils/atomicWriteFile.js';

import { inspectSettingsJson } from './inspect-settings-json.js';
import { inspectSettingsFile, isSettingNumber, validateOptionalSettingsFields, type SettingsFileInspection } from './settings-inspection.js';

const log = desktopMakerLogger.child('compaction-settings-store');

export function inspectCompactionSettings(ownerRoot: string) {
  return inspectSettingsFile({ filePath: () => settingsFilePath(ownerRoot),
    defaults: { claudeCodeAutoCompactPct: DEFAULT_PCT }, normalize,
    validate: (raw) => validateOptionalSettingsFields(raw, { claudeCodeAutoCompactPct: isSettingNumber }),
  });
}

/** 绕过 currentPiStore；它的首次访问会执行迁移并写入标记。 */
export function inspectPiCompactionSettings(ownerRoot: string): SettingsFileInspection<PiCompactionSettings> {
  const result = inspectSettingsJson(piSettingsFilePath(ownerRoot), (raw) => {
    validateOptionalSettingsFields(raw, { piAutoCompactPct: isSettingNumber });
    return normalizePi(raw);
  });
  if (result.status !== 'ready') return result;
  if (Object.hasOwn(result.raw, 'piAutoCompactPct')) {
    return { status: 'ready', value: result.value, sources: { piAutoCompactPct: 'override' } };
  }
  const marker = inspectSettingsJson(piMigrationMarkerPath(ownerRoot), (raw) => raw);
  if (marker.status !== 'ready') return marker;
  if (marker.missing) {
    const legacy = inspectCompactionSettings(ownerRoot);
    if (legacy.status !== 'ready') return legacy;
    if (legacy.sources.claudeCodeAutoCompactPct === 'override') return { status: 'migrationPending' };
  }
  return { status: 'ready', value: result.value, sources: { piAutoCompactPct: 'default' } };
}

const MIN_PCT = 50;
const MAX_PCT = 95;
const DEFAULT_PCT = 90;

interface CompactionSettings {
  claudeCodeAutoCompactPct: number;
}

function settingsFilePath(rootPath?: string): string {
  return path.join(rootPath ?? ownerScopedUserDataPath(), 'compaction-settings.json');
}

function clampPct(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_PCT;
  return Math.min(MAX_PCT, Math.max(MIN_PCT, Math.round(value)));
}

function normalize(raw: unknown): CompactionSettings {
  if (!raw || typeof raw !== 'object') {
    return { claudeCodeAutoCompactPct: DEFAULT_PCT };
  }
  const r = raw as Record<string, unknown>;
  return {
    claudeCodeAutoCompactPct: clampPct(r.claudeCodeAutoCompactPct),
  };
}

const stores = new Map<string, ReturnType<typeof createOverrideSettingsFile<CompactionSettings>>>();

function currentStore() {
  const ownerRoot = hasCommittedOwner() ? ownerScopedUserDataPath() : null;
  const key = ownerRoot ?? '<no-session>';
  let store = stores.get(key);
  if (!store) {
    store = createOverrideSettingsFile<CompactionSettings>({
  validateOverrides: raw => validateAdditionalSettingsOverrides('claudeCompaction', raw),
      filePath: () => settingsFilePath(ownerRoot ?? undefined),
      defaults: { claudeCodeAutoCompactPct: DEFAULT_PCT },
      normalize,
      log,
      label: 'compaction',
    });
    stores.set(key, store);
  }
  return store;
}

/** 同步读取 Claude Code 自动压缩百分比。文件变化时先失效再读。 */
export function readCompactionPct(): number {
  const store = currentStore();
  store.invalidateIfChanged();
  return store.read().claudeCodeAutoCompactPct;
}

export function readCompactionState(): OverrideSettingsState<CompactionSettings> {
  const store = currentStore();
  store.invalidateIfChanged();
  return store.readState();
}

/** 写入 Claude Code 自动压缩百分比, 落盘 + 更新 cache。 */
export function writeCompactionPct(value: number): void {
  const next: CompactionSettings = {
    claudeCodeAutoCompactPct: clampPct(value),
  };
  const store = currentStore();
  store.invalidateIfChanged();
  store.writePatch(next);
  log.info('compaction setting written', { pct: next.claudeCodeAutoCompactPct });
}

export function resetCompactionPct(): number {
  return currentStore().reset().claudeCodeAutoCompactPct;
}

interface PiCompactionSettings {
  piAutoCompactPct: number;
}

function piSettingsFilePath(rootPath?: string): string {
  return path.join(rootPath ?? ownerScopedUserDataPath(), 'pi-compaction-settings.json');
}

function piMigrationMarkerPath(rootPath?: string): string {
  return path.join(rootPath ?? ownerScopedUserDataPath(), 'pi-compaction-migrated.json');
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  atomicWriteFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function isReadableJsonObject(filePath: string): boolean {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed));
  } catch {
    return false;
  }
}

function readMigratedPiPct(piPath: string): number | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(piPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const pct = (parsed as { piAutoCompactPct?: unknown }).piAutoCompactPct;
    if (typeof pct !== 'number' || !Number.isFinite(pct)) return null;
    return clampPct(pct);
  } catch {
    return null;
  }
}

function markPiMigrationDone(ownerRoot: string | null): void {
  const marker = piMigrationMarkerPath(ownerRoot ?? undefined);
  if (isReadableJsonObject(marker)) return;
  writeJsonAtomic(marker, { version: 1 });
}

function normalizePi(raw: unknown): PiCompactionSettings {
  if (!raw || typeof raw !== 'object') {
    return { piAutoCompactPct: DEFAULT_PCT };
  }
  const r = raw as Record<string, unknown>;
  return { piAutoCompactPct: clampPct(r.piAutoCompactPct) };
}

const piStores = new Map<string, ReturnType<typeof createOverrideSettingsFile<PiCompactionSettings>>>();

function migratePiFromLegacyIfNeeded(ownerRoot: string | null): void {
  const marker = piMigrationMarkerPath(ownerRoot ?? undefined);
  if (isReadableJsonObject(marker)) return;
  const piPath = piSettingsFilePath(ownerRoot ?? undefined);
  if (readMigratedPiPct(piPath) !== null) {
    markPiMigrationDone(ownerRoot);
    return;
  }
  const claude = currentStore().readState();
  if (claude.isCustomized) {
    const pct = clampPct(claude.value.claudeCodeAutoCompactPct);
    writeJsonAtomic(piPath, { piAutoCompactPct: pct });
    if (readMigratedPiPct(piPath) === null) {
      log.warn('pi compaction migration wrote an unreadable override; will retry next start', {
        pct,
      });
      return;
    }
    log.info('pi compaction migrated from customized claude setting', { pct });
  }
  markPiMigrationDone(ownerRoot);
}

function currentPiStore(migrate = true) {
  const ownerRoot = hasCommittedOwner() ? ownerScopedUserDataPath() : null;
  const key = ownerRoot ?? '<no-session>';
  let store = piStores.get(key);
  if (!store) {
    if (migrate) migratePiFromLegacyIfNeeded(ownerRoot);
    store = createOverrideSettingsFile<PiCompactionSettings>({
  validateOverrides: raw => validateAdditionalSettingsOverrides('piCompaction', raw),
      filePath: () => piSettingsFilePath(ownerRoot ?? undefined),
      defaults: { piAutoCompactPct: DEFAULT_PCT },
      normalize: normalizePi,
      log,
      label: 'pi-compaction',
    });
    if (migrate) piStores.set(key, store);
  }
  return store;
}

/** 同步读取 Pi 原生自动压缩百分比。下次 startSession / 恢复任务时读取。 */
export function readPiCompactionPct(): number {
  const store = currentPiStore();
  store.invalidateIfChanged();
  return store.read().piAutoCompactPct;
}

export function readPiCompactionState(): OverrideSettingsState<PiCompactionSettings> {
  const store = currentPiStore();
  store.invalidateIfChanged();
  return store.readState();
}

export function writePiCompactionPct(value: number): void {
  const next: PiCompactionSettings = { piAutoCompactPct: clampPct(value) };
  const store = currentPiStore();
  store.invalidateIfChanged();
  store.writePatch(next);
  log.info('pi compaction setting written', { pct: next.piAutoCompactPct });
}

export function resetPiCompactionPct(): number {
  return currentPiStore().reset().piAutoCompactPct;
}

export const __testing = {
  resetStores(): void {
    stores.clear();
    piStores.clear();
    codexStores.clear();
  },
};

/** New-computer setup: values the user changed here (docs/product-rules/new-device-setup-migration.md). */
export const compactionPortableSettings = portableOverrideSettings(() => currentStore());
/** null preserves native recovery; an explicit true also opts a saved local thread back in. */
interface CodexCompactionSettings { serverEnabled: boolean | null }
const codexStores = new Map<string, ReturnType<typeof createOverrideSettingsFile<CodexCompactionSettings>>>();
function codexStore() {
  const root = ownerScopedUserDataPath();
  let store = codexStores.get(root);
  if (!store) {
    store = createOverrideSettingsFile<CodexCompactionSettings>({
      filePath: () => path.join(root, 'codex-compaction-settings.json'),
      defaults: { serverEnabled: null },
      normalize: raw => {
        const value = (raw as Partial<CodexCompactionSettings> | null)?.serverEnabled;
        return { serverEnabled: typeof value === 'boolean' ? value : null };
      },
      log,
      label: 'codex-compaction',
    });
    codexStores.set(root, store);
  }
  return store;
}
export function readCodexCompactionState() {
  const store = codexStore();
  store.invalidateIfChanged();
  return store.readState();
}
export function writeCodexServerCompaction(value: boolean | null): void {
  const store = codexStore();
  if (value === null) store.reset();
  else {
    store.invalidateIfChanged();
    store.writePatch({ serverEnabled: value });
  }
}

/** Passive access never runs the legacy migration while opening a settings form. */
export function getClaudeCompactionSettingsStore() { return currentStore(); }
export function getPiCompactionSettingsStore() { return currentPiStore(false); }

/** Called only inside an authorized settings commit, never by passive inspection. */
export function sealExplicitPiCompactionChoice(): void {
  markPiMigrationDone(hasCommittedOwner() ? ownerScopedUserDataPath() : null);
}
