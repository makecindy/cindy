import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let userDataDir = '';
let isPackaged = true;

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'userData' ? userDataDir : userDataDir),
    get isPackaged() {
      return isPackaged;
    },
  },
}));
vi.mock('../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: () => {}, warn: () => {}, error: () => {} }) },
}));

async function importStore() {
  vi.resetModules();
  return import('../analytics-settings-store');
}

function settingsFile(): string {
  return path.join(userDataDir, 'analytics-settings.json');
}

const originalDevReportingEnv = process.env.XDT_TAPDB_DEV;

beforeEach(() => {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-analytics-'));
  isPackaged = true;
  delete process.env.XDT_TAPDB_DEV;
});

afterEach(() => {
  fs.rmSync(userDataDir, { recursive: true, force: true });
  if (originalDevReportingEnv === undefined) delete process.env.XDT_TAPDB_DEV;
  else process.env.XDT_TAPDB_DEV = originalDevReportingEnv;
});

describe('analytics settings store', () => {
  it('reports a fresh display state from disk without replacing corrupt records', async () => {
    const store = await importStore();
    await expect(store.readAnalyticsConsentFromDisk()).resolves.toBe(false);
    fs.writeFileSync(settingsFile(), JSON.stringify({ privacyConsentAccepted: true }));
    await expect(store.readAnalyticsConsentFromDisk()).resolves.toBe(true);
    fs.writeFileSync(settingsFile(), '{invalid');
    await expect(store.readAnalyticsConsentFromDisk()).resolves.toBeNull();
    expect(fs.readFileSync(settingsFile(), 'utf-8')).toBe('{invalid');
  });

  it('defaults to unconsented — nothing may be reported on a fresh install', async () => {
    const store = await importStore();

    expect(store.readAnalyticsSettings()).toEqual({
      privacyConsentAccepted: false,
      analyticsEnabled: true,
      legacyConsentMigrationClosed: false,
    });
    expect(store.isAnalyticsAllowed()).toBe(false);
    expect(store.readCompanyTokenReportingPreference()).toBe(true);
    expect(fs.existsSync(settingsFile())).toBe(false);
  });

  it('allows reporting only after consent is recorded, and persists it', async () => {
    const store = await importStore();

    store.acceptPrivacyConsent();

    expect(store.isAnalyticsAllowed()).toBe(true);
    expect(JSON.parse(fs.readFileSync(settingsFile(), 'utf-8'))).toMatchObject({
      privacyConsentAccepted: true,
    });

    const reloaded = await importStore();
    expect(reloaded.isAnalyticsAllowed()).toBe(true);
  });

  it('allows install sending only from a valid record already in the current settings cache', async () => {
    const store = await importStore();
    fs.writeFileSync(settingsFile(), JSON.stringify({ privacyConsentAccepted: true }));
    expect(store.isAnalyticsAllowedInMemory()).toBe(false);
    expect(store.readAnalyticsSettings().privacyConsentAccepted).toBe(true);
    expect(store.isAnalyticsAllowedInMemory()).toBe(true);

    fs.writeFileSync(settingsFile(), JSON.stringify({ privacyConsentAccepted: true, analyticsEnabled: 'invalid' }));
    store.refreshAnalyticsSettingsFromDisk();
    store.readAnalyticsSettings();
    expect(store.isAnalyticsAllowedInMemory()).toBe(false);
    store.setAnalyticsEnabled(false);
    expect(store.isAnalyticsAllowedInMemory()).toBe(false);
    store.setAnalyticsEnabled(true);
    expect(store.isAnalyticsAllowedInMemory()).toBe(true);
  });

  it('keeps consent but stops reporting when the toggle is switched off', async () => {
    const store = await importStore();
    store.acceptPrivacyConsent();

    store.setAnalyticsEnabled(false);

    expect(store.readAnalyticsSettings()).toEqual({
      privacyConsentAccepted: true,
      analyticsEnabled: false,
      legacyConsentMigrationClosed: false,
    });
    expect(store.isAnalyticsAllowed()).toBe(false);

    const reloaded = await importStore();
    expect(reloaded.isAnalyticsAllowed()).toBe(false);
  });

  it('records an explicit re-enable instead of dropping it as "same as default"', async () => {
    const store = await importStore();
    store.acceptPrivacyConsent();
    store.setAnalyticsEnabled(false);

    store.setAnalyticsEnabled(true);

    expect(JSON.parse(fs.readFileSync(settingsFile(), 'utf-8'))).toMatchObject({
      analyticsEnabled: true,
    });
    expect(store.isAnalyticsAllowed()).toBe(true);
  });

  it('migrates a pre-existing signed-in user when the machine has no record', async () => {
    const store = await importStore();

    expect(store.migrateExistingLoginAsConsented(true)).toBe(true);
    expect(store.isAnalyticsAllowed()).toBe(true);
  });

  it('never migrates a signed-out startup', async () => {
    const store = await importStore();

    expect(store.migrateExistingLoginAsConsented(false)).toBe(false);
    expect(store.isAnalyticsAllowed()).toBe(false);
    expect(fs.existsSync(settingsFile())).toBe(false);
  });

  it('never overwrites an existing choice — including an explicit opt-out', async () => {
    const store = await importStore();
    store.acceptPrivacyConsent();
    store.setAnalyticsEnabled(false);

    expect(store.migrateExistingLoginAsConsented(true)).toBe(false);
    expect(store.readAnalyticsSettings().analyticsEnabled).toBe(false);
    expect(store.isAnalyticsAllowed()).toBe(false);
  });

  it('preserves an opt-out saved after the first settings read and before login migration', async () => {
    const store = await importStore();
    store.readAnalyticsSettings();
    fs.writeFileSync(settingsFile(), JSON.stringify({ analyticsEnabled: false }));
    expect(store.migrateExistingLoginAsConsented(true)).toBe(false);
    store.closeLegacyConsentMigration();
    expect(JSON.parse(fs.readFileSync(settingsFile(), 'utf8'))).toEqual({
      analyticsEnabled: false, legacyConsentMigrationClosed: true,
    });
  });

  it('normalizes hostile file contents to the safe default', async () => {
    const store = await importStore();

    expect(store.__testing.normalize(null)).toEqual({
      privacyConsentAccepted: false,
      analyticsEnabled: true,
      legacyConsentMigrationClosed: false,
    });
    expect(store.__testing.normalize({ privacyConsentAccepted: 'true' })).toEqual({
      privacyConsentAccepted: false,
      analyticsEnabled: true,
      legacyConsentMigrationClosed: false,
    });
    expect(store.__testing.normalize({ analyticsEnabled: 0 })).toEqual({
      privacyConsentAccepted: false,
      analyticsEnabled: true,
      legacyConsentMigrationClosed: false,
    });
    expect(store.__testing.normalize({ legacyConsentMigrationClosed: 'true' })).toEqual({
      privacyConsentAccepted: false,
      analyticsEnabled: true,
      legacyConsentMigrationClosed: false,
    });
  });

  it('falls back to unconsented when the file on disk is corrupted', async () => {
    fs.writeFileSync(settingsFile(), '{not json', 'utf-8');
    const store = await importStore();

    expect(store.isAnalyticsAllowed()).toBe(false);
  });

  it('keeps an unreadable opt-out across settings reads, migration and restart until an explicit repair', async () => {
    fs.writeFileSync(settingsFile(), '{not json', 'utf-8');
    const store = await importStore();
    store.readAnalyticsSettings();
    expect(store.closeLegacyConsentMigration()).toBe(false);
    expect(store.migrateExistingLoginAsConsented(true)).toBe(false);
    expect(store.isAnalyticsAllowed()).toBe(false);
    expect(fs.readFileSync(settingsFile(), 'utf8')).toBe('{not json');
    const restarted = await importStore();
    expect(restarted.readCompanyTokenReportingPreference()).toBeNull();
    restarted.acceptPrivacyConsent();
    expect(restarted.readCompanyTokenReportingPreference()).toBe(false);
    restarted.setAnalyticsEnabled(true);
    expect(restarted.readCompanyTokenReportingPreference()).toBe(true);
  });

  it('refuses to migrate a corrupted record — damaged is not the same as absent', async () => {
    fs.writeFileSync(settingsFile(), '{not json', 'utf-8');
    const store = await importStore();

    expect(store.migrateExistingLoginAsConsented(true)).toBe(false);
    expect(store.isAnalyticsAllowed()).toBe(false);
  });

  it('clears only the enabled override on reset, keeping the consent fact', async () => {
    const store = await importStore();
    store.acceptPrivacyConsent();
    store.setAnalyticsEnabled(false);
    expect(store.isAnalyticsEnabledCustomized()).toBe(true);

    store.clearAnalyticsEnabledOverride();

    expect(store.isAnalyticsEnabledCustomized()).toBe(false);
    expect(JSON.parse(fs.readFileSync(settingsFile(), 'utf-8'))).toEqual({
      privacyConsentAccepted: true,
    });
    expect(store.isAnalyticsAllowed()).toBe(true);
  });

  it('resets the usage override using the latest consent and keeps other saved fields', async () => {
    const store = await importStore();
    store.setAnalyticsEnabled(false);
    fs.writeFileSync(settingsFile(), JSON.stringify({
      analyticsEnabled: false, privacyConsentAccepted: true, legacyConsentMigrationClosed: 'bad',
      futureSetting: 'keep',
    }));
    store.clearAnalyticsEnabledOverride();
    const saved = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
    expect(saved).not.toHaveProperty('analyticsEnabled');
    expect(saved).toMatchObject({ privacyConsentAccepted: true, futureSetting: 'keep' });
    expect(store.readCompanyTokenReportingPreference()).toBe(true);
    expect(await store.readAnalyticsConsentFromDisk()).toBe(true);
  });

  it('tracks whether the toggle was explicitly set', async () => {
    const store = await importStore();
    store.acceptPrivacyConsent();

    expect(store.isAnalyticsEnabledCustomized()).toBe(false);

    store.setAnalyticsEnabled(true);
    expect(store.isAnalyticsEnabledCustomized()).toBe(true);
  });

  it('refuses to migrate when a record exists but carries no overrides', async () => {
    fs.writeFileSync(settingsFile(), '{}', 'utf-8');
    const store = await importStore();

    expect(store.migrateExistingLoginAsConsented(true)).toBe(false);
    expect(store.isAnalyticsAllowed()).toBe(false);
  });
});

