import { createHash, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { PUBLIC_WEB_COOKIE, WEB_SESSION_SECONDS } from './web-auth.mjs';
import { readPublicWebConfig } from './public-web-config.mjs';

const derive = promisify(scrypt);
export const INGRESS_HEADER = 'x-cindy-web-ingress';

export function createTunnelClassifier() {
  const sockets = new WeakSet();
  return (request, publicHost) => {
    if (sockets.has(request.socket)) return true;
    const marked = (publicHost && request.headers.host === publicHost) || Object.keys(request.headers).some(name =>
      name === INGRESS_HEADER || name === 'forwarded' || name.startsWith('x-forwarded-') || name === 'x-cindy-public-origin');
    if (marked) sockets.add(request.socket);
    return marked;
  };
}

function takeIngressHeader(request) {
  const values = request.headersDistinct[INGRESS_HEADER];
  delete request.headers[INGRESS_HEADER];
  delete request.headersDistinct[INGRESS_HEADER];
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (request.rawHeaders[index].toLowerCase() === INGRESS_HEADER) request.rawHeaders[index + 1] = '[redacted]';
  }
  return values?.length === 1 ? values[0] : null;
}

const cookie = (value, age) => PUBLIC_WEB_COOKIE + '=' + value + '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=' + age;

function reject(response, status, error) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify({ error }));
  return null;
}

function loginPage(request, response, status = 200) {
  const zh = /^zh\b/i.test(request.headers['accept-language'] ?? '');
  const label = zh ? '访问密码' : 'Access password';
  const error = status === 401 ? '<p role="alert">' + (zh ? '密码不正确。' : 'Incorrect password.') + '</p>' : '';
  response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
    'referrer-policy': 'same-origin', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" });
  response.end(request.method === 'HEAD' ? undefined : '<!doctype html><html lang="' + (zh ? 'zh' : 'en') + '"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>Cindy Host</title>'
    + '<style>body{font:100% system-ui;margin:clamp(1rem,8vw,5rem) auto;padding:1rem;max-width:22rem}form{display:grid;gap:.75rem}input,button{font:inherit;min-height:2.75rem}</style>'
    + '</head><body><main><h1>Cindy Host</h1>' + error + '<form action="/web/login" method="post"><label for="password">' + label
    + '</label><input id="password" name="password" type="password" autocomplete="current-password" maxlength="256" required>'
    + '<button>' + (zh ? '登录' : 'Sign in') + '</button></form></main></body></html>');
  return null;
}

async function readPassword(request) {
  const chunks = [];
  let size = 0;
  const timeout = setTimeout(() => request.destroy(), 5000).unref();
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > 2048) return undefined;
      chunks.push(chunk);
    }
    const values = new URLSearchParams(Buffer.concat(chunks).toString('utf8')).getAll('password');
    return values.length === 1 && values[0] && Buffer.byteLength(values[0]) <= 256 ? values[0] : null;
  } finally { clearTimeout(timeout); }
}

