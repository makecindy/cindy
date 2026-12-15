import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { check } from './package-checks.ts';

export async function startRefreshFixture(ttlMs: number, now = Date.now) {
  check(Number.isSafeInteger(ttlMs) && ttlMs > 0, 'invalid-access-lifetime');
  const membership = { id: 'fixture-r', kind: 'personal', role: 'owner', displayName: 'R', email: null, orgId: null, orgName: null };
  function issue() { return { accessToken: randomUUID(), refreshToken: randomUUID(), membership }; }
  let pair = issue(), expires = now() + ttlMs, mode: 'allow' | 'reject' | 'busy' | 'rate' = 'allow';
  let attempts = 0;
  const counts = { expiredReads: 0, rejected: 0, transient: 0, rotated: 0 };
  const server = createServer(async (req, res) => {
    function send(code: number, body: object) {
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    }
    if (req.url === '/sentinel' && req.method === 'GET') {
      if (req.headers.authorization !== 'Bearer ' + pair.accessToken) return send(403, {});
      if (now() < expires) return send(200, { owner: 'R' });
      counts.expiredReads++; return send(401, { code: 'ACCESS_TOKEN_EXPIRED' });
    }
    if (req.url !== '/api/auth/refresh' || req.method !== 'POST') return send(404, {});
    try {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 4096) return send(413, {});
      }
      if (JSON.parse(body).refreshToken !== pair.refreshToken) return send(403, { code: 'UNRELATED_SESSION' });
      attempts++;
      if (mode === 'reject') {
        counts.rejected++; return send(401, { error: { code: 'INVALID_REFRESH_TOKEN', message: 'Fixture expired' } });
      }
      if (mode !== 'allow') {
        counts.transient++; return send(mode === 'rate' ? 429 : 503, { error: { code: 'TEMPORARILY_UNAVAILABLE' } });
      }
      pair = issue(); expires = now() + ttlMs;
      counts.rotated++; send(200, pair);
    } catch { if (!res.headersSent) send(400, {}); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const addr = server.address(); check(addr && typeof addr !== 'string', 'listener-unavailable');
  return { url: 'http://127.0.0.1:' + addr.port, counts, initial: pair, refreshCount: () => attempts,
    setMode(value: typeof mode) { mode = value; },
    reset() { mode = 'allow'; pair = issue(); expires = now() + ttlMs; return pair; },
    close() { return new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve())); } };
}
