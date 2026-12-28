import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { transferClipboardContent, type DesktopInput } from '@cindy/device-link';
import { ClipboardTransfer } from '../clipboardTransfer';
vi.mock('../linuxClipboardNative', () => ({ supportsLinuxClipboard: () => false }));

const mocks = vi.hoisted(() => ({
  clipboard: {
    availableFormats: vi.fn(),
    readImage: vi.fn(),
    readText: vi.fn(),
    readHTML: vi.fn(),
    readRTF: vi.fn(),
    write: vi.fn(),
    writeText: vi.fn(),
    clear: vi.fn(),
    has: vi.fn(),
    readBuffer: vi.fn(),
  },
  cleared: vi.fn(),
  clearVersion: vi.fn(),
  version: vi.fn(),
  selection: vi.fn(),
  decode: vi.fn(),
}));
vi.mock('electron', () => ({
  clipboard: mocks.clipboard,
  nativeImage: { createFromBuffer: mocks.decode },
}));
vi.mock('../inputHost', () => ({
  readDesktopClipboardVersion: mocks.version,
  readDesktopSelection: mocks.selection,
}));
vi.mock('../fileClipboardCore', async (original) => ({
  ...(await original<typeof import('../fileClipboardCore')>()),
  clipboardIsCleared: mocks.cleared,
  clearClipboardVersion: mocks.clearVersion,
}));
import {
  clearTransientPaste,
  transferDesktopClipboard,
  transferDesktopClipboardContent,
} from '../clipboard';

const png = Buffer.from('iVBORw0KGgo=', 'base64');
const image = { isEmpty: () => false, getSize: () => ({ width: 1, height: 1 }), toPNG: () => png };
const copy = () => transferDesktopClipboardContent('copy', undefined, () => true, vi.fn());
beforeEach(() => {
  vi.resetAllMocks();
  mocks.selection.mockResolvedValue('');
  mocks.version.mockResolvedValue('1');
  mocks.clipboard.availableFormats.mockReturnValue(['image/png']);
  mocks.clipboard.readImage.mockReturnValue(image);
  mocks.clipboard.readText.mockReturnValue('caption');
  mocks.clipboard.readHTML.mockReturnValue('<p>caption</p>');
  mocks.clipboard.readRTF.mockReturnValue('rtf caption');
});
it.each(['CF_HDROP', 'public.file-url', 'text/uri-list', 'FileNameW', 'FileName', 'Shell IDList Array', 'FileDrop'])(
  'copies inline image without %s metadata or paths',
  async (format) => {
    mocks.clipboard.availableFormats.mockReturnValue([format, 'image/png', 'text/plain']);
    mocks.clipboard.readText.mockReturnValue('/private/local-image.png');
    await expect(copy()).resolves.toEqual({ png: png.toString('base64') });
    expect(mocks.clipboard.readImage).toHaveBeenCalledTimes(1);
    expect(mocks.clipboard.readText).not.toHaveBeenCalled();
    expect(mocks.clipboard.readHTML).not.toHaveBeenCalled();
    expect(mocks.clipboard.readRTF).not.toHaveBeenCalled();
  },
);
it('still refuses file-only clipboard content', async () => {
  mocks.clipboard.availableFormats.mockReturnValue(['CF_HDROP', 'text/plain']);
  mocks.clipboard.readImage.mockReturnValue({ isEmpty: () => true });
  await expect(copy()).rejects.toThrow('CLIPBOARD_UNSUPPORTED');
  expect(mocks.clipboard.readText).not.toHaveBeenCalled();
});
it('retains ordinary portable alternatives without file formats', async () => {
  await expect(copy()).resolves.toEqual({
    text: 'caption',
    html: '<p>caption</p>',
    rtf: 'rtf caption',
    png: png.toString('base64'),
  });
});
it('rejects an image if the clipboard changes during capture', async () => {
  mocks.clipboard.availableFormats.mockReturnValue(['CF_HDROP', 'image/png']);
  mocks.version.mockResolvedValueOnce('1').mockResolvedValueOnce('2');
  await expect(copy()).rejects.toThrow('DESKTOP_CLIPBOARD_CHANGED');
});
it('retains pixel bounds on file-backed images', async () => {
  mocks.clipboard.availableFormats.mockReturnValue(['CF_HDROP', 'image/png']);
  mocks.clipboard.readImage.mockReturnValue({
    ...image,
    getSize: () => ({ width: 10000, height: 10000 }),
  });
  await expect(copy()).rejects.toThrow('CLIPBOARD_TOO_LONG');
});

