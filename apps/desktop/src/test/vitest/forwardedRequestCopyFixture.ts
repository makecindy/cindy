/**
 * Test-only receipt wording, read at runtime so the catalogs' literal types stay out of typecheck.
 * Production installs the same table from the catalogs its process already loads.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  setForwardedRequestCopyTable,
  type ForwardedRequestCopy,
  type ForwardedRequestCopyTable,
} from '../../shared/forwardedRequest';
import { SUPPORTED_LOCALES, type SupportedLocale } from '../../shared/locale';

const LOCALES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../renderer/i18n/locales');

export function readBundledForwardedRequestCopy(locale: SupportedLocale): ForwardedRequestCopy {
  const file = path.join(LOCALES_DIR, locale, 'common.json');
  const common = JSON.parse(readFileSync(file, 'utf8')) as { forwardedRequest?: ForwardedRequestCopy };
  if (!common.forwardedRequest) throw new Error(`forwardedRequest copy missing in ${file}`);
  return common.forwardedRequest;
}

export function bundledForwardedRequestCopyTable(): ForwardedRequestCopyTable {
  return Object.fromEntries(
    SUPPORTED_LOCALES.map(locale => [locale, readBundledForwardedRequestCopy(locale)]),
  ) as ForwardedRequestCopyTable;
}

export function installBundledForwardedRequestCopyTable(): ForwardedRequestCopyTable {
  const table = bundledForwardedRequestCopyTable();
  setForwardedRequestCopyTable(table);
  return table;
}