describe('legacy consent migration window closure', () => {
  it('blocks migration on the next cold start after the window is closed (skip → SSO chain)', async () => {
    const first = await importStore();
    expect(first.closeLegacyConsentMigration()).toBe(true);

    const restarted = await importStore();
    expect(restarted.migrateExistingLoginAsConsented(true)).toBe(false);
    expect(restarted.isAnalyticsAllowed()).toBe(false);
    expect(
      JSON.parse(fs.readFileSync(settingsFile(), 'utf-8')) as Record<string, unknown>,
    ).not.toHaveProperty('privacyConsentAccepted', true);
  });

  it('is idempotent and does not touch consent or the toggle', async () => {
    const store = await importStore();

    expect(store.closeLegacyConsentMigration()).toBe(true);
    expect(store.closeLegacyConsentMigration()).toBe(false);

    expect(store.readAnalyticsSettings()).toEqual({
      privacyConsentAccepted: false,
      analyticsEnabled: true,
      legacyConsentMigrationClosed: true,
    });
    expect(store.isAnalyticsAllowed()).toBe(false);
    expect(store.isAnalyticsEnabledCustomized()).toBe(false);
  });

  it('does not affect a genuine legacy user whose window was never closed', async () => {
    const store = await importStore();

    expect(store.migrateExistingLoginAsConsented(true)).toBe(true);
    expect(store.isAnalyticsAllowed()).toBe(true);
  });

  it('keeps blocking even if a later write rewrites the record file', async () => {
    const first = await importStore();
    first.closeLegacyConsentMigration();
    first.setAnalyticsEnabled(false);

    const restarted = await importStore();
    expect(restarted.migrateExistingLoginAsConsented(true)).toBe(false);
    expect(restarted.readAnalyticsSettings().legacyConsentMigrationClosed).toBe(true);
  });
});

