import { AsyncLocalStorage } from 'node:async_hooks';
import { GhostInstallReceiptStore } from '../cindy-brain/ghostInstallReceipt.js';
import { LEGACY_SIMULATOR_ID, isSimulatorMigrationTarget, validSimulatorMigration } from '../../shared/simulatorIdentityMigration.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { isValidPluginNamespace, type PluginScope } from '@cindy/plugin-protocol';
import { ghostManifestToLegacyV2DigestFormat } from '../../shared/ghost.js';
import {
  hasDeliveryNamespace,
  parsePluginInstallRelId,
  parsePluginStoragePart,
  pluginLedgerRecordKey,
  PLUGIN_NS_INSTALL_ROOT,
  PLUGIN_ROOT_INSTALL_DIR,
  type PluginLogicalIdentity,
} from '../../shared/pluginIdentity.js';
import {
  atomicWriteFileSync,
  readAtomicFileSync,
} from '../utils/atomicWriteFile.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { acquireLedgerWriteLock, acquireLedgerWriteLockAsync } from './ledgerWriteLock.js';

const LEDGER_SCHEMA_VERSION = 1;
export const LEDGER_PENDING_FILE = 'ledger.v1.pending.json';

const CUSTOM_LEDGER_FILE = 'custom-ledger.v1.json';
export const NS_LEDGER_FILE = 'ns-ledger.v1.json';

const SERVER_SOURCES = new Set(['market', 'legacy-adopted']);

export interface PluginMarketInstallationRecord {
  pluginId: string;
  ghostId: string;
  releaseId: string;
  version: string;
  sha256: string;
  scope: PluginScope;
  organizationId: string | null;
  namespace?: string | null;
  source: 'market' | 'legacy-adopted' | 'git-market' | 'local-market';
  defaultInstall?: boolean;
  byokManaged?: true;
  byokBindingId?: string;
  byokBindingProviderIds?: string[];
  organizationAdopted?: true;
  installed: boolean;
  updatedAt: string;
  sourceKey?: string;
  manifestDigest?: string;
  rawManifestSha256?: string;
  serverRoot?: string;
  sourceIdBinding?: {
    sourceId: string;
    sourceKey: string;
    rawManifestSha256: string;
    keyId: string;
    approval?: string;
  };
  remoteOperationBinding?: {
    operationId: string;
    controller: string;
    keyId: string;
    rawManifestSha256: string;
    approval?: string;
  };
}

export function withOrganizationAdopted(
  record: PluginMarketInstallationRecord, organizationAdopted: boolean,
): PluginMarketInstallationRecord {
  const copy = { ...record };
  delete copy.organizationAdopted;
  return organizationAdopted ? { ...copy, organizationAdopted: true } : copy;
}

function withoutRemoteOperationBinding(record: PluginMarketInstallationRecord): PluginMarketInstallationRecord {
  if (record.remoteOperationBinding === undefined) return record;
  const copy = { ...record };
  delete copy.remoteOperationBinding;
  return copy;
}

function sameInstallationRecord(current: PluginMarketInstallationRecord, expected: PluginMarketInstallationRecord): boolean {
  return canonicalJson(withoutRemoteOperationBinding(current)) === canonicalJson(withoutRemoteOperationBinding(expected));
}

function canReplaceSimulator(old: PluginMarketInstallationRecord, next: PluginMarketInstallationRecord, target?: PluginMarketInstallationRecord) {
  return old.installed && old.ghostId === LEGACY_SIMULATOR_ID && old.namespace == null && old.scope === 'public' &&
    isSimulatorMigrationTarget(next) && next.namespace === null && SERVER_SOURCES.has(old.source) &&
    old.pluginId === next.pluginId && !target?.installed;
}

const publicationLock = new AsyncLocalStorage<{ file: string; change: MarketRouteChange; held: boolean }>();

export interface MarketRouteChange {
  simulatorSourceDigest?: string;
  legacyOrganization?: true;
  previous: string | null;
  next: PluginMarketInstallationRecord | null;
}

export function validMarketRouteChange(value: unknown, id: string, sha: string): value is MarketRouteChange {
  if (!value || typeof value !== 'object') return false;
  const { previous, next } = value as MarketRouteChange;
  const target = parsePluginInstallRelId(id);
  if (!target || !(previous === null || (typeof previous === 'string' && /^[a-f0-9]{64}$/.test(previous)))) return false;
  const digest = (value as MarketRouteChange).simulatorSourceDigest;
  if (digest !== undefined && (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest) ||
      !next || !isSimulatorMigrationTarget(next) || next.source !== 'market' || next.namespace !== null || next.organizationId !== null)) return false;
  const legacy = (value as MarketRouteChange).legacyOrganization;
  if (legacy !== undefined && (legacy !== true || previous === null || !next || id !== next.ghostId ||
      !next.organizationId || next.scope !== 'organization' || !isValidPluginNamespace(next.namespace) ||
      next.source !== 'market')) return false;
  if (next === null) return previous !== null;
  return validRecord(next) && next.installed && next.ghostId === target.ghostId &&
    (legacy === true || (next.namespace ?? null) === target.namespace) && Boolean(next.rawManifestSha256) &&
    (next.source === 'market' ? sha === next.sha256 :
      ((next.source === 'git-market' || next.source === 'local-market') && next.sha256 === 'custom-unverified'));
}

export function marketRouteDigest(record: PluginMarketInstallationRecord): string {
  return crypto.createHash('sha256').update(canonicalJson(record)).digest('hex');
}

let ledgerWriteRevision = 0;
export function pluginMarketLedgerRevision(): number {
  return ledgerWriteRevision;
}

export type PluginMarketAuthorizationTarget = { ghostId: string; namespace?: string | null };

export type PluginMarketAuthorizationLookup =
  | { kind: 'absent' }
  | { kind: 'found'; record: PluginMarketInstallationRecord }
  | { kind: 'invalid' };

export type PluginMarketNamespaceMigrationLookup =
  | { kind: 'absent' }
  | { kind: 'found'; records: PluginMarketInstallationRecord[] }
  | { kind: 'invalid' };

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function ghostManifestDigest(manifest: unknown): string {
  return crypto
    .createHash('sha256')
    .update(canonicalJson(ghostManifestToLegacyV2DigestFormat(manifest)))
    .digest('hex');
}

export function legacyNoSlotsGhostManifestDigest(manifest: unknown): string {
  return crypto.createHash('sha256').update(canonicalJson(manifest)).digest('hex');
}