export function attachPublicWeb(server, options, { webAuth, token }, available, log) {
  if (!options) return null;
  const warn = () => log.warn('Public web access disabled. Check its private configuration.');
  let monitor, config;
  let enabled = true, lastScope = null;
  const close = () => {
    if (!enabled) return;
    enabled = false;
    clearInterval(monitor);
    webAuth.clearPublic();
  };
  const disable = () => { close(); warn(); };
  try {
    config = readPublicWebConfig(options.env, options.profileDir);
    if (!config) return null;
    if (config.authenticates(token)) throw Error('Ingress credential must be independent');
  } catch { warn(); return null; }

  function scopeNow() {
    const owner = enabled && available() && options.readOwner();
    const scope = owner?.canEnterApp === true && typeof owner.dataOwnerId === 'string' && Number.isSafeInteger(owner.ownerGeneration)
      && createHash('sha256').update(owner.dataOwnerId).digest('hex') === config.ownerHash
      ? [config.origin.origin, owner.ownerGeneration, webAuth.generation].join('/') : null;
    if (lastScope !== scope) { lastScope = scope; webAuth.clearPublic(); }
    return scope;
  }
  function refresh() {
    if (!enabled) return null;
    try {
      if (!config.current()) { disable(); return null; }
      return scopeNow();
    } catch { disable(); return null; }
  }
  monitor = setInterval(refresh, 1000).unref();
  server.once('close', close);
  const attempts = [];
  let verifying = false;
  async function login(request, response, scope) {
    if (request.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') return reject(response, 415, 'form_required');
    const tooLarge = () => { response.setHeader('connection', 'close'); return reject(response, 413, 'form_too_large'); };
    if (Number(request.headers['content-length']) > 2048) return tooLarge();
    const now = Date.now();
    while (attempts.length && attempts[0] <= now - 60_000) attempts.shift();
    if (verifying || attempts.length >= 8) {
      response.setHeader('retry-after', attempts.length >= 8 ? Math.ceil((attempts[0] + 60_000 - now) / 1000) : 1);
      return reject(response, 429, 'login_limited');
    }
    attempts.push(now);
    verifying = true;
    try {
      const password = await readPassword(request);
      if (password === undefined) return tooLarge();
      if (!password) return reject(response, 400, 'invalid_form');
      const actual = await derive(password, config.salt, 32, { N: 131072, r: 8, p: 1, maxmem: 192 * 1024 * 1024 });
      if (refresh() !== scope || response.destroyed) return reject(response, 503, 'public_web_unavailable');
      if (!timingSafeEqual(actual, config.hash) || config.authenticates(password) || password === token) return loginPage(request, response, 401);
      webAuth.revokePublic(request.headers.cookie, scope);
      response.writeHead(303, { location: '/', 'cache-control': 'no-store', 'set-cookie': cookie(webAuth.issuePublic(scope), WEB_SESSION_SECONDS) });
      response.end();
      return null;
    } catch { return reject(response, 503, 'public_web_unavailable'); }
    finally { verifying = false; }
  }

  async function admit(request, response, pathname) {
    const headers = request.headers;
    const read = request.method === 'GET' || request.method === 'HEAD';
    if (!config.authenticates(takeIngressHeader(request))
      || !request.url.startsWith('/') || request.url.startsWith('//') || request.url.includes('\\')
      || request.headersDistinct.host?.length !== 1 || headers.host !== config.origin.host
      || ((headers.origin !== undefined || !read) && headers.origin !== config.origin.origin)
      || (headers['sec-fetch-site'] !== undefined && !['same-origin', 'none'].includes(headers['sec-fetch-site']))
      || headers.authorization !== undefined || headers['x-cindy-host-instance'] !== undefined) return reject(response, 403, 'origin_not_allowed');
    response.setHeader('cache-control', 'no-store');
    const scope = refresh();
    if (!scope) return reject(response, 503, 'public_web_unavailable');
    if (request.method === 'POST' && pathname === '/web/login') return login(request, response, scope);
    if (pathname === '/web/pair' || pathname === '/web/session' || pathname === '/connect.js') return reject(response, 403, 'local_pairing_required');
    const caller = webAuth.caller(headers.cookie, scope);
    if (read && (pathname === '/connect' || (!caller && pathname === '/'))) return loginPage(request, response);
    if (!caller) return reject(response, 401, 'unauthorized');
    if (request.method === 'POST' && (pathname === '/web/logout' || pathname === '/api/auth/logout')) {
      webAuth.revokePublic(headers.cookie, scope);
      response.writeHead(200, { 'set-cookie': cookie('', 0), 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ signedOut: true, serverRevoked: false }));
      return null;
    }
    const unsubscribe = webAuth.onSessionRevoke(revoked => { if (revoked === caller) response.destroy(); });
    response.once('close', unsubscribe);
    return scope;
  }
  return { host: config.origin.host, admit, close, current: scope => refresh() === scope };
}
