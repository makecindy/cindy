import { isForeignKeyboardControl } from '@/lib/editableKeyboardTarget';

export type AskUserVoiceShortcutCard = {
  preferred: boolean;
  getElement: () => Element | null;
  isBusy: () => boolean;
  canStart: () => boolean;
};

type Entry = AskUserVoiceShortcutCard & { order: number };

const cards = new Set<Entry>();
let lastOrder = 0;

export function nextAskUserVoiceShortcutOrder(): number {
  lastOrder += 1;
  return lastOrder;
}

function isShown(element: Element | null): boolean {
  if (!element?.isConnected) return false;
  return typeof element.checkVisibility === 'function' ? element.checkVisibility() : true;
}

function resolveOwner(focus: EventTarget | null): Entry | null {
  const entries = [...cards];
  const busy = entries.find((entry) => entry.isBusy());
  if (busy) return busy;

  const focused = focus instanceof Element && focus !== document.body ? focus : null;
  if (focused) {
    const holder = entries.find((entry) => entry.getElement()?.contains(focused));
    if (holder) return holder.canStart() ? holder : null;
    if (isForeignKeyboardControl(focused)) return null;
  }

  let pick: Entry | null = null;
  for (const entry of entries) {
    if (!entry.canStart() || !isShown(entry.getElement())) continue;
    if (
      !pick
      || (entry.preferred && !pick.preferred)
      || (entry.preferred === pick.preferred && entry.order > pick.order)
    ) pick = entry;
  }
  return pick;
}

export function registerAskUserVoiceShortcutCard(
  order: number,
  card: AskUserVoiceShortcutCard,
): { owns: (focus: EventTarget | null) => boolean; dispose: () => void } {
  const entry: Entry = { ...card, order };
  cards.add(entry);
  return {
    owns: (focus) => resolveOwner(focus) === entry,
    dispose: () => {
      cards.delete(entry);
    },
  };
}
