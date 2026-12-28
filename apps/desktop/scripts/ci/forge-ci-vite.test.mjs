import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { VitePlugin } from '@electron-forge/plugin-vite';
import { getConfig as getForgePreloadConfig } from '@electron-forge/plugin-vite/dist/config/vite.preload.config.js';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { cindyRuntimeSourcePlugin } from '../../cindy-runtime-source';
import {
  VITE_CONCURRENCY_ENV,
  cloneViteConfigValue,
  createCachedConfigLoader,
  createConcurrencyLimiter,
  resolveViteBuildConcurrency,
  serializeCiVitePackaging,
} from './forge-ci-vite';

let tempRoot = '';

beforeAll(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-forge-ci-vite-'));
});

afterAll(() => {
  if (tempRoot) {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 8) {
  for (let index = 0; index < turns; index += 1) {
    await Promise.resolve();
  }
}

describe('forge-ci-vite', () => {
  it('resolves default concurrency from availableParallelism and honors valid env overrides', () => {
    expect(resolveViteBuildConcurrency({ env: {}, availableParallelism: () => 1 })).toBe(2);
    expect(resolveViteBuildConcurrency({ env: {}, availableParallelism: () => 4 })).toBe(2);
    expect(resolveViteBuildConcurrency({ env: {}, availableParallelism: () => 8 })).toBe(4);
    expect(resolveViteBuildConcurrency({ env: {}, availableParallelism: () => 12 })).toBe(6);
    expect(resolveViteBuildConcurrency({ env: {}, availableParallelism: () => 20 })).toBe(6);

    expect(
      resolveViteBuildConcurrency({
        env: { [VITE_CONCURRENCY_ENV]: '3' },
        availableParallelism: () => 20,
      }),
    ).toBe(3);
    expect(
      resolveViteBuildConcurrency({
        env: { [VITE_CONCURRENCY_ENV]: '1' },
        availableParallelism: () => 20,
      }),
    ).toBe(1);
    expect(
      resolveViteBuildConcurrency({
        env: { [VITE_CONCURRENCY_ENV]: '9' },
        availableParallelism: () => 4,
      }),
    ).toBe(9);

    for (const invalid of ['', '0', '-2', 'abc', '2.5', ' 0 ']) {
      expect(
        resolveViteBuildConcurrency({
          env: { [VITE_CONCURRENCY_ENV]: invalid },
          availableParallelism: () => 8,
        }),
      ).toBe(4);
    }
  });

  it('deduplicates concurrent loadConfigFromFile calls per (configPath, command, mode) and isolates mutations', async () => {
    const onwarn = vi.fn();
    const transform = vi.fn();
    const calls = [];
    const firstGate = createDeferred();
    const loader = vi.fn(async (configEnv, configFile) => {
      calls.push({ configFile, command: configEnv.command, mode: configEnv.mode });
      if (calls.length === 1) {
        await firstGate.promise;
      }
      return {
        config: {
          plugins: [{ name: 'test-plugin', enforce: 'pre', transform }],
          resolve: {
            alias: [{ find: /^better-sqlite3$/, replacement: '/tmp/stub.ts' }],
          },
          build: {
            rollupOptions: {
              external: ['electron'],
              onwarn,
            },
          },
        },
      };
    });

    const cachedLoad = createCachedConfigLoader(loader);
    const prodEnv = { command: 'build', mode: 'production' };
    const devEnv = { command: 'serve', mode: 'development' };

    const pendingPreloads = Promise.all(
      Array.from({ length: 21 }, () => cachedLoad(prodEnv, 'vite.preload.config.ts')),
    );
    await flushMicrotasks();
    expect(loader).toHaveBeenCalledTimes(1);
    firstGate.resolve();
    const preloadConfigs = await pendingPreloads;
    expect(loader).toHaveBeenCalledTimes(1);

    preloadConfigs[0].build.lib = { entry: 'mutated.ts' };
    preloadConfigs[0].build.rollupOptions.external.push('mutated-external');
    preloadConfigs[0].plugins.push({ name: 'extra-plugin' });
    preloadConfigs[0].resolve.alias[0].replacement = '/mutated';

    expect(preloadConfigs[1].build.lib).toBeUndefined();
    expect(preloadConfigs[1].build.rollupOptions.external).toEqual(['electron']);
    expect(preloadConfigs[1].plugins).toHaveLength(1);
    expect(preloadConfigs[1].resolve.alias[0].replacement).toBe('/tmp/stub.ts');
    expect(preloadConfigs[1].resolve.alias[0].find).toBeInstanceOf(RegExp);
    expect(preloadConfigs[1].resolve.alias[0].find).not.toBe(
      preloadConfigs[0].resolve.alias[0].find,
    );
    expect(preloadConfigs[1].build.rollupOptions.onwarn).toBe(onwarn);
    expect(preloadConfigs[1].plugins[0].transform).toBe(transform);

    await cachedLoad(devEnv, 'vite.preload.config.ts');
    await cachedLoad({ command: 'build', mode: 'staging' }, 'vite.preload.config.ts');
    await cachedLoad(prodEnv, 'vite.node-worker.config.ts');
    expect(loader).toHaveBeenCalledTimes(4);
    expect(calls.map((entry) => `${entry.configFile}:${entry.command}:${entry.mode}`)).toEqual([
      'vite.preload.config.ts:build:production',
      'vite.preload.config.ts:serve:development',
      'vite.preload.config.ts:build:staging',
      'vite.node-worker.config.ts:build:production',
    ]);
  });

  it('evicts rejected config loads so subsequent attempts can succeed', async () => {
    let attempt = 0;
    const loader = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('transient parse error');
      return { config: { define: { OK: 'true' } } };
    });

    const cachedLoad = createCachedConfigLoader(loader);
    const env = { command: 'build', mode: 'production' };
    await expect(cachedLoad(env, 'vite.preload.config.ts')).rejects.toThrow('transient parse error');
    const recovered = await cachedLoad(env, 'vite.preload.config.ts');
    expect(recovered?.define).toEqual({ OK: 'true' });
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('deduplicates config loading inside VitePlugin configGenerator while preserving per-entry preload isolation', async () => {
    const loader = vi.fn(async (_env, configFile) => ({
      config: {
        build: {
          rollupOptions: {
            external: configFile === 'vite.worker.config.ts' ? ['better-sqlite3'] : [],
          },
        },
      },
    }));

    const plugin = serializeCiVitePackaging(
      new VitePlugin({
        concurrent: true,
        build: [
          { entry: 'src/preload/a.ts', config: 'vite.preload.config.ts', target: 'preload' },
          { entry: 'src/preload/b.ts', config: 'vite.preload.config.ts', target: 'preload' },
          { entry: 'src/preload/c.ts', config: 'vite.preload.config.ts', target: 'preload' },
          { entry: 'src/main/worker1.ts', config: 'vite.worker.config.ts', target: 'preload' },
          { entry: 'src/main/worker2.ts', config: 'vite.worker.config.ts', target: 'preload' },
        ],
        renderer: [],
      }),
      false,
      { loadConfig: loader },
    );
    plugin.setDirectories(tempRoot);

    const configs = await plugin.configGenerator.getBuildConfigs();
    expect(loader).toHaveBeenCalledTimes(2);
    expect(configs).toHaveLength(5);
    expect(configs.map((cfg) => cfg.build?.rollupOptions?.input)).toEqual([
      'src/preload/a.ts',
      'src/preload/b.ts',
      'src/preload/c.ts',
      'src/main/worker1.ts',
      'src/main/worker2.ts',
    ]);
    for (const cfg of configs) {
      expect(cfg.build?.rollupOptions?.output?.inlineDynamicImports).toBe(true);
    }
    expect(configs[3].build?.rollupOptions?.external).toContain('better-sqlite3');
    expect(configs[0].build?.rollupOptions?.external).not.toContain('better-sqlite3');
  });

  it('rejects missing renderer defines in a lazy production main chunk while allowing maps and literals', async () => {
    const dir = fs.mkdtempSync(path.join(tempRoot, 'capture-defines-'));
    const entry = path.join(dir, 'main.ts');
    fs.writeFileSync(entry, "export const load = () => import('./capture');");
    fs.writeFileSync(path.join(dir, 'capture.ts'), [
      "export const text = 'DESKTOP_CAPTURE_VITE_NAME';",
      'export const url = () => DESKTOP_CAPTURE_VITE_DEV_SERVER_URL || DESKTOP_CAPTURE_VITE_NAME;',
    ].join('\n'));
    const bundle = async renderer => {
      const plugin = new VitePlugin({
        build: [{ entry, config: fileURLToPath(new URL('../../vite.main.config.ts', import.meta.url)) }],
        renderer: renderer.map(name => ({ name })),
      });
      plugin.setDirectories(dir);
      plugin.isProd = true;
      const [cfg] = await plugin.configGenerator.getBuildConfigs();
      return build({ ...cfg, configFile: false, logLevel: 'silent', build: { ...cfg.build, write: false, sourcemap: 'hidden' } });
    };
    await expect(bundle(['main_window'])).rejects.toThrow(/DESKTOP_CAPTURE_VITE_(DEV_SERVER_URL|NAME)/);
    await expect(bundle(['main_window', 'desktop_capture'])).resolves.toBeDefined();
  });

  it('loads the production automation host when the server client imports it before initializing fetch', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(tempRoot, 'automation-cycle-')));
    const entry = path.join(root, 'client.ts');
    const adapter = fileURLToPath(new URL('../../src/main/device-link/pluginAutomationHost.desktop.ts', import.meta.url));
    fs.writeFileSync(entry, [
      'import { pluginAutomationAccount } from "automation-adapter";',
      'export const serverApiFetch = async (url, options) => [url, options.baseUrl()];',
      'export function getClientEndpoint(key) { return key; }',
      'export function getDeviceId() { return "device"; }',
      'export const activeOwnerScopeKey = () => "owner";',
      'export const getActiveAppSession = () => ({ mode: "cloud" });',
      'export const isAppSessionBoundaryPending = () => false;',
      'export const onAppSessionInvalidated = () => () => {};',
      'export const read = () => pluginAutomationAccount("public/example").read();',
    ].join('\n'));
    const plugin = new VitePlugin({
      build: [{ entry, target: 'main', config: fileURLToPath(new URL('../../vite.main.config.ts', import.meta.url)) }],
      renderer: [],
    });
    plugin.setDirectories(root);
    plugin.isProd = true;
    const [cfg] = await plugin.configGenerator.getBuildConfigs();
    await build({
      ...cfg,
      configFile: false,
      logLevel: 'silent',
      resolve: {
        ...cfg.resolve,
        alias: [
          ...cfg.resolve.alias,
          { find: 'automation-adapter', replacement: adapter },
          { find: /^\.\.\/(serverApiClient\.desktop|clientEndpointsService|authManager|appSessionState)\.js$/, replacement: entry },
        ],
      },
      build: { ...cfg.build, outDir: path.join(root, 'out') },
    });
    const requireEntry = createRequire(import.meta.url);
    const output = path.join(root, 'out', 'client.js');
    try {
      await expect(requireEntry(output).read()).resolves.toEqual([
        '/api/device-link/plugin-automation-host?key=public%2Fexample', 'deviceLinkApiBaseUrl',
      ]);
    } finally {
      delete requireEntry.cache[output];
    }
  });

  it.each([false, true])('loads the same Node entry, CommonJS dependency and lazy module (isProd=%s)', async (isProd) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(tempRoot, 'main-')));
    const entry = path.join(root, 'entry.ts');
    const lazy = path.join(root, 'lazy.ts');
    const identity = path.join(root, 'cindy-make', 'runtimeVersion.ts');
    const dep = path.join(root, 'node_modules', 'fixture-commonjs');
    fs.mkdirSync(path.dirname(identity));
    fs.mkdirSync(dep, { recursive: true });
    fs.writeFileSync(path.join(dep, 'package.json'), JSON.stringify({ name: 'fixture-commonjs', main: 'index.js' }));
    fs.writeFileSync(path.join(dep, 'index.js'), 'module.exports = { value: 40 };');
    fs.writeFileSync(identity, 'export const source = import.meta.env.CINDY_RUNTIME_SOURCE;');
    fs.writeFileSync(entry, [
      'import dependency from "fixture-commonjs";',
      'export { source } from "./cindy-make/runtimeVersion.js";',
      'export const url: string = import.meta.url;',
      'export const load = async () => dependency.value + (await import("./lazy.js")).value;',
    ].join('\n'));
    fs.writeFileSync(lazy, 'export const value = 2;');
    const engines = [];
    let source = { commit: 'a'.repeat(40), dirty: false };
    const plugin = serializeCiVitePackaging(
      new VitePlugin({ build: [{ target: 'main', entry, config: 'main.ts' }], renderer: [] }),
      false,
      {
        loadConfig: async () => ({
          config: {
            root,
            logLevel: 'silent',
            plugins: [
              cindyRuntimeSourcePlugin(root, !isProd, () => source),
              {
                name: 'record-engine',
                buildStart() { engines.push(this.meta.rolldownVersion); },
              },
            ],
          },
        }),
      },
    );
    plugin.setDirectories(root);
    plugin.isProd = isProd;
    const output = path.join(root, '.vite', 'build', 'entry.js');
    const requireEntry = createRequire(import.meta.url);
    const checkEntry = async (value) => {
      delete requireEntry.cache[output];
      const main = requireEntry(output);
      expect(main.url).toBe(pathToFileURL(output).href);
      expect(main.source).toEqual(source);
      await expect(main.load()).resolves.toBe(value);
    };
    try {
      const [task] = await plugin.build({ newListr: (tasks) => tasks });
      await task.task({}, {});
      expect(engines).toEqual([isProd ? undefined : expect.any(String)]);
      expect(plugin.watchers).toHaveLength(isProd ? 0 : 1);
      await checkEntry(42);
      if (isProd) return;
      const [watcher] = plugin.watchers;
      const edit = async (code) => {
        const next = createDeferred();
        const handle = (event) => {
          if (event.code === 'ERROR' || event.code === 'BUNDLE_END') next.resolve(event.code);
        };
        watcher.on('event', handle);
        try {
          fs.writeFileSync(lazy, code);
          return await next.promise;
        } finally {
          watcher.off('event', handle);
        }
      };
      source = { ...source, dirty: true };
      expect(await edit('export const value = 3;')).toBe('BUNDLE_END');
      await checkEntry(43);
      expect(await edit('export const value = ;')).toBe('ERROR');
      source = { commit: 'b'.repeat(40), dirty: false };
      expect(await edit('export const value = 4;')).toBe('BUNDLE_END');
      await checkEntry(44);
    } finally {
      await Promise.all(plugin.watchers.map((watcher) => watcher.close()));
      delete requireEntry.cache[output];
    }
  });

  it('packages the Beta probe with runtime SQLite even when the build host omits it from builtinModules', async () => {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const config = getForgePreloadConfig({
      command: 'build',
      mode: 'production',
      root,
      forgeConfigSelf: { entry: path.join(root, 'src/main/localDb/betaProbeProcess.ts') },
    });
    const { rollupOptions } = config.build;
    rollupOptions.external = rollupOptions.external.filter((id) => id !== 'node:sqlite');
    const { output } = await build({
      ...config,
      configFile: path.join(root, 'vite.db-slimming-worker.config.ts'),
      logLevel: 'silent',
      build: { ...config.build, write: false },
    });
    expect(output.find((chunk) => chunk.isEntry)).toMatchObject({
      fileName: 'betaProbeProcess.js',
      imports: expect.arrayContaining(['node:sqlite']),
    });
  });

  it.each([false, true])('keeps the Forge builder for preloads, renderers and packaging (isProd=%s)', async (isProd) => {
    const plugin = serializeCiVitePackaging(
      new VitePlugin({
        build: [
          { target: 'main', entry: 'entry.ts', config: 'main.ts' },
          { target: 'preload', entry: 'preload.ts', config: 'preload.ts' },
        ],
        renderer: [{ name: 'window', config: 'renderer.ts' }],
      }),
      false,
      { loadConfig: async () => ({ config: {} }) },
    );
    plugin.setDirectories(tempRoot);
    plugin.isProd = isProd;
    const [main, preload] = await plugin.configGenerator.getBuildConfigs();
    const [renderer] = await plugin.configGenerator.getRendererConfig();
    expect(typeof main.forgeViteBuild).toBe(isProd ? 'undefined' : 'function');
    expect(preload.forgeViteBuild).toBeUndefined();
    expect(renderer.forgeViteBuild).toBeUndefined();
    expect(preload.build.rollupOptions.output.inlineDynamicImports).toBe(true);
    expect(main.build.watch).toEqual(isProd ? null : {});
  });

  it('enforces bounded concurrency across pooled prePackage tasks and honors CINDY_VITE_CONCURRENCY', async () => {
    const projectDir = fs.mkdtempSync(path.join(tempRoot, 'pool-'));
    fs.mkdirSync(path.join(projectDir, '.vite'), { recursive: true });

    const plugin = new VitePlugin({ concurrent: true, build: [], renderer: [] });
    plugin.setDirectories(projectDir);

    let active = 0;
    let maxActive = 0;
    const completed = [];
    const gates = new Map();
    const threeActive = createDeferred();

    const makeGatedTask = (label) => {
      const gate = createDeferred();
      gates.set(label, gate);
      return {
        title: label,
        task: async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          if (active === 3) threeActive.resolve();
          await gate.promise;
          completed.push(label);
          active -= 1;
        },
      };
    };

    plugin.build = async (subtask) =>
      subtask?.newListr(
        Array.from({ length: 8 }, (_, index) => makeGatedTask(`build-${index}`)),
        { concurrent: true },
      );
    plugin.buildRenderer = async (subtask) =>
      subtask?.newListr(
        Array.from({ length: 2 }, (_, index) => makeGatedTask(`renderer-${index}`)),
        { concurrent: true },
      );

    serializeCiVitePackaging(plugin, false, {
      env: { [VITE_CONCURRENCY_ENV]: '3' },
    });

    const prePackage = plugin.getHooks().prePackage[0];
    const runListr = async (tasks, options = {}) => {
      if (options.concurrent === false) {
        for (const entry of tasks) {
          const nested = await entry.task(null, { newListr: runListr });
          if (nested) await nested;
        }
        return;
      }
      await Promise.all(
        tasks.map(async (entry) => {
          const nested = await entry.task(null, { newListr: runListr });
          if (nested) await nested;
        }),
      );
    };

    const running = Reflect.apply(prePackage, { newListr: runListr }, []);
    await threeActive.promise;
    await flushMicrotasks();
    expect(active).toBe(3);
    expect(maxActive).toBe(3);

    for (const gate of gates.values()) {
      gate.resolve();
      await flushMicrotasks();
      expect(active).toBeLessThanOrEqual(3);
    }

    await running;
    expect(completed).toHaveLength(10);
    expect(maxActive).toBe(3);
  });

  it('prevents heavy main and renderer builds from overlapping while pooling preload builds concurrently', async () => {
    const projectDir = fs.mkdtempSync(path.join(tempRoot, 'heavy-guard-'));
    fs.mkdirSync(path.join(projectDir, '.vite'), { recursive: true });

    const plugin = new VitePlugin({
      concurrent: true,
      build: [
        { entry: 'src/main/index.ts', config: 'vite.main.config.ts', target: 'main' },
        { entry: 'src/preload/a.ts', config: 'vite.preload.config.ts', target: 'preload' },
        { entry: 'src/preload/b.ts', config: 'vite.preload.config.ts', target: 'preload' },
        { entry: 'src/preload/c.ts', config: 'vite.preload.config.ts', target: 'preload' },
      ],
      renderer: [
        { name: 'main_window', config: 'vite.renderer.config.ts' },
      ],
    });
    plugin.setDirectories(projectDir);

    let activeTotal = 0;
    let maxActiveTotal = 0;
    let activeHeavy = 0;
    let maxActiveHeavy = 0;
    const gates = new Map();
    const started = new Map();
    const initialWave = createDeferred();

    const makeTask = (label, isHeavy) => {
      const gate = createDeferred();
      const entered = createDeferred();
      gates.set(label, gate);
      started.set(label, entered);
      return {
        title: label,
        task: async () => {
          activeTotal += 1;
          maxActiveTotal = Math.max(maxActiveTotal, activeTotal);
          if (isHeavy) {
            activeHeavy += 1;
            maxActiveHeavy = Math.max(maxActiveHeavy, activeHeavy);
          }
          entered.resolve();
          if (activeTotal === 3) initialWave.resolve();
          await gate.promise;
          if (isHeavy) activeHeavy -= 1;
          activeTotal -= 1;
        },
      };
    };

    plugin.build = async (subtask) =>
      subtask?.newListr(
        [
          makeTask('main', true),
          makeTask('preload-a', false),
          makeTask('preload-b', false),
          makeTask('preload-c', false),
        ],
        { concurrent: true },
      );
    plugin.buildRenderer = async (subtask) =>
      subtask?.newListr([makeTask('renderer-main', true)], { concurrent: true });

    serializeCiVitePackaging(plugin, false, {
      env: { [VITE_CONCURRENCY_ENV]: '3' },
    });

    const prePackage = plugin.getHooks().prePackage[0];
    const runListr = async (tasks, options = {}) => {
      if (options.concurrent === false) {
        for (const entry of tasks) {
          const nested = await entry.task(null, { newListr: runListr });
          if (nested) await nested;
        }
        return;
      }
      await Promise.all(
        tasks.map(async (entry) => {
          const nested = await entry.task(null, { newListr: runListr });
          if (nested) await nested;
        }),
      );
    };

    const running = Reflect.apply(prePackage, { newListr: runListr }, []);
    await initialWave.promise;
    await flushMicrotasks();
    expect(activeHeavy).toBe(1);
    expect(activeTotal).toBe(3);

    gates.get('preload-a').resolve();
    gates.get('preload-b').resolve();
    gates.get('preload-c').resolve();
    await flushMicrotasks();
    expect(activeHeavy).toBe(1);

    gates.get('main').resolve();
    await started.get('renderer-main').promise;
    await flushMicrotasks();
    expect(activeHeavy).toBe(1);

    gates.get('renderer-main').resolve();
    await running;
    expect(maxActiveHeavy).toBe(1);
    expect(maxActiveTotal).toBe(3);
  });

  it('keeps darwin CI serial mode strictly sequential (maxActive = 1) and preserves dev concurrent: false', async () => {
    const serialDir = fs.mkdtempSync(path.join(tempRoot, 'serial-'));
    const plugin = new VitePlugin({ concurrent: false, build: [], renderer: [] });
    plugin.setDirectories(serialDir);

    let active = 0;
    let maxActive = 0;
    const order = [];

    const makeTask = (label) => ({
      title: label,
      task: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        order.push(label);
        await Promise.resolve();
        active -= 1;
      },
    });

    plugin.build = async (subtask) =>
      subtask?.newListr([makeTask('build-0'), makeTask('build-1')], { concurrent: false });
    plugin.buildRenderer = async (subtask) =>
      subtask?.newListr([makeTask('renderer-0')], { concurrent: false });

    const originalHookName = Reflect.get(plugin.getHooks().prePackage[0], '__hookName');
    serializeCiVitePackaging(plugin, true, { env: { [VITE_CONCURRENCY_ENV]: '4' } });

    const configured = plugin.getHooks().prePackage[0];
    expect(Reflect.get(configured, '__hookName')).toBe(originalHookName);

    const seenTopLevelOptions = [];
    const runListr = async (tasks, options = {}) => {
      seenTopLevelOptions.push(options.concurrent);
      if (options.concurrent === false) {
        for (const entry of tasks) {
          const nested = await entry.task(null, { newListr: runListr });
          if (nested) await nested;
        }
        return;
      }
      await Promise.all(
        tasks.map(async (entry) => {
          const nested = await entry.task(null, { newListr: runListr });
          if (nested) await nested;
        }),
      );
    };

    await Reflect.apply(configured, { newListr: runListr }, []);
    expect(seenTopLevelOptions[0]).toBe(false);
    expect(maxActive).toBe(1);
    expect(order).toEqual(['build-0', 'build-1', 'renderer-0']);

    const devPlugin = new VitePlugin({ concurrent: false, build: [], renderer: [] });
    devPlugin.setDirectories(serialDir);
    serializeCiVitePackaging(devPlugin, false, { env: { [VITE_CONCURRENCY_ENV]: '4' } });
    const devHook = devPlugin.getHooks().prePackage[0];
    const wrapper = {
      newListr: (tasks, options) => ({ tasks, options }),
    };
    const top = await Reflect.apply(devHook, wrapper, []);
    const nestedBuild = await top.tasks[0].task(null, wrapper);
    expect(nestedBuild.options.concurrent).toBe(false);
  });

  it('releases concurrency slots on task errors without deadlocking queued work', async () => {
    const limiter = createConcurrencyLimiter(2);
    let active = 0;
    let maxActive = 0;
    const gate0 = createDeferred();
    const gate1 = createDeferred();
    const gate2 = createDeferred();

    const pending = Promise.allSettled([
      limiter(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await gate0.promise;
        active -= 1;
        throw new Error('boom');
      }),
      limiter(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await gate1.promise;
        active -= 1;
        return 'ok-1';
      }),
      limiter(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await gate2.promise;
        active -= 1;
        return 'ok-2';
      }),
    ]);

    await flushMicrotasks();
    expect(active).toBe(2);
    gate0.resolve();
    await flushMicrotasks();
    expect(active).toBe(2);
    gate1.resolve();
    gate2.resolve();

    const results = await pending;
    expect(maxActive).toBe(2);
    expect(results[0].status).toBe('rejected');
    expect(results[1]).toEqual({ status: 'fulfilled', value: 'ok-1' });
    expect(results[2]).toEqual({ status: 'fulfilled', value: 'ok-2' });
  });

  it('deep-clones cyclic objects, collections, dates, URLs, and RegExps while preserving functions', () => {
    const fn = () => 'value';
    const input = {
      fn,
      pattern: /abc/gi,
      date: new Date('2026-01-01T00:00:00.000Z'),
      url: new URL('https://cindy.app/test'),
      map: new Map([['k', { nested: 1 }]]),
      set: new Set([{ item: 2 }]),
    };
    input.self = input;

    const cloned = cloneViteConfigValue(input);
    expect(cloned).not.toBe(input);
    expect(cloned.self).toBe(cloned);
    expect(cloned.fn).toBe(fn);
    expect(cloned.pattern).toEqual(input.pattern);
    expect(cloned.pattern).not.toBe(input.pattern);
    expect(cloned.date.getTime()).toBe(input.date.getTime());
    expect(cloned.date).not.toBe(input.date);
    expect(cloned.url.href).toBe(input.url.href);
    expect(cloned.url).not.toBe(input.url);
    expect(cloned.map.get('k')).toEqual({ nested: 1 });
    expect(cloned.map.get('k')).not.toBe(input.map.get('k'));
  });
});