interface PluginMarketLedgerData {
  schemaVersion: typeof LEDGER_SCHEMA_VERSION;
  installations: Record<string, PluginMarketInstallationRecord>;
  defaultInstallOptOuts: Record<string, string[]>;
}

interface LedgerWriteJournal {
  schemaVersion: typeof LEDGER_SCHEMA_VERSION;
  targets: {
    namespaced: string;
    custom: string;
    main: string;
  };
}

function parsePendingLedgerWrite(text: string): LedgerWriteJournal['targets'] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
      (parsed as Record<string, unknown>).schemaVersion !== LEDGER_SCHEMA_VERSION) {
    return null;
  }
  const targets = (parsed as Record<string, unknown>).targets;
  if (!targets || typeof targets !== 'object' || Array.isArray(targets)) return null;
  const snapshot = targets as Record<string, unknown>;
  const keys = new Set<string>();
  for (const part of ['namespaced', 'custom', 'main'] as const) {
    const value = snapshot[part];
    if (typeof value !== 'string') return null;
    const file = parseInstallationsText(part, value);
    if (file.kind !== 'ok') return null;
    for (const [key, record] of Object.entries(file.raw?.installations ?? {})) {
      if (!validRecord(record)) return null;
      const logical = pluginLedgerRecordKey(record);
      if ((key !== record.ghostId && key !== logical) || keys.has(logical)) return null;
      if ((part === 'custom' && !isCustomRecord(record)) || (part === 'main' && isCustomRecord(record))) return null;
      if (part === 'namespaced' && !isOrgNamespaceRecord(record)) return null;
      keys.add(logical);
    }
    const optOuts = file.raw?.defaultInstallOptOuts;
    if (optOuts !== undefined && (!optOuts || typeof optOuts !== 'object' || Array.isArray(optOuts) ||
        Object.values(optOuts).some(ids => !Array.isArray(ids) || ids.some(id => typeof id !== 'string')))) return null;
  }
  return { namespaced: snapshot.namespaced as string, custom: snapshot.custom as string, main: snapshot.main as string };
}

function removeDefaultInstallOptOut(
  data: PluginMarketLedgerData,
  userId: string,
  pluginId: string,
): boolean {
  const current = data.defaultInstallOptOuts[userId] ?? [];
  const remaining = current.filter((id) => id !== pluginId);
  if (remaining.length > 0) data.defaultInstallOptOuts[userId] = remaining;
  else delete data.defaultInstallOptOuts[userId];
  return remaining.length !== current.length;
}

function emptyLedger(): PluginMarketLedgerData {
  return {
    schemaVersion: LEDGER_SCHEMA_VERSION,
    installations: {},
    defaultInstallOptOuts: {},
  };
}

function isOrgNamespaceRecord(record: PluginMarketInstallationRecord): boolean {
  return hasDeliveryNamespace(record) && record.namespace !== null;
}

function indexInstallation(
  installations: Record<string, PluginMarketInstallationRecord>,
  record: PluginMarketInstallationRecord,
): void {
  installations[pluginLedgerRecordKey(record)] = record;
}

function recordsForGhostId(
  installations: Record<string, PluginMarketInstallationRecord>,
  ghostId: string,
): PluginMarketInstallationRecord[] {
  return Object.values(installations).filter((record) => record.ghostId === ghostId);
}

function uniqueRecordForGhostId(
  installations: Record<string, PluginMarketInstallationRecord>,
  ghostId: string,
): PluginMarketInstallationRecord | null {
  const matches = recordsForGhostId(installations, ghostId);
  return matches.length === 1 ? matches[0]! : null;
}

function uniqueInstalledRecordForGhostId(
  installations: Record<string, PluginMarketInstallationRecord>,
  ghostId: string,
): PluginMarketInstallationRecord | null {
  const matches = recordsForGhostId(installations, ghostId).filter((record) => record.installed);
  return matches.length === 1 ? matches[0]! : null;
}

function isCustomRecord(record: PluginMarketInstallationRecord): boolean {
  return record.source === 'git-market' || record.source === 'local-market';
}

function preferRecord(
  main: PluginMarketInstallationRecord,
  custom: PluginMarketInstallationRecord,
): PluginMarketInstallationRecord {
  if (main.installed !== custom.installed) return main.installed ? main : custom;
  return custom.updatedAt > main.updatedAt ? custom : main;
}

function validRecord(value: unknown): value is PluginMarketInstallationRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.pluginId === 'string' &&
    typeof record.ghostId === 'string' &&
    typeof record.releaseId === 'string' &&
    typeof record.version === 'string' &&
    typeof record.sha256 === 'string' &&
    (record.scope === 'public' ||
      record.scope === 'organization' ||
      record.scope === 'personal') &&
    (record.organizationId === null || typeof record.organizationId === 'string') &&
    (record.namespace === undefined ||
      record.namespace === null ||
      isValidPluginNamespace(record.namespace)) &&
    (record.source === 'market' ||
      record.source === 'legacy-adopted' ||
      record.source === 'git-market' ||
      record.source === 'local-market') &&
    (record.byokManaged === undefined || record.byokManaged === true) &&
    (record.byokBindingProviderIds === undefined || (Array.isArray(record.byokBindingProviderIds) && record.byokBindingProviderIds.every(id => typeof id === 'string' && /^byok-[a-z0-9][a-z0-9-]{0,185}$/.test(id)))) &&
    (record.byokBindingId === undefined || (typeof record.byokBindingId === 'string' && /^c[a-z0-9]{24}$/.test(record.byokBindingId))) &&
    (record.defaultInstall === undefined || typeof record.defaultInstall === 'boolean') &&
    (record.organizationAdopted === undefined || record.organizationAdopted === true) &&
    typeof record.installed === 'boolean' &&
    typeof record.updatedAt === 'string' &&
    (record.sourceKey === undefined || typeof record.sourceKey === 'string') &&
    (record.manifestDigest === undefined || typeof record.manifestDigest === 'string') &&
    (record.rawManifestSha256 === undefined ||
      (typeof record.rawManifestSha256 === 'string' &&
        /^[a-f0-9]{64}$/.test(record.rawManifestSha256)))
  );
}

type InstallationsFileRead = {
  kind: 'absent' | 'ok' | 'invalid';
  installations: Record<string, PluginMarketInstallationRecord>;
  raw: Record<string, unknown> | null;
};

type LedgerFiles = Record<'main' | 'custom' | 'namespaced', InstallationsFileRead>;

