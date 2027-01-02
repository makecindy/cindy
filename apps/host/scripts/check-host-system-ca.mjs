import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { renderHostLauncher } from './host-package-release.ts';

const hostRoot = fileURLToPath(new URL('..', import.meta.url));
const hostOutboundUrl = new URL('../src/outbound.mjs', import.meta.url).href;
const tlsSystemCaUrl = new URL('../src/tls-system-ca.ts', import.meta.url).href;

function buildCleanEnv(overrides) {
  const env = { ...process.env };
  const keys = Object.keys(overrides);
  const lowerRemove = process.platform === 'win32'
    ? new Set(keys.map((k) => k.toLowerCase()))
    : null;
  if (lowerRemove) {
    for (const existing of Object.keys(env)) {
      if (lowerRemove.has(existing.toLowerCase())) delete env[existing];
    }
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function resolveOpensslBinary() {
  if (process.platform === 'win32') {
    const candidates = [
      'C:\\Program Files\\Git\\usr\\bin\\openssl.exe',
      'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe',
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return 'openssl';
}

function generateCerts(certDir) {
  fs.mkdirSync(certDir, { recursive: true });
  const openssl = resolveOpensslBinary();
  const caKey = path.join(certDir, 'ca.key');
  const caCert = path.join(certDir, 'ca.crt');
  const caExt = path.join(certDir, 'ca.cnf');
  const srvKey = path.join(certDir, 'server.key');
  const srvCsr = path.join(certDir, 'server.csr');
  const srvCert = path.join(certDir, 'server.crt');
  const srvExt = path.join(certDir, 'server.cnf');

  fs.writeFileSync(caExt, [
    '[req]',
    'distinguished_name = dn',
    'x509_extensions = v3_ca',
    'prompt = no',
    '[dn]',
    'CN = Cindy Host System CA CI Root',
    '[v3_ca]',
    'basicConstraints = critical, CA:TRUE',
    'keyUsage = critical, keyCertSign, cRLSign',
    'subjectKeyIdentifier = hash',
    'authorityKeyIdentifier = keyid:always,issuer',
    '',
  ].join('\n'));

  execFileSync(openssl, [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '2',
    '-config', caExt, '-keyout', caKey, '-out', caCert,
  ], { stdio: 'inherit' });

  fs.writeFileSync(srvExt, [
    'basicConstraints = critical, CA:FALSE',
    'keyUsage = critical, digitalSignature, keyEncipherment',
    'extendedKeyUsage = serverAuth',
    'subjectAltName = DNS:localhost, DNS:ca-test.cindy.invalid, IP:127.0.0.1',
    'subjectKeyIdentifier = hash',
    'authorityKeyIdentifier = keyid,issuer',
    '',
  ].join('\n'));

  execFileSync(openssl, [
    'req', '-newkey', 'rsa:2048', '-nodes', '-keyout', srvKey, '-out', srvCsr,
    '-subj', '/CN=localhost',
  ], { stdio: 'inherit' });

  execFileSync(openssl, [
    'x509', '-req', '-sha256', '-days', '2', '-in', srvCsr,
    '-CA', caCert, '-CAkey', caKey, '-CAcreateserial', '-out', srvCert, '-extfile', srvExt,
  ], { stdio: 'inherit' });

  console.log(`Generated test CA and server certificates in ${certDir}`);
}

async function runProbe(nodeArgs, envOverrides, probeConfig) {
  const probeScript = `
import assert from 'node:assert/strict';
import https from 'node:https';
import tls from 'node:tls';
import { WebSocket } from 'ws';
import { TunnelingHttpsAgent } from '@cindy/anthropic-compat-proxy';
import { createHostWebSocketAgent, hostOutbound } from ${JSON.stringify(hostOutboundUrl)};
import { warmHostSystemCaInBackground } from ${JSON.stringify(tlsSystemCaUrl)};

const cfg = JSON.parse(process.env.CINDY_CA_PROBE_CONFIG);
const errors = {};

async function checkDirectFetch() {
  const res = await hostOutbound.outboundFetch(cfg.directUrl);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'system-ca-ok');
}

async function checkProxiedFetch() {
  const res = await hostOutbound.outboundFetch(cfg.proxiedUrl);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'system-ca-ok');
}

async function checkTunnelingAgent() {
  const agent = new TunnelingHttpsAgent({
    kind: 'http',
    url: cfg.proxyUrl,
    hostname: '127.0.0.1',
    port: cfg.proxyPort,
  });
  try {
    const body = await new Promise((resolve, reject) => {
      const req = https.get({ host: 'ca-test.cindy.invalid', port: cfg.httpsPort, path: '/tunnel', agent }, (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => resolve(data));
      });
      req.on('error', reject);
    });
    assert.equal(body, 'system-ca-ok');
  } finally {
    agent.destroy();
  }
}

async function checkWebSocket() {
  const agent = await createHostWebSocketAgent(cfg.proxiedWsUrl);
  assert.ok(agent, 'expected proxy agent for non-loopback wss');
  const echoed = await new Promise((resolve, reject) => {
    const ws = new WebSocket(cfg.proxiedWsUrl, { agent });
    ws.once('open', () => ws.send('ping'));
    ws.once('message', (msg) => { ws.close(); resolve(String(msg)); });
    ws.once('error', reject);
  });
  assert.equal(echoed, 'echo:ping');
}

async function checkRawFetchAfterWarmup() {
  await warmHostSystemCaInBackground();
  const res = await globalThis.fetch(cfg.directUrl);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'system-ca-ok');
}

async function runCase(name, fn) {
  try {
    await fn();
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      code: err?.cause?.code ?? err?.code ?? null,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

if (cfg.mode === 'warmup') {
  errors.warmupRawFetch = await runCase('warmupRawFetch', checkRawFetchAfterWarmup);
  errors.proxiedFetch = await runCase('proxiedFetch', checkProxiedFetch);
} else {
  errors.directFetch = await runCase('directFetch', checkDirectFetch);
  errors.proxiedFetch = await runCase('proxiedFetch', checkProxiedFetch);
  errors.tunnelingAgent = await runCase('tunnelingAgent', checkTunnelingAgent);
  errors.webSocket = await runCase('webSocket', checkWebSocket);
}

const systemCount = tls.getCACertificates('system').length;
hostOutbound.resetOutboundFetchStateForTest();
process.stdout.write(JSON.stringify({ systemCount, results: errors }));
`;
  const env = buildCleanEnv({
    CINDY_CA_PROBE_CONFIG: JSON.stringify(probeConfig),
    ...envOverrides,
  });
  const stdout = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...nodeArgs, '--import', 'tsx', '--input-type=module', '-e', probeScript], {
      cwd: hostRoot,
      env,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const chunks = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`Host system CA probe timed out after 60s (mode=${probeConfig.mode})`));
    }, 60_000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`Host system CA probe exited with code=${code} signal=${signal ?? 'none'}`));
        return;
      }
      resolve(chunks.join(''));
    });
  });
  return JSON.parse(stdout);
}

