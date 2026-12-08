import {
  appShortcutCombosEqual,
  voiceInputShortcutToAppShortcutCombo,
  type AppShortcutCombo,
  type AppShortcutId,
} from '../../shared/appShortcuts';
import type { VoiceInputShortcut } from './shortcut';

export interface AppShortcutComboEntry {
  id: AppShortcutId;
  combos: ReadonlyArray<AppShortcutCombo>;
}

export { voiceInputShortcutToAppShortcutCombo };

export function findVoiceInputAppShortcutConflict(
  shortcut: VoiceInputShortcut,
  appShortcuts: ReadonlyArray<AppShortcutComboEntry>,
): AppShortcutId | null {
  const combo = voiceInputShortcutToAppShortcutCombo(shortcut);
  if (!combo) return null;
  for (const entry of appShortcuts) {
    if (entry.combos.some((appCombo) => appShortcutCombosEqual(appCombo, combo))) {
      return entry.id;
    }
  }
  return null;
}
