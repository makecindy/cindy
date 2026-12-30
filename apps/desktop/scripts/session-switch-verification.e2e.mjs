import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';
import { scanProcessTable } from '../../../scripts/desktop-whoami.mjs';
import { defaultIsolatedUserDataDir } from '../../../scripts/restart-desktop-remote.mjs';
import { createIsolatedProfile } from './isolated-profile.mjs';
import { resolvePnpmInvocation, usablePnpmExecPath } from '../../../scripts/shared/pnpm-invocation.mjs';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../../..', import.meta.url));
const region = 'global';
const providerId = 'switch-verify-fixture';
const modelId = 'switch-verify-model';
const fakeKey = 'switch-verify-fixture-not-a-credential';
const tinyPngDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0XcAAAAASUVORK5CYII=';

function sse(response, event) {
  response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

function createStreamingFixture(state) {
  return createServer(async (request, response) => {
    try {
      const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
      if (request.method === 'GET' && pathname.endsWith('/models')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ object: 'list', data: [{ id: modelId, object: 'model' }] }));
        return;
      }
      if (request.method !== 'POST' || !pathname.endsWith('/responses')) {
        response.writeHead(404).end();
        return;
      }
      if (request.headers.authorization !== `Bearer ${fakeKey}`) {
        response.writeHead(401).end();
        return;
      }
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const id = `resp_${++state.count}`;
      const itemId = `msg_${state.count}`;
      const bodyText = [
        '## 后台流式校验输出',
        '',
        '第一段内容在后台持续吐字，用于验证切走再切回时消息流状态、自动跟底与增量内容是否完整。',
        '',
        '```ts',
        'export const verify = "BG_STREAM_COMPLETE_TOKEN";',
        '```',
        '',
        'BG_STREAM_COMPLETE_TOKEN',
      ].join('\n');
      response.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
      sse(response, { type: 'response.created', response: { id, status: 'in_progress', output: [] } });
      sse(response, {
        type: 'response.output_item.added',
        output_index: 0,
        item: { id: itemId, type: 'message', role: 'assistant', status: 'in_progress', content: [] },
      });
      sse(response, {
        type: 'response.content_part.added',
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      });
      state.startedAt = Date.now();
      state.endedAt = null;
      const chars = Array.from(bodyText);
      const step = 6;
      for (let i = 0; i < chars.length; i += step) {
        const delta = chars.slice(i, i + step).join('');
        sse(response, { type: 'response.output_text.delta', item_id: itemId, output_index: 0, content_index: 0, delta });
        if (i === 0) state.firstDeltaAt = Date.now();
        await delay(35);
      }
      const item = {
        id: itemId,
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: bodyText, annotations: [] }],
      };
      sse(response, { type: 'response.output_text.done', item_id: itemId, output_index: 0, content_index: 0, text: bodyText });
      sse(response, {
        type: 'response.content_part.done',
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        part: { type: 'output_text', text: bodyText, annotations: [] },
      });
      sse(response, { type: 'response.output_item.done', output_index: 0, item });
      sse(response, {
        type: 'response.completed',
        response: {
          id,
          status: 'completed',
          output: [item],
          usage: { input_tokens: 12, output_tokens: chars.length, total_tokens: chars.length + 12 },
        },
      });
      response.end();
      state.endedAt = Date.now();
    } catch {
      if (!response.headersSent) response.writeHead(400);
      response.end();
    }
  });
}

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

