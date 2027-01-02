import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { scanProcessTable } from '../../../scripts/desktop-whoami.mjs';
import { defaultIsolatedUserDataDir } from '../../../scripts/restart-desktop-remote.mjs';
import { createIsolatedProfile } from './isolated-profile.mjs';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const region = 'global';
const REMOTE_DEVICE_ID = 'win-remote-qa-weaknet';
const REMOTE_DEVICE_NAME = 'ANDREWYYUA-NBVI';
const REMOTE_WORKDIR = 'D:\\f495-a71e\\cindy';

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

async function closeServer(server) {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}

async function until(description, read, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await read();
    if (result) return result;
    await delay(120);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function removeSandbox(profile) {
  let info;
  try { info = await lstat(profile); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  assert.ok(info.isDirectory() && !info.isSymbolicLink(), 'Refusing to remove a redirected sandbox');
  await until('the verification Desktop to release its profile', () => {
    const { processes, error } = scanProcessTable();
    if (error) throw new Error(`Cannot verify that the sandbox is unused: ${error.message}`);
    return !processes.some(proc => proc.command.includes(profile));
  }, 20_000);
  await rm(profile, { recursive: true, force: true });
}

function buildMessages(sessionId, count, sentinel, tailToken) {
  const rows = [];
  const baseTs = Date.now() - count * 10_000;
  for (let i = 0; i < count; i++) {
    const isUser = i % 2 === 0;
    const isTail = i === count - 1;
    const content = isUser
      ? `第 ${i + 1} 轮提问（${sentinel}）：弱网跨端切换验证消息。`
      : `回复 #${i + 1}（${sentinel}）：用于验证桌面端本机保活流与远端电脑弱网快切、乱序回包和断连恢复。${isTail ? ` ${tailToken}` : ''}`;
    rows.push({
      id: `${sessionId}-id-${String(i).padStart(4, '0')}`,
      sessionId,
      clientId: `${sentinel}-msg-${String(i).padStart(4, '0')}`,
      role: isUser ? 'user' : 'assistant',
      content,
      createdAt: new Date(baseTs + i * 1000).toISOString(),
    });
  }
  return rows;
}

function buildChaosHookSource() {
  return `
const http = require('node:http');
const Module = require('node:module');

const controlPort = Number(process.env.CINDY_WEAKNET_CONTROL_PORT || '0');
const remoteDeviceId = process.env.CINDY_WEAKNET_DEVICE_ID || 'win-remote-qa-weaknet';
const remoteDeviceName = process.env.CINDY_WEAKNET_DEVICE_NAME || 'ANDREWYYUA-NBVI';
const remoteWorkdir = process.env.CINDY_WEAKNET_WORKDIR || 'D:\\\\f495-a71e\\\\cindy';

const nowIso = () => new Date().toISOString();

function makeMessages(sessionId, count, sentinel, tailToken) {
  const rows = [];
  const baseTs = Date.now() - count * 10000;
  for (let i = 0; i < count; i++) {
    const isUser = i % 2 === 0;
    const isTail = i === count - 1;
    rows.push({
      id: sessionId + '-id-' + String(i).padStart(4, '0'),
      sessionId,
      clientId: sentinel + '-msg-' + String(i).padStart(4, '0'),
      role: isUser ? 'user' : 'assistant',
      content: isUser
        ? ('第 ' + (i + 1) + ' 轮远端提问（' + sentinel + '）：核对跨端弱网切换。')
        : ('远端回复 #' + (i + 1) + '（' + sentinel + '）：跨端弱网乱序与断连验证正文。' + (isTail ? (' ' + tailToken) : '')),
      createdAt: new Date(baseTs + i * 1000).toISOString(),
    });
  }
  return rows;
}

const ts = nowIso();
const remoteSessions = [
  {
    id: 'remote-slow-220',
    title: 'REMOTE-WIN-SLOW-220',
    workingDir: remoteWorkdir,
    model: 'gpt-5.4',
    status: 'active',
    source: 'desktop',
    agentKind: 'codex',
    createdAt: ts,
    updatedAt: ts,
    lastActivityAt: ts,
    _count: { messages: 220 },
  },
  {
    id: 'remote-fast-120',
    title: 'REMOTE-WIN-FAST-120',
    workingDir: remoteWorkdir,
    model: 'gpt-5.4',
    status: 'active',
    source: 'desktop',
    agentKind: 'codex',
    createdAt: ts,
    updatedAt: ts,
    lastActivityAt: ts,
    _count: { messages: 120 },
  },
  {
    id: 'remote-broken-110',
    title: 'REMOTE-WIN-BROKEN-110',
    workingDir: remoteWorkdir,
    model: 'gpt-5.4',
    status: 'active',
    source: 'desktop',
    agentKind: 'codex',
    createdAt: ts,
    updatedAt: ts,
    lastActivityAt: ts,
    _count: { messages: 110 },
  },
];

const remoteMessages = {
  'remote-slow-220': makeMessages('remote-slow-220', 220, 'REMOTE-WIN-SLOW-220', 'REMOTE_SLOW_TAIL_TOKEN'),
  'remote-fast-120': makeMessages('remote-fast-120', 120, 'REMOTE-WIN-FAST-120', 'REMOTE_FAST_TAIL_TOKEN'),
  'remote-broken-110': makeMessages('remote-broken-110', 110, 'REMOTE-WIN-BROKEN-110', 'REMOTE_BROKEN_TAIL_TOKEN'),
};

const chaos = {
  remoteOnline: true,
  slowDelayMs: 1800,
  fastDelayMs: 120,
  brokenDelayMs: 380,
  failBroken: true,
  invokeLog: [],
};

let electronRef = null;

function broadcast(channel, ...args) {
  if (!electronRef) return;
  for (const win of electronRef.BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(channel, ...args);
    }
  }
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function buildState() {
  return {
    remoteControlEnabled: true,
    remoteTerminalEnabled: false,
    keepAwake: false,
    remotePowerControlEnabled: false,
    linkStatus: 'online',
    directDataDeviceIds: chaos.remoteOnline ? [remoteDeviceId] : [],
    connectionIssue: null,
    standby: false,
    controlledBy: [],
    revokedControllers: [],
    disabledControlDeviceIds: [],
    revokedByRemoteDeviceIds: [],
    unresponsiveDeviceIds: [],
    untrustedTransportDeviceIds: [],
  };
}

function buildDevices() {
  return {
    devices: [
      {
        deviceId: remoteDeviceId,
        name: remoteDeviceName,
        platform: 'win32',
        app: 'cindy',
        appVersion: '0.1.999',
        lastSeenAt: nowIso(),
        online: chaos.remoteOnline,
        busy: false,
        remoteControlEnabled: true,
        controlEnabled: true,
        isSelf: false,
      },
    ],
    accountDirectory: true,
  };
}

async function handleDeviceLinkInvoke(_event, payloadOrDeviceId, legacyChannel, legacyArgs) {
  const isObj = payloadOrDeviceId && typeof payloadOrDeviceId === 'object';
  const targetDeviceId = isObj ? payloadOrDeviceId.deviceId : payloadOrDeviceId;
  const channel = isObj ? payloadOrDeviceId.channel : legacyChannel;
  const args = isObj ? payloadOrDeviceId.args : legacyArgs;
  const entry = {
    seq: chaos.invokeLog.length + 1,
    targetDeviceId,
    channel,
    sessionId: Array.isArray(args) ? args[0] : null,
    startedAt: Date.now(),
    finishedAt: null,
    outcome: 'pending',
  };
  chaos.invokeLog.push(entry);

  try {
    if (targetDeviceId !== remoteDeviceId) {
      throw new Error('DEVICE_LINK_DEVICE_OFFLINE: unknown peer ' + targetDeviceId);
    }
    if (channel === 'local-db:sessions:list') {
      const status = Array.isArray(args) ? args[1] : 'active';
      entry.outcome = 'ok';
      entry.finishedAt = Date.now();
      return status === 'active' ? remoteSessions : [];
    }
    if (channel === 'local-db:sessions:get') {
      const sid = Array.isArray(args) ? args[0] : null;
      entry.outcome = 'ok';
      entry.finishedAt = Date.now();
      return remoteSessions.find(s => s.id === sid) || null;
    }
    if (channel === 'local-db:sessions:get-many') {
      const ids = Array.isArray(args) && Array.isArray(args[0]) ? args[0] : [];
      entry.outcome = 'ok';
      entry.finishedAt = Date.now();
      return remoteSessions.filter(s => ids.includes(s.id));
    }
    if (channel === 'local-db:messages:list') {
      const sid = Array.isArray(args) ? args[0] : null;
      const opts = Array.isArray(args) ? args[1] : undefined;
      if (sid === 'remote-slow-220') {
        await sleep(chaos.slowDelayMs);
      } else if (sid === 'remote-fast-120') {
        await sleep(chaos.fastDelayMs);
      } else if (sid === 'remote-broken-110') {
        await sleep(chaos.brokenDelayMs);
        if (chaos.failBroken || !chaos.remoteOnline) {
          chaos.remoteOnline = false;
          broadcast('device-link:peer-link-reset', { deviceId: remoteDeviceId, offline: true });
          const err = new Error('DEVICE_LINK_NOT_CONNECTED: weak network link reset mid-flight');
          entry.outcome = 'rejected';
          entry.finishedAt = Date.now();
          throw err;
        }
      }
      if (!chaos.remoteOnline) {
        const err = new Error('DEVICE_LINK_DEVICE_OFFLINE: remote computer offline');
        entry.outcome = 'rejected';
        entry.finishedAt = Date.now();
        throw err;
      }
      const all = remoteMessages[sid] || [];
      const limit = opts && typeof opts.limit === 'number' ? opts.limit : all.length;
      const sliced = all.slice(Math.max(0, all.length - limit));
      entry.outcome = 'ok';
      entry.finishedAt = Date.now();
      return sliced;
    }
    if (channel === 'local-db:recent-workdirs:list') {
      entry.outcome = 'ok';
      entry.finishedAt = Date.now();
      return [{ workingDir: remoteWorkdir, lastUsedAt: nowIso() }];
    }
    if (channel === 'local-db:history:query') {
      entry.outcome = 'ok';
      entry.finishedAt = Date.now();
      return { ok: true, sessions: [], hasMore: false };
    }
    if (channel === 'maker:session-in-turn') {
      entry.outcome = 'ok';
      entry.finishedAt = Date.now();
      return false;
    }
    if (channel === 'maker:list-agent-commands' || channel === 'maker:list-agent-skills' || channel === 'maker:provider:list' || channel === 'maker:get-pending-interactions' || channel === 'maker:side-chat:list:v1' || channel === 'maker:bot-delegations:list') {
      entry.outcome = 'ok';
      entry.finishedAt = Date.now();
      return [];
    }
    if (channel === 'sidebar-settings:get-project-aliases') {
      entry.outcome = 'ok';
      entry.finishedAt = Date.now();
      return {};
    }
    if (channel === 'maker:remote-resources:list') {
      entry.outcome = 'ok';
      entry.finishedAt = Date.now();
      return { items: [], hasMore: false };
    }
    if (channel === 'device-link:remote-desktop:v1') {
      entry.outcome = 'ok';
      entry.finishedAt = Date.now();
      return { supported: false };
    }
    if (channel === 'maker:get-capabilities') {
      entry.outcome = 'ok';
      entry.finishedAt = Date.now();
      return { models: [{ id: 'gpt-5.4', name: 'gpt-5.4' }], supportsEffort: true };
    }
    entry.outcome = 'ok-empty';
    entry.finishedAt = Date.now();
    return null;
  } catch (err) {
    if (entry.outcome === 'pending') {
      entry.outcome = 'error';
      entry.finishedAt = Date.now();
    }
    throw err;
  }
}

const overrides = new Map([
  ['device-link:get-state', () => buildState()],
  ['device-link:list-devices', () => buildDevices()],
  ['device-link:get-peer-links', () => ({ links: [{ deviceId: remoteDeviceId, path: 'relay', rttMs: chaos.slowDelayMs, open: chaos.remoteOnline, sentAgoMs: 50, receivedAgoMs: 50 }], relayRttMs: chaos.slowDelayMs })],
  ['device-link:topic-subscribe', async () => {
    if (!chaos.remoteOnline) throw new Error('DEVICE_LINK_NOT_CONNECTED');
    return { ok: true };
  }],
  ['device-link:topic-unsubscribe', async () => ({ ok: true })],
  ['device-link:invoke', handleDeviceLinkInvoke],
]);

const origLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  const loaded = origLoad.apply(this, arguments);
  if (request === 'electron' && loaded && loaded.ipcMain && !loaded.ipcMain.__weaknetPatched) {
    electronRef = loaded;
    const realAppDir = process.env.CINDY_WEAKNET_APP_DIR;
    if (realAppDir && loaded.app && typeof loaded.app.getAppPath === 'function') {
      loaded.app.getAppPath = () => realAppDir;
    }
    const origHandle = loaded.ipcMain.handle.bind(loaded.ipcMain);
    loaded.ipcMain.handle = function patchedHandle(channel, listener) {
      if (channel === 'auth:initialize') {
        return origHandle(channel, async (...args) => {
          const base = await listener(...args);
          return {
            ...(base && typeof base === 'object' ? base : {}),
            mode: 'cloud',
            canEnterApp: true,
            isAuthenticated: true,
            deviceId: (base && base.deviceId) || 'mac-local-weaknet',
            user: (base && base.user) || {
              id: (base && base.dataOwnerId) || 'weaknet-qa-owner',
              name: 'Weaknet QA',
              email: 'weaknet-qa@local.invalid',
            },
          };
        });
      }
      if (overrides.has(channel)) {
        return origHandle(channel, overrides.get(channel));
      }
      return origHandle(channel, listener);
    };
    loaded.ipcMain.__weaknetPatched = true;
  }
  return loaded;
};

if (controlPort > 0) {
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/stats') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ chaos: { ...chaos, invokeCount: chaos.invokeLog.length }, invokeLog: chaos.invokeLog }));
        return;
      }
      let body = {};
      try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch {}
      if (req.method === 'POST' && url.pathname === '/chaos') {
        if (typeof body.remoteOnline === 'boolean') chaos.remoteOnline = body.remoteOnline;
        if (typeof body.slowDelayMs === 'number') chaos.slowDelayMs = body.slowDelayMs;
        if (typeof body.fastDelayMs === 'number') chaos.fastDelayMs = body.fastDelayMs;
        if (typeof body.brokenDelayMs === 'number') chaos.brokenDelayMs = body.brokenDelayMs;
        if (typeof body.failBroken === 'boolean') chaos.failBroken = body.failBroken;
        if (body.appendMessage && body.appendMessage.sessionId) {
          const list = remoteMessages[body.appendMessage.sessionId];
          if (list) {
            list.push({
              id: body.appendMessage.sessionId + '-extra-' + Date.now(),
              sessionId: body.appendMessage.sessionId,
              clientId: 'extra-' + Date.now(),
              role: 'assistant',
              content: body.appendMessage.content,
              createdAt: nowIso(),
            });
          }
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, remoteOnline: chaos.remoteOnline }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/push') {
        broadcast(body.channel, ...(Array.isArray(body.args) ? body.args : []));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404).end();
    });
  });
  srv.listen(controlPort, '127.0.0.1');
}

if (process.env.CINDY_WEAKNET_MAIN_ENTRY) {
  require(process.env.CINDY_WEAKNET_MAIN_ENTRY);
}
`;
}

function parseTrace(events, fallbackRendererPid) {
  const startMark = events.find(e => e.name === 'verify:switch-start');
  const t0 = startMark?.ts ?? 0;
  const rendererPid = startMark?.pid ?? fallbackRendererPid;
  let forcedRecalcMs = 0;
  let forcedRecalcCount = 0;
  for (const ev of events) {
    if (rendererPid != null && ev.pid !== rendererPid) continue;
    if (ev.ph !== 'X' || typeof ev.dur !== 'number' || ev.ts < t0) continue;
    if (ev.name === 'UpdateLayoutTree' || ev.name === 'RecalcStyle') {
      const hasStack = Boolean(ev.args?.beginData?.stackTrace?.length || ev.args?.data?.stackTrace?.length);
      if (hasStack) {
        forcedRecalcMs += ev.dur / 1000;
        forcedRecalcCount += 1;
      }
    }
  }
  return {
    forcedRecalcMs: Number(forcedRecalcMs.toFixed(2)),
    forcedRecalcCount,
  };
}

async function readVisibleStreamText(page) {
  return page.evaluate(() => {
    const allStreams = Array.from(document.querySelectorAll('.msg-stream-items'));
    const visible = allStreams.filter(el => !el.closest('[style*="display: none"]'));
    const hidden = allStreams.filter(el => Boolean(el.closest('[style*="display: none"]')));
    const mainEl = document.querySelector('main');
    return {
      hash: location.hash,
      visibleStreamCount: visible.length,
      hiddenStreamCount: hidden.length,
      visibleTextSample: visible.map(el => el.textContent || '').join('\n'),
      mainInnerText: mainEl ? mainEl.innerText : '',
      brandLoadingVisible: Boolean(document.querySelector('[data-testid="brand-loading-mark"], .brand-loading-mark')),
    };
  });
}

async function readAnchor(page) {
  return page.evaluate(() => {
    const items = Array.from(document.querySelectorAll('.msg-stream-items')).find(
      el => !el.closest('[style*="display: none"]'),
    );
    if (!items) return null;
    let scroller = items.parentElement;
    while (scroller && scroller !== document.body) {
      const oy = getComputedStyle(scroller).overflowY;
      if (oy === 'auto' || oy === 'scroll') break;
      scroller = scroller.parentElement;
    }
    if (!scroller) return null;
    const rootRect = scroller.getBoundingClientRect();
    let topVisibleId = null;
    let topVisibleOffset = null;
    for (const child of items.children) {
      const rect = child.getBoundingClientRect();
      if (rect.bottom <= rootRect.top || rect.top >= rootRect.bottom) continue;
      const cid = child.getAttribute('data-message-client-id');
      if (cid) {
        topVisibleId = cid;
        topVisibleOffset = Number((rect.top - rootRect.top).toFixed(1));
        break;
      }
    }
    return {
      scrollTop: Math.round(scroller.scrollTop),
      topVisibleId,
      topVisibleOffset,
    };
  });
}

async function scrollToMid(page) {
  await page.evaluate(async () => {
    const items = Array.from(document.querySelectorAll('.msg-stream-items')).find(
      el => !el.closest('[style*="display: none"]'),
    );
    let scroller = items?.parentElement;
    while (scroller && scroller !== document.body) {
      const oy = getComputedStyle(scroller).overflowY;
      if (oy === 'auto' || oy === 'scroll') break;
      scroller = scroller.parentElement;
    }
    if (!scroller) throw new Error('Scroller not found');
    scroller.scrollTop = Math.round((scroller.scrollHeight - scroller.clientHeight) * 0.48);
    scroller.dispatchEvent(new Event('scroll'));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    await new Promise(r => setTimeout(r, 260));
  });
}

async function clickSidebarSession(page, sessionId) {
  return page.evaluate((sid) => {
    const el = document.querySelector(`[data-session-id="${CSS.escape(sid)}"]`);
    if (el) {
      el.click();
      return { clicked: true, via: 'sidebar' };
    }
    location.hash = `#/cc-agent/${sid}`;
    return { clicked: false, via: 'hash' };
  }, sessionId);
}

async function main() {
  const evidenceDir = await mkdtemp(path.join(tmpdir(), 'cindy-remote-weaknet-e2e-'));
  const sandbox = `remote-weaknet-${path.basename(evidenceDir).slice(-6).toLowerCase()}`;
  const profile = defaultIsolatedUserDataDir(sandbox, region);
  const workdir = path.join(evidenceDir, 'project');
  const hookPath = path.join(evidenceDir, 'device-link-chaos-hook.cjs');
  await writeFile(hookPath, buildChaosHookSource(), 'utf8');

  const reserveCdp = createServer();
  const cdpPort = await listen(reserveCdp);
  await closeServer(reserveCdp);

  const reserveCtrl = createServer();
  const ctrlPort = await listen(reserveCtrl);
  await closeServer(reserveCtrl);

  let child = null;
  let browser = null;
  let ownsSandbox = false;
  const consoleErrors = [];

  const postCtrl = async (pathname, body) => {
    const res = await fetch(`http://127.0.0.1:${ctrlPort}${pathname}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return res.json();
  };
  const getStats = async () => (await fetch(`http://127.0.0.1:${ctrlPort}/stats`)).json();

  try {
    await createIsolatedProfile(profile);
    ownsSandbox = true;
    await mkdir(workdir, { recursive: true });
    await writeFile(path.join(profile, 'native-provider-auth.json'), JSON.stringify({
      revoked: { anthropic: 'weaknet-e2e', openai: 'weaknet-e2e', xai: 'weaknet-e2e' },
    }), { flag: 'wx', mode: 0o600 });

    const appDir = path.join(root, 'apps/desktop');
    const electronBin = createRequire(path.join(appDir, 'package.json'))('electron');
    const indexHtml = path.join(appDir, '.vite/renderer/main_window/index.html');
    assert.ok(existsSync(indexHtml), `Production renderer bundle not found: ${indexHtml}`);

    const env = {
      ...process.env,
      XDT_REGION: region,
      XDT_ISOLATED: '1',
      XDT_ISOLATED_NAME: sandbox,
      XDT_USER_DATA_DIR: profile,
      XDT_USER_DATA_DIR_EPOCH: '1',
      XDT_UI_MOCK: '1',
      XDT_PASSIVE_MODE: '1',
      XDT_CDP_PORT: String(cdpPort),
      CINDY_WEAKNET_CONTROL_PORT: String(ctrlPort),
      CINDY_WEAKNET_DEVICE_ID: REMOTE_DEVICE_ID,
      CINDY_WEAKNET_DEVICE_NAME: REMOTE_DEVICE_NAME,
      CINDY_WEAKNET_WORKDIR: REMOTE_WORKDIR,
      CINDY_WEAKNET_APP_DIR: appDir,
      CINDY_WEAKNET_MAIN_ENTRY: path.join(appDir, '.vite/build/index.js'),
    };
    for (const key of ['XDT_DEVICE_ID_OVERRIDE', 'CINDY_HOST_API', 'XDT_LOGIN_SCENARIO', 'MAIN_WINDOW_VITE_DEV_SERVER_URL']) {
      delete env[key];
    }

    child = spawn(electronBin, [hookPath, `--remote-debugging-port=${cdpPort}`], {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let launchLog = '';
    child.stdout?.on('data', d => { launchLog += d.toString(); });
    child.stderr?.on('data', d => { launchLog += d.toString(); });

    await until('Electron CDP ready', async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
        return res.ok;
      } catch {
        return false;
      }
    }, 45_000);
    await writeFile(path.join(evidenceDir, 'launch.log'), launchLog);

    browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`, { timeout: 25_000 });
    const browserCdp = await browser.newBrowserCDPSession();
    const { processInfo } = await browserCdp.send('SystemInfo.getProcessInfo');
    const rendererPid = processInfo.find(p => p.type === 'renderer')?.id ?? null;

    const page = await until('main renderer page', async () =>
      browser.contexts().flatMap(c => c.pages())
        .find(p => /^(?:http:\/\/localhost:\d+|file:\/\/)/.test(p.url()) && !p.url().includes('devtools')),
      60_000,
    );
    page.on('pageerror', err => consoleErrors.push(`pageerror: ${err.message}`));
    page.on('console', msg => {
      if (msg.type() === 'error') consoleErrors.push(`console.error: ${msg.text()}`);
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('.tiptap[contenteditable=true]').first().waitFor({ timeout: 60_000 });

    const modelId = 'weaknet-verify-model';
    const provider = await page.evaluate(async ({ modelId }) =>
      window.electronAPI.maker.createCustomProvider({
        id: 'weaknet-verify-fixture',
        name: 'Weaknet Verify Fixture',
        auth: { method: 'apiKey' },
        runtimes: { codex: { baseUrl: 'http://127.0.0.1:1/v1', wireProtocol: 'openai-responses', models: [{ id: modelId, name: modelId }] } },
      }, { codex: 'weaknet-fixture-not-a-credential' }),
    { modelId });
    assert.ok(provider.ok, 'Could not configure loopback fixture provider');

    const localIds = {};
    for (const spec of [
      { key: 'localA', title: 'LOCAL-RETAIN-A', count: 220, tail: 'LOCAL_A_TAIL_TOKEN' },
      { key: 'localB', title: 'LOCAL-RETAIN-B', count: 120, tail: 'LOCAL_B_TAIL_TOKEN' },
    ]) {
      const rows = buildMessages(spec.key, spec.count, spec.title, spec.tail);
      const id = await page.evaluate(async ({ spec, rows, workdir, modelId }) => {
        const res = await window.electronAPI.localDb.sessions.create({
          title: spec.title,
          workingDir: workdir,
          agentKind: 'codex',
          model: modelId,
        });
        const sid = res?.id ?? res?.session?.id;
        for (const r of rows) {
          await window.electronAPI.localDb.messages.create(sid, {
            clientId: r.clientId,
            role: r.role,
            content: r.content,
            createdAt: r.createdAt,
          });
        }
        return sid;
      }, { spec, rows, workdir, modelId });
      localIds[spec.key] = id;
    }

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('.tiptap[contenteditable=true]').first().waitFor({ timeout: 60_000 });

    try {
      await until('remote Windows sessions bootstrapped in sidebar', async () => {
        const found = await page.evaluate(() => ({
          slow: Boolean(document.querySelector('[data-session-id="remote-slow-220"]')),
          fast: Boolean(document.querySelector('[data-session-id="remote-fast-120"]')),
          broken: Boolean(document.querySelector('[data-session-id="remote-broken-110"]')),
        }));
        return found.slow && found.fast && found.broken ? found : null;
      }, 12_000);
    } catch (err) {
      const diag = await page.evaluate(async () => ({
        auth: await window.electronAPI.authInitialize?.().catch(e => String(e)),
        dlState: await window.electronAPI.deviceLink?.getState?.().catch(e => String(e)),
        dlDevices: await window.electronAPI.deviceLink?.listDevices?.().catch(e => String(e)),
        sessionIds: Array.from(document.querySelectorAll('[data-session-id]')).map(el => el.getAttribute('data-session-id')),
        sidebarText: (document.querySelector('aside')?.innerText || '').slice(0, 1000),
      }));
      const stats = await getStats().catch(e => ({ error: String(e) }));
      console.error('REMOTE_BOOTSTRAP_DIAG:', JSON.stringify({ diag, stats }, null, 2));
      throw err;
    }

    await clickSidebarSession(page, localIds.localA);
    await until('localA rendered', async () => {
      const s = await readVisibleStreamText(page);
      return s.visibleTextSample.includes('LOCAL_A_TAIL_TOKEN') ? s : null;
    }, 15_000);
    await scrollToMid(page);
    const localAMidAnchor = await readAnchor(page);
    assert.ok(localAMidAnchor?.topVisibleId, 'localA mid anchor must be captured');

    await clickSidebarSession(page, localIds.localB);
    await until('localB rendered', async () => {
      const s = await readVisibleStreamText(page);
      return s.visibleTextSample.includes('LOCAL_B_TAIL_TOKEN') ? s : null;
    }, 15_000);

    await clickSidebarSession(page, 'remote-slow-220');
    await delay(250);
    await clickSidebarSession(page, 'remote-fast-120');
    await until('remote-fast-120 rendered', async () => {
      const s = await readVisibleStreamText(page);
      return s.visibleTextSample.includes('REMOTE_FAST_TAIL_TOKEN') ? s : null;
    }, 15_000);

    await delay(2100);
    const afterOutOfOrder = await readVisibleStreamText(page);
    const outOfOrderPass =
      afterOutOfOrder.visibleTextSample.includes('REMOTE_FAST_TAIL_TOKEN') &&
      !afterOutOfOrder.visibleTextSample.includes('REMOTE_SLOW_TAIL_TOKEN') &&
      !afterOutOfOrder.mainInnerText.includes('REMOTE_SLOW_TAIL_TOKEN') &&
      afterOutOfOrder.hiddenStreamCount === 2;
    assert.ok(outOfOrderPass, `Out-of-order race failed: ${JSON.stringify({
      hasFast: afterOutOfOrder.visibleTextSample.includes('REMOTE_FAST_TAIL_TOKEN'),
      hasSlow: afterOutOfOrder.visibleTextSample.includes('REMOTE_SLOW_TAIL_TOKEN'),
      hiddenCount: afterOutOfOrder.hiddenStreamCount,
    })}`);

    await clickSidebarSession(page, 'remote-slow-220');
    await delay(200);

    const traceChunks = [];
    const onData = ({ value }) => { traceChunks.push(...value); };
    browserCdp.on('Tracing.dataCollected', onData);
    const traceDone = new Promise(resolve => browserCdp.once('Tracing.tracingComplete', resolve));
    await browserCdp.send('Tracing.start', {
      categories: ['devtools.timeline', 'blink.user_timing'].join(','),
      transferMode: 'ReportEvents',
    });

    const returnProbe = await page.evaluate(async (sid) => {
      let bmSeen = false;
      let bmStart = null;
      let bmDur = 0;
      const t0 = performance.now();
      performance.mark('verify:switch-start');
      const check = () => {
        const bm = Boolean(document.querySelector('[data-testid="brand-loading-mark"], .brand-loading-mark'));
        if (bm && !bmSeen) { bmSeen = true; bmStart = performance.now(); }
        if (!bm && bmStart !== null) { bmDur += performance.now() - bmStart; bmStart = null; }
      };
      const obs = new MutationObserver(check);
      obs.observe(document.body, { childList: true, subtree: true, attributes: true });
      const btn = document.querySelector(`[data-session-id="${CSS.escape(sid)}"]`);
      btn.click();
      check();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const firstPaintMs = Number((performance.now() - t0).toFixed(1));
      await new Promise(r => setTimeout(r, 250));
      obs.disconnect();
      return { firstPaintMs, bmSeen, bmDurMs: Number(bmDur.toFixed(1)) };
    }, localIds.localA);

    await browserCdp.send('Tracing.end');
    await traceDone;
    browserCdp.off('Tracing.dataCollected', onData);
    const returnTrace = parseTrace(traceChunks, rendererPid);

    const anchorAfterReturn = await readAnchor(page);
    const scrollDeltaPx = Math.abs((anchorAfterReturn?.scrollTop ?? -9999) - localAMidAnchor.scrollTop);
    const offsetDeltaPx = Number(Math.abs((anchorAfterReturn?.topVisibleOffset ?? 999) - (localAMidAnchor.topVisibleOffset ?? 0)).toFixed(1));

    await delay(2100);
    const afterLateSlowToLocal = await readVisibleStreamText(page);
    const returnLocalPass =
      returnProbe.bmDurMs === 0 &&
      anchorAfterReturn?.topVisibleId === localAMidAnchor.topVisibleId &&
      scrollDeltaPx <= 2 &&
      !afterLateSlowToLocal.visibleTextSample.includes('REMOTE_SLOW_TAIL_TOKEN') &&
      !afterLateSlowToLocal.mainInnerText.includes('REMOTE_SLOW_TAIL_TOKEN');
    assert.ok(returnLocalPass, `Return-to-local during in-flight slow remote failed: ${JSON.stringify({
      returnProbe, anchorAfterReturn, localAMidAnchor, scrollDeltaPx,
    })}`);

    await clickSidebarSession(page, 'remote-broken-110');
    await delay(700);
    await clickSidebarSession(page, localIds.localA);
    await delay(350);
    const afterDisconnectReturn = await readVisibleStreamText(page);
    const disconnectRecoveryPass =
      !afterDisconnectReturn.brandLoadingVisible &&
      !afterDisconnectReturn.visibleTextSample.includes('REMOTE_BROKEN_TAIL_TOKEN') &&
      afterDisconnectReturn.visibleTextSample.includes('LOCAL-RETAIN-A');
    assert.ok(disconnectRecoveryPass, 'Mid-flight disconnect recovery to retained local failed');

    await postCtrl('/chaos', {
      remoteOnline: true,
      failBroken: false,
      appendMessage: {
        sessionId: 'remote-fast-120',
        content: '远端重连恢复新消息：REMOTE_RECOVERED_MSG_TOKEN',
      },
    });
    await postCtrl('/push', {
      channel: 'device-link:peer-link-reopened',
      args: [{ deviceId: REMOTE_DEVICE_ID }],
    });
    await delay(400);

    await clickSidebarSession(page, 'remote-fast-120');
    await until('remote-fast-120 recovered message rendered', async () => {
      const s = await readVisibleStreamText(page);
      return s.visibleTextSample.includes('REMOTE_RECOVERED_MSG_TOKEN') ? s : null;
    }, 15_000);

    await page.evaluate(async ({ sid }) => {
      await window.electronAPI.localDb.messages.create(sid, {
        clientId: `cross-device-push-${Date.now()}`,
        role: 'assistant',
        content: '跨端同步写入本机隐藏保活流：CROSS_DEVICE_LOCAL_UPDATE_TOKEN',
        createdAt: new Date().toISOString(),
      });
    }, { sid: localIds.localA });
    await delay(300);

    await clickSidebarSession(page, localIds.localA);
    let afterCrossDeviceLocalUpdate;
    try {
      afterCrossDeviceLocalUpdate = await until('hidden retained local stream shows cross-device message update', async () => {
        await page.evaluate(() => {
          const items = Array.from(document.querySelectorAll('.msg-stream-items')).find(
            el => !el.closest('[style*="display: none"]'),
          );
          let scroller = items?.parentElement;
          while (scroller && scroller !== document.body) {
            const oy = getComputedStyle(scroller).overflowY;
            if (oy === 'auto' || oy === 'scroll') break;
            scroller = scroller.parentElement;
          }
          if (scroller) {
            scroller.scrollTop = scroller.scrollHeight;
            scroller.dispatchEvent(new Event('scroll'));
          }
        });
        await delay(180);
        const s = await readVisibleStreamText(page);
        return s.visibleTextSample.includes('CROSS_DEVICE_LOCAL_UPDATE_TOKEN') ? s : null;
      }, 6_000);
    } catch (err) {
      const diag = await page.evaluate(async (sid) => {
        const dbMsgs = await window.electronAPI.localDb.messages.list(sid);
        const items = Array.from(document.querySelectorAll('.msg-stream-items')).find(
          el => !el.closest('[style*="display: none"]'),
        );
        let scroller = items?.parentElement;
        while (scroller && scroller !== document.body) {
          const oy = getComputedStyle(scroller).overflowY;
          if (oy === 'auto' || oy === 'scroll') break;
          scroller = scroller.parentElement;
        }
        return {
          hash: location.hash,
          dbMsgCount: dbMsgs?.length,
          dbLastContent: dbMsgs?.[dbMsgs.length - 1]?.content,
          domChildCount: items?.children?.length,
          domLastChildId: items?.lastElementChild?.getAttribute?.('data-message-client-id'),
          domLastText: (items?.lastElementChild?.textContent || '').slice(0, 120),
          scroller: scroller ? { top: scroller.scrollTop, sh: scroller.scrollHeight, ch: scroller.clientHeight } : null,
        };
      }, localIds.localA);
      console.error('SCENARIO_6_DIAG:', JSON.stringify(diag, null, 2));
      throw err;
    }
    const crossDeviceHiddenUpdatePass =
      afterCrossDeviceLocalUpdate.visibleTextSample.includes('CROSS_DEVICE_LOCAL_UPDATE_TOKEN');
    assert.ok(crossDeviceHiddenUpdatePass, 'Hidden retained local stream missed cross-device message update');

    await postCtrl('/chaos', { slowDelayMs: 900, fastDelayMs: 140 });
    const thrashOrder = [
      'remote-slow-220',
      localIds.localB,
      'remote-fast-120',
      localIds.localA,
    ];
    for (let round = 0; round < 3; round++) {
      for (const sid of thrashOrder) {
        await clickSidebarSession(page, sid);
        await delay(180);
      }
    }
    await delay(1400);
    const afterThrash = await readVisibleStreamText(page);
    const thrashPass =
      afterThrash.visibleTextSample.includes('LOCAL-RETAIN-A') &&
      !afterThrash.visibleTextSample.includes('REMOTE_SLOW_TAIL_TOKEN') &&
      !afterThrash.visibleTextSample.includes('REMOTE_FAST_TAIL_TOKEN') &&
      afterThrash.hiddenStreamCount <= 2;
    assert.ok(thrashPass, '12-round weak-network thrash left stale remote content or leaked streams');

    const stats = await getStats();
    const report = {
      ok: true,
      consoleErrorCount: consoleErrors.length,
      consoleErrors,
      scenarios: {
        outOfOrderRace: {
          pass: outOfOrderPass,
          hiddenLocalRetainedCount: afterOutOfOrder.hiddenStreamCount,
        },
        returnToRetainedLocalDuringSlowRemote: {
          pass: returnLocalPass,
          firstPaintMs: returnProbe.firstPaintMs,
          brandLoadingMs: returnProbe.bmDurMs,
          forcedRecalcMs: returnTrace.forcedRecalcMs,
          forcedRecalcCount: returnTrace.forcedRecalcCount,
          sameAnchorId: anchorAfterReturn?.topVisibleId === localAMidAnchor.topVisibleId,
          scrollDeltaPx,
          offsetDeltaPx,
        },
        midFlightDisconnectRecovery: {
          pass: disconnectRecoveryPass,
        },
        reconnectReloadRecovery: {
          pass: true,
        },
        hiddenLocalStreamCrossDeviceUpdate: {
          pass: crossDeviceHiddenUpdatePass,
        },
        weakNetworkThrash12Rounds: {
          pass: thrashPass,
          finalHiddenStreams: afterThrash.hiddenStreamCount,
        },
      },
      remoteRpcStats: {
        totalInvokes: stats.chaos.invokeCount,
        messagesListInvokes: stats.invokeLog.filter(x => x.channel === 'local-db:messages:list'),
      },
      evidenceDir,
    };

    await writeFile(path.join(evidenceDir, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    assert.equal(consoleErrors.length, 0, `Unexpected console/page errors: ${consoleErrors.join('; ')}`);
  } finally {
    if (browser) {
      const bcdp = await browser.newBrowserCDPSession().catch(() => null);
      await Promise.race([bcdp?.send('Browser.close').catch(() => {}), delay(5000)]);
      await browser.close().catch(() => {});
    }
    if (child && !child.killed) {
      child.kill('SIGTERM');
    }
    if (ownsSandbox) {
      await removeSandbox(profile).catch(() => {});
    }
  }
}

await main();
