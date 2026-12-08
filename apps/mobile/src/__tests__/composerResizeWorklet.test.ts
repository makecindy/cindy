import { describe, expect, it } from 'vitest';
import { transformFileSync, type TransformOptions } from '@babel/core';
import Module, { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const sourcePath = path.resolve(__dirname, '..', 'session', 'composerResize.ts');

interface WorkletLike {
  (...args: unknown[]): unknown;
  __closure?: unknown[];
  __workletHash?: number;
}

function loadWorkletTransformedModule(): Record<string, unknown> {
  const out = transformFileSync(sourcePath, {
    filename: sourcePath,
    babelrc: false,
    configFile: false,
    presets: [[require.resolve('babel-preset-expo'), {}]],
    plugins: [require.resolve('react-native-worklets/plugin')],
    caller: {
      name: 'metro',
      supportsStaticESM: false,
      platform: 'android',
    } as unknown as TransformOptions['caller'],
    envName: 'production',
  });
  if (!out?.code) throw new Error('babel produced no output');
  const compiledPath = sourcePath.replace(/\.ts$/, '.js');
  const mod = new Module(compiledPath);
  const nodeModulePaths = (
    Module as unknown as { _nodeModulePaths: (from: string) => string[] }
  )._nodeModulePaths;
  mod.paths = nodeModulePaths(path.dirname(sourcePath));
  (mod as unknown as { _compile: (code: string, filename: string) => void })._compile(
    out.code,
    compiledPath,
  );
  return mod.exports as Record<string, unknown>;
}

describe('composerResize worklets(经 react-native-worklets 插件转译后)', () => {
  it('applyComposerResizeDrag 的 __closure 在模块求值时已拿到辅助函数,UI 线程可调用', () => {
    const exported = loadWorkletTransformedModule();
    const worklet = exported.applyComposerResizeDrag as WorkletLike;
    expect(typeof worklet).toBe('function');
    expect(typeof worklet.__workletHash).toBe('number');
    const closure = worklet.__closure ?? [];
    expect(typeof closure[0], '__closure[0]').toBe('function');
    expect(typeof closure[1], '__closure[1]').toBe('function');
    for (const [name, value] of Object.entries(closure)) {
      expect(value, `__closure.${name}`).not.toBeUndefined();
    }
    expect(worklet({
      startContentHeight: 100,
      translationY: -20,
      bounds: { minContentHeight: 20, maxContentHeight: 300 },
    })).toBe(120);
  });
  it('runs the mid-drag dismissal worklet with initialized captures', () => {
    const fn = loadWorkletTransformedModule().shouldDismissComposerDuringDrag as WorkletLike;
    expect(typeof fn.__workletHash).toBe('number');
    for (const value of Object.values(fn.__closure ?? {})) expect(value).not.toBeUndefined();
    const bounds = { minContentHeight: 28, maxContentHeight: 400 };
    expect(fn({ startContentHeight: 28, translationY: 63, bounds })).toBe(false);
    expect(fn({ startContentHeight: 28, translationY: 64, bounds })).toBe(true);
  });

  it('runs the folding progress worklet with initialized captures', () => {
    const fn = loadWorkletTransformedModule().composerCollapseProgress as WorkletLike;
    expect(typeof fn.__workletHash).toBe('number');
    for (const value of Object.values(fn.__closure ?? {})) expect(value).not.toBeUndefined();
    expect(fn({ startContentHeight: 28, translationY: 12, bounds: { minContentHeight: 28, maxContentHeight: 400 } })).toBe(0.5);
  });

});
