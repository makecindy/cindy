import type { SupportedLocale } from '../../../src/shared/locale';
export type UiPageTheme = 'light' | 'dark';

export interface UiPageContext {
  page: string;
  case: string;
  theme: UiPageTheme;
  locale: SupportedLocale;
  platform: 'darwin' | 'win32' | 'linux';
  platformExplicit?: boolean;
  viewport: { width: number; height: number };
  data: Record<string, unknown>;
  storage?: Record<string, string>;
}

export interface UiPageRuntime {
  ctx: UiPageContext;
  hostMissing: string[];
  mutations: string[];
  missingTranslations: string[];
  ready: boolean;
  emit?: (name: string, payload: unknown) => number;
  t?: (key: string, options?: Record<string, unknown>) => string;
  isTranslationKey?: (text: string) => boolean;
  cases?: string[];
}
