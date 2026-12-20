import fs from 'node:fs';
import { tokenizer, tokTypes } from 'acorn';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { managedHostBuild } from './forge-managed-host';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import { desktopClientBuildEnv } from '../../scripts/shared/client-endpoint-build-env.mjs';
import { cindyRuntimeSourcePlugin } from './cindy-runtime-source';
import { mainAsciiPlugin } from './main-ascii';
import { zodLocaleSideEffectsPlugin } from './zod-locale-side-effects';
import { SUPPORTED_LOCALES } from './src/shared/locale';

const configDir = path.dirname(fileURLToPath(import.meta.url));

function verifyRendererDefinesPlugin(): Plugin {
  const rendererDefine = /^[A-Z][A-Z0-9_]*_VITE_(?:DEV_SERVER_URL|NAME)$/;
  return {
    name: 'cindy-verify-renderer-defines',
    generateBundle(_options, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk' || !chunk.code.includes('_VITE_')) continue;
        for (const token of tokenizer(chunk.code, { ecmaVersion: 'latest' })) {
          if (token.type === tokTypes.name && rendererDefine.test(token.value)) {
            this.error(`Unresolved Forge renderer define ${token.value} in ${chunk.fileName}`);
          }
        }
      }
    },
  };
}

function emitMainI18nLocalesPlugin(desktopRoot: string): Plugin {
  const localesRoot = path.join(desktopRoot, 'src', 'renderer', 'i18n', 'locales');
  return {
    name: 'cindy-main-i18n-locales',
    generateBundle() {
      for (const locale of SUPPORTED_LOCALES) {
        if (locale === 'en') continue;
        const srcPath = path.join(localesRoot, locale, 'common.json');
        this.emitFile({
          type: 'asset',
          fileName: `i18n-locales/${locale}.json.gz`,
          source: gzipSync(fs.readFileSync(srcPath), { level: 9 }),
        });
      }
    },
  };
}
function emitMainProviderModelsPlugin(desktopRoot: string): Plugin {
  const catalogPath = path.resolve(
    desktopRoot,
    '../../packages/model-providers/catalog/provider-models.json',
  );
  const normTarget = catalogPath.replace(/\\/g, '/');
  const VIRTUAL_ID = '\0cindy-main-provider-models';
  return {
    name: 'cindy-main-provider-models-sidecar',
    enforce: 'pre',
    buildStart() {
      this.addWatchFile(catalogPath);
    },
    resolveId: {
      filter: { id: /(?:provider-models\.json|^@cindy\/model-providers\/provider-model-catalog)$/ },
      async handler(source, importer, options) {
        if (!source.endsWith('provider-models.json') && source !== '@cindy/model-providers/provider-model-catalog') {
          return null;
        }
        const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
        if (resolved && resolved.id.split('?')[0].replace(/\\/g, '/') === normTarget) {
          return VIRTUAL_ID;
        }
        return null;
      },
    },
    load: {
      filter: { id: /cindy-main-provider-models$/ },
      handler(id) {
        if (id !== VIRTUAL_ID) return null;
        return [
          "import fs from 'node:fs';",
          "import path from 'node:path';",
          'let cached;',
          'function load() {',
          '  if (!cached) {',
          "    cached = JSON.parse(fs.readFileSync(path.join(__dirname, 'catalog', 'provider-models.json'), 'utf8'));",
          '  }',
          '  return cached;',
          '}',
          'export default new Proxy({}, {',
          '  get(_target, prop, receiver) { return Reflect.get(load(), prop, receiver); },',
          '  has(_target, prop) { return Reflect.has(load(), prop); },',
          '  ownKeys() { return Reflect.ownKeys(load()); },',
          '  getOwnPropertyDescriptor(_target, prop) { return Reflect.getOwnPropertyDescriptor(load(), prop); },',
          '});',
        ].join('\n');
      },
    },
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'catalog/provider-models.json',
        source: fs.readFileSync(catalogPath, 'utf8'),
      });
    },
  };
}

function mainBuildProgressPlugin(): Plugin {
  let parsed = 0;
  let reported = 0;
  let rendered = 0;
  let reportedRendered = 0;
  let lastCpu = process.cpuUsage();
  let timer: ReturnType<typeof setInterval> | null = null;
  const stop = () => {
    if (timer === null) return;
    clearInterval(timer);
    timer = null;
  };
  return {
    name: 'cindy-main-build-progress',
    apply: 'build',
    buildStart() {
      stop();
      parsed = 0;
      reported = 0;
      rendered = 0;
      reportedRendered = 0;
      lastCpu = process.cpuUsage();
      timer = setInterval(() => {
        const cpu = process.cpuUsage();
        const advanced = (cpu.user - lastCpu.user) + (cpu.system - lastCpu.system);
        const parsedChanged = parsed !== reported;
        const renderedChanged = rendered !== reportedRendered;
        if (!parsedChanged && !renderedChanged && advanced < 500_000) return;
        lastCpu = cpu;
        reported = parsed;
        reportedRendered = rendered;
        console.log(`[vite-main] parsed ${parsed} modules, rendered ${rendered} chunks, cpu +${Math.round(advanced / 1000)}ms`);
      }, 30_000);
      timer.unref?.();
    },
    moduleParsed() {
      parsed += 1;
    },
    renderStart() {
      console.log('[vite-main] rendering chunks');
    },
    renderChunk() {
      rendered += 1;
    },
    buildEnd: stop,
    closeBundle: stop,
  };
}

