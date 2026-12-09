import assert from 'node:assert/strict';
export const scenarios = ['modern', 'legacy404', 'legacy405', 'defaults400', 'defaults405', 'defaults200',
  'defaults403', 'catalog403', 'legacy403', 'detail403', 'legacy401', 'guest'];
export const row = (n: number) => ({ id: 'c' + String(n).padStart(24, '0'), ghostId: 'model-' + n, name: '候选 ' + n,
  namespace: null, description: null, author: 'Cindy', publisherKind: n % 100 === 0 ? 'official' : 'personal',
  scope: 'public', organizationId: null, defaultInstall: false,
  currentRelease: { id: 'release-' + n, sha256: 'a'.repeat(64), sizeBytes: 10, version: '1.0.0',
    publishedAt: '2026-07-23T00:00:00.000Z' } });
export const rows = Array.from({ length: 101 }, (_, i) => row(i));
export const official = [rows[0], rows[100]];
const envelope = { schemaVersion: 2, currentOrganization: null, nextCursor: null };
const declined = (status: number) => Response.json({ error: { code: status === 401 ? 'UNAUTHORIZED' : 'INVALID_PARAMS' } }, { status });

export function market(scenario: string, details = official, onDetail?: (item: ReturnType<typeof row>, signal?: AbortSignal | null) => Promise<void>) {
  const calls: (string | null)[][] = [];
  let token = scenario === 'guest' ? null : 'synthetic';
  let refreshes = 0;
  const auth = { getAccessToken: () => token,
    refresh: async () => { refreshes++; token = 'renewed'; return true; },
    invalidateSession: async () => assert.fail('Market read invalidated the session') };
  const fetch: typeof globalThis.fetch = async (url, init = {}) => {
    const { pathname, search, searchParams } = new URL(url instanceof Request ? url.url : url);
    const headers = new Headers(init.headers);
    assert.equal(init.method, 'GET');
    calls.push([pathname + search, headers.get('accept-language'), headers.get('authorization'),
      headers.get('x-cindy-version'), headers.get('x-cindy-plugin-migrations')]);
    if (pathname.endsWith('/catalog')) {
      if (scenario.startsWith('defaults')) return declined(400);
      if (scenario.startsWith('legacy') || scenario === 'guest') return declined(scenario === 'legacy405' ? 405 : 404);
      if (scenario === 'catalog403') return declined(403);
      return Response.json({ ...envelope, plugins: scenario === 'mixedVersion' && headers.get('x-cindy-version') === '1.0.0' ? [] : details, counts: null, filterApplied: 'official-model-engines' });
    }
    if (pathname.endsWith('/defaults')) {
      if (scenario === 'defaults200') return Response.json({ ...envelope, plugins: [] });
      return declined(Number(scenario.slice(8)));
    }
    if (pathname === '/api/plugins') {
      if (scenario === 'legacy403') return declined(403);
      if (scenario === 'legacy401' && token !== 'renewed') return declined(401);
      const more = searchParams.has('cursor');
      return Response.json({ ...envelope, plugins: more ? [rows[0], rows[100]] : rows.slice(0, 100),
        nextCursor: more ? null : 'more', removals: [] });
    }
    const item = details.find(plugin => pathname === '/api/plugins/' + plugin.id);
    assert.ok(item, 'Unexpected market route ' + pathname);
    await onDetail?.(item, init.signal);
    if (scenario === 'detail403') return declined(403);
    const manifest = { namespace: null, schemaVersion: 3, minCindyVersion: '0.1.61', id: item.ghostId, name: item.name,
      version: '1.0.0', kind: 'chip', entry: 'main.js', notify: true, author: 'Cindy',
      ...(item !== rows[0] ? { node: { entry: 'worker.js', protocol: 'json-rpc-stdio', entries: ['engine.js'] },
        harnesses: [{ id: 'engine', name: 'Engine', protocol: 'acp', entry: 'engine.js' }] } : {}) };
    return Response.json({ schemaVersion: 2, plugin: { ...item, currentRelease: { ...item.currentRelease, manifest } } });
  };
  return { calls, auth, fetch, refreshes: () => refreshes };
}
