import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { createInterface } from 'node:readline';
import { WebSocketServer } from 'ws';
import { RemoteDaemonEdgeManager } from '../src/edge/edgeManager.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import {
  DESKTOP_KEY_CODES,
  REMOTE_DESKTOP_CHANNEL,
  REMOTE_DESKTOP_NETWORK,
} from '@cindy/device-link';
import { remoteDesktopViewerHtml } from '../../../packages/maker-shared/src/remote-desktop/mobileHtml.ts';
import { RemoteDaemonServer } from '../src/edge/daemonServer.ts';
import { RemoteDaemonBridgeClient } from '../src/bridgeClient.ts';
import { createDefaultPlatformAdapter } from '../src/platform/defaultAdapter.ts';
import { interactionProbe } from './interaction-latency.mjs';
import { computeDirectorySha256 } from '../src/upgrade/versionedStore.ts';

process.env.CINDY_REMOTE_MEDIA_ALLOW_LOOPBACK_ICE = '1';

async function findChromiumExecutable() {
  if (process.argv[2]) return process.argv[2];
  if (process.env.CINDY_CHROME_BIN) return process.env.CINDY_CHROME_BIN;

  const candidates = [];
  try {
    const pwInstalled = chromium.executablePath();
    if (pwInstalled) candidates.push(pwInstalled);
  } catch {
  }

  if (process.platform === 'darwin') {
    const configured = process.env.PLAYWRIGHT_BROWSERS_PATH?.trim();
    const cacheDirs = [...new Set([
      configured && configured !== '0' ? configured : null,
      path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
    ].filter(Boolean))];
    const shellArchDirs = process.arch === 'arm64'
      ? ['chrome-headless-shell-mac-arm64', 'chrome-headless-shell-mac-x64', 'chrome-headless-shell-mac']
      : ['chrome-headless-shell-mac-x64', 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell-mac'];
    const chromeArchDirs = process.arch === 'arm64'
      ? ['chrome-mac-arm64', 'chrome-mac-x64', 'chrome-mac']
      : ['chrome-mac-x64', 'chrome-mac-arm64', 'chrome-mac'];

    const headlessShellCandidates = [];
    const chromiumCacheCandidates = [];
    for (const pwDir of cacheDirs) {
      const pwEntries = await fs.readdir(pwDir).catch(() => []);
      const sortedByRev = (prefix) =>
        pwEntries
          .map((entry) => {
            const m = new RegExp(`^${prefix}(\\d+)$`).exec(entry);
            return m ? { entry, rev: Number.parseInt(m[1], 10) } : null;
          })
          .filter(Boolean)
          .sort((a, b) => b.rev - a.rev);

      for (const { entry } of sortedByRev('chromium_headless_shell-')) {
        for (const archDir of shellArchDirs) {
          headlessShellCandidates.push(path.join(pwDir, entry, archDir, 'chrome-headless-shell'));
        }
      }
      for (const { entry } of sortedByRev('chromium-')) {
        for (const archDir of chromeArchDirs) {
          chromiumCacheCandidates.push(
            path.join(
              pwDir,
              entry,
              archDir,
              'Google Chrome for Testing.app',
              'Contents',
              'MacOS',
              'Google Chrome for Testing',
            ),
            path.join(pwDir, entry, archDir, 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
          );
        }
      }
    }
    candidates.push(...headlessShellCandidates, ...chromiumCacheCandidates);
  }

  candidates.push(
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  );
  for (const c of candidates) {
    try {
      await fs.access(c);
      return c;
    } catch {
    }
  }
  return undefined;
}

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-native-webrtc-e2e-'));
const daemonRoot = path.join(tmpRoot, 'daemon');
const receivedInputs = [];
const daemonRestarts = [];
let clock = Date.now();

const forceTurnMode =
  process.env.CINDY_TEST_LOCAL_TURN_TLS === '1'
    ? 'tls'
    : process.env.CINDY_TEST_LOCAL_TURN === '1'
      ? 'udp'
      : null;
const forceTurn = forceTurnMode !== null;
let turn;
let turnServer;
let iceRequests = 0;
let relay;
let chromiumExtraArgs = [];
const synthetic = createDefaultPlatformAdapter({
  synthetic: true,
  iceServers: [],
  onInput: (events) => receivedInputs.push(...events),
});
const probe = process.env.CINDY_TEST_INTERACTION === '1' ? interactionProbe(synthetic) : null;
const daemon = new RemoteDaemonServer({
  rootDir: daemonRoot,
  version: '0.1.0',
  initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
  disconnectGraceMs: 250,
  now: () => clock,
  adapter: { ...(probe?.adapter ?? synthetic), ...(forceTurn ? { loadIceServers: undefined } : {}) },
  onRequestRestart: (targetVersion) => {
    daemonRestarts.push(targetVersion);
  },
});

const html = remoteDesktopViewerHtml('#181818', '#ffffff', {
  net: REMOTE_DESKTOP_NETWORK,
  iceServers: [],
  keyCodes: DESKTOP_KEY_CODES,
});
const httpServer = createServer((req, res) => {
  if (req.url === '/api/device-link/ice-servers?peerDeviceId=chromium-viewer' &&
      req.headers.authorization === 'Bearer test-token' && turnServer) {
    iceRequests++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ iceServers: [turnServer], expiresAt: new Date(Date.now() + 600000).toISOString(), iceTransportPolicy: 'relay' }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(html);
});

let browser;
let desktopV1;
let desktopV2;

try {
  await daemon.start();
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const viewerUrl = `http://127.0.0.1:${httpServer.address().port}/viewer`;

  if (forceTurn) {
    const executable = path.resolve('native-media/target/release/examples/local_turn' + (process.platform === 'win32' ? '.exe' : ''));
    await fs.access(executable);
    const turnArgs = [];
    let turnCaPath;
    if (forceTurnMode === 'tls') {
      turnCaPath = path.join(tmpRoot, 'local-turn-ca.pem');
      const turnCertPath = path.join(tmpRoot, 'local-turn-cert.pem');
      turnArgs.push('--tls', '--ca-out', turnCaPath, '--cert-out', turnCertPath);
      process.env.CINDY_REMOTE_MEDIA_TURN_TLS_CA_PEM = turnCaPath;
    }
    turn = spawn(executable, turnArgs, { stdio: ['pipe', 'pipe', 'inherit'] });
    const lines = createInterface({ input: turn.stdout });
    turnServer = JSON.parse((await lines[Symbol.asyncIterator]().next()).value);
    if (forceTurnMode === 'tls') {
      const certPem = await fs.readFile(path.join(tmpRoot, 'local-turn-cert.pem'), 'utf8');
      const spki = crypto.createHash('sha256')
        .update(new crypto.X509Certificate(certPem).publicKey.export({ type: 'spki', format: 'der' }))
        .digest('base64');
      chromiumExtraArgs = [`--ignore-certificate-errors-spki-list=${spki}`];
    }
    relay = new WebSocketServer({ server: httpServer, path: '/api/device-link/ws' });
    relay.on('connection', socket => socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') socket.send(JSON.stringify({ v: frame.v, kind: 'hello-ack', payload: {
        serverProtocolVersion: frame.v, deviceId: 'local-host', userId: 'test', serverTime: Date.now(),
      } }));
    }));
    const edge = new RemoteDaemonEdgeManager({ daemon });
    daemon.attachEdgeManager(edge);
    await edge.applyConfig({ mode: 'delegated-relay', deviceName: 'local', accessToken: 'test-token',
      wsUrl: 'ws://127.0.0.1:' + httpServer.address().port + '/api/device-link/ws' });
  }
  await daemon.remoteDesktop.warmMedia();
  desktopV1 = new RemoteDaemonBridgeClient({
    rootDir: daemonRoot,
    kind: 'desktop', desktopStandby: true,
    appVersion: '1.0.0',
    onInvoke: async (_src, channel) => ({ handledBy: 'desktop-1.0.0', channel }),
  });
  await desktopV1.connect();

  const executablePath = await findChromiumExecutable();
  browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ['--disable-features=WebRtcHideLocalIpsWithMdns', ...chromiumExtraArgs],
  });
  const context = await browser.newContext({ viewport: { width: 800, height: 500 } });
  const page = await context.newPage();

  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const postToViewer = (msg) =>
    page.evaluate(
      (payload) => window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(payload) })),
      msg,
    );

  const request = (args) => {
    const desktop = desktopV2?.isConnected ? desktopV2 : desktopV1;
    if (desktop.isConnected) return desktop.requestDesktop('chromium-viewer', args[0]);
    return daemon.routeInboundInvoke('chromium-viewer', REMOTE_DESKTOP_CHANNEL, args);
  };
  const started = await request([
    { op: 'start', displayId: 'synthetic-1', control: true },
  ]);
  assert.ok(started?.lease, 'daemon must allocate remote desktop lease');
  let lease = started.lease;

  let streamingEvents = 0;
  let iceExchanges = 0;
  const offerErrors = [];

  await page.exposeFunction('bridgeToDaemon', async (raw) => {
    const msg = JSON.parse(raw);
    if (msg.type === 'ready') {
      await postToViewer({
        type: 'init',
        epoch: lease,
        width: 640,
        height: 360,
        trickleIce: true,
        settings: { fps: 30, quality: 'saver', audio: false },
      });
      await postToViewer({ type: 'control', enabled: true });
      return;
    }
    if (msg.type === 'iceConfig') {
      await postToViewer({
        type: 'iceConfig',
        epoch: lease,
        attemptId: msg.attemptId,
        iceServers: [],
      });
      return;
    }
    if (msg.type === 'offer') {
      let reply;
      try {
        reply = await request([
          {
            op: 'offer',
            lease,
            attemptId: msg.attemptId,
            sdp: msg.sdp,
            settings: { fps: 30, quality: 'saver', audio: false },
          },
        ]);
      } catch (error) {
        offerErrors.push(String(error?.message ?? error));
        throw error;
      }
      await postToViewer({
        type: 'answer',
        epoch: lease,
        attemptId: msg.attemptId,
        sdp: reply.sdp,
      });
      return;
    }
    if (msg.type === 'ice') {
      iceExchanges += 1;
      const reply = await request([
        {
          op: 'ice',
          lease,
          attemptId: msg.attemptId,
          candidates: msg.candidates,
          after: msg.after,
        },
      ]);
      await postToViewer({
        type: 'ice',
        epoch: lease,
        attemptId: msg.attemptId,
        exchangeId: msg.exchangeId,
        ...reply,
      });
      return;
    }
    if (msg.type === 'streaming') {
      streamingEvents += 1;
      return;
    }
    if (msg.type === 'input') {
      await request([
        { op: 'input', lease, sequence: msg.sequence, events: msg.events },
      ]);
      await postToViewer({ type: 'ack', epoch: lease, sequence: msg.sequence });
    }
  });

  await page.addInitScript((turnConfig) => {
    window.ReactNativeWebView = {
      postMessage: (data) => void window.bridgeToDaemon(data),
    };
    const NativePeer = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends NativePeer {
      constructor(cfg) {
        super(turnConfig ? { ...cfg, iceServers: [turnConfig], iceTransportPolicy: 'relay' } : { ...cfg, iceServers: [] });
        window.__cindyPc = this;
      }
      createDataChannel(...args) {
        const dc = super.createDataChannel(...args);
        if (args[0] === 'input-v1') window.__cindyDc = dc;
        if (args[0] === 'input-move-v1') window.__cindyMove = dc;
        return dc;
      }
    };
  }, turnServer);

  await page.goto(viewerUrl);

  const getVideoStats = () =>
    page.evaluate(async () => {
      const pc = window.__cindyPc;
      const video = document.getElementById('video');
      const dc = window.__cindyDc;
      if (!pc) {
        return {
          connectionState: 'none',
          dcState: 'missing',
          videoWidth: 0,
          videoHeight: 0,
          framesDecoded: 0,
          bytesReceived: 0,
        };
      }
      const stats = await pc.getStats();
      let framesDecoded = 0;
      let bytesReceived = 0;
      for (const s of stats.values()) {
        if (s.type === 'inbound-rtp' && s.kind === 'video') {
          framesDecoded = s.framesDecoded ?? 0;
          bytesReceived = s.bytesReceived ?? 0;
        }
      }
      const localCandidates = [...stats.values()].filter(s => s.type === 'local-candidate');
      const localCandidate = localCandidates.find(s => s.candidateType === 'relay') ?? localCandidates[0];
      return {
        localCandidate: localCandidate?.candidateType,
        localRelayProtocol: localCandidate?.relayProtocol ?? null,
        connectionState: pc.connectionState,
        dcState: dc?.readyState ?? 'missing',
        videoWidth: video?.videoWidth ?? 0,
        videoHeight: video?.videoHeight ?? 0,
        videoReadyState: video?.readyState ?? -1,
        videoPaused: video?.paused ?? null,
        videoMuted: video?.muted ?? null,
        videoDisplay: video ? getComputedStyle(video).display : null,
        hasSrcObject: Boolean(video?.srcObject),
        framesDecoded,
        bytesReceived,
      };
    });

  const waitUntil = async (predicate, label, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
      last = await getVideoStats();
      if (predicate(last)) return last;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`Timed out waiting for ${label}; last stats=${JSON.stringify(last)} offerErrors=${JSON.stringify(offerErrors)} pageErrors=${JSON.stringify(pageErrors)}`);
  };

  const beforeUpgrade = await waitUntil(
    (s) =>
      s.connectionState === 'connected' &&
      s.dcState === 'open' &&
      s.videoWidth === 640 &&
      s.videoHeight === 360 &&
      s.framesDecoded >= 8,
    'initial H.264 WebRTC streaming',
  );
  assert.equal(beforeUpgrade.connectionState, 'connected');
  assert.equal(beforeUpgrade.dcState, 'open');
  assert.equal(beforeUpgrade.videoWidth, 640);
  assert.equal(beforeUpgrade.videoHeight, 360);
  assert.ok(beforeUpgrade.framesDecoded >= 8, `expected >= 8 decoded H.264 frames, got ${beforeUpgrade.framesDecoded}`);
  assert.ok(iceExchanges >= 1, 'expected Trickle ICE exchange');
  daemon.remoteDesktop.signalingLost('chromium-viewer');
  assert.equal(daemon.remoteDesktop.getActiveSummary()?.lease, lease, 'keep connected media before the first heartbeat');

  await page.evaluate(() => {
    window.__cindyDc.send(
      JSON.stringify({
        sequence: 10,
        events: [{ kind: 'move', x: 0.25, y: 0.75 }],
      }),
    );
  });
  const mediaHbReply = await page.evaluate(
    (activeLease) =>
      new Promise((resolve, reject) => {
        const dc = window.__cindyDc;
        const timer = setTimeout(() => reject(new Error('media heartbeat timeout')), 5000);
        const handler = (ev) => {
          try {
            const parsed = JSON.parse(ev.data);
            if (parsed.type === 'reply' && parsed.id === 'e2e-hb-1') {
              clearTimeout(timer);
              dc.removeEventListener('message', handler);
              resolve(parsed);
            }
          } catch {}
        };
        dc.addEventListener('message', handler);
        dc.send(
          JSON.stringify({
            type: 'request',
            id: 'e2e-hb-1',
            request: { op: 'heartbeat', lease: activeLease },
          }),
        );
      }),
    lease,
  );
  assert.equal(mediaHbReply.ok, true);
  assert.equal(mediaHbReply.result.controlling, true);

  await page.evaluate(() => {
    window.__cindyMove.send(JSON.stringify({
      sequence: 700, after: 10, events: [{ kind: 'move', x: 0.35, y: 0.65 }],
    }));
  });
  await waitUntil(() => receivedInputs.some(e => e.kind === 'move' && e.x === 0.35), 'fast pointer movement');

  desktopV1.prepareForAppUpgrade('1.1.0');
  await new Promise((r) => setTimeout(r, 30));
  desktopV1.disconnect();
  await new Promise((r) => setTimeout(r, 50));

  await assert.rejects(
    () => daemon.routeInboundInvoke('chromium-viewer', 'maker:list-active', []),
    /CINDY_APP_UPGRADING|CINDY_UPSTREAM_DISCONNECTED/,
  );

  await page.evaluate(() => {
    window.__cindyDc.send(
      JSON.stringify({
        sequence: 11,
        events: [{ kind: 'key', code: 'KeyA', down: true }],
      }),
    );
  });

  const duringUpgrade = await waitUntil(
    (s) =>
      s.connectionState === 'connected' &&
      s.dcState === 'open' &&
      s.framesDecoded >= beforeUpgrade.framesDecoded + 10,
    'continuous H.264 decoding during Cindy upgrade',
    10_000,
  );
  assert.equal(duringUpgrade.connectionState, 'connected', 'WebRTC must NEVER drop during Cindy upgrade');
  assert.equal(duringUpgrade.dcState, 'open', 'DataChannel must stay open during Cindy upgrade');
  assert.ok(
    duringUpgrade.framesDecoded >= beforeUpgrade.framesDecoded + 10,
    'H.264 video frames must keep decoding continuously during Cindy upgrade',
  );
  assert.ok(
    receivedInputs.some((ev) => ev.kind === 'key' && ev.code === 'KeyA'),
    'input sent during Cindy upgrade must arrive at daemon',
  );

  await page.evaluate(() => {
    window.__cindyMove.send(JSON.stringify({
      sequence: 701, after: 10, events: [{ kind: 'move', x: 0.45, y: 0.55 }],
    }));
    window.__cindyMove.send(JSON.stringify({
      sequence: 702, after: 11, events: [{ kind: 'move', x: 0.55, y: 0.45 }],
    }));
  });
  await waitUntil(() => receivedInputs.some(e => e.x === 0.55), 'movement after reliable input');
  assert.ok(!receivedInputs.some(e => e.x === 0.45), 'stale pointer movement must be ignored');

  await request([{ op: 'stop', lease }]);
  await page.goto('about:blank');
  await probe?.prepare(page);
  const fresh = await request([
    { op: 'start', displayId: 'synthetic-1', control: true },
  ]);
  assert.ok(fresh.lease && fresh.lease !== lease);
  lease = fresh.lease;
  await page.goto(viewerUrl);
  const resumed = await waitUntil(s => s.framesDecoded >= 8 && s.dcState === 'open', 'fresh connection without desktop');
  if (forceTurn) {
    assert.equal(resumed.localCandidate, 'relay');
    if (forceTurnMode === 'tls') {
      assert.equal(resumed.localRelayProtocol, 'tls');
      assert.deepEqual(offerErrors, []);
    }
    assert.ok(iceRequests >= 2);
  }
  await page.evaluate(() => window.__cindyDc.send(JSON.stringify({
    sequence: 20, events: [{ kind: 'move', x: 0.7, y: 0.6 },
      { kind: 'key', code: 'KeyB', down: true }, { kind: 'key', code: 'KeyB', down: false }],
  })));
  await waitUntil(() => receivedInputs.some(e => e.x === 0.7) && receivedInputs.some(e => e.code === 'KeyB' && !e.down), 'input on fresh connection');
  const responseMs = await probe?.measure(page);
  desktopV2 = new RemoteDaemonBridgeClient({
    rootDir: daemonRoot,
    kind: 'desktop', desktopStandby: true,
    appVersion: '1.1.0',
    onInvoke: async (_src, channel) => ({ handledBy: 'desktop-1.1.0', channel }),
  });
  const welcome2 = await desktopV2.connect();
  assert.equal(welcome2.activeRemoteDesktop?.lease, lease);

  const bizAfter = await daemon.routeInboundInvoke('chromium-viewer', 'maker:list-active', []);
  assert.deepEqual(bizAfter, { handledBy: 'desktop-1.1.0', channel: 'maker:list-active' });

  const v2Dir = path.join(tmpRoot, 'daemon-v0.2.0');
  await fs.mkdir(v2Dir, { recursive: true });
  await fs.writeFile(path.join(v2Dir, 'daemon.mjs'), '// v0.2.0\n', 'utf8');
  const sha256 = await computeDirectorySha256(v2Dir);

  const staged = await desktopV2.stageDaemonUpgrade({
    version: '0.2.0',
    sourceDir: v2Dir,
    sha256,
  });
  assert.equal(staged.status, 'staged-waiting-idle');
  assert.deepEqual(staged.blockReasons, ['remote-desktop-active']);
  assert.equal(daemonRestarts.length, 0, 'daemon must NOT restart while Chromium viewer is connected');

  await request([
    { op: 'stop', lease },
  ]);
  clock += 500;
  const applied = await daemon.upgradeController.tryApplyIfIdle();
  assert.equal(applied.applied, true);
  assert.deepEqual(daemonRestarts, ['0.2.0']);
  assert.deepEqual(pageErrors, [], `unexpected browser errors: ${pageErrors.join('; ')}`);

  console.log(
    JSON.stringify({
      ok: true,
      responseMs,
      framesAfterReconnect: resumed.framesDecoded, iceRequests, candidate: resumed.localCandidate,
      relayProtocol: resumed.localRelayProtocol,
      framesBeforeUpgrade: beforeUpgrade.framesDecoded,
      framesDuringUpgrade: duringUpgrade.framesDecoded,
      bytesReceived: duringUpgrade.bytesReceived,
      videoSize: `${duringUpgrade.videoWidth}x${duringUpgrade.videoHeight}`,
      iceExchanges,
      streamingEvents,
      receivedInputsCount: receivedInputs.length,
      daemonRestartedAfterIdleTo: daemonRestarts[0],
    }),
  );
} finally {
  desktopV1?.disconnect();
  desktopV2?.disconnect();
  await browser?.close().catch(() => {});
  turn?.stdin.end();
  relay?.close();
  httpServer.close();
  await daemon.close();
  await fs.rm(tmpRoot, { recursive: true, force: true });
}
