import assert from 'node:assert/strict';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, _electron } from 'playwright-core';
import { buildPage, inputsChanged, root } from './build.mjs';
import { auditOutcome, pageAudit } from './audit.mjs';
import { variantsFor } from './options.mjs';
import { reloadPage } from './registry.mjs';

const require = createRequire(import.meta.url);
export const origin = 'https://cindy-ui.test';
const csp =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' blob:; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'";

const git = (args) =>
  execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });

function retireOnSharedContextAccess(page, owner) {
  for (const name of ['context', 'clock', 'request']) {
    const descriptor = Object.getOwnPropertyDescriptor(page, name);
    if (descriptor && (!descriptor.configurable || !descriptor.writable)) {
      owner.retire = true;
      continue;
    }
    const original = page[name];
    Object.defineProperty(page, name, {
      configurable: true,
      enumerable: descriptor?.enumerable ?? false,
      get() {
        owner.retire = true;
        if (descriptor) Object.defineProperty(page, name, descriptor);
        else delete page[name];
        return original;
      },
      set(value) {
        owner.retire = true;
        Object.defineProperty(page, name, { value, writable: true, enumerable: true, configurable: true });
      },
    });
  }
}

const bundlePrefix = (bundle) => `/b/${bundle.bundleDigest.slice(0, 16)}`;

export function pageResponse(url, bundle, context) {
  const parsed = new URL(url);
  if (parsed.origin !== origin) return null;
  const prefix = bundlePrefix(bundle);
  if (parsed.pathname === '/') {
    const json = JSON.stringify(context).replace(/</g, '\\u003c');
    const links = bundle.styles
      .map((href) => `<link rel="stylesheet" href="${prefix}${href}">`)
      .join('');
    return {
      contentType: 'text/html',
      headers: { 'Content-Security-Policy': csp },
      body: `<!doctype html><html lang="${context.locale}"><head><meta charset="utf-8"><title>Cindy UI Check</title>${links}<script type="application/json" id="ui-page-context">${json}</script></head><body><div id="root"></div><script type="module" src="${prefix}/page.js"></script></body></html>`,
    };
  }
  if (parsed.pathname === '/favicon.ico') return { status: 204, body: '' };
  const key = parsed.pathname.startsWith(`${prefix}/`)
    ? parsed.pathname.slice(prefix.length)
    : parsed.pathname.startsWith('/assets/')
      ? parsed.pathname
      : null;
  const file = key && bundle.files.get(key);
  return file ? { contentType: file.contentType, body: file.body } : null;
}

async function writeBundle(dir, bundle) {
  const prefix = bundlePrefix(bundle);
  for (const [key, file] of bundle.files) {
    const target = path.join(dir, key.startsWith('/assets/') ? key : `${prefix}${key}`);
    if (existsSync(target)) continue;
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, file.body);
  }
}

