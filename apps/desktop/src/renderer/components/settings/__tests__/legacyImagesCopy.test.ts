import { describe, expect, it } from 'vitest';

import de from '@/i18n/locales/de/common.json';
import en from '@/i18n/locales/en/common.json';
import es from '@/i18n/locales/es/common.json';
import fr from '@/i18n/locales/fr/common.json';
import id from '@/i18n/locales/id/common.json';
import ja from '@/i18n/locales/ja/common.json';
import ko from '@/i18n/locales/ko/common.json';
import ptBR from '@/i18n/locales/pt-BR/common.json';
import ptPT from '@/i18n/locales/pt-PT/common.json';
import zhCN from '@/i18n/locales/zh-CN/common.json';
import lzhHans from '@/i18n/locales/zh-Hans-x-lzh/common.json';
import lzhHant from '@/i18n/locales/zh-Hant-x-lzh/common.json';
import zhTW from '@/i18n/locales/zh-TW/common.json';

const shared = {
  de: ['Alle Konten', 'dasselbe Datenverzeichnis', 'gesamte', 'Bilder', 'Dateien', 'Ordneranhänge', 'nicht rückgängig', 'nicht mehr öffnen', 'Sichere'],
  en: ['All accounts', 'same data directory', 'entire', 'images', 'files', 'folder attachments', 'cannot be undone', 'no longer open', 'Back up'],
  es: ['todas las cuentas', 'mismo directorio de datos', 'todo el directorio', 'imágenes', 'archivos', 'carpetas adjuntas', 'no se puede deshacer', 'no se pueda volver a abrir', 'copia de seguridad'],
  fr: ['tous les comptes', 'même répertoire de données', 'tout le répertoire', 'images', 'fichiers', 'dossiers joints', 'irréversible', 'ne plus pouvoir être ouvert', 'Sauvegardez'],
  id: ['Semua akun', 'direktori data yang sama', 'seluruh', 'gambar', 'berkas', 'lampiran folder', 'tidak dapat dibatalkan', 'tidak bisa dibuka lagi', 'Cadangkan'],
  ja: ['すべてのアカウント', '同じデータディレクトリ', 'ディレクトリ全体', '画像', 'ファイル', 'フォルダ添付', '元に戻せ', '開けなくなる', 'バックアップ'],
  ko: ['모든 계정', '같은 데이터 디렉터리', '디렉터리 전체', '이미지', '파일', '폴더 첨부', '되돌릴 수 없', '열 수 없', '백업'],
  'pt-BR': ['todas as contas', 'mesmo diretório de dados', 'todo o diretório', 'imagens', 'arquivos', 'pastas anexadas', 'não pode ser desfeita', 'não possa mais ser aberto', 'backup'],
  'pt-PT': ['todas as contas', 'mesma pasta de dados', 'toda a pasta', 'imagens', 'ficheiros', 'pastas anexadas', 'não pode ser anulada', 'deixar de poder ser aberto', 'cópia de segurança'],
  'zh-CN': ['所有账号', '同一数据目录', '整个', '图片', '文件', '文件夹附件', '不可撤销', '无法再打开', '备份'],
  'zh-Hans-x-lzh': ['诸账号', '同一数据目录', '全目录', '图', '卷', '卷夹附件', '不可复原', '不能复启', '备份'],
  'zh-Hant-x-lzh': ['諸帳號', '同一資料目錄', '全目錄', '圖', '卷', '卷夾附件', '不可復原', '不能復啟', '備份'],
  'zh-TW': ['所有帳號', '同一資料目錄', '整個', '圖片', '檔案', '資料夾附件', '無法復原', '無法再開啟', '備份'],
};

const rowOnly: Record<keyof typeof shared, [string, string, string]> = {
  de: ['erst nach Klick auf Bereinigen und Bestätigung', 'einzelne Anhänge', 'durchsucht'],
  en: ['only after you click and confirm', 'individual attachments', 'scan'],
  es: ['solo después de hacer clic y confirmar', 'adjuntos concretos', 'escanea'],
  fr: ['seulement après un clic et une confirmation', 'certaines pièces jointes', 'analyse'],
  id: ['hanya setelah Anda mengklik dan mengonfirmasi', 'lampiran tertentu', 'memindai'],
  ja: ['クリックして確認した場合にのみ', '個々の添付ファイル', 'スキャン'],
  ko: ['클릭하고 확인한 경우에만', '개별 첨부 파일', '검사'],
  'pt-BR': ['somente depois que você clicar e confirmar', 'anexos específicos', 'verifica'],
  'pt-PT': ['apenas depois de clicar e confirmar', 'anexos específicos', 'analisa'],
  'zh-CN': ['点击清理并确认后', '个别附件', '扫描'],
  'zh-Hans-x-lzh': ['点选清理且确认后', '个别附件', '扫描'],
  'zh-Hant-x-lzh': ['點選清理且確認後', '個別附件', '掃描'],
  'zh-TW': ['點按清理並確認後', '個別附件', '掃描'],
};

const confirmOnly: Record<keyof typeof shared, string> = {
  de: 'Nachrichtendatenbank wird nicht abgefragt',
  en: 'message database will not be queried',
  es: 'base de datos de mensajes no será consultada',
  fr: 'base de données des messages ne sera pas interrogée',
  id: 'Basis data pesan tidak dibaca',
  ja: 'メッセージデータベースは参照しません',
  ko: '메시지 데이터베이스는 조회하지 않습니다',
  'pt-BR': 'banco de dados de mensagens não será consultado',
  'pt-PT': 'base de dados de mensagens não será consultada',
  'zh-CN': '不会读取消息数据库',
  'zh-Hans-x-lzh': '不读讯之数据库',
  'zh-Hant-x-lzh': '不讀訊之資料庫',
  'zh-TW': '不會讀取訊息資料庫',
};

const locales = {
  de, en, es, fr, id, ja, ko, 'pt-BR': ptBR, 'pt-PT': ptPT, 'zh-CN': zhCN,
  'zh-Hans-x-lzh': lzhHans, 'zh-Hant-x-lzh': lzhHant, 'zh-TW': zhTW,
};

describe('legacy image directory copy', () => {
  it.each(Object.keys(shared) as (keyof typeof shared)[])('states the deletion scope in %s', (locale) => {
    const storage = locales[locale].settings.about.storage;
    const row = storage.legacyImagesDescription.toLowerCase();
    const confirm = storage.legacyImagesClearConfirmDescription.toLowerCase();
    const [onlyAfterConfirm, otherPaths, scanClaim] = rowOnly[locale];
    for (const part of shared[locale]) {
      expect(row).toContain(part.toLowerCase());
      expect(confirm).toContain(part.toLowerCase());
    }
    expect(row).toContain(onlyAfterConfirm.toLowerCase());
    expect(row).toContain(otherPaths.toLowerCase());
    expect(row).not.toContain(scanClaim.toLowerCase());
    expect(confirm).toContain(confirmOnly[locale].toLowerCase());
  });
});
