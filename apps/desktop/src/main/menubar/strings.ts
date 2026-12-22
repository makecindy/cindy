import type { SupportedLocale } from '../../shared/locale.js';
import type { MenubarStrings } from '../../shared/menubarQuota.js';
import type { MenubarTranslate } from './snapshot.js';

export type MenubarRawLookup = (key: string) => string | null;

const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/;

export function fillTemplate(template: string, vars?: Record<string, string | number>): string {
  if (!vars) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match,
  );
}

export function createMenubarTranslate(locale: SupportedLocale, raw: MenubarRawLookup): MenubarTranslate {
  const plurals = new Intl.PluralRules(locale);
  return (key, vars) => {
    const full = `menubar.${key}`;
    let template: string | null = null;
    const count = vars?.count;
    if (typeof count === 'number') {
      template = raw(`${full}_${plurals.select(count)}`) ?? raw(`${full}_other`);
    }
    template ??= raw(full) ?? raw(`${full}_other`) ?? full;
    return fillTemplate(template, vars);
  };
}

export function buildMenubarUiStrings(
  keys: readonly string[],
  raw: MenubarRawLookup,
  locale: SupportedLocale,
): MenubarStrings {
  const hasOne = new Intl.PluralRules(locale).resolvedOptions().pluralCategories.includes('one');
  const strings: MenubarStrings = {};
  const auxiliaryLabel = raw('usageHistory.auxiliary.label');
  if (auxiliaryLabel !== null) strings['harness.auxiliary'] = auxiliaryLabel;
  const families = new Set<string>();
  for (const key of keys) {
    const match = key.match(PLURAL_SUFFIX);
    if (match) {
      families.add(key.slice(0, -match[0].length));
      continue;
    }
    const value = raw(`menubar.ui.${key}`);
    if (value !== null) strings[key] = value;
  }
  for (const family of families) {
    const other = raw(`menubar.ui.${family}_other`);
    const one = (hasOne ? raw(`menubar.ui.${family}_one`) : null) ?? other;
    if (other !== null) {
      strings[`${family}_other`] = other;
      strings[family] = other;
    }
    if (one !== null) strings[`${family}_one`] = one;
  }
  return strings;
}
