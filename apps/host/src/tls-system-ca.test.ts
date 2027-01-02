import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import tls from 'node:tls';
import { WebSocket, WebSocketServer } from 'ws';
import { TunnelingHttpsAgent } from '@cindy/anthropic-compat-proxy';
import {
  createHostSystemCaRuntime,
  hasProcessSystemCaEnabled,
  isHostSystemCaDisabled,
  wrapHostOutboundTransport,
} from './tls-system-ca.ts';
import { createOutboundTransport } from '../../desktop/src/main/maker-host/outbound-fetch.js';
import { createLogger } from '../../desktop/src/main/logger.js';
import { renderHostLauncher } from '../scripts/host-package-release.ts';

function resolveOpensslBinary(): string {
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

function generateTestPki(dir: string) {
  const openssl = resolveOpensslBinary();
  const caKey = path.join(dir, 'ca.key');
  const caCert = path.join(dir, 'ca.crt');
  const caExt = path.join(dir, 'ca.cnf');
  const srvKey = path.join(dir, 'server.key');
  const srvCsr = path.join(dir, 'server.csr');
  const srvCert = path.join(dir, 'server.crt');
  const srvExt = path.join(dir, 'server.cnf');
  fs.writeFileSync(caExt, [
    '[req]',
    'distinguished_name = dn',
    'x509_extensions = v3_ca',
    'prompt = no',
    '[dn]',
    'CN = Cindy Host System CA Unit Root',
    '[v3_ca]',
    'basicConstraints = critical, CA:TRUE',
    'keyUsage = critical, keyCertSign, cRLSign',
    'subjectKeyIdentifier = hash',
    'authorityKeyIdentifier = keyid:always,issuer',
    '',
  ].join('\n'));
  execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '2',
    '-config', caExt, '-keyout', caKey, '-out', caCert], { stdio: 'ignore' });
  fs.writeFileSync(srvExt, [
    'basicConstraints = critical, CA:FALSE',
    'keyUsage = critical, digitalSignature, keyEncipherment',
    'extendedKeyUsage = serverAuth',
    'subjectAltName = DNS:localhost, DNS:ca-test.cindy.invalid, IP:127.0.0.1',
    'subjectKeyIdentifier = hash',
    'authorityKeyIdentifier = keyid,issuer',
    '',
  ].join('\n'));
  execFileSync(openssl, ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', srvKey, '-out', srvCsr,
    '-subj', '/CN=localhost'], { stdio: 'ignore' });
  execFileSync(openssl, ['x509', '-req', '-sha256', '-days', '2', '-in', srvCsr,
    '-CA', caCert, '-CAkey', caKey, '-CAcreateserial', '-out', srvCert, '-extfile', srvExt], { stdio: 'ignore' });
  return {
    caPem: fs.readFileSync(caCert, 'utf8'),
    serverKey: fs.readFileSync(srvKey, 'utf8'),
    serverCert: fs.readFileSync(srvCert, 'utf8'),
  };
}

