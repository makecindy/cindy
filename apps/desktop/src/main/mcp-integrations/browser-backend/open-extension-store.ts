import { execFile, spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

import {
  RECOMMENDED_PAGE_CONTROL_EXTENSION_STORE_URL,
  type BrowserExtensionStoreOpenResult,
} from '../../../shared/browserBackend.js';
import type { ChromiumKind, InstalledChromium } from '../browser-real-profile/types.js';
import { resolveSourceBrowserFromOs, userDataDirFor } from '../browser-real-profile/source.js';
import type { BrowserExtensionBridge } from '../../browser-extension/bridge.js';

export interface MacBrowserWindowCandidate {
  onScreen: boolean;
  name: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MacBrowserWindowSummary {
  hasWindow: boolean;
  hasVisibleWindow: boolean;
}

export interface UserBrowserProcessState {
  normalRunning: boolean;
  customProfileRunning: boolean;
  normalPids?: number[];
  hasWindow?: boolean;
  hasVisibleWindow?: boolean;
}

export interface ProcessCommandEntry {
  pid?: number;
  commandLine: string;
}

export interface OpenExtensionStoreDeps {
  platform?: NodeJS.Platform;
  resolveBrowser: () => InstalledChromium;
  launch?: (file: string, args: string[]) => Promise<void>;
  inspectProcesses?: (
    browser: InstalledChromium,
    platform: NodeJS.Platform,
  ) => Promise<UserBrowserProcessState>;
  listProcessCommandLines?: (
    browser: InstalledChromium,
    platform: NodeJS.Platform,
  ) => Promise<string[] | null>;
  listProcesses?: (
    browser: InstalledChromium,
    platform: NodeJS.Platform,
  ) => Promise<ProcessCommandEntry[] | null>;
  hasBrowserWindow?: (
    pids: readonly number[],
    browser: InstalledChromium,
    platform: NodeJS.Platform,
  ) => Promise<boolean | undefined>;
  inspectBrowserWindows?: (
    pids: readonly number[],
    browser: InstalledChromium,
    platform: NodeJS.Platform,
  ) => Promise<MacBrowserWindowSummary | undefined>;
}

const LINUX_BINARY_NAMES: Record<ChromiumKind, readonly string[]> = {
  chrome: ['chrome', 'google-chrome', 'google-chrome-stable'],
  edge: ['msedge', 'microsoft-edge', 'microsoft-edge-stable'],
  brave: ['brave', 'brave-browser', 'brave-browser-stable'],
  chromium: ['chromium', 'chromium-browser'],
};

const CHILD_PROCESS_FLAG_RE = /(?:^|\s)--type=/;
const USER_DATA_DIR_FLAG_RE = /(?:^|\s)--user-data-dir(?:=|\s+)/;

function normalizeProfileDir(dir: string, platform: NodeJS.Platform): string {
  const osPath = platform === 'win32' ? path.win32 : path.posix;
  const trimmed = dir.trim().replace(/^["']|["']$/g, '');
  const resolved = osPath.resolve(trimmed).replace(/[\\/]+$/, '');
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function extractUserDataDir(commandLine: string): string | null {
  const match = USER_DATA_DIR_FLAG_RE.exec(commandLine);
  if (!match) return null;
  const rest = commandLine.slice(match.index + match[0].length);
  if (!rest) return null;
  const first = rest[0];
  if (first === '"' || first === "'") {
    const end = rest.indexOf(first, 1);
    return end > 1 ? rest.slice(1, end) : rest.slice(1);
  }
  const nextFlag = rest.search(/\s+--/);
  return (nextFlag === -1 ? rest : rest.slice(0, nextFlag)).trim() || null;
}

function splitExecutableToken(commandLine: string): { token: string; rest: string } {
  const trimmed = commandLine.trim();
  if (!trimmed) return { token: '', rest: '' };
  if (trimmed[0] === '"' || trimmed[0] === "'") {
    const quote = trimmed[0];
    const end = trimmed.indexOf(quote, 1);
    if (end > 0) {
      return { token: trimmed.slice(1, end), rest: trimmed.slice(end + 1) };
    }
  }
  const space = trimmed.search(/\s/);
  if (space === -1) return { token: trimmed, rest: '' };
  return { token: trimmed.slice(0, space), rest: trimmed.slice(space) };
}

function matchesBrowserMainExecutable(
  commandLine: string,
  browser: InstalledChromium,
  platform: NodeJS.Platform,
): { matched: boolean; rest: string } {
  const trimmed = commandLine.trim();
  if (!trimmed) return { matched: false, rest: '' };
  const execPath = browser.executablePath;

  if (platform === 'darwin') {
    const unquoted =
      trimmed.startsWith(`"${execPath}"`)
        ? { matched: true, rest: trimmed.slice(execPath.length + 2) }
        : trimmed === execPath || trimmed.startsWith(`${execPath} `)
          ? { matched: true, rest: trimmed.slice(execPath.length) }
          : null;
    if (unquoted && (unquoted.rest === '' || /^\s/.test(unquoted.rest))) {
      return unquoted;
    }
    return { matched: false, rest: '' };
  }

  if (platform === 'win32') {
    const { token, rest } = splitExecutableToken(trimmed);
    const normalizedToken = token.toLowerCase();
    const normalizedExec = execPath.toLowerCase();
    const expectedBase = path.win32.basename(execPath).toLowerCase();
    const tokenBase = path.win32.basename(token).toLowerCase();
    if (
      trimmed.toLowerCase() === normalizedExec ||
      trimmed.toLowerCase().startsWith(`${normalizedExec} `)
    ) {
      return { matched: true, rest: trimmed.slice(execPath.length) };
    }
    if (normalizedToken === normalizedExec || (expectedBase && tokenBase === expectedBase)) {
      return { matched: true, rest };
    }
    return { matched: false, rest: '' };
  }

  if (trimmed === execPath || trimmed.startsWith(`${execPath} `)) {
    return { matched: true, rest: trimmed.slice(execPath.length) };
  }
  const { token, rest } = splitExecutableToken(trimmed);
  if (token === execPath) return { matched: true, rest };
  const base = path.posix.basename(token);
  if (LINUX_BINARY_NAMES[browser.kind].includes(base)) {
    return { matched: true, rest };
  }
  return { matched: false, rest: '' };
}

export function classifyChromiumProcessEntries(
  entries: readonly ProcessCommandEntry[],
  browser: InstalledChromium,
  platform: NodeJS.Platform = process.platform,
): UserBrowserProcessState {
  let normalRunning = false;
  let customProfileRunning = false;
  const normalPids = new Set<number>();
  const expectedDefaultDir = normalizeProfileDir(browser.userDataDir, platform);

  for (const entry of entries) {
    const { matched, rest } = matchesBrowserMainExecutable(entry.commandLine, browser, platform);
    if (!matched) continue;
    if (CHILD_PROCESS_FLAG_RE.test(rest)) continue;
    const customDir = extractUserDataDir(rest);
    if (!customDir || normalizeProfileDir(customDir, platform) === expectedDefaultDir) {
      normalRunning = true;
      if (typeof entry.pid === 'number' && Number.isSafeInteger(entry.pid) && entry.pid > 0) {
        normalPids.add(entry.pid);
      }
    } else {
      customProfileRunning = true;
    }
  }
  return {
    normalRunning,
    customProfileRunning,
    ...(normalPids.size > 0 ? { normalPids: [...normalPids] } : {}),
  };
}

export function classifyChromiumProcesses(
  commandLines: readonly string[],
  browser: InstalledChromium,
  platform: NodeJS.Platform = process.platform,
): Pick<UserBrowserProcessState, 'normalRunning' | 'customProfileRunning'> {
  const { normalRunning, customProfileRunning } = classifyChromiumProcessEntries(
    commandLines.map((commandLine) => ({ commandLine })),
    browser,
    platform,
  );
  return { normalRunning, customProfileRunning };
}

function defaultListProcesses(
  browser: InstalledChromium,
  platform: NodeJS.Platform,
): Promise<ProcessCommandEntry[] | null> {
  if (platform === 'win32') {
    const exeName = path.win32.basename(browser.executablePath);
    if (!/^[a-zA-Z0-9._-]+$/.test(exeName)) return Promise.resolve(null);
    const script =
      `Get-CimInstance Win32_Process -Filter "Name='${exeName}'" | ` +
      'ForEach-Object { if ($_.CommandLine) { $_.CommandLine } }';
    return new Promise((resolve) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { timeout: 3_000, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout) => {
          if (error) return resolve(null);
          resolve(
            stdout
              .split(/\r?\n/)
              .filter((line) => line.trim().length > 0)
              .map((commandLine) => ({ commandLine })),
          );
        },
      );
    });
  }
  const psBin = platform === 'darwin' ? '/bin/ps' : 'ps';
  const psArgs = platform === 'darwin' ? ['-axo', 'pid=,args='] : ['-axo', 'args='];
  return new Promise((resolve) => {
    execFile(
      psBin,
      psArgs,
      { timeout: 3_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        if (error) return resolve(null);
        const entries: ProcessCommandEntry[] = [];
        for (const raw of stdout.split(/\r?\n/)) {
          const line = raw.trim();
          if (!line) continue;
          if (platform === 'darwin') {
            const match = /^(\d+)\s+(.+)$/.exec(line);
            if (!match) continue;
            entries.push({ pid: Number(match[1]), commandLine: match[2] });
          } else {
            entries.push({ commandLine: line });
          }
        }
        resolve(entries);
      },
    );
  });
}

const APPKIT_HIDDEN_WINDOW_SIZE = 500;
const APPKIT_HIDDEN_WINDOW_Y_TOLERANCE = 2;

function isPhantomOffscreenMacWindow(
  win: MacBrowserWindowCandidate,
  mainDisplayHeight?: number,
): boolean {
  if (win.onScreen) return false;
  if (typeof win.name === 'string' && win.name.trim().length === 0) return true;
  if (
    win.x !== 0 ||
    win.width !== APPKIT_HIDDEN_WINDOW_SIZE ||
    win.height !== APPKIT_HIDDEN_WINDOW_SIZE
  ) {
    return false;
  }
  if (typeof mainDisplayHeight === 'number' && mainDisplayHeight > 0) {
    return (
      Math.abs(win.y - (mainDisplayHeight - APPKIT_HIDDEN_WINDOW_SIZE)) <=
      APPKIT_HIDDEN_WINDOW_Y_TOLERANCE
    );
  }
  return win.y >= 0;
}

export function classifyMacBrowserWindows(
  windows: readonly MacBrowserWindowCandidate[],
  mainDisplayHeight?: number,
): MacBrowserWindowSummary {
  let hasWindow = false;
  let hasVisibleWindow = false;
  for (const win of windows) {
    if (win.width < 100 || win.height < 100) continue;
    if (win.onScreen) {
      hasWindow = true;
      hasVisibleWindow = true;
      continue;
    }
    if (!isPhantomOffscreenMacWindow(win, mainDisplayHeight)) {
      hasWindow = true;
    }
  }
  return { hasWindow, hasVisibleWindow };
}

function defaultInspectBrowserWindows(
  pids: readonly number[],
  _browser: InstalledChromium,
  platform: NodeJS.Platform,
): Promise<MacBrowserWindowSummary | undefined> {
  if (platform !== 'darwin') return Promise.resolve(undefined);
  const validPids = pids.filter((p) => Number.isSafeInteger(p) && p > 0);
  if (validPids.length === 0) return Promise.resolve(undefined);
  const script =
    'ObjC.import("CoreGraphics"); ObjC.import("Foundation");' +
    `const pids = new Set([${validPids.join(',')}]);` +
    'const ref = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionAll, $.kCGNullWindowID);' +
    'const mainDisplayHeight = Number($.CGDisplayBounds($.CGMainDisplayID()).size.height) || 0;' +
    'if (!ref) { "unknown"; } else {' +
    '  const arr = ObjC.deepUnwrap(ObjC.castRefToObject(ref));' +
    '  if (!Array.isArray(arr)) { "unknown"; } else {' +
    '    const windows = [];' +
    '    for (const w of arr) {' +
    '      if (!w || !pids.has(Number(w.kCGWindowOwnerPID))) continue;' +
    '      if (Number(w.kCGWindowLayer) !== 0) continue;' +
    '      if (!(Number(w.kCGWindowAlpha) > 0)) continue;' +
    '      const b = w.kCGWindowBounds;' +
    '      const width = Number(b && b.Width || 0);' +
    '      const height = Number(b && b.Height || 0);' +
    '      if (width < 100 || height < 100) continue;' +
    '      windows.push({' +
    '        onScreen: Boolean(w.kCGWindowIsOnscreen),' +
    '        name: typeof w.kCGWindowName === "string" ? w.kCGWindowName : null,' +
    '        x: Number(b && b.X || 0),' +
    '        y: Number(b && b.Y || 0),' +
    '        width,' +
    '        height,' +
    '      });' +
    '    }' +
    '    JSON.stringify({ mainDisplayHeight, windows });' +
    '  }' +
    '}';
  return new Promise((resolve) => {
    execFile(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', script],
      { timeout: 5_000, maxBuffer: 256 * 1024 },
      (error, stdout) => {
        if (error) return resolve(undefined);
        const out = stdout.trim();
        if (!out || out === 'unknown') return resolve(undefined);
        try {
          const parsed = JSON.parse(out) as {
            mainDisplayHeight?: unknown;
            windows?: unknown;
          };
          if (!Array.isArray(parsed?.windows)) return resolve(undefined);
          const candidates: MacBrowserWindowCandidate[] = [];
          for (const raw of parsed.windows) {
            if (!raw || typeof raw !== 'object') continue;
            const item = raw as Record<string, unknown>;
            candidates.push({
              onScreen: item.onScreen === true,
              name: typeof item.name === 'string' ? item.name : null,
              x: Number(item.x) || 0,
              y: Number(item.y) || 0,
              width: Number(item.width) || 0,
              height: Number(item.height) || 0,
            });
          }
          const displayHeight =
            typeof parsed.mainDisplayHeight === 'number' && parsed.mainDisplayHeight > 0
              ? parsed.mainDisplayHeight
              : undefined;
          return resolve(classifyMacBrowserWindows(candidates, displayHeight));
        } catch {
          return resolve(undefined);
        }
      },
    );
  });
}

export async function inspectUserBrowserProcesses(
  deps: Pick<
    OpenExtensionStoreDeps,
    | 'platform'
    | 'resolveBrowser'
    | 'listProcessCommandLines'
    | 'listProcesses'
    | 'hasBrowserWindow'
    | 'inspectBrowserWindows'
  >,
): Promise<UserBrowserProcessState> {
  let browser: InstalledChromium;
  try {
    browser = deps.resolveBrowser();
  } catch {
    return { normalRunning: false, customProfileRunning: false };
  }
  const platform = deps.platform ?? process.platform;
  const entries = deps.listProcesses
    ? await deps.listProcesses(browser, platform).catch(() => null)
    : deps.listProcessCommandLines
      ? await deps
          .listProcessCommandLines(browser, platform)
          .then((lines) => (lines ? lines.map((commandLine) => ({ commandLine })) : null))
          .catch(() => null)
      : await defaultListProcesses(browser, platform).catch(() => null);
  if (!entries) return { normalRunning: false, customProfileRunning: false };
  const state = classifyChromiumProcessEntries(entries, browser, platform);
  if (state.normalRunning && platform === 'darwin') {
    const pids = state.normalPids ?? [];
    if (deps.inspectBrowserWindows) {
      const summary = await deps.inspectBrowserWindows(pids, browser, platform).catch(() => undefined);
      if (summary) {
        return {
          ...state,
          hasWindow: summary.hasWindow,
          hasVisibleWindow: summary.hasVisibleWindow,
        };
      }
    } else if (deps.hasBrowserWindow) {
      const hasWindow = await deps.hasBrowserWindow(pids, browser, platform).catch(() => undefined);
      if (typeof hasWindow === 'boolean') {
        return { ...state, hasWindow };
      }
    } else if (pids.length > 0) {
      const summary = await defaultInspectBrowserWindows(pids, browser, platform).catch(() => undefined);
      if (summary) {
        return {
          ...state,
          hasWindow: summary.hasWindow,
          hasVisibleWindow: summary.hasVisibleWindow,
        };
      }
    }
  }
  return state;
}

export async function isUserBrowserRunning(
  deps: Pick<
    OpenExtensionStoreDeps,
    | 'platform'
    | 'resolveBrowser'
    | 'listProcessCommandLines'
    | 'listProcesses'
    | 'hasBrowserWindow'
    | 'inspectBrowserWindows'
  >,
): Promise<boolean> {
  const state = await inspectUserBrowserProcesses(deps);
  return state.normalRunning;
}

const MAC_APP_BUNDLE_KIND: Readonly<Record<string, ChromiumKind>> = {
  'google chrome.app': 'chrome',
  'microsoft edge.app': 'edge',
  'brave browser.app': 'brave',
  'chromium.app': 'chromium',
};

export function hasDefaultProfileMacBrowserProcess(
  commandLines: readonly string[],
  executablePath: string,
  home = os.homedir(),
): boolean {
  const appPath = /^(\/.+?\.app)\/Contents\/MacOS\//.exec(executablePath)?.[1];
  const bundleName = appPath ? path.posix.basename(appPath).toLowerCase() : '';
  const kind = MAC_APP_BUNDLE_KIND[bundleName];
  const expectedDefaultDir = kind
    ? normalizeProfileDir(userDataDirFor(kind, 'darwin', home), 'darwin')
    : undefined;
  const stubBrowser: InstalledChromium = {
    kind: kind ?? 'chrome',
    executablePath,
    userDataDir: expectedDefaultDir ?? '',
  };
  for (const commandLine of commandLines) {
    const { matched, rest } = matchesBrowserMainExecutable(commandLine, stubBrowser, 'darwin');
    if (!matched || CHILD_PROCESS_FLAG_RE.test(rest)) continue;
    const customDir = extractUserDataDir(rest);
    if (!customDir) return true;
    if (expectedDefaultDir && normalizeProfileDir(customDir, 'darwin') === expectedDefaultDir) {
      return true;
    }
  }
  return false;
}

export async function isDefaultProfileMacBrowserRunning(
  executablePath: string,
  deps?: {
    listProcesses?: () => Promise<ProcessCommandEntry[] | null>;
    home?: string;
  },
): Promise<boolean | undefined> {
  const entries = deps?.listProcesses
    ? await deps.listProcesses().catch(() => null)
    : await defaultListProcesses(
        { kind: 'chrome', executablePath, userDataDir: '' },
        'darwin',
      ).catch(() => null);
  if (!entries) return undefined;
  return hasDefaultProfileMacBrowserProcess(
    entries.map((entry) => entry.commandLine),
    executablePath,
    deps?.home,
  );
}

function defaultLaunch(file: string, args: string[]): Promise<void> {
  if (file === '/usr/bin/open') {
    return new Promise((resolve, reject) => {
      execFile(file, args, { timeout: 15_000 }, (error) => (error ? reject(error) : resolve()));
    });
  }
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

export async function openExtensionStoreInUserBrowser(
  deps: OpenExtensionStoreDeps,
): Promise<BrowserExtensionStoreOpenResult> {
  let browser: InstalledChromium;
  try {
    browser = deps.resolveBrowser();
  } catch {
    return { ok: false, error: 'NO_CHROMIUM' };
  }
  const platform = deps.platform ?? process.platform;
  const launch = deps.launch ?? defaultLaunch;
  const url = RECOMMENDED_PAGE_CONTROL_EXTENSION_STORE_URL;
  const appBundle = platform === 'darwin' ? /^(.*?\.app)\//.exec(browser.executablePath)?.[1] : undefined;
  try {
    if (appBundle) await launch('/usr/bin/open', ['-a', appBundle, url]);
    else await launch(browser.executablePath, [url]);
    return { ok: true };
  } catch {
    return { ok: false, error: 'OPEN_FAILED' };
  }
}

export async function startUserBrowser(deps: OpenExtensionStoreDeps): Promise<void> {
  let browser: InstalledChromium;
  try { browser = deps.resolveBrowser(); }
  catch { throw new Error('未找到可用的 Chrome / Edge，请先安装浏览器。'); }
  const platform = deps.platform ?? process.platform;
  const processState: UserBrowserProcessState = deps.inspectProcesses
    ? await deps.inspectProcesses(browser, platform).catch(
        (): UserBrowserProcessState => ({
          normalRunning: false,
          customProfileRunning: false,
        }),
      )
    : await inspectUserBrowserProcesses({
        platform,
        resolveBrowser: () => browser,
        listProcessCommandLines: deps.listProcessCommandLines,
        listProcesses: deps.listProcesses,
        hasBrowserWindow: deps.hasBrowserWindow,
        inspectBrowserWindows: deps.inspectBrowserWindows,
      });
  const wakeBackgroundMac =
    platform === 'darwin' &&
    processState.normalRunning &&
    (processState.hasWindow === false || processState.hasVisibleWindow === false);
  if (processState.normalRunning && !wakeBackgroundMac) return;
  const appBundle = platform === 'darwin' ? /^(.*?\.app)\//.exec(browser.executablePath)?.[1] : undefined;
  const launch = deps.launch ?? defaultLaunch;
  try {
    if (appBundle) {
      const openArgs =
        !wakeBackgroundMac && processState.customProfileRunning
          ? ['-g', '-n', '-a', appBundle]
          : ['-g', '-a', appBundle];
      await launch('/usr/bin/open', openArgs);
    } else {
      await launch(browser.executablePath, ['--start-minimized']);
    }
  } catch { throw new Error('未能启动浏览器，请检查 Chrome / Edge 是否可以正常打开。'); }
}

export function createUserBrowserLauncher(
  bridge: Pick<BrowserExtensionBridge, 'preferredLaunchBrowser'>,
  options?: Parameters<typeof resolveSourceBrowserFromOs>[0],
  processDeps?: Omit<OpenExtensionStoreDeps, 'resolveBrowser' | 'platform'>,
) {
  const preferredKind = bridge.preferredLaunchBrowser();
  let target: InstalledChromium | undefined;
  const deps = {
    ...processDeps, platform: options?.platform,
    resolveBrowser: () => target ??= resolveSourceBrowserFromOs({ ...options, preferredKind }),
  };
  return {
    startBrowser: () => startUserBrowser(deps),
    inspectBrowserState: async () => {
      const state = await inspectUserBrowserProcesses(deps);
      return {
        running: state.normalRunning,
        hasWindow: state.hasWindow,
        hasVisibleWindow: state.hasVisibleWindow,
      };
    },
  };
}
