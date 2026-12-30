import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { _electron } from 'playwright-core';
import { runPlan } from './run.mjs';
import { buildPage } from './build.mjs';

vi.mock('playwright-core', () => ({ chromium: {}, _electron: { launch: vi.fn() } }));
vi.mock('./build.mjs', async (original) => ({ ...(await original()), buildPage: vi.fn(async () => ({})) }));

test('a stopped launch never builds later pages or stores bundles on the plan', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'ui-run-'));
  try {
    vi.stubEnv('ELECTRON_OVERRIDE_DIST_PATH', temp);
    vi.mocked(buildPage).mockClear();
    _electron.launch.mockRejectedValueOnce(new Error('stop at launch'));
    const pages = ['first', 'second'].map(name => ({
      definition: { name },
      variants: [{ viewport: { width: 640, height: 480 } }],
    }));
    const summary = await runPlan({ pages }, { engine: 'electron', mode: 'check', output: temp });
    expect(summary.status).toBe('failed');
    expect(summary.errors.join(' ')).toContain('stop at launch');
    expect(buildPage).toHaveBeenCalledExactlyOnceWith(pages[0].definition, undefined, 'electron');
    expect(summary.pages.map(page => page.name)).toEqual(['first']);
    for (const page of pages) expect(page).not.toHaveProperty('bundles');
    expect(summary.cleanup.scratchRemoved).toBe(true);
  } finally {
    vi.unstubAllEnvs();
    await rm(temp, { recursive: true, force: true });
  }
});

test('each failed Electron launch removes its own home and leaves the parent untouched', async () => {
  _electron.launch.mockClear();
  const temp = await mkdtemp(path.join(os.tmpdir(), 'ui-run-'));
  const parent = await mkdtemp(path.join(temp, 'parent-'));
  const sentinel = path.join(parent, 'sentinel');
  try {
    await writeFile(sentinel, 'parent');
    for (const key of ['HOME', 'USERPROFILE', 'CFFIXED_USER_HOME', 'APPDATA', 'XDG_CONFIG_HOME'])
      vi.stubEnv(key, parent);
    for (const key of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(key, temp);
    vi.stubEnv('ELECTRON_OVERRIDE_DIST_PATH', temp);
    vi.stubEnv('CINDY_UI_PROFILE', parent);
    vi.stubEnv('SYNTHETIC_SECRET', 'private');
    vi.stubEnv('LANG', 'en_US.UTF-8');
    _electron.launch.mockImplementation(async ({ env }) => {
      const scratch = path.dirname(env.CINDY_UI_PROFILE);
      expect(path.dirname(scratch)).toBe(temp);
      expect(env.CINDY_UI_PROFILE).toBe(path.join(scratch, 'profile'));
      expect(env.CINDY_UI_BUNDLE_DIR).toBe(path.join(scratch, 'bundle'));
      expect(env.HOME).toBe(path.join(scratch, 'home'));
      expect(env.USERPROFILE).toBe(process.platform === 'win32' ? env.HOME : undefined);
      expect(env.CFFIXED_USER_HOME).toBe(process.platform === 'darwin' ? env.HOME : undefined);
      expect(await readdir(env.HOME)).toEqual([]);
      await writeFile(path.join(env.HOME, 'sentinel'), 'child', { flag: 'wx' });
      expect(env.LANG).toBe('en_US.UTF-8');
      for (const key of ['APPDATA', 'XDG_CONFIG_HOME', 'ELECTRON_OVERRIDE_DIST_PATH', 'SYNTHETIC_SECRET'])
        expect(env).not.toHaveProperty(key);
      throw new Error('launch stopped by test');
    });
    for (const mode of ['check', 'preview']) {
      const definition = { name: 'isolated' };
      const variants = [{ viewport: { width: 640, height: 480 } }];
      const summary = await runPlan(
        { pages: [{ definition, variants }] },
        { engine: 'electron', mode, output: temp },
      );
      expect(summary.errors.join(' ')).toContain('launch stopped by test');
      expect(summary.cleanup.scratchRemoved).toBe(true);
      const { env } = _electron.launch.mock.lastCall[0];
      expect(existsSync(env.HOME)).toBe(false);
      expect(await readFile(sentinel, 'utf8')).toBe('parent');
    }
    const homes = _electron.launch.mock.calls.map(([options]) => options.env.HOME);
    expect(new Set(homes).size).toBe(2);
  } finally {
    vi.unstubAllEnvs();
    await rm(temp, { recursive: true, force: true });
  }
});
