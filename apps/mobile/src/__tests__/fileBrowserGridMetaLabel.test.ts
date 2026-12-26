import { afterAll, describe, expect, it } from 'vitest';
import { i18n } from '@/i18n';
import { buildFileBrowserGridItems, formatFileBrowserDate, summarizeFileBrowserGrid } from '@/session/fileBrowserGrid';

const entry = (size: number) => [{
  name: 'archive.zip',
  relPath: 'archive.zip',
  type: 'file' as const,
  size,
  mtimeMs: 0,
}];

describe('mobile file browser grid meta label', () => {
  it('uses the shared byte formatter so the list matches the preview', () => {
    expect(buildFileBrowserGridItems(entry(1024 * 1024 - 1), 'name', 0)[0].metaLabel).toBe('1.0 MB');
    expect(buildFileBrowserGridItems(entry(18700), 'name', 0)[0].metaLabel).toBe('18.3 KB');
    expect(buildFileBrowserGridItems(entry(1024), 'name', 0)[0].metaLabel).toBe('1.0 KB');
  });
});

describe('mobile file browser grid summary', () => {
  const language = i18n.language;
  const dir = { kind: 'dir' } as const;
  const file = { kind: 'file' } as const;

  afterAll(async () => { await i18n.changeLanguage(language); });

  it('keeps the empty label and counts a single kind of item', async () => {
    await i18n.changeLanguage('en');
    expect(summarizeFileBrowserGrid([])).toBe('Folder is empty');
    expect(summarizeFileBrowserGrid([dir])).toBe('1 folder');
    expect(summarizeFileBrowserGrid([file])).toBe('1 file');
    expect(summarizeFileBrowserGrid([dir, dir])).toBe('2 folders');
    expect(summarizeFileBrowserGrid([file, file])).toBe('2 files');
    expect(summarizeFileBrowserGrid([dir, file])).toBe('1 folder, 1 file');
    expect(summarizeFileBrowserGrid([dir, file, file, dir])).toBe('2 folders, 2 files');
  });

  it.each([
    ['en', '1 folder, 2 files', '2 folders, 1 file'],
    ['de', '1 Ordner, 2 Dateien', '2 Ordner, 1 Datei'],
    ['es', '1 carpeta, 2 archivos', '2 carpetas, 1 archivo'],
    ['fr', '1 dossier, 2 fichiers', '2 dossiers, 1 fichier'],
    ['pt-BR', '1 pasta, 2 arquivos', '2 pastas, 1 arquivo'],
    ['pt-PT', '1 pasta, 2 ficheiros', '2 pastas, 1 ficheiro'],
    ['id', '1 folder, 2 berkas', '2 folder, 1 berkas'],
    ['ja', 'フォルダー 1 件、ファイル 2 件', 'フォルダー 2 件、ファイル 1 件'],
    ['ko', '폴더 1개, 파일 2개', '폴더 2개, 파일 1개'],
    ['zh-CN', '1 个文件夹、2 个文件', '2 个文件夹、1 个文件'],
    ['zh-TW', '1 個資料夾、2 個檔案', '2 個資料夾、1 個檔案'],
    ['zh-Hans-x-lzh', '卷匣 1 个、卷 2 份', '卷匣 2 个、卷 1 份'],
    ['zh-Hant-x-lzh', '卷匣 1 個、卷 2 份', '卷匣 2 個、卷 1 份'],
  ])('counts folders and files independently in %s', async (locale, oneDir, oneFile) => {
    await i18n.changeLanguage(locale);
    expect(summarizeFileBrowserGrid([file, dir, file])).toBe(oneDir);
    expect(summarizeFileBrowserGrid([dir, file, dir])).toBe(oneFile);
  });
});

it('sorts numeric names and formats mixed day and year boundaries independently per listing', () => {
  const now = new Date(2026, 0, 2, 12).getTime();
  const files = ['item10', 'item1', 'item2', 'item3'].map((name, i) => ({
    ...entry(128)[0], name, relPath: name, mtimeMs: new Date(2026, 0, 2 - i, 11).getTime(),
  }));
  for (const time of [now, now + 86_400_000]) {
    const grid = buildFileBrowserGridItems(files, 'name', time);
    expect(grid.map(row => row.name)).toEqual(['item1', 'item2', 'item3', 'item10']);
    for (const row of grid) {
      expect(row.metaLabel).toContain(formatFileBrowserDate(row.mtimeMs, time));
    }
  }
});
