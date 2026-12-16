import { expect, it, vi } from 'vitest';
import { readFileBrowserPrefs, readFileBrowserPrefsSync, saveFileBrowserPrefs } from '@/session/fileBrowserPrefs';

const storage = vi.hoisted(() => ({ getItem: vi.fn(), setItem: vi.fn(async () => undefined) }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: storage }));

it.each([JSON.stringify({ view: 'grid', sort: 'name' }), null])(
  'keeps a newer file-browser selection when the initial storage read returns %s',
  async (oldValue) => {
    const path = oldValue === null ? '/fixture/no-saved-prefs' : '/fixture/old-saved-prefs';
    let finish!: (value: string | null) => void;
    storage.getItem.mockReturnValueOnce(new Promise<string | null>((resolve) => { finish = resolve; }));
    const pending = readFileBrowserPrefs(path);
    const selected = { view: 'list', sort: 'size' } as const;
    saveFileBrowserPrefs(path, selected);
    finish(oldValue);
    expect(await pending).toEqual(selected);
    expect(readFileBrowserPrefsSync(path)).toEqual(selected);
  },
);

it('still hydrates ordinary saved preferences when no new selection was made', async () => {
  storage.getItem.mockResolvedValueOnce(JSON.stringify({ view: 'list', sort: 'mtime' }));
  expect(await readFileBrowserPrefs('/fixture/unmodified')).toEqual({ view: 'list', sort: 'mtime' });
});

it('keeps an interleaved selection in a different folder independent of hydration', async () => {
  let finish!: (value: string | null) => void;
  storage.getItem.mockReturnValueOnce(new Promise<string | null>((resolve) => { finish = resolve; }));
  const pending = readFileBrowserPrefs('/fixture/folder-a');
  const selected = { view: 'grid', sort: 'size' } as const;
  saveFileBrowserPrefs('/fixture/folder-b', selected);
  const saved = { view: 'list', sort: 'mtime' } as const;
  finish(JSON.stringify(saved));
  expect(await pending).toEqual(saved);
  expect(readFileBrowserPrefsSync('/fixture/folder-a')).toEqual(saved);
  expect(readFileBrowserPrefsSync('/fixture/folder-b')).toEqual(selected);
});
