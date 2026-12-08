const { app, session } = require('electron');
const { createInterface } = require('node:readline');

const MAX_LINE = 8192;
const MAX_URL = 4096;
const READINESS_PROBE = 'https://cindy-proxy-helper.invalid/';

const profile = process.env.CINDY_PROXY_WORKER_PROFILE;
if (!profile) throw new Error('PROXY_WORKER_PROFILE_REQUIRED');
app.setPath('userData', profile);
app.setName('Cindy Proxy');
app.dock?.hide();
app.disableHardwareAcceleration();

const transport = process.platform === 'win32' ? {
  write(line) {
    if (process.connected) process.send(line, (error) => { if (error) app.quit(); });
  },
  listen(onLine) {
    process.on('disconnect', () => app.quit());
    if (!process.connected) { app.quit(); return; }
    process.on('message', line => { if (typeof line === 'string') onLine(line); });
  },
} : {
  write: (line) => process.stdout.write(`${line}\n`),
  listen(onLine) {
    const lines = createInterface({ input: process.stdin });
    lines.on('close', () => app.quit());
    lines.on('line', onLine);
  },
};
const send = (value) => transport.write(JSON.stringify(value));
let ses = null;

transport.listen((line) => {
  if (line.length > MAX_LINE) return;
  let request;
  try { request = JSON.parse(line); } catch { return; }
  if (!request || !Number.isSafeInteger(request.id)) return;
  if (request.method === 'ping') return send({ id: request.id, result: 'pong' });
  if (request.method !== 'resolve' || typeof request.url !== 'string' || request.url.length > MAX_URL) {
    return send({ id: request.id, error: 'invalid_request' });
  }
  if (!ses) return send({ id: request.id, error: 'not_ready' });
  ses.resolveProxy(request.url).then(
    (result) => send({ id: request.id, result: String(result) }),
    () => send({ id: request.id, error: 'resolve_failed' }),
  );
});

app.whenReady().then(async () => {
  const candidate = session.fromPartition('cindy-proxy-helper', { cache: false });
  const testConfig = process.env.CINDY_PROXY_WORKER_TEST_CONFIG;
  await candidate.setProxy(testConfig ? JSON.parse(testConfig) : { mode: 'system' });
  await candidate.forceReloadProxyConfig();
  await candidate.resolveProxy(READINESS_PROBE);
  ses = candidate;
  send({ ready: true, pid: process.pid });
}).catch(() => app.exit(1));

process.once('SIGTERM', () => app.quit());
