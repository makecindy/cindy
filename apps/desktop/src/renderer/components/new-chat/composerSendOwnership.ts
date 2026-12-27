import type { JSONContent } from '@tiptap/core';

import {
  captureDraftDiscardToken,
  getDraft as getComposerDraft,
  isDraftDiscardTokenCurrent,
  markComposerVoiceDictation,
  saveDraft as saveComposerDraft,
  type ComposerDraftDiscardToken,
} from '@/lib/composerDraftStore';
import { plainTextToComposerDocument } from '@/lib/composerListDocument';

export function editorOwnsSourceDraft(input: {
  editorDestroyed: boolean;
  editorStorageKey: string | undefined;
  sourceStorageKey: string | undefined;
}): boolean {
  return !input.editorDestroyed && input.editorStorageKey === input.sourceStorageKey;
}

export function voiceLocksCurrentComposer(input: {
  isBusy: boolean;
  ownerStorageKey: string | undefined;
  currentStorageKey: string | undefined;
}): boolean {
  return input.isBusy && input.ownerStorageKey === input.currentStorageKey;
}

export function applyRefinementToSerializedText(
  text: string,
  basedOnText: string,
  refinedText: string,
): string {
  if (!basedOnText || basedOnText === refinedText) return text;
  const index = text.lastIndexOf(basedOnText);
  if (index === -1) return text;
  return text.slice(0, index) + refinedText + text.slice(index + basedOnText.length);
}

export function applyVoiceResultToSerializedText(
  text: string,
  submittedText: string,
  refinedText: string,
): string {
  if (refinedText) {
    const replaced = applyRefinementToSerializedText(
      text,
      submittedText || refinedText,
      refinedText,
    );
    if (replaced !== text) return replaced;
    if (text.includes(refinedText)) return text;
    return text ? `${text}\n${refinedText}` : refinedText;
  }
  if (submittedText && !text.includes(submittedText)) {
    return text ? `${text}\n${submittedText}` : submittedText;
  }
  return text;
}

export function resolveSourceOwnedComposerExtras<TAttachment, TComment>(input: {
  editorOwnsSource: boolean;
  liveAttachments: readonly TAttachment[];
  liveComments: readonly TComment[];
  sourceAttachments?: readonly TAttachment[];
  sourceComments?: readonly TComment[];
}): { attachments: TAttachment[]; comments: TComment[] } {
  if (input.editorOwnsSource) {
    return {
      attachments: [...input.liveAttachments],
      comments: [...input.liveComments],
    };
  }
  return {
    attachments: [...(input.sourceAttachments ?? [])],
    comments: [...(input.sourceComments ?? [])],
  };
}

function composerBlockPlainText(block: JSONContent): string {
  if (block.type === 'text') return block.text ?? '';
  return (block.content ?? []).map(composerBlockPlainText).join('');
}

function composerBlocksPlainText(blocks: JSONContent[]): string {
  return blocks.map(composerBlockPlainText).join('\n');
}

export function mergeDetachedVoiceTextIntoDocument(
  document: JSONContent | null | undefined,
  previousVoiceText: string,
  nextVoiceText: string,
): JSONContent {
  if (!nextVoiceText) {
    return document?.type === 'doc'
      ? document
      : { type: 'doc', content: [{ type: 'paragraph' }] };
  }
  const voiceBlocks = plainTextToComposerDocument(nextVoiceText).content ?? [];
  const existing = document?.type === 'doc' ? [...(document.content ?? [])] : [];
  const existingText = composerBlocksPlainText(existing).trim();
  if (existing.length === 0 || existingText.length === 0) {
    return { type: 'doc', content: voiceBlocks };
  }
  if (previousVoiceText) {
    const previousBlocks = plainTextToComposerDocument(previousVoiceText).content ?? [];
    if (
      previousBlocks.length > 0 &&
      previousBlocks.length <= existing.length &&
      composerBlocksPlainText(existing.slice(-previousBlocks.length)) ===
        composerBlocksPlainText(previousBlocks)
    ) {
      return {
        type: 'doc',
        content: [...existing.slice(0, -previousBlocks.length), ...voiceBlocks],
      };
    }
  }
  return { type: 'doc', content: [...existing, ...voiceBlocks] };
}

