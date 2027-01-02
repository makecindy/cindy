import { beforeEach, expect, it, vi } from 'vitest';

const disk = vi.hoisted(() => ({ files: new Map<string, Uint8Array>(), downloads: [] as string[], seq: 0 }));
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
vi.mock('expo-file-system', async () => (await import('./fixtures/memoryFileSystem')).memoryFileSystem(disk));
vi.mock('expo-file-system/legacy', async () => (await import('./fixtures/memoryFileSystem')).memoryLegacyFileSystem(disk));

import { Paths } from 'expo-file-system';
import { PEER_FILE_DISK_RESERVE_BYTES } from '@/device-link/peerFileRegistry';
import { clearChatServerFiles, readChatServerFile } from '@/chat/chatServerFileCache';

const signed = (name: string) => ({ url: `https://media/${name}`, mimeType: 'application/pdf', size: 2_000 });
const read = (name: string, isCurrent = () => true) =>
  readChatServerFile('room:report', signed(name), isCurrent, new AbortController().signal);
const cachedFiles = () => [...disk.files.keys()].filter(uri => uri.includes('/chat-files/') && !uri.endsWith('index.json'));

beforeEach(() => {
  clearChatServerFiles();
  disk.files.clear();
  disk.downloads.length = 0;
  (Paths as { availableDiskSpace: number }).availableDiskSpace = 1e12;
  for (const name of ['first', 'renewed']) disk.files.set(`https://media/${name}`, new Uint8Array(2_000));
});

it('downloads a group file once across renewed links, and again only after the room is cleared', async () => {
  const first = await read('first');
  expect(first?.url).toMatch(/^file:/);
  expect((await read('renewed'))?.url).toBe(first?.url);
  expect(disk.downloads).toEqual(['https://media/first']);

  clearChatServerFiles();
  expect(cachedFiles()).toEqual([]);
  await read('renewed');
  expect(disk.downloads).toEqual(['https://media/first', 'https://media/renewed']);
});

it.each([
  ['access lost', () => disk.downloads.length === 0],
  ['account cleared', () => { if (disk.downloads.length) clearChatServerFiles(); return true; }],
])('keeps nothing when the permission ends during the download: %s', async (_reason, isCurrent) => {
  expect(await read('first', isCurrent)).toBeNull();
  expect(disk.downloads).toHaveLength(1);
  expect(cachedFiles()).toEqual([]);
});

it('leaves no folder or index behind when the cache is cleared during a download', async () => {
  const pending = read('first', () => { if (disk.downloads.length) clearChatServerFiles(); return true; });
  expect(await pending).toBeNull();
  await vi.waitFor(() => expect([...disk.files.keys()].filter(uri => uri.includes('/chat-files/'))).toEqual([]));
  expect((await read('renewed'))?.url).toMatch(/^file:/);
  expect(disk.downloads).toEqual(['https://media/first', 'https://media/renewed']);
});

it('skips downloading and preserves existing cached files when disk space cannot fit the new file', async () => {
  const existing = await read('first');
  expect(existing?.url).toMatch(/^file:/);
  expect(cachedFiles()).toHaveLength(1);
  disk.downloads.length = 0;

  (Paths as { availableDiskSpace: number }).availableDiskSpace = 0;
  expect(await readChatServerFile('room:other', signed('renewed'), () => true, new AbortController().signal)).toBeNull();
  expect(disk.downloads).toEqual([]);
  expect(cachedFiles()).toHaveLength(1);
  expect((await read('first'))?.url).toBe(existing?.url);
});

it('accounts for temp download plus cached copy peak space and skips download when only one copy fits', async () => {
  const existing = await read('first');
  expect(existing?.url).toMatch(/^file:/);
  const release = existing!.protectLocalFile();
  disk.downloads.length = 0;

  let baseAvailable = PEER_FILE_DISK_RESERVE_BYTES + 3_000;
  const baselineTempBytes = () =>
    [...disk.files.entries()]
      .filter(([uri]) => !uri.startsWith('https://') && !uri.includes('/chat-files/'))
      .reduce((sum, [, bytes]) => sum + bytes.byteLength, 0);
  const descriptor = Object.getOwnPropertyDescriptor(Paths, 'availableDiskSpace');
  Object.defineProperty(Paths, 'availableDiskSpace', {
    configurable: true,
    get: () => baseAvailable - baselineTempBytes(),
    set: (value: number) => { baseAvailable = value; },
  });
  try {
    expect(await readChatServerFile('room:peak', signed('renewed'), () => true, new AbortController().signal)).toBeNull();
    expect(disk.downloads).toEqual([]);
    expect(cachedFiles()).toHaveLength(1);
    expect((await read('first'))?.url).toBe(existing?.url);

    baseAvailable = PEER_FILE_DISK_RESERVE_BYTES + 4_000;
    const stored = await readChatServerFile('room:peak', signed('renewed'), () => true, new AbortController().signal);
    expect(stored?.url).toMatch(/^file:/);
    expect(disk.downloads).toEqual(['https://media/renewed']);
    expect(cachedFiles()).toHaveLength(2);
  } finally {
    release();
    if (descriptor) Object.defineProperty(Paths, 'availableDiskSpace', descriptor);
  }
});
