import { forbid, mountPage, subscription } from '../../ui-page/harness';
import { BotGroupComposer } from '../../../src/renderer/features/bots/BotGroupComposer';
import { DEFAULT_APPEARANCE_SETTINGS } from '../../../src/shared/appearanceSettings';
import { getDefaultVoiceInputSettings } from '../../../src/shared/voiceInputData';

void mountPage({
  host: ({ data }) => ({
    authHasPersistedSessionHintSync: () => false,
    restoreDisplayLanguage: async () => null,
    hostClientMode: false,
    onSessionAttentionCleared: subscription('sessionAttentionCleared'),
    onSessionAttentionMarked: subscription('sessionAttentionMarked'),
    onWindowHiddenChange: subscription('windowHidden'),
    setClassicalReplyStyle: async () => ({ ok: true }),
    cindyMediaStorage: {
      reportDraftUrls: async () => ({ ok: true }),
    },
    voiceInput: {
      getDataSnapshot: () => ({ settings: { ...getDefaultVoiceInputSettings('win32'), fastActivationEnabled: false }, history: [] }),
      onDataChanged: subscription('voiceDataChanged'),
      onEvent: subscription('voiceEvent'),
      onGlobalShortcutTrigger: subscription('voiceShortcut'),
      setGlobalShortcut: async () => ({ ok: true }),
      prewarm: async () => ({ ok: true }),
      start: forbid('voiceInput.start'),
    },
    appearanceSettings: {
      getSync: () => ({ ...DEFAULT_APPEARANCE_SETTINGS, uiFamily: data.uiFamily ?? '' }),
      onChanged: subscription('appearance'),
    },
    maker: {
      onStateChanged: subscription('maker-state'),
      predictGroupPrompt: async () => ({ prompt: '帮我查一下返程车票' }),
      sendBotGroupMessage: forbid('Tab must not send'),
    },
    localDb: { botGroups: { onChanged: subscription('groups') } },
  }),
  render: ({ data }) => (
    <main className="flex h-screen flex-col justify-end bg-[var(--surface-base)] p-6 text-[var(--text-primary)]">
      <BotGroupComposer
        groupId="menu-fixture"
        draftKey="menu-fixture"
        members={data.suggestion ? [{ botId: 'buddy', name: '小满', avatar: '', avatarColor: '', status: 'active' }] : []}
        replyScope={data.suggestion ? { groupId: 'menu-fixture', messages: [{
          id: 'reply', sequence: 1, kind: 'message', authorKind: 'bot', authorBotId: 'buddy', authorName: '小满',
          content: '周六早上还有两张票', mentions: { all: false, botIds: [] },
          noticeCode: null, planId: null, files: [], attachments: [], createdAt: 1,
        }] } : undefined}
        running={false}
        divisionSteps={Boolean(data.divisionSteps)}
      />
    </main>
  ),
});
