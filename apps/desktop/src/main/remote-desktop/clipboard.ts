import { clipboard, nativeImage } from 'electron';
import { createHash } from 'node:crypto';
import {
  REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS,
  type DesktopInput,
  type RemoteClipboardContent,
  parseClipboardContent,
  CLIPBOARD_MAX_CHARS,
} from '@cindy/device-link';
import { readDesktopClipboardVersion, readDesktopSelection } from './inputHost';
import {
  clearClipboardVersion,
  clipboardIsCleared,
  hasFileClipboardFormat,
} from './fileClipboardCore';
import { isConcealedClipboard } from './concealedClipboard';
import {
  readLinuxClipboardSnapshot,
  writeLinuxClipboard,
  supportsLinuxClipboard,
  supportsHyprlandClipboard,
  stopLinuxClipboardWriter,
} from './linuxClipboardNative';

import { clearLinuxClipboard } from './linuxClipboard';
import { isX11Clipboard } from './linuxX11Clipboard';
import {
  gnomeClipboardReady,
  readGnomeClipboardTransfers,
  waitGnomeClipboardTransfer,
} from './linuxGnomeClipboard';
import {
  CLIPBOARD_IMAGE_BYTES as IMAGE_BYTES,
  CLIPBOARD_IMAGE_PIXELS as IMAGE_PIXELS,
} from './clipboardLimits';

function checkImageSize(width: number, height: number): void {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width > IMAGE_PIXELS / height
  )
    throw new Error('CLIPBOARD_TOO_LONG');
}

function clipboardPng(image: Electron.NativeImage): Buffer {
  if (image.isEmpty()) return Buffer.alloc(0);
  const size = image.getSize(1);
  checkImageSize(size.width, size.height);
  const png = image.toPNG({ scaleFactor: 1 });
  if (png.length > IMAGE_BYTES) throw new Error('CLIPBOARD_TOO_LONG');
  return png;
}

function incomingPng(encoded: string): Buffer {
  if (encoded.length > Math.ceil(IMAGE_BYTES / 3) * 4) throw new Error('CLIPBOARD_TOO_LONG');
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length > IMAGE_BYTES) throw new Error('CLIPBOARD_TOO_LONG');
  if (
    bytes.length < 33 ||
    !bytes
      .subarray(0, 16)
      .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]))
  )
    throw new Error('CLIPBOARD_UNSUPPORTED');
  checkImageSize(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
  return bytes;
}

async function tryReadDesktopSelection(portable = false): Promise<string> {
  try {
    return await readDesktopSelection(portable);
  } catch (error) {
    if (error instanceof Error && error.message === 'DESKTOP_CLIPBOARD_PROTECTED')
      throw new Error('DESKTOP_CLIPBOARD_COPY_FAILED');
    if (error instanceof Error && error.message === 'CLIPBOARD_TOO_LONG') throw error;
    return '';
  }
}

function checkInputAck(result: boolean | void, check: () => void): void {
  check();
  if (result !== true) throw new Error('DESKTOP_INPUT_UNAVAILABLE');
}

export async function transferDesktopClipboard(
  action: 'copy' | 'paste',
  text: string | undefined,
  isCurrent: () => boolean,
  input: (events: DesktopInput[]) => void | Promise<boolean>,
  { transient = false }: { transient?: boolean } = {},
): Promise<string | void> {
  const check = () => {
    if (!isCurrent()) throw new Error('DESKTOP_LEASE_EXPIRED');
  };
  check();
  const released = input([{ kind: 'release' }]);
  if (action === 'copy') {
    const selected = await tryReadDesktopSelection();
    check();
    if (selected) {
      if (supportsLinuxClipboard()) await writeLinuxClipboard({ text: selected }, isCurrent);
      else clipboard.writeText(selected);
      return selected;
    }
    const before = await readDesktopClipboardVersion();
    check();
    const existing = supportsLinuxClipboard()
      ? (await readLinuxClipboardSnapshot()).content.text
      : clipboard.readText();
    if (!existing || existing.length > REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS)
      throw new Error('DESKTOP_CLIPBOARD_INVALID');
    const after = await readDesktopClipboardVersion();
    check();
    if (before !== after) throw new Error('DESKTOP_CLIPBOARD_CHANGED');
    return existing;
  }
  checkInputAck(await released, check);
  await readDesktopClipboardVersion();
  check();
  if (!text || text.length > REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS)
    throw new Error('DESKTOP_CLIPBOARD_INVALID');
  let ended: Promise<void> | undefined;
  if (transient)
    ended = new Promise((resolve) => {
      endTransientPaste = () => {
        clearPastedText(text);
        resolve();
      };
    });
  try {
    if (supportsLinuxClipboard())
      await writeLinuxClipboard({ text }, isCurrent, { includeSelection: true });
    else clipboard.writeText(text);
    const writtenText = supportsLinuxClipboard()
      ? (await readLinuxClipboardSnapshot()).content.text
      : clipboard.readText();
    check();
    if (writtenText !== text) throw new Error('DESKTOP_CLIPBOARD_WRITE_FAILED');
    await pasteClipboardShortcut(input, check, isCurrent, ended);
    if (ended) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        new Promise((resolve) => (timer = setTimeout(resolve, TRANSIENT_PASTE_SETTLE_MS))),
        ended,
      ]);
      clearTimeout(timer);
    }
  } finally {
    if (transient) {
      endTransientPaste = null;
      clearPastedText(text);
    }
  }
}

