import { promisify } from 'node:util';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  existsSync: vi.fn(),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const customPromisified = (file: string, args: string[], options?: unknown) =>
    new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      mocks.execFile(
        file,
        args,
        options,
        (error: Error | null, stdout: string, stderr: string) => {
          if (error) reject(error);
          else resolve({ stdout, stderr });
        },
      );
    });
  Object.defineProperty(mocks.execFile, promisify.custom, {
    value: customPromisified,
    configurable: true,
  });
  return { ...actual, execFile: mocks.execFile };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    default: { ...actual, existsSync: mocks.existsSync },
    existsSync: mocks.existsSync,
  };
});

import { createDefaultPlatformAdapter } from '../platform/defaultAdapter.js';
import * as diagnostics from '../platform/windowsDiagnostics.js';

function stubExecFile(
  handler: (file: string, args: string[]) => { error?: Error; stdout?: string },
) {
  mocks.execFile.mockImplementation(
    (
      file: string,
      args: string[],
      _options: unknown,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      const result = handler(file, args);
      if (result.error) {
        callback(result.error, '', '');
      } else {
        callback(null, result.stdout ?? '', '');
      }
      return { stdin: { on: vi.fn(), end: vi.fn() } };
    },
  );
}

describe('createDefaultPlatformAdapter systemAudio and viewerDisplay probes', () => {
  beforeEach(() => {
    mocks.execFile.mockReset();
    mocks.existsSync.mockReset().mockReturnValue(true);
  });

  it('routes Mac clipboard probe failures to the controlled diagnostic writer', async () => {
    const report = vi.fn();
    const log = vi.spyOn(diagnostics, 'createWindowsDiagnosticLog').mockReturnValue(report);
    try {
      stubExecFile(() => ({ error: Object.assign(new Error('private text'), { code: 'EACCES' }) }));
      const adapter = createDefaultPlatformAdapter({
        platform: 'darwin', inputBinaryPath: 'fixture', logsDir: 'fixture-logs',
      });
      expect(await adapter.clipboard!.supported()).toBe(false);
      expect(log).toHaveBeenCalledWith('fixture-logs', 'clipboard');
      expect(report.mock.calls).toEqual([['probe', 'ACCESS_DENIED']]);
    } finally {
      log.mockRestore();
    }
  });

  it('dynamically checks Windows --check-audio after caching --version and retries after transient failures', async () => {
    let versionCalls = 0;
    let checkAudioCalls = 0;
    let endpointAvailable = false;
    stubExecFile((_file, args) => {
      if (args[0] === '--version') {
        versionCalls++;
        if (versionCalls === 1) return { error: new Error('transient spawn failure') };
        return { stdout: JSON.stringify({ features: ['systemAudio'] }) };
      }
      if (args[0] === '--check-audio') {
        checkAudioCalls++;
        return { stdout: JSON.stringify({ available: endpointAvailable }) };
      }
      return { error: new Error(`unexpected args: ${args.join(' ')}`) };
    });

    const adapter = createDefaultPlatformAdapter({
      platform: 'win32',
      mediaBinaryPath: 'C:\\bin\\cindy-remote-media.exe',
      inputBinaryPath: 'C:\\bin\\cindy-windows-desktop-input.exe',
    });

    expect(await adapter.systemAudioAvailable!()).toBe(false);
    expect(versionCalls).toBe(1);
    expect(checkAudioCalls).toBe(0);

    expect(await adapter.systemAudioAvailable!()).toBe(false);
    expect(versionCalls).toBe(2);
    expect(checkAudioCalls).toBe(1);

    endpointAvailable = true;
    expect(await adapter.systemAudioAvailable!()).toBe(true);
    expect(versionCalls).toBe(2);
    expect(checkAudioCalls).toBe(2);

    endpointAvailable = false;
    expect(await adapter.systemAudioAvailable!()).toBe(false);
    expect(versionCalls).toBe(2);
    expect(checkAudioCalls).toBe(3);
  });

  it('probes macOS systemAudio and viewerDisplay with retry-on-failure and cache-on-success', async () => {
    let probeCalls = 0;
    let supportsAudioCalls = 0;
    stubExecFile((file, args) => {
      if (args[0] === '--version') {
        return { stdout: JSON.stringify({ features: ['systemAudio'] }) };
      }
      if (args[0] === '--supports-audio') {
        supportsAudioCalls++;
        if (supportsAudioCalls === 1) return { error: new Error('temporary failure') };
        return { stdout: '' };
      }
      if (file.endsWith('cindy-viewer-display') && args[0] === '--probe') {
        probeCalls++;
        if (probeCalls === 1) return { error: new Error('probe failed') };
        return { stdout: '{"available":true}\n' };
      }
      return { error: new Error(`unexpected ${file} ${args.join(' ')}`) };
    });

    const adapter = createDefaultPlatformAdapter({
      platform: 'darwin',
      mediaBinaryPath: '/tools/cindy-remote-media',
      macCaptureBinaryPath: '/tools/cindy-macos-h264-capture',
      macViewerDisplayBinaryPath: '/tools/cindy-viewer-display',
      inputBinaryPath: '/tools/cindy-macos-desktop-input',
    });

    expect(await adapter.systemAudioAvailable!()).toBe(false);
    expect(await adapter.systemAudioAvailable!()).toBe(true);
    expect(await adapter.systemAudioAvailable!()).toBe(true);
    expect(supportsAudioCalls).toBe(2);

    expect(await adapter.viewerDisplayAvailable!()).toBe(false);
    expect(await adapter.viewerDisplayAvailable!()).toBe(true);
    expect(await adapter.viewerDisplayAvailable!()).toBe(true);
    expect(probeCalls).toBe(2);
  });
});
