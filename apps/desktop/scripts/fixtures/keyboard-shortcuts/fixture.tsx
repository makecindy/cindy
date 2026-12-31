import { mountPage, subscription } from '../../ui-page/harness';
import { KeyboardShortcutsSection } from '../../../src/renderer/components/settings/KeyboardShortcutsSection';
import { formatAppShortcutCombo, getAppShortcutDefinition, type AppShortcutCombo, type AppShortcutId, type AppShortcutOverrides } from '../../../src/shared/appShortcuts';
import type { VoiceInputShortcut } from '../../../src/shared/voiceInputData';
import { createIpcError } from '../../../src/shared/ipc-errors';

mountPage({
  host: (ctx) => {
    let overrides: AppShortcutOverrides = {};
    if (ctx.case === 'companions') {
      overrides['open-companion:removed'] = { code: 'KeyU', ctrl: true, alt: true, meta: false, shift: false };
    }
    const state = () => ({ platform: ctx.platform, linuxX11: ctx.platform === 'linux', overrides: { ...overrides } });
    const modifiers = { ctrl: ctx.platform !== 'darwin', meta: ctx.platform === 'darwin', alt: true, shift: false };
    const occupiedCombo = getAppShortcutDefinition('show-main-window').getDefaultCombos(ctx.platform)[0]
      ?? getAppShortcutDefinition('region-screenshot').getDefaultCombos(ctx.platform)[0]!;
    let occupied = ctx.case === 'reset-all-occupied';
    if (occupied) {
      if (ctx.platform === 'win32') overrides['toggle-sidebar'] = occupiedCombo;
      overrides['region-screenshot'] = { code: 'F18', meta: false, ctrl: false, shift: false, alt: false };
    }
    subscription('release-occupied-key')(() => { occupied = false; });
    const savedVoice: VoiceInputShortcut = {
      trigger: 'keyboard', code: 'KeyJ', key: 'j', modifiers: { ...modifiers, fn: false },
    };
    if (ctx.case === 'show-main-window-account-switch') {
      overrides['show-main-window'] = { code: 'KeyJ', ...modifiers };
    }
    let voiceShortcut: VoiceInputShortcut | null = ctx.case === 'show-main-window-voice'
      ? { ...savedVoice, code: 'KeyC', key: 'c' }
      : null;
    subscription('switch-account')((account) => { voiceShortcut = account === 'B' ? savedVoice : null; });
    subscription('release-voice-shortcut')(() => { voiceShortcut = null; });
    let notify = (_value: ReturnType<typeof state>) => {};
    return {
      onAuthStateChange: subscription('switch-account'),
      appShortcuts: {
        getState: state,
        onChanged: (callback: typeof notify) => { notify = callback; },
        setRecording: () => {},
        resetAll: async () => {
          if (occupied) throw createIpcError('APP_SHORTCUT_UNAVAILABLE', formatAppShortcutCombo(occupiedCombo, ctx.platform));
          overrides = {};
          notify(state());
          return state();
        },
        setOverride: async (id: AppShortcutId, combo: AppShortcutCombo | null) => {
          if (ctx.case === 'show-main-window' && id === 'show-main-window' && combo?.code === 'KeyY') {
            throw createIpcError('APP_SHORTCUT_UNAVAILABLE', formatAppShortcutCombo(combo, ctx.platform));
          }
          overrides[id] = combo;
          notify(state());
          return state();
        },
        clearOverride: async (id: AppShortcutId) => {
          delete overrides[id];
          notify(state());
          return state();
        },
      },
      voiceInput: { getDataSnapshot: () => ({ settings: { shortcut: voiceShortcut } }), onDataChanged: subscription('release-voice-shortcut') },
    };
  },
  render: () => <div className="p-6"><KeyboardShortcutsSection /></div>,
});
