import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { GHOST_OFFICIAL_ID_PREFIX } from '../../../shared/ghost';
import i18n, { SUPPORTED_LOCALES } from '../../i18n';
import { ghostInstallErrorKey, pluginRestartRequiredKey } from '../installErrorKey';

beforeAll(async () => {
  await i18n.loadLanguages([...SUPPORTED_LOCALES]);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ghostInstallErrorKey', () => {
  it('distinguishes a restart-required plugin from a retryable update failure', () => {
    expect(ghostInstallErrorKey('GHOST_RESTART_REQUIRED')).toBe('settings.ghosts.errors.restartRequired');
    expect(ghostInstallErrorKey(undefined)).toBe('settings.ghosts.errors.generic');
  });

  it('tells a window attached to the background service to restart the computer, not the window', () => {
    vi.stubGlobal('electronAPI', { hostClientMode: true });
    expect(ghostInstallErrorKey('GHOST_RESTART_REQUIRED')).toBe('settings.ghosts.errors.restartRequiredHost');
    expect(pluginRestartRequiredKey()).toBe('settings.ghosts.errors.restartRequiredHost');
    vi.stubGlobal('electronAPI', { hostClientMode: false });
    expect(pluginRestartRequiredKey()).toBe('settings.ghosts.errors.restartRequired');
    for (const locale of SUPPORTED_LOCALES) {
      const text = i18n.getFixedT(locale)('settings.ghosts.errors.restartRequiredHost');
      expect(text, locale).not.toBe('settings.ghosts.errors.restartRequiredHost');
      expect(text, locale).not.toBe(i18n.getFixedT(locale)('settings.ghosts.errors.restartRequired'));
    }
  });

  it('asks a window on a desktop-started background service to restart that service instead of the computer', () => {
    vi.stubGlobal('electronAPI', { hostClientMode: true, hostServiceRestart: { restart: vi.fn(), reopen: vi.fn() } });
    expect(ghostInstallErrorKey('GHOST_RESTART_REQUIRED')).toBe('settings.ghosts.errors.restartRequiredHostService');
    expect(pluginRestartRequiredKey()).toBe('settings.ghosts.errors.restartRequiredHostService');
    for (const locale of SUPPORTED_LOCALES) {
      const t = i18n.getFixedT(locale);
      const text = t('settings.ghosts.errors.restartRequiredHostService');
      expect(text, locale).not.toBe('settings.ghosts.errors.restartRequiredHostService');
      expect(text, locale).not.toBe(t('settings.ghosts.errors.restartRequiredHost'));
    }
  });

  it('distinguishes a valid plugin that needs a newer Host from an invalid package', () => {
    expect(ghostInstallErrorKey('GHOST_HOST_UNSUPPORTED')).toBe(
      'settings.ghosts.errors.hostUnsupported',
    );
    expect(ghostInstallErrorKey('GHOST_FILE_INVALID')).toBe('settings.ghosts.errors.fileInvalid');
    expect(ghostInstallErrorKey('PRECONDITION_FAILED')).toBe(
      'settings.ghosts.errors.generic',
    );
  });

  it('maps Broker authorization failures without changing generic invalid-file copy', () => {
    expect(ghostInstallErrorKey('GHOST_BROKER_MANUAL_INSTALL_NOT_AUTHORIZED')).toBe(
      'settings.ghosts.errors.brokerManualInstallNotAuthorized',
    );
    expect(ghostInstallErrorKey('GHOST_BROKER_REDIRECT_PORT_REQUIRED')).toBe(
      'settings.ghosts.errors.brokerRedirectPortRequired',
    );
    expect(ghostInstallErrorKey('GHOST_FILE_INVALID')).toBe('settings.ghosts.errors.fileInvalid');
  });

  it.each(['zh-CN', 'en', 'ja', 'ko', 'zh-TW'])(
    'keeps the local-install Broker authorization reason actionable in %s',
    (locale) => {
      const message = i18n
        .getFixedT(locale)(ghostInstallErrorKey('GHOST_BROKER_MANUAL_INSTALL_NOT_AUTHORIZED'))
        .toString();
      expect(message).not.toContain('ghost_forge_pack');
      expect(message).not.toBe(i18n.getFixedT(locale)('settings.ghosts.errors.fileInvalid'));
    },
  );

  it.each(['zh-CN', 'en', 'ja', 'ko', 'zh-TW'])(
    'keeps the missing redirectPort admission error distinct and actionable in %s',
    (locale) => {
      const message = i18n
        .getFixedT(locale)(ghostInstallErrorKey('GHOST_BROKER_REDIRECT_PORT_REQUIRED'))
        .toString();
      expect(message).toContain('redirectPort');
      expect(message).not.toBe(i18n.getFixedT(locale)('settings.ghosts.errors.fileInvalid'));
    },
  );

  it.each(['zh-CN', 'en', 'ja', 'ko', 'zh-TW'])(
    'renders the complete reserved-prefix authority in the %s install error',
    (locale) => {
      const key = ghostInstallErrorKey('GHOST_ID_RESERVED');
      const rawMessage = i18n.getResource(locale, 'common', key);
      const message = i18n.getFixedT(locale)(key).toString();

      expect(rawMessage).toEqual(expect.any(String));
      expect(rawMessage).toContain('{{reservedGhostIdPrefixes}}');
      expect(message).toContain(GHOST_OFFICIAL_ID_PREFIX);
      expect(message).not.toContain('{{reservedGhostIdPrefixes}}');
    },
  );

  it.each(['zh-CN', 'en', 'ja', 'ko', 'zh-TW'])(
    'renders the complete reserved-prefix authority in the %s marketplace guide',
    (locale) => {
      const key = 'settings.ghosts.market.sources.guide.rulesBody';
      const rawMessage = i18n.getResource(locale, 'common', key);
      const message = i18n.getFixedT(locale)(key).toString();

      expect(rawMessage).toEqual(expect.any(String));
      expect(rawMessage).toContain('{{reservedGhostIdPrefixes}}');
      expect(message).toContain(GHOST_OFFICIAL_ID_PREFIX);
      expect(message).not.toContain('{{reservedGhostIdPrefixes}}');
    },
  );

  it.each([
    { locale: 'zh-CN', fragments: ['拖入', '选择文件', '自定义插件市场'] },
    {
      locale: 'en',
      fragments: [
        'dragging in a package',
        'choosing a file',
        'custom plugin marketplace',
      ],
    },
    {
      locale: 'ja',
      fragments: ['ドラッグ', 'ファイル選択', 'カスタムプラグインマーケット'],
    },
    {
      locale: 'ko',
      fragments: ['끌어다 놓기', '파일 선택', '사용자 지정 플러그인 마켓'],
    },
    {
      locale: 'zh-TW',
      fragments: ['拖入', '選取檔案', '自訂插件市場'],
    },
  ])('keeps all three user install channels in the $locale marketplace guide', ({ locale, fragments }) => {
    const rawMessage = i18n.getResource(
      locale,
      'common',
      'settings.ghosts.market.sources.guide.rulesBody',
    );

    expect(rawMessage).toEqual(expect.any(String));
    for (const fragment of fragments) expect(rawMessage).toContain(fragment);
    expect(rawMessage).not.toContain('ghost_forge_pack');
  });

  it.each([
    {
      locale: 'zh-CN',
      fragment: 'id 使用官方保留前缀（{{reservedGhostIdPrefixes}}）',
    },
    {
      locale: 'zh-TW',
      fragment: 'id 使用官方保留字首（{{reservedGhostIdPrefixes}}）',
    },
  ])('puts the reserved-prefix category before its id list in $locale', ({ locale, fragment }) => {
    const rawMessage = i18n.getResource(
      locale,
      'common',
      'settings.ghosts.market.sources.guide.rulesBody',
    );

    expect(rawMessage).toContain(fragment);
  });
});
