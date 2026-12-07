/**
 * Settings reader — reads user-default and project-level plugin preferences from disk,
 * with simple mtime+size-based in-memory caching.
 *
 * Project settings: <workingDir>/.claude/settings.json → xdtMaker.builtinTools.{id}
 * User defaults: <userData>/builtin-tools-settings.json → builtinTools.{id}
 *
 * Sync path (readProjectPluginSetting) is used by the MCP provider isEnabled
 * gate during session start. Async path is used by IPC handlers.
 *
 * All read errors (missing file, bad JSON, wrong shape) are logged as warnings
 * and treated as "no override" — the caller falls through to the next priority tier.
 */

import * as fs from 'node:fs';
import path from 'node:path';
import type { PluginId, XdtMakerSettings } from './types.js';

import { inspectSettingsJson, isSettingsRecord } from '../inspect-settings-json.js';
import { createOverrideSettingsFile, type OverrideSettingsCommitOptions } from '../override-settings-file.js';

export interface SettingsReaderDeps {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  logger: { warn: (...args: any[]) => void };
  userDataPath?: string;
}

interface ProjectCacheEntry {
  settings: Map<PluginId, boolean>;
  mtimeMs: number;
  size: number;
}

const settingsPathQueues = new Map<string, Promise<void>>();

/**
 * Serialize in-process writers per canonical settings file path on top of the
 * cross-process lock, so concurrent toggles in the same process never race or
 * drop each other's updates.
 */
async function withSettingsPathQueue<T>(filePath: string, run: () => Promise<T>): Promise<T> {
  const key = path.resolve(filePath);
  const previous = settingsPathQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => gate);
  settingsPathQueues.set(key, tail);
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (settingsPathQueues.get(key) === tail) settingsPathQueues.delete(key);
  }
}

export class SettingsReader {
  private log: SettingsReaderDeps['logger'];
  private userDataPath?: string;

  /** project-settings cache keyed by workingDir. Invalidated on mtime OR size change. */
  private projectCache = new Map<string, ProjectCacheEntry>();
  private globalCache: ProjectCacheEntry | null = null;

  /** Shared locked store for user-default settings (both cloud commits and local toggles). */
  private globalStore = createOverrideSettingsFile<Record<string, unknown>>({
    filePath: () => this.getGlobalSettingsPath(), defaults: {},
    normalize: raw => ({ ...raw as Record<string, unknown> }),
    preserveUnreadableFile: true, maxBytes: 64 * 1024,
    validateOverrides: raw => {
      for (const key of ['builtinTools', 'plugins']) {
        if (raw[key] === undefined) continue;
        if (!isSettingsRecord(raw[key])) throw new Error('Invalid tool settings');
        for (const value of Object.values(raw[key])) {
          if (!isSettingsRecord(value) || typeof value.enabled !== 'boolean') throw new Error('Invalid tool preference');
        }
      }
    },
    log: { info: () => {}, warn: () => {} }, label: 'builtin-tools',
  });

  inspectUserDefaults() { return this.globalStore.inspect(); }

  private projectStore(workingDir: string) {
    return createOverrideSettingsFile<Record<string, unknown>>({
      filePath: () => path.join(workingDir, '.claude', 'settings.json'), defaults: {}, normalize: raw => ({ ...raw as Record<string, unknown> }),
      preserveUnreadableFile: true, maxBytes: 1024 * 1024,
      validateOverrides: raw => {
        if (raw.xdtMaker === undefined) return;
        if (!isSettingsRecord(raw.xdtMaker)) throw new Error('Invalid project settings');
        for (const key of ['builtinTools', 'plugins']) {
          const tools = raw.xdtMaker[key]; if (tools === undefined) continue;
          if (!isSettingsRecord(tools) || Object.values(tools).some(value => !isSettingsRecord(value) || typeof value.enabled !== 'boolean')) throw new Error('Invalid tool settings');
        }
      }, log: { info() {}, warn() {} }, label: 'project-builtin-tools',
    });
  }
  inspectProjectSettings(workingDir: string) { return this.projectStore(workingDir).inspect(); }
  async commitProjectSettings(workingDir: string, change: { set?: Record<string, boolean>; clear?: string[] }, options?: OverrideSettingsCommitOptions) {
    const settingsPath = path.join(workingDir, '.claude', 'settings.json');
    return withSettingsPathQueue(settingsPath, async () => {
      const state = await this.projectStore(workingDir).commitAtomic(current => {
        const maker = { ...((current.value.xdtMaker ?? {}) as Record<string, unknown>) };
        const values = { ...(maker.builtinTools ?? maker.plugins ?? {}) as Record<string, unknown> };
        for (const key of change.clear ?? []) delete values[key];
        for (const [key, enabled] of Object.entries(change.set ?? {})) values[key] = { ...(isSettingsRecord(values[key]) ? values[key] : {}), enabled };
        delete maker.plugins;
        if (Object.keys(values).length) maker.builtinTools = values; else delete maker.builtinTools;
        return Object.keys(maker).length ? { set: { xdtMaker: maker } } : { clear: ['xdtMaker'] };
      }, options);
      this.projectCache.delete(workingDir);
      return state;
    });
  }

