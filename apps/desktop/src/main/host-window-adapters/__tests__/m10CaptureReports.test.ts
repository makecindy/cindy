import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import { DesktopCaptureWindow } from '../../remote-desktop/captureWindow.js';
import type { CaptureReporter } from '../../device-link/linkTrafficHourStoreCore.js';
import { bindCaptureReports } from '../m10CaptureReports.js';

vi.mock('electron', () => ({ BrowserWindow: class {}, session: {} }));
afterEach(() => vi.unstubAllGlobals());

function hidden(mode: 'direct' | 'files') {
  vi.stubGlobal('DESKTOP_CAPTURE_VITE_DEV_SERVER_URL', undefined);
  const mainFrame = { parent: null, url: 'cindy-desktop-capture://capture/index.html?mode=' + mode };
  const sender = Object.assign(new EventEmitter(), { mainFrame, isDestroyed: () => false });
  const capture = new DesktopCaptureWindow(() => {}, mode);
  Object.assign(capture, { window: { webContents: sender, isDestroyed: () => false, destroy() { sender.emit('destroyed'); } } });
  return { capture, event: { sender, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent };
}

it('authenticates the hidden window, source frame, channel and private retirement callback', async () => {
  const direct = hidden('direct'), files = hidden('files');
  const windows = { direct: direct.capture, files: files.capture };
  const id: CaptureReporter = { owner: 'owner', ownerGeneration: 2, reporter: 'hidden', generation: 1, transport: 'file-peer', stream: 'file1' };
  const send = vi.fn().mockResolvedValue(undefined);
  let port = { identity: id, report: send };
  const ordinary = { ...files.event, sender: direct.event.sender };
  expect(() => bindCaptureReports(ordinary, windows, () => port)).toThrow();
  expect(() => bindCaptureReports(direct.event, windows, () => port)).toThrow();
  const source = bindCaptureReports(files.event, windows, () => port);
  await expect(source.sample(direct.event, 'file-peer', 5, 3)).rejects.toThrow();
  await expect(source.sample(files.event, 'direct-link', 5, 3)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(0);
  await source.sample(files.event, 'file-peer', 5, 3);
  const rebound = bindCaptureReports(files.event, windows, () => port);
  await rebound.sample(files.event, 'file-peer', 5, 3);
  let final!: ReturnType<typeof source.takeFinal>;
  files.capture.dispose(contents => { final = source.takeFinal(contents); });
  await final(7, 4);
  await final(7, 4);
  expect(send.mock.calls.map(([f]) => [f.sent, f.received])).toEqual([[5, 3], [7, 4]]);
  port = { identity: { ...id, stream: 'file2' }, report: send };
  await expect(final(12, 8)).rejects.toThrow('changed');
  expect(send).toHaveBeenCalledTimes(2);
});

it('retries the original hour after a lost reply before sending the succeeding hour', async () => {
  const direct = hidden('direct'), files = hidden('files');
  const id: CaptureReporter = { owner: 'A', ownerGeneration: 1, reporter: 'r', generation: 1, transport: 'agent-net-rtc', stream: 's' };
  const send = vi.fn().mockRejectedValueOnce(new Error('disconnected')).mockResolvedValue(undefined);
  const port = { identity: id, report: send };
  let time = 3_599_999;
  const source = bindCaptureReports(direct.event, { direct: direct.capture, files: files.capture }, () => port, () => time);
  await expect(source.sample(direct.event, id.transport, 10, 3)).rejects.toThrow('disconnected');
  time++;
  await source.sample(direct.event, id.transport, 15, 4);
  expect(send.mock.calls[0][0]).toEqual(send.mock.calls[1][0]);
  expect(send.mock.calls[2][0]).toMatchObject({ sequence: 2, sent: 5, received: 1, time });
});

it('drains cross-hour backlog before marking the last frame final, and sends an empty final when clean', async () => {
  const direct = hidden('direct'), files = hidden('files');
  const id: CaptureReporter = { owner: 'A', ownerGeneration: 1, reporter: 'r', generation: 1, transport: 'direct-link', stream: 's1' };
  const send = vi.fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error('held'))
    .mockResolvedValueOnce(undefined);
  const port = { identity: id, report: send };
  let time = 3_599_999;
  const source = bindCaptureReports(direct.event, { direct: direct.capture, files: files.capture }, () => port, () => time);
  await expect(source.sample(direct.event, id.transport, 10, 3)).rejects.toThrow('offline');
  time++;
  let finish!: ReturnType<typeof source.takeFinal>;
  direct.capture.dispose(contents => { finish = source.takeFinal(contents); });
  await expect(finish(15, 4)).rejects.toThrow('held');
  await finish(15, 4);
  await finish(15, 4);
  expect(send.mock.calls.map(([f]) => f)).toEqual([
    expect.objectContaining({ sequence: 1, sent: 10, received: 3 }),
    expect.objectContaining({ sequence: 1, sent: 10, received: 3 }),
    expect.objectContaining({ sequence: 2, sent: 5, received: 1, final: true }),
    expect.objectContaining({ sequence: 2, sent: 5, received: 1, final: true }),
  ]);
  expect(send.mock.calls[1][0]).not.toHaveProperty('final');

  const direct2 = hidden('direct');
  const id2: CaptureReporter = { ...id, generation: 2, stream: 's2' };
  const send2 = vi.fn().mockResolvedValue(undefined);
  const port2 = { identity: id2, report: send2 };
  const source2 = bindCaptureReports(direct2.event, { direct: direct2.capture, files: files.capture }, () => port2, () => time);
  await source2.sample(direct2.event, id2.transport, 20, 10);
  let finishEmpty!: ReturnType<typeof source2.takeFinal>;
  direct2.capture.dispose(contents => { finishEmpty = source2.takeFinal(contents); });
  await finishEmpty(20, 10);
  expect(send2.mock.calls[1][0]).toEqual({ source: send2.mock.calls[0][0].source, final: true });
});
