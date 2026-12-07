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

// Regression: visible settings were absent from the hand-maintained catalog; Chinese
// compound queries and common names also returned no results. Exercise the production
// search with real locales (unit tier), rather than checking source strings.

const searchI18n = createInstance();
await searchI18n.init({ lng: 'zh-CN', fallbackLng: 'en', resources: {
  'zh-CN': { translation: zhCN }, en: { translation: en },
} });
const searchContext = { platform: 'win32', region: 'cn', mode: 'cloud', membershipKind: 'personal',
  voiceInput: { serviceMode: 'byok', asrProvider: 'custom-realtime-asr' },
} as const;

describe('settings discoverability regressions', () => {
  it('finds the Google auxiliary compatibility explanation before opening settings', () => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, searchContext);
    for (const lng of ['zh-CN', 'en']) {
      const query = searchI18n.t('settings.auxiliaryModels.compatibilityHint', { lng });
      expect(searchSettings(documents, query).find(({ entry }) => entry.id === 'settings.auxiliaryModels.title')?.entry)
        .toMatchObject({ tab: 'model-groups', targetId: 'settings-search-target-personalization-auxiliary-models' });
    }
  });
  // PR #14952: the key-sync title was missing from the searchable catalog and
  // failed CI. Unit tier: real translations + production search, no host reads.
  it('finds connection key replacement by its localized sync title before opening settings', () => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, searchContext);
    for (const lng of ['zh-CN', 'en']) {
      const query = searchI18n.t('settings.providers.custom.keySync.title', { lng });
      expect(searchSettings(documents, query).find(({ entry }) => entry.id === 'providers.connectionKeys')?.entry)
        .toMatchObject({ tab: 'providers', targetId: 'settings-panel-providers' });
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
  // Test value
  // - Production entry / result: buildSettingsSearchDocuments + searchSettings return the Windows tray-card switch (general / settings-search-tray-card) on win32 and omit it on darwin/linux.
  // - Bug / coverage gap: #14483; current alias cases miss this Windows-only setting.
  // - Minimum failing input / tier: "托盘弹窗" under zh-CN + win32; in-process unit search.
  // - Measured file run: 3.93s Vitest duration (5.47s wall including pnpm startup).
  it('finds the Windows tray-card switch by its label and reported search terms on win32 only (#14483)', () => {
    const queries = [
      searchI18n.t('settings.windowBehavior.trayCard.label'),
      '托盘弹窗',
      '悬停弹窗',
      '托盘自动弹出',
    ];
    const winDocuments = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, { ...searchContext, platform: 'win32' });
    for (const query of queries) {
      const result = searchSettings(winDocuments, query).find(({ entry }) => entry.id === 'settings.windowBehavior.trayCard.label');
      expect(result?.entry, query).toMatchObject({ tab: 'general', targetId: 'settings-search-tray-card' });
    }
    for (const platform of ['darwin', 'linux'] as const) {
      const otherDocuments = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, { ...searchContext, platform });
      for (const query of queries) {
        expect(
          searchSettings(otherDocuments, query).some(({ entry }) => entry.id === 'settings.windowBehavior.trayCard.label'),
          `${platform}:${query}`,
        ).toBe(false);
      }
    }
  });
  // Unit regression (#8481): automatic mode renders no slot explanations.
  // Existing catalog tests did not query those hidden descriptions.
  it('does not advertise custom-only auxiliary slot explanations', () => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, searchContext);
    for (const slot of ['preferred', 'fallback1', 'fallback2']) {
      const query = searchI18n.t('settings.auxiliaryModels.' + slot + '.description');
      expect(searchSettings(documents, query).map(({ entry }) => entry.id))
        .not.toContain('settings.auxiliaryModels.' + slot + '.label');
    }
  });
  // Unit regressions (#8481): generic titles did not cover visible storage
  // explanations or the speaker card's unsupported/enrolled branches.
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
  // Unit regression (#8481): backend title coverage missed the visible selected
  // description. Query real translated explanations through the production index.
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
  // #4932: backend-description coverage missed the Browser switch's scope hints.
  // Unit tier: search the existing Automation switch by its translated hints.
  it('finds the Browser automation switch by both scope hints', () => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, searchContext);
    for (const lng of ['zh-CN', 'en']) {
      for (const hint of ['userDefaultToggleHint', 'toggleHint']) {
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
  // Unit regressions (#8481): prior coverage checked generic wallpaper/sound
  // titles, not visible picker names. Query real translations via production search.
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
  // Character and sounds also serve the Live Activity, so they stay findable when it is the
  // only surface on; display and subtle reminders belong to Agent Notch alone. Unit tier.
  it('keeps shared island settings searchable with only the Live Activity on', () => {
    const agentIsland = { supported: true, enabled: false, soundEnabled: true, liveActivitySupported: true, liveActivity: true };
    const ids = new Set(buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, { ...searchContext, platform: 'darwin', agentIsland })
      .map(({ entry }) => entry.id));
    expect(['settings.agentIsland.skinLabel', 'settings.agentIsland.soundLabel'].every((id) => ids.has(id))).toBe(true);
    expect(['settings.agentIsland.displayLabel', 'settings.agentIsland.subtleRemindersLabel'].some((id) => ids.has(id))).toBe(false);
  });
  // Unit regression (#8481): hidden motion selectors must not advertise options.
  it.each([false, true])('filters wallpaper motion labels with selector visible=%s', (wallpaperMotionAvailable) => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, { ...searchContext, wallpaperMotionAvailable });
    for (const lng of ['zh-CN', 'en']) {
      for (const option of ['motionStatic', 'motionDynamic']) {
        const results = searchSettings(documents, searchI18n.t(`settings.appearance.wallpaper.${option}`, { lng }));
        // Dynamic also appears in the always-visible custom-wallpaper hint.
        expect(results.some(({ entry }) => entry.id === 'settings.appearance.wallpaper.customChoose')).toBe(option === 'motionDynamic' || wallpaperMotionAvailable);
      }
    }
    expect(documents.some(({ entry }) => entry.id === 'settings.appearance.wallpaper.customChoose')).toBe(true);
    // Unit regression (#8481): motion coverage missed the always-visible sliders.
    // Search their real labels/hints through the production index in both states.
    for (const lng of ['zh-CN', 'en']) {
      for (const key of ['visibilityLabel', 'visibilityHint', 'blurLabel', 'blurHint']) {
        const query = searchI18n.t(`settings.appearance.wallpaper.${key}`, { lng });
        const results = searchSettings(documents, query);
        expect(results.some(({ entry }) => entry.id === 'settings.appearance.wallpaper.customChoose'), query).toBe(true);
      }
    }
  });
  // Unit regression (#8481): script/style controls mount only for an explicitly
  // selected classical locale; ordinary and system preferences leave them absent.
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
  // Unit regression (#8481): disabled refinement leaves dictation-only refinement
  // instructions unmounted, while Personal Voice Dictionary stays visible for shared
  // voice conversation and dictation use.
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

  // Unit regression (#8481): an unloaded, managed, or non-custom ASR selection
  // exposed unmounted fields. Existing title tests only covered visible fields.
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
    // Option descriptions must be searchable in the current locale and English.
    ['无需配置任何密钥', 'voiceInput.serviceSource'],
    ['realtime ASR service', 'voiceInput.serviceSource'],
    ['系统默认浏览器', 'settings.linkOpen.web.label'],
  ])('finds %s without opening the page first', (query, id) => {
    const documents = buildSettingsSearchDocuments(searchI18n.t, TAB_IDS, searchContext);
    expect(searchSettings(documents, query).map(({ entry }) => entry.id)).toContain(id);
  });

  // Unit regressions (PR #8481): visible Linux descriptions and close options
  // were missing from search. Existing title queries do not cover these texts.
  // Use real translations through production search and reject other-platform text.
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

  // Production entry: buildSettingsSearchDocuments + searchSettings for VoiceInputSection shortcut row.
  // Basis: Linux X11 enables global voice shortcuts (shows hint); Linux Wayland stays unsupported.
  // Gap: platform-only test above assumed all Linux sessions show linuxUnsupported.
  // Minimal failing input: { platform: 'linux', voiceGlobalShortcutSupported: true } searched by hint text.
  // Tier: unit.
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

  // Production entry: buildSettingsSearchDocuments + searchSettings for Linux Wayland voice shortcut copy.
  // Basis: X11 now supports global voice shortcuts; the unsupported description must explain the Wayland
  // limitation and X11 (Xorg) login alternative instead of claiming the first Linux release lacks support.
  // Gap: key-lookup tests above pass even when linuxUnsupported still contains stale "first Linux release" copy.
  // Minimal failing input: Linux Wayland search for "Wayland" or "X11" in zh-CN / en.
  // Tier: unit.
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
        // On Windows, "Minimize window" also legitimately matches the row title
        // plus "Minimize to tray"; that overlapping query cannot prove invisibility.
        else if (platform !== 'win32') expect(ids).not.toContain('settings.windowBehavior.closeBehavior.label');
      }
    }
  });

  // Unit regression (PR #8481): generic setting queries miss the mascot choices
  // rendered by AgentIslandSection. Real translated names/descriptions must locate
  // the skin selector on macOS, and must not reveal a hidden settings tab.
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

  // Unit regression (PR #8481): option descriptions previously ignored local mode.
  // Existing cloud queries do not cover hidden options; exercise production search
  // with local mode + "no keys to configure", using real locales and retaining BYOK.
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

  // Unit regression (#8481): the local service hint was visible but unsearchable.
  // Option visibility coverage above does not exercise the row's description.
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

  // Unit regression: hidden shortcut rows never mount, so returning their labels
  // creates an unlocatable result. Exercise real translated queries on both platforms.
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

  // #8494: the English alias returned no shortcut row.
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
});

