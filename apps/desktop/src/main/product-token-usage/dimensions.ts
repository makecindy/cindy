export const HARNESS_RE = /^[a-z0-9][a-z0-9:._-]{0,119}$/;
export const PLUGIN_SOURCE_RE = /^plugin:[a-z0-9][a-z0-9._-]{0,80}$/;
export const MODEL_FAMILY_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const OTHER_PLUGIN = 'plugin:other';

export function normalizeHarness(raw?: string | null): string {
  return raw && HARNESS_RE.test(raw) ? raw : 'unknown';
}

const ACP_LEDGER_MODEL = 'acp-model:';

export function decodeAcpLedgerModel(model: string, harness: string): { model: string; family?: string } {
  if (PLUGIN_SOURCE_RE.test(harness) && model.startsWith(ACP_LEDGER_MODEL)) {
    try {
      const value: unknown = JSON.parse(model.slice(ACP_LEDGER_MODEL.length));
      if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' &&
          (value[1] === null || (typeof value[1] === 'string' && MODEL_FAMILY_RE.test(value[1])))) {
        return { model: value[0], family: value[1] ?? undefined };
      }
    } catch {
      return { model };
    }
  }
  return { model };
}
