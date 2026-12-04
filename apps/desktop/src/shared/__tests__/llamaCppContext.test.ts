import { describe, expect, it } from 'vitest';
import { isOutdatedLlamaCppVersion, llamaCppModelPreset } from '../llamaCpp.js';

describe('managed local context presets', () => {
  const model = { id: 'flash', repo: 'bartowski/Qwen3.8-Flash-Next-GGUF', file: 'a.gguf', size: 1 };
  it('keeps the native default until an explicit extension is selected', () => {
    expect(llamaCppModelPreset(model, {})).toEqual(['[flash]', 'ctx-size = 262144']);
    expect(llamaCppModelPreset(model, { 'pi:cindy-local-llamacpp:other': 1_000_000 })).toHaveLength(
      2,
    );
    expect(llamaCppModelPreset(model, { 'pi:another-provider:flash': 1_000_000 })).toHaveLength(2);
    expect(llamaCppModelPreset(model, { 'pi:cindy-local-llamacpp:flash': 65536 })).toHaveLength(2);
  });
  it('honors the largest harness budget and configures the verified expansion together', () => {
    expect(
      llamaCppModelPreset(model, {
        'pi:cindy-local-llamacpp:flash': 262144,
        'codex:cindy-local-llamacpp:flash': 1_000_000,
      }),
    ).toEqual([
      '[flash]',
      'ctx-size = 1000000',
      'rope-scaling = yarn',
      'rope-scale = 4',
      'yarn-orig-ctx = 262144',
    ]);
    expect(() =>
      llamaCppModelPreset(model, { 'pi:cindy-local-llamacpp:flash': 1_048_576 }),
    ).toThrow('INVALID_MODEL_CONTEXT');
  });
  it.each(['pi', 'codex', 'claude-code'])(
    'rejects unverified expansion from %s for an unrelated GGUF',
    (agent) => {
      const ordinary = { ...model, repo: 'another/model' };
      expect(llamaCppModelPreset(ordinary, {})).toEqual(['[flash]', 'ctx-size = 32768']);
      expect(() =>
        llamaCppModelPreset(ordinary, { [`${agent}:cindy-local-llamacpp:flash`]: 65536 }),
      ).toThrow('INVALID_MODEL_CONTEXT');
      expect(() =>
        llamaCppModelPreset(ordinary, { [`${agent}:cindy-local-llamacpp:flash`]: 100_000_000 }),
      ).toThrow('INVALID_MODEL_CONTEXT');
    },
  );

  // 测试价值
  // - 生产入口与可观察结果：llamaCppModelPreset 为托管 llama-server 生成 models.ini，决定 Qwen4-35B-A3B 的上下文窗口与官方采样参数。
  // - Bug／规则依据：Qwen4-35B-A3B 为原生 1M 上下文，不能套用 Flash-Next 的 YaRN 缩放参数，否则会破坏位置编码。
  // - 现有覆盖缺口：原测试仅覆盖 Flash-Next（需要 YaRN）与未知模型（32K 上限）。
  // - 最小失败输入：ggml-org/Qwen4-35B-A3B-GGUF 与 unsloth/Qwen4-35B-A3B-GGUF 在默认 262K 与 1M 预算下生成 preset。
  // - tier：unit（纯函数）。
  it.each(['ggml-org/Qwen4-35B-A3B-GGUF', 'unsloth/Qwen4-35B-A3B-GGUF'])(
    'configures %s with native 1M context (without YaRN) and official sampling defaults',
    (repo) => {
      const qwen4 = { id: 'qwen4', repo, file: 'Qwen4-35B-A3B-Q4_K_M.gguf', size: 1 };
      expect(llamaCppModelPreset(qwen4, {})).toEqual([
        '[qwen4]',
        'ctx-size = 262144',
        'temp = 1',
        'top-p = 0.95',
        'top-k = 20',
        'min-p = 0',
        'presence-penalty = 0',
      ]);
      expect(
        llamaCppModelPreset(qwen4, { 'pi:cindy-local-llamacpp:qwen4': 1_000_000 }),
      ).toEqual([
        '[qwen4]',
        'ctx-size = 1000000',
        'temp = 1',
        'top-p = 0.95',
        'top-k = 20',
        'min-p = 0',
        'presence-penalty = 0',
      ]);
      expect(() =>
        llamaCppModelPreset(qwen4, { 'pi:cindy-local-llamacpp:qwen4': 1_048_576 }),
      ).toThrow('INVALID_MODEL_CONTEXT');
      const withSidecars = {
        ...qwen4,
        mmproj: 'mmproj-BF16.gguf',
        mtp: 'mtp-Qwen4-35B-A3B-Q4_K_M.gguf',
      };
      expect(llamaCppModelPreset(withSidecars, {}, '/tmp/models')).toEqual([
        '[qwen4]',
        'ctx-size = 262144',
        'temp = 1',
        'top-p = 0.95',
        'top-k = 20',
        'min-p = 0',
        'presence-penalty = 0',
        'mmproj = /tmp/models/qwen4/mmproj-BF16.gguf',
        'spec-draft-model = /tmp/models/qwen4/mtp-Qwen4-35B-A3B-Q4_K_M.gguf',
        'spec-type = draft-mtp',
        'spec-draft-n-max = 3',
      ]);
      // Unsafe sidecar filenames and unsafe model IDs must never inject INI lines.
      expect(
        llamaCppModelPreset(
          { ...qwen4, mmproj: '../escape.gguf', mtp: '../escape.gguf' },
          {},
          '/tmp/models',
        ),
      ).not.toContain('spec-type = draft-mtp');
      expect(() =>
        llamaCppModelPreset({ ...qwen4, id: 'bad]\n[injected' }, {}, '/tmp/models'),
      ).toThrow('INVALID_MODEL_ID');
    },
  );

  // 测试价值
  // - 生产入口与可观察结果：isOutdatedLlamaCppVersion 判定旧版 b* / < v1.1.1 运行时，驱动界面展示升级提示。
  // - Bug／规则依据：Qwen4-35B-A3B 需要 llama.cpp v1.1.1+，既有 b11178 等旧构建必须被识别为过期。
  // - 现有覆盖缺口：此前无 llama.cpp 版本号比较函数与单测。
  // - 最小失败输入：覆盖 b11178、v1.1.0（过期）与 v1.1.1、v1.2.0、空值（不过期）。
  // - tier：unit（纯函数）。
  it('identifies legacy b* tags and versions below v1.1.1 as outdated', () => {
    expect(isOutdatedLlamaCppVersion('b11178')).toBe(true);
    expect(isOutdatedLlamaCppVersion('v1.0.9')).toBe(true);
    expect(isOutdatedLlamaCppVersion('v1.1.0')).toBe(true);
    expect(isOutdatedLlamaCppVersion('v1.1.1')).toBe(false);
    expect(isOutdatedLlamaCppVersion('v1.2.0')).toBe(false);
    expect(isOutdatedLlamaCppVersion(undefined)).toBe(false);
  });
});
