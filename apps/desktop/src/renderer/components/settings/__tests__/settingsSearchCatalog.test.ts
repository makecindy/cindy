import { describe, expect, it } from 'vitest';
import { createInstance, type TFunction } from 'i18next';
import { TAB_IDS, TAB_LABEL_KEY } from '@/lib/tabLabels';
import zhCN from '../../../i18n/locales/zh-CN/common.json';
import en from '../../../i18n/locales/en/common.json';
import { mergeCloudStrings } from '../../../i18n/cloudStrings';
import { SELECTABLE_WALLPAPER_IDS } from '../../../../shared/appearanceSettings';
import { AGENT_ISLAND_SOUND_EVENTS, AGENT_ISLAND_SOUND_OPTIONS } from '../../../../shared/agentIsland';

import {
  buildSettingsSearchDocuments,
  isLegacyAppearanceDeepLink,
  isLegacyModelSettingsDeepLink,
  normalizeSettingsSearchText,
  resolveSettingsSearchTarget,
  searchSettings,
  validateSettingsSearchCatalog,
  SETTINGS_SEARCH_ENTRIES,
  SETTINGS_SEARCH_MODULES,
} from '../settingsSearchCatalog';

const translations: Record<string, string> = {
  'settings.sections.appearance': 'Appearance',
  'settings.sections.language': 'Language',
  'settings.sections.user': 'User',
  'settings.tabs.general': 'General',
  'settings.tabs.appearance': 'Appearance',
  'settings.tabs.personalization': 'Personalization',
  'settings.wechatBot.title': '个人微信',
  'settings.wecomBot.title': '企业微信智能机器人',
  'settings.dingtalkBot.title': '钉钉机器人',
  'settings.imBot.groups.personal': '个人',
};

const t = ((key: string) => translations[key] ?? key) as unknown as TFunction;

const searchI18n = createInstance();
await searchI18n.init({ lng: 'zh-CN', fallbackLng: 'en', resources: {
  'zh-CN': { translation: zhCN }, en: { translation: en },
} });
const searchContext = { platform: 'win32', region: 'cn', mode: 'cloud', membershipKind: 'personal',
  voiceInput: { serviceMode: 'byok', asrProvider: 'custom-realtime-asr' },
} as const;