describe('settings search catalog', () => {
  // PR #9055 CI regression: discover the dynamic MCP notice even before a group is mounted.
  it('finds MCP duplicate choices and resolves their notice anchor', () => {
    const matches = searchSettings(buildSettingsSearchDocuments(t, ['builtin-tools']), 'MCP');
    expect(matches.some(match => match.entry.id === 'mcp.duplicates')).toBe(true);
    expect(resolveSettingsSearchTarget('builtin-tools', 'mcp.duplicates')).toBe('settings-mcp-duplicates');
  });
  // Search is another entry point: login alone does not grant cloud access.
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

  // 2026-11-25 用户反馈(Subagent 模型与辅助模型从「个性化」搬到「模型供应商 → 智能路由」页) / unit：旧版本、
  // 帮助文档和别处存下的深链仍指着个性化。失效后果：点「去设置」落在个性化页，要找的那一项不在那里。
  // 最小输入：旧的 tab 与这两项各自的 section id。
  it('routes legacy Subagent and auxiliary model deep links to the smart routing page', () => {
    expect(isLegacyModelSettingsDeepLink('personalization', 'personalization.auxiliaryModels')).toBe(true);
    expect(isLegacyModelSettingsDeepLink('personalization', 'personalization.subagents')).toBe(true);
    expect(isLegacyModelSettingsDeepLink('personalization', 'settings.subagentModels.smartRouting.label')).toBe(true);
    // 仍在个性化里的设置不受影响。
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

  // Regression (#14483): Windows users search the symptom ("托盘弹窗"), not the
  // setting name ("托盘悬浮卡片"), and found no switch to turn the hover card off.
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
    // Cloud copy joins the common namespace at load time; search must see it too.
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
      });
      // #14342 unit regression: title matches alone missed the old claim subtitle.
      // A claim query must not lead an admitted user to a page without that action.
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
    // 云主机入口只给组织成员:个人账号搜不到「云主机」,否则搜到后页面上没有这一行(PR #12823 评审)。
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

  // A managed cloud instance's own settings must not offer keep-awake or a quit-on-close choice.
  it('hides app behavior entries in a managed cloud instance', () => {
    const ids = (managedCloudInstance?: boolean) =>
      buildSettingsSearchDocuments(t, TAB_IDS, {
        platform: 'linux',
        region: 'cn',
        mode: 'cloud',
        membershipKind: 'personal',
        managedCloudInstance,
      }).map(({ entry }) => entry.id);
    for (const id of [
      'settings.devices.keepAwake',
      'settings.windowBehavior.closeBehavior.label',
      'settings.windowBehavior.swallowActivationClickLabel',
    ]) {
      expect(ids()).toContain(id);
      expect(ids(false)).toContain(id);
      expect(ids(true)).not.toContain(id);
    }
  });

  // Review (#14381): Linux tray card row only renders when StatusNotifierWatcher
  // makes the tray card available; search visibility must follow the same flag.
  // Minimal failing input: Linux context with linuxTrayCardAvailable omitted or false.
  // Tier: unit.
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
