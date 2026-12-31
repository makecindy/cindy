import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { findHostIpcEntry, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { configureDesktopDisplayLanguageContext } from '../displayLanguageContext.js';
import { createHostIpcProxy } from '../host-ipc-proxy.js';
import {
  createMainI18n,
  resolveDisplayLanguages,
} from '../i18n.js';

const localRequire = createRequire(__filename);
const mainDir = path.resolve(__dirname, '..');
const fixturePath = path.join(__dirname, 'devKeychainStartup.fixture.cjs');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  configureDesktopDisplayLanguageContext({ app: null, profileDirs: null });
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('resolveDisplayLanguages', () => {
  it('prefers saved display-language.json over OS languages and ignores Finder Intl', () => {
    const profile = makeTempDir('cindy-display-lang-saved-');
    fs.writeFileSync(path.join(profile, 'display-language.json'), JSON.stringify({ language: 'zh-CN' }));
    const languages = resolveDisplayLanguages({
      profileDirs: [profile],
      app: { getPreferredSystemLanguages: () => ['en-US'], getLocale: () => 'en-US' },
    });
    expect(languages).toEqual(['zh-CN']);
    expect(createMainI18n(() => languages).getResolvedMainLocale()).toBe('zh-CN');
  });

  it('stops on explicit system preference and falls through to getPreferredSystemLanguages then getLocale', () => {
    const primary = makeTempDir('cindy-display-lang-primary-');
    const fallback = makeTempDir('cindy-display-lang-fallback-');
    fs.writeFileSync(path.join(primary, 'display-language.json'), JSON.stringify({ language: 'system' }));
    fs.writeFileSync(path.join(fallback, 'display-language.json'), JSON.stringify({ language: 'ja' }));

    const macPreferred = resolveDisplayLanguages({
      profileDirs: [primary, fallback],
      app: { getPreferredSystemLanguages: () => ['zh-Hans-CN', 'en-CN'], getLocale: () => 'en-US' },
    });
    expect(createMainI18n(() => macPreferred).getResolvedMainLocale()).toBe('zh-CN');

    const winPreferred = resolveDisplayLanguages({
      profileDirs: [primary, fallback],
      app: { getPreferredSystemLanguages: () => ['zh-CN', 'en-US'], getLocale: () => '' },
    });
    expect(createMainI18n(() => winPreferred).getResolvedMainLocale()).toBe('zh-CN');

    const localeFallback = resolveDisplayLanguages({
      profileDirs: [primary],
      app: { getPreferredSystemLanguages: () => [], getLocale: () => 'zh-TW' },
    });
    expect(createMainI18n(() => localeFallback).getResolvedMainLocale()).toBe('zh-TW');
  });

  it('survives missing, corrupt, oversized, invalid, directory, symlink, and throwing app APIs', () => {
    const missing = makeTempDir('cindy-display-lang-missing-');
    const corrupt = makeTempDir('cindy-display-lang-corrupt-');
    const invalid = makeTempDir('cindy-display-lang-invalid-');
    const oversized = makeTempDir('cindy-display-lang-oversized-');
    const dirCollision = makeTempDir('cindy-display-lang-dir-');
    const symlinkDir = makeTempDir('cindy-display-lang-link-');
    const targetFile = path.join(makeTempDir('cindy-display-lang-target-'), 'external.json');

    fs.writeFileSync(path.join(corrupt, 'display-language.json'), '{broken');
    fs.writeFileSync(path.join(invalid, 'display-language.json'), JSON.stringify({ language: 'xx-INVALID' }));
    fs.writeFileSync(path.join(oversized, 'display-language.json'), ' '.repeat(2048));
    fs.mkdirSync(path.join(dirCollision, 'display-language.json'));
    fs.writeFileSync(targetFile, JSON.stringify({ language: 'ja' }));
    try {
      fs.symlinkSync(targetFile, path.join(symlinkDir, 'display-language.json'));
    } catch {
      fs.writeFileSync(path.join(symlinkDir, 'display-language.json'), '{');
    }

    const languages = resolveDisplayLanguages({
      profileDirs: [missing, corrupt, invalid, oversized, dirCollision, symlinkDir],
      app: {
        getPreferredSystemLanguages: () => {
          throw new Error('not ready');
        },
        getLocale: () => 'zh-CN',
      },
    });
    expect(languages).toEqual(['zh-CN']);

    const allBroken = resolveDisplayLanguages({
      profileDirs: [corrupt],
      app: {
        getPreferredSystemLanguages: () => {
          throw new Error('boom');
        },
        getLocale: () => {
          throw new Error('boom');
        },
      },
    });
    expect(allBroken).toEqual([]);
    expect(createMainI18n(() => allBroken).getResolvedMainLocale()).toBe('en');
  });
});

describe('host-ipc-proxy release refusal language fallback', () => {
  it('uses configured display-language.json and app language instead of Intl when preconditionMessage is omitted', async () => {
    const profile = makeTempDir('cindy-proxy-lang-');
    fs.writeFileSync(path.join(profile, 'display-language.json'), JSON.stringify({ language: 'zh-CN' }));
    configureDesktopDisplayLanguageContext({
      app: { getPreferredSystemLanguages: () => ['en-US'], getLocale: () => 'en-US' },
      profileDirs: () => [profile],
    });

    const entry = findHostIpcEntry('maker:side-chat:list:v1')!;
    const fingerprint = hostIpcFingerprint(entry);
    const fetch = vi.fn(async (url: string) => {
      const pathname = new URL(url).pathname;
      const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
      if (pathname === '/control/attachment') return reply(200, { protocol: 1, instanceId: 'host-1', ready: true });
      if (pathname === '/control/ipc-manifest') {
        return reply(200, { protocol: 1, instanceId: 'host-1', entries: [{ channel: entry.channel, fingerprint }] });
      }
      return reply(409, {
        ok: false,
        error: { code: 'PRECONDITION_FAILED', reason: 'HOST_PROFILE_RELEASE_FAILED', message: '/private/path' },
      });
    });

    const proxy = createHostIpcProxy({
      baseUrl: 'http://127.0.0.1:1',
      token: 'tok',
      instanceId: 'host-1',
      fetch: fetch as unknown as typeof globalThis.fetch,
      readOwner: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1, canEnterApp: true }),
      applyAuthState: () => {},
    });

    const expectedZh = createMainI18n(() => ['zh-CN']).t('ipcError.PRECONDITION_FAILED');
    await expect(proxy.invoke(entry, ['parent'])).rejects.toThrow(`[PRECONDITION_FAILED] ${expectedZh}`);
  });
});