const MAX_PARSED_LEDGER_CACHE_ENTRIES = 16;
const MAX_PARSED_LEDGER_CACHE_BYTES = 4 * 1024 * 1024;
interface CachedParsedInstallationsFile {
  rawText: string;
  retainedBytes: number;
  result: InstallationsFileRead;
}

const parsedLedgerFileCache = new Map<string, CachedParsedInstallationsFile>();
let cachedParsedLedgerBytes = 0;

function deepFreezeLedgerValue<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value as Record<string, unknown>)) {
    deepFreezeLedgerValue((value as Record<string, unknown>)[key]);
  }
  return value;
}

function evictParsedLedgerFile(cacheKey: string): void {
  const existing = parsedLedgerFileCache.get(cacheKey);
  if (!existing) return;
  parsedLedgerFileCache.delete(cacheKey);
  cachedParsedLedgerBytes -= existing.retainedBytes;
}

function storeParsedLedgerFile(
  cacheKey: string,
  rawText: string,
  result: InstallationsFileRead,
): InstallationsFileRead {
  evictParsedLedgerFile(cacheKey);
  const frozen = deepFreezeLedgerValue(result);
  const retainedBytes = Buffer.byteLength(rawText, 'utf8') * 2;
  if (retainedBytes > MAX_PARSED_LEDGER_CACHE_BYTES) return frozen;
  while (
    parsedLedgerFileCache.size >= MAX_PARSED_LEDGER_CACHE_ENTRIES ||
    cachedParsedLedgerBytes + retainedBytes > MAX_PARSED_LEDGER_CACHE_BYTES
  ) {
    const oldest = parsedLedgerFileCache.keys().next().value;
    if (oldest === undefined) break;
    evictParsedLedgerFile(oldest);
  }
  parsedLedgerFileCache.set(cacheKey, { rawText, retainedBytes, result: frozen });
  cachedParsedLedgerBytes += retainedBytes;
  return frozen;
}

function readInstallationsFile(filePath: string, { repair = true }: { repair?: boolean } = {}): InstallationsFileRead {
  const cacheKey = path.resolve(filePath);
  let text: string | null;
  try {
    text = readAtomicFileSync(filePath, { repair });
  } catch (error) {
    evictParsedLedgerFile(cacheKey);
    throw error;
  }
  return parseInstallationsText(cacheKey, text);
}

function parseInstallationsText(cacheKey: string, text: string | null): InstallationsFileRead {
  if (text === null) {
    evictParsedLedgerFile(cacheKey);
    return { kind: 'absent', installations: {}, raw: null };
  }
  const cached = parsedLedgerFileCache.get(cacheKey);
  if (cached && cached.rawText === text) {
    parsedLedgerFileCache.delete(cacheKey);
    parsedLedgerFileCache.set(cacheKey, cached);
    return cached.result;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    evictParsedLedgerFile(cacheKey);
    return { kind: 'invalid', installations: {}, raw: null };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    evictParsedLedgerFile(cacheKey);
    return { kind: 'invalid', installations: {}, raw: null };
  }
  const value = parsed as Record<string, unknown>;
  if (value.schemaVersion !== LEDGER_SCHEMA_VERSION) {
    evictParsedLedgerFile(cacheKey);
    return { kind: 'invalid', installations: {}, raw: null };
  }
  const rawInstallations = value.installations;
  if (
    rawInstallations === undefined ||
    rawInstallations === null ||
    typeof rawInstallations !== 'object' ||
    Array.isArray(rawInstallations)
  ) {
    evictParsedLedgerFile(cacheKey);
    return { kind: 'invalid', installations: {}, raw: value };
  }
  const installations: Record<string, PluginMarketInstallationRecord> = {};
  for (const [key, record] of Object.entries(rawInstallations)) {
    if (!validRecord(record)) continue;
    const logicalKey = pluginLedgerRecordKey(record);
    if (key !== record.ghostId && key !== logicalKey) continue;
    installations[logicalKey] = record;
  }
  return storeParsedLedgerFile(cacheKey, text, { kind: 'ok', installations, raw: value });
}

function rawEntryMentionsGhost(key: string, record: unknown, ghostId: string): boolean {
  return key === ghostId || parsePluginStoragePart(key)?.ghostId === ghostId || Boolean(
    record && typeof record === 'object' && !Array.isArray(record) &&
    (record as { ghostId?: unknown }).ghostId === ghostId,
  );
}

function rawMentionsGhost(file: InstallationsFileRead, ghostId: string): boolean {
  const installations = file.raw?.installations;
  if (!installations || typeof installations !== 'object' || Array.isArray(installations)) {
    return false;
  }
  return Object.entries(installations).some(
    ([key, record]) => rawEntryMentionsGhost(key, record, ghostId),
  );
}

export class PluginMarketLedger {
  constructor(private readonly filePathSource: string | (() => string)) {}

  bind(filePath: string): PluginMarketLedger {
    return typeof this.filePathSource === 'function'
      ? new PluginMarketLedger(filePath)
      : this;
  }

  private filePath(): string {
    return typeof this.filePathSource === 'function'
      ? this.filePathSource()
      : this.filePathSource;
  }

  private customFilePath(): string {
    return path.join(path.dirname(this.filePath()), CUSTOM_LEDGER_FILE);
  }

  private nsFilePath(): string {
    return path.join(path.dirname(this.filePath()), NS_LEDGER_FILE);
  }

  private pendingFilePath(): string {
    return path.join(path.dirname(this.filePath()), LEDGER_PENDING_FILE);
  }

  private recoverPendingWrite(): void {
    const text = readAtomicFileSync(this.pendingFilePath(), { repair: false });
    if (text === null) return;
    const snapshot = parsePendingLedgerWrite(text);
    if (!snapshot) throw new Error('Plugin market ledger pending write is unreadable');
    try {
      atomicWriteFileSync(this.nsFilePath(), snapshot.namespaced);
      atomicWriteFileSync(this.customFilePath(), snapshot.custom);
      atomicWriteFileSync(this.filePath(), snapshot.main);
    } finally {
      ledgerWriteRevision++;
    }
    this.finishPendingWrite();
  }

  private finishPendingWrite(): void {
    fs.rmSync(this.pendingFilePath() + '.bak', { force: true });
    fs.rmSync(this.pendingFilePath(), { force: true });
  }

  private beginWrite(): Disposable {
    const lock = acquireLedgerWriteLock(this.filePath());
    try {
      this.recoverPendingWrite();
      return lock;
    } catch (error) {
      lock[Symbol.dispose]();
      throw error;
    }
  }

