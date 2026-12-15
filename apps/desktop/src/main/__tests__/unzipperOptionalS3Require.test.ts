import fs from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { build, loadConfigFromFile } from 'vite';
import { describe, expect, it } from 'vitest';

const DESKTOP_ROOT = path.resolve(__dirname, '../../..');
const nodeRequire = createRequire(import.meta.url);
const NODE_BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map((moduleName) => `node:${moduleName}`),
]);

describe('vite.main.config unzipper optional @aws-sdk/client-s3 require', () => {
  it('keeps unzipper s3_v3 require("@aws-sdk/client-s3") lazy instead of hoisting it to bundle top level', async () => {
    const loaded = await loadConfigFromFile(
      { command: 'build', mode: 'production' },
      path.join(DESKTOP_ROOT, 'vite.main.config.ts'),
      DESKTOP_ROOT,
    );
    expect(loaded).not.toBeNull();
    const commonjsOptions = loaded?.config.build?.commonjsOptions;
    expect(commonjsOptions?.ignore).toContain('@aws-sdk/client-s3');

    const exceljsEntry = nodeRequire.resolve('exceljs', { paths: [DESKTOP_ROOT] });
    const unzipperEntry = nodeRequire.resolve('unzipper', {
      paths: [path.dirname(exceljsEntry)],
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-unzipper-s3-test-'));
    try {
      await build({
        root: DESKTOP_ROOT,
        configFile: false,
        logLevel: 'silent',
        plugins: [
          {
            name: 'virtual-unzipper-entry',
            resolveId(id) {
              return id.endsWith('virtual-unzipper-entry') ? '\0virtual-unzipper-entry' : null;
            },
            load(id) {
              if (id !== '\0virtual-unzipper-entry') return null;
              return `
                import unzipper from ${JSON.stringify(unzipperEntry)};
                export const hasOpenBuffer = typeof unzipper?.Open?.buffer === 'function';
                export const hasS3V3 = typeof unzipper?.Open?.s3_v3 === 'function';
              `;
            },
          },
        ],
        build: {
          outDir: tmpDir,
          minify: false,
          commonjsOptions,
          lib: {
            entry: 'virtual-unzipper-entry',
            formats: ['cjs'],
            fileName: () => 'bundle.cjs',
          },
          rollupOptions: {
            external: (id) => NODE_BUILTINS.has(id),
          },
        },
      });

      const bundlePath = path.join(tmpDir, 'bundle.cjs');
      const code = fs.readFileSync(bundlePath, 'utf8');
      expect(code).not.toMatch(/^const\s+\S+\s*=\s*require\(["']@aws-sdk\/client-s3["']\);/m);
      expect(code).toMatch(/s3_v3:\s*function[\s\S]*?require\(["']@aws-sdk\/client-s3["']\)/);

      delete nodeRequire.cache[bundlePath];
      const mod = nodeRequire(bundlePath) as {
        hasOpenBuffer: boolean;
        hasS3V3: boolean;
      };
      expect(mod.hasOpenBuffer).toBe(true);
      expect(mod.hasS3V3).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
