import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import {
  marketSourceKey,
  pluginMarketSourceIdentity,
  type MarketSource,
  type MarketSourceConfig,
  type MarketSourceSummary,
  type PluginMarketSourceIdentity,
} from '../../../shared/pluginMarket.js';
import { createLogger } from '../../logger.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../../utils/atomicWriteFile.js';
import {
  releaseCachePath,
  removeCachePath,
  retainCachePath,
  settleCachePathRemovals,
} from './cacheLease.js';
import { discoverMarketplace, type MarketDiscoveryReads, type DiscoveredMarketplace, type DiscoverError } from './discover.js';
import {
  MarketGitError,
  cloneMarketplace,
  currentRevision,
  defaultExecutor,
  describeGitFailure,
  isCleanMarketCheckout,
  fetchMarketplace,
  fullGitVersion,
  hasBranchConditionalConfig,
  locateGit,
  resolveFetchUrl,
  type GitExecutor,
} from './git.js';
import { fetchedSourceId, readFetchIdentity, writeFetchIdentity } from './fetchIdentity.js';
import { createMarketSourceIdOf, SOURCE_ID_KEY_DIR, type MarketSourceIdOf } from './sourceId.js';
import { checkGitPreflight as checkGitPreflightImpl } from './preflight.js';
import { parseMarketSource } from './parse.js';
import { MarketSourceStore } from './store.js';

export interface MarketSourceManagerDeps {
  store: MarketSourceStore;
  cloneRoot: string;
  gitExecutor?: GitExecutor;
  homeDir?: string;
  now?: () => string;
  sourceIdOf?: MarketSourceIdOf;
  readOnly?: true;
  discoveryReads?(root: string): MarketDiscoveryReads;
  assertCurrent?: () => void;
}

export interface DiscoveredSource {
  config: MarketSourceConfig;
  sourceIdentity: PluginMarketSourceIdentity | null;
  sourceId: string | null;
  result:
    | { ok: true; marketplace: DiscoveredMarketplace }
    | { ok: false; code: DiscoverError; detail?: string };
}

export function marketCloneSlug(name: string, source: MarketSource): string {
  const hash = crypto
    .createHash('sha256')
    .update(marketSourceKey(source))
    .digest('hex')
    .slice(0, 10);
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'market';
  return `${base}-${hash}`;
}

