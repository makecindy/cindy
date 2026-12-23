import os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../maker-host/active-catalog.js', () => ({
  getActiveCatalog: () => ({ providers: [] }),
  getActiveLocalModelCatalog: () => undefined,
}));
vi.mock('../../maker-host/custom-provider-store.js', () => ({ customProviderExists: async () => false }));
vi.mock('../managedLlamaCppProvider.js', () => ({ ensureManagedLlamaCppProvider: async () => false }));

import { createLlamaCppActions } from '../llamaCppIpcCore.js';

const N1X_NAME = 'NVIDIA RTX Spark N1X (6144-core Blackwell RTX GPU)';

function actions(gpuMemory: () => Promise<{ kind: 'nvidia-unified'; name?: string; dedicatedBytes: number } | undefined>) {
  return createLlamaCppActions({
    service: {
      snapshot: async () => ({ supported: true, running: false, models: [] }),
      start: vi.fn(),
      stop: vi.fn(),
      pause: vi.fn(),
      resume: vi.fn(),
      cancel: vi.fn(),
    } as never,
    active: () => true,
    refreshCatalog: vi.fn(),
    broadcastChanged: vi.fn(),
    getLocalCatalog: () => undefined,
    canReconcile: () => false,
    gpuMemory,
    arch: () => 'arm64',
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('llama.cpp status recommendation basis', () => {
  it('passes the probed NVIDIA default VRAM into the recommendation on ARM64 Windows', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    vi.spyOn(os, 'totalmem').mockReturnValue(Math.round(63.6 * 1024 ** 3));
    const status = await actions(async () => ({
      kind: 'nvidia-unified',
      name: N1X_NAME,
      dedicatedBytes: 64000 * 1024 ** 2,
    })).status();
    expect(status.recommendation).toMatchObject({
      featuredIds: ['qwen38-27b'],
      memoryGb: 64,
      appleSilicon: false,
      hardware: { gpuName: N1X_NAME, dedicatedGb: 62.5, systemGb: 64, overflowGb: 128 },
      overflowIds: [],
    });
  });

  it('keeps the system-memory recommendation when no GPU is detected', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    vi.spyOn(os, 'totalmem').mockReturnValue(Math.round(63.6 * 1024 ** 3));
    const status = await actions(async () => undefined).status();
    expect(status.recommendation.memoryGb).toBe(63);
    expect(status.recommendation).not.toHaveProperty('hardware');
    expect(status.recommendation).not.toHaveProperty('overflowIds');
  });
});
