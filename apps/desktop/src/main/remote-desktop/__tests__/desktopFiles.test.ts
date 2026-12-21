import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  DESKTOP_FILE_CHUNK, DESKTOP_FILE_LIMIT, DESKTOP_FILE_STREAM_CHUNK, DESKTOP_FILE_WINDOW, parseRemoteDesktopRequest, type DesktopFileAction, type DesktopInput,
} from '@cindy/device-link';
import { DesktopFileSink, DesktopFileSource } from '../desktopFilesCore';
import { RemoteViewerConnection } from '../../remote-desktop-viewer/connection';
import { dropCoordinates } from '../desktopDropTargetCore';
import { DesktopFileReceiver } from '../desktopFileWindowCore';
import { DesktopFileHost, FILE_RESUME_MS, transferViewerFiles, type DesktopFileCheckpoint } from '../desktopFilesTransportCore';
import { desktopFileClipboard, type FileClipboardPort } from '../fileClipboardCore';
import type { ExplorerFiles } from '../windowsExplorerFiles';

vi.mock('../fileClipboardCore', async importOriginal => ({
  ...await importOriginal<typeof import('../fileClipboardCore')>(),
  fileClipboardSupported: true,
}));

let root: string;
let folder: string;
const content = Buffer.alloc(DESKTOP_FILE_CHUNK * 2 + 3, 0xe3);
const clean = new Set<string>();
const check = () => {};

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'cindy-files-test-'));
  clean.add(root);
  folder = path.join(root, '资料');
  await mkdir(path.join(folder, 'empty'), { recursive: true });
  await writeFile(path.join(folder, 'zero'), '');
  await writeFile(path.join(folder, 'bytes'), content);
  await writeFile(path.join(root, 'two.txt'), 'second');
});

afterEach(async () => {
  for (const dir of clean) await rm(dir, { recursive: true, force: true });
  clean.clear();
});

function fixture(direct: () => boolean = () => false, explorer?: ExplorerFiles) {
  let current = true;
  const paths = [folder, path.join(root, 'two.txt')];
  const inputs: DesktopInput[] = [];
  const makeBoard = () => {
    const state = { version: '1', paths: [] as string[] };
    const board: FileClipboardPort = async (args, verify) => {
      verify();
      if (args.paths) {
        clean.add(path.dirname(args.paths[0]));
        if (args.version && args.version !== state.version) throw new Error('changed');
        state.paths = args.paths;
        state.version = '3';
      }
      return { version: state.version, paths: args.read ? state.paths : [] };
    };
    return { state, board };
  };
  const remote = makeBoard();
  const local = makeBoard();
  const drop = vi.fn(async (_display: string, _point: { x: number; y: number }) => root);
  const host = new DesktopFileHost(remote.board, drop, explorer);
  const input = async (events: DesktopInput[]) => {
    inputs.push(...events);
    if (events.some(e => e.kind === 'key' && e.down && e.code === 'KeyC')) {
      remote.state.version = '2';
      remote.state.paths = paths;
    }
    return true;
  };
  let lease = 'lease';
  let peer = 'peer';
  const request = async (message: DesktopFileAction) => {
    const parsed = parseRemoteDesktopRequest({ op: 'desktopFiles', lease, ...message });
    if (parsed.op !== 'desktopFiles') throw new Error('invalid');
    return host.handle(parsed, () => current, input, peer, '', direct);
  };
  const progress = vi.fn();
  return {
    options: { check, request, board: local.board, progress, downloads: () => root },
    local: local.state, remote: remote.state, inputs, host, paths, drop,
    reconnect(name = 'peer') { host.disconnect(); peer = name; lease += '-new'; },
    revoke() { current = false; host.reset(); },
  };
}

async function verifyFiles(paths: string[]) {
  expect(paths.map(p => path.basename(p))).toEqual(['资料', 'two.txt']);
  expect(await readFile(path.join(paths[0], 'bytes'))).toEqual(content);
  expect(await readFile(path.join(paths[0], 'zero'), 'utf8')).toBe('');
  expect(await readdir(path.join(paths[0], 'empty'))).toEqual([]);
  expect(await readFile(paths[1], 'utf8')).toBe('second');
}

it('pastes real file lists, empty folders and multiple chunks only after the receiver commits', async () => {
  const { options, local, remote, inputs, paths } = fixture();
  expect(await transferViewerFiles('paste', options)).toBe(false);
  expect(inputs).toEqual([]);
  local.paths = paths;
  options.progress.mockImplementation(() => expect(remote.paths).toEqual([]));
  expect(await transferViewerFiles('paste', options)).toBe(true);
  expect(options.progress).toHaveBeenLastCalledWith(1);
  expect(remote.paths).not.toEqual(local.paths);
  await verifyFiles(remote.paths);
  expect(inputs.filter(e => e.kind === 'key' && e.code === 'KeyV' && e.down)).toHaveLength(1);
});

