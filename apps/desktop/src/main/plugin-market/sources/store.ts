import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { MarketSource, MarketSourceConfig } from '../../../shared/pluginMarket.js';
import { marketSourceKey } from '../../../shared/pluginMarket.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../../utils/atomicWriteFile.js';

const SOURCES_SCHEMA_VERSION = 1;

function writeExclusiveBackupSync(targetPath: string, bytes: Buffer): void {
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(targetPath, flags, 0o600);
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } catch (error) {
    try {
      fs.closeSync(fd);
    } catch (closeError) {
      void closeError;
    }
    try {
      fs.rmSync(targetPath, { force: true });
    } catch (rmError) {
      void rmError;
    }
    throw error;
  }
  fs.closeSync(fd);
}

function hasMatchingCorruptBackup(filePath: string, mainBytes: Buffer, bakBytes: Buffer | null): boolean {
  const dir = path.dirname(filePath);
  const prefix = `${path.basename(filePath)}.corrupt-`;
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return false;
  }
  for (const name of entries) {
    if (!name.startsWith(prefix) || name.endsWith('.bak')) continue;
    const candidate = path.join(dir, name);
    try {
      if (!fs.readFileSync(candidate).equals(mainBytes)) continue;
      if (bakBytes !== null && !fs.readFileSync(`${candidate}.bak`).equals(bakBytes)) continue;
      return true;
    } catch {
      continue;
    }
  }
  return false;
}

function preserveCorruptFile(filePath: string): Buffer | null {
  const mainBytes = fs.readFileSync(filePath);
  const backupPath = `${filePath}.bak`;
  let bakBytes: Buffer | null = null;
  try {
    bakBytes = fs.readFileSync(backupPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
  }
  if (hasMatchingCorruptBackup(filePath, mainBytes, bakBytes)) return bakBytes;
  const aside = `${filePath}.corrupt-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  let wroteBackup = false;
  if (bakBytes !== null) {
    writeExclusiveBackupSync(`${aside}.bak`, bakBytes);
    wroteBackup = true;
  }
  try {
    writeExclusiveBackupSync(aside, mainBytes);
  } catch (error) {
    if (wroteBackup) {
      try {
        fs.rmSync(`${aside}.bak`, { force: true });
      } catch (rmError) {
        void rmError;
      }
    }
    throw error;
  }
  return bakBytes;
}

interface MarketSourcesData {
  schemaVersion: typeof SOURCES_SCHEMA_VERSION;
  sources: MarketSourceConfig[];
}

function emptySources(): MarketSourcesData {
  return { schemaVersion: SOURCES_SCHEMA_VERSION, sources: [] };
}

function validSource(value: unknown): value is MarketSource {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const source = value as Record<string, unknown>;
  if (source.type === 'local') {
    return typeof source.path === 'string' && source.path.length > 0;
  }
  if (source.type === 'git') {
    return (
      typeof source.url === 'string' &&
      source.url.length > 0 &&
      (source.ref === undefined || typeof source.ref === 'string') &&
      Array.isArray(source.sparsePaths) &&
      (source.sparsePaths as unknown[]).every((entry) => typeof entry === 'string')
    );
  }
  return false;
}

function validConfig(value: unknown): value is MarketSourceConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const config = value as Record<string, unknown>;
  return (
    typeof config.name === 'string' &&
    config.name.length > 0 &&
    typeof config.addedAt === 'string' &&
    (config.lastSyncedAt === null || typeof config.lastSyncedAt === 'string') &&
    (config.lastRevision === null || typeof config.lastRevision === 'string') &&
    validSource(config.source)
  );
}

function parseSources(text: string): MarketSourcesData | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (value.schemaVersion !== SOURCES_SCHEMA_VERSION || !Array.isArray(value.sources)) return null;
  return { schemaVersion: SOURCES_SCHEMA_VERSION, sources: value.sources.filter(validConfig) };
}

export class MarketSourceStore {
  constructor(private readonly filePathSource: string | (() => string), private readonly assertCurrent?: () => void) {}

  bind(filePath: string): MarketSourceStore {
    return typeof this.filePathSource === 'function'
      ? new MarketSourceStore(filePath, this.assertCurrent)
      : this;
  }

  private filePath(): string {
    return typeof this.filePathSource === 'function'
      ? this.filePathSource()
      : this.filePathSource;
  }

  list(options?: { repair: false }): MarketSourceConfig[] {
    return this.read(options).sources;
  }

  listStrict(options?: { repair: false }): MarketSourceConfig[] {
    return this.read({ ...options, strict: true }).sources;
  }

  get(name: string, options?: { repair: false }): MarketSourceConfig | null {
    return this.read(options).sources.find((source) => source.name === name) ?? null;
  }

  add(config: MarketSourceConfig): void {
    const { data, preserveExistingBackup } = this.readForAdd();
    data.sources = [...data.sources.filter((source) => source.name !== config.name), config];
    this.write(data, preserveExistingBackup);
  }

  update(name: string, patch: Partial<Pick<MarketSourceConfig, 'lastSyncedAt' | 'lastRevision'>>): void {
    const data = this.read();
    const index = data.sources.findIndex((source) => source.name === name);
    if (index < 0) return;
    data.sources[index] = { ...data.sources[index]!, ...patch };
    this.write(data);
  }

  remove(name: string): MarketSourceConfig | null {
    const data = this.read();
    const existing = data.sources.find((source) => source.name === name) ?? null;
    if (!existing) return null;
    data.sources = data.sources.filter((source) => source.name !== name);
    this.write(data);
    return existing;
  }

  hasEquivalent(source: MarketSource): boolean {
    return this.read().sources.some((config) => sourcesEqual(config.source, source));
  }

  private read(options?: { repair?: false; strict?: boolean }): MarketSourcesData {
    this.assertCurrent?.();
    const text = readAtomicFileSync(this.filePath(), options);
    if (text === null) return emptySources();
    const data = parseSources(text);
    if (!data && options?.strict) throw new Error('Market sources file is corrupt');
    return data ?? emptySources();
  }

  private readForAdd(): { data: MarketSourcesData; preserveExistingBackup: boolean } {
    this.assertCurrent?.();
    const file = this.filePath();
    const text = readAtomicFileSync(file);
    const data = text === null ? emptySources() : parseSources(text);
    if (data) return { data, preserveExistingBackup: false };
    const backup = preserveCorruptFile(file);
    const restored = backup && parseSources(backup.toString('utf8'));
    return { data: restored ?? emptySources(), preserveExistingBackup: restored !== null };
  }

  private write(data: MarketSourcesData, preserveExistingBackup = false): void {
    this.assertCurrent?.();
    atomicWriteFileSync(this.filePath(), `${JSON.stringify(data, null, 2)}\n`, { preserveExistingBackup });
  }
}

export function sourcesEqual(a: MarketSource, b: MarketSource): boolean {
  return marketSourceKey(a) === marketSourceKey(b);
}