  recoverInterruptedWrite(): void {
    if (readAtomicFileSync(this.pendingFilePath(), { repair: false }) === null) return;
    using lock = this.beginWrite();
  }

  async recoverInterruptedWriteAsync(check: () => void): Promise<void> {
    if (readAtomicFileSync(this.pendingFilePath(), { repair: false }) === null) return;
    using lock = await acquireLedgerWriteLockAsync(this.filePath(), check);
    check();
    this.recoverPendingWrite();
  }

  private readFiles(): LedgerFiles {
    const files = this.readFilesReadOnly();
    if (!files) throw new Error('Plugin market ledger pending write is unreadable');
    return files;
  }

  private readFilesReadOnly(): LedgerFiles | null {
    const file = this.filePath();
    const pendingFile = this.pendingFilePath();
    const mainStamp = () => {
      const st = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
      return st && `${st.dev}:${st.ino}:${st.ctimeNs}`;
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = mainStamp();
      const pending = readAtomicFileSync(pendingFile, { repair: false });
      if (pending !== null) {
        const snapshot = parsePendingLedgerWrite(pending);
        if (!snapshot) return null;
        return {
          main: parseInstallationsText(path.resolve(file), snapshot.main),
          custom: parseInstallationsText(path.resolve(this.customFilePath()), snapshot.custom),
          namespaced: parseInstallationsText(path.resolve(this.nsFilePath()), snapshot.namespaced),
        };
      }
      const files = {
        main: readInstallationsFile(file, { repair: false }),
        custom: readInstallationsFile(this.customFilePath(), { repair: false }),
        namespaced: readInstallationsFile(this.nsFilePath(), { repair: false }),
      };
      if (readAtomicFileSync(pendingFile, { repair: false }) === null && before === mainStamp()) return files;
    }
    throw new Error('Plugin market ledger changed during read');
  }

  private mergeInstallations(
    main: InstallationsFileRead,
    custom: InstallationsFileRead,
    namespaced: InstallationsFileRead,
  ): PluginMarketLedgerData {
    const installations: Record<string, PluginMarketInstallationRecord> = {};
    for (const [key, record] of Object.entries(main.installations)) {
      installations[key] = record;
    }
    for (const [key, record] of Object.entries(custom.installations)) {
      if (!isCustomRecord(record)) continue;
      const existing = installations[key];
      installations[key] = existing ? preferRecord(existing, record) : record;
    }
    for (const [key, record] of Object.entries(namespaced.installations)) {
      if (!isOrgNamespaceRecord(record)) continue;
      const existing = installations[key];
      installations[key] = existing ? preferRecord(existing, record) : record;
    }

    const defaultInstallOptOuts: Record<string, string[]> = {};
    const rawOptOuts = main.raw?.defaultInstallOptOuts;
    if (rawOptOuts && typeof rawOptOuts === 'object') {
      for (const [userId, pluginIds] of Object.entries(rawOptOuts)) {
        if (!Array.isArray(pluginIds)) continue;
        defaultInstallOptOuts[userId] = [
          ...new Set(pluginIds.filter((id): id is string => typeof id === 'string')),
        ];
      }
    }
    return { schemaVersion: LEDGER_SCHEMA_VERSION, installations, defaultInstallOptOuts };
  }

  read(): PluginMarketLedgerData {
    const { main, custom, namespaced } = this.readFiles();
    if (main.kind === 'invalid' || custom.kind === 'invalid' || namespaced.kind === 'invalid') {
      throw new Error('Plugin market ledger is unreadable');
    }
    return this.mergeInstallations(main, custom, namespaced);
  }

  installationForGhost(ghostId: string): PluginMarketInstallationRecord | null {
    return uniqueRecordForGhostId(this.read().installations, ghostId);
  }

  installationsForGhost(ghostId: string): PluginMarketInstallationRecord[] {
    return recordsForGhostId(this.read().installations, ghostId);
  }

  lookupInstallationsForNamespaceMigration(ghostId: string): PluginMarketNamespaceMigrationLookup {
    return this.createNamespaceMigrationLookup()(ghostId);
  }

  createNamespaceMigrationLookup(): (ghostId: string) => PluginMarketNamespaceMigrationLookup {
    const { main, custom, namespaced } = this.readFiles();
    const files = [main, custom, namespaced];
    const invalidFile = files.some((file) => file.kind === 'invalid');
    const invalidGhostIds = new Set<string>();
    for (const file of files) {
      const raw = file.raw?.installations;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      for (const [key, record] of Object.entries(raw)) {
        if (validRecord(record) && (key === record.ghostId || key === pluginLedgerRecordKey(record))) continue;
        invalidGhostIds.add(key);
        const keyedGhost = parsePluginStoragePart(key)?.ghostId;
        if (keyedGhost) invalidGhostIds.add(keyedGhost);
        if (record && typeof record === 'object' && !Array.isArray(record) &&
            typeof (record as { ghostId?: unknown }).ghostId === 'string') {
          invalidGhostIds.add((record as { ghostId: string }).ghostId);
        }
      }
    }
    const byGhost = new Map<string, PluginMarketInstallationRecord[]>();
    for (const record of Object.values(this.mergeInstallations(main, custom, namespaced).installations)) {
      const records = byGhost.get(record.ghostId) ?? [];
      records.push(record);
      byGhost.set(record.ghostId, records);
    }
    return (ghostId) => {
      if (invalidFile || invalidGhostIds.has(ghostId)) return { kind: 'invalid' };
      const records = byGhost.get(ghostId) ?? [];
      return records.length > 0 ? { kind: 'found', records } : { kind: 'absent' };
    };
  }

  installationForPlugin(plugin: {
    ghostId: string;
    namespace?: string | null;
  }): PluginMarketInstallationRecord | null {
    return this.read().installations[pluginLedgerRecordKey(plugin)] ?? null;
  }