describe('settings discoverability regressions', () => {
  it('routes companion searches to the model panel and read-only permission guide on macOS', () => {
    for (const mode of ['cloud', 'local'] as const) {
      const documents = buildSettingsSearchDocuments(searchI18n.t, SETTINGS_SEARCH_ENTRIES.map(entry => entry.tab), {
        ...searchContext, platform: 'darwin', mode,
      });
      for (const query of ['模型链', '伙伴模型链']) {
        const result = searchSettings(documents, query)[0];
        expect(result?.entry.id).toBe('modelGroups.buddies');
        expect(resolveSettingsSearchTarget('model-groups', query)).toBe('settings-model-groups-buddies');
      }
      const permissions = searchSettings(documents, '伙伴权限');
      expect(permissions[0]?.entry.id).toBe('general.botPermissions');
      expect(resolveSettingsSearchTarget('general', 'general.botPermissions')).toBe('settings-bot-permissions');
      expect(searchSettings(documents, '新任务默认权限')[0]?.entry.id).toBe('general.newChatPermission');
    }
  });

  it('only indexes the official WeCom card for a cloud account with a visible card', () => {
    for (const mode of ['cloud', 'local', 'signed-out'] as const) {
      for (const officialWecomVisible of [undefined, false, true]) {
        const documents = buildSettingsSearchDocuments(searchI18n.t, ['im-bot'], {
          ...searchContext, mode, officialWecomVisible,
        });
        const results = searchSettings(documents, '企业微信组织');
        if (mode === 'cloud' && officialWecomVisible) {
          expect(results.map(({ entry }) => entry.targetId)).toEqual(['cindy-im-wecom']);
        } else {
          expect(results).toEqual([]);
        }
        expect(searchSettings(documents, '企业微信').map(({ entry }) => entry.id)).toContain('imBot.wecom');
      }
    }
  });
  it('only indexes the official DingTalk card for a cloud account with a visible card', () => {
    for (const mode of ['cloud', 'local', 'signed-out'] as const) {
      for (const officialDingtalkVisible of [undefined, false, true]) {
        const documents = buildSettingsSearchDocuments(searchI18n.t, ['im-bot'], {
          ...searchContext, mode, officialDingtalkVisible,
        });
        const results = searchSettings(documents, '钉钉组织');
        if (mode === 'cloud' && officialDingtalkVisible) {
          expect(results.map(({ entry }) => entry.targetId)).toEqual(['cindy-im-dingtalk']);
        } else {
          expect(results).toEqual([]);
        }
      }
    }
  });
  it('only indexes the official TapTap card for a cloud account with a visible card', () => {
    for (const mode of ['cloud', 'local', 'signed-out'] as const) {
      for (const officialTaptapVisible of [undefined, false, true]) {
        const documents = buildSettingsSearchDocuments(searchI18n.t, ['im-bot'], {
          ...searchContext, mode, officialTaptapVisible,
        });
        for (const query of ['TapTap 论坛', 'taptap']) {
          const targets = searchSettings(documents, query).map(({ entry }) => entry.targetId);
          if (mode === 'cloud' && officialTaptapVisible) expect(targets, query).toContain('cindy-im-taptap');
          else expect(targets, query).not.toContain('cindy-im-taptap');
        }
      }
    }
  });
  it.each(['linux', 'darwin'])('indexes the privacy screen description shown on %s', (platform) => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, ['general'], { ...searchContext, platform });
    const found = (key: string, lng: string) =>
      searchSettings(documents, searchI18n.t(key, { lng }))
        .some(({ entry }) => entry.id === 'settings.windowBehavior.awayGuard.label');
    for (const lng of ['zh-CN', 'en']) {
      expect(found('settings.windowBehavior.awayGuard.hint', lng)).toBe(platform === 'darwin');
      expect(found('settings.windowBehavior.awayGuard.hintLinux', lng)).toBe(platform === 'linux');
    }
  });
  it('finds the Google auxiliary compatibility explanation before opening settings', () => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, searchContext);
    for (const lng of ['zh-CN', 'en']) {
      const query = searchI18n.t('settings.auxiliaryModels.compatibilityHint', { lng });
      expect(searchSettings(documents, query).find(({ entry }) => entry.id === 'settings.auxiliaryModels.title')?.entry)
        .toMatchObject({ tab: 'model-groups', targetId: 'settings-search-target-personalization-auxiliary-models' });
    }
  });
  it('finds route exceptions by time of day and off-peak pricing before opening a route', () => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, searchContext);
    for (const query of [
      searchI18n.t('modelGroups.settings.exceptions.kindHours'),
      searchI18n.t('modelGroups.settings.exceptions.kindHours', { lng: 'en' }),
      '按时间段选择模型', '分时定价', 'off-peak pricing', 'time-based routing',
    ]) {
      expect(searchSettings(documents, query)[0]?.entry, query)
        .toMatchObject({ id: 'modelGroups.routes', tab: 'model-groups', targetId: 'settings-model-groups-routes' });
    }
  });
  it('finds connection key replacement by its localized sync title before opening settings', () => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, searchContext);
    for (const lng of ['zh-CN', 'en']) {
      const query = searchI18n.t('settings.providers.custom.keySync.title', { lng });
      expect(searchSettings(documents, query).find(({ entry }) => entry.id === 'providers.connectionKeys')?.entry)
        .toMatchObject({ tab: 'providers', targetId: 'settings-panel-providers' });
    }
  });
  it('advertises the task editor only on local macOS', () => {
    const idsFor = (platform: string, hostClientMode?: boolean) => new Set(
      buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, { ...searchContext, platform, hostClientMode })
        .map(({ entry }) => entry.id),
    );

    expect(idsFor('darwin').has('general.taskEditor')).toBe(true);
    expect(idsFor('darwin', true).has('general.taskEditor')).toBe(false);
    expect(idsFor('win32').has('general.taskEditor')).toBe(false);
  });
  it('finds Add Provider from the localized first-use Pi notice before opening the dialog', () => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, searchContext);
    for (const lng of ['zh-CN', 'en']) {
      const query = searchI18n.t('settings.providers.connection.piOnlyHint', { lng }).split(/[。.]/)[0]!;
      expect(searchSettings(documents, query).find(({ entry }) => entry.id === 'settings.providers.addProvider')?.entry)
        .toMatchObject({ tab: 'providers', targetId: 'settings-search-settings-providers-addProvider' });
    }
  });
  it('finds the local API import entry by its titles and source app names before mounting settings', () => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, searchContext);
    for (const query of [
      searchI18n.t('settings.providers.import.local.title'),
      searchI18n.t('settings.providers.import.local.title', { lng: 'en' }),
      'Alma', 'CC Switch', 'OpenCode',
    ]) {
      const result = searchSettings(documents, query).find(({ entry }) => entry.id === 'providers.localImport');
      expect(result?.entry, query).toMatchObject({ tab: 'providers', targetId: 'settings-provider-local-import' });
    }
  });
  it('does not advertise custom-only auxiliary slot explanations', () => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, searchContext);
    for (const slot of ['preferred', 'fallback1', 'fallback2']) {
      const query = searchI18n.t('settings.auxiliaryModels.' + slot + '.description');
      expect(searchSettings(documents, query).map(({ entry }) => entry.id))
        .not.toContain('settings.auxiliaryModels.' + slot + '.label');
    }
  });
  it('finds storage rows by their visible descriptions', () => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, searchContext);
    for (const lng of ['zh-CN', 'en']) {
      for (const field of ['cleanup', 'reconcile', 'dbSlimming', 'dbSizeWarningThreshold', 'dbSizeWarningDisable']) {
        const query = searchI18n.t(`settings.about.storage.${field}Description`, { lng });
        expect(searchSettings(documents, query).some(({ entry }) => entry.id === `settings.about.storage.${field}Label`), query).toBe(true);
      }
    }
  });
  it.each([undefined, { supported: false, enrolled: false }, { supported: true, enrolled: false }, { supported: true, enrolled: true }])(
    'indexes only rendered speaker-filter text for %j', (speakerFilter) => {
      for (const platform of ['darwin', 'win32', 'linux'] as const) {
        const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, { ...searchContext, platform, speakerFilter });
        for (const lng of ['zh-CN', 'en']) {
          for (const [key, visible] of [
            ['hint', speakerFilter?.supported !== false],
            ['unsupported', speakerFilter?.supported === false],
            ...['strictness.label', 'strictness.hint', 'strictness.options.relaxed', 'strictness.options.standard', 'strictness.options.strict']
              .map((key) => [key, speakerFilter?.supported === true && speakerFilter.enrolled] as const),
          ] as const) {
            const query = searchI18n.t(`settings.voiceInput.speakerFilter.${key}`, { lng });
            expect(searchSettings(documents, query).some(({ entry }) => entry.id === 'settings.voiceInput.speakerFilter.label'), `${platform}:${query}`).toBe(visible);
          }
        }
      }
    },
  );
  it('finds browser settings by each backend description', () => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, searchContext);
    for (const lng of ['zh-CN', 'en']) {
      for (const backend of ['rsbWebview', 'external', 'userBrowser']) {
        const query = searchI18n.t(`settings.computerUse.browserBackend.${backend}.description`, { lng });
        expect(searchSettings(documents, query).some(({ entry }) => entry.id === 'computerUse.browserTarget'), query).toBe(true);
      }
    }
    expect(searchSettings(documents, 'with your existing sign-ins').some(({ entry }) => entry.id === 'computerUse.browserTarget')).toBe(true);
  });
  it('finds the Browser automation switch by its scope hints', () => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, searchContext);
    for (const lng of ['zh-CN', 'en']) {
      for (const hint of ['userDefaultScopeHint', 'userDefaultToggleHint', 'toggleHint']) {
        const query = searchI18n.t(`settings.computerUse.browser.${hint}`, { lng });
        const result = searchSettings(documents, query).find(
          ({ entry }) => entry.id === 'settings.computerUse.browser.title',
        );
        expect(result?.entry, query).toMatchObject({
          tab: 'computer-use',
          targetId: 'settings-search-settings-computerUse-browser-title',
        });
      }
    }
  });
  it('finds the computer automation switch by its session sync hint', () => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, searchContext);
    for (const lng of ['zh-CN', 'en']) {
      const query = searchI18n.t('settings.computerUse.directControl.toggleHint', { lng });
      const result = searchSettings(documents, query).find(
        ({ entry }) => entry.id === 'settings.computerUse.directControl.title',
      );
      expect(result?.entry, query).toMatchObject({
        tab: 'computer-use',
        targetId: 'settings-search-settings-computerUse-directControl-title',
      });
    }
  });
  it('finds the wallpaper picker by each selectable wallpaper name', () => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, searchContext);
    for (const lng of ['zh-CN', 'en']) {
      for (const id of SELECTABLE_WALLPAPER_IDS) {
        const query = searchI18n.t(`settings.appearance.wallpaper.options.${id}`, { lng });
        expect(searchSettings(documents, query).some(({ entry }) => entry.id === 'settings.appearance.wallpaper.title'), query).toBe(true);
      }
    }
  });
  it.each([
    { supported: false, enabled: true, soundEnabled: true },
    { supported: true, enabled: false, soundEnabled: true },
    { supported: true, enabled: true, soundEnabled: false },
    { supported: true, enabled: true, soundEnabled: true },
  ])('indexes sound row labels only when mounted: %j', (agentIsland) => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, { ...searchContext, platform: 'darwin', agentIsland });
    const visible = agentIsland.supported && agentIsland.enabled && agentIsland.soundEnabled;
    for (const lng of ['zh-CN', 'en']) {
      for (const key of [
        ...AGENT_ISLAND_SOUND_EVENTS.map((event) => `soundEvents.${event}`),
        ...AGENT_ISLAND_SOUND_OPTIONS.map((option) => `soundOptions.${option}`),
      ]) {
        const query = searchI18n.t(`settings.agentIsland.${key}`, { lng });
        expect(searchSettings(documents, query).some(({ entry }) => entry.id === 'settings.agentIsland.soundLabel'), query).toBe(visible);
      }
    }
  });
  it('keeps shared island settings searchable with only the Live Activity on', () => {
    const agentIsland = { supported: true, enabled: false, soundEnabled: true, liveActivitySupported: true, liveActivity: true };
    const ids = new Set(buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, { ...searchContext, platform: 'darwin', agentIsland })
      .map(({ entry }) => entry.id));
    expect(['settings.agentIsland.skinLabel', 'settings.agentIsland.soundLabel'].every((id) => ids.has(id))).toBe(true);
    expect(['settings.agentIsland.displayLabel', 'settings.agentIsland.subtleRemindersLabel'].some((id) => ids.has(id))).toBe(false);
  });
  it.each([false, true])('filters wallpaper motion labels with selector visible=%s', (wallpaperMotionAvailable) => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, { ...searchContext, wallpaperMotionAvailable });
    for (const lng of ['zh-CN', 'en']) {
      for (const option of ['motionStatic', 'motionDynamic']) {
        const results = searchSettings(documents, searchI18n.t(`settings.appearance.wallpaper.${option}`, { lng }));
        expect(results.some(({ entry }) => entry.id === 'settings.appearance.wallpaper.customChoose')).toBe(option === 'motionDynamic' || wallpaperMotionAvailable);
      }
    }
    expect(documents.some(({ entry }) => entry.id === 'settings.appearance.wallpaper.customChoose')).toBe(true);
    for (const lng of ['zh-CN', 'en']) {
      for (const key of ['visibilityLabel', 'visibilityHint', 'blurLabel', 'blurHint']) {
        const query = searchI18n.t(`settings.appearance.wallpaper.${key}`, { lng });
        const results = searchSettings(documents, query);
        expect(results.some(({ entry }) => entry.id === 'settings.appearance.wallpaper.customChoose'), query).toBe(true);
      }
    }
  });
  it.each(['en', 'zh-CN', 'zh-TW', 'system', 'zh-Hans-x-lzh', 'zh-Hant-x-lzh'])(
    'finds classical controls only when mounted for %s', (locale) => {
      const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, { ...searchContext, locale });
      expect(searchSettings(documents, '唐诗').some(({ entry }) => entry.id === 'general.classicalLanguage')).toBe(locale.endsWith('-x-lzh'));
      for (const lng of ['zh-CN', 'en']) {
        const matches = searchSettings(documents, searchI18n.t('settings.language.classical.label', { lng }));
        expect(matches.some(({ entry }) => entry.id === 'general.classicalLanguage')).toBe(locale.endsWith('-x-lzh'));
        const styles = searchSettings(documents, searchI18n.t('settings.language.classical.styleAriaLabel', { lng }));
        expect(styles.some(({ entry }) => entry.id === 'general.classicalLanguage')).toBe(locale.endsWith('-x-lzh'));
        expect(styles.some(({ entry }) => entry.id === 'general.replyStyle')).toBe(false);
        const language = searchSettings(documents, searchI18n.t('settings.language.options.classical', { lng }));
        expect(language.some(({ entry }) => entry.id === 'general.displayLanguage')).toBe(true);
      }
    },
  );
  it.each([false, true])('filters refinement children with refinementEnabled=%s', (voiceRefinementEnabled) => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, { ...searchContext, voiceRefinementEnabled });
    for (const lng of ['zh-CN', 'en']) {
      const instructionsId = 'settings.voiceInput.refinement.instructions.label';
      const instructionsMatches = searchSettings(documents, searchI18n.t(instructionsId, { lng }));
      expect(instructionsMatches.some(({ entry }) => entry.id === instructionsId)).toBe(voiceRefinementEnabled);

      const dictionaryId = 'settings.voiceInput.refinement.dictionary.label';
      const dictionaryMatches = searchSettings(documents, searchI18n.t(dictionaryId, { lng }));
      expect(dictionaryMatches.some(({ entry }) => entry.id === dictionaryId)).toBe(true);
    }
    expect(documents.some(({ entry }) => entry.id === 'settings.voiceInput.refinement.enabled.label')).toBe(true);
  });

  it.each([
    ['cloud', undefined, false, false],
    ['cloud', { serviceMode: 'cindy', asrProvider: 'custom-realtime-asr' }, false, false],
    ['cloud', { serviceMode: 'byok', asrProvider: 'openai' }, true, false],
    ['cloud', { serviceMode: 'byok', asrProvider: 'custom-realtime-asr' }, true, true],
    ['local', { serviceMode: 'cindy', asrProvider: 'custom-realtime-asr' }, true, true],
    ['local', { serviceMode: 'cindy', asrProvider: 'openai' }, true, false],
  ] as const)('matches mounted ASR fields for %s / %j', (mode, voiceInput, byokVisible, customVisible) => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, { ...searchContext, mode, voiceInput });
    for (const lng of ['zh-CN', 'en']) {
      for (const field of ['protocol', 'websocketUrl', 'model', 'apiKey']) {
        const query = searchI18n.t(`settings.voiceInput.serviceSource.customAsr.${field}.label`, { lng });
        const matches = searchSettings(documents, query);
        const id = `voiceInput.customAsr${field[0].toUpperCase()}${field.slice(1)}`;
        expect(matches.some(({ entry }) => entry.id === id)).toBe(customVisible);
      }
    }
    expect(documents.some(({ entry }) => entry.id === 'voiceInput.asr')).toBe(byokVisible);
    expect(documents.some(({ entry }) => entry.id === 'voiceInput.serviceSource')).toBe(true);
  });

  it.each([
    ['LSP', 'general.lsp'],
    ['Beta', 'general.betaChannel'],
    ['提问导航', 'personalization.messageNavRail'],
    ['语义索引', 'personalization.chatEmbedding'],
    ['静默重试', 'personalization.silentRetry'],
    ['我的浏览器', 'computerUse.browserTarget'],
    ['恢复默认布局', 'appearance.layout'],
    ['对话工作区', 'storage.dialogueDirectory'],
    ['供应商组', 'providers.sharing'],
    ['字体大小', 'settings.appearance.font.uiSize.label'],
    ['自动更新', 'settings.about.autoUpdateLabel'],
    ['开机启动', 'settings.windowBehavior.loginItem.label'],
    ['语音快捷键', 'settings.voiceInput.shortcut.label'],
    ['Ctrl+Enter', 'settings.composer.sendShortcut.label'],
    ['鸿蒙字体', 'settings.appearance.font.uiFamily.label'],
    ['全速', 'settings.agentResource.preset'],
    ['Qwen 实时 ASR', 'voiceInput.customAsrProtocol'],
    ['无需配置任何密钥', 'voiceInput.serviceSource'],
    ['realtime ASR service', 'voiceInput.serviceSource'],
    ['系统默认浏览器', 'settings.linkOpen.web.label'],
  ])('finds %s without opening the page first', (query, id) => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, searchContext);
    expect(searchSettings(documents, query).map(({ entry }) => entry.id)).toContain(id);
  });

  it.each(['linux', 'win32', 'darwin'])('indexes the visible platform descriptions on %s', (platform) => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, { ...searchContext, platform });
    for (const [id, standardKey, linuxKey] of [
      ['settings.about.autoUpdateLabel', 'settings.about.autoUpdateDescription', 'settings.about.linuxUpdateDescription'],
      ['settings.voiceInput.shortcut.label', 'settings.voiceInput.shortcut.hint', 'settings.voiceInput.shortcut.linuxUnsupported'],
    ]) {
      for (const lng of ['zh-CN', 'en']) {
        const visibleKey = platform === 'linux' ? linuxKey : standardKey;
        const hiddenKey = platform === 'linux' ? standardKey : linuxKey;
        expect(searchSettings(documents, searchI18n.t(visibleKey, { lng })).map(({ entry }) => entry.id)).toContain(id);
        expect(searchSettings(documents, searchI18n.t(hiddenKey, { lng })).map(({ entry }) => entry.id)).not.toContain(id);
      }
    }
  });

  it.each([
    { label: 'Linux X11', voiceGlobalShortcutSupported: true, visibleKey: 'settings.voiceInput.shortcut.hint', hiddenKey: 'settings.voiceInput.shortcut.linuxUnsupported' },
    { label: 'Linux Wayland', voiceGlobalShortcutSupported: false, visibleKey: 'settings.voiceInput.shortcut.linuxUnsupported', hiddenKey: 'settings.voiceInput.shortcut.hint' },
  ])('indexes the matching Linux voice shortcut description on $label', ({ voiceGlobalShortcutSupported, visibleKey, hiddenKey }) => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, {
      ...searchContext,
      platform: 'linux',
      voiceGlobalShortcutSupported,
    });
    for (const lng of ['zh-CN', 'en']) {
      expect(searchSettings(documents, searchI18n.t(visibleKey, { lng })).map(({ entry }) => entry.id))
        .toContain('settings.voiceInput.shortcut.label');
      expect(searchSettings(documents, searchI18n.t(hiddenKey, { lng })).map(({ entry }) => entry.id))
        .not.toContain('settings.voiceInput.shortcut.label');
    }
  });

  it('explains the Wayland limitation and X11 fallback in the Linux voice shortcut description', () => {
    const waylandDocs = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, {
      ...searchContext,
      platform: 'linux',
      voiceGlobalShortcutSupported: false,
    });
    const x11Docs = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, {
      ...searchContext,
      platform: 'linux',
      voiceGlobalShortcutSupported: true,
    });

    for (const query of ['Wayland', 'X11', 'Xorg']) {
      expect(searchSettings(waylandDocs, query).map(({ entry }) => entry.id))
        .toContain('settings.voiceInput.shortcut.label');
      expect(searchSettings(x11Docs, query).map(({ entry }) => entry.id))
        .not.toContain('settings.voiceInput.shortcut.label');
    }
    for (const staleQuery of ['Linux 首版', 'first Linux release']) {
      expect(searchSettings(waylandDocs, staleQuery).map(({ entry }) => entry.id))
        .not.toContain('settings.voiceInput.shortcut.label');
    }
  });

  it.each(['linux', 'win32', 'darwin'])('finds only visible close-behavior choices on %s', (platform) => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, { ...searchContext, platform });
    for (const lng of ['zh-CN', 'en']) {
      for (const [option, visibleOn] of [
        ['tray', ['win32']],
        ['minimize', ['linux']],
        ['quit', ['win32', 'linux']],
      ] as const) {
        const query = searchI18n.t(`settings.windowBehavior.closeBehavior.${option}`, { lng });
        const ids = searchSettings(documents, query).map(({ entry }) => entry.id);
        if ((visibleOn as readonly string[]).includes(platform)) expect(ids).toContain('settings.windowBehavior.closeBehavior.label');
        else if (platform !== 'win32') expect(ids).not.toContain('settings.windowBehavior.closeBehavior.label');
      }
    }
  });

  it.each([
    { supported: true, enabled: true },
    { supported: true, enabled: false },
    { supported: false, enabled: true },
    { supported: false, enabled: false },
  ])('finds mascot choices only when their controls are mounted: %j', (agentIsland) => {
    const context = { ...searchContext, platform: 'darwin', agentIsland };
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, context);
    const hiddenDocuments = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS.filter((tab) => tab !== 'agent-island'), context);
    for (const lng of ['zh-CN', 'en']) {
      for (const field of ['name', 'description']) {
        const query = searchI18n.t(`settings.agentIsland.skins.whitesnow.${field}`, { lng });
        const target = searchSettings(documents, query).find(({ entry }) => entry.id === 'settings.agentIsland.skinLabel')?.entry.targetId;
        expect(target).toBe(agentIsland.supported && agentIsland.enabled
          ? 'settings-search-settings-agentIsland-skinLabel' : undefined);
        expect(searchSettings(hiddenDocuments, query).map(({ entry }) => entry.id))
          .not.toContain('settings.agentIsland.skinLabel');
      }
    }
    for (const field of ['subtleRemindersLabel', 'displayLabel', 'soundLabel']) {
      expect(documents.some(({ entry }) => entry.id === `settings.agentIsland.${field}`))
        .toBe(agentIsland.supported && agentIsland.enabled);
    }
    expect(documents.some(({ entry }) => entry.id === 'settings.agentIsland.enableLabel')).toBe(agentIsland.supported);
  });

  it('does not find cloud-only voice options in local mode', () => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, {
      ...searchContext, mode: 'local',
    });
    for (const lng of ['zh-CN', 'en']) {
      const hiddenQuery = searchI18n.t('settings.voiceInput.serviceSource.optionDescriptions.cindy', { lng });
      const visibleQuery = searchI18n.t('settings.voiceInput.serviceSource.optionDescriptions.byok', { lng });
      expect(searchSettings(documents, hiddenQuery).map(({ entry }) => entry.id))
        .not.toContain('voiceInput.serviceSource');
      expect(searchSettings(documents, visibleQuery).map(({ entry }) => entry.id))
        .toContain('voiceInput.serviceSource');
    }
  });

  it.each(['local', 'cloud'] as const)('indexes only the visible voice service hint in %s mode', (mode) => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, { ...searchContext, mode });
    for (const lng of ['zh-CN', 'en']) {
      for (const hint of ['localHint', 'hint']) {
        const query = searchI18n.t(`settings.voiceInput.serviceSource.${hint}`, { lng });
        const result = searchSettings(documents, query).find(({ entry }) => entry.id === 'voiceInput.serviceSource');
        if ((hint === 'localHint') === (mode === 'local')) {
          expect(result?.entry.targetId).toBe('settings-voice-serviceSource');
        } else {
          expect(result).toBeUndefined();
        }
      }
    }
  });

  it('respects platform capabilities and requires every Chinese search word', () => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, {
      ...searchContext, mode: 'local', supportsBetaUpdateChannel: false,
    });
    expect(searchSettings(documents, 'Beta').map(({ entry }) => entry.id)).not.toContain('general.betaChannel');
    expect(searchSettings(documents, '语义索引')).toEqual([]);
    expect(searchSettings(documents, '语音 不存在的设置')).toEqual([]);
    expect(searchSettings(documents, '!!!')).toEqual([]);
  });

  it.each(['win32', 'darwin'])('only finds visible shortcut settings on %s', (platform) => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, { ...searchContext, platform });
    const result = searchSettings(documents, '截图').find(({ entry }) => entry.id === 'shortcuts.region-screenshot');
    expect(result?.entry.targetId).toBe('settings-shortcut-region-screenshot');
    const hiddenQuery = searchI18n.t('settings.shortcuts.items.close-tab-or-window.label');
    expect(searchSettings(documents, hiddenQuery).map(({ entry }) => entry.id))
      .not.toContain('shortcuts.close-tab-or-window');
  });

  it.each([true, false])('gates Linux screenshot search on X11 (%s)', (linuxX11) => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, {
      ...searchContext, platform: 'linux', linuxX11,
    });
    const result = searchSettings(documents, '截图').some(({ entry }) => entry.id === 'shortcuts.region-screenshot');
    expect(result).toBe(linuxX11);
  });

  it.each([
    ['zh-CN', '截屏'],
    ['en', 'screen capture'],
  ])('finds the region screenshot shortcut by its %s alias', (locale, query) => {
    const translate = searchI18n.getFixedT(locale);
    const documents = buildSettingsSearchDocuments(translate, TAB_IDS, { ...searchContext, platform: 'darwin' });
    const results = searchSettings(documents, query).filter(({ entry }) =>
      entry.targetId === 'settings-shortcut-region-screenshot');
    expect(results.map(({ entry }) => entry.id)).toEqual(['shortcuts.region-screenshot']);
  });

  it.each([['win32', 'Ctrl+Enter'], ['darwin', '⌘+Enter']])('keeps the %s shortcut in the search result title', (platform, shortcut) => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, { ...searchContext, platform });
    const result = searchSettings(documents, shortcut).find(({ entry }) => entry.id === 'settings.composer.sendShortcut.label');
    expect(result?.title).toBe(searchI18n.t('settings.composer.sendShortcut.label', { shortcut }));
  });

  it('indexes Wayland portal vs unavailable copy accurately for voice and screenshot shortcuts', () => {
    const portalDocs = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, {
      ...searchContext,
      platform: 'linux',
      linuxX11: false,
      voiceGlobalShortcutSupported: false,
      waylandGlobalShortcuts: { isWayland: true, portalAvailable: true },
    });
    const noPortalDocs = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, {
      ...searchContext,
      platform: 'linux',
      linuxX11: false,
      voiceGlobalShortcutSupported: false,
      waylandGlobalShortcuts: { isWayland: true, portalAvailable: false },
    });
    const hyprlandPortalDocs = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, {
      ...searchContext,
      platform: 'linux',
      linuxX11: false,
      voiceGlobalShortcutSupported: false,
      waylandGlobalShortcuts: { isWayland: true, portalAvailable: true, isHyprland: true },
    });
    const appIdRequiredDocs = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, {
      ...searchContext,
      platform: 'linux',
      linuxX11: false,
      voiceGlobalShortcutSupported: false,
      waylandGlobalShortcuts: {
        isWayland: true,
        portalAvailable: false,
        unavailableReason: 'app-id-required',
      },
    });
    const helperDependencyMissingDocs = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, {
      ...searchContext,
      platform: 'linux',
      linuxX11: false,
      voiceGlobalShortcutSupported: false,
      waylandGlobalShortcuts: {
        isWayland: true,
        portalAvailable: false,
        unavailableReason: 'helper-dependency-missing',
      },
    });

    for (const lng of ['zh-CN', 'en']) {
      expect(
        searchSettings(
          hyprlandPortalDocs,
          searchI18n.t('settings.voiceInput.shortcut.waylandPortalHyprlandAvailable', { lng }),
        ).map(({ entry }) => entry.id),
      ).toContain('settings.voiceInput.shortcut.label');
      expect(
        searchSettings(
          hyprlandPortalDocs,
          searchI18n.t('settings.voiceInput.shortcut.waylandPortalAvailable', { lng }),
        ).map(({ entry }) => entry.id),
      ).not.toContain('settings.voiceInput.shortcut.label');
      expect(
        searchSettings(portalDocs, searchI18n.t('settings.voiceInput.shortcut.waylandPortalAvailable', { lng }))
          .map(({ entry }) => entry.id),
      ).toContain('settings.voiceInput.shortcut.label');
      expect(
        searchSettings(portalDocs, searchI18n.t('settings.voiceInput.shortcut.linuxUnsupported', { lng }))
          .map(({ entry }) => entry.id),
      ).not.toContain('settings.voiceInput.shortcut.label');
      expect(
        searchSettings(portalDocs, searchI18n.t('settings.voiceInput.shortcut.waylandPortalUnavailable', { lng }))
          .map(({ entry }) => entry.id),
      ).not.toContain('settings.voiceInput.shortcut.label');
      expect(
        searchSettings(noPortalDocs, searchI18n.t('settings.voiceInput.shortcut.waylandPortalUnavailable', { lng }))
          .map(({ entry }) => entry.id),
      ).toContain('settings.voiceInput.shortcut.label');
      expect(
        searchSettings(appIdRequiredDocs, searchI18n.t('settings.voiceInput.shortcut.waylandPortalAppIdRequired', { lng }))
          .map(({ entry }) => entry.id),
      ).toContain('settings.voiceInput.shortcut.label');
      expect(
        searchSettings(appIdRequiredDocs, searchI18n.t('settings.voiceInput.shortcut.waylandPortalUnavailable', { lng }))
          .map(({ entry }) => entry.id),
      ).not.toContain('settings.voiceInput.shortcut.label');
      expect(
        searchSettings(
          helperDependencyMissingDocs,
          searchI18n.t('settings.voiceInput.shortcut.waylandPortalHelperDependencyMissing', { lng }),
        ).map(({ entry }) => entry.id),
      ).toContain('settings.voiceInput.shortcut.label');
      expect(
        searchSettings(
          helperDependencyMissingDocs,
          searchI18n.t('settings.voiceInput.shortcut.waylandPortalUnavailable', { lng }),
        ).map(({ entry }) => entry.id),
      ).not.toContain('settings.voiceInput.shortcut.label');
      expect(
        searchSettings(portalDocs, searchI18n.t('settings.shortcuts.waylandScreenshotUnavailable', { lng }))
          .map(({ entry }) => entry.id),
      ).toContain('shortcuts.region-screenshot');
      expect(
        searchSettings(noPortalDocs, searchI18n.t('settings.shortcuts.waylandScreenshotUnavailable', { lng }))
          .map(({ entry }) => entry.id),
      ).toContain('shortcuts.region-screenshot');
      const screenshotDesc = searchI18n
        .t('settings.shortcuts.items.region-screenshot.description', { lng })
        .replace(/\{\{[^}]+\}\}/g, '');
      expect(
        searchSettings(portalDocs, screenshotDesc).map(({ entry }) => entry.id),
      ).not.toContain('shortcuts.region-screenshot');
    }
  });
});

