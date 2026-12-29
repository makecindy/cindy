import { describe, expect, it, vi } from 'vitest';
import { extractIpcError } from '../../../shared/ipcError';

import {
  IM_COLD_SETTING_READS,
  IM_COLD_SETTING_WRITES,
  IM_SETTING_MIGRATING,
  registerImColdSettingsPause,
} from '../coldImSettingsPause';

function ipcHarness() {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  for (const channel of [...IM_COLD_SETTING_READS, ...IM_COLD_SETTING_WRITES]) handlers.set(channel, () => 'local');
  return {
    handlers,
    ipcMain: {
      removeHandler: vi.fn<(channel: string) => void>(channel => { handlers.delete(channel); }),
      handle: vi.fn<Parameters<typeof registerImColdSettingsPause>[0]['ipcMain']['handle']>((channel, listener) => {
        if (handlers.has(channel)) throw new Error(`second handler for ${channel}`);
        handlers.set(channel, (...args: unknown[]) => listener({} as never, ...args));
      }),
    },
  };
}

describe('advanced IM settings pause', () => {
  it('changes nothing while it is off', () => {
    const h = ipcHarness();
    expect(registerImColdSettingsPause({ ipcMain: h.ipcMain, enabled: false })).toEqual([]);
    expect(h.ipcMain.removeHandler).not.toHaveBeenCalled();
    for (const handler of h.handlers.values()) expect(handler()).toBe('local');
  });

  it('pauses every advanced IM write with a migrating reason and keeps the reads local', () => {
    const h = ipcHarness();
    expect(registerImColdSettingsPause({ ipcMain: h.ipcMain, enabled: true })).toEqual([...IM_COLD_SETTING_WRITES]);
    for (const channel of IM_COLD_SETTING_WRITES) {
      const invoke = vi.fn(h.handlers.get(channel)!);
      expect(invoke).toThrow(expect.objectContaining({ code: 'PRECONDITION_FAILED', reason: IM_SETTING_MIGRATING }));
      const transported = new Error('Error invoking remote method: Error: ' + invoke.mock.results[0].value.message);
      expect(extractIpcError(transported)).toEqual({
        code: 'PRECONDITION_FAILED', message: expect.stringMatching(new RegExp('^' + IM_SETTING_MIGRATING + ':')),
      });
    }
    for (const channel of IM_COLD_SETTING_READS) expect(h.handlers.get(channel)!()).toBe('local');
  });
});
