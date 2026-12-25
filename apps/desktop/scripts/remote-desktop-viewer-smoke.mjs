/* global process, URL, window, document, console, Event, RTCPeerConnection, setInterval, clearInterval, setTimeout, clearTimeout, getComputedStyle, innerWidth */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

const origin = new URL(process.argv[2]);
assert(['http:', 'https:'].includes(origin.protocol));
assert(['localhost', '127.0.0.1'].includes(origin.hostname));
const controllerPlatform = process.argv[4] ?? 'win32';
assert(['win32', 'darwin'].includes(controllerPlatform));
const artifacts = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-viewer-smoke-'));
const browser = await chromium.launch({
  executablePath: process.argv[3],
  headless: true,
  args: ['--disable-features=WebRtcHideLocalIpsWithMdns'],
});
try {
  const context = await browser.newContext({
    viewport: { width: 1180, height: 780 },
    colorScheme: 'light',
    serviceWorkers: 'block',
  });
  await context.route(
    (url) => url.origin !== origin.origin,
    (route) => route.abort('blockedbyclient'),
  );
  const socketOrigin = origin.origin.replace(/^http/, 'ws');
  await context.routeWebSocket(
    (url) => url.origin !== socketOrigin,
    (socket) => socket.close(),
  );
  const host = await context.newPage(),
    viewer = await context.newPage();
  const hostUrl = new URL('/remote-desktop-smoke-host', origin.origin).href;
  await host.route(hostUrl, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<canvas width="1280" height="720"></canvas>',
    }),
  );
  const errors = [];
  host.on('pageerror', (error) => errors.push('host: ' + error.message));
  viewer.on('pageerror', (error) => errors.push('viewer: ' + error.message));
  await host.goto(hostUrl);
  await host.evaluate(() => {
    window.inputs = [];
    window.inputRoutes = { bridge: [], datachannel: [] };
  });
  const requests = [];
  const lease = 'test-lease';
  const offers = [];
  let controlling = false;
  let relayJpeg = null;
  let offerGate;
  await viewer.exposeFunction('viewerRequest', async (request) => {
    requests.push(request.op);
    switch (request.op) {
      case 'capabilities':
        return {
          version: 1,
          enabled: true,
          canControl: true,
          clipboardText: true,
          automaticReconnect: true,
          videoSettings: true,
          extendedKeys: true,
          switchInputSource: true,
          platform: 'win32',
          displays: [
            {
              id: 'one',
              name: 'PG32UCDP — a long monitor name that must stay inside the selector',
              width: 1280,
              height: 720,
            },
            { id: 'two', name: 'Second monitor', width: 1920, height: 1080 },
          ],
        };
      case 'start':
        return {
          lease,
          controlling: false,
          display: { id: 'one', width: 1280, height: 720 },
        };
      case 'control':
        controlling = request.enabled;
        return { controlling: request.enabled };
      case 'heartbeat':
        return { controlling };
      case 'switchInputSource':
        return { switched: true };
      case 'input':
        await host.evaluate((events) => {
          window.inputs.push(...events);
          window.inputRoutes.bridge.push(...events);
        }, request.events);
        return { ok: true };
      case 'frame':
        return { jpeg: request.lease === lease ? relayJpeg : null };
      case 'stop':
        return { ok: true };
      case 'offer':
        if (offerGate) await offerGate.promise;
        offers.push({ lease: request.lease, settings: request.settings });
        return {
          sdp: await host.evaluate(async (sdp) => {
            window.peer?.close();
            clearInterval(window.paint);
            const canvas = document.querySelector('canvas'),
              ctx = canvas.getContext('2d');
            let tick = 0;
            window.paint = setInterval(() => {
              ctx.fillStyle = '#eee';
              ctx.fillRect(0, 0, 1280, 720);
              ctx.fillStyle = '#222';
              ctx.font = '36px sans-serif';
              ctx.fillText('Local WebRTC test · ' + ++tick, 50, 90);
            }, 60);
            const rtc = new RTCPeerConnection({ iceServers: [] });
            window.peer = rtc;
            const stream = (window.stream ??= canvas.captureStream(15));
            stream.getTracks().forEach((track) => rtc.addTrack(track, stream));
            rtc.ondatachannel = ({ channel }) => {
              channel.onmessage = ({ data }) => {
                const events = JSON.parse(data).events;
                window.inputs.push(...events);
                window.inputRoutes.datachannel.push(...events);
              };
            };
            await rtc.setRemoteDescription({ type: 'offer', sdp });
            await rtc.setLocalDescription(await rtc.createAnswer());
            if (rtc.iceGatheringState !== 'complete')
              await new Promise((resolve) => {
                const timer = setTimeout(resolve, 5000);
                rtc.onicegatheringstatechange = () => {
                  if (rtc.iceGatheringState === 'complete') {
                    clearTimeout(timer);
                    resolve();
                  }
                };
              });
            return rtc.localDescription.sdp;
          }, request.sdp),
        };
      default:
        return {};
    }
  });
  await viewer.addInitScript((controllerPlatform) => {
    window.viewerPeers = [];
    const NativePeerConnection = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends NativePeerConnection {
      constructor(config) {
        super({ ...config, iceServers: [] });
        this.initialIceServerCount = this.getConfiguration().iceServers.length;
        window.viewerPeers.push(this);
      }
      setConfiguration(config) {
        super.setConfiguration({ ...config, iceServers: [] });
      }
      createDataChannel(...args) {
        const channel = super.createDataChannel(...args);
        if (channel.label === 'input-v1') this.inputChannel = channel;
        return channel;
      }
    };
    const noop = () => {},
      off = () => noop;
    const scope = {
      target: { deviceId: 'test-host', name: 'Test computer' },
      generation: 1,
      active: true,
    };
    window.clipboardActions = [];
    window.confirmedCloses = [];
    window.viewerPreferences = {
      audio: true,
      idleTimeoutMinutes: 5,
      privacyScreen: false,
      hostMute: false,
      clipboardSync: false,
      lockOnExit: false,
      connectionRoute: 'auto',
      localIme: false,
    };
    window.electronAPI = {
      platform: controllerPlatform,
      preferredSystemLocale: 'en',
      logToMain: noop,
      appearanceSettings: { getSync: () => null, onChanged: off },
      localThemes: {
        listSync: () => ({ success: true, themes: [], diagnostics: [] }),
        onChanged: off,
      },
      authHasPersistedSessionHintSync: () => true,
      appShortcuts: {
        getState: () => ({ overrides: {}, platform: controllerPlatform }),
        onChanged: off,
      },
      theme: { applyVibrancy: noop },
      getFullscreenState: async () => false,
      onFullscreenChange: (listener) => {
        window.applyViewerFullscreen = listener;
        return noop;
      },
      windowMinimize: noop,
      windowMaximize: noop,
      windowClose: noop,
      remoteDesktopViewer: {
        state: async () => scope,
        onActive: off,
        onLocale: (listener) => {
          window.applyViewerLocale = listener;
          return noop;
        },
        rendererReady: async () => {},
        presentationReady: async () => {},
        request: (_generation, request) => window.viewerRequest(request),
        ice: async () => ({ kind: 'stun' }),
        inputFocus: async () => {},
        close: async (generation) => {
          window.confirmedCloses.push(generation);
        },
        onCloseRequested: (listener) => {
          window.requestViewerClose = () => listener(scope.generation);
          return noop;
        },
        fullscreen: async () => {},
        preferences: async (_generation, patch) => {
          if (patch && typeof patch === 'object') {
            window.viewerPreferences = { ...window.viewerPreferences, ...patch };
          }
          return { ...window.viewerPreferences };
        },
        clipboard: async (_generation, action) => {
          window.clipboardActions.push(action);
        },
      },
    };
  }, controllerPlatform);
  await viewer.goto(new URL('/?remoteDesktopViewer=1', origin.origin).href);
  await viewer.waitForFunction(
    () => document.querySelector('video')?.videoWidth > 0,
    {},
    { timeout: 25000 },
  );
  const labels = await viewer.evaluate(async () => {
    const catalog = (await import('/i18n/index.ts')).default;
    return {
      close: catalog.t('titleBar.close'),
      cancel: catalog.t('commonUi.confirmDialog.cancel'),
      disconnect: catalog.t('remoteDesktop.disconnect'),
      displayPanel: catalog.t('remoteDesktop.viewer.displayPanel'),
      showInfo: catalog.t('remoteDesktop.viewer.showConnectionInfo'),
      switchInputSource: catalog.t('remoteDesktop.viewer.switchInputSource'),
      localIme: catalog.t('remoteDesktop.viewer.localIme'),
      direct: catalog.t('remoteDesktop.directConnection'),
      relay: catalog.t('remoteDesktop.screenshotRelay'),
    };
  });
  const toolbar = viewer.locator('header');
  const transport = toolbar.locator('.remote-viewer-toolbar-network');
  const overlay = viewer.locator('.remote-viewer-network-overlay');
  const openMediaPanel = async (name) => {
    await toolbar.getByRole('button', { name, exact: true }).click();
    const panel = viewer.getByRole('dialog', { name, exact: true });
    await panel.waitFor();
    return panel;
  };
  await transport.filter({ hasText: labels.direct }).waitFor({ timeout: 25000 });
  assert.equal(await overlay.count(), 0, 'connection details start hidden on the picture');
  const readVideoStats = () =>
    viewer.evaluate(async () => {
      const peer = window.viewerPeers.at(-1);
      const stats = [...(await peer.getStats()).values()].find(
        (report) => report.type === 'inbound-rtp' && report.kind === 'video',
      );
      return {
        peers: window.viewerPeers.length,
        connection: peer.connectionState,
        width: document.querySelector('video').videoWidth,
        framesDecoded: stats?.framesDecoded ?? 0,
        bytesReceived: stats?.bytesReceived ?? 0,
      };
    });
  const initialVideo = await readVideoStats();
  assert(initialVideo.framesDecoded > 0 && initialVideo.bytesReceived > 0);
  const stage = await viewer.locator('#stage').boundingBox();
  assert(stage);
  assert.equal(
    await viewer.locator('#stage').evaluate((element) => getComputedStyle(element).cursor),
    'default',
  );
  assert(await viewer.locator('#cursor').isHidden(), 'the local pointer has no duplicate overlay');
  await viewer.mouse.move(stage.x + 400, stage.y + 300);
  await host.waitForFunction(() => window.inputs.some((event) => event.kind === 'move'));
  await viewer.mouse.down();
  await host.waitForFunction(() =>
    window.inputs.some((event) => event.kind === 'button' && event.button === 0 && event.down),
  );
  await viewer.mouse.move(stage.x + 520, stage.y + 370, { steps: 5 });
  await viewer.mouse.up();
  await host.waitForFunction(() =>
    window.inputs.some((event) => event.kind === 'button' && event.button === 0 && !event.down),
  );
  const mouseEvents = await host.evaluate(() => window.inputs);
  const down = mouseEvents.findIndex((event) => event.kind === 'button' && event.down);
  const up = mouseEvents.findIndex(
    (event, index) => index > down && event.kind === 'button' && !event.down,
  );
  assert(
    mouseEvents.slice(down + 1, up).some((event) => event.kind === 'move'),
    'drag moves reach the host while the button is held',
  );
  assert(
    !mouseEvents.slice(down + 1, up).some((event) => event.kind === 'release'),
    'focus does not cancel a held mouse button',
  );
  assert.equal(
    await viewer.evaluate(() => document.activeElement?.id),
    'stage',
    'default remote IME focuses stage instead of local textarea',
  );
  await viewer.keyboard.type('desktop');
  await host.waitForFunction(() =>
    window.inputs.some((event) => event.kind === 'key' && event.code === 'KeyP' && !event.down),
  );
  assert(
    await host.evaluate(
      () =>
        window.inputs.some((event) => event.kind === 'key' && event.code === 'KeyD' && event.down) &&
        !window.inputs.some((event) => event.kind === 'text'),
    ),
    'remote IME forwards printable letters as physical keys',
  );
  await viewer.keyboard.press('ShiftRight');
  await viewer.keyboard.press('CapsLock');
  await host.waitForFunction(
    () =>
      window.inputs.some((event) => event.kind === 'key' && event.code === 'ShiftRight' && !event.down) &&
      window.inputs.some((event) => event.kind === 'key' && event.code === 'CapsLock' && !event.down),
  );
  const switchImeButton = toolbar.getByRole('button', {
    name: labels.switchInputSource,
    exact: true,
  });
  await switchImeButton.click();
  await viewer.waitForFunction(() => document.activeElement?.id === 'stage');
  assert(
    requests.includes('switchInputSource'),
    'toolbar switcher calls host switchInputSource and restores stage focus',
  );
  await viewer.waitForFunction(() => window.viewerPeers.at(-1).inputChannel.readyState === 'open');
  await viewer.keyboard.press('ArrowRight');
  await host.waitForFunction(() =>
    window.inputRoutes.datachannel.some(
      (event) => event.kind === 'key' && event.code === 'ArrowRight' && !event.down,
    ),
  );
  await viewer.evaluate(() => window.viewerPeers.at(-1).inputChannel.close());
  await viewer.waitForFunction(
    () => window.viewerPeers.at(-1).inputChannel.readyState === 'closed',
  );
  const bridgedRequests = requests.filter((op) => op === 'input').length;
  const bridgedInputs = await host.evaluate(() => window.inputRoutes.bridge.length);
  await viewer.mouse.move(stage.x + 480, stage.y + 330);
  await viewer.keyboard.type('bridge');
  await host.waitForFunction((before) => {
    const events = window.inputRoutes.bridge.slice(before);
    return (
      events.some((event) => event.kind === 'move') &&
      events.some((event) => event.kind === 'key' && event.code === 'KeyB' && event.down)
    );
  }, bridgedInputs);
  assert(
    requests.filter((op) => op === 'input').length > bridgedRequests,
    'mouse and keyboard input fall back to the preload bridge when the data channel closes',
  );
  const imeMedia = await openMediaPanel(labels.displayPanel);
  const localImeSwitch = imeMedia.getByRole('switch', { name: labels.localIme, exact: true });
  assert.equal(await localImeSwitch.getAttribute('aria-checked'), 'false');
  await localImeSwitch.click();
  assert.equal(await localImeSwitch.getAttribute('aria-checked'), 'true');
  assert(await switchImeButton.isDisabled(), 'remote IME switcher disables while local IME is on');
  await viewer.keyboard.press('Escape');
  await imeMedia.waitFor({ state: 'hidden' });
  await viewer.locator('#stage').click({ position: { x: 200, y: 150 } });
  await viewer.waitForFunction(() => document.activeElement?.id === 'keyboard-input');
  await viewer.evaluate(() => {
    const input = document.getElementById('keyboard-input');
    input.dispatchEvent(new window.CompositionEvent('compositionstart', { data: 'f', bubbles: true }));
    input.value = '\u200bfang dong';
    input.dispatchEvent(
      new window.CompositionEvent('compositionupdate', { data: 'fang dong', bubbles: true }),
    );
  });
  const imeBar = viewer.locator('.remote-viewer-ime-bar[data-composing="true"]');
  await imeBar.waitFor();
  assert.equal((await imeBar.innerText()).trim(), 'fang dong');
  const imeBarBounds = await imeBar.boundingBox();
  const imeViewport = viewer.viewportSize();
  assert(
    imeBarBounds &&
      imeViewport &&
      Math.abs(imeBarBounds.x + imeBarBounds.width / 2 - imeViewport.width / 2) < 8,
    'local IME preedit bar stays centered above the bottom edge',
  );
  await viewer.screenshot({
    animations: 'disabled',
    path: path.join(artifacts, 'local-ime-preedit.png'),
  });
  const textBefore = await host.evaluate(
    () => window.inputs.filter((event) => event.kind === 'text').length,
  );
  await viewer.evaluate(() => {
    const input = document.getElementById('keyboard-input');
    input.value = '\u200b房东';
    input.dispatchEvent(new window.CompositionEvent('compositionend', { bubbles: true }));
  });
  await host.waitForFunction(
    (before) =>
      window.inputs.filter((event) => event.kind === 'text').slice(before).some((e) => e.text === '房东'),
    textBefore,
  );
  assert.equal(await imeBar.count(), 0, 'preedit bar hides after composition commits');
  const imeMediaOff = await openMediaPanel(labels.displayPanel);
  await imeMediaOff.getByRole('switch', { name: labels.localIme, exact: true }).click();
  assert(await switchImeButton.isEnabled(), 'remote IME switcher re-enables after local IME turns off');
  await viewer.keyboard.press('Escape');
  await imeMediaOff.waitFor({ state: 'hidden' });
  const checkSelect = async (trigger, screenshot) => {
    await trigger.hover({ trial: true });
    const control = await trigger.boundingBox();
    await trigger.click();
    const menu = viewer.getByRole('listbox');
    await menu.waitFor();
    await viewer.keyboard.press('ArrowDown');
    await viewer.screenshot({ animations: 'disabled', path: path.join(artifacts, screenshot) });
    const panel = await menu.boundingBox();
    const viewport = viewer.viewportSize();
    assert(control && panel && viewport);
    assert(Math.abs(control.width - panel.width) < 1, 'menu matches its trigger width');
    assert(
      panel.x >= 0 && panel.x + panel.width <= viewport.width,
      'menu stays within horizontal bounds',
    );
    assert(
      panel.y >= 0 && panel.y + panel.height <= viewport.height,
      'menu stays within vertical bounds',
    );
    assert(
      await menu.evaluate((element) => element.scrollWidth <= element.clientWidth),
      'long options wrap inside the menu',
    );
    await viewer.keyboard.press('Escape');
    await menu.waitFor({ state: 'hidden' });
    await viewer.waitForFunction(() => document.activeElement?.getAttribute('role') === 'combobox');
  };
  const media = await openMediaPanel(labels.displayPanel);
  const showInfo = media.getByRole('switch', { name: labels.showInfo, exact: true });
  assert.equal(await showInfo.getAttribute('aria-checked'), 'false');
  await media.locator('.remote-viewer-network').filter({ hasText: labels.direct }).waitFor();
  await checkSelect(media.getByRole('combobox'), 'display-select.png');
  await showInfo.click();
  assert.equal(await showInfo.getAttribute('aria-checked'), 'true');
  await viewer.keyboard.press('Escape');
  await media.waitFor({ state: 'hidden' });
  await overlay.filter({ hasText: labels.direct }).waitFor();
  await overlay.locator('.remote-viewer-latency').waitFor();
  const liveQuality = overlay.locator('.remote-viewer-quality').filter({ hasText: 'FPS' });
  const peerCount = () => viewer.evaluate(() => window.viewerPeers.length);
  const checkVideoSettings = async (fps, previousPeers) => {
    await viewer.waitForFunction(
      (count) => {
        const peer = window.viewerPeers.at(-1);
        const video = document.querySelector('#video');
        const track = video.srcObject?.getVideoTracks()[0];
        return (
          window.viewerPeers.length > count &&
          peer.connectionState === 'connected' &&
          video.videoWidth > 0 &&
          track?.readyState === 'live' &&
          peer.getReceivers().some((receiver) => receiver.track === track)
        );
      },
      previousPeers,
      { timeout: 25000 },
    );
    await liveQuality.waitFor({ timeout: 25000 });
    const stats = await readVideoStats();
    assert(stats.framesDecoded > 0 && stats.bytesReceived > 0, 'the active peer decodes video');
    assert.deepEqual(
      requests.filter((op) => op === 'start' || op === 'stop'),
      ['start'],
    );
    assert(
      offers.every((offer) => offer.lease === lease),
      'all offers retain the desktop lease',
    );
    const offeredSettings = offers.at(-1)?.settings;
    assert.equal(offeredSettings?.fps, fps, 'the host receives the requested frame rate');
    assert.equal(offeredSettings?.quality, 'auto', 'the host receives automatic quality');
  };
  await checkVideoSettings(30, 0);
  assert(
    !(await host.evaluate(() => window.inputs)).some(
      (event) => event.kind === 'key' && ['ArrowDown', 'Escape'].includes(event.code),
    ),
    'menu keyboard navigation never reaches the remote computer',
  );
  const checkSegmented = async (name, option, screenshot) => {
    const group = settings.getByRole('radiogroup', { name, exact: true });
    const choice = group.getByRole('radio', { name: option, exact: true });
    await choice.click();
    assert((await choice.getAttribute('aria-checked')) === 'true', `${name} keeps ${option}`);
    const bounds = await group.boundingBox();
    const viewport = viewer.viewportSize();
    assert(bounds && viewport, `${name} is visible`);
    assert(
      bounds.x >= 0 && bounds.x + bounds.width <= viewport.width,
      `${name} stays within horizontal bounds`,
    );
    await viewer.screenshot({ animations: 'disabled', path: path.join(artifacts, screenshot) });
  };
  const checkExitDialog = async (theme) => {
    if (controllerPlatform === 'darwin') await viewer.evaluate(() => window.requestViewerClose());
    else await toolbar.getByRole('button', { name: labels.close, exact: true }).click();
    const dialog = viewer.getByRole('alertdialog');
    await dialog.getByRole('button', { name: labels.disconnect, exact: true }).waitFor();
    assert.deepEqual(await viewer.evaluate(() => window.confirmedCloses), []);
    await viewer.screenshot({
      animations: 'disabled',
      path: path.join(artifacts, 'exit-' + theme + '.png'),
    });
    await dialog.getByRole('button', { name: labels.cancel, exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(await viewer.evaluate(() => window.confirmedCloses), []);
  };
  await viewer.screenshot({ animations: 'disabled', path: path.join(artifacts, 'light.png') });
  await checkExitDialog('light');
  await viewer.locator('#stage').click();
  const modifier = controllerPlatform === 'darwin' ? 'Meta' : 'Control';
  const shortcutCodes = [modifier + 'Left', 'KeyC', 'KeyV'];
  const shortcutStart = await host.evaluate(() => window.inputs.length);
  await viewer.keyboard.press(modifier + '+c');
  await viewer.keyboard.press(modifier + '+v');
  const shortcutKeys = () =>
    host.evaluate(
      ({ start, codes }) =>
        window.inputs
          .slice(start)
          .filter((event) => event.kind === 'key' && codes.includes(event.code))
          .map((event) => (event.down ? '+' : '-') + event.code),
      { start: shortcutStart, codes: shortcutCodes },
    );
  await host.waitForFunction(
    ({ start, codes }) =>
      window.inputs
        .slice(start)
        .filter((event) => event.kind === 'key' && codes.includes(event.code)).length >= 8,
    { start: shortcutStart, codes: shortcutCodes },
  );
  assert.deepEqual(
    await shortcutKeys(),
    ['KeyC', 'KeyV'].flatMap((code) => [
      '+' + shortcutCodes[0],
      '+' + code,
      '-' + code,
      '-' + shortcutCodes[0],
    ]),
  );
  assert.deepEqual(await viewer.evaluate(() => window.clipboardActions), []);
  await viewer.evaluate(async () => {
    const { themeService } = await import('/themes/theme-service.ts');
    const { cindyDark } = await import('/themes/builtin/cindy-dark.ts');
    themeService.applyTheme(cindyDark);
  });
  await viewer.screenshot({ animations: 'disabled', path: path.join(artifacts, 'dark.png') });
  await checkExitDialog('dark');
  offerGate = Promise.withResolvers();
  try {
    relayJpeg = await host.evaluate(() => {
      clearInterval(window.paint);
      window.peer.close();
      const canvas = document.querySelector('canvas');
      canvas.getContext('2d').fillText('Screenshot relay', 50, 160);
      return canvas.toDataURL('image/jpeg').split(',')[1];
    });
    await viewer.evaluate(() => {
      const peer = window.viewerPeers.at(-1);
      peer.close();
      peer.dispatchEvent(new Event('connectionstatechange'));
    });
    await overlay.filter({ hasText: labels.relay }).waitFor({ timeout: 12000 });
    await viewer.waitForFunction(
      (jpeg) => {
        const image = document.querySelector('#image');
        return (
          image.complete &&
          image.naturalWidth === 1280 &&
          image.naturalHeight === 720 &&
          image.currentSrc === 'data:image/jpeg;base64,' + jpeg
        );
      },
      relayJpeg,
      { timeout: 12000 },
    );
    assert(await viewer.locator('#image').isVisible(), 'the relay JPEG is visible');
    assert(await viewer.locator('#video').isHidden(), 'video cannot cover the relay JPEG');
    assert.equal(
      await overlay.locator('.remote-viewer-latency, .remote-viewer-quality').count(),
      0,
      'screenshots do not inherit video RTT or quality measurements',
    );
    await viewer.screenshot({
      animations: 'disabled',
      path: path.join(artifacts, 'screenshot-relay.png'),
    });
  } finally {
    offerGate.resolve();
    offerGate = undefined;
  }
  await overlay.filter({ hasText: labels.direct }).waitFor({ timeout: 25000 });
  relayJpeg = null;
  assert.equal(
    requests.filter((op) => op === 'start').length,
    1,
    'media recovery must retain its lease',
  );
  assert(await viewer.locator('#video').isVisible(), 'recovered WebRTC video is visible');
  assert(
    (await viewer.locator('#image').isHidden()) ||
      (await viewer.evaluate(() => {
        const video = document.querySelector('#video');
        const image = document.querySelector('#image');
        return Number(getComputedStyle(video).zIndex) > Number(getComputedStyle(image).zIndex);
      })),
    'the recovered video must be above the last relay screenshot',
  );
  const recoveredVideo = await readVideoStats();
  assert(recoveredVideo.peers > initialVideo.peers, 'media recovery creates a new peer');
  assert.equal(recoveredVideo.connection, 'connected');
  assert(
    recoveredVideo.width > 0 &&
      recoveredVideo.framesDecoded > 0 &&
      recoveredVideo.bytesReceived > 0,
    'media recovery must decode new WebRTC frames, not just retain the old frame',
  );
  assert.deepEqual(errors, []);
  await viewer.evaluate(() => window.applyViewerLocale('zh-CN'));
  const settings = await openMediaPanel('影音');
  await settings.getByRole('radiogroup', { name: '帧率', exact: true }).waitFor();
  assert.equal(
    await settings
      .getByRole('switch', { name: '在画面上显示连接信息', exact: true })
      .getAttribute('aria-checked'),
    'true',
  );
  assert(
    (await transport.innerText()).includes('电脑直连'),
    'the toolbar identifies the active transport',
  );
  assert(
    (await overlay.innerText()).includes('电脑直连'),
    'the picture follows the viewer language',
  );
  assert(
    !/\?{2,}|\uFFFD/u.test(await settings.innerText()),
    'Chinese settings must remain readable',
  );
  await viewer.screenshot({
    animations: 'disabled',
    path: path.join(artifacts, 'settings-zh-dark.png'),
  });
  const before60 = await peerCount();
  await checkSegmented('帧率', '60 fps', 'fps-segmented-zh-dark.png');
  await viewer.evaluate(async () => {
    const { themeService } = await import('/themes/theme-service.ts');
    const { cindyLight } = await import('/themes/builtin/cindy-light.ts');
    themeService.applyTheme(cindyLight);
  });
  await viewer.screenshot({
    animations: 'disabled',
    path: path.join(artifacts, 'settings-zh-light.png'),
  });
  await checkSegmented('画质', '自动', 'quality-segmented-zh-light.png');
  const closeSettings = async () => {
    await settings.getByRole('button', { name: '关闭', exact: true }).click();
    await settings.waitFor({ state: 'hidden' });
  };
  await closeSettings();
  await checkVideoSettings(60, before60);
  const desktopButton = toolbar.getByRole('button', { name: '桌面', exact: true });
  assert(await desktopButton.isEnabled(), 'desktop viewer opens with control');
  assert.equal(
    requests.filter((op) => op === 'start').length,
    1,
    'locale updates retain the desktop lease',
  );
  await viewer.setViewportSize({ width: 720, height: 420 });
  await overlay.filter({ hasText: '电脑直连' }).waitFor({ timeout: 25000 });
  assert(await transport.isHidden(), 'the compact toolbar leaves transport details to the picture');
  const bounds = await overlay.boundingBox();
  assert(
    bounds &&
      bounds.x >= 0 &&
      bounds.x + bounds.width <= 720 &&
      bounds.y >= 0 &&
      bounds.y + bounds.height <= 420,
    'transport remains visible at minimum window width',
  );
  await viewer.screenshot({
    animations: 'disabled',
    path: path.join(artifacts, 'transport-compact.png'),
  });
  await viewer.setViewportSize({ width: 480, height: 420 });
  await openMediaPanel('影音');
  await settings.hover({ trial: true });
  const toolbarBounds = await toolbar.boundingBox();
  const settingsBounds = await settings.boundingBox();
  assert(
    await toolbar.evaluate((element) => element.scrollWidth <= innerWidth),
    'wrapped toolbar does not overflow',
  );
  assert(
    toolbarBounds &&
      settingsBounds &&
      settingsBounds.y >= toolbarBounds.y + toolbarBounds.height &&
      settingsBounds.y + settingsBounds.height <= 420 &&
      settingsBounds.x >= 0 &&
      settingsBounds.x + settingsBounds.width <= 480,
    'the media panel fits below the wrapped toolbar',
  );
  const before30 = await peerCount();
  await checkSegmented('帧率', '30 fps', 'fps-segmented-narrow.png');
  await closeSettings();
  await checkVideoSettings(30, before30);
  await viewer.setViewportSize({ width: 720, height: 420 });
  if (controllerPlatform === 'darwin') {
    await viewer.locator('#stage').click({ position: { x: 100, y: 100 } });
    await viewer.evaluate(() => window.applyViewerFullscreen(true));
    await overlay.filter({ hasText: '电脑直连' }).waitFor({ timeout: 25000 });
    await viewer.waitForFunction(
      () => document.querySelector('.remote-viewer-toolbar').getBoundingClientRect().bottom <= 9,
    );
    assert(
      (await overlay.innerText()).includes('电脑直连'),
      'fullscreen retains the transport indicator',
    );
    await viewer.screenshot({
      animations: 'disabled',
      path: path.join(artifacts, 'transport-fullscreen.png'),
    });
    await viewer.mouse.move(400, 2);
    await viewer.waitForFunction(
      () => document.querySelector('header').getBoundingClientRect().top >= -1,
    );
    await openMediaPanel('影音');
    const displaySelect = settings.getByRole('combobox');
    await displaySelect.click();
    await viewer.getByRole('listbox').hover();
    assert(
      (await toolbar.boundingBox()).y >= -1,
      'portalled menu keeps the fullscreen toolbar visible',
    );
    await viewer.keyboard.press('Escape');
    await viewer.getByRole('listbox').waitFor({ state: 'hidden' });
  }
  assert(
    await viewer.evaluate(() =>
      window.viewerPeers.every((peer) => peer.initialIceServerCount === 0),
    ),
    'all viewer peers start without external ICE servers',
  );
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      video: true,
      keyboard: true,
      mouse: true,
      dataChannelInput: true,
      bridgeInput: true,
      remoteClipboardShortcuts: true,
      exitConfirmation: true,
      controllerPlatform,
      connectionOverlay: true,
      screenshotRelay: true,
      mediaRecovery: true,
      recoveryFault: 'closed-peer-event',
      initialVideo,
      recoveredVideo,
      chineseSettings: true,
      localeKeepsLease: true,
      lightDarkArtifacts: artifacts,
    }),
  );
} finally {
  await browser.close();
}