describe('index.ts startup handover dialog language', () => {
  const expectedZhReboot = createMainI18n(() => ['zh-CN']).t('profileHandover.WRITER_RESTART_REQUIRED');

  function runStartupLocaleScenario(
    profileDir: string,
    config: { preferred?: string[]; locale?: string; throwPreferred?: boolean },
  ): string {
    const receipt = path.join(makeTempDir('cindy-startup-locale-receipt-'), 'receipt.json');
    const env: NodeJS.ProcessEnv = { ...process.env, LANG: 'en_US.UTF-8', STARTUP_LOCALE_CONFIG: JSON.stringify(config) };
    delete env.LC_ALL;
    delete env.LC_CTYPE;
    const child = spawnSync(
      process.execPath,
      ['--require', localRequire.resolve('tsx/cjs'), fixturePath, path.join(mainDir, 'index.ts'), profileDir, receipt, 'startup-locale'],
      { encoding: 'utf8', env },
    );
    if (child.error) throw child.error;
    expect(child.status, child.stderr).toBe(0);
    return (JSON.parse(fs.readFileSync(receipt, 'utf8')) as { message: string }).message;
  }

  it('uses display-language.json even when LANG and OS language are English', () => {
    const profile = makeTempDir('cindy-index-locale-saved-');
    fs.writeFileSync(path.join(profile, 'display-language.json'), JSON.stringify({ language: 'zh-CN' }));
    const message = runStartupLocaleScenario(profile, { preferred: ['en-US'], locale: 'en-US' });
    expect(message).toContain(expectedZhReboot);
    expect(message).toContain('[PH-REBOOT]');
  });

  it('falls back to app.getPreferredSystemLanguages and app.getLocale when preference is missing or corrupt', () => {
    const preferredProfile = makeTempDir('cindy-index-locale-preferred-');
    const preferredMessage = runStartupLocaleScenario(preferredProfile, { preferred: ['zh-Hans-CN', 'en-CN'], locale: 'en-US' });
    expect(preferredMessage).toContain(expectedZhReboot);

    const corruptProfile = makeTempDir('cindy-index-locale-corrupt-');
    fs.writeFileSync(path.join(corruptProfile, 'display-language.json'), '{not-json');
    const localeMessage = runStartupLocaleScenario(corruptProfile, { throwPreferred: true, locale: 'zh-CN' });
    expect(localeMessage).toContain(expectedZhReboot);
  });
});