describe('analytics build gate', () => {
  it('refuses to report from a dev build even after consent', async () => {
    isPackaged = false;
    const store = await importStore();

    store.acceptPrivacyConsent();

    expect(store.isAnalyticsAllowed()).toBe(false);
    expect(store.readAnalyticsSettings()).toEqual({
      privacyConsentAccepted: true,
      analyticsEnabled: true,
      legacyConsentMigrationClosed: false,
    });
    expect(JSON.parse(fs.readFileSync(settingsFile(), 'utf-8'))).toMatchObject({
      privacyConsentAccepted: true,
    });
  });

  it('still reports from a packaged build with the same on-disk record', async () => {
    isPackaged = false;
    const devStore = await importStore();
    devStore.acceptPrivacyConsent();
    expect(devStore.isAnalyticsAllowed()).toBe(false);
    expect(devStore.readCompanyTokenReportingPreference()).toBe(false);

    isPackaged = true;
    const packagedStore = await importStore();
    expect(packagedStore.isAnalyticsAllowed()).toBe(true);
  });

  it('lets XDT_TAPDB_DEV=1 opt a dev build back in (link verification escape hatch)', async () => {
    isPackaged = false;
    process.env.XDT_TAPDB_DEV = '1';
    const store = await importStore();

    store.acceptPrivacyConsent();

    expect(store.isAnalyticsAllowed()).toBe(true);
  });

  it('treats any value other than "1" as opted out — no boolean guessing', async () => {
    isPackaged = false;
    for (const raw of ['0', 'true', 'yes', '', ' 1']) {
      process.env.XDT_TAPDB_DEV = raw;
      const store = await importStore();
      store.acceptPrivacyConsent();

      expect(store.isAnalyticsAllowed()).toBe(false);
      expect(store.__testing.isReportingBuild()).toBe(false);
    }
  });

  it('fails closed when the host cannot tell whether the build is packaged', async () => {
    isPackaged = undefined as unknown as boolean;
    const store = await importStore();

    store.acceptPrivacyConsent();

    expect(store.isAnalyticsAllowed()).toBe(false);
  });
});

