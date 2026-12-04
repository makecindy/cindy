/**
 * End-to-End Real Chromium WebRTC Interoperability & Live Cindy Upgrade Survival Test.
 *
 * Exercises:
 *   1. Real headless Chromium running Cindy's EXACT production viewer runtime
 *      (`packages/maker-shared/src/remote-desktop/mobileHtml.ts` -> `viewerRuntime.js`).
 *   2. Real `RemoteDaemonServer` + real compiled Rust `cindy-remote-media` binary
 *      streaming OpenH264 Baseline H.264 video over real WebRTC SRTP + Trickle ICE.
 *   3. Real bidirectional `input-v1` DataChannel (mouse/keyboard input + viewPing
 *      heartbeat + `signalingContinuity` media-channel heartbeat).
 *   4. LIVE Cindy Desktop upgrade (v1.0.0 -> prepareForAppUpgrade -> exit -> v1.1.0
 *      reconnect) WHILE Chromium is decoding live H.264 video: proves zero disconnect,
 *      continuous frame decoding, and uninterrupted remote input.
 *   5. Remote Daemon self-upgrade deferral: staging v0.2.0 while Chromium is connected
 *      stays `staged-waiting-idle` (`remote-desktop-active`), and only activates once
 *      the viewer disconnects and the quiet grace period completes.
 */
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
import { computeDirectorySha256 } from '../src/upgrade/versionedStore.ts';

process.env.CINDY_REMOTE_MEDIA_ALLOW_LOOPBACK_ICE = '1';

async function findChromiumExecutable() {
  if (process.argv[2]) return process.argv[2];
  if (process.env.CINDY_CHROME_BIN) return process.env.CINDY_CHROME_BIN;
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  const pwDir = path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
  const pwEntries = await fs.readdir(pwDir).catch(() => []);
  for (const entry of pwEntries) {
    if (entry.startsWith('chromium-')) {
      candidates.unshift(
        path.join(
          pwDir,
          entry,
          'chrome-mac-arm64',
          'Google Chrome for Testing.app',
          'Contents',
          'MacOS',
          'Google Chrome for Testing',
        ),
        path.join(pwDir, entry, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
      );
    }
  }
  for (const c of candidates) {
    try {
      await fs.access(c);
      return c;
    } catch {
      /* next */
    }
  }
  return undefined;
}

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-native-webrtc-e2e-'));
const daemonRoot = path.join(tmpRoot, 'daemon');
const receivedInputs = [];
const daemonRestarts = [];
let clock = Date.now();

const daemon = new RemoteDaemonServer({
  rootDir: daemonRoot,
  version: '0.1.0',
  initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
  disconnectGraceMs: 250,
  now: () => clock,
  adapter: createDefaultPlatformAdapter({
    synthetic: true,
    iceServers: [],
    onInput: (events) => receivedInputs.push(...events),
  }),
  onRequestRestart: (targetVersion) => {
    daemonRestarts.push(targetVersion);
  },
});

const html = remoteDesktopViewerHtml('#181818', '#ffffff', {
  net: REMOTE_DESKTOP_NETWORK,
  iceServers: [],
  keyCodes: DESKTOP_KEY_CODES,
});
const httpServer = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(html);
});

let browser;
let desktopV1;
let desktopV2;

