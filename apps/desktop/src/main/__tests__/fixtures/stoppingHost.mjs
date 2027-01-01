import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const [profile, startBusy] = process.argv.slice(2);
const token = randomUUID();
const instanceId = randomUUID();
const lock = new DatabaseSync(path.join(profile, 'cindy-host-service.lock.db'), { timeout: 0 });
lock.exec('BEGIN EXCLUSIVE');
lock.exec('CREATE TABLE IF NOT EXISTS ownership_lock (id INTEGER PRIMARY KEY NOT NULL)');
const tasksRunning = startBusy === 'busy';

function reply(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function shutDown(server) {
  server.close();
  await fs.promises.writeFile(path.join(profile, 'host-shutdown.json'), JSON.stringify({ instanceId }));
  await fs.promises.rm(path.join(profile, 'host-endpoint.json'));
  await fs.promises.appendFile(path.join(profile, 'host-shutdown.json'), '\n');
  lock.exec('ROLLBACK');
  lock.close();
  const slowFs = globalThis[Symbol.for('cindy.testSlowFs')];
  if (slowFs) fs.appendFileSync(path.join(profile, 'slow-fs.json'), JSON.stringify({ first: slowFs.first }));
  process.exit(0);
}

const server = http.createServer((req, res) => {
  let body = '';
  req.setEncoding('utf8');
  req.on('data', chunk => { body += chunk; });
  req.on('end', () => {
    if (req.method !== 'POST' || req.url !== '/control/stop') return reply(res, 404, {});
    if (req.headers.authorization !== `Bearer ${token}` || req.headers['x-cindy-host-instance'] !== instanceId) {
      return reply(res, 401, {});
    }
    const request = JSON.parse(body);
    fs.appendFileSync(path.join(profile, 'stop-requests.jsonl'), `${JSON.stringify(request)}\n`);
    if (tasksRunning && request.unlessBusy) return reply(res, 409, { error: 'host_tasks_running' });
    reply(res, 202, { stopping: true });
    void shutDown(server);
  });
});

server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  fs.writeFileSync(path.join(profile, 'host-api-token'), token);
  fs.writeFileSync(path.join(profile, 'host-endpoint.json'), JSON.stringify({
    instanceId, baseUrl: `http://127.0.0.1:${port}`, pid: process.pid,
  }));
  process.stdout.write('ready\n');
});