const syncCopy = () =>
  transferDesktopClipboardContent('copy', undefined, () => true, vi.fn(), { sync: true });
it.each([
  [3840, 2160],
  [5120, 2880],
  [6016, 3384],
])('copies and pastes a %s x %s screenshot without resizing', async (width, height) => {
  const bytes = Buffer.alloc(33);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]).copy(bytes);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  const native = { ...image, getSize: () => ({ width, height }), toPNG: () => bytes };
  mocks.clipboard.readImage.mockReturnValue(native);
  mocks.decode.mockReturnValue(native);
  const content = await syncCopy();
  expect(content).toMatchObject({ png: bytes.toString('base64') });
  await expect(
    transferDesktopClipboardContent(
      'paste',
      { png: bytes.toString('base64') },
      () => true,
      vi.fn(),
      { sync: true },
    ),
  ).resolves.toEqual({ version: '1' });
  expect(mocks.clipboard.write).toHaveBeenCalledWith({ image: native });
});
it.each([copy, syncCopy])(
  'rejects oversized native images before encoding in either copy mode',
  async (read) => {
    const encode = vi.fn();
    mocks.clipboard.readImage.mockReturnValue({
      ...image,
      getSize: () => ({ width: 6001, height: 4000 }),
      toPNG: encode,
    });
    await expect(read()).rejects.toThrow('CLIPBOARD_TOO_LONG');
    expect(encode).not.toHaveBeenCalled();
  },
);
it('rejects an oversized encoded buffer before making a Base64 copy', async () => {
  const bytes = Buffer.alloc(16 * 1024 * 1024 + 1);
  const stringify = vi.spyOn(bytes, 'toString');
  mocks.clipboard.readImage.mockReturnValue({ ...image, toPNG: () => bytes });
  await expect(syncCopy()).rejects.toThrow('CLIPBOARD_TOO_LONG');
  expect(stringify).not.toHaveBeenCalled();
});
it('accepts the exact pixel boundary and explicitly encodes at scale one', async () => {
  const encode = vi.fn(() => png);
  const size = vi.fn(() => ({ width: 6000, height: 4000 }));
  mocks.clipboard.readImage.mockReturnValue({
    ...image,
    getSize: size,
    toPNG: encode,
  });
  await syncCopy();
  expect(size).toHaveBeenCalledWith(1);
  expect(encode).toHaveBeenCalledWith({ scaleFactor: 1 });
});
it.each([0, 6001, 0xffffffff])(
  'refuses incoming invalid/oversized dimensions before native decode: %s',
  async (width) => {
    const bytes = Buffer.alloc(33);
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]).copy(bytes);
    bytes.writeUInt32BE(width, 16);
    bytes.writeUInt32BE(4000, 20);
    await expect(
      transferDesktopClipboardContent(
        'paste',
        { png: bytes.toString('base64') },
        () => true,
        vi.fn().mockResolvedValue(true),
      ),
    ).rejects.toThrow('CLIPBOARD_TOO_LONG');
    expect(mocks.decode).not.toHaveBeenCalled();
    expect(mocks.clipboard.write).not.toHaveBeenCalled();
  },
);
it('also bounds image encoding during post-write synchronization verification', async () => {
  const encode = vi.fn();
  mocks.clipboard.readImage.mockReturnValue({
    ...image,
    getSize: () => ({ width: 8000, height: 8000 }),
    toPNG: encode,
  });
  await expect(
    transferDesktopClipboardContent('paste', { text: 'caption' }, () => true, vi.fn(), {
      sync: true,
    }),
  ).rejects.toThrow('CLIPBOARD_TOO_LONG');
  expect(encode).not.toHaveBeenCalled();
});

const platform = process.platform;
const on = (value: NodeJS.Platform) => Object.defineProperty(process, 'platform', { value });

