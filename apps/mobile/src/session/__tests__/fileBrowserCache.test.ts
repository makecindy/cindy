import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import type { FileBrowserRemoteOpEntry } from '@/session/fileBrowserGrid';
import {
  __testing,
  getCachedListingSync,
  loadAllFilesIndex,
  storeCachedListing,
} from '@/session/fileBrowserCache';

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => {}),
    multiRemove: vi.fn(async () => {}),
  },
}));

type Index = { files: string[]; truncated: boolean };
type ListAllFiles = (_workdir: string, _cap: number) => Promise<Index>;

const CAP = 20_000;
const SCANNED: Index = { files: ['a.txt'], truncated: false };
const FRESH: Index = { files: ['a.txt', 'new.txt'], truncated: false };

function entry(name: string, patch: Partial<FileBrowserRemoteOpEntry> = {}): FileBrowserRemoteOpEntry {
  return { name, relPath: name, type: 'file', size: 1200, mtimeMs: 1, ...patch };
}

function indexSource(scope: string, listAllFiles: Mock<ListAllFiles> = vi.fn(async () => SCANNED)) {
  const maker = { fileBrowser: { cacheScope: scope, listAllFiles } } as unknown as MobileMakerTransport;
  const load = (workdir = '/w') => loadAllFilesIndex(maker, workdir, CAP);
  return { listAllFiles, load };
}

const CHANGES: Array<{ field: string; patch: Partial<FileBrowserRemoteOpEntry> }> = [
  { field: 'name', patch: { name: 'renamed.txt' } },
  { field: 'relPath', patch: { relPath: 'moved/a.txt' } },
  { field: 'type', patch: { type: 'directory' } },
  { field: 'size', patch: { size: 1201 } },
  { field: 'mtimeMs', patch: { mtimeMs: 2 } },
];

beforeEach(() => {
  vi.clearAllMocks();
  __testing.listingMemory.clear();
  __testing.allFilesMemory.clear();
  __testing.allFilesInflight.clear();
});

describe('storeCachedListing and the file-name index', () => {
  it('keeps the index when an unchanged listing is stored again', async () => {
    const { listAllFiles, load } = indexSource('keep');
    const entries = [entry('src', { type: 'directory', size: 0 }), entry('a.txt')];
    storeCachedListing('keep', '/w', '', entries);
    expect(await load()).toEqual(SCANNED);
    storeCachedListing('keep', '/w', '', entries.map((item) => ({ ...item })));
    expect(await load()).toEqual(SCANNED);
    expect(listAllFiles).toHaveBeenCalledTimes(1);
  });

  it('keeps the index across repeated unchanged re-stores of an empty directory', async () => {
    const { listAllFiles, load } = indexSource('repeat');
    for (let round = 0; round < 3; round++) {
      storeCachedListing('repeat', '/w', '', []);
      await load();
    }
    expect(listAllFiles).toHaveBeenCalledTimes(1);
  });

  it.each(CHANGES)('rebuilds the index when an entry changes its $field', async ({ patch }) => {
    const { listAllFiles, load } = indexSource('field');
    storeCachedListing('field', '/w', '', [entry('a.txt')]);
    await load();
    storeCachedListing('field', '/w', '', [entry('a.txt', patch)]);
    await load();
    expect(listAllFiles).toHaveBeenCalledTimes(2);
  });

  it('rebuilds the index when an entry is added or removed', async () => {
    const { listAllFiles, load } = indexSource('count');
    storeCachedListing('count', '/w', '', [entry('a.txt')]);
    await load();
    storeCachedListing('count', '/w', '', [entry('a.txt'), entry('new.txt')]);
    await load();
    storeCachedListing('count', '/w', '', []);
    await load();
    expect(listAllFiles).toHaveBeenCalledTimes(3);
  });

  it('rebuilds the index when the previous listing is no longer cached', async () => {
    const { listAllFiles, load } = indexSource('evicted');
    storeCachedListing('evicted', '/w', '', [entry('a.txt')]);
    await load();
    __testing.listingMemory.clear();
    storeCachedListing('evicted', '/w', '', [entry('a.txt')]);
    await load();
    expect(listAllFiles).toHaveBeenCalledTimes(2);
  });

  it('keeps the result of a scan that was in flight during an unchanged re-store', async () => {
    const first = Promise.withResolvers<Index>();
    const listAllFiles = vi.fn<ListAllFiles>().mockReturnValueOnce(first.promise).mockResolvedValue(FRESH);
    const { load } = indexSource('inflight', listAllFiles);
    storeCachedListing('inflight', '/w', '', [entry('a.txt')]);
    const pending = load();
    storeCachedListing('inflight', '/w', '', [entry('a.txt')]);
    first.resolve(SCANNED);
    expect(await pending).toEqual(SCANNED);
    expect(await load()).toEqual(SCANNED);
    expect(listAllFiles).toHaveBeenCalledTimes(1);
  });

  it('discards the result of a scan that was in flight during a changed re-store', async () => {
    const first = Promise.withResolvers<Index>();
    const listAllFiles = vi.fn<ListAllFiles>().mockReturnValueOnce(first.promise).mockResolvedValue(FRESH);
    const { load } = indexSource('inflight-changed', listAllFiles);
    storeCachedListing('inflight-changed', '/w', '', [entry('a.txt')]);
    const pending = load();
    storeCachedListing('inflight-changed', '/w', '', [entry('a.txt'), entry('new.txt')]);
    first.resolve(SCANNED);
    expect(await pending).toEqual(SCANNED);
    expect(await load()).toEqual(FRESH);
    expect(listAllFiles).toHaveBeenCalledTimes(2);
  });

  it('compares against a private copy, so a caller mutating its array cannot keep a stale index', async () => {
    const { listAllFiles, load } = indexSource('copy');
    const entries = [entry('a.txt')];
    storeCachedListing('copy', '/w', '', entries);
    await load();
    entries[0]!.mtimeMs = 2;
    entries.push(entry('new.txt'));
    expect(getCachedListingSync('copy', '/w', '')).toEqual([entry('a.txt')]);
    storeCachedListing('copy', '/w', '', entries.map((item) => ({ ...item })));
    await load();
    expect(listAllFiles).toHaveBeenCalledTimes(2);
  });

  it('rebuilds only the index of the workdir whose listing changed', async () => {
    const { listAllFiles, load } = indexSource('scoped');
    storeCachedListing('scoped', '/one', '', [entry('a.txt')]);
    storeCachedListing('scoped', '/two', '', [entry('a.txt')]);
    await load('/one');
    await load('/two');
    storeCachedListing('scoped', '/one', '', [entry('a.txt', { mtimeMs: 2 })]);
    await load('/one');
    await load('/two');
    expect(listAllFiles.mock.calls.map(([workdir]) => workdir)).toEqual(['/one', '/two', '/one']);
  });
});