type ArmedDetachedVoiceDraft = {
  storageKey: string;
  previousVoiceText: string;
  token: ComposerDraftDiscardToken;
  onSettled?: () => void;
};

let armedDetachedVoiceDraft: ArmedDetachedVoiceDraft | null = null;

export function persistDetachedVoiceToDraft(
  storageKey: string,
  previousVoiceText: string,
  nextVoiceText: string,
  token?: ComposerDraftDiscardToken,
): void {
  if (!nextVoiceText) return;
  if (token && !isDraftDiscardTokenCurrent(token)) return;
  const existing = getComposerDraft(storageKey);
  saveComposerDraft(
    storageKey,
    {
      text: mergeDetachedVoiceTextIntoDocument(existing?.text, previousVoiceText, nextVoiceText),
      attachments: existing?.attachments ?? [],
      quotes: existing?.quotes ?? [],
      browserComments: existing?.browserComments ?? [],
      ...(existing?.builtInSkillIntent ? { builtInSkillIntent: existing.builtInSkillIntent } : {}),
      ...(existing?.pendingGhostId ? { pendingGhostId: existing.pendingGhostId } : {}),
      ...(existing?.focusAtEnd ? { focusAtEnd: true } : {}),
    },
    { silent: false },
  );
  markComposerVoiceDictation(storageKey);
}

export function armDetachedVoiceDraftPersist(
  storageKey: string,
  previousVoiceText: string,
  onSettled?: () => void,
): void {
  armedDetachedVoiceDraft = {
    storageKey,
    previousVoiceText,
    token: captureDraftDiscardToken(storageKey),
    onSettled,
  };
  if (previousVoiceText) {
    persistDetachedVoiceToDraft(
      storageKey,
      '',
      previousVoiceText,
      armedDetachedVoiceDraft.token,
    );
  }
}

export function armedDetachedVoiceDraftToken(storageKey: string): object | null {
  return armedDetachedVoiceDraft?.storageKey === storageKey ? armedDetachedVoiceDraft.token : null;
}

export function hasArmedDetachedVoiceDraft(storageKey?: string): boolean {
  if (!armedDetachedVoiceDraft) return false;
  if (storageKey === undefined) return true;
  return armedDetachedVoiceDraft.storageKey === storageKey;
}

export function settleArmedDetachedVoiceDraft(nextVoiceText: string): void {
  if (!armedDetachedVoiceDraft) return;
  const { storageKey, previousVoiceText, token, onSettled } = armedDetachedVoiceDraft;
  armedDetachedVoiceDraft = null;
  persistDetachedVoiceToDraft(
    storageKey,
    previousVoiceText || nextVoiceText,
    nextVoiceText,
    token,
  );
  if (isDraftDiscardTokenCurrent(token)) onSettled?.();
}

export function clearArmedDetachedVoiceDraft(): void {
  armedDetachedVoiceDraft = null;
}

const pendingComposerSends = new Map<string, Set<Promise<void>>>();

export function registerPendingComposerSend(storageKey: string, promise: Promise<void>): void {
  let active = pendingComposerSends.get(storageKey);
  if (!active) {
    active = new Set();
    pendingComposerSends.set(storageKey, active);
  }
  const tracked = promise.then(() => {}, () => {}).finally(() => {
    const set = pendingComposerSends.get(storageKey);
    if (!set) return;
    set.delete(tracked);
    if (set.size === 0) pendingComposerSends.delete(storageKey);
  });
  active.add(tracked);
}

export function hasPendingComposerSend(storageKey: string): boolean {
  return (pendingComposerSends.get(storageKey)?.size ?? 0) > 0;
}

export async function waitForPendingComposerSend(storageKey: string): Promise<void> {
  while (true) {
    const active = pendingComposerSends.get(storageKey);
    if (!active || active.size === 0) return;
    await Promise.all([...active]);
  }
}