it('pins the native drop folder once without clicking or replacing the clipboard or existing names', async () => {
  const { options, remote, inputs, paths, drop } = fixture();
  const point = { x: 0.2, y: 0.8 };
  options.progress.mockImplementation(() => expect(drop).toHaveBeenCalledExactlyOnceWith('', point));
  expect(await transferViewerFiles({ paths, point }, options)).toBe(true);
  expect(remote.paths).toEqual([]);
  expect(inputs).toEqual([]);
  expect(await readFile(path.join(root, '资料 (2)', 'bytes'))).toEqual(content);
  expect(await readFile(path.join(root, 'two (2).txt'), 'utf8')).toBe('second');
  expect(await readFile(path.join(root, 'two.txt'), 'utf8')).toBe('second');
});

it('makes room for a growing copy number without replacing any earlier drop', async () => {
  const { options } = fixture();
  const stem = 'r'.repeat(251);
  const file = path.join(folder, stem + '.dat');
  const original = path.join(root, stem + '.dat');
  await writeFile(file, 'incoming');
  await writeFile(original, 'original');
  const taken = Array.from({ length: 8 }, (_, i) => path.join(root, stem.slice(0, 247) + ' (' + (i + 2) + ').dat'));
  for (const name of taken) await writeFile(name, 'earlier');
  expect(await transferViewerFiles({ paths: [file], point }, options)).toBe(true);
  expect(await readFile(path.join(root, stem.slice(0, 246) + ' (10).dat'), 'utf8')).toBe('incoming');
  for (const name of taken) expect(await readFile(name, 'utf8')).toBe('earlier');
  expect(await readFile(original, 'utf8')).toBe('original');
  expect(await readFile(file, 'utf8')).toBe('incoming');
});

it('keeps whole characters and the extension when only part of a character fits', async () => {
  const { options } = fixture();
  const prefix = 's'.repeat(246);
  const name = prefix + '🧭.log';
  const file = path.join(folder, name);
  await writeFile(file, 'entry');
  expect(await transferViewerFiles({ paths: [file], point }, options)).toBe(true);
  expect(await readFile(path.join(root, name), 'utf8')).toBe('entry');
  await writeFile(file, 'second entry');
  expect(await transferViewerFiles({ paths: [file], point }, options)).toBe(true);
  expect(await readFile(path.join(root, prefix + ' (2).log'), 'utf8')).toBe('second entry');
  expect(await readFile(path.join(root, name), 'utf8')).toBe('entry');
});

it('keeps the number visible when the extension alone would consume the entire name', async () => {
  const { options } = fixture();
  const name = 'z.' + 'v'.repeat(253);
  const file = path.join(folder, name);
  await writeFile(file, 'new');
  await writeFile(path.join(root, name), 'original');
  expect(await transferViewerFiles({ paths: [file], point }, options)).toBe(true);
  expect(await readFile(path.join(root, name.slice(0, 251) + ' (2)'), 'utf8')).toBe('new');
  expect(await readFile(path.join(root, name), 'utf8')).toBe('original');
});

it('publishes children inside the shortened duplicate directory even when its name contains a dot', async () => {
  const { options } = fixture();
  const name = 'd'.repeat(248) + '.cache';
  const dir = path.join(folder, name);
  await mkdir(dir);
  await writeFile(path.join(dir, 'child'), 'inside');
  await mkdir(path.join(root, name));
  expect(await transferViewerFiles({ paths: [dir], point }, options)).toBe(true);
  expect(await readFile(path.join(root, name.slice(0, 251) + ' (2)', 'child'), 'utf8')).toBe('inside');
  expect(await readdir(path.join(root, name))).toEqual([]);
});

it('copies a fresh host selection to the local file clipboard without exposing source paths', async () => {
  const { options, local, paths } = fixture();
  const request = vi.fn(options.request);
  expect(await transferViewerFiles('copy', { ...options, request })).toBe(true);
  expect(local.paths).not.toEqual(paths);
  await verifyFiles(local.paths);
  expect(JSON.stringify(request.mock.calls)).not.toContain(root);
  expect(request.mock.calls.at(-1)?.[0].action).toBe('cancel');
});

it('cancels the remote drag and publishes a unique download folder without replacing existing files', async () => {
  const { options, inputs, local } = fixture();
  expect(await transferViewerFiles('download', options)).toBe(true);
  expect(inputs[0]).toEqual({ kind: 'key', code: 'Escape', down: true });
  const name = (await readdir(root)).find(n => n.startsWith('cindy-transfer-'))!;
  await verifyFiles([path.join(root, name, '资料'), path.join(root, name, 'two.txt')]);
  expect(local.paths).toEqual([]);
  expect(await readFile(path.join(root, 'two.txt'), 'utf8')).toBe('second');
});

it('does not upload an old file clipboard if the copy shortcut produced nothing', async () => {
  const { options, remote, local, inputs } = fixture();
  remote.version = '2';
  remote.paths = [folder];
  await expect(transferViewerFiles('copy', options)).rejects.toThrow('DESKTOP_CLIPBOARD_COPY_FAILED');
  expect(local.paths).toEqual([]);
  expect(inputs.filter(e => e.kind === 'key' && e.code === 'KeyC' && e.down)).toHaveLength(1);
  expect(options.progress).not.toHaveBeenCalled();
});

