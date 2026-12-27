import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { getPath, getVersion, crashStart } = vi.hoisted(() => ({
  getPath: vi.fn(),
  getVersion: vi.fn(() => '0.0.0-test'),
  crashStart: vi.fn(),
}));

vi.mock('electron', () => ({
  app: {
    getPath,
    getVersion,
  },
  crashReporter: { start: crashStart },
  ipcMain: { handle: vi.fn() },
}));

const IM_ENV_KEYS = ['GTK_IM_MODULE', 'XMODIFIERS', 'QT_IM_MODULE', 'SDL_IM_MODULE'] as const;

let tmpDir = '';
let logDir = '';
let originalPlatform: PropertyDescriptor | undefined;
let originalEnv: Record<string, string | undefined> = {};
let originalExitListeners = new Set<Function>();

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-linux-im-env-'));
  logDir = path.join(tmpDir, 'logs');
  getPath.mockImplementation((name: string) =>
    name === 'userData' ? tmpDir : path.join(tmpDir, 'crashDumps'),
  );
  originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  originalEnv = {};
  for (const key of IM_ENV_KEYS) {
    originalEnv[key] = process.env[key];
    delete process.env[key];
  }
  originalExitListeners = new Set(process.listeners('exit'));
});

afterEach(() => {
  for (const listener of process.listeners('exit')) {
    if (!originalExitListeners.has(listener)) process.off('exit', listener);
  }
  if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
  for (const key of IM_ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
  getPath.mockReset();
  getVersion.mockClear();
  crashStart.mockClear();
  vi.restoreAllMocks();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function runStartup(
  platform: NodeJS.Platform,
  env: Partial<Record<(typeof IM_ENV_KEYS)[number], string>>,
): Promise<string> {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  for (const [key, value] of Object.entries(env)) process.env[key] = value;
  // reset-modules: each test simulates one cold app start with a fresh logger and diagnostics singleton.
  vi.resetModules();
  const logger = await import('../logger');
  logger.initLogger({ isDev: false, level: 'trace', logDir, version: '0.0.0-test' });
  const { initStartupDiagnostics } = await import('../startup-diagnostics');
  initStartupDiagnostics();
  return logger.getCurrentMainLogPath();
}

async function waitForMainLog(logPath: string, needle: string): Promise<string> {
  let content = '';
  await vi.waitFor(
    () => {
      content = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf-8') : '';
      expect(content).toContain(needle);
    },
    { timeout: 3_000 },
  );
  return content;
}

function findStartupImEnvLine(content: string): string {
  return (
    content
      .split('\n')
      .find((entry) => entry.includes('[startup-diagnostics]') && entry.includes('stage=startup reason=im_env_')) ?? ''
  );
}

describe('Linux input method environment startup diagnostic', () => {
  it('initStartupDiagnostics logs fixed present/missing codes on Linux without environment values or paths', async () => {
    const logPath = await runStartup('linux', {
      GTK_IM_MODULE: 'private-gtk-value',
      XMODIFIERS: '@im=private-xmod',
      QT_IM_MODULE: '   ',
    });
    const content = await waitForMainLog(logPath, 'stage=startup reason=im_env_gtk_present');
    const line = findStartupImEnvLine(content);
    expect(line).toContain(
      'stage=startup reason=im_env_gtk_present,im_env_xmodifiers_present,im_env_qt_missing,im_env_sdl_missing',
    );
    for (const leaked of ['private-gtk-value', '@im=private-xmod', tmpDir, os.tmpdir()]) {
      expect(line).not.toContain(leaked);
    }
  });

  it('initStartupDiagnostics logs all four variables missing on Linux', async () => {
    const logPath = await runStartup('linux', {});
    const content = await waitForMainLog(logPath, 'stage=startup reason=im_env_gtk_missing');
    const line = findStartupImEnvLine(content);
    expect(line).toContain(
      'stage=startup reason=im_env_gtk_missing,im_env_xmodifiers_missing,im_env_qt_missing,im_env_sdl_missing',
    );
  });

  it('initStartupDiagnostics does not log input method diagnostics on non-Linux platforms', async () => {
    const logPath = await runStartup('darwin', { GTK_IM_MODULE: 'fcitx5' });
    const content = await waitForMainLog(logPath, 'crashReporter started');
    expect(content).not.toContain('im_env_');
  });
});
