import * as os from 'node:os';
import * as path from 'node:path';
import type { VitePlugin } from '@electron-forge/plugin-vite';
import type {
  VitePluginBuildConfig,
  VitePluginConfig,
  VitePluginRendererConfig,
} from '@electron-forge/plugin-vite/dist/Config';
import { getConfig as getForgeMainConfig } from '@electron-forge/plugin-vite/dist/config/vite.main.config.js';
import { getConfig as getForgePreloadConfig } from '@electron-forge/plugin-vite/dist/config/vite.preload.config.js';
import { getConfig as getForgeRendererConfig } from '@electron-forge/plugin-vite/dist/config/vite.renderer.config.js';
import type { ForgeListrTask } from '@electron-forge/shared-types';
import {
  loadConfigFromFile,
  type ConfigEnv,
  type Plugin,
  type UserConfig,
} from 'vite';

export const VITE_CONCURRENCY_ENV = 'CINDY_VITE_CONCURRENCY';

export type ViteBuildTarget = 'main' | 'preload' | 'renderer';

export type ViteConfigFileLoader = (
  configEnv: ConfigEnv,
  configFile?: string,
) => Promise<{ config: UserConfig } | null>;

export interface ForgeViteConfigEnv extends ConfigEnv {
  root: string;
  forgeConfig: VitePluginConfig;
  forgeConfigSelf: VitePluginBuildConfig | VitePluginRendererConfig;
}

export interface ViteTargetConfigResolvers {
  main: (forgeEnv: ForgeViteConfigEnv, userConfig?: UserConfig) => UserConfig;
  preload: (forgeEnv: ForgeViteConfigEnv, userConfig?: UserConfig) => UserConfig;
  renderer: (forgeEnv: ForgeViteConfigEnv, userConfig?: UserConfig) => UserConfig;
}

export interface ForgeVitePackagingOptions {
  env?: NodeJS.ProcessEnv;
  availableParallelism?: () => number;
  loadConfig?: ViteConfigFileLoader;
  targetResolvers?: Partial<ViteTargetConfigResolvers>;
}

interface ListrTaskLike {
  title?: string;
  task: (ctx: unknown, task: unknown) => unknown;
  [key: string]: unknown;
}

interface ListrOptionsLike {
  concurrent?: boolean | number;
  [key: string]: unknown;
}

interface ListrWrapperLike {
  newListr: (tasks: unknown, options?: ListrOptionsLike) => unknown;
}

interface ViteConfigGeneratorInternal {
  pluginConfig: VitePluginConfig;
  projectDir: string;
  isProd: boolean;
  readonly mode: string;
  resolveConfig: (
    buildConfig: VitePluginBuildConfig | VitePluginRendererConfig,
    target: ViteBuildTarget,
  ) => Promise<UserConfig>;
}

const DEFAULT_TARGET_RESOLVERS: ViteTargetConfigResolvers = {
  main: getForgeMainConfig as unknown as ViteTargetConfigResolvers['main'],
  preload: getForgePreloadConfig as unknown as ViteTargetConfigResolvers['preload'],
  renderer: getForgeRendererConfig as unknown as ViteTargetConfigResolvers['renderer'],
};

const wrappedGenerators = new WeakSet<object>();

export function resolveViteBuildConcurrency(options?: {
  env?: NodeJS.ProcessEnv;
  availableParallelism?: () => number;
}): number {
  const env = options?.env ?? process.env;
  const rawOverride = env[VITE_CONCURRENCY_ENV]?.trim();
  if (rawOverride && /^[1-9]\d*$/.test(rawOverride)) {
    return Number.parseInt(rawOverride, 10);
  }
  const parallelism = options?.availableParallelism
    ? options.availableParallelism()
    : os.availableParallelism();
  const safeParallelism = Number.isFinite(parallelism) && parallelism > 0 ? parallelism : 2;
  return Math.min(6, Math.max(2, Math.floor(safeParallelism / 2)));
}

