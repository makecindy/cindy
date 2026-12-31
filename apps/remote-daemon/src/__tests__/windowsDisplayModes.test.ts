import { describe, expect, it, vi } from 'vitest';
import type { RemoteDesktopDisplayMode } from '@cindy/device-link';
import { RemoteDesktopService, type PlatformDesktopAdapter } from '../remoteDesktopService.js';

describe('RemoteDesktopService Windows display modes', () => {
  it('advertises displayModes and resolutionRestore, switches temporarily, and restores on stopAndRestore', async () => {
    let currentWidth = 3840;
    let currentHeight = 2160;
    let available = true;
    const setDisplayMode = vi.fn(
      async (
        _displayId: string,
        modeId: string,
        beforeChange: () => void,
        _expected?: { width: number; height: number },
      ) => {
        beforeChange();
        if (modeId === '192001080') {
          currentWidth = 1920;
          currentHeight = 1080;
        }
      },
    );
    const restoreDisplayMode = vi.fn(
      async (
        _displayId: string,
        _modeId: string,
        beforeChange: () => void,
        expected?: { width: number; height: number },
      ) => {
        beforeChange();
        currentWidth = expected?.width ?? 3840;
        currentHeight = expected?.height ?? 2160;
      },
    );
    const adapter: PlatformDesktopAdapter = {
      platform: 'win32',
      async listDisplays() {
        return [{ id: 'win:DISPLAY1', name: 'Display 1 (Primary)', width: currentWidth, height: currentHeight }];
      },
      async canControl() {
        return true;
      },
      async displayModesAvailable() {
        return available;
      },
      async displayModes(): Promise<RemoteDesktopDisplayMode[]> {
        return [
          { id: '192001080', width: 1920, height: 1080, current: currentWidth === 1920 },
          { id: '384002160', width: 3840, height: 2160, current: currentWidth === 3840, native: true },
        ];
      },
      async displayPresent(id) {
        return id === 'win:DISPLAY1';
      },
      setDisplayMode,
      restoreDisplayMode,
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
      };
      expect(caps.displayModes).toBe(true);
      expect(caps.resolutionRestore).toBe(true);

      const started = (await service.handleRequest('viewer', {
        op: 'start',
        displayId: 'win:DISPLAY1',
        control: true,
      })) as { lease: string };

      const modes = await service.handleRequest('viewer', {
        op: 'displayModes',
        lease: started.lease,
      });
      expect(modes).toEqual([
        { id: '192001080', width: 1920, height: 1080, current: false },
        { id: '384002160', width: 3840, height: 2160, current: true, native: true },
      ]);

      const switched = (await service.handleRequest('viewer', {
        op: 'resolution',
        lease: started.lease,
        modeId: '192001080',
        temporary: true,
        control: true,
      })) as { display: { width: number; height: number } };
      expect(switched.display).toMatchObject({ width: 1920, height: 1080 });
      expect(setDisplayMode).toHaveBeenCalledOnce();

      await service.stopAndRestore();
      expect(restoreDisplayMode).toHaveBeenCalledOnce();
      expect(currentWidth).toBe(3840);
      expect(currentHeight).toBe(2160);

      available = false;
      const unavailableCaps = (await service.handleRequest('viewer', { op: 'capabilities' })) as {
        displayModes?: boolean;
        resolutionRestore?: boolean;
      };
      expect(unavailableCaps.displayModes).toBeUndefined();
      expect(unavailableCaps.resolutionRestore).toBe(false);
    } finally {
      service.dispose();
    }
  });
});
