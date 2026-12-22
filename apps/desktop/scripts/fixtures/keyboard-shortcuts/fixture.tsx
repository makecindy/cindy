import { mountPage } from '../../ui-page/harness';
import { KeyboardShortcutsSection } from '../../../src/renderer/components/settings/KeyboardShortcutsSection';
import type { AppShortcutCombo, AppShortcutId, AppShortcutOverrides } from '../../../src/shared/appShortcuts';

mountPage({
  host: (ctx) => {
    const overrides: AppShortcutOverrides = {};
    if (ctx.case === 'companions') {
      overrides['open-companion:removed'] = { code: 'KeyU', ctrl: true, alt: true, meta: false, shift: false };
    }
    const state = () => ({ platform: 'win32', overrides: { ...overrides } });
    let notify = (_value: ReturnType<typeof state>) => {};
    return {
      appShortcuts: {
        getState: state,
        onChanged: (callback: typeof notify) => { notify = callback; },
        setRecording: () => {},
        setOverride: async (id: AppShortcutId, combo: AppShortcutCombo | null) => {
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
      voiceInput: { getDataSnapshot: () => ({ settings: { shortcut: null } }), onDataChanged: () => {} },
    };
  },
  render: () => <div className="p-6"><KeyboardShortcutsSection /></div>,
});
