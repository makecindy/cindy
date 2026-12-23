import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  runtimeArch: vi.fn(() => 'arm64'),
  install: vi.fn(async () => ({ version: '0.40.25', binary: 'ollama.exe' })),
  start: vi.fn(async () => ({
    runtime: 'ollama' as const,
    kind: 'ready' as const,
    appInstalled: true,
    version: '0.40.25',
  })),
}));
vi.mock('../runtimeArch.js', () => ({ localRuntimeArch: mocks.runtimeArch }));
vi.mock('../ollamaInstall.js', () => ({ installOfficialSidecar: mocks.install }));
vi.mock('../ollamaRuntime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ollamaRuntime.js')>()),
  startOfficialOllamaApp: mocks.start,
}));
vi.mock('../localConnectDetect.js', () => ({ detectLocalConnectPresets: async () => [] }));
vi.mock('../../lifecycle.js', () => ({ onQuit: vi.fn() }));

import { createLocalModelService } from '../service.js';

afterEach(() => {
  vi.clearAllMocks();
});

describe('managed Ollama sidecar architecture', () => {
  it('installs the native ARM64 sidecar when x64 Cindy runs on an ARM64 Windows machine', async () => {
    const service = createLocalModelService({ gpuMemory: async () => undefined, platform: 'win32', userDataDir: '/tmp/cindy-test' });
    await service.installRuntime();
    expect(mocks.runtimeArch).toHaveBeenCalled();
    expect(mocks.install).toHaveBeenCalledWith(
      '/tmp/cindy-test',
      expect.objectContaining({ platform: 'win32', arch: 'arm64' }),
    );
  });

  it('keeps an explicitly injected architecture', async () => {
    const service = createLocalModelService({
      gpuMemory: async () => undefined,
      platform: 'win32',
      arch: 'x64',
      userDataDir: '/tmp/cindy-test',
    });
    await service.installRuntime();
    expect(mocks.runtimeArch).not.toHaveBeenCalled();
    expect(mocks.install).toHaveBeenCalledWith(
      '/tmp/cindy-test',
      expect.objectContaining({ arch: 'x64' }),
    );
  });
});
