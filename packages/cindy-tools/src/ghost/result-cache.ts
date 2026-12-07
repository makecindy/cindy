import { randomUUID } from 'node:crypto';
import { eligible, page, preview, type Json, type ResultQuery } from './result-preview.js';

export interface ResultAuthority {
  session: string;
  scope: string;
  plugin: string;
  current: () => boolean;
}
const unavailable = () => ({ ok: false, errorCode: 'RESULT_UNAVAILABLE' as const });
const ttl = 300_000;
export class GhostResultCache {
  private readonly entries = new Map<string, { authority: ResultAuthority; json: string; bytes: number; expires: number; timer: NodeJS.Timeout }>();

  retain(value: unknown, authority: ResultAuthority): unknown {
    try {
      const json = JSON.stringify(value);
      if (!json || json.length <= 4096 || json.length > 262144) return value;
      const bytes = Buffer.byteLength(json);
      if (bytes <= 16384 || bytes > 262144) return value;
      let sessionBytes = bytes, total = bytes, slots = 1;
      for (const [id, entry] of this.entries) {
        if (Date.now() >= entry.expires) { this.drop(id); continue; }
        total += entry.bytes;
        if (entry.authority.session !== authority.session) continue;
        sessionBytes += entry.bytes;
        if (entry.authority.scope === authority.scope && entry.authority.plugin === authority.plugin) slots++;
      }
      if (slots > 4 || sessionBytes > 524288 || total > 8388608) return value;
      const root: Json = JSON.parse(json);
      if (!eligible(root)) return value;
      const id = randomUUID();
      const timer = setTimeout(() => this.drop(id), ttl);
      timer.unref();
      this.entries.set(id, { json, bytes, authority, expires: Date.now() + ttl, timer });
      let delivered = false;
      try {
        const result = preview(id, root);
        if (!result) return value;
        const length = Buffer.byteLength(JSON.stringify(result));
        if (length > 12288 || length * 100 > bytes * 65 || !authority.current()) return value;
        delivered = true;
        return result;
      } finally {
        if (!delivered) this.drop(id);
      }
    } catch { return value; }
  }

  private drop(id: string) {
    const entry = this.entries.get(id);
    if (entry) clearTimeout(entry.timer);
    this.entries.delete(id);
  }

  read(query: ResultQuery, scope?: string) {
    const entry = this.entries.get(query.id);
    if (!scope || !entry || entry.authority.scope !== scope) return unavailable();
    try {
      if (Date.now() >= entry.expires || !entry.authority.current()) { this.drop(query.id); return unavailable(); }
      return page(JSON.parse(entry.json), query) ?? unavailable();
    } catch { this.drop(query.id); return unavailable(); }
  }
}
