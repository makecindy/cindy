import type { MarketSource, MarketSourceConfig } from '../../../shared/pluginMarket.js';
import { marketSourceKey } from '../../../shared/pluginMarket.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../../utils/atomicWriteFile.js';

const SOURCES_SCHEMA_VERSION = 1;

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

  get(name: string, options?: { repair: false }): MarketSourceConfig | null {
    return this.read(options).sources.find((source) => source.name === name) ?? null;
  }

  add(config: MarketSourceConfig): void {
    const data = this.read();
    data.sources = [...data.sources.filter((source) => source.name !== config.name), config];
    this.write(data);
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

  private read(options?: { repair: false }): MarketSourcesData {
    this.assertCurrent?.();
    const text = readAtomicFileSync(this.filePath(), options);
    if (text === null) return emptySources();
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return emptySources();
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptySources();
    const value = raw as Record<string, unknown>;
    if (value.schemaVersion !== SOURCES_SCHEMA_VERSION) return emptySources();
    if (!Array.isArray(value.sources)) return emptySources();
    return { schemaVersion: SOURCES_SCHEMA_VERSION, sources: value.sources.filter(validConfig) };
  }

  private write(data: MarketSourcesData): void {
    this.assertCurrent?.();
    atomicWriteFileSync(this.filePath(), `${JSON.stringify(data, null, 2)}\n`);
  }
}

export function sourcesEqual(a: MarketSource, b: MarketSource): boolean {
  return marketSourceKey(a) === marketSourceKey(b);
}
