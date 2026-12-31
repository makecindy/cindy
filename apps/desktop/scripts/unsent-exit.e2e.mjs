import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { collectDesktopWhoamiReport, scanProcessTable } from '../../../scripts/desktop-whoami.mjs';
import { defaultIsolatedUserDataDir } from '../../../scripts/restart-desktop-remote.mjs';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const out = path.resolve(process.env.EVIDENCE_DIR ?? 'unsent-exit-evidence');
const region = 'cn';
const sandbox = 'unsent-exit-' + randomUUID().slice(0, 8);
const profile = defaultIsolatedUserDataDir(sandbox, region);
const PORT = 9333;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mNk+M9Qz0AEYBxVSF+FAAhKDveksOjmAAAAAElFTkSuQmCC', 'base64');
const steps = [];
const note = (name, value) => { steps.push({ name, value, at: Date.now() - started }); console.log('STEP', name, JSON.stringify(value)); };
const started = Date.now();
await mkdir(out, { recursive: true });

async function until(label, read, timeout = 60_000, every = 200) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { const value = await read(); if (value) return value; } catch (error) { last = error; }
    await delay(every);
  }
  throw new Error('Timed out: ' + label + (last ? ' (' + last.message + ')' : ''));
}

async function open(round) {
  const env = { ...process.env, XDT_CDP_PORT: String(PORT), XDT_DISABLE_MODELS_FETCH: '1' };
  for (const name of ['XDT_USER_DATA_DIR', 'XDT_ISOLATED_NAME', 'CINDY_HOST_API']) delete env[name];
  const args = [path.join(root, 'scripts/restart-desktop-remote.mjs'), `--region=${region}`, `--isolated=${sandbox}`,
    '--isolated-auth', '--mock', '--passive', '--refuse-running'];
  if (process.platform === 'darwin') args.push('--reuse-terminal');
  const child = spawn(process.execPath, args, { cwd: root, env, stdio: ['inherit', 'pipe', 'pipe'] });
  const log = createWriteStream(path.join(out, `launch-${round}.log`));
  child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false });
  const pid = await until('desktop ready', async () => {
    if (!(await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(1000) })).ok) return;
    const report = collectDesktopWhoamiReport({ rootDir: root, userDataDir: profile });
    return report.instances.find(row => row.ready && row.userDataDir === profile)?.pid;
  }, 420_000, 1000);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
  const page = await until('main window', async () => {
    for (const candidate of browser.contexts().flatMap(context => context.pages())) {
      if (await candidate.evaluate(() => Boolean(window.electronAPI?.maker?.input && window.electronAPI?.unsentWork
        && !location.pathname.includes('sidebar') && document.body?.innerText.trim())).catch(() => false)) return candidate;
    }
  }, 120_000);
  await until('local data', () => page.evaluate(async () => {
    const auth = await window.electronAPI.authInitialize();
    return auth.dataOwnerId === 'local-v1' && (await window.electronAPI.localDb.ensureReady('local-v1')).ready;
  }), 120_000);
  return { browser, page, pid, main: await mainProcess(pid) };
}

async function mainProcess(pid) {
  process.kill(pid, 'SIGUSR1');
  const url = await until('main inspector', async () =>
    (await (await fetch('http://127.0.0.1:9229/json/list')).json())[0]?.webSocketDebuggerUrl);
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let id = 0;
  const waiting = new Map();
  socket.onmessage = ({ data }) => { const message = JSON.parse(data); waiting.get(message.id)?.(message); };
  return async expression => {
    const reply = await new Promise(resolve => {
      waiting.set(++id, resolve);
      socket.send(JSON.stringify({ id, method: 'Runtime.evaluate',
        params: { expression, includeCommandLineAPI: true, awaitPromise: true, returnByValue: true } }));
    });
    if (reply.result?.exceptionDetails) throw new Error(JSON.stringify(reply.result.exceptionDetails).slice(0, 600));
    return reply.result?.result?.value;
  };
}

const ask = main => main(`(async () => {
  const { BrowserWindow, ipcMain } = require('electron');
  const channel = 'window-unsent-work:answer';
  const original = ipcMain._invokeHandlers.get(channel);
  const win = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('#/'));
  const started = Date.now();
  try {
    return await new Promise(resolve => {
      const timer = setTimeout(() => resolve({ timeout: true }), 8000);
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, (_event, requestId, kinds) => {
        if (requestId === 'e2e') { clearTimeout(timer); resolve({ kinds, ms: Date.now() - started }); }
        return true;
      });
      win.webContents.send('window-unsent-work:request', { requestId: 'e2e' });
    });
  } finally {
    ipcMain._invokeHandlers.set(channel, original);
  }
})()`);

async function quit({ browser, pid, main }) {
  void main(`setTimeout(() => require('electron').app.quit(), 0); true`).catch(() => {});
  await until('normal exit', () => !scanProcessTable().processes.some(row => row.pid === pid), 60_000, 100);
  await browser.close().catch(() => {});
  await until('dev launcher exit', () => !scanProcessTable().processes.some(row => row.command.includes(profile)), 60_000);
}

async function composer(page, hash) {
  await page.evaluate(value => { location.hash = value; }, hash);
  const box = page.locator('.ProseMirror[contenteditable="true"]').last();
  await box.waitFor({ timeout: 60_000 });
  return box;
}

