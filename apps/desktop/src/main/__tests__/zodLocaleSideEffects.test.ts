/**
 * 依据：Zod v4 在 package.json 声明 sideEffects:false，但默认英文错误映射靠
 * `zod/v4/classic/external.js` 顶层 `config(en())` 注册；Electron Desktop 经 Vite/Rollup
 * 打包时若未保留该模块副作用，所有校验错误（包括 strictObject 未知字段）的 message
 * 会退化成 `"Invalid input"`，破坏插件旧宿主降级检测与 Agent 自纠提示。
 *
 * 既有覆盖缺口：此前无任何测试验证 Vite 打包产物中的 Zod 错误文案是否保留，且无法并入
 * 运行时单测文件（需单独调 Vite build 与 loadConfigFromFile 验证真实打包结果，约 1-2 秒）。
 *
 * 最小失败输入：用 Vite 打包导入 `{ z } from 'zod'` 的模块并运行 `z.strictObject(...).safeParse`
 * 传入未知字段 `dedicatedSession`；未挂插件时 message 为 `"Invalid input"`，挂上
 * `zodLocaleSideEffectsPlugin()` 后保留 `Unrecognized key: "dedicatedSession"`。tier: unit。
 */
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
        message: 'Invalid input',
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

  it('only sets moduleSideEffects on non-external Zod default-locale entry files', async () => {
    const plugin = zodLocaleSideEffectsPlugin();
    const resolveId = plugin.resolveId as (
      this: { resolve: (s: string, i?: string, o?: unknown) => Promise<{ id: string; external?: boolean } | null> },
      source: string,
      importer?: string,
      options?: unknown,
    ) => Promise<{ id: string; moduleSideEffects?: boolean } | null>;

    const matched = await resolveId.call(
      { resolve: async () => ({ id: '/repo/node_modules/zod/v4/classic/external.js' }) },
      './v4/classic/external.js',
    );
    expect(matched).toEqual({
      id: '/repo/node_modules/zod/v4/classic/external.js',
      moduleSideEffects: true,
    });

    const externalMatch = await resolveId.call(
      { resolve: async () => ({ id: '/repo/node_modules/zod/index.js', external: true }) },
      'zod',
    );
    expect(externalMatch).toBeNull();

    const unrelated = await resolveId.call(
      { resolve: async () => ({ id: '/repo/node_modules/zod/v4/locales/zh-CN.js' }) },
      'zod/v4/locales/zh-CN.js',
    );
    expect(unrelated).toBeNull();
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
      expect(flattenPluginNames(loaded?.config.plugins)).toContain(
        'cindy-zod-locale-side-effects',
      );
    },
  );
});