const TRANSIENT_PASTE_SETTLE_MS = 600;
let endTransientPaste: (() => void) | null = null;

export function clearTransientPaste(): void {
  endTransientPaste?.();
}

function clearPastedText(text: string): void {
  try {
    if (supportsLinuxClipboard() && !isX11Clipboard()) stopLinuxClipboardWriter();
    else {
      if (clipboard.readText() === text) clipboard.clear();
      if (isX11Clipboard() && clipboard.readText('selection') === text)
        clipboard.clear('selection');
    }
  } catch {
  }
}

export function desktopClipboardEmptyIsCleared(): boolean {
  if (process.platform !== 'linux') return true;
  return supportsHyprlandClipboard() && !isX11Clipboard() && !gnomeClipboardReady();
}

export function desktopClipboardCanClear(): boolean {
  return process.platform !== 'linux' || !isX11Clipboard();
}

async function clearDesktopClipboard(
  version: string | undefined,
  check: () => void,
): Promise<{ version: string }> {
  if (!desktopClipboardCanClear()) throw new Error('CLIPBOARD_UNSUPPORTED');
  const before = await readDesktopClipboardVersion();
  check();
  if (!version || before !== version) throw new Error('DESKTOP_CLIPBOARD_CHANGED');
  const clear = process.platform === 'linux' ? clearLinuxClipboard : clearClipboardVersion;
  return { version: await clear(version, check) };
}

export async function transferDesktopClipboardContent(
  action: 'copy' | 'paste' | 'clear',
  content: RemoteClipboardContent | undefined,
  isCurrent: () => boolean,
  input: (events: DesktopInput[]) => void | Promise<boolean>,
  options?: { sync?: boolean; version?: string; concealed?: boolean },
): Promise<RemoteClipboardContent | { version: string } | void> {
  const check = () => {
    if (!isCurrent()) throw new Error('DESKTOP_LEASE_EXPIRED');
  };
  check();
  if (action === 'clear') return clearDesktopClipboard(options?.version, check);
  if (!options?.sync) {
    const released = input([{ kind: 'release' }]);
    if (action === 'paste') checkInputAck(await released, check);
  }
  if (action === 'copy') {
    const selected = options?.sync ? null : await tryReadDesktopSelection(true);
    check();
    if (selected) return { text: selected };
    const before = await readDesktopClipboardVersion(true);
    check();
    if (options?.version && before !== options.version)
      throw new Error('DESKTOP_CLIPBOARD_CHANGED');
    const linux = supportsLinuxClipboard() ? await readLinuxClipboardSnapshot() : null;
    check();
    const formats = linux?.formats ?? clipboard.availableFormats();
    const assertShareable = () => {
      if (options?.sync && !options.concealed && isConcealedClipboard(formats))
        throw new Error('CLIPBOARD_CONCEALED');
    };
    assertShareable();
    const fileBacked = hasFileClipboardFormat(formats);
    const image = linux ? nativeImage.createEmpty() : clipboard.readImage();
    if (fileBacked && image.isEmpty() && !linux?.content.png)
      throw new Error('CLIPBOARD_UNSUPPORTED');
    const snapshot: RemoteClipboardContent = { ...linux?.content };
    const text = fileBacked ? '' : linux ? linux.content.text : clipboard.readText();
    const html = fileBacked ? '' : linux ? linux.content.html : clipboard.readHTML();
    const rtf = fileBacked ? '' : linux ? linux.content.rtf : clipboard.readRTF();
    if (text) snapshot.text = text;
    if (html) snapshot.html = html;
    if (rtf) snapshot.rtf = rtf;
    if (!image.isEmpty()) {
      snapshot.png = clipboardPng(image).toString('base64');
    }
    const after = await readDesktopClipboardVersion(true);
    check();
    if (before !== after) throw new Error('DESKTOP_CLIPBOARD_CHANGED');
    assertShareable();
    if (!Object.keys(snapshot).length) {
      const empty =
        !formats.length && (!options?.sync || linux !== null || (await clipboardIsCleared(before)));
      check();
      throw new Error(empty ? 'CLIPBOARD_EMPTY' : 'CLIPBOARD_UNSUPPORTED');
    }
    const json = JSON.stringify(snapshot);
    if (json.length > CLIPBOARD_MAX_CHARS) throw new Error('CLIPBOARD_TOO_LONG');
    return parseClipboardContent(json);
  }
  if (!content) throw new Error('CLIPBOARD_EMPTY');
  const pngBytes = content.png ? incomingPng(content.png) : undefined;
  const value = parseClipboardContent(JSON.stringify(content));
  let image: Electron.NativeImage | undefined;
  if (value.png) {
    image = nativeImage.createFromBuffer(pngBytes!);
    if (image.isEmpty()) throw new Error('CLIPBOARD_UNSUPPORTED');
  }
  const version = await readDesktopClipboardVersion();
  check();
  if (options?.version && version !== options.version) throw new Error('DESKTOP_CLIPBOARD_CHANGED');
  if (supportsLinuxClipboard()) {
    if (options?.sync) await writeLinuxClipboard(value, isCurrent);
    else await writeLinuxClipboard(value, isCurrent, { includeSelection: true });
    const actual = (await readLinuxClipboardSnapshot()).content;
    check();
    if (
      (value.text || value.url || undefined) !== actual.text ||
      value.html !== actual.html ||
      value.rtf !== actual.rtf ||
      (isX11Clipboard() && value.png && actual.png
        ? !clipboardPng(nativeImage.createFromBuffer(incomingPng(value.png)))
          .equals(clipboardPng(nativeImage.createFromBuffer(incomingPng(actual.png))))
        : value.png !== actual.png)
    )
      throw new Error('DESKTOP_CLIPBOARD_WRITE_FAILED');
    if (options?.sync) {
      const version = await readDesktopClipboardVersion(true);
      const after = (await readLinuxClipboardSnapshot()).content;
      check();
      if (JSON.stringify(after) !== JSON.stringify(actual))
        throw new Error('DESKTOP_CLIPBOARD_CHANGED');
      return { version };
    }
  } else {
    const text = value.text || value.url;
    clipboard.write({
      ...(text ? { text } : {}),
      ...(value.html ? { html: value.html } : {}),
      ...(value.rtf ? { rtf: value.rtf } : {}),
      ...(image ? { image } : {}),
    });
    if (
      (image && clipboard.readImage().isEmpty()) ||
      (text && clipboard.readText() !== text) ||
      (value.html && !clipboard.readHTML()) ||
      (value.rtf && !clipboard.readRTF())
    )
      throw new Error('DESKTOP_CLIPBOARD_WRITE_FAILED');
    check();
    if (options?.sync) {
      const fingerprint = () =>
        createHash('sha256')
          .update(
            JSON.stringify([
              clipboard.availableFormats(),
              clipboard.readText(),
              clipboard.readHTML(),
              clipboard.readRTF(),
            ]),
          )
          .update(clipboardPng(clipboard.readImage()))
          .digest('hex');
      const written = fingerprint();
      const version = await readDesktopClipboardVersion(true);
      check();
      if (fingerprint() !== written) throw new Error('DESKTOP_CLIPBOARD_CHANGED');
      return { version };
    }
  }
  await pasteClipboardShortcut(input, check, isCurrent);
}