async function paste(box, name) {
  await box.evaluate((node, { base64, name }) => {
    const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], name, { type: 'image/png' }));
    node.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, { base64: PNG.toString('base64'), name });
}

async function savedDrafts() {
  const found = [];
  const walk = async dir => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory() && !['node_modules', 'Cache', 'Code Cache', 'GPUCache'].includes(entry.name)) await walk(file);
      else if (entry.name === 'composer-drafts.json') found.push(JSON.parse(await readFile(file, 'utf8')));
    }
  };
  await walk(profile);
  return found.flatMap(file => Object.values(file.drafts ?? file)).filter(row => row && typeof row === 'object' && 'text' in row)
    .map(row => ({ key: row.sessionKey, text: row.text, attachments: row.attachments?.map(a => [a.name, a.category, Boolean(a.mediaUrl), Boolean(a.stagedPath)]) }));
}

const shown = (page, box) => page.evaluate(() => ({
  images: [...document.images].filter(img => /^(cindy-media|xdt-image|blob|data):/.test(img.currentSrc || img.src)
    && img.closest('[data-composer], form, main, body') && img.naturalWidth > 0).map(img => (img.currentSrc || img.src).slice(0, 40)),
})).then(async value => ({ ...value, text: await box.innerText() }));

let app;
try {
  const notes = path.join(out, 'notes.txt');
  await writeFile(notes, 'sample attachment for the exit check\n');
  app = await open(1);
  const provider = await app.page.evaluate(() => window.electronAPI.maker.createCustomProvider({
    id: 'unsent-exit-fixture', name: 'Unsent exit fixture', auth: { method: 'apiKey' },
    runtimes: { codex: { baseUrl: 'http://127.0.0.1:9/v1', wireProtocol: 'openai-responses', models: [{ id: 'fixture-model', name: 'fixture-model' }] } },
  }, { codex: 'unsent-exit-not-a-credential' }));
  assert.ok(provider.ok, 'fixture provider');
  const session = await app.page.evaluate(async dir => (await window.electronAPI.localDb.sessions.create({
    title: 'Unsent exit check', workingDir: dir, workspaceKind: 'project', agentKind: 'codex', model: 'fixture-model',
    providerId: 'unsent-exit-fixture', effort: 'medium' })).id, out);
  note('window before typing', await ask(app.main));
  let box = await composer(app.page, '#/cc-agent/' + session);
  await box.click();
  await paste(box, 'shot.png');
  await app.page.locator('input[type="file"][multiple]').last().setInputFiles(notes);
  await until('attachments on disk', async () => (await savedDrafts()).some(row => row.key === session && row.attachments?.length === 2), 30_000);
  await box.click();
  await app.page.keyboard.type('first words ');
  note('window with a saved draft', await ask(app.main));
  note('screen before exit', await shown(app.page, box));
  await app.page.screenshot({ path: path.join(out, 'before.png') });
  await box.click();
  await app.page.keyboard.press('End');
  await app.page.keyboard.type('last words');
  await quit(app);
  note('disk after exit', await savedDrafts());

  app = await open(2);
  box = await composer(app.page, '#/cc-agent/' + session);
  const after = await until('draft restored', async () => {
    const value = await shown(app.page, box);
    return value.text.includes('last words') && value.images.length > 0 && value;
  }, 60_000);
  note('screen after reopening', after);
  assert.ok(await app.page.getByText('notes.txt').first().isVisible(), 'the file is shown again');
  assert.match(after.text, /first words last words/);
  await app.page.screenshot({ path: path.join(out, 'after.png') });

  await app.main(`(() => { const { ipcMain } = require('electron'); const channel = 'maker:composer-draft:mutate';
    globalThis.savedMutate = ipcMain._invokeHandlers.get(channel); ipcMain._invokeHandlers.set(channel, () => { throw new Error('disk full'); }); return true; })()`);
  await box.click();
  await app.page.keyboard.type(' cannot be saved');
  const failing = await ask(app.main);
  note('window when saving fails', failing);
  await app.main(`require('electron').ipcMain._invokeHandlers.set('maker:composer-draft:mutate', globalThis.savedMutate); true`);
  const recovered = await ask(app.main);
  note('window once saving works again', recovered);
  await quit(app);
  const drafts = await savedDrafts();
  note('disk after second exit', drafts);
  app = undefined;

  const byName = Object.fromEntries(steps.map(step => [step.name, step.value]));
  assert.deepEqual(byName['window before typing'].kinds, []);
  assert.deepEqual(byName['window with a saved draft'].kinds, []);
  assert.deepEqual(failing.kinds, ['draft']);
  assert.ok(failing.ms < 5000, 'a failed save is reported in time');
  assert.deepEqual(recovered.kinds, []);
  const draft = drafts.find(row => row.key === session);
  assert.match(draft.text, /cannot be saved/);
  assert.equal(draft.attachments.length, 2);
  console.log('PASS');
} catch (error) {
  console.error(error);
  note('error', String(error?.stack ?? error));
  await app?.page.screenshot({ path: path.join(out, 'failure.png') }).catch(() => {});
  process.exitCode = 1;
} finally {
  await copyFile(path.join(root, 'apps/desktop/logs/dev-terminal.log'), path.join(out, 'dev-terminal.log')).catch(() => {});
  await writeFile(path.join(out, 'steps.json'), JSON.stringify(steps, null, 2));
  if (app) await quit(app).catch(() => {});
  process.exit();
}