describe('classifyAnalyticsContent', () => {
  let classify: (c: string | null) => 'none' | 'valid' | 'invalid';

  beforeEach(async () => {
    classify = (await importStore()).__testing.classifyAnalyticsContent;
  });

  it('文件不存在 ⇒ none', () => {
    expect(classify(null)).toBe('none');
  });

  it('本 writer 会产出的形状 ⇒ valid', () => {
    expect(classify(JSON.stringify({ privacyConsentAccepted: true, analyticsEnabled: false }))).toBe(
      'valid',
    );
  });

  it('⚠️ 空对象 `{}` ⇒ invalid（writer 清空 override 时删文件，从不落 `{}`）', () => {
    expect(classify('{}')).toBe('invalid');
  });

  it('⚠️ 已知字段存在却不是 boolean ⇒ invalid', () => {
    expect(classify(JSON.stringify({ privacyConsentAccepted: 'yes' }))).toBe('invalid');
    expect(classify(JSON.stringify({ analyticsEnabled: 1 }))).toBe('invalid');
    expect(classify(JSON.stringify({ legacyConsentMigrationClosed: null }))).toBe('invalid');
  });

  it('坏 JSON / 非对象 / 数组 ⇒ invalid', () => {
    expect(classify('{ not json')).toBe('invalid');
    expect(classify('"str"')).toBe('invalid');
    expect(classify('[]')).toBe('invalid');
    expect(classify('null')).toBe('invalid');
  });

  it('含未知键但已知字段合法（前向兼容）⇒ valid', () => {
    expect(classify(JSON.stringify({ privacyConsentAccepted: true, futureKey: 1 }))).toBe('valid');
    expect(classify(JSON.stringify({ futureKey: 1 }))).toBe('valid');
  });
});

