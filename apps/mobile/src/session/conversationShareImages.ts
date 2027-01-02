import { conversationShareRows } from "./conversationShareSequence";
import {
  conversationShareReadableBody,
  conversationShareVideoSources,
} from "./conversationShareRichAnswer";
import {
  collectMobileMarkdownImages,
  mobileMarkdownImageUrlForWorkdir,
} from "@/session/messageMarkdown";
import { isDirectPreviewableMediaUrl } from "./remoteMedia";
import { youtubeVideo } from "@cindy/maker-shared/rich-answer";
import {
  CONVERSATION_SHARE_PADDING_X,
  type ConversationShareImage,
  type ConversationShareMessage,
} from "@/session/conversationShareWebViewHtml";

export interface ConversationShareImageContext {
  allShareableIds?: readonly string[];
  contentWidth?: number;
  workdir?: string;
  remoteHostId?: string;
  sessionId?: string;
  snapshotRichValues?: (
    message: ConversationShareMessage,
  ) => ConversationShareMessage["richValues"];
}

const MAX_IMAGE_PIXELS = 4_000_000;
const MAX_EXPORT_IMAGE_PIXELS = 8_000_000;
const IMAGE_PREPARATION_CONCURRENCY = 3;
const AUTHOR_COLUMN_INSET = 38;

export async function prepareConversationShareImages(
  messages: readonly ConversationShareMessage[],
  load: (url: string, kind?: "video") => Promise<ConversationShareImage | null>,
  context: ConversationShareImageContext = {},
  isActive: () => boolean = () => true,
): Promise<ConversationShareMessage[]> {
  const result: ConversationShareMessage[] = [];
  const requests = new Map<
    string,
    Array<{
      source: string;
      occurrences: number;
      images: Map<string, ConversationShareImage>;
    }>
  >();
  let remainingCharacters = 32 * 1024 * 1024;
  let remainingPixels = MAX_EXPORT_IMAGE_PIXELS;
  const videoUrls = new Set<string>();
  for (const { message, showAuthor } of conversationShareRows(messages, context.allShareableIds)) {
    if (!isActive()) return [];
    const sources = new Map<string, { url: string; occurrences: number }>();
    const addSource = (source: string, url: string) => {
      sources.set(source, {
        url,
        occurrences: (sources.get(source)?.occurrences ?? 0) + 1,
      });
    };
    if (showAuthor && message.author?.avatarUri) {
      addSource(message.author.avatarUri, message.author.avatarUri);
    }
    for (const attachment of message.attachments ?? []) {
      if (attachment.kind === "image" && attachment.uri) {
        addSource(attachment.uri, attachment.uri);
      }
    }
    const texts = message.bodyParts
      ? message.bodyParts.flatMap((part) =>
          part.kind === "text" ? [part.text] : [],
        )
      : [message.body];
    if (message.secondaryBody) texts.push(message.secondaryBody);
    const shareWidth =
      context.contentWidth === undefined
        ? undefined
        : Math.max(
            120,
            Math.max(280, Math.round(context.contentWidth)) -
              CONVERSATION_SHARE_PADDING_X * 2 -
              (message.author ? AUTHOR_COLUMN_INSET : 0),
          );
    for (const text of texts) {
      const videos = conversationShareVideoSources(message, text, shareWidth);
      for (const source of videos) {
        if (youtubeVideo(source)) continue;
        const url = isDirectPreviewableMediaUrl(source) || /^xdt-video:\/\//i.test(source)
          ? source
          : mobileMarkdownImageUrlForWorkdir(source, context.workdir, message.clientId, context.remoteHostId, context.sessionId);
        if (url) {
          addSource(source, url);
          videoUrls.add(url);
        }
      }
      for (const image of collectMobileMarkdownImages(
        conversationShareReadableBody(message, text, shareWidth),
      )) {
        if (videos.includes(image.url)) continue;
        const url = mobileMarkdownImageUrlForWorkdir(
          image.url,
          context.workdir,
          message.clientId,
          context.remoteHostId,
          context.sessionId,
        );
        if (url) {
          addSource(image.url, url);
        }
      }
    }
    const images = new Map<string, ConversationShareImage>();
    for (const [source, { url, occurrences }] of sources) {
      const references = requests.get(url) ?? [];
      references.push({ source, occurrences, images });
      requests.set(url, references);
    }
    result.push({ ...message, images });
  }
  const pending = requests.entries();
  const worker = async () => {
    while (isActive() && remainingCharacters > 0 && remainingPixels > 0) {
      const next = pending.next();
      if (next.done) return;
      const [url, references] = next.value;
      let image: ConversationShareImage | null;
      try {
        image = videoUrls.has(url) ? await load(url, "video") : await load(url);
      } catch {
        continue;
      }
      if (!isActive()) return;
      const pixels = image
        ? Math.ceil(image.width) * Math.ceil(image.height)
        : 0;
      if (
        image &&
        image.uri.startsWith("data:image/") &&
        Number.isFinite(image.width) &&
        Number.isFinite(image.height) &&
        image.width > 0 &&
        image.height > 0 &&
        pixels <= MAX_IMAGE_PIXELS
      ) {
        for (const { source, occurrences, images } of references) {
          if (
            pixels * occurrences <= remainingPixels &&
            image.uri.length * occurrences <= remainingCharacters
          ) {
            images.set(source, image);
            remainingCharacters -= image.uri.length * occurrences;
            remainingPixels -= pixels * occurrences;
          }
        }
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(IMAGE_PREPARATION_CONCURRENCY, requests.size) },
      worker,
    ),
  );
  return isActive() ? result : [];
}
