import i18n, { type BackendModule, type ResourceKey } from 'i18next';
import { initReactI18next } from 'react-i18next';
import { BRAND_NAME } from '@cindy/maker-shared/branding';

import enCommon from './locales/en/common.json';
import enAiRename from './locales/en/aiRename.json';
import { withCloudLoader, withEnglishCloudStrings } from './cloudStrings';
import { getCrossLocaleString } from './crossLocale';
import { installI18nHotPathCache } from './hotPathCache';
import { GHOST_OFFICIAL_ID_PREFIX } from '../../shared/ghost';
import { setForwardedRequestCopyTable, type ForwardedRequestCopy, type ForwardedRequestCopyTable } from '../../shared/forwardedRequest';
import { DEFAULT_LOCALE, SUPPORTED_LOCALES, type SupportedLocale } from '../../shared/locale';
import { createLogger } from '../lib/logger';
import { getEffectiveLocale, LOCALE_STORAGE_KEY, restoreStoredLocale } from '../lib/localePreference';

const log = createLogger('i18n');

export {
  DEFAULT_LOCALE,
  resolvePreferredSystemLocale,
  resolveSystemLocale,
  SUPPORTED_LOCALES,
} from '../../shared/locale';
export type { LocalePreference, SupportedLocale } from '../../shared/locale';

type Namespace = 'common' | 'aiRename';
type JsonModule = { default: Record<string, unknown> };
type LazyLocale = Exclude<SupportedLocale, 'en'>;

const LOCALE_LOADERS: Record<LazyLocale, Record<Namespace, () => Promise<JsonModule>>> = {
  'zh-CN': {
    common: () => import('./locales/zh-CN/common.json'),
    aiRename: () => import('./locales/zh-CN/aiRename.json'),
  },
  'zh-TW': {
    common: () => import('./locales/zh-TW/common.json'),
    aiRename: () => import('./locales/zh-TW/aiRename.json'),
  },
  ja: {
    common: () => import('./locales/ja/common.json'),
    aiRename: () => import('./locales/ja/aiRename.json'),
  },
  ko: {
    common: () => import('./locales/ko/common.json'),
    aiRename: () => import('./locales/ko/aiRename.json'),
  },
  es: {
    common: () => import('./locales/es/common.json'),
    aiRename: () => import('./locales/es/aiRename.json'),
  },
  fr: {
    common: () => import('./locales/fr/common.json'),
    aiRename: () => import('./locales/fr/aiRename.json'),
  },
  de: {
    common: () => import('./locales/de/common.json'),
    aiRename: () => import('./locales/de/aiRename.json'),
  },
  'pt-PT': {
    common: () => import('./locales/pt-PT/common.json'),
    aiRename: () => import('./locales/pt-PT/aiRename.json'),
  },
  'pt-BR': {
    common: () => import('./locales/pt-BR/common.json'),
    aiRename: () => import('./locales/pt-BR/aiRename.json'),
  },
  'id': {
    common: () => import('./locales/id/common.json'),
    aiRename: () => import('./locales/id/aiRename.json'),
  },
  'it': {
    common: () => import('./locales/it/common.json'),
    aiRename: () => import('./locales/it/aiRename.json'),
  },
  'zh-Hant-x-lzh': {
    common: () => import('./locales/zh-Hant-x-lzh/common.json'),
    aiRename: () => import('./locales/zh-Hant-x-lzh/aiRename.json'),
  },
  'zh-Hans-x-lzh': {
    common: () => import('./locales/zh-Hans-x-lzh/common.json'),
    aiRename: () => import('./locales/zh-Hans-x-lzh/aiRename.json'),
  },
};

const DEV_WRITE_BLOCKED: Partial<Record<SupportedLocale, string>> = {
  'zh-Hant-x-lzh': '開發之境，例以唯讀共用此機之 ChatGPT 登入，不得發起登入，亦不得改寫憑證。欲試 OAuth，唯執行：pnpm restart:desktop:remote -- --isolated-auth --isolated。指令碼驗明獨立沙箱後，自會開放寫入，毋須手設環境變數。',
  'zh-Hans-x-lzh': '开发之境，例以只读共用此机之 ChatGPT 登录，不得发起登录，亦不得改写凭证。欲试 OAuth，唯执行：pnpm restart:desktop:remote -- --isolated-auth --isolated。脚本验明独立沙箱后，自会开放写入，毋须手设环境变量。',
  en: 'Development builds use this computer’s ChatGPT sign-in read-only by default and cannot start OAuth or change its credentials. To test OAuth, run: pnpm restart:desktop:remote -- --isolated-auth --isolated. The restart script enables writes only after verifying the sandbox.',
  'zh-CN': '开发环境默认只读共享本机 ChatGPT 登录，不能发起登录或改写凭证。测试 OAuth 只能运行：pnpm restart:desktop:remote -- --isolated-auth --isolated。脚本验证独立沙箱后会自动开放写入，无需手动设置环境变量。',
  'zh-TW': '開發環境預設以唯讀方式共用本機 ChatGPT 登入，不能發起登入或改寫憑證。測試 OAuth 只能執行：pnpm restart:desktop:remote -- --isolated-auth --isolated。指令碼驗證獨立沙箱後會自動開放寫入，無需手動設定環境變數。',
  ja: '開発環境では、このコンピューターの ChatGPT ログインを既定で読み取り専用として共有するため、OAuth の開始や認証情報の変更はできません。OAuth をテストする場合は、pnpm restart:desktop:remote -- --isolated-auth --isolated を実行してください。スクリプトはサンドボックスを検証した後にのみ書き込みを許可します。環境変数を手動で設定する必要はありません。',
  ko: '개발 환경은 기본적으로 이 컴퓨터의 ChatGPT 로그인을 읽기 전용으로 공유하므로 OAuth를 시작하거나 자격 증명을 변경할 수 없습니다. OAuth를 테스트하려면 pnpm restart:desktop:remote -- --isolated-auth --isolated을 실행하세요. 스크립트가 샌드박스를 검증한 뒤에만 쓰기를 허용하므로 환경 변수를 직접 설정할 필요가 없습니다.',
  it: 'Le build di sviluppo usano l’accesso a ChatGPT di questo computer in sola lettura e non possono avviare OAuth né modificarne le credenziali. Per provare OAuth esegui: pnpm restart:desktop:remote -- --isolated-auth --isolated. Lo script di riavvio abilita la scrittura solo dopo aver verificato la sandbox isolata.',
};