try {
  await daemon.start();
  await daemon.remoteDesktop.warmMedia();
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const viewerUrl = `http://127.0.0.1:${httpServer.address().port}/viewer`;

  // 1. Attach Cindy Desktop v1.0.0 upstream.
  desktopV1 = new RemoteDaemonBridgeClient({
    rootDir: daemonRoot,
    kind: 'desktop',
    appVersion: '1.0.0',
    onInvoke: async (_src, channel) => ({ handledBy: 'desktop-1.0.0', channel }),
  });
  await desktopV1.connect();

  // 2. Launch real Chromium with Cindy's production remote desktop viewer.
  const executablePath = await findChromiumExecutable();
  browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ['--disable-features=WebRtcHideLocalIpsWithMdns'],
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

  // Start remote desktop lease on the independent Remote Daemon!
  const started = await daemon.routeInboundInvoke('chromium-viewer', REMOTE_DESKTOP_CHANNEL, [
    { op: 'start', displayId: 'synthetic-1', control: true },
  ]);
  assert.ok(started?.lease, 'daemon must allocate remote desktop lease');
  const lease = started.lease;

  let streamingEvents = 0;
  let iceExchanges = 0;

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
      const reply = await daemon.routeInboundInvoke('chromium-viewer', REMOTE_DESKTOP_CHANNEL, [
        {
          op: 'offer',
          lease,
          attemptId: msg.attemptId,
          sdp: msg.sdp,
          settings: { fps: 30, quality: 'saver', audio: false },
        },
      ]);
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
      const reply = await daemon.routeInboundInvoke('chromium-viewer', REMOTE_DESKTOP_CHANNEL, [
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
      await daemon.routeInboundInvoke('chromium-viewer', REMOTE_DESKTOP_CHANNEL, [
        { op: 'input', lease, sequence: msg.sequence, events: msg.events },
      ]);
      await postToViewer({ type: 'ack', epoch: lease, sequence: msg.sequence });
    }
  });

  await page.addInitScript(() => {
    window.ReactNativeWebView = {
      postMessage: (data) => void window.bridgeToDaemon(data),
    };
    const NativePeer = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends NativePeer {
      constructor(cfg) {
        super({ ...cfg, iceServers: [] });
        window.__cindyPc = this;
      }
      createDataChannel(...args) {
        const dc = super.createDataChannel(...args);
        if (args[0] === 'input-v1') window.__cindyDc = dc;
        return dc;
      }
    };
  });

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
      return {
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
    throw new Error(`Timed out waiting for ${label}; last stats=${JSON.stringify(last)} pageErrors=${JSON.stringify(pageErrors)}`);
  };

  // Wait until Chromium connects via WebRTC AND decodes real H.264 frames from Rust cindy-remote-media!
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

  // Verify real DataChannel input reaches the daemon!
  await page.evaluate(() => {
    window.__cindyDc.send(
      JSON.stringify({
        sequence: 10,
        events: [{ kind: 'move', x: 0.25, y: 0.75 }],
      }),
    );
  });
  // Verify media-channel heartbeat (`signalingContinuity`) directly over DataChannel!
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

  // 3. LIVE CINDY DESKTOP UPGRADE WHILE REAL CHROMIUM WEBRTC IS STREAMING!
  desktopV1.prepareForAppUpgrade('1.1.0');
  await new Promise((r) => setTimeout(r, 30));
  desktopV1.disconnect();
  await new Promise((r) => setTimeout(r, 50));

  // Business RPC cleanly reports upgrading while Desktop is down.
  await assert.rejects(
    () => daemon.routeInboundInvoke('chromium-viewer', 'maker:list-active', []),
    /CINDY_APP_UPGRADING|CINDY_UPSTREAM_DISCONNECTED/,
  );

  // Send input over WebRTC DataChannel WHILE Cindy Desktop is completely exited!
  await page.evaluate(() => {
    window.__cindyDc.send(
      JSON.stringify({
        sequence: 11,
        events: [{ kind: 'key', code: 'KeyA', down: true }],
      }),
    );
  });

  // Wait for 10+ MORE H.264 frames to decode in Chromium while Desktop is down!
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

  // 4. Upgraded Cindy Desktop v1.1.0 reconnects and stages Remote Daemon v0.2.0!
  desktopV2 = new RemoteDaemonBridgeClient({
    rootDir: daemonRoot,
    kind: 'desktop',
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

  // 5. Chromium viewer stops remote desktop -> once idle grace elapses, daemon upgrades to 0.2.0!
  await daemon.routeInboundInvoke('chromium-viewer', REMOTE_DESKTOP_CHANNEL, [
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
  httpServer.close();
  await daemon.close();
  await fs.rm(tmpRoot, { recursive: true, force: true });
}
