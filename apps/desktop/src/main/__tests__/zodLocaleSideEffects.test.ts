import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { build, loadConfigFromFile, type PluginOption } from 'vite';
import { describe, expect, it } from 'vitest';
import { zodLocaleSideEffectsPlugin } from '../../../zod-locale-side-effects';

const DESKTOP_ROOT = path.resolve(__dirname, '../../..');
const nodeRequire = createRequire(import.meta.url);

function flattenPluginNames(plugins: PluginOption[] | undefined): string[] {
  if (!plugins) return [];
  const names: string[] = [];
  for (const item of plugins) {
    if (!item || typeof item === 'boolean') continue;
    if (Array.isArray(item)) {
      names.push(...flattenPluginNames(item));
    } else if (typeof item === 'object' && 'name' in item && typeof item.name === 'string') {
      names.push(item.name);
    }
  }
  return names;
}

async function bundleAndParseUnknownKey(outDir: string, plugins: PluginOption[]) {
  await build({
    root: DESKTOP_ROOT,
    configFile: false,
    logLevel: 'silent',
    plugins: [
      ...plugins,
      {
        name: 'virtual-zod-repro-entry',
        resolveId(id) {
          return id.endsWith('virtual-zod-repro-entry') ? '\0virtual-zod-repro-entry' : null;
        },
        load(id) {
          if (id !== '\0virtual-zod-repro-entry') return null;
          return `
            import { z } from 'zod';
            export function run() {
              const s = z.strictObject({ name: z.string() });
              return s.safeParse({ name: 'ok', dedicatedSession: { sourceSessionId: 's1' } }).error.issues;
            }
          `;
        },
      },
    ],
    build: {
      outDir,
      lib: {
        entry: 'virtual-zod-repro-entry',
        formats: ['cjs'],
        fileName: () => 'bundle.cjs',
      },
    },
  });
  const bundlePath = path.join(outDir, 'bundle.cjs');
  delete nodeRequire.cache[bundlePath];
  const mod = nodeRequire(bundlePath) as {
    run: () => Array<{ code?: string; keys?: string[]; message?: string }>;
  };
  return mod.run();
}

describe('zodLocaleSideEffectsPlugin', () => {
  it('preserves Zod v4 default English locale messages in Vite production bundles', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-zod-locale-test-'));
    try {
      const withoutPlugin = await bundleAndParseUnknownKey(path.join(tmpDir, 'without'), []);
      expect(withoutPlugin[0]).toMatchObject({
        code: 'unrecognized_keys',
        keys: ['dedicatedSession'],
        message: 'Unrecognized key: "dedicatedSession"',
      });

      const withPlugin = await bundleAndParseUnknownKey(path.join(tmpDir, 'with'), [
        zodLocaleSideEffectsPlugin(),
      ]);
      expect(withPlugin[0]).toMatchObject({
        code: 'unrecognized_keys',
        keys: ['dedicatedSession'],
        message: 'Unrecognized key: "dedicatedSession"',
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('marks only Zod default-locale entry files as having side effects', () => {
    const plugin = zodLocaleSideEffectsPlugin();
    const transform = (typeof plugin.transform === 'object' && plugin.transform.handler) as (
      code: string,
      id: string,
    ) => { code: string; moduleSideEffects?: boolean } | null;

    expect(transform('', '/repo/node_modules/zod/v4/classic/external.js')).toMatchObject({
      moduleSideEffects: true,
    });
    expect(transform('', '/repo/node_modules/zod/index.js')).toMatchObject({
      moduleSideEffects: true,
    });
    expect(transform('', 'C:\\repo\\node_modules\\zod\\v4\\classic\\index.js')).toMatchObject({
      moduleSideEffects: true,
    });
    expect(transform('', '/repo/node_modules/zod/v4/locales/zh-CN.js')).toBeNull();
    expect(transform('', '/repo/src/app.ts')).toBeNull();
  });

  it('leaves module resolution untouched so unrelated imports resolve only once', () => {
    expect(zodLocaleSideEffectsPlugin().resolveId).toBeUndefined();
  });

  it.each(['vite.main.config.ts', 'vite.preload.config.ts', 'vite.renderer.config.ts'])(
    'is registered in Desktop %s',
    async (configFile) => {
      const loaded = await loadConfigFromFile(
        { command: 'build', mode: 'production' },
        path.join(DESKTOP_ROOT, configFile),
        DESKTOP_ROOT,
      );
      expect(loaded).not.toBeNull();
      expect(flattenPluginNames(loaded?.config.plugins)).toContain('cindy-zod-locale-side-effects');
    },
  );
});
