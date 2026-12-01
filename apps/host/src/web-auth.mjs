import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import net from 'node:net';

const MIN_WEB_PASSWORD_LENGTH = 8;
const PASSWORD_RATE_WINDOW_MS = 60_000;
const PASSWORD_MAX_FAILURES = 10;

function hashSecret(value) {
  return createHash('sha256').update(value).digest();
}

/** Browser access is granted after a bearer-authenticated pairing or, when
 * explicitly enabled by the operator, a verified web password.
 * Codes are single-use; session cookies are unrelated to the profile API token.
 */
export function createWebAuth({ now = Date.now, passcode = '' } = {}) {
  const codes = new Map();
  const sessions = new Map();
  const revocations = new Set();
  const sessionRevocations = new Set();
  const passwordFailures = new Map();
  const configuredPasscode = typeof passcode === 'string' && passcode.length > 0 ? passcode : null;
  const expectedPasswordHash = configuredPasscode ? hashSecret(configuredPasscode) : null;
  const callerId = token => `web:${createHash('sha256').update(token).digest('hex')}`;
  function revokeSession(token) {
    if (!sessions.delete(token)) return;
    for (const listener of sessionRevocations) listener(callerId(token));
  }
  function prune() {
    const current = now();
    for (const [key, expires] of codes) if (expires <= current) codes.delete(key);
    for (const [key, expires] of sessions) if (expires <= current) revokeSession(key);
    for (const [key, entry] of passwordFailures) if (entry.resetAt <= current) passwordFailures.delete(key);
  }
  function issueSession() {
    const session = randomBytes(32).toString('base64url');
    sessions.set(session, now() + 12 * 60 * 60_000);
    return session;
  }
  return {
    hasPassword() {
      return expectedPasswordHash !== null;
    },
    pair() {
      prune();
      if (codes.size >= 32) throw new Error('too many pending browser connections');
      const code = randomBytes(32).toString('base64url');
      codes.set(code, now() + 60_000);
      return code;
    },
    exchange(code) {
      prune();
      if (typeof code !== 'string' || !codes.delete(code)) return null;
      return issueSession();
    },
    authenticatePassword(candidate, clientKey = 'default') {
      prune();
      if (!expectedPasswordHash) return { ok: false, reason: 'password_disabled' };
      const key = String(clientKey || 'default');
      const current = now();
      const record = passwordFailures.get(key);
      if (record && record.count >= PASSWORD_MAX_FAILURES && record.resetAt > current) {
        return { ok: false, reason: 'rate_limited' };
      }
      const matched = typeof candidate === 'string'
        && candidate.length > 0
        && timingSafeEqual(hashSecret(candidate), expectedPasswordHash);
      if (!matched) {
        const nextCount = record && record.resetAt > current ? record.count + 1 : 1;
        const resetAt = record && record.resetAt > current ? record.resetAt : current + PASSWORD_RATE_WINDOW_MS;
        passwordFailures.set(key, { count: nextCount, resetAt });
        return { ok: false, reason: 'invalid_password' };
      }
      passwordFailures.delete(key);
      return { ok: true, session: issueSession() };
    },
    accepts(cookie) {
      prune();
      const match = /(?:^|;\s*)cindy_host_web=([^;]+)/.exec(cookie ?? '');
      if (!match) return false;
      return sessions.has(match[1]);
    },
    caller(cookie) {
      prune();
      const match = /(?:^|;\s*)cindy_host_web=([^;]+)/.exec(cookie ?? '');
      return match && sessions.has(match[1]) ? callerId(match[1]) : null;
    },
    onRevoke(listener) { revocations.add(listener); return () => revocations.delete(listener); },
    onSessionRevoke(listener) { sessionRevocations.add(listener); return () => sessionRevocations.delete(listener); },
    clear() { codes.clear(); passwordFailures.clear(); for (const token of sessions.keys()) revokeSession(token); for (const listener of revocations) listener(); },
  };
}

function isLanHttpHost(hostname) {
  const bare = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  return net.isIP(bare) !== 0 || bare.endsWith('.local');
}

/** An untrusted Host header must never turn loopback into a DNS-rebinding API. */
export function isLoopbackRequest(request, { allowedOrigins = [], allowLanHttp = false } = {}) {
  try {
    const rawHost = request.headers.host;
    if (typeof rawHost !== 'string' || !rawHost) return false;
    const httpHost = new URL(`http://${rawHost}`);
    if (httpHost.pathname !== '/' || httpHost.username || httpHost.password || httpHost.search || httpHost.hash) {
      return false;
    }
    const httpsHost = new URL(`https://${rawHost}`);
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(httpHost.hostname);
    const trustedProxy = allowedOrigins.includes(httpsHost.origin);
    const trustedLan = allowLanHttp && isLanHttpHost(httpHost.hostname);
    if (!loopback && !trustedProxy && !trustedLan) return false;
    const origin = request.headers.origin;
    if (!origin) return true;
    if ((loopback || trustedLan) && origin === httpHost.origin) return true;
    if (trustedProxy && origin === httpsHost.origin) return true;
    return false;
  } catch { return false; }
}

/** Validate optional web login password from env. Empty disables password login. */
export function readWebPassword(value = process.env.CINDY_HOST_WEB_PASSWORD ?? '') {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.length < MIN_WEB_PASSWORD_LENGTH) {
    throw new Error(`CINDY_HOST_WEB_PASSWORD must be at least ${MIN_WEB_PASSWORD_LENGTH} characters`);
  }
  return trimmed;
}