describe('探针在成功写入后刷新（不卡在 invalid）', () => {
  it('损坏文件 ⇒ 不可读；acceptPrivacyConsent 之后 ⇒ 可读', async () => {
    fs.writeFileSync(settingsFile(), 'not-json-corrupt{{');
    const store = await importStore();
    expect(store.isAnalyticsConsentRecordReadable()).toBe(false);

    store.acceptPrivacyConsent();
    expect(store.isAnalyticsConsentRecordReadable()).toBe(true);
    expect(store.readAnalyticsSettings().privacyConsentAccepted).toBe(true);
  });

  it('空对象 {} ⇒ 不可读；setAnalyticsEnabled 之后 ⇒ 可读', async () => {
    fs.writeFileSync(settingsFile(), '{}');
    const store = await importStore();
    expect(store.isAnalyticsConsentRecordReadable()).toBe(false);

    store.setAnalyticsEnabled(false);
    expect(store.isAnalyticsConsentRecordReadable()).toBe(true);
  });
});

it('keeps the original opt-out through attached startup, consent and a retired window write', async () => {
  const original = userDataDir;
  const appDataDir = fs.realpathSync.native(original);
  const profileDir = path.join(appDataDir, 'Cindy');
  fs.mkdirSync(profileDir);
  const businessFile = path.join(profileDir, 'analytics-settings.json');
  fs.writeFileSync(businessFile, JSON.stringify({ privacyConsentAccepted: false, analyticsEnabled: false }));
  const store = await importStore();
  const core = await import('../attachedClientDataCore.js');
  const layout = core.prepareAttachedClientDataDir({
    appDataDir, profileDir, region: 'global', platform: 'darwin', sameDirectoryCutover: true,
  })!;
  try {
    core.applyAttachedClientElectronPaths({ setPath(name, value) { if (name === 'userData') userDataDir = value; } }, layout);
    expect(store.readAnalyticsSettings().analyticsEnabled).toBe(false);
    expect(store.migrateExistingLoginAsConsented(false)).toBe(false);
    expect(store.acceptPrivacyConsent()).toMatchObject({ analyticsEnabled: false, privacyConsentAccepted: true });
    expect(store.migrateExistingLoginAsConsented(true)).toBe(false);
    expect(store.isAnalyticsAllowed()).toBe(false);
    expect(await store.readAnalyticsConsentFromDisk()).toBe(true);
    expect(store.readCompanyTokenReportingPreference()).toBe(false);
    const saved = fs.readFileSync(businessFile, 'utf8');
    expect(JSON.parse(saved)).toMatchObject({ analyticsEnabled: false, privacyConsentAccepted: true });
    let live = true;
    const late = store.applyHandedOffSetting('enable', () => { if (!live) throw new Error('retired'); });
    live = false;
    await expect(late).rejects.toThrow('retired');
    expect(fs.readFileSync(businessFile, 'utf8')).toBe(saved);
    expect(fs.existsSync(settingsFile())).toBe(false);
    const moved = path.join(appDataDir, 'previous');
    fs.renameSync(profileDir, moved);
    fs.mkdirSync(profileDir);
    expect(() => store.setAnalyticsEnabled(true)).toThrow();
    expect(fs.existsSync(businessFile)).toBe(false);
    core.resetAttachedClientDataForTest();
    userDataDir = moved;
    const reopened = await importStore();
    expect(reopened.isAnalyticsAllowed()).toBe(false);
    expect(reopened.readAnalyticsSettings().privacyConsentAccepted).toBe(true);
  } finally {
    core.resetAttachedClientDataForTest();
    userDataDir = original;
  }
});
