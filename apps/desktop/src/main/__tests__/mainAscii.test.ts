import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { build, loadConfigFromFile, type Plugin } from 'vite';
import { expect, it } from 'vitest';
import { asciiPattern } from '../../../main-ascii';

async function config(mode: string) {
  const loaded = await loadConfigFromFile(
    { command: 'build', mode },
    path.resolve(__dirname, '../../../vite.main.config.ts'),
  );
  if (!loaded) throw new Error('Missing main configuration');
  return loaded.config;
}

it('uses code units for legacy regex and code points for Unicode regex', () => {
  expect(asciiPattern('🚀+', '')).toBe('\\ud83d\\ude80+');
  for (const flags of ['u', 'v']) {
    expect(asciiPattern('🚀+', flags)).toBe('\\u{1f680}+');
  }
  expect(asciiPattern('\ud800', '')).toBe('\\ud800');
  expect(asciiPattern('\\中', '')).toBe('\\u4e2d');
  expect(asciiPattern('\\\\中', '')).toBe('\\\\\\u4e2d');
});

it('keeps development builds unchanged', async () => {
  const development = await config('development');
  expect(development.esbuild).toBeUndefined();
  expect(development.plugins).not.toContainEqual(expect.objectContaining({ name: 'cindy-main-ascii' }));
});

it('emits ASCII main chunks while preserving regex, tagged templates and license text', async () => {
  const production = await config('production');
  expect(production.esbuild).toMatchObject({ charset: 'ascii' });
  const plugin = production.plugins?.find(
    (item): item is Plugin => !!item && 'name' in item && item.name === 'cindy-main-ascii',
  );
  expect(plugin).toBeDefined();
  const notice = '/*! © Wärting */';
  const source = [
    notice,
    'const 中文 = "你好🚀";',
    'globalThis.result = [中文, String.raw`中\\n${中文}`,',
    '  /[一-龥，]+/g, /🚀+/u, /[🚀😀]/v, /🚀+/, /\\中/, /\\\\中/];',
  ].join('\n');
  const builds = await build({
    configFile: false,
    logLevel: 'silent',
    esbuild: production.esbuild,
    plugins: [
      plugin,
      {
        name: 'main-ascii-fixture',
        resolveId: id => id.endsWith('fixture.js') ? id : null,
        load: id => id.endsWith('fixture.js') ? source : null,
      },
    ],
    build: {
      lib: { entry: 'fixture.js', formats: ['cjs'] },
      target: 'esnext',
      minify: 'esbuild',
      write: false,
      sourcemap: true,
    },
  });
  if (!Array.isArray(builds)) throw new Error('Expected library output');
  const { output } = builds[0];
  const [chunk] = output;
  expect(Buffer.from(chunk.code).every(byte => byte < 128)).toBe(true);
  expect(chunk.map?.sourcesContent).toContain(source);
  expect(output.some(item => item.type === 'asset' && item.source === notice)).toBe(true);
  const [text, raw, ...patterns] = runInNewContext(chunk.code + ';result');
  expect([text, raw]).toEqual(['你好🚀', '中\\n你好🚀']);
  const originals: RegExp[] = runInNewContext(source + ';result.slice(2)');
  expect(patterns).toHaveLength(originals.length);
  for (const [index, original] of originals.entries()) {
    for (const value of ['中文，', '🚀🚀', '🚀\ude80', '😀', '\\中', '\ud800', 'abc']) {
      expect(value.match(patterns[index])?.[0]).toBe(value.match(original)?.[0]);
    }
  }
});