  async commitUserDefaults(change: { set?: Record<string, boolean>; clear?: string[] }, options?: OverrideSettingsCommitOptions) {
    return withSettingsPathQueue(this.getGlobalSettingsPath(), async () => {
      const result = await this.globalStore.commitAtomic(state => {
        const root = state.value;
        const values = { ...(root.builtinTools ?? root.plugins ?? {}) as Record<string, unknown> };
        for (const key of change.clear ?? []) delete values[key];
        for (const [key, enabled] of Object.entries(change.set ?? {})) {
          values[key] = { ...(isSettingsRecord(values[key]) ? values[key] : {}), enabled };
        }
        // Copy all legacy entries before retiring the legacy alias; preserve unrelated root keys.
        return { set: Object.keys(values).length ? { builtinTools: values } : {},
          clear: Object.keys(values).length ? ['plugins'] : ['builtinTools', 'plugins'] };
      }, options);
      this.globalCache = null;
      return result;
    });
  }

  constructor(deps: SettingsReaderDeps) {
    this.log = deps.logger;
    this.userDataPath = deps.userDataPath;
  }

  /** Fresh, non-caching inspection of only explicitly admitted built-in ids. */
  inspectGlobal(knownIds: readonly string[]) {
    if (!this.userDataPath) return { status: 'unavailable' as const };
    return this.inspectKnownFile(path.join(this.userDataPath, 'builtin-tools-settings.json'), knownIds, false);
  }

  /** Caller supplies already-known workspaces; this method never discovers directories. */
  inspectProject(workingDir: string, knownIds: readonly string[]) {
    if (!path.isAbsolute(workingDir)) return { status: 'unavailable' as const };
    return this.inspectKnownFile(path.join(workingDir, '.claude', 'settings.json'), knownIds, true);
  }

  private inspectKnownFile(filePath: string, knownIds: readonly string[], project: boolean) {
    return inspectSettingsJson(filePath, (raw) => {
      const section = project ? raw.xdtMaker : raw;
      if (section === undefined) return new Map<string, boolean>();
      if (!isSettingsRecord(section)) throw new Error('invalid section');
      const tools = section.builtinTools ?? section.plugins;
      if (tools === undefined) return new Map<string, boolean>();
      if (!isSettingsRecord(tools)) throw new Error('invalid builtin tools');
      const result = new Map<string, boolean>();
      for (const id of knownIds) {
        if (!Object.prototype.hasOwnProperty.call(tools, id)) continue;
        const item = tools[id];
        if (!isSettingsRecord(item) || typeof item.enabled !== 'boolean') throw new Error('invalid builtin setting');
        result.set(id, item.enabled);
      }
      return result;
    });
  }

  // ── Global settings ───────────────────────────────────────────────────────

  readGlobalPluginSetting(pluginId: PluginId): boolean | null {
    const entry = this.loadGlobalSettingsSync();
    if (!entry) return null;
    const val = entry.settings.get(pluginId);
    return val !== undefined ? val : null;
  }

  async writeGlobalPluginSetting(
    pluginId: PluginId,
    enabled: boolean,
    options?: { assertWritable?: () => void },
  ): Promise<void> {
    options?.assertWritable?.();
    const settingsPath = this.getGlobalSettingsPath();
    await withSettingsPathQueue(settingsPath, async () => {
      await this.globalStore.commitAtomic((_state, overrides) => {
        const builtinTools = isSettingsRecord(overrides.builtinTools)
          ? { ...overrides.builtinTools }
          : {};
        const prevEntry = builtinTools[pluginId];
        builtinTools[pluginId] = { ...(isSettingsRecord(prevEntry) ? prevEntry : {}), enabled };
        return { set: { builtinTools } };
      }, { assertWritable: options?.assertWritable });
      this.globalCache = null;
    });
  }