async function pasteClipboardShortcut(
  input: (events: DesktopInput[]) => void | Promise<boolean>,
  check: () => void,
  isCurrent: () => boolean,
  ended?: Promise<void>,
): Promise<void> {
  const send = async (events: DesktopInput[]) => {
    const delivered = input(events);
    checkInputAck(await (ended ? Promise.race([delivered, ended]) : delivered), check);
  };
  if (!gnomeClipboardReady()) {
    await send(clipboardPasteShortcut(false));
    return;
  }
  const baselinePromise = readGnomeClipboardTransfers(isCurrent);
  if (ended) baselinePromise.catch(() => {});
  const baseline = await (ended ? Promise.race([baselinePromise, ended]) : baselinePromise);
  check();
  if (baseline === undefined) throw new Error('DESKTOP_INPUT_UNAVAILABLE');
  for (const [withCtrl, timeoutMs] of [
    [true, 300],
    [false, 1500],
  ] as const) {
    await send(clipboardPasteShortcut(withCtrl));
    const wait = waitGnomeClipboardTransfer(timeoutMs, isCurrent, baseline);
    if (ended) wait.catch(() => {});
    const transferred = await (ended ? Promise.race([wait, ended]) : wait);
    check();
    if (transferred === true) return;
    if (transferred === undefined) throw new Error('DESKTOP_INPUT_UNAVAILABLE');
  }
  throw new Error('DESKTOP_INPUT_UNAVAILABLE');
}

function clipboardPasteShortcut(withCtrl = false): DesktopInput[] {
  const shiftInsert = isX11Clipboard() || gnomeClipboardReady();
  if (shiftInsert && withCtrl) {
    return [
      { kind: 'release' },
      { kind: 'key', code: 'ControlLeft', down: true },
      { kind: 'key', code: 'ShiftLeft', down: true },
      { kind: 'key', code: 'Insert', down: true },
      { kind: 'key', code: 'Insert', down: false },
      { kind: 'key', code: 'ShiftLeft', down: false },
      { kind: 'key', code: 'ControlLeft', down: false },
    ];
  }
  const modifier = shiftInsert
    ? 'ShiftLeft'
    : process.platform === 'darwin'
      ? 'MetaLeft'
      : 'ControlLeft';
  const key = shiftInsert ? 'Insert' : 'KeyV';
  return [
    { kind: 'release' },
    { kind: 'key', code: modifier, down: true },
    { kind: 'key', code: key, down: true },
    { kind: 'key', code: key, down: false },
    { kind: 'key', code: modifier, down: false },
  ];
}
