import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../../../../../..');

function readNotice(file: string, key: 'AUTO_REVIEW_UNAVAILABLE' | 'AUTO_REVIEW_UNAVAILABLE_WECHAT'): string {
  const data = JSON.parse(readFileSync(file, 'utf8')) as {
    chat?: { remoteError?: Record<string, string> };
    remoteError?: Record<string, string>;
  };
  const notice = data.chat?.remoteError?.[key] ?? data.remoteError?.[key];
  if (!notice) throw new Error(`missing ${key} in ${file}`);
  return notice;
}

const desktopLocales = ['zh-CN', 'zh-TW', 'en', 'ja', 'ko'] as const;
const mobileLocales = desktopLocales;

describe('auto-review unavailable copy', () => {
  it('limits the manual handoff to the current action across desktop, mobile and IM', () => {
    for (const [locale, phrase] of [['en', 'this action'], ['zh-CN', '这次操作']]) {
      const desktop = path.join(repoRoot, 'apps/desktop/src/renderer/i18n/locales', locale, 'common.json');
      const mobile = path.join(repoRoot, 'apps/mobile/src/i18n/locales', locale, 'session.json');
      for (const file of [desktop, mobile]) {
        expect(readNotice(file, 'AUTO_REVIEW_UNAVAILABLE')).toContain(phrase);
        expect(readNotice(file, 'AUTO_REVIEW_UNAVAILABLE_WECHAT').split(/[.。]/)[0]).toContain(phrase);
      }
      expect(JSON.parse(readFileSync(desktop, 'utf8')).imBot.text.shared.retry.autoReviewUnavailable).toContain(phrase);
    }
  });

  it('desktop and mobile locales suggest Full access and name the risk', () => {
    const expected = {
      'zh-CN': ['完全访问', '风险更高'],
      'zh-TW': ['完全訪問', '風險更高'],
      en: ['Full access', 'higher risk'],
      ja: ['フルアクセス', 'リスク'],
      ko: ['전체 접근', '위험'],
    } as const;
    for (const locale of desktopLocales) {
      const notice = readNotice(path.join(
        repoRoot,
        'apps/desktop/src/renderer/i18n/locales',
        locale,
        'common.json',
      ), 'AUTO_REVIEW_UNAVAILABLE');
      for (const phrase of expected[locale]) expect(notice).toContain(phrase);
      expect(notice).not.toContain('默认权限');
      expect(notice).not.toContain('Default permissions');
    }
    for (const locale of mobileLocales) {
      const notice = readNotice(path.join(
        repoRoot,
        'apps/mobile/src/i18n/locales',
        locale,
        'session.json',
      ), 'AUTO_REVIEW_UNAVAILABLE');
      for (const phrase of expected[locale]) expect(notice).toContain(phrase);
      expect(notice).not.toContain('默认权限');
      expect(notice).not.toContain('Default permissions');
    }
  });

  it('personal WeChat task views ask for direct confirmation instead of Full access', () => {
    const expected = {
      'zh-CN': ['个人微信', '完全访问', '直接确认'],
      'zh-TW': ['個人微信', '完全訪問', '直接確認'],
      en: ['Personal WeChat', 'Full access', 'Confirm this action directly'],
      ja: ['個人 WeChat', 'フルアクセス', '直接確認'],
      ko: ['개인 WeChat', '전체 접근', '직접 확인'],
    } as const;
    const forbidden = ['想少被打断', 'Switch this task', '中断を減らしたい', '중단을 줄이려면', '想少被打斷'];
    for (const locale of desktopLocales) {
      const notice = readNotice(path.join(
        repoRoot, 'apps/desktop/src/renderer/i18n/locales', locale, 'common.json',
      ), 'AUTO_REVIEW_UNAVAILABLE_WECHAT');
      for (const phrase of expected[locale]) expect(notice).toContain(phrase);
      for (const phrase of forbidden) expect(notice).not.toContain(phrase);
    }
    for (const locale of mobileLocales) {
      const notice = readNotice(path.join(
        repoRoot, 'apps/mobile/src/i18n/locales', locale, 'session.json',
      ), 'AUTO_REVIEW_UNAVAILABLE_WECHAT');
      for (const phrase of expected[locale]) expect(notice).toContain(phrase);
      for (const phrase of forbidden) expect(notice).not.toContain(phrase);
    }
  });

  it('personal WeChat copy neither rules out nor promises Full access in any locale', () => {
    const expected = {
      de: ['unterstützen möglicherweise keinen Vollzugriff', 'ob du diese Aktion erlaubst', 'Falls noch eine Anfrage offen ist'],
      en: ['may not support Full access', 'and you want to allow it', 'only if a request is pending'],
      es: ['pueden no admitir Acceso completo', 'decide directamente si permites', 'Si hay una solicitud pendiente'],
      fr: ['ne prennent pas forcément en charge', 'décidez directement si vous autorisez', 'Si une demande est en attente'],
      id: ['belum tentu mendukung “Akses penuh”', 'putuskan sendiri apakah', 'Jika ada permintaan yang tertunda'],
      ja: ['フルアクセスに対応していない場合があります', '許可するかどうかを直接確認', '未処理のリクエストがある場合は'],
      ko: ['전체 접근을 지원하지 않을 수 있습니다', '허용할지 직접 확인', '대기 중인 요청이 있으면'],
      'pt-BR': ['podem não ser compatíveis com Acesso total', 'decida diretamente se vai permitir', 'Se houver uma solicitação pendente'],
      'pt-PT': ['podem não suportar o Acesso total', 'decida diretamente se permite', 'Se houver um pedido pendente'],
      'zh-CN': ['不一定支持「完全访问」', '是否允许该操作', '如有待处理的请求'],
      'zh-Hans-x-lzh': ['未必可用「完全访问」', '允否', '如有待决之请'],
      'zh-Hant-x-lzh': ['未必可用「完全', '允否', '如有待決之請'],
      'zh-TW': ['不一定支援「完全訪問」', '是否允許該操作', '如有待處理的請求'],
    } as const;
    for (const [app, file] of [['desktop/src/renderer', 'common.json'], ['mobile/src', 'session.json']]) {
      const root = path.join(repoRoot, 'apps', app, 'i18n/locales');
      const locales = readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
      expect(locales).toEqual(Object.keys(expected).sort());
      for (const [locale, phrases] of Object.entries(expected)) {
        const notice = readNotice(path.join(root, locale, file), 'AUTO_REVIEW_UNAVAILABLE_WECHAT');
        for (const phrase of phrases) expect(notice, `${app} ${locale}`).toContain(phrase);
      }
    }
  });

  it('German personal WeChat copy asks for a decision without first telling the user to approve', () => {
    for (const [app, file] of [['desktop/src/renderer', 'common.json'], ['mobile/src', 'session.json']]) {
      const notice = readNotice(path.join(repoRoot, 'apps', app, 'i18n/locales/de', file), 'AUTO_REVIEW_UNAVAILABLE_WECHAT');
      expect(notice, app).toContain('Falls noch eine Anfrage offen ist, entscheide direkt, ob du diese Aktion erlaubst.');
      expect(notice, app).not.toMatch(/Bestätige diese Aktion/);
    }
  });

  it('personal WeChat retry notices match the conditional card copy in every desktop locale', () => {
    const root = path.join(repoRoot, 'apps/desktop/src/renderer/i18n/locales');
    for (const entry of readdirSync(root, { withFileTypes: true }).filter((item) => item.isDirectory())) {
      const data = JSON.parse(readFileSync(path.join(root, entry.name, 'common.json'), 'utf8')) as {
        imBot: { text: { shared: { retry: { autoReviewUnavailableWechat: string } } } };
      };
      const card = readNotice(path.join(root, entry.name, 'common.json'), 'AUTO_REVIEW_UNAVAILABLE_WECHAT');
      const expected = entry.name === 'zh-Hant-x-lzh' ? card.replace('完全訪問', '完全存取') : card;
      expect(data.imBot.text.shared.retry.autoReviewUnavailableWechat, entry.name).toBe(expected);
    }
  });
});
