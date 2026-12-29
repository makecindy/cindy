import { spawn } from 'node:child_process';
import { writeFile, rename } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

const [role, dir, nonce] = process.argv.slice(2);
if (!['parent', 'leaf', 'unrelated', 'preflight', 'preflight-leaf'].includes(role) || !path.isAbsolute(dir) || !/^[a-f0-9-]{36}$/.test(nonce)) {
  throw new Error('Invalid lifecycle fixture');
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
  if (url.pathname === '/exit' && (role === 'unrelated' || role.startsWith('preflight'))) server.close();
});
server.listen(0, '127.0.0.1', async () => {
  const file = path.join(dir, role + '.json');
  await writeFile(file + '.tmp', JSON.stringify({ nonce, role, pid: process.pid, port: (server.address() as AddressInfo).port }));
  await rename(file + '.tmp', file);
});