it('copies only the focused Explorer selection without triggering a keyboard shortcut', async () => {
  const selected = path.join(root, 'two.txt');
  const explorer = vi.fn<ExplorerFiles>(async () => ({ window: '17', folder: root, paths: [selected] }));
  const f = fixture(undefined, explorer);
  f.remote.paths = [folder];
  await expect(transferViewerFiles('copy', f.options)).resolves.toBe(true);
  expect(explorer).toHaveBeenCalledWith('', 'copy');
  expect(f.inputs.filter(e => e.kind === 'key')).toEqual([]);
  expect(f.remote.paths).toEqual([selected]);
  expect(f.local.paths).toHaveLength(1);
  expect(await readFile(f.local.paths[0], 'utf8')).toBe('second');
});

it('rejects a change to the focused selection before publishing the copy', async () => {
  const explorer = vi.fn<ExplorerFiles>()
    .mockResolvedValueOnce({ window: '17', folder: root, paths: [folder] })
    .mockResolvedValueOnce({ window: '17', folder: root, paths: [path.join(root, 'two.txt')] });
  const f = fixture(undefined, explorer);
  await expect(transferViewerFiles('copy', f.options)).rejects.toThrow('DESKTOP_CLIPBOARD_CHANGED');
  expect(f.remote.paths).toEqual([]);
  expect(f.local.paths).toEqual([]);
  expect(f.inputs.filter(e => e.kind === 'key')).toEqual([]);
});

it('aborts before publishing the selected file if control is revoked during the second check', async () => {
  const view = { window: '17', folder: root, paths: [path.join(root, 'two.txt')] };
  const explorer = vi.fn<ExplorerFiles>().mockResolvedValueOnce(view);
  const f = fixture(undefined, explorer);
  explorer.mockImplementationOnce(async () => { f.revoke(); return view; });
  await expect(transferViewerFiles('copy', f.options)).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
  expect(f.remote.paths).toEqual([]);
  expect(f.local.paths).toEqual([]);
  expect(f.inputs).toEqual([{ kind: 'release' }]);
});

it('does not fall back to a paste key if the foreground Explorer view cannot be verified', async () => {
  const explorer = vi.fn<ExplorerFiles>().mockRejectedValue(new Error('DESKTOP_DROP_TARGET'));
  const f = fixture(undefined, explorer);
  f.local.paths = f.paths;
  await expect(transferViewerFiles('paste', f.options)).rejects.toThrow('DESKTOP_DROP_TARGET');
  expect(f.inputs).toEqual([]);
  expect(f.remote.paths).toEqual([]);
});

it('pins the clipboard before resolving the Explorer folder', async () => {
  const explorer = vi.fn<ExplorerFiles>();
  const f = fixture(undefined, explorer);
  explorer.mockImplementation(async () => {
    f.remote.version = '4';
    return { window: '17', folder: root, paths: [] };
  });
  f.local.paths = [path.join(root, 'two.txt')];
  await expect(transferViewerFiles('paste', f.options)).rejects.toThrow('DESKTOP_CLIPBOARD_CHANGED');
  expect(f.inputs).toEqual([]);
  expect((await readdir(root)).sort()).toEqual(['two.txt', '资料']);
});

it('publishes a paste into the foreground Explorer folder without Ctrl+V or overwriting an existing file', async () => {
  const explorer = vi.fn<ExplorerFiles>(async () => ({ window: '17', folder: root, paths: [] }));
  const f = fixture(undefined, explorer);
  f.local.paths = [path.join(root, 'two.txt')];
  await expect(transferViewerFiles('paste', f.options)).resolves.toBe(true);
  expect(explorer).toHaveBeenCalledWith('', 'paste');
  expect(f.remote.paths).toEqual([]);
  expect(f.inputs.filter(e => e.kind === 'key')).toEqual([]);
  expect(await readFile(path.join(root, 'two (2).txt'), 'utf8')).toBe('second');
  expect(await readFile(path.join(root, 'two.txt'), 'utf8')).toBe('second');
});

it.each(['focus', 'window', 'folder', 'clipboard'])('cancels an Explorer paste when %s changes', async change => {
  const view = { window: '17', folder: root, paths: [] };
  const explorer = vi.fn<ExplorerFiles>().mockResolvedValueOnce(view).mockResolvedValue(
    change === 'focus' ? null : { ...view, window: change === 'window' ? '18' : view.window,
      folder: change === 'folder' ? folder : root });
  const f = fixture(undefined, explorer);
  f.local.paths = [path.join(root, 'two.txt')];
  if (change === 'clipboard') f.options.progress.mockImplementation(() => { f.remote.version = '4'; });
  await expect(transferViewerFiles('paste', f.options)).rejects.toThrow(
    change === 'clipboard' ? 'DESKTOP_CLIPBOARD_CHANGED' : 'DESKTOP_DROP_TARGET');
  expect(f.inputs.filter(e => e.kind === 'key')).toEqual([]);
  expect((await readdir(root)).sort()).toEqual(['two.txt', '资料']);
});

it('keeps the existing keyboard route outside Explorer and does not inspect focus for a coordinate drop', async () => {
  const explorer = vi.fn<ExplorerFiles>(async () => null);
  const f = fixture(undefined, explorer);
  await expect(transferViewerFiles('copy', f.options)).resolves.toBe(true);
  expect(f.inputs.filter(e => e.kind === 'key' && e.down && e.code === 'KeyC')).toHaveLength(1);
  explorer.mockClear();
  await transferViewerFiles({ paths: f.paths, point: { x: 0, y: 0 } }, f.options);
  expect(explorer).not.toHaveBeenCalled();
});