export function createConcurrencyLimiter(
  limit: number,
  options?: { yieldAfterTask?: boolean },
): <T>(task: () => Promise<T> | T) => Promise<T> {
  const maxConcurrency = Math.max(1, Math.floor(limit));
  const yieldAfterTask = options?.yieldAfterTask === true;
  let active = 0;
  const queue: Array<() => void> = [];

  return async <T>(task: () => Promise<T> | T): Promise<T> => {
    if (active < maxConcurrency) {
      active += 1;
    } else {
      await new Promise<void>((resolve) => {
        queue.push(resolve);
      });
    }
    try {
      return await task();
    } finally {
      if (yieldAfterTask) {
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
      }
      const next = queue.shift();
      if (next) {
        next();
      } else {
        active -= 1;
      }
    }
  };
}

export function cloneViteConfigValue<T>(
  value: T,
  seen: WeakMap<object, unknown> = new WeakMap(),
): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return seen.get(value) as T;
  }
  if (value instanceof RegExp) {
    return new RegExp(value.source, value.flags) as T;
  }
  if (value instanceof Date) {
    return new Date(value.getTime()) as T;
  }
  if (value instanceof URL) {
    return new URL(value.href) as T;
  }
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (const item of value) {
      copy.push(cloneViteConfigValue(item, seen));
    }
    return copy as T;
  }
  if (value instanceof Map) {
    const copy = new Map<unknown, unknown>();
    seen.set(value, copy);
    for (const [key, entry] of value.entries()) {
      copy.set(cloneViteConfigValue(key, seen), cloneViteConfigValue(entry, seen));
    }
    return copy as T;
  }
  if (value instanceof Set) {
    const copy = new Set<unknown>();
    seen.set(value, copy);
    for (const entry of value.values()) {
      copy.add(cloneViteConfigValue(entry, seen));
    }
    return copy as T;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return value;
  }
  const copy = Object.create(proto) as Record<PropertyKey, unknown>;
  seen.set(value, copy);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable) continue;
    copy[key] = cloneViteConfigValue((value as Record<PropertyKey, unknown>)[key], seen);
  }
  return copy as T;
}

function normalizeConfigCachePath(configFile: string): string {
  const resolved = path.resolve(configFile);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function createCachedConfigLoader(
  loader: ViteConfigFileLoader = loadConfigFromFile,
): (configEnv: ConfigEnv, configFile?: string) => Promise<UserConfig | undefined> {
  const cache = new Map<string, Promise<UserConfig | undefined>>();

  return async (configEnv: ConfigEnv, configFile?: string): Promise<UserConfig | undefined> => {
    if (!configFile) {
      const loaded = await loader(configEnv, configFile);
      return loaded?.config === undefined ? undefined : cloneViteConfigValue(loaded.config);
    }
    const cacheKey = `${normalizeConfigCachePath(configFile)}\0${configEnv.command}\0${configEnv.mode}`;
    let pending = cache.get(cacheKey);
    if (!pending) {
      pending = Promise.resolve()
        .then(() => loader(configEnv, configFile))
        .then((loaded) => loaded?.config)
        .catch((error: unknown) => {
          cache.delete(cacheKey);
          throw error;
        });
      cache.set(cacheKey, pending);
    }
    const template = await pending;
    return template === undefined ? undefined : cloneViteConfigValue(template);
  };
}

function isListrTaskLike(entry: unknown): entry is ListrTaskLike {
  return (
    entry !== null &&
    typeof entry === 'object' &&
    typeof (entry as ListrTaskLike).task === 'function'
  );
}

function isListrWrapperLike(value: unknown): value is ListrWrapperLike {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as ListrWrapperLike).newListr === 'function'
  );
}