async function launchDevDesktop(port, sandbox, evidenceDir) {
  const env = { ...process.env, XDT_CDP_PORT: String(port) };
  for (const key of ['XDT_USER_DATA_DIR', 'XDT_USER_DATA_DIR_EPOCH', 'XDT_ISOLATED_NAME',
    'XDT_DEVICE_ID_OVERRIDE', 'CINDY_HOST_API', 'XDT_LOGIN_SCENARIO']) delete env[key];
  const args = ['restart:desktop:remote', '--', `--region=${region}`, `--isolated=${sandbox}`,
    '--isolated-auth', '--mock', '--passive', '--refuse-running'];
  const invocation = resolvePnpmInvocation(args, {
    npmExecPath: usablePnpmExecPath(process.env.npm_execpath, existsSync),
  });
  const receipt = await run(invocation.command, invocation.args, {
    cwd: root,
    env: invocation.env ? { ...env, ...invocation.env } : env,
    timeout: 300_000,
    maxBuffer: 8 * 1024 * 1024,
    shell: invocation.shell,
    ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
  await writeFile(path.join(evidenceDir, 'launch.log'), `${receipt.stdout}\n${receipt.stderr}`);
  assert.match(receipt.stdout, /^DESKTOP_DEV_VERDICT=ready$/m);
  const pid = Number(/^pid=(\d+)$/m.exec(receipt.stdout)?.[1]);
  assert.ok(pid > 0, 'Desktop launcher did not report its PID');
  return { pid, child: null };
}

export const OFFICIAL_USER_DATA_DIR_NAMES = Object.freeze(['Cindy', 'CindyGlobal', 'CindyDev']);

function isOfficialUserDataDirName(dirPath) {
  const base = path.basename(dirPath).toLowerCase();
  return OFFICIAL_USER_DATA_DIR_NAMES.some(name => name.toLowerCase() === base);
}

function normalizePathForComparison(resolvedPath, platform) {
  const cleaned = path.resolve(resolvedPath);
  return platform === 'darwin' || platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

export function extractUserDataDirArg(command) {
  if (typeof command !== 'string' || !command) return null;
  const patterns = [
    /(?:^|\s)"--user-data-dir=([^"]+)"(?=\s|$)/g,
    /(?:^|\s)'--user-data-dir=([^']+)'(?=\s|$)/g,
    /(?:^|\s)--user-data-dir="([^"]+)"(?=\s|$)/g,
    /(?:^|\s)--user-data-dir='([^']+)'(?=\s|$)/g,
    /(?:^|\s)--user-data-dir\s+"([^"]+)"(?=\s|$)/g,
    /(?:^|\s)--user-data-dir\s+'([^']+)'(?=\s|$)/g,
    /(?:^|\s)--user-data-dir=(?!['"])(.*?)(?=\s--[A-Za-z0-9-]+(?:=|\s|$)|\s\/prefetch:\d+(?:\s|$)|$)/g,
    /(?:^|\s)--user-data-dir\s+(?!['"]|--)(.+?)(?=\s--[A-Za-z0-9-]+(?:=|\s|$)|\s\/prefetch:\d+(?:\s|$)|$)/g,
  ];
  let last = null;
  for (const pattern of patterns) {
    for (const match of command.matchAll(pattern)) {
      const value = match[1]?.trim();
      if (value && (!last || match.index >= last.index)) {
        last = { index: match.index, value };
      }
    }
  }
  return last?.value ?? null;
}

export function buildProdBundleLaunchSpec({
  electronBin,
  appDir,
  port,
  sandbox,
  profile,
  targetRegion = region,
  baseEnv = process.env,
}) {
  assert.ok(typeof electronBin === 'string' && electronBin.trim().length > 0, 'Electron binary path is required');
  assert.ok(typeof appDir === 'string' && appDir.trim().length > 0, 'Desktop app directory is required');
  assert.ok(Number.isSafeInteger(port) && port > 0, 'Valid CDP debugging port is required');
  assert.ok(typeof sandbox === 'string' && sandbox.trim().length > 0, 'Isolated sandbox name is required');
  assert.ok(
    typeof profile === 'string' && profile.trim().length > 0 && path.isAbsolute(profile),
    'Isolated userData profile must be an absolute path',
  );
  assert.ok(
    !isOfficialUserDataDirName(profile),
    `Refusing to launch Desktop against official Cindy userData directory: ${profile}`,
  );
  const env = {
    ...baseEnv,
    XDT_REGION: targetRegion,
    XDT_ISOLATED: '1',
    XDT_ISOLATED_NAME: sandbox,
    XDT_USER_DATA_DIR: profile,
    XDT_USER_DATA_DIR_EPOCH: '1',
    XDT_UI_MOCK: '1',
    XDT_PASSIVE_MODE: '1',
    XDT_CDP_PORT: String(port),
  };
  for (const key of ['XDT_DEVICE_ID_OVERRIDE', 'CINDY_HOST_API', 'XDT_LOGIN_SCENARIO', 'MAIN_WINDOW_VITE_DEV_SERVER_URL']) {
    delete env[key];
  }
  return {
    command: electronBin,
    args: [appDir, `--remote-debugging-port=${port}`],
    env,
  };
}

export function buildPackagedLaunchSpec({ appPath, port, profile, baseEnv = process.env }) {
  assert.ok(typeof appPath === 'string' && appPath.trim().length > 0, 'Packaged app binary path is required');
  assert.ok(Number.isSafeInteger(port) && port > 0, 'Valid CDP debugging port is required');
  assert.ok(
    typeof profile === 'string' && profile.trim().length > 0 && path.isAbsolute(profile),
    'Isolated userData profile must be an absolute path',
  );
  assert.ok(
    !isOfficialUserDataDirName(profile),
    `Refusing to launch packaged app against official Cindy userData directory: ${profile}`,
  );
  const env = {
    ...baseEnv,
    XDT_USER_DATA_DIR: profile,
    XDT_CDP_PORT: String(port),
    XDT_PASSIVE_MODE: '1',
  };
  for (const key of ['XDT_USER_DATA_DIR_EPOCH', 'XDT_ISOLATED_NAME', 'XDT_DEVICE_ID_OVERRIDE', 'CINDY_HOST_API', 'XDT_MOCK_AUTH']) {
    delete env[key];
  }
  return {
    command: appPath,
    args: [
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${port}`,
      '--no-protocol-registration',
      '--use-mock-keychain',
      '--mock',
      '--passive',
    ],
    env,
  };
}

export async function assertIsolatedUserDataDir({
  actualUserDataDir,
  expectedProfileDir,
  realpathFn = realpath,
  lstatFn = lstat,
  platform = process.platform,
}) {
  assert.ok(
    typeof expectedProfileDir === 'string' && expectedProfileDir.trim().length > 0 && path.isAbsolute(expectedProfileDir),
    'Expected isolated userData directory must be an absolute path',
  );
  assert.ok(
    !isOfficialUserDataDirName(expectedProfileDir),
    `Refusing to use official Cindy userData directory as isolated sandbox: ${expectedProfileDir}`,
  );
  const expectedInfo = await lstatFn(expectedProfileDir).catch(error => {
    throw new Error(`Expected isolated userData directory is unavailable (${expectedProfileDir}): ${error.message}`);
  });
  assert.ok(
    expectedInfo.isDirectory() && !expectedInfo.isSymbolicLink(),
    `Expected isolated userData directory must be a real directory, not a symlink: ${expectedProfileDir}`,
  );
  assert.ok(
    typeof actualUserDataDir === 'string' && actualUserDataDir.trim().length > 0 && path.isAbsolute(actualUserDataDir),
    'Cannot determine target Desktop userData directory; refusing to write fixture data',
  );
  const canonicalExpected = await realpathFn(expectedProfileDir);
  assert.ok(
    !isOfficialUserDataDirName(canonicalExpected),
    `Refusing to use official Cindy userData directory as isolated sandbox: ${canonicalExpected}`,
  );
  const canonicalActual = await realpathFn(actualUserDataDir).catch(error => {
    throw new Error(`Target Desktop userData directory cannot be resolved (${actualUserDataDir}): ${error.message}`);
  });
  assert.ok(
    !isOfficialUserDataDirName(canonicalActual),
    `Refusing to write fixture data to official Cindy userData directory: ${canonicalActual}`,
  );
  const rel = path.relative(
    normalizePathForComparison(canonicalExpected, platform),
    normalizePathForComparison(canonicalActual, platform),
  );
  const isWithinExpected = rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
  assert.ok(
    isWithinExpected,
    `Target Desktop userData directory (${canonicalActual}) is outside isolated sandbox (${canonicalExpected}); refusing to write fixture data`,
  );
  return { canonicalExpected, canonicalActual };
}

function collectDescendantPids(rootPid, processes) {
  const byParent = new Map();
  for (const proc of processes) {
    const list = byParent.get(proc.ppid) ?? [];
    list.push(proc.pid);
    byParent.set(proc.ppid, list);
  }
  const visited = new Set([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const current = queue.shift();
    for (const childPid of byParent.get(current) ?? []) {
      if (!visited.has(childPid)) {
        visited.add(childPid);
        queue.push(childPid);
      }
    }
  }
  return visited;
}

export async function verifyConnectedDesktopProfile({
  browserCdp,
  expectedProfileDir,
  mode = 'packaged',
  readFileFn = readFile,
  lstatFn = lstat,
  realpathFn = realpath,
  scanProcesses = scanProcessTable,
  platform = process.platform,
}) {
  assert.ok(
    typeof expectedProfileDir === 'string' && expectedProfileDir.trim().length > 0 && path.isAbsolute(expectedProfileDir),
    'Expected isolated userData directory must be an absolute path',
  );
  assert.ok(
    !isOfficialUserDataDirName(expectedProfileDir),
    `Refusing to verify against official Cindy userData directory: ${expectedProfileDir}`,
  );
  const expectedInfo = await lstatFn(expectedProfileDir).catch(error => {
    throw new Error(`Expected isolated userData directory is unavailable (${expectedProfileDir}): ${error.message}`);
  });
  assert.ok(
    expectedInfo.isDirectory() && !expectedInfo.isSymbolicLink(),
    `Expected isolated userData directory must be a real directory, not a symlink: ${expectedProfileDir}`,
  );
  const canonicalExpected = await realpathFn(expectedProfileDir);
  assert.ok(
    !isOfficialUserDataDirName(canonicalExpected),
    `Refusing to verify against official Cindy userData directory: ${canonicalExpected}`,
  );

  const systemInfo = await browserCdp.send('SystemInfo.getProcessInfo');
  const processInfo = Array.isArray(systemInfo?.processInfo) ? systemInfo.processInfo : [];
  const browsers = processInfo.filter(p => p?.type === 'browser');
  assert.equal(browsers.length, 1, 'Cannot uniquely identify the connected Desktop main process');
  const browserPid = browsers[0].id;
  assert.ok(Number.isSafeInteger(browserPid) && browserPid > 0, 'Connected Desktop main process PID is invalid');

  const registryDir = path.join(canonicalExpected, '.dev-instances');
  const registryFile = path.join(registryDir, `${browserPid}.json`);
  let record = null;
  let recordError = null;
  try {
    const dirInfo = await lstatFn(registryDir);
    assert.ok(dirInfo.isDirectory() && !dirInfo.isSymbolicLink(), 'Instance registry directory must not be a symlink');
    const fileInfo = await lstatFn(registryFile);
    assert.ok(fileInfo.isFile() && !fileInfo.isSymbolicLink(), 'Instance registration file must not be a symlink');
    record = JSON.parse(await readFileFn(registryFile, 'utf8'));
  } catch (error) {
    recordError = error;
  }

  let verifiedUserDataDir = null;
  if (record !== null) {
    assert.ok(typeof record === 'object', 'Instance registration record is invalid');
    assert.equal(record.pid, browserPid, 'Instance registration PID does not match connected Desktop process');
    assert.notEqual(record.state, 'failed', 'Connected Desktop reported failed startup state');
    if (mode !== 'packaged') {
      assert.equal(record.isolated, true, 'Connected Desktop is not running in isolated mode');
      assert.equal(record.profileKind, 'isolated-sandbox', 'Connected Desktop profileKind is not isolated-sandbox');
    }
    const verified = await assertIsolatedUserDataDir({
      actualUserDataDir: record.userDataDir,
      expectedProfileDir: canonicalExpected,
      realpathFn,
      lstatFn,
      platform,
    });
    verifiedUserDataDir = verified.canonicalActual;
  }

  const scan = scanProcesses();
  if (scan?.error) {
    throw new Error(`Cannot inspect Desktop process arguments to verify userData isolation: ${scan.error.message}`);
  }
  const processes = Array.isArray(scan?.processes) ? scan.processes : [];
  const byPid = new Map(processes.map(proc => [proc.pid, proc]));
  const cdpPids = new Set(processInfo.map(p => p?.id).filter(id => Number.isSafeInteger(id) && id > 0));
  const relatedPids = collectDescendantPids(browserPid, processes);
  for (const pid of cdpPids) relatedPids.add(pid);

  let browserCommandUserDataDir = null;
  for (const pid of relatedPids) {
    const proc = byPid.get(pid);
    if (!proc) continue;
    const argDir = extractUserDataDirArg(proc.command);
    if (!argDir) continue;
    const verified = await assertIsolatedUserDataDir({
      actualUserDataDir: argDir,
      expectedProfileDir: canonicalExpected,
      realpathFn,
      lstatFn,
      platform,
    });
    if (pid === browserPid) browserCommandUserDataDir = verified.canonicalActual;
  }

  if (record === null) {
    throw new Error(
      `Cannot verify connected Desktop userData directory for PID ${browserPid}: `
        + `missing or unreadable registration ${registryFile} (${recordError instanceof Error ? recordError.message : String(recordError)})`,
    );
  }

  if (mode === 'packaged') {
    const browserProc = byPid.get(browserPid);
    assert.ok(browserProc, `Connected packaged Desktop process PID ${browserPid} was not found in the process table`);
    assert.ok(
      browserCommandUserDataDir !== null,
      `Connected packaged Desktop process PID ${browserPid} was not launched with --user-data-dir inside ${canonicalExpected}`,
    );
  }

  return {
    browserPid,
    rendererPid: processInfo.find(p => p?.type === 'renderer')?.id ?? null,
    actualUserDataDir: verifiedUserDataDir,
    processInfo,
  };
}

export async function ensureIsolatedLocalSession(page, { timeoutMs = 15_000, pollIntervalMs = 200 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastTransientError = null;
  while (Date.now() < deadline) {
    const step = await page.evaluate(async () => {
      const api = window.electronAPI;
      if (!api || typeof api.authInitialize !== 'function' || typeof api.localDb?.ensureReady !== 'function') {
        return { status: 'waiting', reason: 'electronAPI auth/localDb preload bridge is not ready yet' };
      }
      let auth;
      try {
        auth = await api.authInitialize();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes('No handler registered')) {
          return { status: 'waiting', reason: message };
        }
        return { status: 'error', message: `authInitialize failed: ${message}` };
      }
      let enteredLocalMode = false;
      if (auth?.mode === 'signed-out') {
        if (typeof api.authEnterLocal !== 'function') {
          return {
            status: 'error',
            message: 'Connected isolated Desktop is signed-out and window.electronAPI.authEnterLocal is unavailable',
          };
        }
        try {
          auth = await api.authEnterLocal();
          enteredLocalMode = true;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (message.includes('No handler registered')) {
            return { status: 'waiting', reason: message };
          }
          return { status: 'error', message: `authEnterLocal failed: ${message}` };
        }
      }
      if (auth?.mode !== 'local' || auth?.isAuthenticated || auth?.dataOwnerId !== 'local-v1') {
        return {
          status: 'error',
          message: `Expected isolated local session (mode=local, dataOwnerId=local-v1), got mode=${String(auth?.mode)}, isAuthenticated=${String(auth?.isAuthenticated)}, dataOwnerId=${String(auth?.dataOwnerId)}`,
        };
      }
      let database;
      try {
        database = await api.localDb.ensureReady(auth.dataOwnerId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes('No handler registered')) {
          return { status: 'waiting', reason: message };
        }
        return { status: 'error', message: `localDb.ensureReady failed: ${message}` };
      }
      if (!database?.ready) {
        return {
          status: 'error',
          message: `Isolated local database is not ready (${auth.dataOwnerId}): ${JSON.stringify(database?.error ?? database)}`,
        };
      }
      return {
        status: 'ready',
        mode: auth.mode,
        dataOwnerId: auth.dataOwnerId,
        enteredLocalMode,
      };
    });

    if (step?.status === 'ready') {
      return {
        mode: step.mode,
        dataOwnerId: step.dataOwnerId,
        enteredLocalMode: step.enteredLocalMode,
      };
    }
    if (step?.status === 'error') {
      throw new Error(step.message);
    }
    lastTransientError = step?.reason ?? 'unknown startup state';
    await delay(pollIntervalMs);
  }
  throw new Error(`Timed out entering isolated local session after ${timeoutMs}ms (${lastTransientError})`);
}

async function launchProdBundleDesktop(port, sandbox, profile, evidenceDir) {
  const appDir = path.join(root, 'apps/desktop');
  const electronBin = createRequire(path.join(appDir, 'package.json'))('electron');
  const indexHtml = path.join(appDir, '.vite/renderer/main_window/index.html');
  assert.ok(typeof electronBin === 'string' && existsSync(electronBin), `Electron binary not found: ${electronBin}`);
  assert.ok(existsSync(indexHtml), `Production renderer bundle not found: ${indexHtml}. Run pnpm --filter desktop package first.`);
  const launchSpec = buildProdBundleLaunchSpec({ electronBin, appDir, port, sandbox, profile });
  const child = spawn(launchSpec.command, launchSpec.args, {
    cwd: root,
    env: launchSpec.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout?.on('data', chunk => { log += chunk.toString(); });
  child.stderr?.on('data', chunk => { log += chunk.toString(); });
  await until('prod-bundle Electron CDP port', async () => {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`prod-bundle Electron exited before CDP port opened (code=${child.exitCode}, signal=${child.signalCode})`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      return res.ok;
    } catch {
      return false;
    }
  }, 45_000);
  await writeFile(path.join(evidenceDir, 'launch.log'), log);
  return { pid: child.pid, child };
}

async function launchPackagedDesktop(appPath, port, profile, evidenceDir) {
  assert.ok(existsSync(appPath), `Packaged app binary not found: ${appPath}`);
  const launchSpec = buildPackagedLaunchSpec({ appPath, port, profile });
  const child = spawn(launchSpec.command, launchSpec.args, {
    env: launchSpec.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout?.on('data', chunk => { log += chunk.toString(); });
  child.stderr?.on('data', chunk => { log += chunk.toString(); });
  await until('packaged Electron CDP port', async () => {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Packaged Desktop exited before CDP port opened (code=${child.exitCode}, signal=${child.signalCode})`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      return res.ok;
    } catch {
      return false;
    }
  }, 45_000);
  await writeFile(path.join(evidenceDir, 'launch.log'), log);
  return { pid: child.pid, child };
}

async function removeSandbox(profile) {
  assert.ok(
    !isOfficialUserDataDirName(profile),
    `Refusing to remove official Cindy userData directory: ${profile}`,
  );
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

function buildRichMessages(count, sentinel, includeHeavy) {
  const rows = [];
  const baseTs = Date.now() - count * 15_000;
  for (let i = 0; i < count; i++) {
    const isUser = i % 2 === 0;
    const isTail = i === count - 1;
    let content;
    if (isUser) {
      content = `第 ${i + 1} 轮提问（${sentinel}）：请分析当前任务切换与渲染链路的性能数据，并核对滚动锚点。`;
    } else if (includeHeavy && i % 16 === 1) {
      content = [
        `### 阶段 ${i + 1} 流程图与指标（${sentinel}）`,
        '',
        '```mermaid',
        'flowchart LR',
        '  Click["Sidebar Click"] --> Route["Route Commit"]',
        '  Route --> Stream["MessageStream"]',
        '  Stream --> Paint["First Paint"]',
        '```',
        '',
        '| 阶段 | 耗时 | 说明 |',
        '| --- | --- | --- |',
        `| Step ${i} | 12ms | 样式重算与虚拟化校验 |`,
      ].join('\n');
    } else if (includeHeavy && i % 14 === 3) {
      content = [
        `### 阶段 ${i + 1} 代码与截图（${sentinel}）`,
        '',
        '```typescript',
        `export function checkRow_${i}(scrollTop: number, height: number): boolean {`,
        '  return scrollTop >= 0 && height > 0;',
        '}',
        '```',
        '',
        `![pixel-${i}](${tinyPngDataUrl})`,
      ].join('\n');
    } else {
      content = `回复 #${i + 1}：这里是用于验证长会话切换、虚拟化窗口挂载和滚动恢复的真实多行 Markdown 段落。包含行内代码 \`viewport.reconcile(${i})\` 与 **强调标记**。${isTail ? ` TAIL_MARKER_${sentinel}` : ''}`;
    }
    rows.push({
      clientId: `${sentinel}-msg-${String(i).padStart(4, '0')}`,
      role: isUser ? 'user' : 'assistant',
      content,
      createdAt: new Date(baseTs + i * 1000).toISOString(),
    });
  }
  return rows;
}

function parseTrace(events, fallbackRendererPid) {
  const startMark = events.find(e => e.name === 'verify:switch-start');
  const rendererPid = startMark?.pid ?? fallbackRendererPid;
  const mainThreadEvents = events.filter(e => e.pid === rendererPid);
  const mainTid = startMark?.tid ?? (() => {
    const tidCounts = new Map();
    for (const e of mainThreadEvents) {
      if (e.name === 'RunTask' || e.name === 'UpdateLayoutTree') {
        tidCounts.set(e.tid, (tidCounts.get(e.tid) ?? 0) + 1);
      }
    }
    let bestTid = null;
    let bestCount = -1;
    for (const [tid, cnt] of tidCounts) {
      if (cnt > bestCount) { bestCount = cnt; bestTid = tid; }
    }
    return bestTid;
  })();
  const thread = mainThreadEvents.filter(e => e.tid === mainTid);
  const t0 = startMark?.ts ?? (thread[0]?.ts ?? 0);
  const windowEvents = thread.filter(e => typeof e.ts === 'number' && e.ts >= t0 - 2000 && e.ts <= t0 + 1_500_000);
  let recalcCount = 0;
  let recalcTotalMs = 0;
  let forcedRecalcCount = 0;
  let forcedRecalcMs = 0;
  let layoutCount = 0;
  let layoutTotalMs = 0;
  let paintCount = 0;
  let paintTotalMs = 0;
  const topRecalcs = [];
  const longTasks = [];
  for (const e of windowEvents) {
    const durMs = (e.dur ?? 0) / 1000;
    if (e.name === 'UpdateLayoutTree') {
      recalcCount++;
      recalcTotalMs += durMs;
      const stack = e.args?.beginData?.stackTrace;
      const forced = Array.isArray(stack) && stack.length > 0;
      if (forced) {
        forcedRecalcCount++;
        forcedRecalcMs += durMs;
      }
      const topFrames = forced
        ? stack.slice(0, 3).map(f => `${f.functionName || '(anon)'}@${path.basename(f.url || '')}:${f.lineNumber}`).join(' <- ')
        : '';
      topRecalcs.push({
        relMs: Number(((e.ts - t0) / 1000).toFixed(1)),
        durMs: Number(durMs.toFixed(2)),
        elements: e.args?.elementCount ?? 0,
        forced,
        stack: topFrames,
      });
    } else if (e.name === 'Layout') {
      layoutCount++;
      layoutTotalMs += durMs;
    } else if (e.name === 'Paint') {
      paintCount++;
      paintTotalMs += durMs;
    } else if (e.name === 'RunTask' && durMs >= 50) {
      longTasks.push({
        relMs: Number(((e.ts - t0) / 1000).toFixed(1)),
        durMs: Number(durMs.toFixed(1)),
      });
    }
  }
  topRecalcs.sort((a, b) => b.durMs - a.durMs);
  return {
    recalcCount,
    recalcTotalMs: Number(recalcTotalMs.toFixed(2)),
    forcedRecalcCount,
    forcedRecalcMs: Number(forcedRecalcMs.toFixed(2)),
    layoutCount,
    layoutTotalMs: Number(layoutTotalMs.toFixed(2)),
    paintCount,
    paintTotalMs: Number(paintTotalMs.toFixed(2)),
    longTaskCount: longTasks.length,
    maxLongTaskMs: longTasks.length ? Math.max(...longTasks.map(t => t.durMs)) : 0,
    longTasks: longTasks.slice(0, 10),
    topRecalcs: topRecalcs.slice(0, 12),
  };
}

async function runTracedSwitch(page, browserCdp, rendererPid, targetId, mode, title) {
  const traceChunks = [];
  const onData = ({ value }) => { traceChunks.push(...value); };
  browserCdp.on('Tracing.dataCollected', onData);
  const donePromise = new Promise(resolve => browserCdp.once('Tracing.tracingComplete', resolve));
  await browserCdp.send('Tracing.start', {
    categories: [
      'devtools.timeline',
      'disabled-by-default-devtools.timeline',
      'disabled-by-default-devtools.timeline.stack',
      'blink.user_timing',
    ].join(','),
    transferMode: 'ReportEvents',
  });

  const probeResult = await page.evaluate(async ({ targetId, mode, title }) => {
    const readItemsContainer = () => Array.from(document.querySelectorAll('.msg-stream-items')).find(
      el => !el.closest('[style*="display: none"]'),
    ) ?? null;
    const prevItems = readItemsContainer();
    const prevUrl = location.hash;
    const isBrandMarkVisible = () => Boolean(document.querySelector('[data-brand-loading-mark], .brand-loading-mark, svg[data-testid="brand-loading-mark"]'));
    const countMounted = () => {
      const box = readItemsContainer();
      if (!box) return { mounted: 0, placeholders: 0 };
      let mounted = 0;
      let placeholders = 0;
      for (const child of box.children) {
        if (child.hasAttribute('data-message-placeholder')) placeholders++;
        else if (child.hasAttribute('data-render-item-key')) mounted++;
      }
      return { mounted, placeholders };
    };

    const result = {
      targetId,
      urlMs: null,
      bmSeen: false,
      bmSeenMs: null,
      bmGoneMs: null,
      bmDurMs: 0,
      streamReadyMs: null,
      firstPaintMs: null,
      firstMountedCount: 0,
      finalMountedCount: 0,
      finalPlaceholderCount: 0,
    };

    let clickTarget = null;
    if (mode === 'sidebar-click') {
      const leaf = Array.from(document.querySelectorAll('span, div, p, button, a')).find(
        el => el.childElementCount === 0 && el.textContent?.trim() === title && el.getBoundingClientRect().height > 0,
      );
      clickTarget = leaf?.closest('button, a, [role="button"], [data-scroll-key]') ?? leaf;
      if (!clickTarget) throw new Error(`Sidebar item not found: ${title}`);
    }

    const t0 = performance.now();
    performance.mark('verify:switch-start');

    let settled = false;
    let resolveDone;
    const done = new Promise(r => { resolveDone = r; });

    const checkDom = () => {
      const now = performance.now() - t0;
      if (result.urlMs === null && location.hash !== prevUrl && location.hash.includes(targetId)) {
        result.urlMs = Number(now.toFixed(1));
      }
      const bm = isBrandMarkVisible();
      if (bm && !result.bmSeen) {
        result.bmSeen = true;
        result.bmSeenMs = Number(now.toFixed(1));
      } else if (!bm && result.bmSeen && result.bmGoneMs === null) {
        result.bmGoneMs = Number(now.toFixed(1));
        result.bmDurMs = Number((result.bmGoneMs - result.bmSeenMs).toFixed(1));
      }
      const curItems = readItemsContainer();
      const urlMatched = location.hash.includes(targetId);
      if (urlMatched && curItems && !bm) {
        const counts = countMounted();
        const hasTargetContent = Boolean(curItems.textContent?.includes(title));
        if (hasTargetContent && counts.mounted > 0 && result.streamReadyMs === null) {
          result.streamReadyMs = Number(now.toFixed(1));
          result.firstMountedCount = counts.mounted;
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              if (!settled) {
                settled = true;
                result.firstPaintMs = Number((performance.now() - t0).toFixed(1));
                const finalCounts = countMounted();
                result.finalMountedCount = finalCounts.mounted;
                result.finalPlaceholderCount = finalCounts.placeholders;
                resolveDone();
              }
            });
          });
        }
      }
    };

    const observer = new MutationObserver(() => checkDom());
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
    const onHash = () => checkDom();
    window.addEventListener('hashchange', onHash);

    if (clickTarget) {
      clickTarget.click();
    } else {
      location.hash = `#/cc-agent/${targetId}`;
    }
    checkDom();

    await Promise.race([done, new Promise(r => setTimeout(r, 4000))]);
    await new Promise(r => setTimeout(r, 250));
    observer.disconnect();
    window.removeEventListener('hashchange', onHash);
    if (!settled) {
      const finalCounts = countMounted();
      result.finalMountedCount = finalCounts.mounted;
      result.finalPlaceholderCount = finalCounts.placeholders;
    }
    return result;
  }, { targetId, mode, title });

  await browserCdp.send('Tracing.end');
  await donePromise;
  browserCdp.off('Tracing.dataCollected', onData);
  const trace = parseTrace(traceChunks, rendererPid);
  return { probe: probeResult, trace };
}

