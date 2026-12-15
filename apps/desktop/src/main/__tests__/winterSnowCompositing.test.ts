import { expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  on: vi.fn<(event: string, listener: () => void) => void>(),
  isReady: vi.fn(() => true),
  getGPUFeatureStatus: vi.fn<() => { gpu_compositing?: string }>(),
  getAllWindows: vi.fn(),
  handle: vi.fn<(channel: string, handler: (event: unknown) => boolean) => void>(),
  assertTrusted: vi.fn((event: unknown) => {
    if (event !== 'trusted') throw new Error('Untrusted renderer');
  }),
  isTrusted: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { on: mocks.on, isReady: mocks.isReady, getGPUFeatureStatus: mocks.getGPUFeatureStatus },
  BrowserWindow: { getAllWindows: mocks.getAllWindows },
  ipcMain: { handle: mocks.handle },
}));
vi.mock('../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: mocks.assertTrusted,
  isTrustedAppRendererWindow: mocks.isTrusted,
}));

import { registerWinterSnowCompositingIpc, watchWinterSnowCompositing } from '../winterSnowCompositing.js';

it('only reports confirmed software compositing to trusted app windows', () => {
  const trusted = { webContents: { send: vi.fn() } };
  const untrusted = { webContents: { send: vi.fn() } };
  mocks.isTrusted.mockImplementation((window) => window === trusted);
  mocks.getAllWindows.mockReturnValue([trusted, untrusted]);
  watchWinterSnowCompositing();
  registerWinterSnowCompositingIpc();
  const [event, update] = mocks.on.mock.calls[0]!;
  const [channel, read] = mocks.handle.mock.calls[0]!;
  expect(event).toBe('gpu-info-update');
  expect(channel).toBe('window:get-winter-snow-software-compositing');
  expect(read('trusted')).toBe(false);
  expect(() => read('untrusted')).toThrow('Untrusted renderer');
  expect(mocks.getGPUFeatureStatus).not.toHaveBeenCalled();

  mocks.getGPUFeatureStatus.mockReturnValue({ gpu_compositing: 'disabled_software' });
  update();
  expect(read('trusted')).toBe(true);
  mocks.getGPUFeatureStatus.mockReturnValue({ gpu_compositing: 'unavailable_software' });
  update();
  expect(read('trusted')).toBe(true);
  mocks.getGPUFeatureStatus.mockReturnValue({ gpu_compositing: 'enabled' });
  update();
  expect(read('trusted')).toBe(false);
  mocks.getGPUFeatureStatus.mockReturnValue({});
  update();
  expect(read('trusted')).toBe(false);

  expect(trusted.webContents.send.mock.calls).toEqual([
    ['window:winter-snow-software-compositing-changed', true],
    ['window:winter-snow-software-compositing-changed', false],
  ]);
  expect(untrusted.webContents.send).not.toHaveBeenCalled();
});