describe('settings search catalog', () => {
  it('finds MCP duplicate choices and resolves their notice anchor', () => {
    const matches = searchSettings(buildSettingsSearchDocuments(t, ['builtin-tools']), 'MCP');
    expect(matches.some(match => match.entry.id === 'mcp.duplicates')).toBe(true);
    expect(resolveSettingsSearchTarget('builtin-tools', 'mcp.duplicates')).toBe('settings-mcp-duplicates');
  });
  it.each([undefined, false, true])('requires affirmative cloud admission for search (%s)', (canAccessCloudInstances) => {
    const documents = buildSettingsSearchDocuments(t, TAB_IDS, {
      region: 'cn', mode: 'cloud', membershipKind: 'org', platform: 'darwin', canAccessCloudInstances,
    });
    expect(documents.some(({ entry }) => entry.id === 'remoteControl.cloudInstances')).toBe(canAccessCloudInstances === true);
  });
  it('normalizes mixed-width and repeated whitespace', () => {
    expect(normalizeSettingsSearchText('  Ａppearance\u00a0  ')).toBe('appearance');
  });

  it('filters documents to the visible settings tabs', () => {
    const documents = buildSettingsSearchDocuments(t, ['general']);

    expect(documents.every(({ entry }) => entry.tab === 'general')).toBe(true);
    expect(documents.map(({ entry }) => entry.id)).toContain('general.language');
    expect(documents.map(({ entry }) => entry.id)).not.toContain('appearance');
    expect(documents.map(({ entry }) => entry.id)).not.toContain('personalization.memory');
  });

  it('ranks exact section matches before broader category matches', () => {
    const documents = buildSettingsSearchDocuments(t, ['general', 'appearance']);
    const matches = searchSettings(documents, 'appearance');

    expect(matches[0]?.entry.id).toBe('appearance');
  });

  it('routes legacy Subagent and auxiliary model deep links to the smart routing page', () => {
    expect(isLegacyModelSettingsDeepLink('personalization', 'personalization.auxiliaryModels')).toBe(true);
    expect(isLegacyModelSettingsDeepLink('personalization', 'personalization.subagents')).toBe(true);
    expect(isLegacyModelSettingsDeepLink('personalization', 'settings.subagentModels.smartRouting.label')).toBe(true);
    expect(isLegacyModelSettingsDeepLink('personalization', 'personalization.userPrompt')).toBe(false);
    expect(resolveSettingsSearchTarget('model-groups', 'personalization.auxiliaryModels')).toBe(
      'settings-search-target-personalization-auxiliary-models',
    );
  });

  it('routes legacy appearance deep links to the Appearance tab', () => {
    expect(isLegacyAppearanceDeepLink(null, 'appearance')).toBe(true);
    expect(isLegacyAppearanceDeepLink('general', 'general.appearance')).toBe(true);
    expect(isLegacyAppearanceDeepLink(null, 'settings.appearance.modeLabel')).toBe(true);
    expect(isLegacyAppearanceDeepLink('personalization', 'streamFade')).toBe(true);
    expect(isLegacyAppearanceDeepLink('personalization', 'personalization.streamFade')).toBe(true);
    expect(resolveSettingsSearchTarget('appearance', 'streamFade')).toBe(
      'settings-search-target-appearance-stream-fade',
    );
  });

  it('resolves legacy concrete anchor ids to the Appearance tab', () => {
    expect(isLegacyAppearanceDeepLink(null, 'settings-search-target-general-appearance')).toBe(true);
    expect(
      isLegacyAppearanceDeepLink('personalization', 'settings-search-target-personalization-stream-fade'),
    ).toBe(true);
    expect(resolveSettingsSearchTarget('appearance', 'settings-search-target-general-appearance')).toBe(
      'settings-panel-appearance',
    );
    expect(
      resolveSettingsSearchTarget('appearance', 'settings-search-target-personalization-stream-fade'),
    ).toBe('settings-search-target-appearance-stream-fade');
  });

  it('keeps sections that still live on General or Personalization in place', () => {
    expect(isLegacyAppearanceDeepLink(null, 'notifications')).toBe(false);
    expect(isLegacyAppearanceDeepLink('personalization', 'memory')).toBe(false);
    expect(isLegacyAppearanceDeepLink(null, null)).toBe(false);
    expect(isLegacyAppearanceDeepLink('remote-control', 'appearance')).toBe(false);
  });

  it('returns no results for an empty or unknown query', () => {
    const documents = buildSettingsSearchDocuments(t, ['general']);

    expect(searchSettings(documents, '   ')).toEqual([]);
    expect(searchSettings(documents, 'does-not-exist')).toEqual([]);
  });

  it('resolves both short and catalog section deep links', () => {
    expect(resolveSettingsSearchTarget('general', 'notifications')).toBe('settings-notifications');
    expect(resolveSettingsSearchTarget('general', 'collaboration')).toBe('settings-collaboration');
    expect(resolveSettingsSearchTarget('general', 'general.language')).toBe(
      'settings-search-target-general-language',
    );
    expect(resolveSettingsSearchTarget('general', 'missing')).toBeNull();
  });

  it('resolves declared aliases in deep links', () => {
    expect(resolveSettingsSearchTarget('im-bot', 'Slack')).toBe('cindy-im-slack');
  });

  it('indexes always-visible personal IM channels', () => {
    const documents = buildSettingsSearchDocuments(t, ['im-bot']);

    expect(searchSettings(documents, '个人微信').map(({ entry }) => entry.id)).toContain(
      'imBot.wechat',
    );
    expect(searchSettings(documents, 'Lark')[0]?.entry.id).toBe('imBot.lark');
  });

  it('finds common aliases and multi-word queries', () => {
    const documents = buildSettingsSearchDocuments(t, ['remote-control']);
    expect(searchSettings(documents, 'SSH 主机')[0]?.entry.id).toBe('remoteControl.ssh');
    expect(searchSettings(documents, 'remote host')[0]?.entry.id).toBe('remoteControl.ssh');
  });

  it('indexes the SSH host restriction only in client mode', () => {
    const client = buildSettingsSearchDocuments(searchI18n.t, ['remote-control'], {
      ...searchContext, hostClientMode: true,
    });
    const standalone = buildSettingsSearchDocuments(searchI18n.t, ['remote-control'], {
      ...searchContext, hostClientMode: false,
    });
    for (const lng of ['zh-CN', 'en']) {
      const hint = searchI18n.t('settings.remote.clientModeHint', { lng });
      expect(searchSettings(client, hint)[0]?.entry.id).toBe('remoteControl.ssh');
      expect(searchSettings(standalone, hint)).toEqual([]);
    }
  });

  it('finds the Windows tray hover card switch by the wording users search for', () => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, searchContext);
    for (const query of ['托盘弹窗', '悬停弹窗', '托盘自动弹出']) {
      expect(
        searchSettings(documents, query).some(({ entry }) => entry.id === 'settings.windowBehavior.trayCard.label'),
        query,
      ).toBe(true);
    }
  });

  it('keeps the declaration catalog complete and unique', () => {
    expect(validateSettingsSearchCatalog()).toEqual([]);
    expect(new Set(SETTINGS_SEARCH_MODULES.map(({ id }) => id)).size).toBe(
      SETTINGS_SEARCH_MODULES.length,
    );
    for (const tab of TAB_IDS) {
      expect(
        SETTINGS_SEARCH_ENTRIES.some(
          (entry) => entry.tab === tab && entry.titleKey === TAB_LABEL_KEY[tab],
        ),
        tab,
      ).toBe(true);
    }
  });

  it('uses real translated text in every supported language', async () => {
    const locales = import.meta.glob<Record<string, unknown>>(
      '../../../i18n/locales/*/common.json',
      { eager: true, import: 'default' },
    );
    const cloud = import.meta.glob<Record<string, unknown>>(
      '../../../i18n/locales/*/cloud.json',
      { eager: true, import: 'default' },
    );
    for (const [path, common] of Object.entries(locales)) {
      const translation = mergeCloudStrings(common, cloud[path.replace(/common\.json$/, 'cloud.json')] ?? {});
      const language = path.split('/').at(-2)!;
      const instance = createInstance();
      await instance.init({
        lng: language,
        resources: { [language]: { translation } },
        fallbackLng: false,
      });
      for (const entry of SETTINGS_SEARCH_ENTRIES) {
        for (const key of [
          entry.titleKey,
          entry.sectionKey,
          entry.descriptionKey,
          ...(entry.keywordKeys ?? []),
          ...(entry.options ?? []).map(({ labelKey }) => labelKey),
        ].filter((key): key is string => Boolean(key))) {
          expect(
            instance.exists(key) && typeof instance.t(key) === 'string',
            language + ': ' + key,
          ).toBe(true);
        }
      }
      const documents = buildSettingsSearchDocuments(instance.t, TAB_IDS, {
        platform: 'win32',
        region: 'global',
        mode: 'cloud',
        membershipKind: 'personal',
        canAccessCloudInstances: true,
        officialWecomVisible: true,
        officialDingtalkVisible: true,
        officialTaptapVisible: true,
      });
      for (const query of ['领取', 'claim']) {
        expect(searchSettings(documents, query).some(
          ({ entry }) => entry.id === 'remoteControl.cloudInstances',
        ), language + ': ' + query).toBe(false);
      }
      for (const document of documents) {
        expect(
          searchSettings(documents, document.title).some(
            ({ entry }) => entry.id === document.entry.id,
          ),
          language + ': ' + document.entry.id,
        ).toBe(true);
      }
    }
  });

  it('uses the same account and platform visibility as settings', () => {
    const context = {
      platform: 'linux',
      region: 'cn',
      mode: 'local',
      membershipKind: null,
    } as const;
    const ids = (override = {}) =>
      buildSettingsSearchDocuments(t, TAB_IDS, { ...context, ...override }).map(
        ({ entry }) => entry.id,
      );
    expect(ids()).not.toContain('remoteControl.devices');
    expect(ids({ mode: 'cloud' })).toContain('remoteControl.devices');
    expect(ids({ mode: 'cloud', membershipKind: 'personal' })).not.toContain('remoteControl.cloudComputer');
    expect(ids({ mode: 'cloud', membershipKind: 'org' })).toContain('remoteControl.cloudComputer');
    for (const region of ['cn', 'dev', 'global'] as const) {
      const visible = ids({ region, mode: 'cloud', membershipKind: 'personal' });
      expect(visible).toContain('imBot.cindy');
      expect(visible).toContain('imBot.cindy.telegram');
      expect(visible).toContain('imBot.cindy.x');
      expect(visible).toContain('imBot.cindy.feishu');
      expect(visible).toContain('imBot.discord');
      expect(visible).toContain('imBot.telegram');
      expect(visible).toContain('imBot.feishu');
      expect(visible).toContain('imBot.lark');
    }
    expect(ids()).not.toContain('imBot.cindy');
  });

  it.each(['linux', 'win32', 'darwin'])('hides app behavior and away sections on managed %s instances', (platform) => {
    const ids = (managedCloudInstance?: boolean) =>
      buildSettingsSearchDocuments(t, TAB_IDS, {
        ...searchContext,
        platform,
        osRelease: '24.0.0',
        linuxTrayCardAvailable: true,
        managedCloudInstance,
      })
        .filter(({ entry }) => ['settings-window-behavior', 'settings-away-from-computer'].includes(entry.fallbackTargetId ?? entry.targetId))
        .map(({ entry }) => entry.id);
    const desktop = ids(false);
    expect(ids()).toEqual(desktop);
    expect(desktop).toEqual(expect.arrayContaining([
      'general.windowBehavior',
      'general.awayFromComputer',
      'settings.devices.keepAwake',
      'settings.windowBehavior.loginItem.label',
      'settings.windowBehavior.swallowActivationClickLabel',
      ...(platform === 'darwin'
        ? ['settings.windowBehavior.menubar.label', 'settings.windowBehavior.awayGuard.shortcut.label']
        : ['settings.windowBehavior.closeBehavior.label']),
      ...(platform === 'win32'
        ? ['settings.windowBehavior.trayCard.label']
        : ['settings.awayFromComputer.mode.system', 'settings.windowBehavior.awayGuard.label', 'settings.windowBehavior.awayGuard.delay.label']),
      ...(platform === 'linux' ? ['settings.windowBehavior.linuxTrayCard.label'] : []),
    ]));
    expect(ids(true)).toEqual([]);
  });

  it('indexes linuxTrayCardLabel only when linuxTrayCardAvailable is true on Linux', () => {
    const ids = (override: Record<string, unknown> = {}) =>
      buildSettingsSearchDocuments(t, TAB_IDS, {
        platform: 'linux',
        region: 'cn',
        mode: 'cloud',
        membershipKind: 'personal',
        ...override,
      }).map(({ entry }) => entry.id);

    expect(ids()).not.toContain('settings.windowBehavior.linuxTrayCard.label');
    expect(ids({ linuxTrayCardAvailable: false })).not.toContain(
      'settings.windowBehavior.linuxTrayCard.label',
    );
    expect(ids({ linuxTrayCardAvailable: true })).toContain(
      'settings.windowBehavior.linuxTrayCard.label',
    );
    expect(ids({ platform: 'win32', linuxTrayCardAvailable: true })).not.toContain(
      'settings.windowBehavior.linuxTrayCard.label',
    );
  });
});
