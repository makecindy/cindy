import type { VoiceChoice } from './mobileVoiceSettingsModel';

const PIN_SELECTED_AFTER = 6;

export interface VoiceChoiceSection {
  key: string;
  title?: string;
  choices: readonly VoiceChoice[];
}

export type VoiceChoiceListItem =
  | { type: 'title'; key: string; title: string }
  | { type: 'choice'; key: string; choice: VoiceChoice }
  | { type: 'custom'; key: string; id: string };

function matches(choice: VoiceChoice, query: string): boolean {
  return [choice.title, choice.detail, choice.id].some((text) =>
    text?.toLocaleLowerCase().includes(query),
  );
}

export function voiceChoiceListItems(
  sections: readonly VoiceChoiceSection[],
  query: string,
  pinnedId: string | null,
  acceptsCustomId: boolean,
): VoiceChoiceListItem[] {
  const typed = query.trim();
  const normalized = typed.toLocaleLowerCase();
  const items: VoiceChoiceListItem[] = [];
  let exact = false;
  for (const section of sections) {
    const found = normalized
      ? section.choices.filter((choice) => matches(choice, normalized))
      : [...section.choices];
    const pinnedIndex = normalized ? -1 : found.findIndex((choice) => choice.id === pinnedId);
    if (pinnedIndex >= PIN_SELECTED_AFTER) found.unshift(...found.splice(pinnedIndex, 1));
    if (found.length === 0) continue;
    if (section.title) items.push({ type: 'title', key: `title:${section.key}`, title: section.title });
    for (const choice of found) {
      if (choice.id === typed) exact = true;
      items.push({ type: 'choice', key: `${section.key}:${choice.id}`, choice });
    }
  }
  if (acceptsCustomId && typed && !exact) items.push({ type: 'custom', key: 'custom', id: typed });
  return items;
}
