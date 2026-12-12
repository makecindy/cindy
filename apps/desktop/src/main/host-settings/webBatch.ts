import { SETTINGS_WEB_MAX_BYTES, settingsWebReadResultSchema, type SettingsWebCommand, type SettingsWebReadResult } from '../../shared/settingsWeb.js';
import { withSharedSettingsModelCatalog } from './catalogScope.js';

type Domains = Extract<SettingsWebCommand, { kind: 'readBatch' }>['domains'];

export function readSettingsBatch(domains: Domains, read: (domain: Domains[number]) => Promise<unknown>, assertCurrent: () => void) {
  return withSharedSettingsModelCatalog(() => readBatch(domains, read, assertCurrent));
}
async function readBatch(domains: Domains, read: (domain: Domains[number]) => Promise<unknown>, assertCurrent: () => void) {
  const entries: Array<{ domain: Domains[number]; result: SettingsWebReadResult }> = [];
  const started = Date.now();
  const response = (remainingDomains: Domains) => ({ ok: true as const, entries, remainingDomains });
  const fits = (remaining: Domains) => Buffer.byteLength(JSON.stringify(response(remaining)), 'utf8') <= SETTINGS_WEB_MAX_BYTES - 512;
  for (const [index, domain] of domains.entries()) {
    assertCurrent();
    if (entries.length && Date.now() - started >= 5_000) return response(domains.slice(index));
    let result: SettingsWebReadResult;
    try { result = settingsWebReadResultSchema.parse(await read(domain)); }
    catch { result = { ok: false, code: 'SETTINGS_REQUEST_FAILED' }; }
    assertCurrent();
    if (result.ok && result.settings.domain !== domain) result = { ok: false, code: 'SETTINGS_REQUEST_FAILED' };
    entries.push({ domain, result });
    const remaining = domains.slice(index + 1);
    if (!fits(remaining)) {
      entries.pop();
      if (entries.length) return response(domains.slice(index));
      entries.push({ domain, result: { ok: false, code: 'SETTINGS_RESPONSE_TOO_LARGE' } });
    }
  }
  return response([]);
}