describe('content the source app asked not to record', () => {
  afterEach(() => on(platform));
  const mark = (formats: Record<string, Buffer>) => {
    mocks.clipboard.has.mockImplementation((format: string) => format in formats);
    mocks.clipboard.readBuffer.mockImplementation((format: string) => formats[format]);
  };
  const dword = (value: number) => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(value);
    return bytes;
  };
  const none = Buffer.alloc(0);

  it.each<[NodeJS.Platform, string, Buffer]>([
    ['darwin', 'org.nspasteboard.ConcealedType', none],
    ['darwin', 'org.nspasteboard.TransientType', none],
    ['darwin', 'org.nspasteboard.AutoGeneratedType', none],
    ['darwin', 'com.agilebits.onepassword', none],
    ['win32', 'ExcludeClipboardContentFromMonitorProcessing', none],
    ['win32', 'CanIncludeInClipboardHistory', dword(0)],
    ['win32', 'CanUploadToCloudClipboard', dword(0)],
    ['win32', 'CanUploadToCloudClipboard', none],
  ])('keeps %s content marked %s out of automatic sync only', async (os, format, data) => {
    on(os);
    mark({ [format]: data });
    await expect(syncCopy()).rejects.toThrow('CLIPBOARD_CONCEALED');
    expect(mocks.clipboard.readText).not.toHaveBeenCalled();
    await expect(copy()).resolves.toMatchObject({ text: 'caption' });
    await expect(
      transferDesktopClipboardContent('copy', undefined, () => true, vi.fn(), {
        sync: true,
        concealed: true,
      }),
    ).resolves.toMatchObject({ text: 'caption' });
  });

  it('syncs Windows content whose source app explicitly allows it', async () => {
    on('win32');
    mark({ CanIncludeInClipboardHistory: dword(1), CanUploadToCloudClipboard: dword(1) });
    await expect(syncCopy()).resolves.toMatchObject({ text: 'caption' });
  });

  it('notices a mark added while the content was being read', async () => {
    on('darwin');
    mocks.clipboard.readText.mockImplementation(() => {
      mark({ 'org.nspasteboard.ConcealedType': none });
      return 'password';
    });
    await expect(syncCopy()).rejects.toThrow('CLIPBOARD_CONCEALED');
  });
});

describe('clearing', () => {
  beforeEach(() => on('darwin'));
  afterEach(() => on(platform));
  const clear = (version: string, current = () => true) =>
    transferDesktopClipboardContent('clear', undefined, current, vi.fn(), { sync: true, version });

  it('clears only the exact version it was asked about', async () => {
    mocks.version.mockResolvedValueOnce('7');
    mocks.clearVersion.mockResolvedValueOnce('8');
    await expect(clear('7')).resolves.toEqual({ version: '8' });
    expect(mocks.clearVersion).toHaveBeenCalledExactlyOnceWith('7', expect.any(Function));
    mocks.version.mockResolvedValueOnce('9');
    await expect(clear('8')).rejects.toThrow('DESKTOP_CLIPBOARD_CHANGED');
    expect(mocks.clearVersion).toHaveBeenCalledOnce();
    expect(mocks.clipboard.clear).not.toHaveBeenCalled();
  });

  it('never falls back to an unchecked clear when newer content wins the race', async () => {
    mocks.version.mockResolvedValue('7');
    mocks.clearVersion.mockRejectedValue(new Error('DESKTOP_CLIPBOARD_CHANGED'));
    await expect(clear('7')).rejects.toThrow('DESKTOP_CLIPBOARD_CHANGED');
    expect(mocks.clipboard.clear).not.toHaveBeenCalled();
  });

  it('does nothing after control has ended', async () => {
    let current = true;
    mocks.version.mockImplementation(async () => {
      current = false;
      return '7';
    });
    await expect(clear('7', () => current)).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    expect(mocks.clearVersion).not.toHaveBeenCalled();
  });

  it.each([
    [true, 'CLIPBOARD_EMPTY'],
    [false, 'CLIPBOARD_UNSUPPORTED'],
  ])('reports an empty sync read by whether nothing is really there: %s', async (cleared, code) => {
    mocks.clipboard.availableFormats.mockReturnValue([]);
    mocks.clipboard.readImage.mockReturnValue({ isEmpty: () => true });
    for (const read of [mocks.clipboard.readText, mocks.clipboard.readHTML, mocks.clipboard.readRTF])
      read.mockReturnValue('');
    mocks.cleared.mockResolvedValue(cleared);
    await expect(syncCopy()).rejects.toThrow(code);
    expect(mocks.cleared).toHaveBeenCalledExactlyOnceWith('1');
  });
});

describe('handoff paste', () => {
  let held: string;
  const paste = (transient: boolean) =>
    transferDesktopClipboard('paste', 'secret', () => true, vi.fn().mockResolvedValue(true), { transient });
  beforeEach(() => {
    vi.useFakeTimers();
    held = 'earlier copy';
    mocks.clipboard.writeText.mockImplementation((text: string) => (held = text));
    mocks.clipboard.readText.mockImplementation(() => held);
    mocks.clipboard.clear.mockImplementation(() => (held = ''));
  });
  afterEach(() => vi.useRealTimers());

  it('takes the pasted secret off this computer once the window has read it', async () => {
    await paste(false);
    expect(held).toBe('secret');
    const done = paste(true);
    await vi.advanceTimersByTimeAsync(599);
    expect(held).toBe('secret');
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(held).toBe('');
  });

  it('clears at once when the handoff ends during the wait', async () => {
    const done = paste(true);
    await vi.advanceTimersByTimeAsync(100);
    clearTransientPaste();
    expect(held).toBe('');
    await done;
  });

  it('keeps whatever was copied after the paste', async () => {
    const done = paste(true);
    await vi.advanceTimersByTimeAsync(300);
    held = 'copied later';
    await vi.advanceTimersByTimeAsync(300);
    await done;
    expect(held).toBe('copied later');
  });
});

