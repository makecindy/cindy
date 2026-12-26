import { describe, expect, it } from 'vitest';

import de from '../../../i18n/locales/de/common.json';
import en from '../../../i18n/locales/en/common.json';
import es from '../../../i18n/locales/es/common.json';
import fr from '../../../i18n/locales/fr/common.json';
import id from '../../../i18n/locales/id/common.json';
import ja from '../../../i18n/locales/ja/common.json';
import ko from '../../../i18n/locales/ko/common.json';
import ptBR from '../../../i18n/locales/pt-BR/common.json';
import ptPT from '../../../i18n/locales/pt-PT/common.json';
import zhCN from '../../../i18n/locales/zh-CN/common.json';
import zhHansxlzh from '../../../i18n/locales/zh-Hans-x-lzh/common.json';
import zhHantxlzh from '../../../i18n/locales/zh-Hant-x-lzh/common.json';
import zhTW from '../../../i18n/locales/zh-TW/common.json';

const cases = [
  ['de', de,
    'Die Datenmigration konnte diesmal nicht abgeschlossen werden. Du kannst {{appName}} weiter nutzen.'],
  ['en', en,
    'The data migration could not be completed this time. You can keep using {{appName}}.'],
  ['es', es,
    'No se pudo completar la migración de datos esta vez. Puedes seguir usando {{appName}}.'],
  ['fr', fr,
    'La migration des données n\'a pas pu aboutir cette fois-ci. Vous pouvez continuer à utiliser {{appName}}.'],
  ['id', id,
    'Migrasi data kali ini belum bisa diselesaikan. Kamu bisa tetap memakai {{appName}}.'],
  ['ja', ja,
    '今回はデータ移行を完了できませんでした。{{appName}} はそのまま利用できます。'],
  ['ko', ko,
    '이번에는 데이터 마이그레이션을 완료하지 못했습니다. {{appName}}은(는) 계속 사용할 수 있습니다.'],
  ['pt-BR', ptBR,
    'Não foi possível concluir a migração de dados desta vez. Você pode continuar usando o {{appName}}.'],
  ['pt-PT', ptPT,
    'Não foi possível concluir a migração de dados desta vez. Pode continuar a utilizar {{appName}}.'],
  ['zh-CN', zhCN,
    '本次数据迁移未能完成。你可以继续使用 {{appName}}。'],
  ['zh-Hans-x-lzh', zhHansxlzh,
    '此番数据迁移未能完成。君仍可续用 {{appName}}。'],
  ['zh-Hant-x-lzh', zhHantxlzh,
    '此番資料遷移未能完成。君仍可續用 {{appName}}。'],
  ['zh-TW', zhTW,
    '本次資料遷移未能完成。你可以繼續使用 {{appName}}。'],
] as const;

describe('legacy migration failed copy', () => {
  it.each(cases)('%s reports the failure without promising a retry', (_locale, messages, expected) => {
    expect(messages.legacyMigration.failedDescription).toBe(expected);
  });
});