it('waits for the clipboard version before opening a delayed file list and sends copy once', async () => {
  const readVersions: (string | undefined)[] = [];
  let probes = 0;
  const board: FileClipboardPort = async args => {
    if (args.read) readVersions.push(args.version);
    else probes++;
    const fresh = probes >= 5;
    return { version: fresh ? '17' : '12', paths: args.read ? [fresh ? path.join(root, 'two.txt') : folder] : [] };
  };
  const host = new DesktopFileHost(board);
  const input = vi.fn(async () => true);
  const result = await host.handle({ op: 'desktopFiles', lease: 'lease', action: 'offer', drag: false },
    () => true, input);
  expect(result).toMatchObject({ entries: [{ path: 'two.txt', size: 6 }] });
  expect(input).toHaveBeenCalledTimes(1);
  expect(readVersions).toEqual(['17']);
  host.reset();
});

it('refuses a different clipboard version between change detection and file enumeration', async () => {
  let version = '1';
  const board: FileClipboardPort = async args => args.read
    ? { version: '3', paths: [folder] } : { version, paths: [] };
  const host = new DesktopFileHost(board);
  await expect(host.handle({ op: 'desktopFiles', lease: 'lease', action: 'offer', drag: false },
    () => true, async () => { version = '2'; return true; })).rejects.toThrow('DESKTOP_CLIPBOARD_CHANGED');
});

it('only falls back to normal clipboard sync when a fresh copy contains no files', async () => {
  let version = '11';
  const host = new DesktopFileHost(async () => ({ version, paths: [] }));
  await expect(host.handle({ op: 'desktopFiles', lease: 'lease', action: 'offer', drag: false },
    () => true, async () => { version = '12'; return true; })).resolves.toEqual({ files: false });
});

it('leaves newer local clipboard data untouched and cleans interrupted downloads', async () => {
  const { options, local } = fixture();
  options.progress.mockImplementation(() => { local.version = '11'; });
  await expect(transferViewerFiles('copy', options)).rejects.toThrow('changed');
  expect(local.paths).toEqual([]);
  const second = fixture();
  second.options.progress.mockImplementation(() => second.revoke());
  await expect(transferViewerFiles('download', second.options)).rejects.toThrow();
  expect((await readdir(root)).filter(name => name.includes('cindy-transfer-'))).toEqual([]);
});

it('does not overwrite a new host clipboard or dispatch paste if the destination changed', async () => {
  const { options, local, remote, inputs, paths } = fixture();
  local.paths = paths;
  options.progress.mockImplementation(() => { remote.version = '12'; });
  await expect(transferViewerFiles('paste', options)).rejects.toThrow('DESKTOP_FILE_TRANSFER_FAILED');
  expect(remote.paths).toEqual([]);
  expect(inputs).toEqual([]);
});

it('does not dispatch paste if another app replaces the file list just after publication', async () => {
  let version = '1';
  const board: FileClipboardPort = async (args, verify) => {
    verify();
    if (!args.paths) return { version, paths: [] };
    clean.add(path.dirname(args.paths[0]));
    expect(args.version).toBe('1');
    version = '3';
    return { version: '2', paths: [] };
  };
  const host = new DesktopFileHost(board);
  const input = vi.fn(async () => true);
  const handle = (message: DesktopFileAction) =>
    host.handle({ op: 'desktopFiles', lease: 'lease', ...message }, () => true, input);
  const { id } = await handle({ action: 'begin', entries: [{ path: 'zero', size: 0 }] }) as { id: string };
  await expect(handle({ action: 'commit', id })).rejects.toThrow('DESKTOP_CLIPBOARD_CHANGED');
  expect(input).not.toHaveBeenCalled();
  await expect(handle({ action: 'commit', id })).rejects.toThrow('CLIPBOARD_EXPIRED');
});

it('rejects incomplete commits, stale transfer ids and data after control revocation', async () => {
  const { options, inputs, revoke } = fixture();
  const begin = { action: 'begin', entries: [{ path: 'f', size: 1 }] } as const;
  const start = () => options.request({ ...begin, entries: [...begin.entries] });
  const first = await start() as { id: string };
  await expect(options.request({ action: 'commit', id: first.id })).rejects.toThrow();
  const second = await start() as { id: string };
  await expect(options.request({ action: 'cancel', id: first.id })).rejects.toThrow('CLIPBOARD_EXPIRED');
  revoke();
  await expect(options.request({ action: 'commit', id: second.id })).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
  expect(inputs).toEqual([]);
});

it('stops the sender and cancels the receiving session if the user interrupts a multi-block paste', async () => {
  const { options, local, paths, inputs } = fixture();
  local.paths = paths;
  const request = vi.fn(options.request);
  let cancelled = false;
  await expect(transferViewerFiles('paste', {
    ...options, request,
    progress: value => { if (value > 0) cancelled = true; },
    check: () => { if (cancelled) throw new Error('cancelled'); },
  })).rejects.toThrow('cancelled');
  expect(request.mock.calls.map(([m]) => m.action)).toEqual(['begin', 'write', 'cancel']);
  expect(inputs).toEqual([]);
});