function withLocaleOverrides(
  locale: string,
  namespace: string,
  bundle: Record<string, unknown>,
): Record<string, unknown> {
  const devWriteBlocked = DEV_WRITE_BLOCKED[locale as SupportedLocale];
  if (namespace !== 'common' || devWriteBlocked === undefined) return bundle;
  return {
    ...bundle,
    chatgptAuthRecovery: {
      ...(bundle.chatgptAuthRecovery as Record<string, unknown> | undefined),
      devWriteBlocked,
    },
  };
}

const lazyLocaleBackend: BackendModule = {
  type: 'backend',
  init() {},
  read(language, namespace, callback) {
    const load = withCloudLoader(language, namespace, LOCALE_LOADERS[language as LazyLocale]?.[namespace as Namespace]);
    if (!load) {
      callback(null, {});
      return;
    }
    load().then(
      (module) => callback(null, withLocaleOverrides(language, namespace, module.default) as ResourceKey),
      (error: unknown) => callback(error instanceof Error ? error : new Error(String(error)), false),
    );
  },
};

const initialize = () => {
  const ready = i18n
    .use(lazyLocaleBackend)
    .use(initReactI18next)
    .init({
      resources: {
        en: {
          common: withLocaleOverrides('en', 'common', withEnglishCloudStrings(enCommon)),
          aiRename: enAiRename,
        },
      },
      partialBundledLanguages: true,
      lng: getEffectiveLocale(),
      fallbackLng: {
        'zh-Hant-x-lzh': ['zh-TW', DEFAULT_LOCALE],
        'zh-Hans-x-lzh': ['zh-CN', DEFAULT_LOCALE],
        default: [DEFAULT_LOCALE],
      },
      defaultNS: 'common',
      ns: ['common', 'aiRename'],
      interpolation: {
        escapeValue: false,
        defaultVariables: {
          appName: BRAND_NAME,
          pronoun: '这位伙伴',
          reservedGhostIdPrefixes: GHOST_OFFICIAL_ID_PREFIX,
        },
      },
      parseMissingKeyHandler(key: string, defaultValue?: string) {
        if (
          (key.startsWith('ipcError.') || key.startsWith('chat.remoteError.')) &&
          key !== 'ipcError.INTERNAL'
        ) {
          const lng = i18n.resolvedLanguage || i18n.language;
          const fallback =
            i18n.getResource(lng, 'common', 'ipcError.INTERNAL') ??
            i18n.getResource('en', 'common', 'ipcError.INTERNAL');
          if (typeof fallback === 'string') return fallback;
        }
        return defaultValue ?? key;
      },
      returnNull: false,
    });
  installI18nHotPathCache(i18n);
  return ready;
};

const restoring = restoreStoredLocale();
export const i18nReady: Promise<void> = (restoring ? restoring.then(initialize) : initialize()).then(
  () => undefined,
  () => undefined,
);

const FORWARDED_REQUEST_COPY_FIELDS = ['sourcePresent', 'sourceMissing', 'userPrefix', 'agentPrefix'] as const;

function forwardedRequestCopyTable(): ForwardedRequestCopyTable {
  const table = {} as ForwardedRequestCopyTable;
  for (const locale of SUPPORTED_LOCALES) {
    const copy = {} as ForwardedRequestCopy;
    for (const field of FORWARDED_REQUEST_COPY_FIELDS) {
      const value = getCrossLocaleString(locale, `forwardedRequest.${field}`);
      if (value === undefined) throw new Error(`forwardedRequest.${field} missing in ${locale}`);
      copy[field] = value;
    }
    table[locale] = copy;
  }
  return table;
}

setForwardedRequestCopyTable(forwardedRequestCopyTable());

i18n.on('failedLoading', (lng: string, ns: string) => {
  log.warn('locale bundle failed to load; falling back to English', { lng, ns });
});

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('storage', (event) => {
    if (event.key === LOCALE_STORAGE_KEY && i18n.isInitialized) {
      void i18n.loadLanguages(getEffectiveLocale());
    }
  });
}

export { i18n };
export default i18n;
