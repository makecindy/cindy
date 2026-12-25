import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initLogger } from '../logger';
import { linuxInputMethodEnvCodes, logLinuxInputMethodEnv } from '../linuxInputMethodEnv';

let logDir = '';

beforeAll(() => {
  logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-linux-im-env-'));
  initLogger({ isDev: false, level: 'trace', logDir });
});

afterAll(() => {
  fs.rmSync(logDir, { recursive: true, force: true });
});

async function readMainLogContaining(expected: string, timeoutMs = 2_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const files = fs.readdirSync(logDir).filter((name) => name.startsWith('main-') && name.endsWith('.log'));
    if (files.length > 0) {
      const content = fs.readFileSync(path.join(logDir, files[0]), 'utf-8');
      if (content.includes(expected)) return content;
    }
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${JSON.stringify(expected)} in main log`);
    // real-wait: main log writer flushes asynchronously; fake timers cannot advance file I/O
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('Linux input method environment startup diagnostic', () => {
  it('logs only fixed stage and reason codes, never environment values or paths', async () => {
    logLinuxInputMethodEnv('linux', {
      GTK_IM_MODULE: 'private-gtk-value',
      XMODIFIERS: '@im=private-xmod',
      QT_IM_MODULE: '   ',
      SDL_IM_MODULE: undefined,
      HOME: '/home/private-account',
    });
    const content = await readMainLogContaining('stage=startup reason=im_env_gtk_present');
    const line = content.split('\n').find((entry) => entry.includes('stage=startup reason=')) ?? '';
    expect(line).toContain('[startup-diagnostics]');
    expect(line).toContain(
      'stage=startup reason=im_env_gtk_present,im_env_xmodifiers_present,im_env_qt_missing,im_env_sdl_missing',
    );
    for (const leaked of ['private-gtk-value', '@im=private-xmod', 'private-account', '/home/']) {
      expect(line).not.toContain(leaked);
    }
  });

  it('distinguishes present and missing variables with fixed codes and skips non-Linux', () => {
    expect(linuxInputMethodEnvCodes('linux', {})).toBe(
      'im_env_gtk_missing,im_env_xmodifiers_missing,im_env_qt_missing,im_env_sdl_missing',
    );
    expect(linuxInputMethodEnvCodes('linux', {
      GTK_IM_MODULE: 'fcitx5',
      XMODIFIERS: '@im=fcitx5',
      QT_IM_MODULE: 'fcitx5',
      SDL_IM_MODULE: 'fcitx5',
    })).toBe('im_env_gtk_present,im_env_xmodifiers_present,im_env_qt_present,im_env_sdl_present');
    expect(linuxInputMethodEnvCodes('darwin', { GTK_IM_MODULE: 'fcitx5' })).toBeNull();
    expect(linuxInputMethodEnvCodes('win32', {})).toBeNull();
    const calls: string[] = [];
    logLinuxInputMethodEnv('darwin', { GTK_IM_MODULE: 'fcitx5' }, {
      info: (...args: unknown[]) => calls.push(args.join(' ')),
    });
    expect(calls).toEqual([]);
  });
});
