import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { glob } from 'node:fs/promises';
import { mergeCloudStrings } from '../i18n/cloudStrings';

const RENDERER = resolve(__dirname, '..');
const LOCALES_DIR = resolve(RENDERER, 'i18n', 'locales');

const PLURAL_SUFFIXES = ['_zero', '_one', '_two', '_few', '_many', '_other'] as const;

const KNOWN_MISSING: ReadonlySet<string> = new Set([
]);

function loadLocales(): Record<string, unknown>[] {
  const dirs = readdirSync(LOCALES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
  return dirs.map((d) => {
    const common = JSON.parse(readFileSync(resolve(LOCALES_DIR, d, 'common.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    const cloud = resolve(LOCALES_DIR, d, 'cloud.json');
    return existsSync(cloud)
      ? mergeCloudStrings(common, JSON.parse(readFileSync(cloud, 'utf8')) as Record<string, unknown>)
      : common;
  });
}

function localeNames(): string[] {
  return readdirSync(LOCALES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
}

function present(tree: Record<string, unknown>, key: string): boolean {
  const parts = key.split('.');
  let cur: unknown = tree;
  for (const p of parts) {
    if (cur && typeof cur === 'object' && p in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[p];
    } else {
      const parent = parts.slice(0, -1);
      const leaf = parts[parts.length - 1];
      let pc: unknown = tree;
      for (const pp of parent) {
        if (pc && typeof pc === 'object' && pp in (pc as Record<string, unknown>)) {
          pc = (pc as Record<string, unknown>)[pp];
        } else {
          return false;
        }
      }
      if (pc && typeof pc === 'object') {
        return PLURAL_SUFFIXES.some((suf) => leaf + suf in (pc as Record<string, unknown>));
      }
      return false;
    }
  }
  return cur !== undefined;
}

interface Scan {
  used: Set<string>;
  withDefault: Set<string>;
  templateCount: number;
}

const STATIC_KEY_RE = /\bt\(\s*['"]([A-Za-z0-9_][A-Za-z0-9_.]*)['"]\s*(?=[,)])/g;

function scanText(txt: string): Scan {
  const used = new Set<string>();
  const withDefault = new Set<string>();
  let templateCount = 0;

  const posDefaultRe = /\bt\(\s*['"]([A-Za-z0-9_][A-Za-z0-9_.]*)['"]\s*,\s*['"]/g;
  const optDefaultRe = /\bt\(\s*['"]([A-Za-z0-9_][A-Za-z0-9_.]*)['"]\s*,\s*\{[^}]*defaultValue/g;
  const templateRe = /\bt\(\s*`/g;

  for (const m of txt.matchAll(STATIC_KEY_RE)) used.add(m[1]);
  for (const m of txt.matchAll(posDefaultRe)) withDefault.add(m[1]);
  for (const m of txt.matchAll(optDefaultRe)) withDefault.add(m[1]);
  templateCount += [...txt.matchAll(templateRe)].length;
  return { used, withDefault, templateCount };
}

async function scanSource(): Promise<Scan> {
  const result: Scan = { used: new Set(), withDefault: new Set(), templateCount: 0 };
  for await (const entry of glob('**/*.{ts,tsx}', { cwd: RENDERER })) {
    if (entry.includes('__tests__') || entry.startsWith('i18n/')) continue;
    const scan = scanText(readFileSync(resolve(RENDERER, entry), 'utf8'));
    for (const key of scan.used) result.used.add(key);
    for (const key of scan.withDefault) result.withDefault.add(key);
    result.templateCount += scan.templateCount;
  }
  return result;
}

describe('static translation key scanner', () => {
  it('does not treat a dynamic concatenation prefix as a complete key', () => {
    const scan = scanText(`
      t('cindyMake.code.phases.' + phase);
      t("settings.cindyMake.tasks." + action + 'Confirm', { count });
      t('settings.cindyMake.tasks.status.'
        + statusOf(selected, taskAction));
      t('cindyMake.source.errors.' + code, 'Fallback');
      t('cindyMakeDoctor.checks.' + check.id, { defaultValue: 'Fallback' });
    `);
    expect([...scan.used]).toEqual([]);
    expect([...scan.withDefault]).toEqual([]);
  });

  it('retains complete static keys, options and inline defaults', () => {
    const scan = scanText(`
      t('missing.key');
      t("plural.key", { count });
      t('positional.key', 'Fallback');
      t('options.key', { count, defaultValue: 'Fallback' });
    `);
    expect([...scan.used]).toEqual([
      'missing.key', 'plural.key', 'positional.key', 'options.key',
    ]);
    expect([...scan.withDefault]).toEqual(['positional.key', 'options.key']);
    expect(present({}, 'missing.key')).toBe(false);
  });
});

describe('i18n completeness (static keys present in all locales)', () => {
  it('checks complete literal keys without treating dynamic prefixes as keys', () => {
    const source = `t('static.key'); t("static.options", { count: 2 });
      t('dynamic.' + phase); t('multiline.'
 + status);`;
    expect([...source.matchAll(STATIC_KEY_RE)].map(match => match[1]))
      .toEqual(['static.key', 'static.options']);
  });

  it('every static t() key (no inline default) exists in all supported locales', async () => {
    const locales = localeNames();
    const trees = loadLocales();
    expect(locales.length).toBeGreaterThanOrEqual(5);

    const { used, withDefault, templateCount } = await scanSource();

    const required = [...used].filter((k) => !withDefault.has(k) && !KNOWN_MISSING.has(k));

    const failures: string[] = [];
    for (const key of required) {
      const missingIn = locales.filter((_, i) => !present(trees[i], key));
      if (missingIn.length > 0) failures.push(`${key} → missing in [${missingIn.join(', ')}]`);
    }

    if (failures.length > 0) {
      console.error(
        `i18n gaps (${failures.length}); scanned ${used.size} static keys, ` +
          `${withDefault.size} with inline default skipped, ${templateCount} template t(\`...\`) sites unresolved:\n` +
          failures.join('\n'),
      );
    }
    expect(failures).toEqual([]);
  });

  it('KNOWN_MISSING stays minimal and only holds genuinely-absent keys (no stale entries)', async () => {
    const trees = loadLocales();
    const stale = [...KNOWN_MISSING].filter((k) => trees.every((t) => present(t, k)));
    expect(stale).toEqual([]);
  });
});