async function renameWithRetry(from: string, to: string, assertCurrent?: () => void): Promise<void> {
  const transient = new Set(['EBUSY', 'EACCES', 'EPERM', 'ENOTEMPTY']);
  for (let attempt = 0; ; attempt += 1) {
    try {
      assertCurrent?.();
      await fs.promises.rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (attempt >= 3 || !code || !transient.has(code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
}

function sameVersionName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export class MarketSourceManager {
  private readonly log = createLogger('plugin-market-sources');

  constructor(private readonly deps: MarketSourceManagerDeps) {}

  private now(): string {
    return this.deps.now?.() ?? new Date().toISOString();
  }

  private cacheSlot(config: Pick<MarketSourceConfig, 'name' | 'source'>): string {
    return path.join(this.deps.cloneRoot, marketCloneSlug(config.name, config.source));
  }

  private versionsDir(slot: string): string {
    return path.join(slot, 'versions');
  }

  private currentPointer(slot: string): string {
    return path.join(slot, 'current');
  }

  private incomingDir(slot: string): string {
    const nonce = process.platform === 'win32' ? crypto.randomBytes(12).toString('hex') : crypto.randomUUID();
    return path.join(slot, 'incoming', nonce);
  }

  private resolveCurrentVersionSync(
    config: Pick<MarketSourceConfig, 'name' | 'source'>,
  ): string | null {
    const slot = this.cacheSlot(config);
    const pointer = this.currentPointer(slot);
    if (fs.existsSync(pointer) || fs.existsSync(`${pointer}.bak`)) {
      try {
        const version = (readAtomicFileSync(pointer, { repair: !this.deps.readOnly }) ?? '').trim();
        if (
          version &&
          !version.includes('/') &&
          !version.includes('\\') &&
          version !== '..' &&
          version !== '.'
        ) {
          const dir = path.join(this.versionsDir(slot), version);
          if (fs.existsSync(dir)) return dir;
        }
        this.log.warn('marketplace cache pointer invalid', { name: config.name, version });
        return null;
      } catch (error) {
        this.log.error('failed to read marketplace cache pointer', {
          name: config.name,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
    }
    if (this.looksLikeLegacyCache(slot)) {
      if (this.deps.readOnly) return slot;
      const version = `legacy-${crypto.randomUUID()}`;
      const dir = path.join(this.versionsDir(slot), version);
      try {
        fs.mkdirSync(dir, { recursive: true });
        const keep = new Set(['versions', 'current', 'incoming']);
        for (const entry of fs.readdirSync(slot)) {
          if (keep.has(entry)) continue;
          const src = path.join(slot, entry);
          if (fs.lstatSync(src).isSymbolicLink()) continue;
          fs.renameSync(src, path.join(dir, entry));
        }
        atomicWriteFileSync(pointer, version);
        this.log.warn('migrated legacy marketplace cache layout', { name: config.name });
        return dir;
      } catch (error) {
        this.log.error('failed to migrate legacy marketplace cache', {
          name: config.name,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
    }
    return null;
  }

  private acquireCurrentVersion(
    config: Pick<MarketSourceConfig, 'name' | 'source'>,
  ): string | null {
    const dir = this.resolveCurrentVersionSync(config);
    if (!dir) return null;
    retainCachePath(dir);
    return dir;
  }

  private slotIsConfigured(slot: string): boolean {
    try {
      return this.deps.store.list().some((config) => this.cacheSlot(config) === slot);
    } catch {
      return true;
    }
  }

  private isCurrentVersionDir(dir: string): boolean {
    const slot = path.dirname(path.dirname(dir));
    try {
      const text = readAtomicFileSync(this.currentPointer(slot));
      if (text === null) return false;
      return sameVersionName(text.trim(), path.basename(dir));
    } catch {
      return true;
    }
  }

  private async withCurrentVersion<T>(
    config: Pick<MarketSourceConfig, 'name' | 'source'>,
    fn: (dir: string | null) => Promise<T>,
  ): Promise<T> {
    const dir = this.acquireCurrentVersion(config);
    if (!dir) return fn(null);
    try {
      return await fn(dir);
    } finally {
      releaseCachePath(dir);
    }
  }

  private async removeCacheDir(
    dir: string,
    options: { skipIf?: () => boolean } = {},
  ): Promise<void> {
    await removeCachePath(dir, {
      ...options,
      skipIf: () => {
        try { this.deps.assertCurrent?.(); } catch { return true; }
        return options.skipIf?.() ?? false;
      },
      onError: (error: unknown) => {
        this.log.warn('failed to remove marketplace cache directory', {
          target: path.basename(dir),
          error: error instanceof Error ? error.message : String(error),
        });
      },
    });
  }

  private looksLikeLegacyCache(slot: string): boolean {
    if (!fs.existsSync(slot)) return false;
    try {
      return fs.lstatSync(slot).isDirectory() && fs.existsSync(path.join(slot, '.agents'));
    } catch {
      return false;
    }
  }

  private activateVersion(slot: string, newVersion: string): void {
    this.deps.assertCurrent?.();
    atomicWriteFileSync(this.currentPointer(slot), newVersion);
  }

  private async pruneStaleVersions(slot: string): Promise<void> {
    let current: string;
    try {
      const text = readAtomicFileSync(this.currentPointer(slot));
      if (text === null) return;
      current = text.trim();
    } catch {
      return;
    }
    let entries: string[];
    try {
      entries = await fs.promises.readdir(this.versionsDir(slot));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (sameVersionName(entry, current)) continue;
      if (entry.includes('/') || entry.includes('\\') || entry === '..' || entry === '.') continue;
      const dir = path.join(this.versionsDir(slot), entry);
      await this.removeCacheDir(dir, { skipIf: () => this.isCurrentVersionDir(dir) });
    }
    await this.pruneStaleIncoming(slot);
  }

  private async pruneStaleIncoming(slot: string): Promise<void> {
    const root = path.join(slot, 'incoming');
    let entries: string[];
    try {
      entries = await fs.promises.readdir(root);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.includes('/') || entry.includes('\\') || entry === '..' || entry === '.') continue;
      await this.removeCacheDir(path.join(root, entry));
    }
  }

  private async pruneStaleCloneStaging(): Promise<void> {
    let entries: string[];
    try {
      entries = await fs.promises.readdir(this.deps.cloneRoot);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.startsWith('.incoming-') && !entry.startsWith('.staging-')) continue;
      await this.removeCacheDir(path.join(this.deps.cloneRoot, entry));
    }
  }

  async addSource(input: {
    source: string;
    ref?: string;
    sparsePaths?: string[];
  }): Promise<MarketSourceSummary> {
    const parsed = parseMarketSource(input, this.deps.homeDir ?? os.homedir());
    if (!parsed.ok) {
      throwIpcError('MARKET_SOURCE_INVALID', parsed.code);
    }
    const source = parsed.source;

    if (this.deps.store.hasEquivalent(source)) {
      throwIpcError('ALREADY_EXISTS', 'This marketplace source has already been added');
    }

    if (source.type === 'local') {
      let stat: fs.Stats;
      try {
        stat = fs.statSync(source.path);
      } catch {
        throwIpcError('MARKET_SOURCE_INVALID', 'LOCAL_SOURCE_NOT_DIRECTORY');
      }
      if (!stat!.isDirectory()) {
        throwIpcError('MARKET_SOURCE_INVALID', 'LOCAL_SOURCE_NOT_DIRECTORY');
      }
      return this.commitDiscoveredSource(source, source.path, null);
    }

    const preflight = await checkGitPreflightImpl(this.deps.gitExecutor);
    if (!preflight.ok) {
      throwIpcError('MARKET_GIT_UNAVAILABLE', preflight.version ?? 'git not found');
    }
    await this.pruneStaleCloneStaging();
    const incoming = path.join(this.deps.cloneRoot, `.incoming-${crypto.randomUUID()}`);
    let revision: string;
    try {
      revision = await this.cloneWithFetchIdentity(source, incoming);
    } catch (error) {
      if (error instanceof MarketGitError) {
        this.log.warn('marketplace clone failed', { code: error.code, detail: error.message });
        throwIpcError(error.code, error.message);
      }
      throw error;
    }
    try {
      return await this.commitDiscoveredSource(source, incoming, revision);
    } catch (error) {
      await this.removeCacheDir(incoming);
      throw error;
    }
  }

  private async commitDiscoveredSource(
    source: MarketSource,
    discoveredRoot: string,
    revision: string | null,
  ): Promise<MarketSourceSummary> {
    const discovered = await discoverMarketplace(discoveredRoot);
    if (!discovered.ok) {
      throwIpcError(discovered.code, discovered.detail ?? discovered.code);
    }
    const name = discovered.marketplace.name;
    if (this.deps.store.get(name)) {
      throwIpcError('ALREADY_EXISTS', `A marketplace named "${name}" has already been added`);
    }
    const config: MarketSourceConfig = {
      name,
      addedAt: this.now(),
      lastSyncedAt: this.now(),
      lastRevision: revision,
      source,
    };
    if (source.type === 'git') {
      const slot = this.cacheSlot(config);
      const version = crypto.randomUUID();
      const dir = path.join(this.versionsDir(slot), version);
      retainCachePath(slot);
      try {
        await this.removeCacheDir(slot, { skipIf: () => this.slotIsConfigured(slot) });
        await settleCachePathRemovals(slot);
        await fs.promises.mkdir(this.versionsDir(slot), { recursive: true });
        await renameWithRetry(discoveredRoot, dir, this.deps.assertCurrent);
        this.deps.assertCurrent?.();
        atomicWriteFileSync(this.currentPointer(slot), version);
        this.deps.assertCurrent?.();
        this.deps.store.add(config);
      } finally {
        releaseCachePath(slot);
      }
      return this.toSummary(config, discovered.marketplace);
    }
    this.deps.assertCurrent?.();
    this.deps.store.add(config);
    return this.toSummary(config, discovered.marketplace);
  }

  async removeSource(name: string): Promise<{ ok: true }> {
    this.deps.assertCurrent?.();
    const removed = this.deps.store.remove(name);
    if (!removed) {
      throwIpcError('NOT_FOUND', 'The marketplace source is not added');
    }
    if (removed.source.type === 'git') {
      const slot = this.cacheSlot(removed);
      await this.removeCacheDir(slot, { skipIf: () => this.slotIsConfigured(slot) });
    }
    return { ok: true };
  }

  private async gitDiagnostics(versionOutput: string) {
    const gitDir = this.deps.gitExecutor ? undefined : process.env.GIT_DIR;
    return {
      gitVersion: fullGitVersion(versionOutput),
      ...(await locateGit().catch(() => ({ gitLocation: 'unknown', gitPathBytes: null }))),
      gitDirSet: this.deps.gitExecutor ? null : gitDir !== undefined,
      gitDirBytes: gitDir === undefined ? null : Buffer.byteLength(gitDir),
    };
  }

  async refreshSource(name: string): Promise<MarketSourceSummary> {
    const config = this.deps.store.get(name);
    if (!config) {
      throwIpcError('NOT_FOUND', 'The marketplace source is not added');
    }

    if (config.source.type === 'local') {
      if (!fs.existsSync(config.source.path)) {
        throwIpcError('MARKET_SOURCE_INVALID', 'LOCAL_SOURCE_NOT_DIRECTORY');
      }
      const discovered = await discoverMarketplace(config.source.path);
      if (!discovered.ok) {
        throwIpcError(discovered.code, discovered.detail ?? discovered.code);
      }
      const syncedAt = this.now();
      this.deps.assertCurrent?.();
      this.deps.store.update(name, { lastSyncedAt: syncedAt });
      return this.toSummary({ ...config, lastSyncedAt: syncedAt }, discovered.marketplace);
    }

    let versionOutput = '';
    let versionFailure: ReturnType<typeof describeGitFailure> | undefined;
    const preflight = await checkGitPreflightImpl(async (args, options) => {
      try {
        const result = await (this.deps.gitExecutor ?? defaultExecutor)(args, options);
        versionOutput = result.stdout;
        return result;
      } catch (error) {
        versionFailure = describeGitFailure(error, args, options.cwd);
        throw error;
      }
    });
    if (!preflight.ok) {
      if (process.platform === 'win32') {
        this.log.warn('marketplace refresh git preflight failed', {
          code: 'MARKET_GIT_UNAVAILABLE',
          ...(await this.gitDiagnostics(versionOutput)),
          ...versionFailure,
        });
      }
      throwIpcError('MARKET_GIT_UNAVAILABLE', preflight.version ?? 'git not found');
    }
    const slot = this.cacheSlot(config);
    const gitSource = config.source;
    const newVersion = crypto.randomUUID();
    const newDir = path.join(this.versionsDir(slot), newVersion);
    const staging = [this.incomingDir(slot), this.incomingDir(slot)] as const;
    const [fastForwardDir, cloneDir] = staging;
    for (const dir of staging) retainCachePath(dir);
    try {
      await settleCachePathRemovals(slot);
      await fs.promises.mkdir(path.dirname(fastForwardDir), { recursive: true });
      await fs.promises.mkdir(this.versionsDir(slot), { recursive: true });
      this.deps.assertCurrent?.();
      const current = this.acquireCurrentVersion(config);
      let revision = '';
      let stagedDir = fastForwardDir;
      let fallbackReason = 'no-current-version';
      let discovered: Extract<Awaited<ReturnType<typeof discoverMarketplace>>, { ok: true }>;
      try {
        let fastForwarded = false;
        if (current) {
          try {
            fallbackReason = 'copy-cache';
            await fs.promises.cp(current, fastForwardDir, { recursive: true });
            fallbackReason = 'verify-fetch-identity';
            const sourceKey = marketSourceKey(gitSource);
            const before = await resolveFetchUrl('origin', this.deps.gitExecutor, fastForwardDir);
            this.deps.assertCurrent?.();
            await this.deps.sourceIdOf?.prepare?.();
            if (fetchedSourceId(before, sourceKey, this.deps.sourceIdOf) !== this.currentKeySourceId(await readFetchIdentity(current))) {
              throw new Error('The fetch address changed since the cached version');
            }
            fallbackReason = 'update-checkout';
            revision = await fetchMarketplace(
              current,
              gitSource.ref,
              this.deps.gitExecutor,
              fastForwardDir,
            );
            fallbackReason = 'record-fetch-identity';
            const after = await resolveFetchUrl('origin', this.deps.gitExecutor, fastForwardDir);
            await writeFetchIdentity(fastForwardDir, {
              resolved: before && before === after ? before : null,
              revision,
              sourceKey,
              sourceIdOf: this.deps.sourceIdOf,
            });
            fastForwarded = true;
          } catch (error) {
            if (error instanceof MarketGitError) fallbackReason = `${fallbackReason}:${error.code}`;
          }
        }
        if (!fastForwarded) {
          stagedDir = cloneDir;
          try {
            revision = await this.cloneWithFetchIdentity(gitSource, cloneDir);
          } catch (error) {
            if (error instanceof MarketGitError) {
              if (process.platform === 'win32') {
                this.log.warn('marketplace refresh clone failed', {
                  fallbackReason,
                  code: error.code,
                  ...(await this.gitDiagnostics(versionOutput)),
                  ...error.diagnostics,
                });
              }
              throwIpcError(error.code, error.message);
            }
            throw error;
          }
        }
        const staged = await discoverMarketplace(stagedDir);
        if (!staged.ok) {
          throwIpcError(staged.code, staged.detail ?? staged.code);
        }
        discovered = staged;
      } finally {
        if (current) releaseCachePath(current);
      }
      retainCachePath(newDir);
      try {
        try {
          await renameWithRetry(stagedDir, newDir, this.deps.assertCurrent);
          this.activateVersion(slot, newVersion);
        } catch (error) {
          await this.removeCacheDir(newDir, { skipIf: () => this.isCurrentVersionDir(newDir) });
          throw error;
        }
        const syncedAt = this.now();
        try {
          this.deps.assertCurrent?.();
          this.deps.store.update(name, { lastSyncedAt: syncedAt, lastRevision: revision });
        } catch (error) {
          this.log.error('failed to persist marketplace sync metadata', {
            name,
            error: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
        await this.pruneStaleVersions(slot);
        return this.toSummary(
          { ...config, lastSyncedAt: syncedAt, lastRevision: revision },
          discovered.marketplace,
        );
      } finally {
        releaseCachePath(newDir);
      }
    } finally {
      for (const dir of staging) releaseCachePath(dir);
      for (const dir of staging) await this.removeCacheDir(dir);
    }
  }

  getConfig(name: string): MarketSourceConfig | null {
    return this.deps.store.get(name, this.deps.readOnly ? { repair: false } : undefined);
  }

  localSourceIdOf(sourceKey: string): string | null {
    return this.deps.sourceIdOf?.({ kind: 'local', sourceKey }) ?? null;
  }

  sourceKeyId(): string | null {
    return this.deps.sourceIdOf?.keyId() ?? null;
  }

  private currentKeySourceId(record: { sourceId: string | null; keyId: string | null } | null): string | null {
    const keyId = this.sourceKeyId();
    return record?.sourceId && keyId && record.keyId === keyId ? record.sourceId : null;
  }

  private async sourceFactsAt(
    config: MarketSourceConfig,
    root: string, expectedRevision?: string,
  ): Promise<Pick<DiscoveredSource, 'sourceIdentity' | 'sourceId'>> {
    this.deps.assertCurrent?.();
    await this.deps.sourceIdOf?.prepare?.();
    if (this.deps.readOnly) this.deps.assertCurrent?.();
    const record = config.source.type === 'git' ? await readFetchIdentity(root, expectedRevision) : null;
    if (this.deps.readOnly) this.deps.assertCurrent?.();
    const sourceId = config.source.type === 'local'
      ? this.localSourceIdOf(marketSourceKey(config.source))
      : this.currentKeySourceId(record);
    return {
      sourceId,
      sourceIdentity: pluginMarketSourceIdentity(config.source, {
        sourceId,
        fetchedRepository: record?.repository ?? null,
      }),
    };
  }

  private async cloneWithFetchIdentity(
    source: Extract<MarketSource, { type: 'git' }>,
    dest: string,
  ): Promise<string> {
    const executor = this.deps.gitExecutor;
    const samples: Array<string | null> = [await resolveFetchUrl(source.url, executor)];
    let branchConditional = await hasBranchConditionalConfig(executor);
    this.deps.assertCurrent?.();
    const revision = await cloneMarketplace(
      {
        url: source.url,
        ...(source.ref ? { ref: source.ref } : {}),
        sparsePaths: source.sparsePaths,
      },
      dest,
      executor,
      async (repoDir, phase) => {
        samples.push(await resolveFetchUrl('origin', executor, repoDir));
        if (phase === 'cloned' && !branchConditional) branchConditional = await hasBranchConditionalConfig(executor, repoDir);
      },
    );
    samples.push(await resolveFetchUrl(source.url, executor));
    const [first] = samples;
    const verified = !branchConditional && first && samples.every((sample) => sample === first) ? first : null;
    await this.recordFetchIdentity(dest, source, verified, revision);
    return revision;
  }

  private async recordFetchIdentity(
    dir: string,
    source: MarketSource,
    resolved: string | null,
    revision: string,
  ): Promise<void> {
    try {
      this.deps.assertCurrent?.();
      await this.deps.sourceIdOf?.prepare?.();
      await writeFetchIdentity(dir, { resolved, revision, sourceKey: marketSourceKey(source), sourceIdOf: this.deps.sourceIdOf });
    } catch {
    }
  }

  async withDiscoveredSource<T>(
    name: string,
    fn: (discovered: DiscoveredSource) => Promise<T>,
    options?: { verifyGitRevision: boolean },
  ): Promise<T> {
    const config = this.deps.store.get(name, this.deps.readOnly ? { repair: false } : undefined);
    if (!config) {
      throwIpcError('NOT_FOUND', 'The marketplace source is not added');
    }
    return this.withMarketRoot(config!, async (root, reads) => {
      if (!root || !fs.existsSync(root)) {
        return fn({
          config: config!,
          sourceIdentity: null,
          sourceId: null,
          result: { ok: false, code: 'MARKET_SOURCE_INVALID', detail: 'market root missing' },
        });
      }
      if (options?.verifyGitRevision && config.source.type === 'git') {
        const head = await currentRevision(root, this.deps.gitExecutor);
        if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(head) || head !== config.lastRevision ||
            !(await isCleanMarketCheckout(root, this.deps.gitExecutor)))
          throwIpcError('PRECONDITION_FAILED', 'The selected marketplace revision changed');
        this.deps.assertCurrent?.();
      }
      const discovered = await discoverMarketplace(root, reads);
      return fn({
        config: config!,
        ...(await this.sourceFactsAt(config!, root, options?.verifyGitRevision ? config.lastRevision ?? undefined : undefined)),
        result: discovered.ok
          ? { ok: true, marketplace: discovered.marketplace }
          : {
              ok: false,
              code: discovered.code,
              ...(discovered.detail ? { detail: discovered.detail } : {}),
            },
      });
    });
  }

  async discoverSource(name: string): Promise<DiscoveredSource> {
    return this.withDiscoveredSource(name, async (discovered) => discovered);
  }

  async listSources(): Promise<MarketSourceSummary[]> {
    const discovered = await this.discoverAll();
    return discovered.map((entry) =>
      entry.result.ok
        ? this.toSummary(entry.config, entry.result.marketplace)
        : {
            ...entry.config,
            pluginCount: 0,
            skippedCount: 0,
            unreadableCount: 0,
            status: 'error' as const,
            errorCode: entry.result.code,
          },
    );
  }

  async forEachDiscoveredSource(fn: (entry: DiscoveredSource) => Promise<void>): Promise<void> {
    const configs = this.deps.store.list(this.deps.readOnly ? { repair: false } : undefined);
    for (const config of configs) {
      await this.withMarketRoot(config, async (root, reads) => {
        if (!root || !fs.existsSync(root)) {
          await fn({
            config,
            sourceIdentity: null,
            sourceId: null,
            result: { ok: false, code: 'MARKET_SOURCE_INVALID', detail: 'market root missing' },
          });
          return;
        }
        const discovered = await discoverMarketplace(root, reads);
        await fn({
          config,
          ...(await this.sourceFactsAt(config, root)),
          result: discovered.ok
            ? { ok: true, marketplace: discovered.marketplace }
            : {
                ok: false,
                code: discovered.code,
                ...(discovered.detail ? { detail: discovered.detail } : {}),
              },
        });
      });
    }
  }

  async discoverAll(): Promise<DiscoveredSource[]> {
    const configs = this.deps.store.list(this.deps.readOnly ? { repair: false } : undefined);
    const results: DiscoveredSource[] = [];
    for (const config of configs) {
      await this.withMarketRoot(config, async (root, reads) => {
        if (!root || !fs.existsSync(root)) {
          results.push({
            config,
            sourceIdentity: null,
            sourceId: null,
            result: { ok: false, code: 'MARKET_SOURCE_INVALID', detail: 'market root missing' },
          });
          return;
        }
        const discovered = await discoverMarketplace(root, reads);
        results.push({
          config,
          ...(await this.sourceFactsAt(config, root)),
          result: discovered.ok
            ? { ok: true, marketplace: discovered.marketplace }
            : {
                ok: false,
                code: discovered.code,
                ...(discovered.detail ? { detail: discovered.detail } : {}),
              },
        });
      });
    }
    return results;
  }

  private async readOnlyVersion(config: MarketSourceConfig, reads: MarketDiscoveryReads): Promise<string | null> {
    const slot = this.cacheSlot(config);
    const pointer = this.currentPointer(slot);
    try {
      reads.directory(slot);
      for (const candidate of [pointer, pointer + '.bak']) {
        let version: string;
        try { version = (await reads.read(candidate, 4096)).bytes.toString('utf8').trim(); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw error;
        }
        if (!version || version === '.' || version === '..' || /[\\/]/.test(version)) return null;
        const selected = path.join(this.versionsDir(slot), version);
        reads.directory(selected);
        return selected;
      }
      reads.directory(path.join(slot, '.agents'));
      return slot;
    } catch {
      this.deps.assertCurrent?.();
      return null;
    }
  }

  private async withMarketRoot<T>(
    config: MarketSourceConfig,
    fn: (root: string | null, reads?: MarketDiscoveryReads) => Promise<T>,
  ): Promise<T> {
    if (this.deps.readOnly) {
      const check = () => {
        this.deps.assertCurrent?.();
        const live = this.deps.store.get(config.name, { repair: false });
        if (!live || JSON.stringify(live) !== JSON.stringify(config)) throwIpcError('PRECONDITION_FAILED', 'Market source changed');
      };
      check();
      const local = config.source.type === 'local' ? config.source.path : null;
      let reads: MarketDiscoveryReads;
      try {
        if (!this.deps.discoveryReads) throw new Error('Protected source reads unavailable');
        reads = this.deps.discoveryReads(local ?? path.dirname(this.deps.cloneRoot));
      } catch {
        check();
        return fn(null);
      }
      const selectRoot = () => local !== null ? local : this.readOnlyVersion(config, reads);
      const root = await selectRoot();
      const value = await fn(root, reads);
      if (root !== null) reads.directory(root);
      if (await selectRoot() !== root) throw new Error('Market source changed during discovery');
      check();
      return value;
    }
    if (config.source.type === 'local') return fn(config.source.path);
    return this.withCurrentVersion(config, fn);
  }

  private toSummary(
    config: MarketSourceConfig,
    marketplace: DiscoveredMarketplace,
  ): MarketSourceSummary {
    return {
      ...config,
      pluginCount: marketplace.plugins.length,
      skippedCount: marketplace.skippedCount,
      unreadableCount: marketplace.unreadableCount,
      status: 'ok',
      errorCode: null,
    };
  }
}

export function readOnlyMarketSources(directory: string, check: () => void, discoveryReads: (root: string) => MarketDiscoveryReads,
  store = new MarketSourceStore(path.join(directory, 'sources.v1.json'))) {
  check();
  return new MarketSourceManager({
    store, cloneRoot: path.join(directory, 'sources'), assertCurrent: check, readOnly: true, discoveryReads,
    sourceIdOf: createMarketSourceIdOf(path.join(directory, SOURCE_ID_KEY_DIR), check, { readOnly: true }),
  });
}
