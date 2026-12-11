import type { CompanionImportResult } from '@cindy/maker-shared/companion-import';
import { modernLocaleOf, resolveSystemLocale } from './locale';

export const BOT_CAPABILITY_ICONS = ['code', 'check', 'folder', 'file', 'target', 'list', 'layout', 'search', 'history',
  'chart', 'alert', 'layers', 'link', 'video'] as const;
export type BotCapabilityIcon = typeof BOT_CAPABILITY_ICONS[number];

export interface BotPackageIdentity { packageId: string; packageVersion: string; packageHash: string }
export interface BotPackageOpening {
  welcome: string; capabilities: string[]; onboardingSkill?: string;
  starterOptions?: string[];
}
export function botOpeningGreeting(welcome: string): string {
  const text = welcome.trim();
  return /^(.*[。.!！])\s*[^。.!！]*[?？]$/s.exec(text)?.[1] ?? text;
}
export interface BotMarketSkill { name: string; description: string }
export interface BotMarketReference { title: string; summary: string }
export interface BotMarketTool { id: string; purpose: string }
export interface BotMarketRoutine { name: string; summary: string; cron?: string }
export type BotMarketLocale = 'en' | 'ja' | 'ko' | 'zh-TW' | 'es' | 'fr' | 'de' | 'pt-PT' | 'pt-BR' | 'id';
export type BotMarketTranslations<T> = Record<'en' | 'ja' | 'ko' | 'zh-TW', T> & Partial<Record<BotMarketLocale, T>>;
export interface BotMarketCopy {
  name: string; description: string; welcome: string;
  bubble: string;
  capabilities: Array<{ icon: BotCapabilityIcon; label: string }>;
  skills: BotMarketSkill[];
  knowledge: BotMarketReference[];
  remembers: string[];
  routines: BotMarketRoutine[]; tools: BotMarketTool[];
  itemNames: Record<string, string>;
}
export interface BotMarketEntry extends BotPackageIdentity, BotMarketCopy {
  avatar: string; requiredInputs: string[];
  locales: BotMarketTranslations<BotMarketCopy>;
  installation?: CompanionImportResult;
}
export function botMarketLocale(language: string | undefined | null): 'zh-CN' | BotMarketLocale {
  return modernLocaleOf(resolveSystemLocale(language)) as 'zh-CN' | BotMarketLocale;
}
export function localizedBotMarketEntry(entry: BotMarketEntry, language: string | undefined | null): BotMarketEntry {
  const locale = botMarketLocale(language);
  if (locale === 'zh-CN') return entry;
  return { ...entry, ...(entry.locales[locale] ?? entry.locales.en) };
}
export interface BotMarketApi {
  list(): Promise<BotMarketEntry[]>;
  invite(input: BotPackageIdentity & { locale?: string }): Promise<CompanionImportResult>;
  status(requestId: string): Promise<CompanionImportResult | undefined>;
}
