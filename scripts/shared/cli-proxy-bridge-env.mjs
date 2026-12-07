/**
 * 清理旧 Cindy 进程经子进程或常驻终端（如 Ghostty / Terminal.app）泄漏的临时
 * `cli-proxy-bridge` 环境变量。与 `@cindy/anthropic-compat-proxy` 保持同一口径：
 * 只有当 `CINDY_CLI_PROXY_BRIDGE_URL` 为 `http://127.0.0.1:<port>` 时，才移除值与其
 * 一致的 `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`（大小写不敏感）以及标记键本身；
 * 用户配置的外部或本地代理以及 `NO_PROXY` 一律原样保留。
 */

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

/** 原地剥离继承自旧 Cindy 的 cli-proxy-bridge 代理环境变量，返回被删键名列表。 */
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

/** 返回去掉继承 cli-proxy-bridge 代理环境变量后的浅拷贝，不修改入参。 */
export function withoutInheritedCliProxyBridgeEnv(env = process.env) {
  const copy = { ...(env ?? {}) };
  stripInheritedCliProxyBridgeEnv(copy);
  return copy;
}

/**
 * macOS 常驻终端（Terminal.app / Ghostty）标签页启动前缀：
 * 即使启动器自身环境干净，常驻终端进程内部仍可能残留旧 Cindy 注入的临时桥变量。
 * 本片段零 eval、兼容 zsh/bash/sh，且在 `set -e` / `set -u` 下恒返回 0。
 */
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
