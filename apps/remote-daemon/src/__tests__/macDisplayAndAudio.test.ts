import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import type { RemoteDesktopDisplay, RemoteDesktopDisplayMode } from '@cindy/device-link';
import {
  MacDisplayModesManager,
  waitForMacDisplaySize,
} from '../../../desktop/src/main/remote-desktop/macDisplayModesCore.js';
import { createMacViewerDisplayCore } from '../../../desktop/src/main/remote-desktop/macViewerDisplayCore.js';
import {
  buildMacOsH264CaptureArgs,
} from '../platform/defaultAdapter.js';
import { RemoteDesktopService, type PlatformDesktopAdapter } from '../remoteDesktopService.js';

function fakeViewerDisplayProcess() {
  const proc = new EventEmitter() as unknown as ChildProcessWithoutNullStreams & {
    killed: boolean;
  };
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const written: string[] = [];
  stdin.on('data', (chunk: Buffer) => written.push(chunk.toString('utf8')));
  Object.assign(proc, {
    stdin,
    stdout,
    stderr,
    killed: false,
    kill: vi.fn(() => {
      proc.killed = true;
      proc.emit('exit', 0, 'SIGTERM');
      return true;
    }),
  });
  return { proc, stdin, stdout, written };
}

describe('macOS remote-daemon displayModes, viewerDisplay, and systemAudio', () => {
  it('reads, validates, and switches macOS display modes and waits for display geometry', async () => {
    const exec = vi.fn(async (_bin: string, args: string[]) => {
      if (args[0] === '--display-modes') {
        return {
          stdout: JSON.stringify([
            { id: '1', width: 1440, height: 900, current: false },
            { id: '2', width: 2560, height: 1440, current: true, native: true },
          ]),
        };
      }
      return { stdout: '' };
    });
    const manager = new MacDisplayModesManager(() => '/tools/cindy-macos-desktop-input', exec);
    expect(await manager.available()).toBe(true);
    expect(await manager.read('69733248')).toEqual([
      { id: '1', width: 1440, height: 900, current: false },
      { id: '2', width: 2560, height: 1440, current: true, native: true },
    ]);

    const beforeChange = vi.fn();
    await manager.set('69733248', '1', beforeChange);
    expect(beforeChange).toHaveBeenCalledOnce();
    expect(exec).toHaveBeenLastCalledWith(
      '/tools/cindy-macos-desktop-input',
      ['--display-mode', '69733248', '1'],
      { timeout: 5000, maxBuffer: 1024 },
    );

    await expect(manager.set('69733248', '999', vi.fn())).rejects.toThrow('DESKTOP_DISPLAY_MODE_MISSING');
    await expect(manager.read('bad-id')).rejects.toThrow('DESKTOP_DISPLAY_MODES_UNAVAILABLE');

    let calls = 0;
    const settled = await waitForMacDisplaySize(
      async () => {
        calls++;
        return calls < 2
          ? [{ id: '69733248', name: 'Display 1', width: 2560, height: 1440 }]
          : [{ id: '69733248', name: 'Display 1', width: 1440, height: 900 }];
      },
      '69733248',
      { width: 1440, height: 900 },
      () => {},
      { requirePresent: true, attempts: 5, delayMs: 1 },
    );
    expect(settled).toEqual({ id: '69733248', name: 'Display 1', width: 1440, height: 900 });
  });

  it('creates, resizes, and restores a macOS virtual viewer display without Electron', async () => {
    const fake = fakeViewerDisplayProcess();
    let displays: RemoteDesktopDisplay[] = [
      { id: '10', name: 'Display 1', width: 2560, height: 1440 },
    ];
    fake.stdin.on('end', () => {
      displays = [{ id: '10', name: 'Display 1', width: 2560, height: 1440 }];
      setImmediate(() => fake.proc.emit('exit', 0, null));
    });
    const onFailure = vi.fn();
    const handle = await createMacViewerDisplayCore({
      executable: '/tools/cindy-viewer-display',
      sourceDisplayId: '10',
      listDisplays: async () => displays,
      isCurrent: () => true,
      onFailure,
      spawnProcess: () => fake.proc,
      resizePollAttempts: 10,
      resizePollDelayMs: 1,
    });

    const resizing = handle.resize(1920, 1080, () => true);
    await vi.waitFor(() => expect(fake.written.length).toBeGreaterThan(0));
    expect(JSON.parse(fake.written.join(''))).toEqual({
      sourceDisplayId: '10',
      width: 1920,
      height: 1080,
    });
    displays = [{ id: '77', name: 'Cindy Remote Desktop', width: 1920, height: 1080 }];
    fake.stdout.write(
      `${JSON.stringify({ id: 77, width: 1920, height: 1080, logicalWidth: 1920, logicalHeight: 1080 })}\n`,
    );

    const resized = await resizing;
    expect(resized).toEqual({ id: '77', name: 'Cindy Remote Desktop', width: 1920, height: 1080 });
    expect(handle.displayId).toBe('77');

    const restored = await handle.restore!(() => true);
    expect(restored).toEqual({ id: '10', name: 'Display 1', width: 2560, height: 1440 });
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('restores a headless macOS virtual display when macOS assigns a new placeholder display ID', async () => {
    const fake = fakeViewerDisplayProcess();
    let displays: RemoteDesktopDisplay[] = [
      { id: '50', name: 'Display 1', width: 1920, height: 1080 },
    ];
    fake.stdin.on('end', () => {
      displays = [{ id: '52', name: 'Display 1', width: 1920, height: 1080 }];
      setImmediate(() => fake.proc.emit('exit', 0, null));
    });
    const handle = await createMacViewerDisplayCore({
      executable: '/tools/cindy-viewer-display',
      sourceDisplayId: '50',
      listDisplays: async () => displays,
      isCurrent: () => true,
      onFailure: vi.fn(),
      spawnProcess: () => fake.proc,
      resizePollAttempts: 10,
      resizePollDelayMs: 1,
    });

    const resizing = handle.resize(1600, 900, () => true);
    await vi.waitFor(() => expect(fake.written.length).toBeGreaterThan(0));
    displays = [{ id: '51', name: 'Display 1', width: 1600, height: 900 }];
    fake.stdout.write(
      `${JSON.stringify({ id: 51, width: 1600, height: 900, logicalWidth: 1600, logicalHeight: 900, headless: true })}\n`,
    );

    const resized = await resizing;
    expect(resized).toEqual({ id: '51', name: 'Display 1', width: 1600, height: 900 });

    const restored = await handle.restore!(() => true);
    expect(restored).toEqual({ id: '52', name: 'Display 1', width: 1920, height: 1080 });
  });

  it('advertises viewerDisplay, displayModes, and systemAudio in RemoteDesktopService and restores on stopAndRestore', async () => {
    let currentDisplay: RemoteDesktopDisplay = { id: '10', name: 'Display 1', width: 2560, height: 1440 };
    let virtualActive = false;
    const dispose = vi.fn();
    const restoreViewer = vi.fn(async () => {
      virtualActive = false;
      currentDisplay = { id: '10', name: 'Display 1', width: 2560, height: 1440 };
      return currentDisplay;
    });
    const resizeViewer = vi.fn(async (width: number, height: number) => {
      virtualActive = true;
      currentDisplay = { id: '77', name: 'Cindy Remote Desktop', width, height };
      return currentDisplay;
    });
    const setDisplayMode = vi.fn(async (_id: string, modeId: string, beforeChange: () => void) => {
      beforeChange();
      if (modeId === '1') {
        currentDisplay = { id: '10', name: 'Display 1', width: 1920, height: 1080 };
      }
    });
    const restoreDisplayMode = vi.fn(async (_id: string, _modeId: string, beforeChange: () => void) => {
      beforeChange();
      currentDisplay = { id: '10', name: 'Display 1', width: 2560, height: 1440 };
    });

    const adapter: PlatformDesktopAdapter = {
      platform: 'darwin',
      async listDisplays() {
        return [currentDisplay];
      },
      async canControl() {
        return true;
      },
      async displayModesAvailable() {
        return true;
      },
      async displayModes(): Promise<RemoteDesktopDisplayMode[]> {
        return [
          { id: '1', width: 1920, height: 1080, current: currentDisplay.width === 1920 },
          { id: '2', width: 2560, height: 1440, current: currentDisplay.width === 2560, native: true },
        ];
      },
      async displayPresent(id) {
        return id === '10';
      },
      setDisplayMode,
      restoreDisplayMode,
      async viewerDisplayAvailable() {
        return true;
      },
      async createViewerDisplay() {
        return {
          get displayId() {
            return virtualActive ? '77' : undefined;
          },
          resize: resizeViewer,
          restore: restoreViewer,
          dispose,
        };
      },
      async systemAudioAvailable() {
        return true;
      },
      async startInput() {},
      injectInput: async () => true,
      stopInput() {},
    };

    const service = new RemoteDesktopService({
      adapter,
      getSettings: () => ({
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        revokedControllers: [],
      }),
    });

    try {
      const caps = (await service.handleRequest('viewer', { op: 'capabilities' })) as {
        displayModes?: boolean;
        resolutionRestore?: boolean;
        viewerDisplay?: boolean;
        viewerDisplayRestore?: boolean;
        systemAudio?: boolean;
      };
      expect(caps).toMatchObject({
        displayModes: true,
        resolutionRestore: true,
        viewerDisplay: true,
        viewerDisplayRestore: true,
        systemAudio: true,
      });

      const started = (await service.handleRequest('viewer', {
        op: 'start',
        displayId: '10',
        control: true,
      })) as { lease: string };

      const virtualized = (await service.handleRequest('viewer', {
        op: 'viewerDisplay',
        lease: started.lease,
        width: 1600,
        height: 900,
        control: true,
      })) as { display: RemoteDesktopDisplay };
      expect(virtualized.display).toEqual({
        id: '77',
        name: 'Cindy Remote Desktop',
        width: 1600,
        height: 900,
      });
      expect(resizeViewer).toHaveBeenCalledOnce();

      const publicCapsDuringVirtual = (await service.handleRequest('viewer', {
        op: 'capabilities',
      })) as { displays: RemoteDesktopDisplay[] };
      expect(publicCapsDuringVirtual.displays).toEqual([]);

      await service.handleRequest('viewer', {
        op: 'restoreViewerDisplay',
        lease: started.lease,
        control: true,
      });
      expect(restoreViewer).toHaveBeenCalledOnce();

      await service.handleRequest('viewer', {
        op: 'resolution',
        lease: started.lease,
        modeId: '1',
        temporary: true,
        control: true,
      });
      expect(setDisplayMode).toHaveBeenCalledOnce();

      await service.stopAndRestore();
      expect(restoreDisplayMode).toHaveBeenCalledOnce();
      expect(currentDisplay).toMatchObject({ id: '10', width: 2560, height: 1440 });
    } finally {
      service.dispose();
    }
  });

  it('appends --audio to macOS H.264 capture args only when audio is requested and available', () => {
    expect(
      buildMacOsH264CaptureArgs('12', { fps: 60, quality: 'hd', audio: true }, { systemAudio: true }),
    ).toEqual(['12', '60', '8000000', '3840', '--audio']);
    expect(
      buildMacOsH264CaptureArgs('12', { fps: 60, quality: 'hd', audio: true }, { systemAudio: false }),
    ).toEqual(['12', '60', '8000000', '3840']);
    expect(
      buildMacOsH264CaptureArgs('12', { fps: 60, quality: 'hd', audio: false }, { systemAudio: true }),
    ).toEqual(['12', '60', '8000000', '3840']);
  });
});