/**
 * Validate optional bind address. Non-loopback requires a web password or trusted HTTPS origin.
 * @param {string} [value]
 * @param {{ webPassword?: string, allowedOrigins?: readonly string[] }} [options]
 */
export function readHostBindAddress(
  value = process.env.CINDY_HOST_BIND ?? '',
  { webPassword = '', allowedOrigins = [] } = {},
) {
  const host = value.trim() || '127.0.0.1';
  const loopback = host === '127.0.0.1' || host === '::1' || host === 'localhost';
  if (!loopback && net.isIP(host) === 0) {
    throw new Error('CINDY_HOST_BIND must be an IP address or localhost');
  }
  if (!loopback && !webPassword && allowedOrigins.length === 0) {
    throw new Error('CINDY_HOST_BIND on a non-loopback address requires CINDY_HOST_WEB_PASSWORD (min 8 chars)');
  }
  return { host, isLanBind: !loopback };
}

/** Comma-separated exact HTTPS origins for a TLS reverse proxy in front of the loopback Host. */
export function readAllowedWebOrigins(value = process.env.CINDY_HOST_ALLOW_ORIGINS ?? '') {
  const origins = value.split(',').map(value => value.trim()).filter(Boolean);
  for (const value of origins) {
    let origin;
    try { origin = new URL(value); } catch { throw new Error('CINDY_HOST_ALLOW_ORIGINS must contain exact HTTPS origins'); }
    if (origin.protocol !== 'https:' || origin.origin !== value || origin.username || origin.password || origin.hostname.includes('*')) {
      throw new Error('CINDY_HOST_ALLOW_ORIGINS must contain exact HTTPS origins');
    }
  }
  return [...new Set(origins)];
}

export const CONNECT_PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cindy Host</title><meta name="color-scheme" content="light dark"></head><body><main><h1>Cindy Host</h1><p id="status">Open this page using pnpm host:open on the Host computer.</p><script src="/connect.js"></script></main></body></html>`;

export const CONNECT_PASSWORD_PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cindy Host</title><meta name="color-scheme" content="light dark"><style>body{font-family:system-ui,-apple-system,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px;box-sizing:border-box}main{width:100%;max-width:360px;padding:24px;border-radius:14px;border:1px solid color-mix(in srgb,CanvasText 15%,transparent)}h1{margin:0 0 8px;font-size:20px}p{margin:0 0 16px;font-size:14px;opacity:.8;line-height:1.5}form{display:flex;flex-direction:column;gap:12px}input{font:inherit;padding:10px 12px;border-radius:8px;border:1px solid color-mix(in srgb,CanvasText 24%,transparent);background:Canvas;color:CanvasText}button{font:inherit;font-weight:600;padding:10px 14px;border-radius:8px;border:0;cursor:pointer;background:CanvasText;color:Canvas}button:disabled{opacity:.5;cursor:default}#error{color:#dc2626;font-size:13px;min-height:1.2em;margin:4px 0 0}</style></head><body><main><h1>Cindy Host</h1><p id="status">Enter the access password shown when starting Cindy Host.</p><form id="login-form"><input id="password" type="password" autocomplete="current-password" placeholder="Access password" required><button id="submit" type="submit">Connect</button></form><p id="error" role="alert"></p><script src="/connect.js"></script></main></body></html>`;

export const CONNECT_SCRIPT = `(() => {
  const status = document.getElementById('status');
  const form = document.getElementById('login-form');
  const input = document.getElementById('password');
  const submit = document.getElementById('submit');
  const errorEl = document.getElementById('error');
  const zh = navigator.language.startsWith('zh');
  const notifyPaired = () => {
    if (typeof BroadcastChannel !== 'undefined') {
      const notice = new BroadcastChannel('cindy-host-pairing');
      notice.postMessage('paired'); notice.close();
    }
    location.replace('/');
  };
  if (form && input && submit) {
    if (zh) {
      status.textContent = '请输入启动 Cindy Host 时设置或显示的访问密码。';
      input.placeholder = '访问密码';
      submit.textContent = '连接';
    }
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      errorEl.textContent = '';
      submit.disabled = true;
      try {
        const response = await fetch('/web/session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ passcode: input.value }),
          credentials: 'same-origin',
        });
        if (response.ok) { notifyPaired(); return; }
        const body = await response.json().catch(() => ({}));
        if (response.status === 429 || body.error === 'rate_limited') {
          errorEl.textContent = zh ? '尝试次数过多，请 1 分钟后再试。' : 'Too many attempts. Try again in a minute.';
        } else {
          errorEl.textContent = zh ? '密码不正确，请重试。' : 'Incorrect password. Try again.';
        }
        input.select();
      } catch {
        errorEl.textContent = zh ? '服务暂不可用，请检查 Host 是否正在运行。' : 'Service unavailable. Check that Cindy Host is running.';
      } finally {
        submit.disabled = false;
      }
    });
  }
  const code = new URLSearchParams(location.hash.slice(1)).get('pair');
  history.replaceState(null, '', location.pathname);
  if (!code) {
    if (!form && zh) status.textContent = '请在运行 Host 的电脑上执行 pnpm host:open，打开已授权的浏览器入口。';
    return;
  }
  status.textContent = zh ? '正在连接…' : 'Connecting…';
  fetch('/web/session', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({code}), credentials:'same-origin'})
    .then(response => {
      if (!response.ok) throw new Error();
      notifyPaired();
    })
    .catch(() => { status.textContent = zh ? '连接链接已失效或服务不可用。请重新执行 pnpm host:open。' : 'The connection link expired or the service is unavailable. Run pnpm host:open again.'; });
})();`;
