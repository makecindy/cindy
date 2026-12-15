import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';

import {
  isRestorableWaylandClipboardFormats,
  WaylandVoiceClipboard,
} from '../waylandClipboard.js';

function createFakeWriter() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const endSpy = vi.spyOn(stdin, 'end');
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr,
    exitCode: null as number | null,
    kill: vi.fn(() => {
      child.exitCode = 0;
      child.emit('exit', 0, null);
    }),
  });
  return {
    child: child as unknown as ChildProcessWithoutNullStreams,
    raw: child,
    endSpy,
  };
}

describe('WaylandVoiceClipboard', () => {
  it('never trusts Electron in-process clipboard readback when system clipboard still holds old content', async () => {
    let electronInProcess = 'OLD-CLIP';
    const systemClipboard = 'OLD-CLIP';
    const clipboard = new WaylandVoiceClipboard({
      hasWlPaste: () => true,
      hasWlCopy: () => false,
      resolveBinary: async () => {
        throw new Error('DESKTOP_CLIPBOARD_UNAVAILABLE');
      },
      spawnWriter: vi.fn(),
      readSnapshot: async () => ({
        formats: ['text/plain;charset=utf-8'],
        content: { text: systemClipboard },
      }),
      readTypes: async () => ['text/plain;charset=utf-8'],
      readMimeBuffer: async () => Buffer.from(systemClipboard, 'utf8'),
      electronWriteText: (value) => {
        electronInProcess = value;
      },
      sleep: async () => {},
    });

    const result = await clipboard.writeAndVerifyText('recognized voice text');
    expect(electronInProcess).toBe('recognized voice text');
    expect(result).toEqual({
      ok: false,
      verified: false,
      reason: 'system_readback_mismatch',
      dataControlFailureReason: 'data_control_binary_unavailable',
    });
  });

  it('preserves specific data-control failure reasons across protocol unavailable, build failed, and timeout', async () => {
    const protocolError = Object.assign(new Error('DESKTOP_CLIPBOARD_WRITE_FAILED'), {
      reason: 'protocol_unavailable',
    });
    const buildError = Object.assign(new Error('DESKTOP_CLIPBOARD_UNAVAILABLE'), {
      reason: 'build_failed',
    });
    const timeoutError = Object.assign(new Error('DESKTOP_CLIPBOARD_WRITE_FAILED'), {
      reason: 'timeout',
    });

    const gnomeClipboard = new WaylandVoiceClipboard({
      hasWlPaste: () => true,
      hasWlCopy: () => false,
      resolveBinary: async () => '/opt/cindy-linux-desktop-clipboard',
      spawnWriter: async () => {
        throw protocolError;
      },
      readSnapshot: vi.fn(),
      readTypes: async () => ['text/plain;charset=utf-8'],
      readMimeBuffer: async () => Buffer.from('hello gnome', 'utf8'),
      electronWriteText: vi.fn(),
    });
    expect(await gnomeClipboard.writeAndVerifyText('hello gnome')).toEqual({
      ok: true,
      verified: true,
      backend: 'electron',
      dataControlFailureReason: 'data_control_protocol_unavailable',
    });

    const buildFailedClipboard = new WaylandVoiceClipboard({
      hasWlPaste: () => true,
      resolveBinary: async () => {
        throw buildError;
      },
      spawnWriter: vi.fn(),
      readSnapshot: vi.fn(),
      readTypes: async () => ['text/plain;charset=utf-8'],
      readMimeBuffer: async () => Buffer.from('hello', 'utf8'),
      electronWriteText: vi.fn(),
    });
    expect(
      await buildFailedClipboard.writeAndVerifyText('hello', { allowElectronFallback: false }),
    ).toEqual({
      ok: false,
      verified: false,
      reason: 'data_control_build_failed',
    });

    const timeoutClipboard = new WaylandVoiceClipboard({
      hasWlPaste: () => true,
      resolveBinary: async () => '/opt/cindy-linux-desktop-clipboard',
      spawnWriter: async () => {
        throw timeoutError;
      },
      readSnapshot: vi.fn(),
      readTypes: async () => ['text/plain;charset=utf-8'],
      readMimeBuffer: async () => Buffer.from('hello', 'utf8'),
      electronWriteText: vi.fn(),
    });
    expect(
      await timeoutClipboard.writeAndVerifyText('hello', { allowElectronFallback: false }),
    ).toEqual({
      ok: false,
      verified: false,
      reason: 'data_control_timeout',
    });
  });

  it('retries bounded Electron fallback readback when initial GNOME system readback lags, and still fails when all retries mismatch', async () => {
    const protocolError = Object.assign(new Error('DESKTOP_CLIPBOARD_WRITE_FAILED'), {
      reason: 'protocol_unavailable',
    });
    const sleeps: number[] = [];
    const electronWrites = vi.fn();
    let readCount = 0;
    const delayedClipboard = new WaylandVoiceClipboard({
      hasWlPaste: () => true,
      hasWlCopy: () => false,
      resolveBinary: async () => '/opt/cindy-linux-desktop-clipboard',
      spawnWriter: async () => {
        throw protocolError;
      },
      readSnapshot: vi.fn(),
      readTypes: async () => ['text/plain;charset=utf-8'],
      readMimeBuffer: async () => {
        readCount += 1;
        return Buffer.from(readCount < 3 ? 'OLD-CLIP' : 'hello gnome', 'utf8');
      },
      electronWriteText: electronWrites,
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
    });

    const recovered = await delayedClipboard.writeAndVerifyText('hello gnome');
    expect(recovered).toEqual({
      ok: true,
      verified: true,
      backend: 'electron',
      dataControlFailureReason: 'data_control_protocol_unavailable',
    });
    expect(readCount).toBe(3);
    expect(electronWrites).toHaveBeenCalledTimes(3);
    expect(sleeps).toHaveLength(2);
    expect(sleeps.every((ms) => ms >= 50 && ms <= 100)).toBe(true);

    const persistentSleeps: number[] = [];
    const persistentWrites = vi.fn();
    let persistentReads = 0;
    const staleClipboard = new WaylandVoiceClipboard({
      hasWlPaste: () => true,
      hasWlCopy: () => false,
      resolveBinary: async () => '/opt/cindy-linux-desktop-clipboard',
      spawnWriter: async () => {
        throw protocolError;
      },
      readSnapshot: vi.fn(),
      readTypes: async () => ['text/plain;charset=utf-8'],
      readMimeBuffer: async () => {
        persistentReads += 1;
        return Buffer.from('OLD-CLIP', 'utf8');
      },
      electronWriteText: persistentWrites,
      sleep: async (ms: number) => {
        persistentSleeps.push(ms);
      },
    });

    const failed = await staleClipboard.writeAndVerifyText('hello gnome');
    expect(failed).toEqual({
      ok: false,
      verified: false,
      reason: 'system_readback_mismatch',
      dataControlFailureReason: 'data_control_protocol_unavailable',
    });
    expect(persistentReads).toBe(4);
    expect(persistentWrites).toHaveBeenCalledTimes(4);
    expect(persistentSleeps).toHaveLength(3);
  });

  it('uses wl-copy before Electron on GNOME cold-start when data-control is unavailable, verifies via wl-paste, and falls back cleanly on failure or mismatch', async () => {
    const protocolError = Object.assign(new Error('DESKTOP_CLIPBOARD_WRITE_FAILED'), {
      reason: 'protocol_unavailable',
    });
    let systemClipboard = 'OLD-CLIP';
    const writeWlCopy = vi.fn(async (text: string) => {
      systemClipboard = text;
    });
    const electronWriteText = vi.fn();
    const gnomeClipboard = new WaylandVoiceClipboard({
      hasWlPaste: () => true,
      hasWlCopy: () => true,
      writeWlCopy,
      resolveBinary: async () => '/opt/cindy-linux-desktop-clipboard',
      spawnWriter: async () => {
        throw protocolError;
      },
      readSnapshot: vi.fn(),
      readTypes: async () => ['text/plain;charset=utf-8'],
      readMimeBuffer: async () => Buffer.from(systemClipboard, 'utf8'),
      electronWriteText,
      sleep: async () => {},
    });

    const coldStart = await gnomeClipboard.writeAndVerifyText('模拟识别第1条');
    expect(coldStart).toEqual({
      ok: true,
      verified: true,
      backend: 'wl-copy',
      dataControlFailureReason: 'data_control_protocol_unavailable',
    });
    expect(writeWlCopy).toHaveBeenCalledWith('模拟识别第1条');
    expect(electronWriteText).not.toHaveBeenCalled();

    writeWlCopy.mockClear();
    const managedResult = await gnomeClipboard.writeAndVerifyText('hyprland-only', {
      allowElectronFallback: false,
    });
    expect(managedResult).toEqual({
      ok: false,
      verified: false,
      reason: 'data_control_protocol_unavailable',
    });
    expect(writeWlCopy).not.toHaveBeenCalled();

    let fallbackSystem = 'STALE-CLIP';
    const failingWlCopy = vi.fn(async () => {});
    const fallbackElectron = vi.fn((text: string) => {
      fallbackSystem = text;
    });
    const mismatchThenElectron = new WaylandVoiceClipboard({
      hasWlPaste: () => true,
      hasWlCopy: () => true,
      writeWlCopy: failingWlCopy,
      resolveBinary: async () => '/opt/cindy-linux-desktop-clipboard',
      spawnWriter: async () => {
        throw protocolError;
      },
      readSnapshot: vi.fn(),
      readTypes: async () => ['text/plain;charset=utf-8'],
      readMimeBuffer: async () => Buffer.from(fallbackSystem, 'utf8'),
      electronWriteText: fallbackElectron,
      sleep: async () => {},
    });
    expect(await mismatchThenElectron.writeAndVerifyText('fallback text')).toEqual({
      ok: true,
      verified: true,
      backend: 'electron',
      dataControlFailureReason: 'data_control_protocol_unavailable',
    });
    expect(failingWlCopy).toHaveBeenCalledOnce();
    expect(fallbackElectron).toHaveBeenCalledOnce();

    const noVerifierClipboard = new WaylandVoiceClipboard({
      hasWlPaste: () => false,
      hasWlCopy: () => true,
      writeWlCopy: vi.fn(async () => {}),
      resolveBinary: async () => '/opt/cindy-linux-desktop-clipboard',
      spawnWriter: async () => {
        throw protocolError;
      },
      readSnapshot: vi.fn(),
      readTypes: vi.fn(),
      readMimeBuffer: vi.fn(),
      electronWriteText: vi.fn(),
      sleep: async () => {},
    });
    expect(await noVerifierClipboard.writeAndVerifyText('unverified')).toEqual({
      ok: true,
      verified: false,
      backend: 'wl-copy',
      reason: 'no_system_verifier',
      dataControlFailureReason: 'data_control_protocol_unavailable',
    });
  });

  it('writes via zwlr_data_control, verifies via system wl-paste, replaces previous writer, and stops cleanly', async () => {
    const firstWriter = createFakeWriter();
    const secondWriter = createFakeWriter();
    let systemText = 'OLD-CLIP';
    const spawnWriter = vi
      .fn()
      .mockImplementationOnce(async (_exe: string, content: { text?: string }) => {
        systemText = content.text ?? '';
        return firstWriter.child;
      })
      .mockImplementationOnce(async (_exe: string, content: { text?: string }) => {
        systemText = content.text ?? '';
        return secondWriter.child;
      });
    const electronWriteText = vi.fn();
    const clipboard = new WaylandVoiceClipboard({
      hasWlPaste: () => true,
      resolveBinary: async () => '/usr/lib/cindy/resources/tools/remote-desktop/cindy-linux-desktop-clipboard',
      spawnWriter,
      readSnapshot: async () => ({
        formats: ['text/plain;charset=utf-8'],
        content: { text: systemText },
      }),
      readTypes: async () => ['text/plain;charset=utf-8'],
      readMimeBuffer: async () => Buffer.from(systemText, 'utf8'),
      electronWriteText,
    });

    const res1 = await clipboard.writeAndVerifyText('first dictation');
    expect(res1).toEqual({ ok: true, verified: true, backend: 'data-control' });
    expect(electronWriteText).not.toHaveBeenCalled();

    const res2 = await clipboard.writeAndVerifyText('second dictation');
    expect(res2).toEqual({ ok: true, verified: true, backend: 'data-control' });
    expect(firstWriter.endSpy).toHaveBeenCalled();

    clipboard.stopWriter();
    expect(secondWriter.endSpy).toHaveBeenCalled();
  });

  it('stops the newly spawned data-control writer when system readback does not match', async () => {
    const writer = createFakeWriter();
    const clipboard = new WaylandVoiceClipboard({
      hasWlPaste: () => true,
      resolveBinary: async () => '/opt/cindy-linux-desktop-clipboard',
      spawnWriter: async () => writer.child,
      readSnapshot: async () => ({
        formats: ['text/plain;charset=utf-8'],
        content: { text: 'OLD-CLIP' },
      }),
      readTypes: async () => ['text/plain;charset=utf-8'],
      readMimeBuffer: async () => Buffer.from('OLD-CLIP', 'utf8'),
      electronWriteText: vi.fn(),
    });

    const result = await clipboard.writeAndVerifyText('dictated');
    expect(result).toEqual({
      ok: false,
      verified: false,
      reason: 'system_readback_mismatch',
    });
    expect(writer.endSpy).toHaveBeenCalled();
  });

  it('falls back to Electron write without claiming verification when data-control and wl-paste are unavailable (GNOME)', async () => {
    const electronWriteText = vi.fn();
    const clipboard = new WaylandVoiceClipboard({
      hasWlPaste: () => false,
      hasWlCopy: () => false,
      resolveBinary: async () => {
        throw new Error('DESKTOP_CLIPBOARD_UNAVAILABLE');
      },
      spawnWriter: vi.fn(),
      readSnapshot: vi.fn(),
      readTypes: vi.fn(),
      readMimeBuffer: vi.fn(),
      electronWriteText,
    });

    const result = await clipboard.writeAndVerifyText('hello gnome');
    expect(electronWriteText).toHaveBeenCalledWith('hello gnome');
    expect(result).toEqual({
      ok: true,
      verified: false,
      backend: 'electron',
      reason: 'no_system_verifier',
      dataControlFailureReason: 'data_control_binary_unavailable',
    });
  });

  it('captures and restores portable snapshots via system clipboard, skips unsupported formats, and skips restore if user copied new content', async () => {
    expect(isRestorableWaylandClipboardFormats(['text/plain;charset=utf-8', 'text/plain', 'UTF8_STRING'])).toBe(true);
    expect(isRestorableWaylandClipboardFormats(['text/html', 'text/plain;charset=utf-8'])).toBe(true);
    expect(isRestorableWaylandClipboardFormats(['text/uri-list', 'text/plain'])).toBe(false);
    expect(isRestorableWaylandClipboardFormats(['application/x-kde-cutselection', 'text/plain'])).toBe(false);

    let systemFormats = ['text/plain;charset=utf-8', 'UTF8_STRING'];
    let systemText = 'OLD-CLIP';
    const spawned: Array<{ text?: string }> = [];
    const writers: ReturnType<typeof createFakeWriter>[] = [];
    const clipboard = new WaylandVoiceClipboard({
      hasWlPaste: () => true,
      resolveBinary: async () => '/opt/cindy-linux-desktop-clipboard',
      spawnWriter: async (_exe, content) => {
        const w = createFakeWriter();
        writers.push(w);
        spawned.push(content);
        if (content.text !== undefined) {
          systemText = content.text;
          systemFormats = ['text/plain;charset=utf-8'];
        }
        return w.child;
      },
      readSnapshot: async () => ({
        formats: systemFormats,
        content: systemText ? { text: systemText } : {},
      }),
      readTypes: async () => systemFormats,
      readMimeBuffer: async () => Buffer.from(systemText, 'utf8'),
      electronWriteText: vi.fn(),
    });

    const snap = await clipboard.captureSystemSnapshot();
    expect(snap).toEqual({ kind: 'native', content: { text: 'OLD-CLIP' } });

    await expect(clipboard.writeAndVerifyText('dictated')).resolves.toEqual({
      ok: true,
      verified: true,
      backend: 'data-control',
    });

    systemText = 'USER-COPIED-NEWER';
    await expect(clipboard.restoreSystemSnapshot(snap, 'dictated')).resolves.toBe('skipped-changed');
    expect(systemText).toBe('USER-COPIED-NEWER');

    systemText = 'dictated';
    await expect(clipboard.restoreSystemSnapshot(snap, 'dictated')).resolves.toBe('restored');
    expect(systemText).toBe('OLD-CLIP');
    expect(spawned.at(-1)).toEqual({ text: 'OLD-CLIP' });
    expect(writers[0]!.endSpy).toHaveBeenCalled();

    systemFormats = ['text/uri-list', 'text/plain'];
    const unsupportedSnap = await clipboard.captureSystemSnapshot();
    expect(unsupportedSnap.kind).toBe('unsupported');
    await expect(clipboard.restoreSystemSnapshot(unsupportedSnap, 'dictated')).resolves.toBe('skipped-unsupported');

    systemFormats = [];
    systemText = '';
    const emptySnap = await clipboard.captureSystemSnapshot();
    expect(emptySnap).toEqual({ kind: 'empty' });
    await clipboard.writeAndVerifyText('temp');
    await expect(clipboard.restoreSystemSnapshot(emptySnap, 'temp')).resolves.toBe('restored');
    expect(writers.at(-1)!.endSpy).toHaveBeenCalled();
  });
});