  installationForLocalUninstall(plugin: PluginMarketAuthorizationTarget & { pluginId?: string; version?: string }):
    PluginMarketInstallationRecord | null {
    const files = this.readFiles();
    const targetKey = pluginLedgerRecordKey(plugin);
    let match: PluginMarketInstallationRecord | null = null;
    for (const file of Object.values(files)) {
      if (file.kind === 'invalid') throw new Error('Plugin market ledger is unreadable');
      for (const [key, row] of Object.entries(file.raw?.installations ?? {})) {
        if (!rawEntryMentionsGhost(key, row, plugin.ghostId)) continue;
        if (!validRecord(row) || (key !== row.ghostId && key !== pluginLedgerRecordKey(row))) {
          throw new Error('Invalid Plugin market installation');
        }
        if (pluginLedgerRecordKey(row) !== targetKey || row.ghostId !== plugin.ghostId) continue;
        if ((file === files.custom && !isCustomRecord(row)) ||
            (file === files.namespaced && !isOrgNamespaceRecord(row))) throw new Error('Invalid Plugin market installation');
        if (match) throw new Error('Ambiguous Plugin market installation');
        match = row;
      }
    }
    if (!match?.installed || (plugin.namespace === null && match.scope === 'organization') ||
        (plugin.pluginId !== undefined && plugin.pluginId !== match.pluginId) ||
        (plugin.version !== undefined && plugin.version !== match.version)) return null;
    return match;
  }

  private unchangedRemovalTarget(record: PluginMarketInstallationRecord): PluginMarketInstallationRecord | null {
    const current = this.installationForLocalUninstall(record);
    if (!current) return null;
    const expected = record.serverRoot === undefined && current.serverRoot
      ? { ...record, serverRoot: current.serverRoot } : record;
    return sameInstallationRecord(current, withOrganizationAdopted(
      { ...expected, defaultInstall: current.defaultInstall }, current.organizationAdopted === true)) ? current : null;
  }

  async removeWithInstallation(
    record: PluginMarketInstallationRecord, userId: string | null,
    check: () => void, remove: (commit: () => void) => Promise<void>,
    onRemovalTargetValidated?: () => void,
  ): Promise<void> {
    const requireTarget = () => {
      const current = this.unchangedRemovalTarget(record);
      if (!current) throwIpcError('PRECONDITION_FAILED', 'The market installation changed');
      return current;
    };
    check();
    requireTarget();
    using lock = await acquireLedgerWriteLockAsync(this.filePath(), check);
    check();
    requireTarget();
    this.recoverPendingWrite();
    requireTarget();
    let published = false;
    let publicationFailure: { error: unknown } | undefined;
    try {
      await remove(() => {
        try {
          const target = requireTarget();
          onRemovalTargetValidated?.();
          this.publishRemoval(target, userId);
          published = true;
        } catch (error) {
          publicationFailure = { error };
        }
      });
    } finally {
      if (publicationFailure) throw publicationFailure.error;
    }
    if (!published) throwIpcError('PRECONDITION_FAILED', 'The market uninstall did not commit');
  }

  async withMarketPublication<T>(change: MarketRouteChange, check: () => void, publish: () => Promise<T>): Promise<T> {
    using lock = await acquireLedgerWriteLockAsync(this.filePath(), check);
    check();
    this.recoverPendingWrite();
    check();
    const scope = { file: this.filePath(), change, held: true };
    try { return await publicationLock.run(scope, publish); }
    finally { scope.held = false; }
  }

  settleReplacedRoute(relId: string, change: MarketRouteChange, revision: string, userId: string | null, check: () => void): void {
    const target = change.legacyOrganization && change.next ? change.next : parsePluginInstallRelId(relId);
    if (!target) throw new Error('Invalid market installation target');
    check();
    const scoped = publicationLock.getStore();
    using lock = scoped?.held && scoped.file === this.filePath() && scoped.change === change
      ? null : acquireLedgerWriteLock(this.filePath());
    check();
    this.recoverPendingWrite();
    if (change.legacyOrganization) {
      const record = change.next;
      const receipts = new GhostInstallReceiptStore(() => path.resolve(this.filePath(), '../../ghost-install-state'));
      const approval = receipts.readForRecovery(relId);
      if (!record || !validMarketRouteChange(change, relId, record.sha256) || approval.state !== 'approved' ||
          approval.receipt.revision !== revision || approval.receipt.namespace !== record.namespace ||
          approval.receipt.packageSha256 !== record.sha256) throw new Error('Organization delivery receipt changed');
    }
    this.installationForLocalUninstall(target);
    const data = this.read();
    const current = data.installations[pluginLedgerRecordKey(target)];
    const next = change.next?.sourceIdBinding ? { ...change.next,
      sourceIdBinding: { ...change.next.sourceIdBinding, approval: 'approved:' + revision } } : change.next;
    if (change.simulatorSourceDigest !== undefined) {
      if (!next || !validMarketRouteChange(change, relId, next.sha256)) throw new Error('Invalid simulator migration');
      const ownerRoot = path.dirname(path.dirname(this.filePath()));
      const receipts = new GhostInstallReceiptStore(() => path.join(ownerRoot, 'ghost-install-state'));
      const approval = receipts.readForRecovery(relId);
      const marker = receipts.readPendingMutationSync(relId);
      if (approval.state !== 'approved' || marker.state !== 'valid' || marker.mutation.kind !== 'update')
        throw new Error('Simulator migration approval unavailable');
      const receipt = approval.receipt;
      const oldId = receipt.simulatorPreviousRelId;
      const release = receipt.simulatorMarketRelease;
      if (!oldId || !validSimulatorMigration(oldId, next.ghostId, next.namespace) ||
          marker.mutation.simulatorPreviousRelId !== oldId || marker.mutation.receiptRevision !== revision ||
          receipt.revision !== revision || receipt.packageSha256 !== next.sha256 ||
          release?.pluginId !== next.pluginId || release.releaseId !== next.releaseId ||
          fs.lstatSync(path.join(ownerRoot, 'cindy-brain', oldId), { bigint: true, throwIfNoEntry: false }))
        throw new Error('Simulator migration commit evidence changed');
      const old = this.installationForLocalUninstall({ ghostId: LEGACY_SIMULATOR_ID, namespace: null });
      if (!old && !data.installations[LEGACY_SIMULATOR_ID] && current && marketRouteDigest(current) === marketRouteDigest(next)) return;
      if (!old || !canReplaceSimulator(old, next, current) || old.organizationId !== null ||
          old.sha256 !== release.previousPackageSha256 || marketRouteDigest(old) !== change.simulatorSourceDigest ||
          (current ? marketRouteDigest(current) : null) !== change.previous)
        throwIpcError('PRECONDITION_FAILED', 'Simulator market installation changed');
      check();
      this.replaceRecord(data, old, next);
      if (userId) removeDefaultInstallOptOut(data, userId, next.pluginId);
      this.write(data);
      return;
    }
    if (next ? current && marketRouteDigest(current) === marketRouteDigest(next) : !current?.installed) return;
    if ((current ? marketRouteDigest(current) : null) !== change.previous)
      throwIpcError('PRECONDITION_FAILED', 'Market installation changed');
    if (next) {
      this.putRecord(data, next);
      if (userId) removeDefaultInstallOptOut(data, userId, next.pluginId);
      this.write(data);
    } else if (current) this.publishRemoval(current, null);
  }

