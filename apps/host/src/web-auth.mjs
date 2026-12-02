import { createHash, randomBytes } from 'node:crypto';

export const PUBLIC_WEB_COOKIE = '__Host-cindy_host_web';
export const WEB_SESSION_SECONDS = 12 * 60 * 60;

export function createWebAuth({ now = Date.now } = {}) {
  const codes = new Map();
  const sessions = new Map();
  const revocations = new Set();
  const sessionRevocations = new Set();
  let generation = 0;
  const callerId = token => `web:${createHash('sha256').update(token).digest('hex')}`;
  function revokeSession(token) {
    const session = sessions.get(token);
    if (!session) return;
    sessions.delete(token);
    clearTimeout(session.timer);
    for (const listener of sessionRevocations) listener(callerId(token));
  }
  function prune() {
    for (const [key, expires] of codes) if (expires <= now()) codes.delete(key);
    for (const [key, session] of sessions) if (session.expires <= now()) revokeSession(key);
  }
  function issue(scope) {
    const token = randomBytes(32).toString('base64url');
    const lifetime = WEB_SESSION_SECONDS * 1000;
    const timer = scope && setTimeout(() => revokeSession(token), lifetime).unref();
    sessions.set(token, { scope, expires: now() + lifetime, timer });
    return token;
  }
  function findToken(cookie, scope) {
    prune();
    const prefix = (scope ? PUBLIC_WEB_COOKIE : 'cindy_host_web') + '=';
    const matches = (cookie ?? '').split(/;\s*/).filter(field => field.startsWith(prefix));
    if (matches.length !== 1) return null;
    const token = matches[0].slice(prefix.length);
    const session = sessions.get(token);
    return session && session.scope === scope ? token : null;
  }
  return {
    get generation() { return generation; },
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
      return issue();
    },
    issuePublic(scope) {
      if (!scope) throw new Error('Public web session scope required');
      prune();
      const publicTokens = [...sessions].filter(([, session]) => session.scope);
      if (publicTokens.length >= 64) revokeSession(publicTokens[0][0]);
      return issue(scope);
    },
    revokePublic(cookie, scope) {
      if (scope) revokeSession(findToken(cookie, scope));
    },
    clearPublic() {
      for (const [token, session] of sessions) if (session.scope) revokeSession(token);
    },
    accepts(cookie, scope) { return findToken(cookie, scope) !== null; },
    caller(cookie, scope) {
      const token = findToken(cookie, scope);
      return token ? callerId(token) : null;
    },
    onRevoke(listener) { revocations.add(listener); return () => revocations.delete(listener); },
    onSessionRevoke(listener) { sessionRevocations.add(listener); return () => sessionRevocations.delete(listener); },
    clear() { generation++; codes.clear(); for (const token of sessions.keys()) revokeSession(token); for (const listener of revocations) listener(); },
  };
}

/** An untrusted Host header must never turn loopback into a DNS-rebinding API. */
export function isLoopbackPeer(request) {
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress);
}

export function isLoopbackRequest(request) {
  try {
    if (!isLoopbackPeer(request) || request.headersDistinct.host?.length !== 1
      || !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(request.headers.host)) return false;
    const host = new URL(`http://${request.headers.host}`);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(host.hostname)) return false;
    if (request.headers.origin && request.headers.origin !== host.origin) return false;
    return true;
  } catch { return false; }
}

export const CONNECT_PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cindy Host</title><meta name="color-scheme" content="light dark"></head><body><main><h1>Cindy Host</h1><p id="status">Open this page using pnpm host:open on the Host computer.</p><script src="/connect.js"></script></main></body></html>`;
export const CONNECT_SCRIPT = `(() => {
  const status = document.getElementById('status');
  const zh = navigator.language.startsWith('zh');
  const code = new URLSearchParams(location.hash.slice(1)).get('pair');
  history.replaceState(null, '', location.pathname);
  if (!code) { if (zh) status.textContent = '请在运行 Host 的电脑上执行 pnpm host:open，打开已授权的浏览器入口。'; return; }
  status.textContent = zh ? '正在连接…' : 'Connecting…';
  fetch('/web/session', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({code}), credentials:'same-origin'})
    .then(response => {
      if (!response.ok) throw new Error();
      if (typeof BroadcastChannel !== 'undefined') {
        const notice = new BroadcastChannel('cindy-host-pairing');
        notice.postMessage('paired'); notice.close();
      }
      location.replace('/');
    })
    .catch(() => { status.textContent = zh ? '连接链接已失效或服务不可用。请重新执行 pnpm host:open。' : 'The connection link expired or the service is unavailable. Run pnpm host:open again.'; });
})();`;
