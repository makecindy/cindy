import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  platform: { OS: 'android' },
  alert: vi.fn(),
  openURL: vi.fn(async () => undefined),
  start: vi.fn(() => true),
  forced: vi.fn(),
  playInstall: vi.fn(() => false),
}));
vi.mock('react-native', () => ({ Alert: { alert: mocks.alert }, Linking: { openURL: mocks.openURL }, Platform: mocks.platform }));
vi.mock('expo-application', () => ({ applicationId: 'com.xd.cindy' }));
vi.mock('expo-updates', () => ({}));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key, language: 'zh-CN' } }));
vi.mock('@/config/env', () => ({
  APP_BINARY_VERSION: '1.0.0',
  DESKTOP_PACKAGE_VERSION: '0.1.159',
  ENDPOINT_MANIFEST_BASE_URL: '',
  IS_OTA_SELFHOST: true,
  IS_TESTFLIGHT_BUILD: false,
  REVIEW_MODE: false,
}));
vi.mock('./androidInstaller', () => ({ androidInstaller: { start: mocks.start } }));
vi.mock('./androidInstallSource', () => ({ isGooglePlayInstallation: mocks.playInstall }));
vi.mock('./forcedUpdateStore', () => ({ enterForcedUpdate: mocks.forced }));
vi.mock('./canaryChannelStore', () => ({ resolveUpdateChannelForDevice: () => 'release' }));
import { mobileUpdateNoticeStore } from './mobileUpdateNoticeStore';
import { downloadAndroidBundleUpdate, openBundleInstall, promptBundleUpdate } from './useBundleUpdatePrompt';
const target = { version: '1.2.3', runtimeVersion: 'new', installUrl: 'https://updates.example.invalid/app.apk', itmsUrl: '' };
beforeEach(() => {
  vi.clearAllMocks();
  mobileUpdateNoticeStore.resetForTest();
  mocks.platform.OS = 'android';
  mocks.start.mockReturnValue(true);
  mocks.playInstall.mockReturnValue(false);
});

describe('shared bundle install routing', () => {
  // Unit: startup/resume must select silent Wi-Fi downloading, while manual
  // discovery and unsupported resume paths keep their existing presentation.
  it('automatic discovery starts a silent Wi-Fi download without an alert', () => {
    promptBundleUpdate({ needsUpdate: true, forced: false, target }, true);
    expect(mocks.start).toHaveBeenCalledWith(
      { version: target.version, installUrl: target.installUrl },
      { confirm: true, automatic: true },
    );
    expect(mocks.alert).not.toHaveBeenCalled();
  });
  it('resume discovery on an older binary stays quiet instead of showing a browser prompt', () => {
    mocks.start.mockReturnValue(false);
    downloadAndroidBundleUpdate({ needsUpdate: true, forced: false, target });
    expect(mocks.alert).not.toHaveBeenCalled();
    expect(mocks.openURL).not.toHaveBeenCalled();
  });
  it('ordinary updates open the in-app card directly and wait there for the user to confirm', () => {
    promptBundleUpdate({ needsUpdate: true, forced: false, target: { ...target, releaseNotes: '  Faster sync\n' } });
    expect(mocks.alert).not.toHaveBeenCalled();
    expect(mocks.start).toHaveBeenCalledWith(
      { version: target.version, installUrl: target.installUrl, releaseNotes: 'Faster sync' },
      { confirm: true },
    );
    expect(mocks.openURL).not.toHaveBeenCalled();
  });
  it('the forced gate button is itself the confirmation', () => {
    openBundleInstall(target);
    expect(mocks.start).toHaveBeenCalledWith({ version: target.version, installUrl: target.installUrl }, { confirm: false });
  });
  it('older Android binaries open the unified update sheet and keep browser download fallback', () => {
    mocks.start.mockReturnValue(false);
    promptBundleUpdate({ needsUpdate: true, forced: false, target });
    const entry = mobileUpdateNoticeStore.getSnapshot().entry;
    expect(entry?.mode).toBe('bundle-update');
    expect(entry?.mode === 'bundle-update' && entry.isAppStore).toBe(false);
    mobileUpdateNoticeStore.confirmPrimary();
    expect(mocks.openURL).toHaveBeenCalledWith(target.installUrl);
  });
  it('iOS App Store builds open the unified update sheet with App Store CTA', () => {
    mocks.platform.OS = 'ios';
    const iosTarget = {
      version: '0.1.48',
      runtimeVersion: 'new',
      installUrl: 'https://apps.apple.com/app/id6788711632',
      itmsUrl: 'itms-apps://itunes.apple.com/app/id6788711632',
    };
    promptBundleUpdate({ needsUpdate: true, forced: false, target: iosTarget });
    const entry = mobileUpdateNoticeStore.getSnapshot().entry;
    expect(entry?.mode).toBe('bundle-update');
    expect(entry?.mode === 'bundle-update' && entry.isAppStore).toBe(true);
    mobileUpdateNoticeStore.confirmPrimary();
    expect(mocks.openURL).toHaveBeenCalledWith(iosTarget.itmsUrl);
  });
  it('strong updates retain the blocking gate and never begin installation without a click', () => {
    promptBundleUpdate({ needsUpdate: true, forced: true, target });
    expect(mocks.forced).toHaveBeenCalledWith(target);
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.alert).not.toHaveBeenCalled();
  });
  it('older Android binaries fall back to the existing download URL', () => {
    mocks.start.mockReturnValue(false);
    openBundleInstall(target);
    expect(mocks.openURL).toHaveBeenCalledWith(target.installUrl);
  });
  it('Google Play installs open their store listing without downloading the website APK', async () => {
    mocks.playInstall.mockReturnValue(true);
    openBundleInstall(target);
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.openURL).toHaveBeenCalledWith('market://details?id=com.xd.cindy');
  });
  it('Google Play listing falls back to its HTTPS page when the market scheme fails', async () => {
    mocks.playInstall.mockReturnValue(true);
    mocks.openURL.mockRejectedValueOnce(new Error('No market handler'));
    openBundleInstall(target);
    await vi.waitFor(() => expect(mocks.openURL).toHaveBeenCalledWith('https://play.google.com/store/apps/details?id=com.xd.cindy'));
    expect(mocks.start).not.toHaveBeenCalled();
  });
  it('iOS continues to use its original installation scheme', () => {
    mocks.platform.OS = 'ios';
    openBundleInstall({ ...target, itmsUrl: 'itms-services://?action=download-manifest' });
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.openURL).toHaveBeenCalledWith('itms-services://?action=download-manifest');
  });
});
