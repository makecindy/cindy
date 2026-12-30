import type { JSONContent } from '@tiptap/core';
import type { DesktopRemoteOutboxComposerSource } from '../../main/maker-host/remoteOutboxStoreCore';
import type { BrowserCommentDraftItem } from '@/lib/browserComments';
import { parseChatQuoteSegments } from '@/lib/chatQuotes';
import * as composerDraftStore from '@/lib/composerDraftStore';
import { quoteSegmentsToComposerDocument } from '@/lib/composerQuoteDocument';
import type { AttachedFile } from '@/lib/fileTypes';

export interface ComposerSource {
  text: JSONContent | null;
  builtInSkillIntent?: composerDraftStore.BuiltInSkillDraftIntent;
  browserComments?: readonly BrowserCommentDraftItem[];
  voiceDictation?: boolean;
}

export function composerSourceFromText(text: string, quotesEncoded = false): ComposerSource {
  if (quotesEncoded) return { text: quoteSegmentsToComposerDocument(parseChatQuoteSegments(text)) };
  return { text: text.trim() ? composerDraftStore.plainTextToTiptapDoc(text) : null };
}

export function toOutboxComposerSource(
  source: ComposerSource | undefined,
): { composerSource?: DesktopRemoteOutboxComposerSource } {
  if (!source) return {};
  return {
    composerSource: {
      text: source.text,
      ...(source.builtInSkillIntent ? { builtInSkillIntent: source.builtInSkillIntent } : {}),
      ...(source.voiceDictation ? { voiceDictation: true } : {}),
      ...(source.browserComments?.length
        ? {
            browserComments: source.browserComments.map(({ screenshot, ...comment }) => ({
              ...comment,
              screenshotId: screenshot.id,
            })),
          }
        : {}),
    },
  };
}

export function fromOutboxComposerSource(
  source: DesktopRemoteOutboxComposerSource | undefined,
  files: readonly AttachedFile[] | undefined,
): ComposerSource | undefined {
  if (!source) return undefined;
  const browserComments: BrowserCommentDraftItem[] = [];
  for (const { screenshotId, ...comment } of source.browserComments ?? []) {
    const screenshot = files?.find((file) => file.id === screenshotId);
    if (!screenshot) return undefined;
    browserComments.push({ ...comment, screenshot } as unknown as BrowserCommentDraftItem);
  }
  return { ...source, browserComments };
}

export function restoreComposerSource(
  draftSessionId: string,
  clientId: string,
  source: ComposerSource | undefined,
  files: readonly AttachedFile[] | undefined,
): boolean {
  if (!source) return false;
  const browserComments = (source.browserComments ?? []).map((comment) => ({
    ...comment,
    screenshot: files?.find((file) => file.id === comment.screenshot.id) ?? comment.screenshot,
  }));
  const screenshotIds = new Set(browserComments.map((comment) => comment.screenshot.id));
  const attachments = (files ?? []).filter((file) => !screenshotIds.has(file.id));
  if (!source.text && attachments.length === 0 && browserComments.length === 0) return true;
  composerDraftStore.flushDraft(draftSessionId);
  composerDraftStore.restoreRemoteOptimisticDraft(draftSessionId, {
    clientId,
    text: source.text,
    ...(source.builtInSkillIntent ? { builtInSkillIntent: source.builtInSkillIntent } : {}),
    ...(source.voiceDictation ? { voiceDictation: true } : {}),
    attachments,
    browserComments,
  });
  return true;
}
