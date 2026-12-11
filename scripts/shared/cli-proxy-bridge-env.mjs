export const CINDY_CLI_PROXY_BRIDGE_ENV_KEY = 'CINDY_CLI_PROXY_BRIDGE_URL';

const BRIDGE_STRIPPABLE_PROXY_KEYS = new Set(['https_proxy', 'http_proxy', 'all_proxy']);

function normalizeLoopbackBridgeUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || !parsed.port) return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    if (parsed.pathname !== '' && parsed.pathname !== '/') return null;
    return `http://127.0.0.1:${parsed.port}`;
  } catch {
    return null;
  }
}

function readCliProxyBridgeUrl(env) {
  if (!env || typeof env !== 'object') return null;
  const direct = normalizeLoopbackBridgeUrl(env[CINDY_CLI_PROXY_BRIDGE_ENV_KEY]);
  if (direct) return direct;
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === CINDY_CLI_PROXY_BRIDGE_ENV_KEY) {
      const normalized = normalizeLoopbackBridgeUrl(env[key]);
      if (normalized) return normalized;
    }
  }
  return null;
}

export function stripInheritedCliProxyBridgeEnv(env = process.env) {
  if (!env || typeof env !== 'object') return [];
  const bridgeUrl = readCliProxyBridgeUrl(env);
  const stripped = [];
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === CINDY_CLI_PROXY_BRIDGE_ENV_KEY) {
      if (env[key] !== undefined) {
        delete env[key];
        stripped.push(key);
      }
      continue;
    }
    if (
      bridgeUrl
      && BRIDGE_STRIPPABLE_PROXY_KEYS.has(key.toLowerCase())
      && normalizeLoopbackBridgeUrl(env[key]) === bridgeUrl
    ) {
      delete env[key];
      stripped.push(key);
    }
  }
  return stripped;
}

export function withoutInheritedCliProxyBridgeEnv(env = process.env) {
  const copy = { ...(env ?? {}) };
  stripInheritedCliProxyBridgeEnv(copy);
  return copy;
}

export function posixUnsetInheritedCliProxyBridgeSnippet() {
  return [
    'if [ -n "${CINDY_CLI_PROXY_BRIDGE_URL:-}" ]; then',
    '_cindy_b="${CINDY_CLI_PROXY_BRIDGE_URL%/}";',
    'case "$_cindy_b" in',
    'http://127.0.0.1:*[!0-9]*|http://127.0.0.1:) ;;',
    'http://127.0.0.1:[0-9]*)',
    'case "${HTTPS_PROXY:-}" in "$_cindy_b"|"$_cindy_b/") unset HTTPS_PROXY ;; esac;',
    'case "${https_proxy:-}" in "$_cindy_b"|"$_cindy_b/") unset https_proxy ;; esac;',
    'case "${HTTP_PROXY:-}" in "$_cindy_b"|"$_cindy_b/") unset HTTP_PROXY ;; esac;',
    'case "${http_proxy:-}" in "$_cindy_b"|"$_cindy_b/") unset http_proxy ;; esac;',
    'case "${ALL_PROXY:-}" in "$_cindy_b"|"$_cindy_b/") unset ALL_PROXY ;; esac;',
    'case "${all_proxy:-}" in "$_cindy_b"|"$_cindy_b/") unset all_proxy ;; esac',
    ';;',
    'esac;',
    'unset CINDY_CLI_PROXY_BRIDGE_URL _cindy_b;',
    'fi; ',
  ].join(' ');
}