function findCachedPlaywrightHeadlessShellMac({
  env = process.env,
  homedir = os.homedir(),
  arch = process.arch,
  exists = existsSync,
  readdir = readdirSync,
} = {}) {
  const configured = env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  const cacheDirs = [];
  const seen = new Set();
  for (const dir of [
    configured && configured !== '0' ? configured : null,
    path.join(homedir, 'Library', 'Caches', 'ms-playwright'),
  ]) {
    if (dir && !seen.has(dir)) {
      seen.add(dir);
      cacheDirs.push(dir);
    }
  }
  const archDirs =
    arch === 'arm64'
      ? ['chrome-headless-shell-mac-arm64', 'chrome-headless-shell-mac-x64', 'chrome-headless-shell-mac']
      : ['chrome-headless-shell-mac-x64', 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell-mac'];
  for (const cacheDir of cacheDirs) {
    let entries;
    try {
      entries = readdir(cacheDir);
    } catch {
      continue;
    }
    const shells = entries
      .map((name) => {
        const match = /^chromium_headless_shell-(\d+)$/.exec(name);
        return match ? { name, revision: Number.parseInt(match[1], 10) } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.revision - a.revision);
    for (const entry of shells) {
      for (const archDir of archDirs) {
        const candidate = path.join(cacheDir, entry.name, archDir, 'chrome-headless-shell');
        if (exists(candidate)) return candidate;
      }
    }
  }
  return null;
}

export function browserPath(
  explicit,
  {
    headless = true,
    platform = process.platform,
    env = process.env,
    homedir = os.homedir(),
    arch = process.arch,
    exists = existsSync,
    readdir = readdirSync,
    playwrightExecutablePath = () => chromium.executablePath(),
  } = {},
) {
  if (explicit) return explicit;
  const installed = playwrightExecutablePath();
  if (installed && exists(installed)) return installed;
  if (platform === 'darwin' && headless) {
    const headlessShell = findCachedPlaywrightHeadlessShellMac({
      env,
      homedir,
      arch,
      exists,
      readdir,
    });
    if (headlessShell) return headlessShell;
  }
  const candidates =
    platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
      : platform === 'win32'
        ? [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA]
            .filter(Boolean)
            .map((base) => path.join(base, 'Google/Chrome/Application/chrome.exe'))
        : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'];
  const found = candidates.find((p) => exists(p));
  if (!found)
    throw new Error(
      '未找到浏览器。运行 pnpm --filter desktop exec playwright-core install chromium，或传 --browser <可执行文件路径>。',
    );
  return found;
}

const COMPARE_SCOPE = ['apps/desktop/src', 'apps/desktop/resources', 'packages'];
const TAILWIND_CONFIG = 'apps/desktop/tailwind.config.ts';
const BINARY = /\.(?:png|jpe?g|gif|webp|avif|glb|woff2?|ttf|otf)$/;
const MODULE_SUFFIXES = [
  '',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '/index.ts',
  '/index.tsx',
  '/index.js',
];

function compareOverlay(ref) {
  const absolute = (list) =>
    new Set(
      list
        .split('\n')
        .filter(Boolean)
        .map((file) => path.join(root, file)),
    );
  const atRef = absolute(git(['ls-tree', '-r', '--name-only', ref, '--', ...COMPARE_SCOPE]));
  const changed = absolute(
    git(['diff', '--no-renames', '--name-only', ref, '--', ...COMPARE_SCOPE]) +
      git(['ls-files', '--others', '--exclude-standard', '--', ...COMPARE_SCOPE]),
  );
  const contents = new Map();
  const isFile = (file) => existsSync(file) && statSync(file).isFile();
  return {
    changed,
    atRef,
    used: new Set(),
    superseded: new Set(),
    has: (file) => changed.has(file) && atRef.has(file),
    get(file) {
      if (!this.has(file)) return undefined;
      this.used.add(file);
      if (!contents.has(file)) {
        const spec = `${ref}:${path.relative(root, file).split(path.sep).join('/')}`;
        contents.set(
          file,
          BINARY.test(file)
            ? execFileSync('git', ['show', spec], { cwd: root, maxBuffer: 64 * 1024 * 1024 })
            : git(['show', spec]),
        );
      }
      return contents.get(file);
    },
    resolve(candidate) {
      const first = (exists) => MODULE_SUFFIXES.map((suffix) => candidate + suffix).find(exists);
      const old = first((file) => atRef.has(file));
      const now = first(isFile);
      if (!old || old === now) return null;
      if (now) this.superseded.add(now);
      return old;
    },
  };
}

function overviewColumnsFor(row) {
  const isCompare = row.compare ?? row.pairs.some((pair) => pair.length > 1);
  if (isCompare) return { isCompare: true, cols: 2 };
  if (row.overviewColumns) return { isCompare: false, cols: row.overviewColumns };
  const count = row.pairs.flat().length;
  if (count <= 1) return { isCompare: false, cols: 1 };
  if (count === 2) return { isCompare: false, cols: 2 };
  return { isCompare: false, cols: row.viewportWidth && row.viewportWidth <= 800 ? 3 : 2 };
}

export function overviewCaptureScale(height, pixelRatio, electronPlatform) {
  const useClip = electronPlatform === 'win32' || (electronPlatform === 'darwin' && pixelRatio === 1);
  const tooTall = height * (useClip ? 2 : pixelRatio) > 15000;
  return useClip ? { clipScale: tooTall ? 1 : 2 } : { scale: tooTall ? 'css' : 'device' };
}

export function chunkOverviewRows(rows, maxVisualRows = OVERVIEW_ROWS) {
  const chunks = [];
  let current = [];
  let used = 0;
  for (const row of rows) {
    const { isCompare, cols } = overviewColumnsFor(row);
    const pairs = isCompare ? row.pairs : row.pairs.flat().map((image) => [image]);
    const perLine = isCompare ? 1 : cols;
    const perPage = maxVisualRows * perLine;
    for (let start = 0; start < Math.max(1, pairs.length); start += perPage) {
      const part = pairs.slice(start, start + perPage);
      const cost = Math.max(1, Math.ceil(part.length / perLine));
      if (used > 0 && used + cost > maxVisualRows) {
        chunks.push(current);
        current = [];
        used = 0;
      }
      current.push(pairs.length <= perPage ? row : {
        ...row, compare: isCompare, overviewColumns: cols, pairs: part,
      });
      used += cost;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

export function overviewHtml(rows) {
  const esc = (value) => String(value).replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);
  const renderFigure = (image) =>
    `<figure><figcaption>${esc(image.label)}</figcaption><img src="/__evidence/${esc(image.src)}"></figure>`;
  return `<!doctype html><meta charset="utf-8"><style>
    *{box-sizing:border-box}
    body{margin:0;padding:20px;font:12px -apple-system,system-ui,sans-serif;background:#f4f4f5;color:#18181b}
    .row{display:flex;flex-direction:column;gap:10px;margin-bottom:28px}
    .row:last-child{margin-bottom:0}
    .label{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px 12px;line-height:1.4}
    .title{font-size:14px;font-weight:600;color:#18181b}
    .meta{color:#52525b}
    .status{font-weight:500;color:#15803d}
    .status.failed{color:#b91c1c;font-weight:600}
    .pairs{display:flex;flex-direction:column;gap:12px}
    .pair{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;align-items:start}
    .shots{display:grid;gap:12px;align-items:start}
    figure{margin:0;background:#fff;border:1px solid #d4d4d8;border-radius:8px;padding:8px}
    figcaption{margin-bottom:6px;font-size:12px;font-weight:500;color:#52525b}
    img{display:block;max-width:100%;max-height:640px;width:auto;height:auto;margin:0 auto;border-radius:4px}
    .empty{visibility:hidden}
  </style>${rows
    .map((row) => {
      const { isCompare, cols } = overviewColumnsFor(row);
      const statusText = `${row.status}${row.warnings ? ` · ${row.warnings} warnings` : ''}`;
      const header = `<div class="label"><span class="title">${esc(row.title)}</span><span class="meta">${esc(row.subtitle)}</span><span class="status${row.status === 'failed' ? ' failed' : ''}">${esc(statusText)}</span></div>`;
      if (isCompare) {
        const pairsHtml = row.pairs
          .map((pair) => {
            const cells =
              pair.length >= 2
                ? pair.slice(0, 2).map(renderFigure).join('')
                : `<figure class="empty" aria-hidden="true"></figure>${pair[0] ? renderFigure(pair[0]) : ''}`;
            return `<div class="pair">${cells}</div>`;
          })
          .join('');
        return `<section class="row">${header}<div class="pairs">${pairsHtml}</div></section>`;
      }
      const shotsHtml = row.pairs.flat().map(renderFigure).join('');
      return `<section class="row">${header}<div class="shots" style="grid-template-columns:repeat(${cols},minmax(0,1fr))">${shotsHtml}</div></section>`;
    })
    .join('')}`;
}

const KEEP_RUNS = 20;
const KEEP_PREVIEW_RELOADS = 5;
const OVERVIEW_ROWS = 6;
const HIDE_CONTROLS = '[data-ui-page-control]{visibility:hidden!important}';

async function pruneEvidence(outputRoot, current) {
  const runs = await Promise.all(
    (await readdir(outputRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map(async (entry) => {
        const dir = path.join(outputRoot, entry.name);
        return { dir, time: (await stat(dir)).mtimeMs };
      }),
  );
  const stale = runs
    .filter((run) => run.dir !== current)
    .sort((a, b) => b.time - a.time)
    .slice(KEEP_RUNS - 1);
  await Promise.all(stale.map((run) => rm(run.dir, { recursive: true, force: true })));
}

export function createPreviewCapture(page, evidence) {
  const recent = [];
  let warned = false;
  return async (reload) => {
    const file = path.join(evidence, `reload-${reload}.png`);
    await writeFile(file, await page.screenshot(), { flag: 'wx' });
    recent.push(file);
    if (recent.length <= KEEP_PREVIEW_RELOADS) return;
    try {
      await unlink(recent.shift());
    } catch (error) {
      if (error.code === 'ENOENT' || warned) return;
      warned = true;
      console.warn(`旧预览截图清理失败（${error.code}），本次预览可能保留超过 ${KEEP_PREVIEW_RELOADS} 张重载截图。`);
    }
  };
}

const SCRATCH_PREFIX = 'cindy-ui-check-';

const processAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
};

export async function sweepScratch(tmp = os.tmpdir()) {
  const entries = await readdir(tmp, { withFileTypes: true }).catch(() => []);
  await Promise.all(
    entries
      .filter((entry) => entry.isDirectory() && entry.name.startsWith(SCRATCH_PREFIX))
      .map(async (entry) => {
        const dir = path.join(tmp, entry.name);
        const owner = /^(\d+)-/.exec(entry.name.slice(SCRATCH_PREFIX.length))?.[1];
        if (owner && !processAlive(Number(owner)))
          await rm(dir, { recursive: true, force: true, maxRetries: 3 });
      })
      .map((removal) => removal.catch(() => {})),
  );
}

export async function runPlan(plan, options, externalSignal) {
  const startedAt = performance.now();
  const outputRoot = options.output ?? path.join(root, 'artifacts/ui-check');
  await mkdir(outputRoot, { recursive: true });
  const label = plan.label ?? plan.pages.map((item) => item.definition.name).join('+');
  const evidence = await mkdtemp(path.join(outputRoot, `${label}-`));
  if (!options.output) await pruneEvidence(outputRoot, evidence);
  await sweepScratch();
  const scratch = await mkdtemp(path.join(os.tmpdir(), `${SCRATCH_PREFIX}${process.pid}-`));
  const summary = {
    status: 'failed',
    mode: options.mode,
    engine: options.engine,
    startedAt: new Date().toISOString(),
    evidence,
    overview: null,
    commit: null,
    worktreeDirty: null,
    timings: {},
    pages: [],
    variants: [],
    coverage: plan.coverage,
    compare: null,
    errors: [],
    cleanup: { runtimeClosed: false, scratchRemoved: false },
  };
  try {
    summary.commit = git(['rev-parse', 'HEAD']).trim();
    summary.worktreeDirty = git(['status', '--porcelain']).trim().length > 0;
  } catch {
  }
  const controller = new AbortController();
  let browser, app, electronPage, stopping, launching;
  const stopRuntime = () =>
    !app && !browser && !launching
      ? Promise.resolve()
      : (stopping ??= (async () => {
          await launching?.catch(() => {});
          if (app) {
            const child = app.process();
            const running = () => child.exitCode === null && child.signalCode === null;
            if (running()) {
              const exited = once(child, 'exit');
              exited.catch(() => {});
              const force = setTimeout(() => {
                if (running()) child.kill('SIGKILL');
              }, 4000);
              const closing = app.close();
              closing.catch(() => {});
              try {
                await Promise.race([closing, exited]);
              } finally {
                if (running()) await exited;
                clearTimeout(force);
              }
            }
          } else if (browser) await browser.close();
          summary.cleanup.runtimeClosed = true;
        })());
  const abort = () => controller.abort(externalSignal?.reason ?? new Error('Interrupted'));
  externalSignal?.addEventListener('abort', abort, { once: true });
  if (externalSignal?.aborted) abort();
  controller.signal.addEventListener(
    'abort',
    () => void stopRuntime().catch((error) => summary.errors.push(`shutdown: ${error.message}`)),
    { once: true },
  );
  const measure = async (name, fn) => {
    controller.signal.throwIfAborted();
    const start = performance.now();
    try {
      return await fn();
    } finally {
      summary.timings[name] = (summary.timings[name] ?? 0) + Math.round(performance.now() - start);
    }
  };

  const current = { bundle: null, context: null, blocked: [], overview: '' };
  const routePage = async (context) => {
    await context.route('**/*', (route) => {
      const url = route.request().url();
      if (url.startsWith(`${origin}/__overview`))
        return route.fulfill({ contentType: 'text/html', body: current.overview });
      if (url.startsWith(`${origin}/__evidence/`)) {
        const file = path.join(evidence, decodeURIComponent(new URL(url).pathname.slice(12)));
        if (!file.startsWith(evidence + path.sep)) return route.abort();
        return readFile(file).then(
          (body) => route.fulfill({ contentType: 'image/png', body }),
          () => route.abort(),
        );
      }
      const response = current.bundle && pageResponse(url, current.bundle, current.context);
      if (response) return route.fulfill(response);
      current.blocked.push(url);
      return route.abort();
    });
    await context.routeWebSocket('**/*', (socket) => {
      current.blocked.push(socket.url());
      socket.close();
    });
  };

  const rows = [];
  const buildForEngine = (definition, overlay) => buildPage(definition, overlay, options.engine);
  let documents = 0;
  try {
    const preparePage = async (item) => {
      const after = await measure('buildMs', () => buildForEngine(item.definition));
      const bundles = { after };
      const page = {
        name: item.definition.name,
        real: item.definition.real,
        notCovered: item.definition.notCovered,
        replaced: after.replaced,
        inputCount: after.inputCount,
        sourceDigest: after.sourceDigest,
        bundleDigest: after.bundleDigest,
      };
      if (options.compare) {
        const overlay = compareOverlay(options.compare);
        const loaded = [...after.inputs, ...after.styleInputs];
        if (loaded.some((file) => overlay.changed.has(file)))
          bundles.before = await measure('buildMs', () => buildForEngine(item.definition, overlay));
        const relative = (file) => path.relative(root, file);
        page.compare = {
          ref: options.compare,
          replacedFromRef: [...overlay.used].map(relative).sort(),
          newSinceRef: loaded
            .filter(
              (file) =>
                overlay.changed.has(file) &&
                !overlay.atRef.has(file) &&
                !overlay.superseded.has(file),
            )
            .map(relative),
          currentOnBothSides: git(['diff', '--name-only', options.compare, '--', TAILWIND_CONFIG])
            .split('\n')
            .filter(Boolean),
        };
      }
      summary.pages.push(page);
      return { ...item, bundles };
    };
    if (options.compare) summary.compare = { ref: options.compare };

    const home = path.join(scratch, 'home');
    if (options.engine === 'electron') await mkdir(home);
    const launchRuntime = (size) => measure('launchMs', async () => {
      if (options.engine === 'electron') {
        const env = Object.fromEntries(
          Object.entries(process.env).filter(([key]) =>
            /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|DISPLAY|WAYLAND_DISPLAY|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS|LANG|LC_ALL)$/i.test(
              key,
            ),
          ),
        );
        const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
        const ownListeners = new Map(signals.map((name) => [name, process.listeners(name)]));
        launching = _electron.launch({
          executablePath: require('electron'),
          args: [fileURLToPath(new URL('./electron.cjs', import.meta.url))],
          timeout: options.timeout,
          env: {
            ...env,
            HOME: home,
            ...(process.platform === 'darwin' && { CFFIXED_USER_HOME: home }),
            ...(process.platform === 'win32' && { USERPROFILE: home }),
            CINDY_UI_PROFILE: path.join(scratch, 'profile'),
            CINDY_UI_BUNDLE_DIR: path.join(scratch, 'bundle'),
            CINDY_UI_EVIDENCE_DIR: evidence,
            CINDY_UI_WIDTH: String(size.width),
            CINDY_UI_HEIGHT: String(size.height),
            CINDY_UI_PREVIEW: options.mode === 'preview' ? '1' : '0',
            CINDY_UI_OWNER_PID: String(process.pid),
          },
        }).then((runtime) => {
          app = runtime;
          summary.cleanup.runtimeClosed = false;
        });
        try {
          await launching;
        } finally {
          launching = undefined;
          for (const name of signals)
            for (const listener of process.listeners(name))
              if (!ownListeners.get(name).includes(listener)) process.off(name, listener);
        }
        controller.signal.throwIfAborted();
        electronPage = await app.firstWindow({ timeout: options.timeout });
        summary.electronLaunches = (summary.electronLaunches ?? 0) + 1;
        summary.versions = await app.evaluate(() => ({
          electron: process.versions.electron,
          chrome: process.versions.chrome,
        }));
      } else {
        const executablePath = browserPath(options.browser, { headless: options.mode !== 'preview' });
        browser = await chromium.launch({
          executablePath,
          headless: options.mode !== 'preview',
          timeout: options.timeout,
          handleSIGINT: false,
          handleSIGTERM: false,
          handleSIGHUP: false,
        });
        summary.versions = { chrome: browser.version(), executablePath };
      }
    });
    const maxSessionPartitions = 16;
    let runtime = { windowsUsed: 0, retire: false };
    const freshElectronPage = async (size) => {
      if (runtime.retire || runtime.windowsUsed >= maxSessionPartitions || !electronPage || electronPage.isClosed()) {
        await measure('closeMs', stopRuntime);
        app = undefined;
        electronPage = undefined;
        stopping = undefined;
        await launchRuntime(size);
        runtime = { windowsUsed: 0, retire: false };
      } else if (runtime.windowsUsed) {
        electronPage = undefined;
        [electronPage] = await Promise.all([
          app.waitForEvent('window', { timeout: options.timeout }),
          app.evaluate(({ app }, viewport) => {
            if (!app.emit('ui-check:replace-window', viewport))
              throw new Error('Missing UI window factory');
          }, size),
        ]);
        controller.signal.throwIfAborted();
      }
      runtime.windowsUsed++;
      await app.evaluate(({ BrowserWindow }, viewport) => {
        BrowserWindow.getAllWindows()[0].setContentSize(viewport.width, viewport.height);
      }, size);
      return electronPage;
    };

    const openVariant = async (variant, bundle, definition, opened = {}, timeout = options.timeout) => {
      let page, context;
      if (app) {
        page = await freshElectronPage(variant.viewport);
      } else {
        context = await browser.newContext({
          viewport: variant.viewport,
          deviceScaleFactor: 2,
          serviceWorkers: 'block',
          reducedMotion: options.motion ? 'no-preference' : 'reduce',
          colorScheme: variant.theme,
          locale: variant.locale,
        });
        await routePage(context);
        page = await context.newPage();
      }
      await page.emulateMedia({ colorScheme: variant.theme, reducedMotion: options.motion ? 'no-preference' : 'reduce' });
      const errors = [];
      const onError = (error) => errors.push(error.message);
      const onConsole = (message) => {
        if (message.type() === 'error') errors.push(message.text());
      };
      page.on('pageerror', onError);
      page.on('console', onConsole);
      const blocked = [];
      const onRequestFailed = (request) => {
        if (new URL(request.url()).origin !== origin) blocked.push(request.url());
      };
      if (app) page.on('requestfailed', onRequestFailed);
      Object.assign(opened, {
        page,
        context,
        errors,
        detach: () => {
          page.off('pageerror', onError);
          page.off('console', onConsole);
          page.off('requestfailed', onRequestFailed);
        },
      });
      if (app) await writeBundle(path.join(scratch, 'bundle'), bundle);
      current.bundle = bundle;
      current.blocked = blocked;
      current.context = {
        page: variant.page,
        case: variant.case,
        theme: variant.theme,
        locale: variant.locale,
        platform: variant.platform,
        platformExplicit: options.platformExplicit,
        viewport: variant.viewport,
        data: definition.cases[variant.case]?.data ?? {},
        storage: definition.cases[variant.case]?.storage,
      };
      page.setDefaultTimeout(Math.min(timeout, 10000));
      if (app) {
        const document = `/variant-${++documents}.html`;
        current.document = path.join(scratch, 'bundle', document);
        await writeFile(current.document, pageResponse(`${origin}/`, bundle, current.context).body);
        await page.goto(`${origin}${document}`);
      } else await page.goto(`${origin}/?variant=${encodeURIComponent(variant.id)}`);
      await page
        .waitForFunction(
          () => window.__uiPage?.ready || document.documentElement.dataset.uiPageError,
          undefined,
          { timeout },
        )
        .catch((error) => {
          throw new Error(
            `mountPage() never finished${errors.length ? `: ${errors[0]}` : ''} (${error.message.split('\n')[0]})`,
          );
        });
      const startupError = await page.evaluate(() => document.documentElement.dataset.uiPageError);
      if (startupError) throw new Error(`page failed to start: ${startupError}`);
      if (app && options.mode !== 'preview') {
        retireOnSharedContextAccess(page, runtime);
      }
      await definition.ready?.(page);
      await page.evaluate(async () => {
        await document.fonts.ready;
        await Promise.all(Array.from(document.images).map((img) => img.decode().catch(() => {})));
      });
      if (app) {
        const actual = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
        assert.deepEqual(actual, variant.viewport, 'Electron window matches the variant viewport');
      }
      return opened;
    };

    const runVariant = async (item, variant, role) => {
      const definition = item.definition;
      const timeout = definition.cases[variant.case]?.timeout ?? options.timeout;
      if (process.env.CINDY_UI_PROGRESS) process.stderr.write(`UI_VARIANT ${variant.id} ${role}\n`);
      let dir;
      const result = {
        id: variant.id,
        role,
        page: variant.page,
        case: variant.case,
        about: definition.cases[variant.case]?.about,
        theme: variant.theme,
        locale: variant.locale,
        platform: variant.platform,
        viewport: variant.viewport,
        status: 'failed',
        screenshots: [],
        errors: [],
        warnings: [],
        hostMissing: [],
        focus: [],
        timings: {},
      };
      let opened;
      let timer;
      let onAbort;
      let work;
      let timedOut = false;
      let interrupted = false;
      const started = performance.now();
      const audited = { errors: new Set(), warnings: new Set(), hostMissing: new Set() };
      const auditPage = async () => {
        const audit = await opened.page.evaluate(pageAudit);
        const outcome = auditOutcome({ ...audit, mutations: [] });
        for (const error of outcome.errors) audited.errors.add(error);
        for (const warning of outcome.warnings) audited.warnings.add(warning);
        for (const name of audit.hostMissing) audited.hostMissing.add(name);
      };
      const mergeAudits = () => {
        result.warnings.push(...audited.warnings);
        result.hostMissing = [...audited.hostMissing];
        if (role === 'after' && options.mode === 'check') result.errors.push(...audited.errors);
      };
      const capture = async (name, captureOptions = {}, { audit = true, failure = false } = {}) => {
        if ((timedOut || interrupted) && !failure)
          throw new Error(`variant stopped before capture ${name}`);
        if (!dir) {
          dir = path.join(result.id, role === 'before' ? 'before' : '');
          await mkdir(path.join(evidence, dir), { recursive: true });
        }
        const file = path.join(dir, `${name}.png`);
        const target = captureOptions.locator ?? opened.page;
        await target.screenshot({
          path: path.join(evidence, file),
          timeout: 5000,
          scale: 'css',
          style: HIDE_CONTROLS,
        });
        result.screenshots.push(file.split(path.sep).join('/'));
        if (options.focus && !captureOptions.locator) await captureFocus(name);
        if (audit) await auditPage();
      };
      const captureFocus = async (name) => {
        const element = opened.page.locator(options.focus).first();
        const box = (await element.count()) ? await element.boundingBox() : null;
        if (!box) return;
        const pad = 16;
        const { width, height } = variant.viewport;
        const x = Math.max(0, box.x - pad);
        const y = Math.max(0, box.y - pad);
        const clip = {
          x,
          y,
          width: Math.min(width, box.x + box.width + pad) - x,
          height: Math.min(height, box.y + box.height + pad) - y,
        };
        const file = path.join(dir, `${name}.focus.png`);
        await opened.page.screenshot({
          path: path.join(evidence, file),
          clip,
          scale: 'device',
          timeout: 5000,
          style: HIDE_CONTROLS,
        });
        const metrics = await element.evaluate((el) => {
          const style = getComputedStyle(el);
          const text = [...el.querySelectorAll('*')]
            .concat(el)
            .filter((node) => node.scrollWidth > node.clientWidth + 1);
          return {
            padding: style.padding,
            gap: style.gap,
            font: `${style.fontSize}/${style.lineHeight} ${style.fontWeight}`,
            clippedChildren: text.length,
          };
        });
        result.focus.push({
          capture: name,
          file: file.split(path.sep).join('/'),
          box: {
            x: Math.round(box.x),
            y: Math.round(box.y),
            width: Math.round(box.width),
            height: Math.round(box.height),
          },
          ...metrics,
        });
      };
      try {
        work = (async () => {
          opened = {};
          await openVariant(variant, item.bundles[role], definition, opened, timeout);
          result.timings.readyMs = Math.round(performance.now() - started);
          const { page } = opened;
          if (definition.adhoc && options.cases === 'all' && !item.expanded) {
            const { cases, mountedCase } = await page.evaluate(() => {
              const { cases, ctx } = window.__uiPage;
              return { cases, mountedCase: ctx.case };
            });
            if (cases?.length) {
              definition.cases = Object.fromEntries(cases.map((name) => [name, { about: name }]));
              const all = variantsFor(definition, options);
              const index = item.variants.indexOf(variant);
              const sameCase = all.filter((entry) => entry.case === mountedCase);
              const mounted = sameCase[index];
              assert.ok(mounted, `Undeclared mounted case: ${mountedCase}`);
              const otherCases = all.filter((entry) => entry.case !== mountedCase);
              Object.assign(variant, mounted);
              Object.assign(result, { id: variant.id, case: variant.case, about: variant.case });
              item.variants.splice(
                index + 1,
                item.variants.length - index - 1,
                ...sameCase.slice(index + 1),
                ...otherCases,
              );
            }
            item.expanded = true;
          }
          await capture('initial');
          if (options.mode === 'check') {
            const checkStarted = performance.now();
            const ui = {
              ...variant,
              role,
              data: current.context.data,
              definition,
              page,
              capture,
              t: (key, values) => page.evaluate(([k, v]) => window.__uiPage.t(k, v), [key, values]),
              emit: (name, payload) =>
                page.evaluate(([n, p]) => window.__uiPage.emit(n, p), [name, payload]),
            };
            if (role === 'after') await definition.check?.call(definition, page, ui);
            else
              await definition.check?.call(definition, page, ui).catch((error) => {
                result.warnings.push(
                  `check on ${options.compare} stopped: ${String(error.message).split('\n')[0]}`,
                );
              });
            result.timings.checkMs = Math.round(performance.now() - checkStarted);
            const mutations = await page.evaluate(() => window.__uiPage.mutations);
            if (mutations.length && role === 'after')
              result.errors.push(`host mutations attempted: ${mutations.join(', ')}`);
            if (
              definition.check &&
              !result.screenshots.includes(`${dir ? `${dir}/` : ''}final.png`)
            )
              await capture('final');
          }
        })();
        work.catch(() => {});
        await Promise.race([
          work,
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              const error = new Error(`variant timed out after ${timeout}ms`);
              reject(error);
              if (launching || (app && !electronPage)) controller.abort(error);
              else if (opened?.context) void opened.context.close().catch(() => {});
              else if (app) {
                const timedOutApp = app;
                void Promise.race([
                  electronPage.goto('about:blank'),
                  delay(3000).then(() => Promise.reject(new Error('renderer hung'))),
                ]).catch(() => {
                  if (app === timedOutApp) return stopRuntime().catch(() => {});
                });
              }
            }, timeout);
          }),
          new Promise((_, reject) => {
            onAbort = () => {
              interrupted = true;
              reject(controller.signal.reason);
            };
            if (controller.signal.aborted) onAbort();
            else controller.signal.addEventListener('abort', onAbort, { once: true });
          }),
        ]);
        mergeAudits();
        if (opened?.errors) result.errors.push(...opened.errors);
        if (options.focus && !result.focus.length)
          result.warnings.push(`focus ${options.focus} was not visible at any capture`);
        if (current.blocked.length)
          result.errors.push(`unexpected network requests: ${current.blocked.join(', ')}`);
        if (role === 'before') result.status = 'captured';
        else result.status = result.errors.length ? 'failed' : 'passed';
      } catch (error) {
        result.errors.unshift(String(error?.stack ?? error));
        mergeAudits();
        if (opened?.errors) result.errors.push(...opened.errors);
        if (result.hostMissing.length === 0 && opened?.page && !opened.page.isClosed())
          result.hostMissing = await opened.page
            .evaluate(() => window.__uiPage?.hostMissing ?? [])
            .catch(() => []);
        if (opened?.page && !opened.page.isClosed())
          await capture('failure', {}, { audit: false, failure: true }).catch(() => {});
        result.status = role === 'before' ? 'before-failed' : 'failed';
      } finally {
        clearTimeout(timer);
        controller.signal.removeEventListener('abort', onAbort);
        if (timedOut || interrupted) {
          const settled = await Promise.race([
            work.then(
              () => true,
              () => true,
            ),
            delay(timedOut ? Math.min(timeout, 10000) + 2000 : 2000).then(() => false),
          ]);
          if (!settled)
            summary.strandedScenarios = [...(summary.strandedScenarios ?? []), variant.id];
          if (!settled && (app || launching) && !interrupted) {
            const error = new Error(
              `${variant.id} was still running after its timeout; stopped the run so it cannot affect later variants`,
            );
            result.errors.push(error.message);
            controller.abort(error);
          }
        }
        if (app && result.status !== 'passed' && result.status !== 'captured') runtime.retire = true;
        opened?.detach?.();
        if (opened?.context) await opened.context.close().catch(() => {});
        result.timings.totalMs = Math.round(performance.now() - started);
      }
      summary.variants.push(result);
      return result;
    };

    if (options.mode === 'preview') {
      const item = await preparePage(plan.pages[0]);
      const variant = item.variants[0];
      await launchRuntime(variant.viewport);
      let definition = item.definition;
      const opened = await openVariant(variant, item.bundles.after, definition);
      summary.status = 'preview-open';
      console.log(
        `UI_PREVIEW_READY ${evidence}\n关闭窗口或按 Ctrl+C 结束；源文件变化会重新编译并重置场景。`,
      );
      const captureReload = createPreviewCapture(opened.page, evidence);
      let reloads = 0;
      while (!controller.signal.aborted && !opened.page.isClosed()) {
        await delay(750, undefined, { signal: controller.signal }).catch(() => {});
        if (controller.signal.aborted || opened.page.isClosed()) break;
        if (!(await inputsChanged(item.bundles.after.fingerprints))) continue;
        try {
          definition = item.definition = await reloadPage(definition);
          const scenario = definition.cases[variant.case];
          if (!scenario) throw new Error(`case ${variant.case} no longer exists`);
          item.bundles.after = await buildForEngine(definition);
          current.bundle = item.bundles.after;
          const viewport = options.viewports?.[0] ?? scenario.viewport ?? definition.viewport;
          current.context = {
            ...current.context,
            data: scenario.data ?? {},
            storage: scenario.storage,
            viewport,
          };
          if (app)
            await app.evaluate(({ BrowserWindow }, size) => {
              BrowserWindow.getAllWindows()[0].setContentSize(size.width, size.height);
            }, viewport);
          else await opened.page.setViewportSize(viewport);
          if (app) {
            await writeBundle(path.join(scratch, 'bundle'), current.bundle);
            await writeFile(
              current.document,
              pageResponse(`${origin}/`, current.bundle, current.context).body,
            );
          }
          await opened.page.reload();
          await opened.page.waitForFunction(() => window.__uiPage?.ready);
          reloads++;
          await captureReload(reloads);
          console.log('UI_PREVIEW_RELOADED');
        } catch (error) {
          console.error(`预览更新失败：${error.message}。修正文件后会再次尝试。`);
        }
      }
      summary.reloads = reloads;
      summary.status = opened.errors.length || current.blocked.length ? 'failed' : 'preview-closed';
      summary.errors.push(...opened.errors, ...current.blocked.map((url) => `blocked ${url}`));
    } else {
      for (const planned of plan.pages) {
        const item = await preparePage(planned);
        if (!app && !browser) await launchRuntime(item.variants[0].viewport);
        for (let index = 0; index < item.variants.length; index++) {
          controller.signal.throwIfAborted();
          const variant = item.variants[index];
          const before = item.bundles.before
            ? await measure('variantsMs', () => runVariant(item, variant, 'before'))
            : null;
          const after = await measure('variantsMs', () => runVariant(item, variant, 'after'));
          rows.push({
            title: `${variant.page} · ${variant.case}`,
            subtitle: `${variant.theme} · ${variant.locale} · ${variant.viewport.width}×${variant.viewport.height}${options.platforms.length > 1 ? ' · ' + variant.platform : ''}`,
            status: after.status,
            warnings: after.warnings.length,
            compare: Boolean(before),
            viewportWidth: variant.viewport.width,
            pairs: (after.focus.length
              ? after.focus.map((item) => item.file)
              : after.screenshots
            ).map((src) => {
              const name = path.basename(src, '.png');
              const pair = (
                before?.focus.length ? before.focus.map((item) => item.file) : before?.screenshots
              )?.find((file) => path.basename(file, '.png') === name);
              return [
                ...(pair ? [{ src: pair, label: `${name} · ${options.compare}` }] : []),
                { src, label: before ? `${name} · now` : name },
              ];
            }),
          });
          if (app && (app.process().exitCode !== null || app.process().signalCode !== null))
            throw new Error('Electron exited during the run');
        }
        current.bundle = null;
      }
      await measure('overviewMs', async () => {
        if (app) await freshElectronPage({ width: 1600, height: 900 });
        const context = app
          ? electronPage.context()
          : await browser.newContext({
              viewport: { width: 1600, height: 900 },
              deviceScaleFactor: 2,
            });
        if (!app) await routePage(context);
        const page = app ? electronPage : await context.newPage();
        summary.overviews = [];
        const chunks = chunkOverviewRows(rows);
        for (let index = 0; index < chunks.length; index++) {
          const suffix = index ? `-${index + 1}` : '';
          current.overview = overviewHtml(chunks[index]);
          if (app) {
            await writeFile(
              path.join(scratch, 'bundle', `overview${suffix}.html`),
              current.overview,
            );
            await page.goto(`${origin}/overview${suffix}.html`);
          } else await page.goto(`${origin}/__overview?${suffix}`);
          await page.evaluate(async () => {
            await Promise.all(
              Array.from(document.images).map((img) => img.decode().catch(() => {})),
            );
          });
          const { width, height, pixelRatio } = await page.evaluate(() => ({
            width: window.innerWidth,
            height: document.documentElement.scrollHeight,
            pixelRatio: window.devicePixelRatio,
          }));
          const { clipScale, scale } = overviewCaptureScale(height, pixelRatio, app ? process.platform : undefined);
          const file = path.join(evidence, `overview${suffix}.png`);
          if (clipScale) {
            const cdp = await context.newCDPSession(page);
            const capture = await cdp.send('Page.captureScreenshot', {
              format: 'png', captureBeyondViewport: true,
              clip: { x: 0, y: 0, width, height, scale: clipScale },
            });
            await writeFile(file, Buffer.from(capture.data, 'base64'));
            await cdp.detach();
          } else await page.screenshot({ path: file, fullPage: true, scale });
          summary.overviews.push(file);
        }
        summary.overview = summary.overviews[0] ?? null;
        if (!app) await context.close();
      });
      const failed = summary.variants.filter(
        (variant) => variant.role === 'after' && variant.status !== 'passed',
      );
      summary.status = failed.length ? 'failed' : 'passed';
    }
  } catch (error) {
    summary.status = 'failed';
    summary.errors.push(String(controller.signal.reason?.stack ?? error?.stack ?? error));
  } finally {
    externalSignal?.removeEventListener('abort', abort);
    const closingAt = performance.now();
    try {
      await stopRuntime();
      await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
      summary.cleanup.scratchRemoved = !existsSync(scratch);
    } catch (error) {
      summary.status = 'failed';
      summary.cleanup.error = error.message;
    }
    if (!browser && !app) summary.cleanup.runtimeClosed = true;
    summary.timings.closeMs = (summary.timings.closeMs ?? 0) + Math.round(performance.now() - closingAt);
    summary.timings.totalMs = Math.round(performance.now() - startedAt);
    summary.finishedAt = new Date().toISOString();
    await writeFile(path.join(evidence, 'summary.json'), JSON.stringify(summary, null, 2));
  }
  return summary;
}
