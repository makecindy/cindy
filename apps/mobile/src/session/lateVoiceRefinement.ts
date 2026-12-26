import { canRefineDurableOutboxText, type DurableOutboxRecord } from './durableOutbox';
import type { MobileOutboxItem } from './sessionOutbox';

export interface LateVoiceRefinement {
  submittedText: string;
  refinedText: Promise<string | undefined>;
}

const MAX_TRACKED_REFINEMENTS = 16;
const tracked = new Map<string, { submittedText: string; refinedText?: string }>();

export function trackLateVoiceRefinement(
  item: Pick<MobileOutboxItem, 'clientId' | 'text'>,
  late: LateVoiceRefinement | undefined,
): void {
  if (!late || item.text !== late.submittedText) return;
  const { clientId } = item;
  const entry: { submittedText: string; refinedText?: string } = { submittedText: item.text };
  tracked.delete(clientId);
  tracked.set(clientId, entry);
  if (tracked.size > MAX_TRACKED_REFINEMENTS) tracked.delete(tracked.keys().next().value!);
  void late.refinedText.then((refinedText) => {
    const text = refinedText?.trim();
    if (text) entry.refinedText = text;
    else if (tracked.get(clientId) === entry) tracked.delete(clientId);
  });
}

export function settleLateVoiceRefinement(clientId: string): void {
  tracked.delete(clientId);
}

export function lateVoiceRefinementPatch(record: DurableOutboxRecord): Partial<DurableOutboxRecord> | undefined {
  if (!canRefineDurableOutboxText(record)) {
    tracked.delete(record.item.clientId);
    return undefined;
  }
  const { item, creation, template } = record;
  const entry = tracked.get(item.clientId);
  if (!entry?.refinedText) return undefined;
  const { submittedText, refinedText: text } = entry;
  if (item.text !== submittedText || (template && template.text !== submittedText)) {
    tracked.delete(item.clientId);
    return undefined;
  }
  return {
    item: { ...item, text },
    ...(creation?.draft.firstMessage === submittedText
      ? { creation: { ...creation, draft: { ...creation.draft, firstMessage: text } } }
      : {}),
    ...(template ? { template: { ...template, text } } : {}),
  };
}