function proxyListrWrapper<T extends ListrWrapperLike>(
  wrapper: T,
  onNewListr: (tasks: unknown, options?: ListrOptionsLike) => unknown,
): T {
  return new Proxy(wrapper, {
    get(target, prop, receiver) {
      if (prop === 'newListr') return onNewListr;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function preserveCommonJsProxyMetadata(): Plugin {
  return {
    name: 'cindy-watch-commonjs-proxies',
    enforce: 'pre',
    async shouldTransformCachedModule({ resolvedSources }) {
      const proxies = Object.values(resolvedSources).filter(
        (source) => !source.external && source.id.endsWith('?commonjs-es-import') && source.meta.commonjs?.resolved,
      );
      if (proxies.length) await Promise.all(proxies.map((source) => this.load(source)));
      return null;
    },
  };
}

function configureDevBuild(config: UserConfig, buildOnce: boolean): UserConfig {
  const build = config.build;
  const watch = buildOnce || !build?.watch ? null : { ...build.watch, lazyWatchAst: true };
  const skipMaps = !build?.sourcemap && config.esbuild !== false && config.esbuild?.sourcemap == null;
  return {
    ...config,
    build: { ...build, watch },
    ...(skipMaps ? { esbuild: { ...config.esbuild, sourcemap: false } } : {}),
    ...(watch ? { plugins: [...(config.plugins ?? []), preserveCommonJsProxyMetadata()] } : {}),
  };
}

function wrapGeneratorWithConfigCache(
  generator: ViteConfigGeneratorInternal,
  cachedLoadConfig: (configEnv: ConfigEnv, configFile?: string) => Promise<UserConfig | undefined>,
  resolvers: ViteTargetConfigResolvers,
  buildOnce: boolean,
): void {
  if (wrappedGenerators.has(generator)) return;
  wrappedGenerators.add(generator);

  generator.resolveConfig = async function resolveCachedConfig(
    this: ViteConfigGeneratorInternal,
    buildConfig: VitePluginBuildConfig | VitePluginRendererConfig,
    target: ViteBuildTarget,
  ): Promise<UserConfig> {
    const configEnv: ForgeViteConfigEnv = {
      command: this.isProd ? 'build' : 'serve',
      mode: this.mode,
      root: this.projectDir,
      forgeConfig: this.pluginConfig,
      forgeConfigSelf: buildConfig,
    };
    const userConfig = await cachedLoadConfig(configEnv, buildConfig.config);
    switch (target) {
      case 'main':
      case 'preload': {
        const resolved = resolvers[target](configEnv, userConfig);
        return this.isProd ? resolved : configureDevBuild(resolved, buildOnce);
      }
      case 'renderer':
        return resolvers.renderer(configEnv, userConfig);
      default:
        throw new Error(`Unknown target: ${String(target)}, expected 'main', 'preload' or 'renderer'`);
    }
  };
}

function findPropertyDescriptor(
  target: object,
  key: PropertyKey,
): PropertyDescriptor | undefined {
  let cursor: object | null = target;
  while (cursor) {
    const descriptor = Object.getOwnPropertyDescriptor(cursor, key);
    if (descriptor) return descriptor;
    cursor = Object.getPrototypeOf(cursor);
  }
  return undefined;
}

export function attachViteConfigCache(
  plugin: VitePlugin,
  options?: Pick<ForgeVitePackagingOptions, 'env' | 'loadConfig' | 'targetResolvers'>,
): VitePlugin {
  const buildOnce = (options?.env ?? process.env).CINDY_DEV_BUILD_ONCE === '1';
  const cachedLoadConfig = createCachedConfigLoader(options?.loadConfig);
  const resolvers: ViteTargetConfigResolvers = {
    main: options?.targetResolvers?.main ?? DEFAULT_TARGET_RESOLVERS.main,
    preload: options?.targetResolvers?.preload ?? DEFAULT_TARGET_RESOLVERS.preload,
    renderer: options?.targetResolvers?.renderer ?? DEFAULT_TARGET_RESOLVERS.renderer,
  };
  const descriptor = findPropertyDescriptor(plugin, 'configGenerator');
  if (!descriptor) return plugin;

  if (descriptor.get) {
    const originalGet = descriptor.get;
    Object.defineProperty(plugin, 'configGenerator', {
      configurable: true,
      get(this: VitePlugin) {
        const generator = originalGet.call(this) as ViteConfigGeneratorInternal;
        if (generator && typeof generator === 'object') {
          wrapGeneratorWithConfigCache(generator, cachedLoadConfig, resolvers, buildOnce);
        }
        return generator;
      },
    });
  } else if (descriptor.value && typeof descriptor.value === 'object') {
    wrapGeneratorWithConfigCache(
      descriptor.value as ViteConfigGeneratorInternal,
      cachedLoadConfig,
      resolvers,
      buildOnce,
    );
  }

  return plugin;
}

export function serializeCiVitePackaging(
  plugin: VitePlugin,
  enabled: boolean,
  options?: ForgeVitePackagingOptions,
): VitePlugin {
  attachViteConfigCache(plugin, options);

  const getHooks = plugin.getHooks.bind(plugin);
  plugin.getHooks = () => {
    const hooks = getHooks();
    if (!Array.isArray(hooks.prePackage) || hooks.prePackage.length !== 1) {
      throw new Error('Unexpected Forge Vite prePackage hook');
    }
    const hook = hooks.prePackage[0];
    hooks.prePackage = [
      Object.assign(
        function (this: ForgeListrTask<null> | undefined, ...args: Parameters<typeof hook>) {
          const task = this;
          if (!isListrWrapperLike(task)) {
            return Reflect.apply(hook, task, args);
          }

          if (enabled) {
            return Reflect.apply(
              hook,
              proxyListrWrapper(task, (tasks, listrOptions) =>
                Reflect.apply(task.newListr, task, [tasks, { ...listrOptions, concurrent: false }]),
              ),
              args,
            );
          }

          const concurrency = resolveViteBuildConcurrency(options);
          const runPooled = createConcurrencyLimiter(concurrency);
          const runHeavy = createConcurrencyLimiter(1, { yieldAfterTask: true });
          const mainBuildIndices = new Set<number>();
          const buildEntries = (plugin as { config?: VitePluginConfig }).config?.build;
          if (Array.isArray(buildEntries)) {
            buildEntries
              .filter((entry) => Boolean(entry?.config))
              .forEach((entry, index) => {
                if ((entry.target ?? 'main') === 'main') {
                  mainBuildIndices.add(index);
                }
              });
          }

          const wrapGroupTask = (groupEntry: unknown, groupIndex: number): unknown => {
            if (!isListrTaskLike(groupEntry)) return groupEntry;
            return {
              ...groupEntry,
              task: (groupCtx: unknown, subtask: unknown) => {
                if (!isListrWrapperLike(subtask)) {
                  return groupEntry.task(groupCtx, subtask);
                }
                const pooledSubtask = proxyListrWrapper(subtask, (targetTasks, targetOptions) => {
                  if (targetOptions?.concurrent === false || !Array.isArray(targetTasks)) {
                    return Reflect.apply(subtask.newListr, subtask, [targetTasks, targetOptions]);
                  }
                  const wrappedTargets = targetTasks.map((targetEntry: unknown, targetIndex: number) => {
                    if (!isListrTaskLike(targetEntry)) return targetEntry;
                    const isHeavyTarget =
                      (groupIndex === 0 && mainBuildIndices.has(targetIndex)) ||
                      (groupIndex === 1 && mainBuildIndices.size > 0);
                    return {
                      ...targetEntry,
                      task: (targetCtx: unknown, innerTask: unknown) =>
                        isHeavyTarget
                          ? runHeavy(() => runPooled(() => targetEntry.task(targetCtx, innerTask)))
                          : runPooled(() => targetEntry.task(targetCtx, innerTask)),
                    };
                  });
                  return Reflect.apply(subtask.newListr, subtask, [wrappedTargets, targetOptions]);
                });
                return groupEntry.task(groupCtx, pooledSubtask);
              },
            };
          };

          return Reflect.apply(
            hook,
            proxyListrWrapper(task, (groupTasks, groupOptions) => {
              const wrappedGroups = Array.isArray(groupTasks)
                ? groupTasks.map((entry, groupIndex) => wrapGroupTask(entry, groupIndex))
                : groupTasks;
              return Reflect.apply(task.newListr, task, [wrappedGroups, groupOptions]);
            }),
            args,
          );
        },
        hook,
      ),
    ];
    return hooks;
  };
  return plugin;
}
