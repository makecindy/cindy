import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

interface LibraryCopyCatalog {
  settings: {
    ghosts: {
      library: {
        relocateConfirmDescription: string;
        deleteConfirmDescription: string;
        legacyReattachConfirmDescription: string;
      };
    };
  };
}

const LOCALES_DIR = new URL('../locales/', import.meta.url);
const EXPIRY_PROMISE_PATTERN =
  /\b(?:14|30)\b|14\s*[天日일]|30\s*[天日일]|期满|期滿|彻底清除|徹底清除|permanently removed|endgültig gelöscht|eliminan permanentemente|eliminarán permanentemente|supprimées définitivement|dihapus permanen|完全に消去|완전히 삭제|removidos permanentemente/iu;

function loadLibraryCopy(locale: string) {
  const catalog = JSON.parse(
    readFileSync(new URL(`../locales/${locale}/common.json`, import.meta.url), 'utf8'),
  ) as LibraryCopyCatalog;
  return catalog.settings.ghosts.library;
}

const LOCALE_EXPECTATIONS = [
  ['de', 'umbenannt', 'nicht automatisch gelöscht', 'nicht automatisch gelöscht', 'Deinstallation'],
  ['en', 'renamed', 'not removed automatically', 'not removed automatically', 'Uninstalling'],
  ['es', 'otro nombre', 'no se eliminará automáticamente', 'automáticamente', 'Desinstalar'],
  ['fr', 'renommé', 'sans suppression automatique', 'ne sont pas supprimées automatiquement', 'Désinstaller'],
  ['id', 'diganti namanya', 'tanpa dihapus otomatis', 'tidak dihapus otomatis', 'mencopot'],
  ['ja', '名前を変更', '自動では消去されません', '自動では消去されません', 'アンインストール'],
  ['ko', '이름이 바뀐', '자동으로 삭제되지 않', '자동으로 삭제되지 않습니다', '제거'],
  ['pt-BR', 'renomeada', 'sem remoção automática', 'removidos automaticamente', 'Desinstalar'],
  ['pt-PT', 'renomeada', 'sem remoção automática', 'removidos automaticamente', 'Desinstalar'],
  ['zh-CN', '改名保留', '不会自动清除', '不会自动清除', '卸载或重装'],
  ['zh-Hans-x-lzh', '改名留存', '不会自动清除', '不会自动清除', '卸除或重纳'],
  ['zh-Hant-x-lzh', '改名留存', '不會自動清除', '不會自動清除', '卸除或重納'],
  ['zh-TW', '改名保留', '不會自動清除', '不會自動清除', '解除安裝或重裝'],
] as const;

describe('plugin library retention copy', () => {
  it('covers every desktop locale directory', () => {
    const actualLocales = readdirSync(LOCALES_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    const expectedLocales = LOCALE_EXPECTATIONS.map(([locale]) => locale).sort();
    expect(actualLocales).toEqual(expectedLocales);
  });

  it.each(LOCALE_EXPECTATIONS)(
    'does not promise automatic expiry deletion in %s',
    (locale, renamedTerm, relocateNoAutoClearTerm, trashNoAutoClearTerm, uninstallTerm) => {
      const library = loadLibraryCopy(locale);
      const descriptions = [
        library.relocateConfirmDescription,
        library.deleteConfirmDescription,
        library.legacyReattachConfirmDescription,
      ];

      for (const description of descriptions) {
        expect(description.trim().length).toBeGreaterThan(0);
        expect(description).not.toMatch(EXPIRY_PROMISE_PATTERN);
        expect(description).not.toContain('{{');
      }

      expect(library.relocateConfirmDescription).toContain(renamedTerm);
      expect(library.relocateConfirmDescription).toContain(relocateNoAutoClearTerm);
      expect(library.deleteConfirmDescription).toContain(trashNoAutoClearTerm);
      expect(library.deleteConfirmDescription).toContain(uninstallTerm);
      expect(library.legacyReattachConfirmDescription).toContain(trashNoAutoClearTerm);
    },
  );
});
