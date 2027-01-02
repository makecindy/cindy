import { spawn } from 'node:child_process';
import { fstatSync } from 'node:fs';
import { writeFile, rename } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

const DEFAULT_MAX_LIFETIME_MS = 10 * 60 * 1000;
const [role, dir, nonce] = process.argv.slice(2);
if (!['parent', 'leaf', 'unrelated', 'preflight', 'preflight-leaf'].includes(role) || !path.isAbsolute(dir) || !/^[a-f0-9-]{36}$/.test(nonce)) {
  throw new Error('Invalid lifecycle fixture');
}
const rawMaxLifetimeMs = Number(process.env.CINDY_LIFECYCLE_WORKER_MAX_LIFETIME_MS);
const maxLifetimeMs = Number.isFinite(rawMaxLifetimeMs) && rawMaxLifetimeMs > 0 ? rawMaxLifetimeMs : DEFAULT_MAX_LIFETIME_MS;
let closing = false;
function isPipedStdin(): boolean {
  try {
    const stat = fstatSync(0);
    return stat.isFIFO() || stat.isSocket();
  } catch {
    return false;
  }
}
if (role === 'parent' || role === 'preflight') {
  spawn(process.execPath, ['--experimental-strip-types', process.argv[1], role === 'parent' ? 'leaf' : 'preflight-leaf', dir, nonce], {
    stdio: 'inherit', windowsHide: true,
  }).once('error', err => { throw err; });
}
const server = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  if (url.searchParams.get('nonce') !== nonce) { response.writeHead(403).end(); return; }
  const challenge = url.searchParams.get('challenge');
  if (!challenge || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(challenge)) {
    response.writeHead(400).end();
    return;
  }
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.end(JSON.stringify({ pid: process.pid, challenge, nonce, role }));
  if (url.pathname === '/exit' && (role === 'unrelated' || role.startsWith('preflight'))) closeWorker(false);
});
function closeWorker(forceConnections: boolean): void {
  if (closing) return;
  closing = true;
  clearTimeout(lifetimeTimer);
  process.stdin.pause();
  server.close();
  if (forceConnections) server.closeAllConnections?.();
}
const lifetimeTimer = setTimeout(() => {
  closeWorker(true);
  setTimeout(() => process.exit(0), 250).unref();
}, maxLifetimeMs);
lifetimeTimer.unref();
if (role === 'unrelated' && isPipedStdin()) {
  process.stdin.resume();
  process.stdin.once('end', () => closeWorker(true));
  process.stdin.once('close', () => closeWorker(true));
}
server.listen(0, '127.0.0.1', async () => {
  const file = path.join(dir, role + '.json');
  await writeFile(file + '.tmp', JSON.stringify({ nonce, role, pid: process.pid, port: (server.address() as AddressInfo).port }));
  await rename(file + '.tmp', file);
});