function startLocalHttpsAndConnectProxy(serverKey: string, serverCert: string) {
  const httpsServer = https.createServer({ key: serverKey, cert: serverCert }, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('system-ca-ok');
  });
  const wss = new WebSocketServer({ server: httpsServer });
  wss.on('connection', (socket) => {
    socket.on('message', (data) => socket.send(`echo:${String(data)}`));
  });

  let httpsPort = 0;
  const connectTargets: string[] = [];
  const tunnelSockets = new Set<net.Socket>();
  const proxyServer = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  proxyServer.on('connect', (req, clientSocket, head) => {
    connectTargets.push(req.url ?? '');
    tunnelSockets.add(clientSocket as net.Socket);
    clientSocket.once('close', () => tunnelSockets.delete(clientSocket as net.Socket));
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

  return {
    connectTargets,
    async listen() {
      await new Promise<void>((resolve) => httpsServer.listen(0, '127.0.0.1', resolve));
      httpsPort = (httpsServer.address() as net.AddressInfo).port;
      await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
      const proxyPort = (proxyServer.address() as net.AddressInfo).port;
      return { httpsPort, proxyPort };
    },
    async close() {
      for (const client of wss.clients) client.terminate();
      for (const socket of tunnelSockets) socket.destroy();
      wss.close();
      proxyServer.closeAllConnections();
      httpsServer.closeAllConnections();
      await Promise.all([
        new Promise<void>((resolve) => proxyServer.close(() => resolve())),
        new Promise<void>((resolve) => httpsServer.close(() => resolve())),
      ]);
    },
  };
}

test('ensureHostSystemCa merges deduplicated system certs once, preserves default certs, and respects opt-out and CLI flag', () => {
  const written: Array<readonly string[]> = [];
  let systemReads = 0;
  const runtime = createHostSystemCaRuntime({
    env: {},
    execArgv: [],
    getCACertificates: (kind) => {
      if (kind === 'default') return ['CERT-BUNDLED', 'CERT-EXTRA'];
      systemReads += 1;
      return ['CERT-EXTRA', 'CERT-CORP-1', 'CERT-CORP-2'];
    },
    setDefaultCACertificates: (certs) => { written.push(certs); },
  });

  assert.equal(runtime.ensureHostSystemCa(), true);
  assert.equal(runtime.ensureHostSystemCa(), false);
  assert.equal(systemReads, 1);
  assert.deepEqual(written, [['CERT-BUNDLED', 'CERT-EXTRA', 'CERT-CORP-1', 'CERT-CORP-2']]);

  let disabledReads = 0;
  const disabled = createHostSystemCaRuntime({
    env: { NODE_USE_SYSTEM_CA: '0' },
    execArgv: [],
    getCACertificates: () => { disabledReads += 1; return ['CERT-CORP']; },
    setDefaultCACertificates: () => { throw new Error('must not write when disabled'); },
  });
  assert.equal(isHostSystemCaDisabled({ NODE_USE_SYSTEM_CA: '0' }), true);
  assert.equal(disabled.ensureHostSystemCa(), false);
  assert.equal(disabledReads, 0);

  let flaggedReads = 0;
  const flagged = createHostSystemCaRuntime({
    env: {},
    execArgv: ['--use-system-ca'],
    getCACertificates: () => { flaggedReads += 1; return ['CERT-CORP']; },
    setDefaultCACertificates: () => { throw new Error('must not rewrite when --use-system-ca is active'); },
  });
  assert.equal(hasProcessSystemCaEnabled(['--use-system-ca'], {}), true);
  assert.equal(hasProcessSystemCaEnabled([], { NODE_USE_SYSTEM_CA: '1' }), true);
  assert.equal(flagged.ensureHostSystemCa(), false);
  assert.equal(flaggedReads, 0);
});

test('ensureHostSystemCa fails open and reports diagnostic when reading system certificates throws', () => {
  let reads = 0;
  const failures: string[] = [];
  const runtime = createHostSystemCaRuntime({
    env: {},
    execArgv: [],
    getCACertificates: () => {
      reads += 1;
      throw new Error('simulated system store error');
    },
    setDefaultCACertificates: () => { throw new Error('must not write'); },
    onFailure: (stage) => { failures.push(stage); },
  });
  assert.equal(runtime.ensureHostSystemCa(), false);
  assert.equal(runtime.ensureHostSystemCa(), false);
  assert.equal(reads, 1);
  assert.deepEqual(failures, ['read']);
});

test('warmHostSystemCaInBackground runs off the main thread, respects opt-out, and fails open if worker creation fails', async () => {
  let ticks = 0;
  let warming = true;
  const tickLoop = () => {
    if (!warming) return;
    ticks += 1;
    setImmediate(tickLoop);
  };
  setImmediate(tickLoop);

  const cacheWarm = createHostSystemCaRuntime({
    env: {},
    execArgv: ['--use-system-ca'],
  });
  let warmResult: boolean;
  try {
    warmResult = await cacheWarm.warmHostSystemCaInBackground();
  } finally {
    warming = false;
  }
  assert.equal(warmResult, true);
  assert.ok(ticks > 0, `expected main-thread event loop ticks while worker ran, got ${ticks}`);

  const cacheWarmFailed = createHostSystemCaRuntime({
    env: {},
    execArgv: ['--use-system-ca'],
    spawnWarmupWorker: async () => null,
  });
  assert.equal(await cacheWarmFailed.warmHostSystemCaInBackground(), false);

  const disabledCalls: string[] = [];
  const disabled = createHostSystemCaRuntime({
    env: { NODE_USE_SYSTEM_CA: '0' },
    execArgv: [],
    spawnWarmupWorker: async (mode) => {
      disabledCalls.push(mode);
      return ['CERT-CORP'];
    },
  });
  assert.equal(await disabled.warmHostSystemCaInBackground(), false);
  assert.deepEqual(disabledCalls, []);

  const applied: Array<readonly string[]> = [];
  const fallback = createHostSystemCaRuntime({
    env: {},
    execArgv: [],
    getCACertificates: () => ['CERT-BUNDLED'],
    setDefaultCACertificates: (certs) => { applied.push(certs); },
    spawnWarmupWorker: async (mode) => {
      assert.equal(mode, 'collect-system');
      return ['CERT-CORP-WORKER'];
    },
  });
  assert.equal(await fallback.warmHostSystemCaInBackground(), true);
  assert.deepEqual(applied, [['CERT-BUNDLED', 'CERT-CORP-WORKER']]);

  const failures: string[] = [];
  const throwingWorker = createHostSystemCaRuntime({
    env: {},
    execArgv: [],
    spawnWarmupWorker: async () => { throw new Error('ERR_ACCESS_DENIED'); },
    onFailure: (stage) => { failures.push(stage); },
  });
  assert.equal(await throwingWorker.warmHostSystemCaInBackground(), false);
  assert.deepEqual(failures, ['warmup']);
});

test('Host outbound fetch, HTTP CONNECT proxy, TunnelingHttpsAgent, and WebSocket trust system CA after lazy fallback and refuse when NODE_USE_SYSTEM_CA=0', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-system-ca-'));
  const originalDefaultCerts = tls.getCACertificates('default');
  const fixture = generateTestPki(dir);
  const netFixture = startLocalHttpsAndConnectProxy(fixture.serverKey, fixture.serverCert);
  try {
    const { httpsPort, proxyPort } = await netFixture.listen();
    const directUrl = `https://127.0.0.1:${httpsPort}/ping`;
    const proxiedUrl = `https://ca-test.cindy.invalid:${httpsPort}/ping`;
    const proxyUrl = `http://127.0.0.1:${proxyPort}`;

    const disabledRuntime = createHostSystemCaRuntime({
      env: { NODE_USE_SYSTEM_CA: '0' },
      execArgv: [],
      getCACertificates: (kind) => kind === 'system' ? [fixture.caPem] : tls.getCACertificates('default'),
      setDefaultCACertificates: (certs) => tls.setDefaultCACertificates(certs),
    });
    const disabledTransport = wrapHostOutboundTransport(
      createOutboundTransport(() => proxyUrl, createLogger('test-ca-disabled')),
      disabledRuntime.ensureHostSystemCa,
    );
    await assert.rejects(() => disabledTransport.outboundFetch(directUrl));
    await assert.rejects(() => disabledTransport.outboundFetch(proxiedUrl));

    const enabledRuntime = createHostSystemCaRuntime({
      env: {},
      execArgv: [],
      getCACertificates: (kind) => kind === 'system' ? [fixture.caPem] : tls.getCACertificates('default'),
      setDefaultCACertificates: (certs) => tls.setDefaultCACertificates(certs),
    });
    const enabledTransport = wrapHostOutboundTransport(
      createOutboundTransport(() => proxyUrl, createLogger('test-ca-enabled')),
      enabledRuntime.ensureHostSystemCa,
    );

    const directRes = await enabledTransport.outboundFetch(directUrl);
    assert.equal(directRes.status, 200);
    assert.equal(await directRes.text(), 'system-ca-ok');

    const proxiedRes = await enabledTransport.outboundFetch(proxiedUrl);
    assert.equal(proxiedRes.status, 200);
    assert.equal(await proxiedRes.text(), 'system-ca-ok');
    assert.ok(netFixture.connectTargets.includes(`ca-test.cindy.invalid:${httpsPort}`));

    const tunnelAgent = new TunnelingHttpsAgent({
      kind: 'http',
      url: proxyUrl,
      hostname: '127.0.0.1',
      port: proxyPort,
    });
    const tunnelBody = await new Promise<string>((resolve, reject) => {
      const req = https.get({ host: 'ca-test.cindy.invalid', port: httpsPort, path: '/tunnel', agent: tunnelAgent }, (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => resolve(data));
      });
      req.on('error', reject);
    });
    assert.equal(tunnelBody, 'system-ca-ok');

    const wsEcho = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`wss://ca-test.cindy.invalid:${httpsPort}/ws`, { agent: tunnelAgent });
      ws.once('open', () => ws.send('hello'));
      ws.once('message', (msg) => {
        ws.close();
        resolve(String(msg));
      });
      ws.once('error', reject);
    });
    assert.equal(wsEcho, 'echo:hello');
    tunnelAgent.destroy();
    disabledTransport.resetOutboundFetchStateForTest();
    enabledTransport.resetOutboundFetchStateForTest();
  } finally {
    tls.setDefaultCACertificates(originalDefaultCerts);
    await netFixture.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('packaged cindy-host launcher passes --use-system-ca by default and omits it when NODE_USE_SYSTEM_CA=0', () => {
  const posixLauncher = renderHostLauncher('darwin');
  assert.match(posixLauncher, /NODE_USE_SYSTEM_CA:-.*= "0"/);
  assert.match(posixLauncher, /exec "\$HOST_ROOT\/bin\/node" --use-system-ca "\$HOST_ROOT\/bin\/host\.mjs" "\$@"/);

  const winLauncher = renderHostLauncher('win32');
  assert.match(winLauncher, /if "%NODE_USE_SYSTEM_CA%"=="0" goto :no_system_ca/);
  assert.match(winLauncher, /"%~dp0bin\\node\.exe" --use-system-ca "%~dp0bin\\host\.mjs" %\*/);
  assert.doesNotMatch(winLauncher, /if\s+"%NODE_USE_SYSTEM_CA%"=="0"\s+\(/);

  if (process.platform === 'win32') return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-launcher-'));
  try {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.symlinkSync(process.execPath, path.join(bin, 'node'));
    fs.writeFileSync(path.join(bin, 'host.mjs'), 'process.stdout.write(JSON.stringify({ flags: process.execArgv, args: process.argv.slice(2), env: process.env.NODE_USE_SYSTEM_CA ?? null }));\n');
    const launcherPath = path.join(dir, 'cindy-host');
    fs.writeFileSync(launcherPath, renderHostLauncher(process.platform), { mode: 0o755 });

    const defaultOut = JSON.parse(execFileSync(launcherPath, ['serve'], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH },
    }));
    assert.deepEqual(defaultOut.flags, ['--use-system-ca']);
    assert.deepEqual(defaultOut.args, ['serve']);

    const disabledOut = JSON.parse(execFileSync(launcherPath, ['serve'], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, NODE_USE_SYSTEM_CA: '0' },
    }));
    assert.deepEqual(disabledOut.flags, []);
    assert.equal(disabledOut.env, '0');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
