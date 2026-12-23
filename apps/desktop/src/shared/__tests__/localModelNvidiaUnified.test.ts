import { describe, expect, it } from 'vitest';
import { BUNDLED_CATALOG } from '@cindy/model-providers';
import { resolveLlamaCppModelLists } from '../llamaCppCatalog.js';
import {
  localMemoryBudget,
  nominalMemoryGb,
  recommendForHost,
  resolveOllamaModelLists,
  usesSystemMemoryOverflow,
  type LocalModelRecommendInput,
} from '../localModelRuntime.js';

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const N1X_NAME = 'NVIDIA RTX Spark N1X (6144-core Blackwell RTX GPU)';

const n1x128: LocalModelRecommendInput = {
  platform: 'win32',
  arch: 'arm64',
  totalmemBytes: Math.round(63.6 * GIB),
  gpu: { kind: 'nvidia-unified', name: N1X_NAME, dedicatedBytes: 64000 * MIB },
};

function catalogWithThreshold(id: string, minUnifiedMemoryGb: number, featuredIds: string[]) {
  const source = structuredClone(BUNDLED_CATALOG.modelRegistry!.localModels!);
  for (const variant of source.models.find((model) => model.id === id)!.variants) {
    variant.minUnifiedMemoryGb = minUnifiedMemoryGb;
  }
  source.featuredIds = featuredIds;
  return source;
}

describe('nominal memory tiers', () => {
  it.each([
    [62.5, 64],
    [63.6, 64],
    [126.1, 128],
    [31.25, 32],
    [23.4, 24],
    [7.6, 8],
    [40, 40],
    [59, 59],
    [0, 0],
  ])('reads %f GiB as %i GB', (gib, expected) => {
    expect(nominalMemoryGb(gib * GIB)).toBe(expected);
  });

  it('ignores invalid sizes', () => {
    expect(nominalMemoryGb(Number.NaN)).toBe(0);
    expect(nominalMemoryGb(-1)).toBe(0);
  });
});

describe('NVIDIA unified memory recommendations', () => {
  it('budgets the 128 GB N1X by its 62.5 GiB default VRAM without dropping a tier', () => {
    const budget = localMemoryBudget(n1x128);
    expect(budget).toEqual({
      memoryGb: 64,
      budgetBytes: 64000 * MIB,
      hardware: {
        kind: 'nvidia-unified',
        gpuName: N1X_NAME,
        dedicatedGb: 62.5,
        systemGb: 64,
        overflowGb: 128,
      },
    });
    const host = recommendForHost(n1x128);
    expect(host.memoryGb).toBe(64);
    expect(host.primary?.id).toBe('qwen38-27b');
    expect(host.primary?.libraryName).toBe('qwen3.8:27b');
    expect(host.reason).toBe('generic-27b');
    expect(host.appleSilicon).toBe(false);
  });

  it('keeps models within default VRAM primary and marks larger ones as system-memory overflow', () => {
    const remote = catalogWithThreshold('nemotron35-30b', 96, ['nemotron35-30b', 'qwen38-27b']);
    const host = recommendForHost(n1x128, remote);
    expect(host.primary?.id).toBe('qwen38-27b');
    expect(usesSystemMemoryOverflow(host.hardware, host.memoryGb, 96)).toBe(true);
    expect(usesSystemMemoryOverflow(host.hardware, host.memoryGb, 128)).toBe(true);
    expect(usesSystemMemoryOverflow(host.hardware, host.memoryGb, 192)).toBe(false);
    expect(usesSystemMemoryOverflow(host.hardware, host.memoryGb, 32)).toBe(false);
    expect(usesSystemMemoryOverflow(undefined, host.memoryGb, 96)).toBe(false);

    const lists = resolveLlamaCppModelLists(n1x128, remote);
    expect(lists.recommendation.featuredIds).toEqual(['qwen38-27b']);
    expect(lists.recommendation.overflowIds).toEqual(['nemotron35-30b']);
    expect(lists.recommendation.hardware?.overflowGb).toBe(128);
  });

  it('does not offer models beyond combined memory as overflow', () => {
    const lists = resolveLlamaCppModelLists(n1x128);
    expect(lists.recommendation.featuredIds).toEqual(['qwen38-27b']);
    expect(lists.recommendation.overflowIds).not.toContain('qwen38-flash-next');
    expect(lists.recommendation.overflowIds).not.toContain('laguna-s21-118b');
  });

  it.each([
    [24576, 38.5, 24, null, ['qwen38-27b', 'qwen36-35b', 'nemotron35-30b']],
    [32000, 31.5, 32, 'qwen38-27b', ['nemotron35-30b']],
    [40960, 23, 40, 'qwen38-27b', ['nemotron35-30b']],
    [49152, 15, 48, 'qwen38-27b', []],
  ])(
    'reads a 64 GB machine with %i MiB VRAM from the reported split, not a fixed half',
    (dedicatedMiB, systemGib, memoryGb, primary, overflowIds) => {
      const input: LocalModelRecommendInput = {
        platform: 'win32',
        arch: 'arm64',
        totalmemBytes: Math.round(systemGib * GIB),
        gpu: { kind: 'nvidia-unified', dedicatedBytes: dedicatedMiB * MIB },
      };
      const host = recommendForHost(input);
      expect(host.memoryGb).toBe(memoryGb);
      expect(host.hardware?.overflowGb).toBe(64);
      expect(host.hardware).not.toHaveProperty('gpuName');
      expect(host.primary?.id ?? null).toBe(primary);
      expect(resolveLlamaCppModelLists(input).recommendation.overflowIds).toEqual(overflowIds);
    },
  );

  it.each<[string, LocalModelRecommendInput]>([
    ['x64 Windows', { ...n1x128, arch: 'x64' }],
    ['Linux ARM64', { ...n1x128, platform: 'linux' }],
    ['macOS', { ...n1x128, platform: 'darwin' }],
    ['a missing VRAM size', { ...n1x128, gpu: { kind: 'nvidia-unified', dedicatedBytes: 0 } }],
    ['an invalid VRAM size', { ...n1x128, gpu: { kind: 'nvidia-unified', dedicatedBytes: Number.NaN } }],
  ])('keeps the existing system-memory recommendation for %s', (_label, input) => {
    const { gpu: _gpu, ...plain } = input;
    expect(recommendForHost(input)).toEqual(recommendForHost(plain));
    expect(resolveOllamaModelLists(input)).toEqual(resolveOllamaModelLists(plain));
    expect(resolveLlamaCppModelLists(input)).toEqual(resolveLlamaCppModelLists(plain));
    expect(recommendForHost(input)).not.toHaveProperty('hardware');
  });

  it('falls back to system memory when the GPU is not detected', () => {
    const { gpu: _gpu, ...plain } = n1x128;
    const host = recommendForHost(plain);
    expect(host.memoryGb).toBe(63);
    expect(host.primary?.id).toBe('qwen38-27b');
    expect(host).not.toHaveProperty('hardware');
    expect(resolveLlamaCppModelLists(plain).recommendation).not.toHaveProperty('overflowIds');
  });

  it('exposes the hardware basis on Ollama lists', () => {
    expect(resolveOllamaModelLists(n1x128)).toMatchObject({
      memoryGb: 64,
      recommendReason: 'generic-27b',
      hardware: { dedicatedGb: 62.5, systemGb: 64, overflowGb: 128 },
    });
  });
});