describe('selection fallback on manual copy', () => {
  it('falls back to reading the computer clipboard when selection reading fails', async () => {
    mocks.selection.mockRejectedValueOnce(new Error('DESKTOP_CLIPBOARD_COPY_FAILED'));
    mocks.clipboard.availableFormats.mockReturnValue(['text/plain']);
    mocks.clipboard.readImage.mockReturnValue({ isEmpty: () => true });
    mocks.clipboard.readText.mockReturnValue('https://agent-net.cindy.com.cn/share');
    mocks.clipboard.readHTML.mockReturnValue('');
    mocks.clipboard.readRTF.mockReturnValue('');
    await expect(copy()).resolves.toEqual({ text: 'https://agent-net.cindy.com.cn/share' });

    mocks.selection.mockRejectedValueOnce(new Error('DESKTOP_CLIPBOARD_COPY_FAILED'));
    await expect(
      transferDesktopClipboard('copy', undefined, () => true, vi.fn()),
    ).resolves.toBe('https://agent-net.cindy.com.cn/share');
  });

  it('refuses manual copy when focus is on a protected password field', async () => {
    mocks.selection.mockRejectedValueOnce(new Error('DESKTOP_CLIPBOARD_PROTECTED'));
    await expect(copy()).rejects.toThrow('DESKTOP_CLIPBOARD_COPY_FAILED');
    expect(mocks.clipboard.readText).not.toHaveBeenCalled();
  });

  it('propagates CLIPBOARD_TOO_LONG for an oversized selection instead of falling back to system clipboard', async () => {
    mocks.selection.mockRejectedValueOnce(new Error('CLIPBOARD_TOO_LONG'));
    await expect(copy()).rejects.toThrow('CLIPBOARD_TOO_LONG');
    expect(mocks.clipboard.readText).not.toHaveBeenCalled();
  });
});

it('releases Ctrl, verifies the transferred text and injects only Command+V on Mac', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const host = new ClipboardTransfer();
  const held = new Set(['ControlLeft']);
  const pasted: string[] = [];
  const text = 'Windows → Mac 测试';
  let board = '';
  mocks.clipboard.write.mockImplementation(value => {
    expect(held.size).toBe(0);
    board = value.text;
  });
  mocks.clipboard.readText.mockImplementation(() => board);
  const input = async (events: DesktopInput[]) => {
    for (const event of events) {
      if (event.kind === 'release') held.clear();
      if (event.kind !== 'key') continue;
      if (event.code === 'KeyV' && event.down) {
        expect([...held]).toEqual(['MetaLeft']);
        expect(mocks.clipboard.readText).toHaveBeenCalled();
        pasted.push(board);
      }
      if (event.down) held.add(event.code);
      else held.delete(event.code);
    }
    return true;
  };
  try {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    await transferClipboardContent('paste', 'lease', async message => {
      if (message.op !== 'clipboardContent') throw new Error('UNEXPECTED_REQUEST');
      return await host.handle(message, () => true, (action, content, current, options) =>
        transferDesktopClipboardContent(action, content, current, input, options)) as never;
    }, () => {}, { read: async () => JSON.stringify({ text }), write: vi.fn() });
    expect(mocks.clipboard.write).toHaveBeenCalledExactlyOnceWith({ text });
    expect(pasted).toEqual([text]);
    expect(held.size).toBe(0);
  } finally {
    Object.defineProperty(process, 'platform', platform);
    host.reset();
  }
});

it('does not inject V if clipboard readback still returns the previous text', async () => {
  const input = vi.fn(async () => true);
  mocks.clipboard.readText.mockReturnValue('previous');
  await expect(transferDesktopClipboardContent('paste', { text: 'new' }, () => true, input))
    .rejects.toThrow('DESKTOP_CLIPBOARD_WRITE_FAILED');
  expect(input).toHaveBeenCalledExactlyOnceWith([{ kind: 'release' }]);
});