it('checks ordinary clipboard text without starting a file helper and detects changing versions', async () => {
  const version = vi.fn(async () => '1');
  const board = desktopFileClipboard(version, () => ['text/plain']);
  expect(await board({ read: true }, check)).toEqual({ paths: [], version: '1' });
  await expect(board({ read: true, version: '0' }, check)).rejects.toThrow('DESKTOP_CLIPBOARD_CHANGED');
  version.mockResolvedValueOnce('1').mockResolvedValueOnce('2');
  await expect(board({ read: true }, check)).rejects.toThrow('DESKTOP_CLIPBOARD_CHANGED');
});

it.each(['FileGroupDescriptor', 'FileGroupDescriptorW', 'FileContents', 'FileDrop', 'FileNameW'])(
  'does not fall through to pasting old remote text when %s has no readable paths', async format => {
    const native = vi.fn<FileClipboardPort>(async () => ({ version: '1', paths: [] }));
    const board = desktopFileClipboard(async () => '1', () => [format, 'text/plain'], native);
    const request = vi.fn();
    await expect(transferViewerFiles('paste', { board, request, check, progress: vi.fn() }))
      .rejects.toThrow('CLIPBOARD_UNSUPPORTED');
    expect(native).toHaveBeenCalledExactlyOnceWith({ read: true, version: '1' }, check);
    expect(request).not.toHaveBeenCalled();
  },
);

it('prefers readable paths to virtual formats and lets ordinary web links use clipboard sync', async () => {
  const native = vi.fn<FileClipboardPort>(async () => ({ version: '1', paths: [folder] }));
  const formats = vi.fn(() => ['text/plain', 'FileGroupDescriptorW', 'CF_HDROP']);
  const board = desktopFileClipboard(async () => '1', formats, native);
  await expect(board({ read: true }, check)).resolves.toEqual({ version: '1', paths: [folder] });
  formats.mockReturnValue(['text/plain', 'text/uri-list']);
  native.mockResolvedValueOnce({ version: '1', paths: [] });
  await expect(board({ read: true }, check)).resolves.toEqual({ version: '1', paths: [] });
});

it('only accepts an identical block retry and enforces canonical bytes and file boundaries', async () => {
  const sink = await DesktopFileSink.create([{ path: 'f', size: 2 }], check, root);
  await expect(sink.write(1, 'YQ==', check)).rejects.toThrow();
  await expect(sink.write(0, 'YR==', check)).rejects.toThrow();
  await expect(sink.write(0, 'YWJj', check)).rejects.toThrow();
  await sink.write(0, 'YQ==', check);
  await sink.write(0, 'YQ==', check);
  expect(() => sink.complete()).toThrow();
  await expect(sink.write(0, 'Yg==', check)).rejects.toThrow();
  await sink.write(1, 'Yg==', check);
  expect(await readFile(sink.complete()[0], 'utf8')).toBe('ab');
});

it('maps a negative-origin monitor and rejects points off the active display', () => {
  const bounds = { x: -1920, y: -160, width: 1920, height: 1080 };
  expect(dropCoordinates(bounds, { x: 0, y: 0 })).toEqual({ x: -1920, y: -160 });
  expect(dropCoordinates(bounds, { x: 1, y: 1 })).toEqual({ x: -1, y: 919 });
  expect(() => dropCoordinates(bounds, { x: NaN, y: 0 })).toThrow('DESKTOP_DROP_TARGET');
});

it('fails closed on unidentified targets without any synthetic mouse or clipboard input', async () => {
  const f = fixture();
  f.drop.mockRejectedValue(new Error('DESKTOP_DROP_TARGET'));
  await expect(transferViewerFiles({ paths: f.paths, point: { x: 0, y: 1 } }, { ...f.options, stream: true }))
    .rejects.toThrow('DESKTOP_DROP_TARGET');
  expect(f.inputs).toEqual([]);
  expect(f.remote.paths).toEqual([]);
});

const point = { x: 0.5, y: 0.5 };
const chunk = DESKTOP_FILE_STREAM_CHUNK;

async function largeFile() {
  const bytes = Buffer.concat(Array.from({ length: DESKTOP_FILE_WINDOW + 3 }, (_, i) =>
    Buffer.alloc(i === DESKTOP_FILE_WINDOW + 2 ? 919 : chunk, i + 1)));
  const file = path.join(root, 'video.bin');
  await writeFile(file, bytes);
  return { file, bytes };
}

it('pipelines a bounded window of larger blocks and publishes identical bytes despite out-of-order delivery', async () => {
  const f = fixture();
  const { file, bytes } = await largeFile();
  let peak = 0, active = 0;
  const offsets: number[] = [];
  const request = async (msg: DesktopFileAction) => {
    if (msg.action !== 'write') return f.options.request(msg);
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, msg.offset === 0 ? 38 : 2));
    offsets.push(msg.offset);
    try { return await f.options.request(msg); } finally { active--; }
  };
  expect(await transferViewerFiles({ paths: [file], point }, { ...f.options, request, stream: true })).toBe(true);
  expect(peak).toBe(DESKTOP_FILE_WINDOW);
  expect(offsets[0]).not.toBe(0);
  expect(offsets).toHaveLength(9);
  expect((await readFile(path.join(root, 'video (2).bin'))).equals(bytes)).toBe(true);
  expect(f.options.progress).toHaveBeenLastCalledWith(1);
});

