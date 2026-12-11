import {
  appShortcutCombosEqual,
  findVoiceInputOverrideConflict,
  voiceInputShortcutToAppShortcutCombo,
  type AppShortcutCombo,
  type AppShortcutId,
  type AppShortcutOverrides,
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
  overrides?: AppShortcutOverrides,
): AppShortcutId | null {
  if (overrides) {
    const conflict = findVoiceInputOverrideConflict(shortcut, overrides);
    if (conflict) return conflict;
  }
  const combo = voiceInputShortcutToAppShortcutCombo(shortcut);
  if (!combo) return null;
  for (const entry of appShortcuts) {
    if (entry.combos.some((appCombo) => appShortcutCombosEqual(appCombo, combo))) {
      return entry.id;
    }
  }
  return null;
}