describe.each(['text', 'content'])('manual %s paste acknowledgements', (kind) => {
  const paste = (current: () => boolean, input: () => void | Promise<boolean>) =>
    kind === 'text'
      ? transferDesktopClipboard('paste', 'caption', current, input)
      : transferDesktopClipboardContent('paste', { text: 'caption' }, current, input);

  it('does not write or paste after a rejected release', async () => {
    const input = vi.fn(async () => false);
    await expect(paste(() => true, input)).rejects.toThrow('DESKTOP_INPUT_UNAVAILABLE');
    expect(input).toHaveBeenCalledOnce();
    expect(mocks.clipboard.writeText).not.toHaveBeenCalled();
    expect(mocks.clipboard.write).not.toHaveBeenCalled();
  });

  it.each(['release', 'paste'])('does not accept paused input without a %s acknowledgement', async (step) => {
    const input = vi.fn();
    if (step === 'paste') input.mockResolvedValueOnce(true);
    await expect(paste(() => true, input)).rejects.toThrow('DESKTOP_INPUT_UNAVAILABLE');
    expect(input).toHaveBeenCalledTimes(step === 'release' ? 1 : 2);
    const write = kind === 'text' ? mocks.clipboard.writeText : mocks.clipboard.write;
    expect(write).toHaveBeenCalledTimes(step === 'release' ? 0 : 1);
  });

  it('checks the lease after releasing held keys and before writing', async () => {
    let active = true;
    let release!: (ok: boolean) => void;
    const input = vi.fn(() => new Promise<boolean>((resolve) => { release = resolve; }));
    const done = paste(() => active, input);
    active = false;
    release(true);
    await expect(done).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    expect(input).toHaveBeenCalledOnce();
    expect(mocks.clipboard.writeText).not.toHaveBeenCalled();
    expect(mocks.clipboard.write).not.toHaveBeenCalled();
  });

  it.each(['success', 'failure', 'revoked'])('waits for the paste acknowledgement on %s', async (outcome) => {
    let active = true;
    let acknowledge!: (ok: boolean) => void;
    const ack = new Promise<boolean>((resolve) => { acknowledge = resolve; });
    const input = vi.fn(async () => true).mockReturnValueOnce(Promise.resolve(true)).mockReturnValueOnce(ack);
    const done = paste(() => active, input);
    let finished = false;
    void done.then(() => { finished = true; }, () => { finished = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(input).toHaveBeenCalledTimes(2);
    expect(finished).toBe(false);
    active = outcome !== 'revoked';
    acknowledge(outcome !== 'failure');
    if (outcome === 'success') await expect(done).resolves.toBeUndefined();
    else await expect(done).rejects.toThrow(
      active ? 'DESKTOP_INPUT_UNAVAILABLE' : 'DESKTOP_LEASE_EXPIRED',
    );
  });
});

describe('clipboard write verification', () => {
  const rich = { text: 'caption', html: '<p>caption</p>', rtf: '{\\rtf1 caption}' };
  const url = 'https://fixture.invalid/';

  it.each(['html', 'rtf', 'url'])('refuses a sync receipt when %s is lost', async (format) => {
    if (format === 'html') mocks.clipboard.readHTML.mockReturnValue('');
    if (format === 'rtf') mocks.clipboard.readRTF.mockReturnValue('');
    const input = vi.fn();
    await expect(
      transferDesktopClipboardContent('paste', format === 'url' ? { url } : rich, () => true, input, {
        sync: true,
        version: '1',
      }),
    ).rejects.toThrow('DESKTOP_CLIPBOARD_WRITE_FAILED');
    expect(mocks.clipboard.write).toHaveBeenCalledOnce();
    expect(input).not.toHaveBeenCalled();
  });

  it('does not paste a plain text fallback when a requested rich format disappears', async () => {
    mocks.clipboard.readHTML.mockReturnValue('');
    const input = vi.fn().mockResolvedValue(true);
    await expect(
      transferDesktopClipboardContent('paste', rich, () => true, input),
    ).rejects.toThrow('DESKTOP_CLIPBOARD_WRITE_FAILED');
    expect(input).toHaveBeenCalledExactlyOnceWith([{ kind: 'release' }]);
  });

  it('accepts platform-normalized rich data and preserves explicit text over URL', async () => {
    mocks.clipboard.readHTML.mockReturnValue('<html><p>caption</p></html>');
    mocks.clipboard.readRTF.mockReturnValue('{\\rtf1\\ansi caption}');
    const input = vi.fn();
    await expect(
      transferDesktopClipboardContent('paste', { ...rich, url }, () => true, input, { sync: true }),
    ).resolves.toEqual({ version: '1' });
    expect(mocks.clipboard.write).toHaveBeenCalledWith(rich);
    expect(input).not.toHaveBeenCalled();
  });
});
