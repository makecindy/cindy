import type { JSONContent } from '@tiptap/core';
import { flushDraft, getDraft, saveDraft } from '@/lib/composerDraftStore';

export function stripLocalMentionChips(node: JSONContent | null, deviceChanged = false): JSONContent | null {
  if (!node) return null;
  if (node.type === 'mentionChip') {
    const kind = (node.attrs as { kind?: string } | undefined)?.kind;
    if (kind === 'file' || kind === 'dir' || kind === 'agent' || (deviceChanged && kind === 'bot')) return null;
  }
  if (!node.content) return node;
  const filtered = node.content
    .map((child) => stripLocalMentionChips(child, deviceChanged))
    .filter((c): c is JSONContent => c !== null);
  return { ...node, content: filtered };
}

export function stripDraftProjectMentions(composerKey: string, deviceChanged = false): void {
  flushDraft(composerKey);
  const composerDraft = getDraft(composerKey);
  if (!composerDraft?.text) return;
  saveDraft(composerKey, {
    ...composerDraft,
    text: stripLocalMentionChips(composerDraft.text, deviceChanged),
  });
}