async function readViewportAnchorState(page) {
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
    let visiblePlaceholders = 0;
    let visibleMounted = 0;
    for (const child of items.children) {
      const rect = child.getBoundingClientRect();
      if (rect.bottom <= rootRect.top || rect.top >= rootRect.bottom) continue;
      if (child.hasAttribute('data-message-placeholder')) visiblePlaceholders++;
      else visibleMounted++;
      if (topVisibleId === null && child.getAttribute('data-message-client-id')) {
        topVisibleId = child.getAttribute('data-message-client-id');
        topVisibleOffset = Number((rect.top - rootRect.top).toFixed(1));
      }
    }
    return {
      scrollTop: Math.round(scroller.scrollTop),
      scrollHeight: Math.round(scroller.scrollHeight),
      clientHeight: Math.round(scroller.clientHeight),
      distFromBottom: Math.round(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight),
      topVisibleId,
      topVisibleOffset,
      visibleMounted,
      visiblePlaceholders,
      streamDomNodes: items.querySelectorAll('*').length,
      totalDomNodes: document.querySelectorAll('*').length,
    };
  });
}

async function scrollStreamToFraction(page, fraction) {
  await page.evaluate(async (frac) => {
    const items = Array.from(document.querySelectorAll('.msg-stream-items')).find(
      el => !el.closest('[style*="display: none"]'),
    );
    let scroller = items?.parentElement;
    while (scroller && scroller !== document.body) {
      const oy = getComputedStyle(scroller).overflowY;
      if (oy === 'auto' || oy === 'scroll') break;
      scroller = scroller.parentElement;
    }
    if (!scroller) throw new Error('Message scroller not found');
    scroller.scrollTop = Math.round((scroller.scrollHeight - scroller.clientHeight) * frac);
    scroller.dispatchEvent(new Event('scroll'));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    await new Promise(r => setTimeout(r, 250));
  }, fraction);
}

