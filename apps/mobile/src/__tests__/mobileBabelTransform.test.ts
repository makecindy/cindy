import * as locale from '../i18n/locale';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const config = require('../../metro.config.js');
const transformer = require(config.transformer.babelTransformerPath);
const generate = require('@babel/generator').default;
const projectRoot = path.resolve(__dirname, '../..');

afterEach(() => vi.unstubAllEnvs());

function compileWorklet(dev: boolean) {
  const { ast } = transformer.transform({
    filename: __filename,
    src: "function calculate() { 'worklet'; return 42; }",
    options: {
      dev, platform: 'ios', projectRoot, enableBabelRCLookup: true,
      customTransformOptions: { engine: 'hermes' },
    },
    plugins: [],
  });
  return new Function(`${generate(ast).code}; return calculate;`)();
}

it('release worklets omit debug allocations even when the build inherits development variables', () => {
  vi.stubEnv('NODE_ENV', 'development');
  vi.stubEnv('BABEL_ENV', 'development');
  const worklet = compileWorklet(false);
  expect(worklet()).toBe(42);
  expect(worklet.__workletHash).toEqual(expect.any(Number));
  expect(worklet.__stackDetails).toBeUndefined();
  expect(worklet.__initData.sourceMap).toBeUndefined();
  expect(process.env.NODE_ENV).toBe('development');
  expect(process.env.BABEL_ENV).toBe('development');
});

it('development worklets retain debugging even when the parent environment says production', () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('BABEL_ENV', 'production');
  const worklet = compileWorklet(true);
  expect(worklet()).toBe(42);
  expect(worklet.__stackDetails[0]).toBeInstanceOf(Error);
  expect(worklet.__initData.sourceMap).toEqual(expect.any(String));
  expect(process.env.NODE_ENV).toBe('production');
  expect(process.env.BABEL_ENV).toBe('production');
});

it.each(['ios', 'android'])('only evaluates the active locale and its fallbacks in the %s release bundle', async platform => {
  const filename = 'src/i18n/index.ts';
  const worker = require('@expo/metro/metro/DeltaBundler/Worker');
  const options = { dev: false, hot: false, platform };
  const { transform } = await config.transformer.getTransformOptions([filename], options, async () => []);
  const { result: { output, dependencies } } = await worker.transform(
    filename,
    { ...options, ...transform, type: 'module', minify: false, customTransformOptions: { engine: 'hermes' } },
    projectRoot,
    { transformerPath: config.transformerPath, transformerConfig: config.transformer },
  );
  const names = dependencies.map((dep: { name: string }) => dep.name);
  for (const language of ['en', 'zh-CN', 'zh-Hant-x-lzh', 'it'] as const) {
    const i18n = require('i18next').createInstance();
    const loaded = new Set<string>();
    const load = (name: string) => {
      if (name === './locale') return locale;
      if (name === './systemLocale') return { detectSystemLocale: () => language };
      if (name === 'i18next') return i18n;
      if (name.startsWith('./locales/')) {
        const id = name.slice('./locales/'.length);
        loaded.add(id);
        return { __esModule: true, default: { id }, common: { id } };
      }
      return require(name);
    };
    const factory = new Function('__d', output[0].data.code);
    factory((init: (...args: unknown[]) => void) => init({}, load, null, null, {}, {}, names));
    const expectedLoaded = new Set(locale.requiredLocalesFor(language));
    expect([...loaded]).toEqual([...expectedLoaded]);
    expect(i18n.t('id')).toBe(language);
    for (const target of ['fr', 'it'] as const) {
      await i18n.changeLanguage(target);
      expect(i18n.t('id')).toBe(target);
      expectedLoaded.add(target);
      expect([...loaded]).toEqual([...expectedLoaded]);
    }
  }
});
