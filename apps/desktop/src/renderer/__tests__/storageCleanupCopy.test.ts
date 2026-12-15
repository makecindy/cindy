import { describe, expect, it } from 'vitest';
import en from '../i18n/locales/en/common.json';
import ja from '../i18n/locales/ja/common.json';
import ko from '../i18n/locales/ko/common.json';
import zhCN from '../i18n/locales/zh-CN/common.json';
import zhTW from '../i18n/locales/zh-TW/common.json';

describe('storage cleanup copy', () => {
  it.each([
    ['en', en, 'Clear image cache', 'Clear attachment cache'],
    ['ja', ja, '画像キャッシュを削除', '添付ファイルキャッシュを削除'],
    ['ko', ko, '이미지 캐시 정리', '첨부 파일 캐시 정리'],
    ['zh-CN', zhCN, '清理图片缓存', '清理附件缓存'],
    ['zh-TW', zhTW, '清理圖片快取', '清理附件快取'],
  ] as const)(
    '%s names the target in settings and native confirmation actions',
    (_locale, messages, imageAction, attachmentAction) => {
      const storage = messages.settings.about.storage;

      expect(storage.legacyImagesClearButton).toBe(imageAction);
      expect(storage.legacyImagesClearConfirmButton).toBe(imageAction);
      expect(storage.chatAttachmentsClearButton).toBe(attachmentAction);
      expect(storage.chatAttachmentsClearConfirmButton).toBe(attachmentAction);
    },
  );

  it.each([
    ['en', en, ['database backup', 'review or undo', 'cannot be restored']],
    ['ja', ja, ['データベースのバックアップ', 'レビューや元に戻す', '復元できません']],
    ['ko', ko, ['데이터베이스 백업', '검토하거나 실행 취소', '복구할 수 없습니다']],
    ['zh-CN', zhCN, ['数据库备份', '审查或撤销', '无法恢复']],
    ['zh-TW', zhTW, ['資料庫備份', '審查或撤銷', '無法復原']],
  ] as const)(
    '%s states that file-change review and undo records are excluded from the database backup',
    (_locale, messages, expectedFragments) => {
      const description =
        messages.settings.about.storage.dbSlimmingIncludeActiveConfirmDescription;

      for (const fragment of expectedFragments) expect(description).toContain(fragment);
    },
  );

  it.each([
    ['en', en, 'Buddy conversations skipped: {{count}}'],
    ['ja', ja, '仲間との会話 {{count}} 件をスキップしました'],
    ['ko', ko, '동반자 대화 {{count}}개를 건너뛰었습니다'],
    ['zh-CN', zhCN, '已跳过 {{count}} 个伙伴对话'],
    ['zh-TW', zhTW, '已略過 {{count}} 個夥伴對話'],
  ] as const)('%s reports how many buddy conversations the cleanup skipped', (_locale, messages, expected) => {
    expect(messages.settings.about.storage.dbSlimmingReportSkippedCompanions).toBe(expected);
  });

  it.each([
    ['en', en, ['1-day', '3-day']],
    ['ja', ja, ['1 日', '3 日']],
    ['ko', ko, ['1일', '3일']],
    ['zh-CN', zhCN, ['1 天', '3 天']],
    ['zh-TW', zhTW, ['1 天', '3 天']],
  ] as const)('%s names both short periods in the short cleanup warning', (_locale, messages, fragments) => {
    const description = messages.settings.about.storage.dbSlimmingShortRetentionConfirmDescription;

    for (const fragment of fragments) expect(description).toContain(fragment);
  });
});