  markRemovedRecordIfUnchanged(record: PluginMarketInstallationRecord, userId: string | null): boolean {
    if (!this.unchangedRemovalTarget(record)) return false;
    using lock = acquireLedgerWriteLock(this.filePath());
    if (!this.unchangedRemovalTarget(record)) return false;
    this.recoverPendingWrite();
    const current = this.unchangedRemovalTarget(record);
    if (!current) return false;
    this.publishRemoval(current, userId);
    return true;
  }

  installationForAuthorization(target: PluginMarketAuthorizationTarget): PluginMarketInstallationRecord | null {
    const lookup = this.lookupInstallationForAuthorization(target);
    if (lookup.kind === 'invalid') throw new Error('Plugin market ledger is unreadable');
    return lookup.kind === 'found' ? lookup.record : null;
  }

  lookupInstallationForAuthorization(target: PluginMarketAuthorizationTarget): PluginMarketAuthorizationLookup {
    return this.installationLookup(this.readFiles())(target);
  }

  installationForAuthorizationReadOnly(target: PluginMarketAuthorizationTarget): PluginMarketInstallationRecord | null {
    const files = this.readFilesReadOnly();
    const lookup = files ? this.installationLookup(files)(target) : { kind: 'invalid' as const };
    if (lookup.kind === 'invalid') throw new Error('Plugin market ledger is unreadable');
    return lookup.kind === 'found' ? lookup.record : null;
  }

  createReadOnlyLookup(): (target: PluginMarketAuthorizationTarget) => PluginMarketAuthorizationLookup {
    return this.installationLookup(this.readFiles());
  }

  createListingLookup(options?: { trackCurrent?: boolean }): {
    lookup: (target: PluginMarketAuthorizationTarget) => PluginMarketAuthorizationLookup;
    isDefaultInstallSuppressed: (userId: string, pluginId: string) => boolean;
    isCurrent: () => boolean;
  } {
    const files = this.readFiles();
    const captured = options?.trackCurrent === false ? null : JSON.stringify(files);
    const optOuts = this.mergeInstallations(files.main, files.custom, files.namespaced).defaultInstallOptOuts;
    return {
      lookup: this.installationLookup(files),
      isDefaultInstallSuppressed: (userId, pluginId) =>
        optOuts[userId]?.includes(pluginId) ?? false,
      isCurrent: () => {
        if (captured === null) return false;
        try {
          return captured === JSON.stringify(this.readFiles());
        } catch {
          return false;
        }
      },
    };
  }

  private installationLookup({ main, custom, namespaced }: ReturnType<PluginMarketLedger['readFiles']>):
    (target: PluginMarketAuthorizationTarget) => PluginMarketAuthorizationLookup {
    if (main.kind === 'invalid' || custom.kind === 'invalid' || namespaced.kind === 'invalid') {
      return () => ({ kind: 'invalid' });
    }
    const merged = this.mergeInstallations(main, custom, namespaced).installations;
    return (target) => {
      const precise = hasDeliveryNamespace(target);
      const record = precise
        ? merged[pluginLedgerRecordKey(target)] ?? null
        : this.recordForLookup(merged, target.ghostId);
      if (record) {
        if (precise && (record.ghostId !== target.ghostId ||
            (hasDeliveryNamespace(record) && record.namespace !== target.namespace) ||
            (target.namespace === null && record.scope === 'organization'))) {
          return { kind: 'absent' };
        }
        return { kind: 'found', record };
      }
      const mentionsUnparsedTarget = (file: InstallationsFileRead): boolean => {
        if (!precise) return rawMentionsGhost(file, target.ghostId);
        const raw = file.raw?.installations;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
        return Object.entries(raw).some(([key, value]) => {
          if (validRecord(value) && hasDeliveryNamespace(value) && value.namespace !== target.namespace) return false;
          if (!value || typeof value !== 'object' || Array.isArray(value)) {
            return key === pluginLedgerRecordKey(target);
          }
          const candidate = value as { ghostId?: unknown; namespace?: unknown };
          return key === pluginLedgerRecordKey(target) ||
            (candidate.ghostId === target.ghostId &&
              (!hasDeliveryNamespace(candidate) || candidate.namespace === target.namespace));
        });
      };
      return [main, custom, namespaced].some(mentionsUnparsedTarget)
        ? { kind: 'invalid' } : { kind: 'absent' };
    };
  }

  lookupInstallationForOidc(
    target: string | PluginMarketAuthorizationTarget,
    namespace?: string | null,
  ): PluginMarketAuthorizationLookup {
    return this.lookupInstallationForAuthorization(typeof target === 'string'
      ? { ghostId: target, ...(namespace !== undefined ? { namespace } : {}) }
      : target);
  }

  upsertInstallation(record: PluginMarketInstallationRecord): void {
    using lock = this.beginWrite();
    const data = this.read();
    this.putRecord(data, record);
    this.write(data);
  }

  upsertInstallationAndClearOptOut(record: PluginMarketInstallationRecord, userId: string): boolean {
    using lock = this.beginWrite();
    const data = this.read();
    this.putRecord(data, record);
    const cleared = removeDefaultInstallOptOut(data, userId, record.pluginId);
    this.write(data);
    return cleared;
  }

  clearOptOutIfStillInstalled(expected: PluginMarketInstallationRecord, userId: string): boolean {
    using lock = this.beginWrite();
    const data = this.read();
    const current = data.installations[pluginLedgerRecordKey(expected)];
    if (
      !current
      || !current.installed
      || !SERVER_SOURCES.has(current.source)
      || !sameInstallationRecord(current, expected)
      || !removeDefaultInstallOptOut(data, userId, current.pluginId)
    ) {
      return false;
    }
    this.write(data);
    return true;
  }

  migrateSimulatorInstallation(
    expected: PluginMarketInstallationRecord,
    next: PluginMarketInstallationRecord,
  ): boolean {
    using lock = this.beginWrite();
    const data = this.read();
    const current = data.installations[pluginLedgerRecordKey(expected)];
    const target = data.installations[pluginLedgerRecordKey(next)];
    if (!current || !sameInstallationRecord(current, expected) || !canReplaceSimulator(current, next, target)) return false;
    this.replaceRecord(data, current, withoutRemoteOperationBinding(next));
    this.write(data);
    return true;
  }