function preserveMainChunkCachePlugin(): Plugin {
  const entry = /[/\\]node_modules[/\\]conf[/\\]dist[/\\]source[/\\]index\.js$/;
  return {
    name: 'cindy-preserve-main-chunk-cache',
    enforce: 'pre',
    transform: {
      filter: { id: entry },
      handler(code, id) {
        if (!entry.test(id)) return null;
        const bundled = code.replace(/^delete require\.cache\[__filename\];$/m, '');
        return bundled === code ? null : { code: bundled, map: null };
      },
    },
  };
}

function unzipperOptionalS3Plugin(): Plugin {
  return {
    name: 'cindy-unzipper-optional-s3',
    enforce: 'pre',
    transform: {
      filter: { id: /[/\\]unzipper[/\\]lib[/\\]Open[/\\]index\.js$/ },
      handler(code, id) {
        if (!id.replaceAll('\\', '/').endsWith('/unzipper/lib/Open/index.js')) return null;
        const lazy = code.replace(/\brequire\((['"])@aws-sdk\/client-s3\1\)/g,
          "require('node:module').createRequire(__filename)('@aws-sdk/client-s3')");
        return lazy === code ? null : { code: lazy, map: null };
      },
    },
  };
}

const loginFixturesStub = path.resolve(
  configDir,
  '../../packages/auth-client/fixtures/loginScenarios.production-stub.ts',
);

const DEV_WATCH_BUILD_DELAY_MS = 250;

export default defineConfig(({ command, mode }) => {
  const production = command === 'build' && mode === 'production';
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  const configuredClientEnv = desktopClientBuildEnv({ allowEnvOverride: false });
  const readViteEnv = (key: keyof typeof configuredClientEnv): string =>
    env[key] || process.env[key] || configuredClientEnv[key];
  const allEnv = loadEnv(mode, process.cwd(), '');
  const readMainEnv = (key: string): string => allEnv[key] || process.env[key] || '';
  const readMainEnvPreservingEmpty = (key: string): string =>
    Object.prototype.hasOwnProperty.call(process.env, key)
      ? (process.env[key] ?? '')
      : (allEnv[key] ?? '');
  return {
    esbuild: production ? { charset: 'ascii', supported: { 'template-literal': false } } : undefined,
    plugins: [
      production && mainAsciiPlugin(),
      production && verifyRendererDefinesPlugin(),
      cindyRuntimeSourcePlugin(path.resolve(configDir, '../..'), mode === 'development'),
      zodLocaleSideEffectsPlugin(),
      preserveMainChunkCachePlugin(),
      unzipperOptionalS3Plugin(),
      emitMainI18nLocalesPlugin(configDir),
      emitMainProviderModelsPlugin(configDir),
      ...(mode === 'production' ? [mainBuildProgressPlugin()] : []),
    ],
    resolve: {
      alias:
        mode === 'production'
          ? [{ find: '@cindy/auth-client/fixtures', replacement: loginFixturesStub }]
          : [],
    },
    define: {
      __CINDY_MANAGED_RELEASE__: JSON.stringify(managedHostBuild(process.env.CINDY_FORGE_HANDOVER)?.pin ?? null),
      'import.meta.env.VITE_CINDY_ORCA_TEAM_MODE': JSON.stringify(readMainEnv('VITE_CINDY_ORCA_TEAM_MODE')),
      'import.meta.env.VITE_CINDY_AUTH_REGION': JSON.stringify(
        readViteEnv('VITE_CINDY_AUTH_REGION'),
      ),
      'import.meta.env.VITE_ENDPOINT_MANIFEST_BASE_URL': JSON.stringify(
        readViteEnv('VITE_ENDPOINT_MANIFEST_BASE_URL'),
      ),
      'import.meta.env.VITE_ENDPOINT_MANIFEST_PEER_BASE_URL': JSON.stringify(
        readViteEnv('VITE_ENDPOINT_MANIFEST_PEER_BASE_URL'),
      ),
      'process.env.XDT_LOG_UPLOAD_TARGET': JSON.stringify(readMainEnv('XDT_LOG_UPLOAD_TARGET')),
      'process.env.TRIAGE_BOT_TOKEN': JSON.stringify(readMainEnv('TRIAGE_BOT_TOKEN')),
      'process.env.XDT_FILO_GOOGLE_CLIENT_ID': JSON.stringify(
        readMainEnv('XDT_FILO_GOOGLE_CLIENT_ID'),
      ),
      'process.env.XDT_FILO_GOOGLE_CLIENT_SECRET': JSON.stringify(
        readMainEnv('XDT_FILO_GOOGLE_CLIENT_SECRET'),
      ),
      'process.env.CINDY_WEBAUTHN_APPLE_TEAM_ID': JSON.stringify(
        readMainEnvPreservingEmpty('CINDY_WEBAUTHN_APPLE_TEAM_ID').trim(),
      ),
      'process.env.XDT_VOICE_INPUT_DICTIONARY_TEXT_DEBUG': JSON.stringify(
        readMainEnv('XDT_VOICE_INPUT_DICTIONARY_TEXT_DEBUG'),
      ),
      'process.env.XDT_VOICE_INPUT_ASR_PROVIDER': JSON.stringify(
        readMainEnv('XDT_VOICE_INPUT_ASR_PROVIDER'),
      ),
      'process.env.XDT_UTILITY_MODEL_PROVIDER': JSON.stringify(
        readMainEnv('XDT_UTILITY_MODEL_PROVIDER'),
      ),
      'process.env.XDT_UTILITY_MODEL': JSON.stringify(readMainEnv('XDT_UTILITY_MODEL')),
      'process.env.XDT_UTILITY_MODEL_PROVIDER_CHAIN': JSON.stringify(
        readMainEnv('XDT_UTILITY_MODEL_PROVIDER_CHAIN'),
      ),
      'process.env.XDT_VOICE_INPUT_REFINER_PROVIDER': JSON.stringify(
        readMainEnv('XDT_VOICE_INPUT_REFINER_PROVIDER'),
      ),
      'process.env.XDT_VOICE_INPUT_REFINER_MODEL': JSON.stringify(
        readMainEnv('XDT_VOICE_INPUT_REFINER_MODEL'),
      ),
      'process.env.XDT_VOICE_INPUT_REFINER_KEEPALIVE_MS': JSON.stringify(
        readMainEnv('XDT_VOICE_INPUT_REFINER_KEEPALIVE_MS'),
      ),
      'process.env.XDT_VOICE_INPUT_DISABLE_REFINER_PREWARM': JSON.stringify(
        readMainEnv('XDT_VOICE_INPUT_DISABLE_REFINER_PREWARM'),
      ),
      'process.env.XDT_VOICE_INPUT_REFINER_TIMING': JSON.stringify(
        readMainEnv('XDT_VOICE_INPUT_REFINER_TIMING'),
      ),
      'process.env.XDT_VOICE_INPUT_DISABLE_PRECONNECT': JSON.stringify(
        readMainEnv('XDT_VOICE_INPUT_DISABLE_PRECONNECT'),
      ),
    },
    build: {
      watch:
        mode === 'development' ? { buildDelay: DEV_WATCH_BUILD_DELAY_MS } : undefined,
      commonjsOptions: {
        ignore: ['@aws-sdk/client-s3'],
      },
      rollupOptions: {
        output: {
          onlyExplicitManualChunks: true,
          manualChunks(id: string) {
            const norm = id.replace(/\\/g, '/');
            if (norm.endsWith('/src/main/windowsTempStartup.ts')) return 'windows-temp-startup';
            if (norm.includes('/node_modules/playwright-core/') || norm.endsWith('/browser/local-dispatch.runtime.ts')) {
              return 'browser-control-runtime';
            }
            if (norm.includes('/packages/opencli-vendor/')) {
              return norm.endsWith('/cli-manifest.json') || norm.endsWith('/cindy/catalog.ts') || norm.endsWith('/cindy/selection.json') ? 'browser-recipe-catalog' : 'browser-recipes';
            }
            return undefined;
          },
        },
        external: [
          'original-fs',
          'sqlite',
          'node:sqlite',
          'bufferutil',
          'utf-8-validate',
          'better-sqlite3',
          'protobufjs',
          'protobufjs/minimal',
          '@parcel/watcher',
          'sharp',
          'ssh2',
          'cpu-features',
          'ssh-config',
          'ws',
          'ws/lib/receiver',
          'ws/lib/sender',
          'discord.js',
          'zlib-sync',
          'node-pty',
          'exceljs',
        ],
        onwarn(warning, defaultHandler) {
          if (
            warning.code === 'EVAL' &&
            typeof warning.id === 'string' &&
            warning.id.replace(/\\/g, '/').includes('/gray-matter/lib/engines.js')
          ) {
            return;
          }
          defaultHandler(warning);
        },
      },
    },
  };
});