it('requires direct routes at both ends for a large batch and rejects a disguised downgrade', async () => {
  const file = path.join(root, 'sparse.bin');
  await writeFile(file, '');
  await truncate(file, DESKTOP_FILE_LIMIT + 1);
  const f = fixture();
  f.paths.splice(0, f.paths.length, file);
  const request = vi.fn(f.options.request);
  const options = { ...f.options, stream: true, request };
  await expect(transferViewerFiles({ paths: [file], point }, options)).rejects.toThrow('CLIPBOARD_TOO_LONG');
  expect(request).not.toHaveBeenCalled();
  await expect(transferViewerFiles({ paths: [file], point }, { ...options, direct: () => true }))
    .rejects.toThrow('DESKTOP_FILE_DIRECT_REQUIRED');
  expect(f.drop).not.toHaveBeenCalled();
  await expect(transferViewerFiles('download', { ...options, direct: () => true })).rejects.toThrow('CLIPBOARD_TOO_LONG');
  expect(request.mock.calls.flat().map(msg => msg.action)).toEqual(['begin', 'offer']);
  const peer = fixture(() => true);
  const reply = await peer.options.request({ action: 'begin', stream: true, direct: true, point,
    entries: [{ path: 'out', size: 1 }] }) as { id: string };
  await expect(peer.options.request({ action: 'write', stream: true, id: reply.id, offset: 0, data: 'YQ==' }))
    .rejects.toThrow('CLIPBOARD_EXPIRED');
  await peer.options.request({ action: 'cancel', stream: true, id: reply.id });
});

it('transfers more than 2048 items in both directions with bounded pages and one pinned drop', async () => {
  const f = fixture(() => true);
  const dir = path.join(root, 'collection');
  await mkdir(dir);
  f.paths.splice(0, f.paths.length, dir);
  for (let i = 0; i < 2048; i += 64) {
    await Promise.all(Array.from({ length: 64 }, (_, n) =>
      writeFile(path.join(dir, 'entry-with-a-long-file-name-' + (i + n)), i + n === 1400 ? 'payload' : '')));
  }
  const request = vi.fn(f.options.request);
  const options = { ...f.options, request, stream: true, direct: () => true };
  await expect(transferViewerFiles({ paths: [dir], point }, { ...options, direct: () => false }))
    .rejects.toThrow('CLIPBOARD_TOO_LONG');
  expect(request).not.toHaveBeenCalled();
  expect(await transferViewerFiles({ paths: [dir], point }, options)).toBe(true);
  expect(f.drop).toHaveBeenCalledOnce();
  const out = path.join(root, 'collection (2)');
  expect(await readdir(out)).toHaveLength(2048);
  expect(await readFile(path.join(out, 'entry-with-a-long-file-name-1400'), 'utf8')).toBe('payload');
  expect(await transferViewerFiles('download', options)).toBe(true);
  const calls = request.mock.calls.flat();
  expect(calls.some(m => m.action === 'append' && m.direct)).toBe(true);
  expect(calls.some(m => m.action === 'list' && m.direct)).toBe(true);
  const download = (await readdir(root)).find(name => name.startsWith('cindy-transfer-'));
  expect(await readdir(path.join(root, download!, 'collection'))).toHaveLength(2048);
}, 30_000);

it('pauses an oversized drag on route loss, keeps the offset on relay and resumes only on direct', async () => {
  const file = path.join(root, 'sparse.bin');
  await writeFile(file, Buffer.alloc(chunk, 42));
  await truncate(file, DESKTOP_FILE_LIMIT + 1);
  let online = true;
  const direct = () => online;
  const f = fixture(direct);
  let saved: DesktopFileCheckpoint | undefined;
  const received: number[] = [];
  let retry = false;
  const request = vi.fn(async (msg: DesktopFileAction) => {
    if (msg.action !== 'write') return f.options.request(msg);
    if (retry) {
      received.push(msg.offset);
      throw new Error('DESKTOP_FILE_CANCELLED');
    }
    if (msg.offset) throw new Error('DESKTOP_FILE_DIRECT_REQUIRED');
    const reply = await f.options.request(msg);
    online = false;
    return reply;
  });
  const options = { ...f.options, stream: true, direct, request, pause: (state: DesktopFileCheckpoint) => { saved = state; } };
  expect(await transferViewerFiles({ paths: [file], point }, options)).toBe('paused');
  expect(saved?.direct).toBe(true);
  expect(saved?.progress).toBeCloseTo(chunk / (DESKTOP_FILE_LIMIT + 1), 8);
  retry = true;
  const checkpoint = saved;
  request.mockClear();
  expect(await transferViewerFiles('resume', { ...options, resume: saved })).toBe('paused');
  expect(request).not.toHaveBeenCalled();
  expect(saved).toBe(checkpoint);
  expect(received).toHaveLength(0);
  online = true;
  await expect(transferViewerFiles('resume', { ...options, resume: saved })).rejects.toThrow('DESKTOP_FILE_CANCELLED');
  expect(received.length).toBeGreaterThan(0);
  expect(Math.min(...received)).toBe(chunk);
});