  attachRemoteOperationBinding(
    expected: PluginMarketInstallationRecord,
    binding: NonNullable<PluginMarketInstallationRecord['remoteOperationBinding']>,
  ): boolean {
    using lock = this.beginWrite();
    const data = this.read();
    const matches = Object.values(data.installations).filter((record) =>
      record.installed &&
      record.remoteOperationBinding === undefined &&
      record.pluginId === expected.pluginId &&
      record.ghostId === expected.ghostId &&
      (expected.namespace === undefined || record.namespace === expected.namespace) &&
      record.updatedAt === expected.updatedAt &&
      record.rawManifestSha256 === binding.rawManifestSha256 &&
      expected.rawManifestSha256 === binding.rawManifestSha256);
    if (matches.length !== 1) return false;
    this.replaceRecord(data, matches[0]!, { ...matches[0]!, remoteOperationBinding: binding });
    this.write(data);
    return true;
  }

  updateDefaultInstall(expected: PluginMarketInstallationRecord, defaultInstall: boolean): boolean {
    using lock = this.beginWrite();
    const data = this.read();
    const current = data.installations[pluginLedgerRecordKey(expected)];
    if (!current || !current.installed || !SERVER_SOURCES.has(current.source) ||
        current.defaultInstall === defaultInstall || !sameInstallationRecord(current, expected)) return false;
    data.installations[pluginLedgerRecordKey(current)] = { ...current, defaultInstall };
    this.write(data);
    return true;
  }

  updateOrganizationAdopted(expected: PluginMarketInstallationRecord, organizationAdopted: boolean): boolean {
    using lock = this.beginWrite();
    const data = this.read();
    const current = data.installations[pluginLedgerRecordKey(expected)];
    if (!current || !current.installed || !SERVER_SOURCES.has(current.source) || current.scope !== 'public' ||
        (current.organizationAdopted === true) === organizationAdopted || !sameInstallationRecord(current, expected)) return false;
    data.installations[pluginLedgerRecordKey(current)] = withOrganizationAdopted(current, organizationAdopted);
    this.write(data);
    return true;
  }

  backfillServerRoot(expected: PluginMarketInstallationRecord, serverRoot: string): boolean {
    using lock = this.beginWrite();
    const data = this.read();
    const current = data.installations[pluginLedgerRecordKey(expected)];
    if (!current || current.serverRoot || !sameInstallationRecord(current, expected)) return false;
    data.installations[pluginLedgerRecordKey(current)] = { ...current, serverRoot };
    this.write(data);
    return true;
  }

  stampNamespaceIfAbsent(ghostId: string, namespace: string | null): boolean {
    if (namespace !== null && !isValidPluginNamespace(namespace)) return false;
    using lock = this.beginWrite();
    const data = this.read();
    const current = uniqueInstalledRecordForGhostId(data.installations, ghostId);
    if (!current) return false;
    if (hasDeliveryNamespace(current)) {
      return current.namespace === namespace;
    }
    this.replaceRecord(data, current, { ...current, namespace });
    this.write(data);
    return true;
  }

  backfillMissingNamespacesFromCatalog(plugins: readonly {
    id: string;
    ghostId: string;
    scope: PluginMarketInstallationRecord['scope'];
    organizationId: string | null;
    namespace?: string | null;
  }[]): number {
    using lock = this.beginWrite();
    const data = this.read();
    let changed = 0;
    for (const plugin of plugins) {
      if (!hasDeliveryNamespace(plugin)) continue;
      const namespace = plugin.namespace ?? null;
      if (namespace === null) {
        if (plugin.scope === 'organization') continue;
      } else if (!isValidPluginNamespace(namespace)) continue;
      const matches = Object.values(data.installations).filter((record) =>
        record.installed &&
        record.pluginId === plugin.id &&
        record.ghostId === plugin.ghostId &&
        record.scope === plugin.scope &&
        record.organizationId === plugin.organizationId &&
        !hasDeliveryNamespace(record));
      if (matches.length !== 1) continue;
      this.replaceRecord(data, matches[0]!, { ...matches[0]!, namespace });
      changed += 1;
    }
    if (changed > 0) this.write(data);
    return changed;
  }

  hasInstalledRecordForGhostId(ghostId: string): boolean {
    return recordsForGhostId(this.read().installations, ghostId).some((record) => record.installed);
  }

  backfillRawManifestSha256(
    expected: PluginMarketInstallationRecord,
    rawManifestSha256: string,
  ): boolean {
    if (!/^[a-f0-9]{64}$/.test(rawManifestSha256)) return false;
    using lock = this.beginWrite();
    const data = this.read();
    const current = data.installations[pluginLedgerRecordKey(expected)];
    if (!current || !sameInstallationRecord(current, expected)) return false;
    if (current.rawManifestSha256 !== undefined) {
      return current.rawManifestSha256 === rawManifestSha256;
    }
    this.replaceRecord(data, current, { ...current, rawManifestSha256 });
    this.write(data);
    return true;
  }

  replaceManifestIdentityAfterPackageCommit(
    expected: PluginMarketInstallationRecord,
    manifestDigest: string,
    rawManifestSha256: string,
  ): boolean {
    if (!/^[a-f0-9]{64}$/.test(manifestDigest) || !/^[a-f0-9]{64}$/.test(rawManifestSha256)) {
      return false;
    }
    using lock = this.beginWrite();
    const data = this.read();
    const current = data.installations[pluginLedgerRecordKey(expected)];
    if (!current || !sameInstallationRecord(current, expected)) return false;
    this.replaceRecord(data, current, {
      ...withoutRemoteOperationBinding(current),
      manifestDigest,
      rawManifestSha256,
    });
    this.write(data);
    return true;
  }

  restoreInstallation(
    record: PluginMarketInstallationRecord,
    optOut?: { userId: string; suppressed: boolean },
  ): void {
    using lock = this.beginWrite();
    const data = this.read();
    this.putRecord(data, record);
    if (optOut) {
      const suppressedPluginIds = data.defaultInstallOptOuts[optOut.userId] ?? [];
      if (optOut.suppressed) {
        data.defaultInstallOptOuts[optOut.userId] = [
          ...new Set([...suppressedPluginIds, record.pluginId]),
        ];
      } else {
        removeDefaultInstallOptOut(data, optOut.userId, record.pluginId);
      }
    }
    this.write(data);
  }