  async clearGlobalPluginSetting(
    pluginId: PluginId,
    options?: { assertWritable?: () => void },
  ): Promise<void> {
    options?.assertWritable?.();
    const settingsPath = this.getGlobalSettingsPath();
    await withSettingsPathQueue(settingsPath, async () => {
      options?.assertWritable?.();
      if (!fs.existsSync(settingsPath) && !fs.existsSync(`${settingsPath}.lock`)) return;
      await this.globalStore.commitAtomic((_state, overrides) => {
        const builtinTools = isSettingsRecord(overrides.builtinTools)
          ? { ...overrides.builtinTools }
          : undefined;
        const legacyPlugins = isSettingsRecord(overrides.plugins)
          ? { ...overrides.plugins }
          : undefined;
        const hadBuiltin = builtinTools ? Object.prototype.hasOwnProperty.call(builtinTools, pluginId) : false;
        const hadLegacy = legacyPlugins ? Object.prototype.hasOwnProperty.call(legacyPlugins, pluginId) : false;
        if (!hadBuiltin && !hadLegacy) return {};
        const set: Record<string, unknown> = {};
        const clear: string[] = [];
        if (hadBuiltin && builtinTools) {
          delete builtinTools[pluginId];
          if (Object.keys(builtinTools).length > 0 || Object.keys(legacyPlugins ?? {}).some(id => id !== pluginId)) {
            set.builtinTools = builtinTools;
          } else clear.push('builtinTools');
        }
        if (hadLegacy && legacyPlugins) {
          delete legacyPlugins[pluginId];
          if (Object.keys(legacyPlugins).length > 0) set.plugins = legacyPlugins;
          else clear.push('plugins');
        }
        return {
          ...(Object.keys(set).length > 0 ? { set } : {}),
          ...(clear.length > 0 ? { clear } : {}),
        };
      }, { assertWritable: options?.assertWritable });
      this.globalCache = null;
    });
  }

  // ── Project settings ──────────────────────────────────────────────────────

  /**
   * Synchronous read of a single project-level plugin override.
   * Uses mtime-based caching; first read for a workingDir does sync file IO.
   */
  readProjectPluginSetting(workingDir: string, pluginId: PluginId): boolean | null {
    const entry = this.loadProjectSettingsSync(workingDir);
    if (!entry) return null;
    const val = entry.settings.get(pluginId);
    return val !== undefined ? val : null;
  }

  /** Sync read of ALL project plugin overrides for a working dir. */
  readAllProjectOverrides(workingDir: string): Map<PluginId, boolean> {
    const entry = this.loadProjectSettingsSync(workingDir);
    return entry ? new Map(entry.settings) : new Map();
  }

  /** Same as readProjectPluginSetting but async (for IPC handlers). */
  async readProjectPluginSettingAsync(workingDir: string, pluginId: PluginId): Promise<boolean | null> {
    return this.readProjectPluginSetting(workingDir, pluginId);
  }

  /** Write a project-level plugin override to .claude/settings.json. */
  async writeProjectPluginSetting(
    workingDir: string,
    pluginId: PluginId,
    enabled: boolean,
    options?: { assertWritable?: () => void },
  ): Promise<void> {
    options?.assertWritable?.();
    const settingsPath = path.join(workingDir, '.claude', 'settings.json');
    await withSettingsPathQueue(settingsPath, async () => {
      await this.projectStore(workingDir).commitAtomic((_state, overrides) => {
        const xdtMaker = isSettingsRecord(overrides.xdtMaker) ? { ...overrides.xdtMaker } : {};
        const builtinTools = isSettingsRecord(xdtMaker.builtinTools)
          ? { ...xdtMaker.builtinTools }
          : {};
        const prevEntry = builtinTools[pluginId];
        builtinTools[pluginId] = { ...(isSettingsRecord(prevEntry) ? prevEntry : {}), enabled };
        xdtMaker.builtinTools = builtinTools;
        return { set: { xdtMaker } };
      }, { assertWritable: options?.assertWritable });
      // Invalidate cache for this workingDir
      this.projectCache.delete(workingDir);
    });
  }