it('handles a lost commit acknowledgement exactly once', async () => {
  const f = fixture();
  const request = async (msg: DesktopFileAction) => {
    const result = await f.options.request(msg);
    if (msg.action === 'commit') throw new Error('INVOKE_TIMEOUT');
    return result;
  };
  expect(await transferViewerFiles({ paths: [f.paths[1]], point }, { ...f.options, stream: true, request })).toBe(true);
  expect((await readdir(root)).filter(n => n.startsWith('two'))).toEqual(['two (2).txt', 'two.txt']);
});

it('resumes an upload after reconnect at the contiguous prefix, never accepting another peer or repeating the drop', async () => {
  const f = fixture();
  const { file, bytes } = await largeFile();
  let saved: DesktopFileCheckpoint | undefined;
  const request = async (msg: DesktopFileAction) => {
    if (msg.action === 'write' && msg.offset === chunk * 2) throw new Error('DEVICE_OFFLINE');
    if (msg.action === 'pause') throw new Error('DEVICE_OFFLINE');
    return f.options.request(msg);
  };
  expect(await transferViewerFiles({ paths: [file], point }, {
    ...f.options, stream: true, request, pause: state => { saved = state; },
  })).toBe('paused');
  expect(saved?.progress).toBeCloseTo(2 * chunk / bytes.length);
  expect(await readdir(root)).not.toContain('video (2).bin');
  f.reconnect('other');
  await expect(f.options.request({ action: 'resume', stream: true, id: saved!.id })).rejects.toThrow('CLIPBOARD_EXPIRED');
  f.reconnect();
  const retry = vi.fn(f.options.request);
  expect(await transferViewerFiles('resume', { ...f.options, stream: true, resume: saved, request: retry })).toBe(true);
  const offsets = retry.mock.calls.flatMap(([m]) => m.action === 'write' ? [m.offset] : []);
  expect(Math.min(...offsets)).toBe(2 * chunk);
  expect(f.drop).toHaveBeenCalledOnce();
  expect((await readFile(path.join(root, 'video (2).bin'))).equals(bytes)).toBe(true);
});

it('resumes a reverse drag without copying the selection twice', async () => {
  const f = fixture();
  const { file, bytes } = await largeFile();
  f.paths.splice(0, f.paths.length, file);
  let saved: DesktopFileCheckpoint | undefined;
  const request = async (msg: DesktopFileAction) => {
    if (msg.action === 'read' && msg.offset === chunk) throw new Error('DEVICE_OFFLINE');
    return f.options.request(msg);
  };
  expect(await transferViewerFiles('download', {
    ...f.options, stream: true, request, pause: state => { saved = state; },
  })).toBe('paused');
  expect(saved?.sink?.offset).toBe(chunk);
  f.reconnect();
  const retry = vi.fn(f.options.request);
  expect(await transferViewerFiles('resume', { ...f.options, request: retry, stream: true, resume: saved })).toBe(true);
  expect(retry.mock.calls[1][0]).toMatchObject({ action: 'read', offset: chunk });
  expect(f.inputs.filter(e => e.kind === 'key' && e.code === 'KeyC' && e.down)).toHaveLength(1);
  const name = (await readdir(root)).find(n => n.startsWith('cindy-transfer-'))!;
  expect((await readFile(path.join(root, name, 'video.bin'))).equals(bytes)).toBe(true);
});

it('rejects a changed source on resume and removes the hidden partial transfer', async () => {
  const f = fixture();
  const { file } = await largeFile();
  let saved: DesktopFileCheckpoint | undefined;
  const request = async (msg: DesktopFileAction) => {
    if (msg.action === 'write' && msg.offset >= chunk) throw new Error('DEVICE_OFFLINE');
    return f.options.request(msg);
  };
  expect(await transferViewerFiles({ paths: [file], point }, {
    ...f.options, stream: true, request, pause: state => { saved = state; },
  })).toBe('paused');
  await writeFile(file, 'replaced');
  await expect(transferViewerFiles('resume', { ...f.options, stream: true, resume: saved }))
    .rejects.toThrow('DESKTOP_FILE_CHANGED');
  await vi.waitFor(async () => expect((await readdir(root)).some(n => n.includes('cindy-transfer-'))).toBe(false));
});

it('refuses blocks outside the window and conflicting retries', async () => {
  const sink = await DesktopFileSink.create([{ path: 'v', size: (DESKTOP_FILE_WINDOW + 1) * chunk }], check, root, true);
  const receiver = new DesktopFileReceiver(sink);
  const a = Buffer.alloc(chunk, 1).toString('base64');
  const b = Buffer.alloc(chunk, 2).toString('base64');
  await expect(receiver.write(DESKTOP_FILE_WINDOW * chunk, a, check)).rejects.toThrow();
  expect(await receiver.write(chunk, b, check)).toBe(2 * chunk);
  expect(sink.offset).toBe(0);
  await expect(receiver.write(chunk, a, check)).rejects.toThrow();
  await receiver.write(0, a, check);
  expect(sink.offset).toBe(2 * chunk);
  await receiver.write(0, a, check);
  await expect(receiver.write(0, b, check)).rejects.toThrow();
  await sink.discard();
});