  restoreDisconnectedInstallation(
    expected: PluginMarketInstallationRecord,
    userId: string,
    rawManifestSha256?: string,
  ): boolean {
    if (rawManifestSha256 !== undefined && !/^[a-f0-9]{64}$/.test(rawManifestSha256)) {
      return false;
    }
    using lock = this.beginWrite();
    const data = this.read();
    const current = data.installations[pluginLedgerRecordKey(expected)];
    if (
      !current
      || current.installed
      || (current.source !== 'market' && current.source !== 'legacy-adopted')
      || !sameInstallationRecord(current, expected)
    ) {
      return false;
    }
    this.replaceRecord(data, current, {
      ...withoutRemoteOperationBinding(current),
      source:
        current.scope === 'organization' && current.source === 'market'
          ? 'legacy-adopted'
          : current.source,
      installed: true,
      updatedAt: new Date().toISOString(),
      ...(rawManifestSha256 !== undefined ? { rawManifestSha256 } : {}),
    });
    removeDefaultInstallOptOut(data, userId, current.pluginId);
    this.write(data);
    return true;
  }

  markRemovedRecord(record: PluginMarketInstallationRecord, userId: string | null): void {
    using lock = this.beginWrite();
    this.publishRemoval(record, userId);
  }

  private publishRemoval(record: PluginMarketInstallationRecord, userId: string | null): void {
    const data = this.read();
    const current = data.installations[pluginLedgerRecordKey(record)];
    if (!current) return;
    this.replaceRecord(data, current, {
      ...withoutRemoteOperationBinding(current),
      installed: false,
      updatedAt: new Date().toISOString(),
    });
    if (userId) {
      data.defaultInstallOptOuts[userId] = [
        ...new Set([...(data.defaultInstallOptOuts[userId] ?? []), current.pluginId]),
      ];
    }
    this.write(data);
  }

  isDefaultInstallSuppressed(userId: string, pluginId: string): boolean {
    return this.read().defaultInstallOptOuts[userId]?.includes(pluginId) ?? false;
  }

  private recordForLookup(
    installations: Record<string, PluginMarketInstallationRecord>,
    id: string,
  ): PluginMarketInstallationRecord | null {
    if (
      id.startsWith(`${PLUGIN_NS_INSTALL_ROOT}/`) ||
      id.startsWith(`${PLUGIN_NS_INSTALL_ROOT}__`) ||
      id.startsWith(`${PLUGIN_ROOT_INSTALL_DIR}__`)
    ) {
      const parsed = parsePluginInstallRelId(id) ?? parsePluginStoragePart(id);
      return parsed ? installations[pluginLedgerRecordKey(parsed)] ?? null : null;
    }
    const root = installations[id];
    if (root && root.ghostId === id && !isOrgNamespaceRecord(root)) {
      if (root.installed) return root;
      return uniqueInstalledRecordForGhostId(installations, id) ?? root;
    }
    return uniqueRecordForGhostId(installations, id);
  }

  private putRecord(
    data: PluginMarketLedgerData,
    record: PluginMarketInstallationRecord,
  ): void {
    data.installations[pluginLedgerRecordKey(record)] = record;
  }

  private replaceRecord(
    data: PluginMarketLedgerData,
    previous: PluginMarketInstallationRecord,
    next: PluginMarketInstallationRecord,
  ): void {
    const previousKey = pluginLedgerRecordKey(previous);
    const nextKey = pluginLedgerRecordKey(next);
    if (previousKey !== nextKey) delete data.installations[previousKey];
    data.installations[nextKey] = next;
  }

  private write(data: PluginMarketLedgerData): void {
    for (const file of Object.values(this.readFiles())) {
      const raw = file.raw?.installations as Record<string, unknown> | undefined;
      if (file.kind === 'invalid' || Object.entries(raw ?? {}).some(([key, record]) =>
        !validRecord(record) || (key !== record.ghostId && key !== pluginLedgerRecordKey(record)),
      )) {
        throw new Error('Plugin market ledger is unreadable');
      }
    }
    const server: Record<string, PluginMarketInstallationRecord> = {};
    const custom: Record<string, PluginMarketInstallationRecord> = {};
    const namespaced: Record<string, PluginMarketInstallationRecord> = {};
    const byGhostId = new Map<string, PluginMarketInstallationRecord[]>();
    for (const record of Object.values(data.installations)) {
      const group = byGhostId.get(record.ghostId) ?? [];
      group.push(record);
      byGhostId.set(record.ghostId, group);
    }
    const place = (
      record: PluginMarketInstallationRecord,
      dest: Record<string, PluginMarketInstallationRecord>,
      key: string,
    ): void => {
      dest[key] = record;
    };
    for (const group of byGhostId.values()) {
      const orgRecords = group.filter(isOrgNamespaceRecord);
      const rootRecords = group.filter((record) => !isOrgNamespaceRecord(record));
      const collision = orgRecords.length > 0 && (rootRecords.length > 0 || orgRecords.length > 1);
      if (!collision) {
        for (const record of group) {
          const dest = isCustomRecord(record) ? custom : SERVER_SOURCES.has(record.source) ? server : null;
          if (dest) place(record, dest, record.ghostId);
        }
        continue;
      }
      for (const record of rootRecords) {
        const dest = isCustomRecord(record) ? custom : SERVER_SOURCES.has(record.source) ? server : null;
        if (dest) place(record, dest, record.ghostId);
      }
      for (const record of orgRecords) {
        namespaced[pluginLedgerRecordKey(record)] = record;
      }
    }
    const targets: LedgerWriteJournal['targets'] = {
      namespaced: JSON.stringify(
        { schemaVersion: LEDGER_SCHEMA_VERSION, installations: namespaced },
        null,
        2,
      ) + '\n',
      custom: JSON.stringify(
        { schemaVersion: LEDGER_SCHEMA_VERSION, installations: custom },
        null,
        2,
      ) + '\n',
      main: JSON.stringify(
        {
          schemaVersion: LEDGER_SCHEMA_VERSION,
          installations: server,
          defaultInstallOptOuts: data.defaultInstallOptOuts,
        },
        null,
        2,
      ) + '\n',
    };
    atomicWriteFileSync(
      this.pendingFilePath(),
      JSON.stringify({ schemaVersion: LEDGER_SCHEMA_VERSION, targets }, null, 2) + '\n',
    );
    try {
      atomicWriteFileSync(this.nsFilePath(), targets.namespaced);
      atomicWriteFileSync(this.customFilePath(), targets.custom);
      atomicWriteFileSync(this.filePath(), targets.main);
    } finally {
      ledgerWriteRevision++;
    }
    this.finishPendingWrite();
  }
}