function assertAllOk(label, output) {
  for (const [name, result] of Object.entries(output.results)) {
    assert.equal(result.ok, true, `${label}.${name} failed: ${JSON.stringify(result)}`);
  }
}

function assertAllTlsRejected(label, output) {
  for (const [name, result] of Object.entries(output.results)) {
    assert.equal(result.ok, false, `${label}.${name} unexpectedly succeeded`);
    const combined = `${result.code ?? ''} ${result.message ?? ''}`;
    assert.match(
      combined,
      /UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|CERT_UNTRUSTED|fetch failed/i,
      `${label}.${name} failed with unexpected error: ${combined}`,
    );
  }
}

function verifyPackagedLauncher() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-launcher-ci-'));
  try {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    const nodeTarget = path.join(bin, process.platform === 'win32' ? 'node.exe' : 'node');
    fs.copyFileSync(process.execPath, nodeTarget);
    if (process.platform !== 'win32') fs.chmodSync(nodeTarget, 0o755);
    fs.writeFileSync(
      path.join(bin, 'host.mjs'),
      'process.stdout.write(JSON.stringify({ flags: process.execArgv, args: process.argv.slice(2), env: process.env.NODE_USE_SYSTEM_CA ?? null }));\n',
    );
    const launcherName = process.platform === 'win32' ? 'cindy-host.cmd' : 'cindy-host';
    const launcherPath = path.join(dir, launcherName);
    fs.writeFileSync(launcherPath, renderHostLauncher(process.platform), { mode: 0o755 });

    const invoke = (extraEnv) => {
      const env = buildCleanEnv({ NODE_USE_SYSTEM_CA: undefined, ...extraEnv });
      if (process.platform === 'win32') {
        return JSON.parse(execFileSync(
          process.env.ComSpec || 'cmd.exe',
          ['/d', '/v:off', '/s', '/c', `""${launcherPath}" serve "dir (x86)""`],
          { env, encoding: 'utf8', windowsVerbatimArguments: true },
        ));
      }
      return JSON.parse(execFileSync(launcherPath, ['serve', 'dir (x86)'], {
        env,
        encoding: 'utf8',
      }));
    };

    const enabled = invoke({});
    assert.deepEqual(enabled.flags, ['--use-system-ca']);
    assert.deepEqual(enabled.args, ['serve', 'dir (x86)']);

    const disabled = invoke({ NODE_USE_SYSTEM_CA: '0' });
    assert.deepEqual(disabled.flags, []);
    assert.deepEqual(disabled.args, ['serve', 'dir (x86)']);
    assert.equal(disabled.env, '0');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function verifySystemCa(certDir) {
  const serverKey = fs.readFileSync(path.join(certDir, 'server.key'), 'utf8');
  const serverCert = fs.readFileSync(path.join(certDir, 'server.crt'), 'utf8');

  const httpsServer = https.createServer({ key: serverKey, cert: serverCert }, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain', connection: 'close' });
    res.end('system-ca-ok');
  });
  const wss = new WebSocketServer({ server: httpsServer });
  wss.on('connection', (socket) => {
    socket.on('message', (data) => socket.send(`echo:${String(data)}`));
  });

  await new Promise((resolve) => httpsServer.listen(0, '127.0.0.1', resolve));
  const httpsPort = httpsServer.address().port;

  let connectCount = 0;
  const tunnelSockets = new Set();
  const proxyServer = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  proxyServer.on('connect', (_req, clientSocket, head) => {
    connectCount += 1;
    tunnelSockets.add(clientSocket);
    clientSocket.once('close', () => tunnelSockets.delete(clientSocket));
    const upstream = net.connect(httpsPort, '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    tunnelSockets.add(upstream);
    upstream.once('close', () => tunnelSockets.delete(upstream));
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  const proxyPort = proxyServer.address().port;

  const baseConfig = {
    httpsPort,
    proxyPort,
    proxyUrl: `http://127.0.0.1:${proxyPort}`,
    directUrl: `https://127.0.0.1:${httpsPort}/ping`,
    proxiedUrl: `https://ca-test.cindy.invalid:${httpsPort}/ping`,
    proxiedWsUrl: `wss://ca-test.cindy.invalid:${httpsPort}/ws`,
  };
  const proxyEnv = {
    HTTPS_PROXY: baseConfig.proxyUrl,
    HTTP_PROXY: baseConfig.proxyUrl,
    NO_PROXY: '127.0.0.1,localhost',
    https_proxy: undefined,
    http_proxy: undefined,
    ALL_PROXY: undefined,
    all_proxy: undefined,
    no_proxy: undefined,
    NODE_OPTIONS: undefined,
    NODE_EXTRA_CA_CERTS: undefined,
    SSL_CERT_FILE: undefined,
    SSL_CERT_DIR: undefined,
    NODE_TLS_REJECT_UNAUTHORIZED: undefined,
  };

  try {
    const cliEnabled = await runProbe(['--use-system-ca'], { ...proxyEnv, NODE_USE_SYSTEM_CA: undefined }, { ...baseConfig, mode: 'full' });
    assert.ok(cliEnabled.systemCount > 0, 'expected OS system CA store to contain at least one certificate');
    assertAllOk('cli(--use-system-ca)', cliEnabled);

    const cliDisabled = await runProbe([], { ...proxyEnv, NODE_USE_SYSTEM_CA: '0' }, { ...baseConfig, mode: 'full' });
    assertAllTlsRejected('disabled(NODE_USE_SYSTEM_CA=0)', cliDisabled);

    const unattendedLazy = await runProbe([], { ...proxyEnv, NODE_USE_SYSTEM_CA: undefined }, { ...baseConfig, mode: 'full' });
    assertAllOk('unattended-lazy', unattendedLazy);

    const unattendedWarmup = await runProbe([], { ...proxyEnv, NODE_USE_SYSTEM_CA: undefined }, { ...baseConfig, mode: 'warmup' });
    assertAllOk('unattended-warmup', unattendedWarmup);

    const unattendedDisabled = await runProbe([], { ...proxyEnv, NODE_USE_SYSTEM_CA: '0' }, { ...baseConfig, mode: 'warmup' });
    assertAllTlsRejected('unattended-warmup-disabled', unattendedDisabled);

    assert.ok(connectCount >= 6, `expected HTTP CONNECT proxy to carry proxied checks, saw ${connectCount}`);
    verifyPackagedLauncher();
    console.log(`Host system CA verification passed on ${process.platform}-${process.arch} (system CAs: ${cliEnabled.systemCount}, CONNECT tunnels: ${connectCount})`);
  } finally {
    for (const client of wss.clients) client.terminate();
    for (const socket of tunnelSockets) socket.destroy();
    wss.close();
    proxyServer.closeAllConnections();
    httpsServer.closeAllConnections();
    await Promise.all([
      new Promise((resolve) => proxyServer.close(() => resolve())),
      new Promise((resolve) => httpsServer.close(() => resolve())),
    ]);
  }
}

const { values } = parseArgs({
  options: {
    'generate-certs': { type: 'string' },
    verify: { type: 'string' },
  },
});

if (values['generate-certs']) {
  generateCerts(path.resolve(values['generate-certs']));
} else if (values.verify) {
  await verifySystemCa(path.resolve(values.verify));
} else {
  throw new Error('Usage: node --import tsx apps/host/scripts/check-host-system-ca.mjs --generate-certs <dir> | --verify <dir>');
}