it.each(['upload', 'download'] as const)('resumes a paused %s through the viewer API after reconnecting to the same device', async direction => {
  const f = fixture();
  const { file, bytes } = await largeFile();
  f.paths.splice(0, f.paths.length, file);
  const download = direction === 'download';
  const resumedOffsets: number[] = [];
  let offline = true;
  let lease = 'first';
  const viewer = new RemoteViewerConnection({
    owner: () => 'owner',
    downloads: f.options.downloads,
    readClipboard: () => '',
    writeClipboard: () => {},
    request: async (_device, msg, validate) => {
      validate();
      if (msg.op === 'capabilities') return { desktopFiles: true, desktopFileStream: true };
      if (msg.op === 'start') return { lease, controlling: true };
      if (msg.op === 'desktopFiles') {
        if (msg.action === (download ? 'read' : 'write')) {
          if (offline && msg.offset === chunk) throw new Error('NOT_CONNECTED');
          if (!offline) resumedOffsets.push(msg.offset);
        }
        const { lease: _lease, op: _op, ...action } = msg;
        return f.options.request(action);
      }
      return { controlling: true };
    },
  });
  const connect = async () => {
    viewer.bind({ deviceId: 'target', name: 'Destination' });
    viewer.setActive(true);
    const generation = viewer.generation;
    await viewer.request(generation, { op: 'capabilities' });
    await viewer.request(generation, { op: 'start', displayId: 'screen', control: true });
    return generation;
  };
  const first = await connect();
  expect(await viewer.files(first, download ? 'download' : { point, paths: [file] })).toBe('paused');
  expect((await viewer.safety(first)).filePaused).toBeCloseTo(chunk / bytes.length);
  viewer.deactivate();
  f.reconnect();
  lease = 'second';
  offline = false;
  const second = await connect();
  await expect(viewer.files(first, 'resume')).rejects.toThrow('DESKTOP_STOPPED');
  expect((await viewer.safety(second)).filePaused).toBeCloseTo(chunk / bytes.length);
  expect(await viewer.files(second, 'resume')).toBe(download ? 'downloaded' : true);
  expect(Math.min(...resumedOffsets)).toBe(chunk);
  expect((await viewer.safety(second)).filePaused).toBeUndefined();
  if (download) {
    const folders = (await readdir(root)).filter(name => name.startsWith('cindy-transfer-'));
    expect(folders).toHaveLength(1);
    expect((await readFile(path.join(root, folders[0], 'video.bin'))).equals(bytes)).toBe(true);
    expect(f.inputs.filter(e => e.kind === 'key' && e.code === 'KeyC' && e.down)).toHaveLength(1);
  } else {
    expect((await readFile(path.join(root, 'video (2).bin'))).equals(bytes)).toBe(true);
  }
  viewer.deactivate();
});

it('keeps the original expiry and sends nothing when resume is pressed before direct connectivity returns', async () => {
  const file = path.join(root, 'large.bin');
  await writeFile(file, '');
  await truncate(file, DESKTOP_FILE_LIMIT + 1);
  let direct = true;
  const fileCalls: string[] = [];
  const viewer = new RemoteViewerConnection({
    owner: () => 'owner', readClipboard: () => '', writeClipboard: () => {}, directFiles: () => direct,
    request: async (_device, msg, validate) => {
      validate();
      if (msg.op === 'capabilities') return { desktopFiles: true, desktopFileStream: true, desktopFileDirect: true };
      if (msg.op === 'start') return { lease: 'lease', controlling: true };
      if (msg.op === 'desktopFiles') {
        fileCalls.push(msg.action);
        if (msg.action === 'begin') {
          direct = false;
          return { id: '40f17be5-ac91-4d99-9fc9-37163769bbb6' };
        }
        if (msg.action !== 'pause') throw new Error('INVALID_REQUEST');
      }
      return { ok: true };
    },
  });
  viewer.bind({ deviceId: 'target', name: 'Destination' });
  viewer.setActive(true);
  const generation = viewer.generation;
  await viewer.request(generation, { op: 'capabilities' });
  await viewer.request(generation, { op: 'start', displayId: 'screen', control: true });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    expect(await viewer.files(generation, { point, paths: [file] })).toBe('paused');
    await vi.advanceTimersByTimeAsync(FILE_RESUME_MS - 1000);
    expect(await viewer.files(generation, 'resume')).toBe('paused');
    expect(fileCalls).toEqual(['begin', 'pause']);
    expect((await viewer.safety(generation)).filePausedDirect).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect((await viewer.safety(generation)).filePaused).toBeUndefined();
  } finally {
    vi.useRealTimers();
    viewer.deactivate();
  }
});

it('never removes unrelated additions to a temporary transfer directory', async () => {
  const sink = await DesktopFileSink.create([{ path: 'v', size: 2 }], check, root, true);
  const dir = path.dirname(sink.roots[0]);
  await writeFile(path.join(dir, 'mine'), 'other');
  await sink.discard();
  expect(await readdir(dir)).toEqual(['mine']);
});

it('refuses directory links and source files replaced after the manifest was sent', async () => {
  const filename = path.join(folder, 'bytes');
  const source = await DesktopFileSource.prepare([filename], check);
  await writeFile(filename, 'other');
  await expect(source.read(0, check)).rejects.toThrow();
  await symlink(folder, path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  await expect(DesktopFileSource.prepare([path.join(root, 'link')], check)).rejects.toThrow();
});