  /** Remove a project-level override so the plugin follows the user/product default again. */
  async clearProjectPluginSetting(
    workingDir: string,
    pluginId: PluginId,
    options?: { assertWritable?: () => void },
  ): Promise<void> {
    options?.assertWritable?.();
    const settingsPath = path.join(workingDir, '.claude', 'settings.json');
    await withSettingsPathQueue(settingsPath, async () => {
      options?.assertWritable?.();
      if (!fs.existsSync(settingsPath) && !fs.existsSync(`${settingsPath}.lock`)) return;
      await this.projectStore(workingDir).commitAtomic((_state, overrides) => {
        const xdtMaker = isSettingsRecord(overrides.xdtMaker) ? { ...overrides.xdtMaker } : {};
        const builtinTools = isSettingsRecord(xdtMaker.builtinTools)
          ? { ...xdtMaker.builtinTools }
          : undefined;
        const legacyPlugins = isSettingsRecord(xdtMaker.plugins)
          ? { ...xdtMaker.plugins }
          : undefined;
        const hadBuiltinOverride = builtinTools ? Object.prototype.hasOwnProperty.call(builtinTools, pluginId) : false;
        const hadLegacyOverride = legacyPlugins ? Object.prototype.hasOwnProperty.call(legacyPlugins, pluginId) : false;
        if (!hadBuiltinOverride && !hadLegacyOverride) return {};
        if (hadBuiltinOverride && builtinTools) {
          delete builtinTools[pluginId];
          if (Object.keys(builtinTools).length > 0 || Object.keys(legacyPlugins ?? {}).some(id => id !== pluginId)) {
            xdtMaker.builtinTools = builtinTools;
          } else delete xdtMaker.builtinTools;
        }
        if (hadLegacyOverride && legacyPlugins) {
          delete legacyPlugins[pluginId];
          if (Object.keys(legacyPlugins).length > 0) xdtMaker.plugins = legacyPlugins;
          else delete xdtMaker.plugins;
        }
        return Object.keys(xdtMaker).length > 0 ? { set: { xdtMaker } } : { clear: ['xdtMaker'] };
      }, { assertWritable: options?.assertWritable });
      this.projectCache.delete(workingDir);
    });
  }

  private getGlobalSettingsPath(): string {
    const base = this.userDataPath ?? process.cwd();
    return path.join(base, 'builtin-tools-settings.json');
  }

  private loadGlobalSettingsSync(): ProjectCacheEntry | null {
    return this.loadSettingsFileSync(this.getGlobalSettingsPath(), 'global');
  }

  private loadProjectSettingsSync(workingDir: string): ProjectCacheEntry | null {
    const settingsPath = path.join(workingDir, '.claude', 'settings.json');
    return this.loadSettingsFileSync(settingsPath, workingDir);
  }

  private loadSettingsFileSync(settingsPath: string, cacheKey: string): ProjectCacheEntry | null {
    let mtimeMs = 0;
    let size = 0;
    try {
      const stat = fs.statSync(settingsPath);
      mtimeMs = stat.mtimeMs;
      size = stat.size;
    } catch {
      if (cacheKey === 'global') this.globalCache = null;
      else this.projectCache.delete(cacheKey);
      return null;
    }

    // mtime alone is not enough: two writes within the same filesystem mtime tick
    // (sub-ms edits by an external editor / agent, or coarse-resolution FS) share an
    // mtimeMs, which would otherwise return a stale cache entry. Compare size too —
    // both come from the same statSync, so this stays IO-free on the hot path.
    const cached = cacheKey === 'global' ? this.globalCache : this.projectCache.get(cacheKey);
    if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
      return cached;
    }

    try {
      const raw = fs.readFileSync(settingsPath, 'utf-8');
      const parsed: unknown = JSON.parse(raw);
      const map = new Map<PluginId, boolean>();

      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const xdtMaker = cacheKey === 'global' ? parsed : (parsed as XdtMakerSettings).xdtMaker;
        // Prefer new key, fall back to old Phase 1 key (xdtMaker.plugins).
        const rawMaker = xdtMaker as Record<string, unknown> | undefined;
        const tools = rawMaker?.builtinTools ?? rawMaker?.plugins;
        if (tools && typeof tools === 'object') {
          for (const [id, entry] of Object.entries(tools as Record<string, unknown>)) {
            if (entry && typeof entry === 'object' && typeof (entry as Record<string, unknown>).enabled === 'boolean') {
              map.set(id, (entry as { enabled: boolean }).enabled);
            }
          }
        }
      }

      const entry: ProjectCacheEntry = { settings: map, mtimeMs, size };
      if (cacheKey === 'global') this.globalCache = entry;
      else this.projectCache.set(cacheKey, entry);
      return entry;
    } catch (err) {
      this.log.warn(`[plugin-settings] failed to parse project settings: ${settingsPath}`, {
        error: err instanceof Error ? err.message : String(err),
      });
      if (cacheKey === 'global') this.globalCache = null;
      else this.projectCache.delete(cacheKey);
      return null;
    }
  }
}