function median(values) {
  const nums = values.filter(v => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  return nums.length ? nums[Math.floor(nums.length / 2)] : null;
}

async function main() {
  const argv = process.argv.slice(2);
  const labelIdx = argv.indexOf('--label');
  const label = labelIdx >= 0 ? argv[labelIdx + 1] : 'baseline';
  const appIdx = argv.indexOf('--app');
  const appPath = appIdx >= 0 ? argv[appIdx + 1] : null;
  const prodBundle = argv.includes('--prod-bundle');
  const soakCountIdx = argv.indexOf('--soak');
  const soakSwitches = soakCountIdx >= 0 ? Number(argv[soakCountIdx + 1]) : 60;
  const skipSoak = argv.includes('--skip-soak');

  const evidenceDir = await mkdtemp(path.join(tmpdir(), `cindy-switch-verify-${label}-`));
  const sandbox = `switch-verify-${path.basename(evidenceDir).slice(-6).toLowerCase()}`;
  const profile = defaultIsolatedUserDataDir(sandbox, region);
  const workdir = path.join(evidenceDir, 'project');
  const streamState = { count: 0, startedAt: null, firstDeltaAt: null, endedAt: null };
  const server = createStreamingFixture(streamState);
  let browser;
  let launchedChild = null;
  let ownsSandbox = false;
  let profileVerified = false;
  let profileIsolationRejected = false;
  const consoleErrors = [];
  const mode = appPath ? 'packaged' : prodBundle ? 'prod-bundle' : 'dev';

  try {
    await createIsolatedProfile(profile);
    ownsSandbox = true;
    await writeFile(path.join(profile, 'native-provider-auth.json'), JSON.stringify({
      revoked: { anthropic: 'switch-verify-e2e', openai: 'switch-verify-e2e', xai: 'switch-verify-e2e' },
    }), { flag: 'wx', mode: 0o600 });
    await mkdir(workdir);
    const modelPort = await listen(server);
    const reserve = createServer();
    const port = await listen(reserve);
    await closeServer(reserve);

    const launched = appPath
      ? await launchPackagedDesktop(appPath, port, profile, evidenceDir)
      : prodBundle
        ? await launchProdBundleDesktop(port, sandbox, profile, evidenceDir)
        : await launchDevDesktop(port, sandbox, evidenceDir);
    launchedChild = launched.child;

    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 25_000 });
    const browserCdp = await browser.newBrowserCDPSession();
    const page = await until('main renderer', async () => browser.contexts().flatMap(c => c.pages())
      .find(p => /^(?:http:\/\/localhost:\d+|file:\/\/)/.test(p.url()) && !p.url().includes('devtools')), 60_000);
    let verifiedProfile;
    try {
      verifiedProfile = await verifyConnectedDesktopProfile({
        browserCdp,
        expectedProfileDir: profile,
        mode,
      });
      profileVerified = true;
    } catch (error) {
      profileIsolationRejected = true;
      throw error;
    }
    await ensureIsolatedLocalSession(page);
    page.on('pageerror', err => consoleErrors.push(`pageerror: ${err.message}`));
    page.on('console', msg => {
      if (msg.type() === 'error') consoleErrors.push(`console.error: ${msg.text()}`);
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('.tiptap[contenteditable=true]').first().waitFor({ timeout: 60_000 });

    const { rendererPid } = verifiedProfile;

    const provider = await page.evaluate(async ({ baseUrl, providerId, modelId, fakeKey }) =>
      window.electronAPI.maker.createCustomProvider({
        id: providerId,
        name: 'Switch Verify Fixture',
        auth: { method: 'apiKey' },
        runtimes: { codex: { baseUrl, wireProtocol: 'openai-responses', models: [{ id: modelId, name: modelId }] } },
      }, { codex: fakeKey }),
    { baseUrl: `http://127.0.0.1:${modelPort}/v1`, providerId, modelId, fakeKey });
    assert.ok(provider.ok, 'Could not configure loopback fixture provider');

    const specs = [
      { key: 'shortA', title: 'VERIFY-SHORT-A', count: 12, heavy: false, archived: false },
      { key: 'shortB', title: 'VERIFY-SHORT-B', count: 12, heavy: false, archived: false },
      { key: 'longA', title: 'VERIFY-LONG-A', count: 220, heavy: true, archived: false },
      { key: 'longB', title: 'VERIFY-LONG-B', count: 220, heavy: true, archived: false },
      { key: 'archivedA', title: 'VERIFY-ARCHIVED-A', count: 110, heavy: true, archived: true },
      { key: 'soak1', title: 'VERIFY-SOAK-1', count: 140, heavy: true, archived: false },
      { key: 'soak2', title: 'VERIFY-SOAK-2', count: 140, heavy: true, archived: false },
      { key: 'soak3', title: 'VERIFY-SOAK-3', count: 120, heavy: true, archived: false },
    ];
    const sessions = {};
    for (const spec of specs) {
      const rows = buildRichMessages(spec.count, spec.title, spec.heavy);
      const created = await page.evaluate(async ({ spec, rows, workdir, modelId }) => {
        const res = await window.electronAPI.localDb.sessions.create({
          title: spec.title,
          workingDir: workdir,
          agentKind: 'codex',
          model: modelId,
        });
        const id = res?.id ?? res?.session?.id;
        if (!id) throw new Error(`Failed creating session ${spec.title}: ${JSON.stringify(res)}`);
        for (const row of rows) {
          await window.electronAPI.localDb.messages.create(id, {
            clientId: row.clientId,
            role: row.role,
            content: row.content,
            createdAt: row.createdAt,
          });
        }
        if (spec.archived) {
          await window.electronAPI.localDb.sessions.update(id, { status: 'archived' });
        }
        return id;
      }, { spec, rows, workdir, modelId });
      sessions[spec.key] = { ...spec, id: created };
    }

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('.tiptap[contenteditable=true]').first().waitFor({ timeout: 60_000 });
    await delay(1200);

    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    await cdp.send('HeapProfiler.enable');

    const coldLongA = await runTracedSwitch(page, browserCdp, rendererPid, sessions.longA.id, 'sidebar-click', sessions.longA.title);
    await runTracedSwitch(page, browserCdp, rendererPid, sessions.longB.id, 'sidebar-click', sessions.longB.title);
    await runTracedSwitch(page, browserCdp, rendererPid, sessions.shortA.id, 'sidebar-click', sessions.shortA.title);
    await runTracedSwitch(page, browserCdp, rendererPid, sessions.shortB.id, 'sidebar-click', sessions.shortB.title);

    const hotShortRuns = [];
    for (let i = 0; i < 4; i++) {
      const target = i % 2 === 0 ? sessions.shortA : sessions.shortB;
      hotShortRuns.push(await runTracedSwitch(page, browserCdp, rendererPid, target.id, 'sidebar-click', target.title));
    }

    await runTracedSwitch(page, browserCdp, rendererPid, sessions.longA.id, 'sidebar-click', sessions.longA.title);
    const hotLongBottomRuns = [];
    for (let i = 0; i < 4; i++) {
      const target = i % 2 === 0 ? sessions.longB : sessions.longA;
      hotLongBottomRuns.push(await runTracedSwitch(page, browserCdp, rendererPid, target.id, 'sidebar-click', target.title));
    }

    await scrollStreamToFraction(page, 0.42);
    const midBefore = await readViewportAnchorState(page);
    await runTracedSwitch(page, browserCdp, rendererPid, sessions.longB.id, 'sidebar-click', sessions.longB.title);
    const hotLongMidRestore = await runTracedSwitch(page, browserCdp, rendererPid, sessions.longA.id, 'sidebar-click', sessions.longA.title);
    const midAfter = await readViewportAnchorState(page);
    await page.screenshot({ path: path.join(evidenceDir, 'mid-scroll-restore.png') });

    const midRestoreCheck = {
      before: midBefore,
      after: midAfter,
      sameAnchorId: Boolean(midBefore?.topVisibleId && midBefore.topVisibleId === midAfter?.topVisibleId),
      scrollDeltaPx: midBefore && midAfter ? Math.abs(midBefore.scrollTop - midAfter.scrollTop) : null,
      offsetDeltaPx: midBefore?.topVisibleOffset != null && midAfter?.topVisibleOffset != null
        ? Number(Math.abs(midBefore.topVisibleOffset - midAfter.topVisibleOffset).toFixed(1))
        : null,
      visiblePlaceholders: midAfter?.visiblePlaceholders ?? null,
    };

    const hotArchivedFirst = await runTracedSwitch(page, browserCdp, rendererPid, sessions.archivedA.id, 'hash-nav', sessions.archivedA.title);
    await runTracedSwitch(page, browserCdp, rendererPid, sessions.longB.id, 'sidebar-click', sessions.longB.title);
    const hotArchived = await runTracedSwitch(page, browserCdp, rendererPid, sessions.archivedA.id, 'hash-nav', sessions.archivedA.title);

    await runTracedSwitch(page, browserCdp, rendererPid, sessions.longA.id, 'sidebar-click', sessions.longA.title);
    await scrollStreamToFraction(page, 0.42);
    const resizeBefore = await readViewportAnchorState(page);
    await runTracedSwitch(page, browserCdp, rendererPid, sessions.longB.id, 'sidebar-click', sessions.longB.title);
    await page.setViewportSize({ width: 1040, height: 720 });
    await delay(300);
    await runTracedSwitch(page, browserCdp, rendererPid, sessions.longA.id, 'sidebar-click', sessions.longA.title);
    await delay(300);
    const resizeAfter = await readViewportAnchorState(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await delay(300);
    const resizeWhileAwayCheck = {
      before: resizeBefore,
      after: resizeAfter,
      nonZeroScroll: (resizeAfter?.scrollTop ?? 0) > 0,
      hasVisibleMounted: (resizeAfter?.visibleMounted ?? 0) > 0,
      zeroVisiblePlaceholders: (resizeAfter?.visiblePlaceholders ?? 1) === 0,
    };

    await runTracedSwitch(page, browserCdp, rendererPid, sessions.longA.id, 'sidebar-click', sessions.longA.title);
    await runTracedSwitch(page, browserCdp, rendererPid, sessions.longB.id, 'sidebar-click', sessions.longB.title);
    const findIsolationCheck = await page.evaluate(async () => {
      const host = document.querySelector('[data-session-history-search]');
      const hiddenStreams = Array.from(document.querySelectorAll('.msg-stream-items')).filter(
        el => Boolean(el.closest('[style*="display: none"]')),
      );
      const mainRoot = document.querySelector('main') ?? document.body;
      const hiddenAExposedInMainText = mainRoot.innerText.includes('TAIL_MARKER_VERIFY-LONG-A');
      const activeBInMainText = mainRoot.innerText.includes('TAIL_MARKER_VERIFY-LONG-B');
      if (!host) {
        return {
          opened: false,
          hiddenStreamCount: hiddenStreams.length,
          hiddenAExposedInMainText,
          activeBInMainText,
        };
      }
      host.dispatchEvent(new Event('open-session-history-search'));
      await new Promise(r => setTimeout(r, 250));
      const input = host.querySelector('input');
      if (!input) {
        return {
          opened: false,
          hiddenStreamCount: hiddenStreams.length,
          hiddenAExposedInMainText,
          activeBInMainText,
        };
      }
      const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setNativeValue?.call(input, 'TAIL_MARKER_VERIFY-LONG-A');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(r => setTimeout(r, 350));
      const staleText = host.innerText;
      setNativeValue?.call(input, 'TAIL_MARKER_VERIFY-LONG-B');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(r => setTimeout(r, 350));
      const activeText = host.innerText;
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return {
        opened: true,
        hiddenStreamCount: hiddenStreams.length,
        hiddenAExposedInMainText,
        activeBInMainText,
        staleFoundInSearch: staleText.includes('TAIL_MARKER_VERIFY-LONG-A') && !staleText.includes('0/0') && !/无匹配|No results|0 条/i.test(staleText),
        activeFoundInSearch: activeText.includes('TAIL_MARKER_VERIFY-LONG-B'),
      };
    });

    const popoverCheck = await page.evaluate(async () => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('switch-verify-model') || b.getAttribute('aria-haspopup') === 'listbox');
      if (!btn) return { found: false };
      btn.click();
      await new Promise(r => setTimeout(r, 250));
      const listbox = document.querySelector('[role="listbox"]');
      const rect = listbox?.getBoundingClientRect();
      return {
        found: true,
        opened: Boolean(listbox),
        rect: rect ? { top: Math.round(rect.top), bottom: Math.round(rect.bottom), width: Math.round(rect.width), height: Math.round(rect.height) } : null,
        insideViewport: Boolean(rect && rect.width > 80 && rect.height > 60 && rect.top >= 0 && rect.bottom <= window.innerHeight + 2),
      };
    });
    await page.screenshot({ path: path.join(evidenceDir, 'popover-open.png') });
    await page.keyboard.press('Escape');
    await delay(150);

    await runTracedSwitch(page, browserCdp, rendererPid, sessions.shortA.id, 'sidebar-click', sessions.shortA.title);
    const editor = page.locator('.tiptap[contenteditable=true]').first();
    await editor.click();
    await editor.fill('请输出后台流式校验结果');
    await page.keyboard.press('Enter');
    await until('background stream first delta', () => streamState.firstDeltaAt !== null, 20_000);
    await runTracedSwitch(page, browserCdp, rendererPid, sessions.shortB.id, 'sidebar-click', sessions.shortB.title);
    await until('background stream completed while away', () => streamState.endedAt !== null, 25_000);
    await delay(500);
    await runTracedSwitch(page, browserCdp, rendererPid, sessions.shortA.id, 'sidebar-click', sessions.shortA.title);
    await delay(350);
    const bgStreamAnchor = await readViewportAnchorState(page);
    const bgStreamHasToken = await page.evaluate(() => {
      const visible = Array.from(document.querySelectorAll('.msg-stream-items')).find(
        el => !el.closest('[style*="display: none"]'),
      );
      return visible?.textContent?.includes('BG_STREAM_COMPLETE_TOKEN') ?? false;
    });
    const backgroundStreamingCheck = {
      tokenRendered: bgStreamHasToken,
      distFromBottom: bgStreamAnchor?.distFromBottom ?? null,
      nearBottom: (bgStreamAnchor?.distFromBottom ?? 9999) <= 80,
    };

    const raceCheck = await page.evaluate(async ({ s1, s2 }) => {
      location.hash = `#/cc-agent/${s1.id}`;
      await new Promise(r => setTimeout(r, 25));
      location.hash = `#/cc-agent/${s2.id}`;
      await new Promise(r => setTimeout(r, 25));
      location.hash = `#/cc-agent/${s1.id}`;
      await new Promise(r => setTimeout(r, 25));
      location.hash = `#/cc-agent/${s2.id}`;
      await new Promise(r => setTimeout(r, 900));
      const visible = Array.from(document.querySelectorAll('.msg-stream-items')).find(
        el => !el.closest('[style*="display: none"]'),
      );
      const text = visible?.textContent ?? '';
      return {
        finalHashMatchesS2: location.hash.includes(s2.id),
        hasS2Marker: text.includes(s2.title),
        hasStaleS1Marker: text.includes(s1.title),
      };
    }, { s1: sessions.soak1, s2: sessions.soak2 });

    await runTracedSwitch(page, browserCdp, rendererPid, sessions.soak3.id, 'sidebar-click', sessions.soak3.title);
    await page.evaluate(async (id) => {
      await window.electronAPI.localDb.sessions.update(id, { status: 'archived' });
    }, sessions.soak3.id);
    await delay(250);
    await runTracedSwitch(page, browserCdp, rendererPid, sessions.longA.id, 'sidebar-click', sessions.longA.title);
    const postDeleteAnchor = await readViewportAnchorState(page);
    const deleteEvictionCheck = {
      recoveredCleanly: Boolean(postDeleteAnchor && postDeleteAnchor.visibleMounted > 0),
    };

    const soakSamples = [];
    if (!skipSoak) {
      const soakTargets = [sessions.longA, sessions.longB, sessions.soak1, sessions.soak2, sessions.shortA, sessions.shortB];
      for (let i = 0; i < soakSwitches; i++) {
        const target = soakTargets[i % soakTargets.length];
        await page.evaluate((id) => { location.hash = `#/cc-agent/${id}`; }, target.id);
        await delay(140);
        if ((i + 1) % 20 === 0) {
          await delay(300);
          await cdp.send('HeapProfiler.collectGarbage');
          await delay(150);
          const metrics = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
          soakSamples.push({
            atSwitch: i + 1,
            jsHeapMB: Number(((metrics.JSHeapUsedSize ?? 0) / 1048576).toFixed(1)),
            domNodes: metrics.Nodes ?? 0,
            listeners: metrics.JSEventListeners ?? 0,
          });
        }
      }
    }

    await runTracedSwitch(page, browserCdp, rendererPid, sessions.longA.id, 'sidebar-click', sessions.longA.title);
    await delay(300);
    await page.screenshot({ path: path.join(evidenceDir, 'theme-current.png') });
    await page.evaluate(() => { document.documentElement.classList.toggle('dark'); });
    await delay(250);
    await page.screenshot({ path: path.join(evidenceDir, 'theme-toggled.png') });
    await page.evaluate(() => { document.documentElement.classList.toggle('dark'); });

    const summarizeGroup = (runs) => ({
      count: runs.length,
      urlMsMed: median(runs.map(r => r.probe.urlMs)),
      bmRate: `${runs.filter(r => r.probe.bmSeen).length}/${runs.length}`,
      bmDurMsMed: median(runs.map(r => r.probe.bmDurMs)),
      streamReadyMsMed: median(runs.map(r => r.probe.streamReadyMs)),
      firstPaintMsMed: median(runs.map(r => r.probe.firstPaintMs)),
      recalcTotalMsMed: median(runs.map(r => r.trace.recalcTotalMs)),
      forcedRecalcMsMed: median(runs.map(r => r.trace.forcedRecalcMs)),
      forcedRecalcCountMed: median(runs.map(r => r.trace.forcedRecalcCount)),
      layoutTotalMsMed: median(runs.map(r => r.trace.layoutTotalMs)),
      maxLongTaskMsMed: median(runs.map(r => r.trace.maxLongTaskMs)),
      lastTopRecalcs: runs.at(-1)?.trace.topRecalcs.slice(0, 8) ?? [],
    });

    const report = {
      label,
      mode: appPath ? 'packaged' : prodBundle ? 'prod-bundle' : 'dev',
      platform: process.platform,
      arch: process.arch,
      createdAt: new Date().toISOString(),
      performance: {
        coldLongA,
        hotShort: summarizeGroup(hotShortRuns),
        hotLongBottom: summarizeGroup(hotLongBottomRuns),
        hotLongMidRestore,
        hotArchivedFirst: { probe: hotArchivedFirst.probe, forcedRecalcMs: hotArchivedFirst.trace.forcedRecalcMs },
        hotArchived,
      },
      checks: {
        midRestoreCheck,
        resizeWhileAwayCheck,
        findIsolationCheck,
        popoverCheck,
        backgroundStreamingCheck,
        raceCheck,
        deleteEvictionCheck,
        soakSamples,
        consoleErrorCount: consoleErrors.length,
        consoleErrors: consoleErrors.slice(0, 10),
      },
    };

    await writeFile(path.join(evidenceDir, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({
      label: report.label,
      mode: report.mode,
      perf: {
        coldLongA: { fp: coldLongA.probe.firstPaintMs, bm: coldLongA.probe.bmDurMs, forcedRecalcMs: coldLongA.trace.forcedRecalcMs, forcedCnt: coldLongA.trace.forcedRecalcCount },
        hotShort: { fp: report.performance.hotShort.firstPaintMsMed, bm: report.performance.hotShort.bmDurMsMed, forcedRecalcMs: report.performance.hotShort.forcedRecalcMsMed, forcedCnt: report.performance.hotShort.forcedRecalcCountMed },
        hotLongBottom: { fp: report.performance.hotLongBottom.firstPaintMsMed, bm: report.performance.hotLongBottom.bmDurMsMed, forcedRecalcMs: report.performance.hotLongBottom.forcedRecalcMsMed, forcedCnt: report.performance.hotLongBottom.forcedRecalcCountMed },
        hotLongMidRestore: { fp: hotLongMidRestore.probe.firstPaintMs, bm: hotLongMidRestore.probe.bmDurMs, forcedRecalcMs: hotLongMidRestore.trace.forcedRecalcMs, forcedCnt: hotLongMidRestore.trace.forcedRecalcCount },
        hotArchived: { fp: hotArchived.probe.firstPaintMs, bm: hotArchived.probe.bmDurMs, forcedRecalcMs: hotArchived.trace.forcedRecalcMs, forcedCnt: hotArchived.trace.forcedRecalcCount },
      },
      checks: report.checks,
      evidenceDir,
    }, null, 2));
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    if (browser) {
      if (profileVerified) {
        const bcdp = await browser.newBrowserCDPSession().catch(() => null);
        await Promise.race([bcdp?.send('Browser.close').catch(() => {}), delay(5000)]);
      }
      await browser.close().catch(() => {});
    }
    if (launchedChild && !launchedChild.killed) {
      launchedChild.kill('SIGTERM');
    }
    if (server.listening) await closeServer(server);
    if (!profileIsolationRejected) {
      try {
        if (ownsSandbox) await removeSandbox(profile);
      } catch (error) {
        console.error(`Could not clean sandbox: ${error.message}`);
        process.exitCode = 1;
      }
    }
    console.log(`REPORT=${evidenceDir}`);
  }
}

function isMainEntrypoint(argv1 = process.argv[1], moduleUrl = import.meta.url) {
  if (!argv1) return false;
  const modulePath = fileURLToPath(moduleUrl);
  if (path.resolve(argv1) === modulePath) return true;
  try {
    return realpathSync(argv1) === realpathSync(modulePath);
  } catch {
    return false;
  }
}

if (isMainEntrypoint()) {
  await main();
}
