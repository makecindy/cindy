import {
  collectMobileMarkdownImages,
  isMobileMarkdownImageDirectUrl,
  mobileMarkdownImageTitle,
  mobileMarkdownManagedImagePreviewUrl,
} from '@/session/messageMarkdown';
import type { NormalizedRemoteMessage, NormalizedToolMedia } from '@/session/messageNormalize';
import type { MessagePayload } from '@/session/messagePayload';
import { buildAttachmentPayload, buildMediaPayload, isPayloadDirectPreviewableUrl, payloadMediaKindLabel } from '@/session/messagePayload';
import type { MobileMessageRenderItem, MobileWorkChildItem } from '@/session/messageRenderModel';
import { logUnhandledRenderItem } from '@/session/assertNever';
import { applySentAttachmentThumbOverlay, getSentAttachmentThumbUri } from '@/session/sentAttachmentThumbStore';
import { sentImageGalleryKey, type GetSentMessageImagePreview } from '@/session/sentMessageImagePreviews';
import { i18n } from '@/i18n';
import { svgAttachmentForDisplay } from '@/session/messageAttachments';
import { pendingSendGalleryImage } from '@/session/pendingSendImages';
import { isDesktopLocalMediaUrl } from '@/session/remoteMedia';
import { dropDotSegments } from '@/session/chatPathCandidate';
import { attachmentPreviewKind, previewSourceName } from '@cindy/maker-shared/attachment-preview';
import {
  RichAnswerStream, richAwaitedResults, richCalculationUnavailable, richEvaluate, richHidden,
  richLaidOut, richMarkdown, richMediaSource, richReadsAwaited, richRepeat, richRepeatScope,
  richResolvedValues, richString, splitRichAnswer, type RichValues,
} from '@cindy/maker-shared/rich-answer';

export interface MobileMessageGalleryImage {
  key: string;
  title: string;
  url: string;
  payload: Extract<MessagePayload, { kind: 'media' }>;
  subtitle?: string;
  groupKey?: string;
  previewUri?: string;
}

export interface MessageImageComparisonCandidate extends MobileMessageGalleryImage {
  createdAt: string;
}

interface ComparisonCollection {
  sessionId: string;
  readRichValues?(message: NormalizedRemoteMessage): Readonly<Record<number, RichValues>>;
  readCardImages?(message: NormalizedRemoteMessage, rootCallId: string): readonly { callId: string; id: string; url: string }[];
  onImage(image: MessageImageComparisonCandidate): void;
}

function comparisonBodyImages(message: NormalizedRemoteMessage, readRichValues: ComparisonCollection['readRichValues']) {
  const markdownImages = (body: string, key: string, cacheKey = message.key) => collectMobileMarkdownImages(body)
    .map((image, index) => ({ url: image.url, alt: image.alt, slot: `${key}:${index}`, cacheKey }));
  if (message.kind !== 'assistant' || !/cindy-ui/i.test(message.body)) return markdownImages(message.body, 'markdown');
  const edited = readRichValues?.(message);
  return splitRichAnswer(message.body).flatMap((part) => {
    if (part.kind === 'markdown') return markdownImages(part.source, `markdown:${part.key}`);
    const doc = new RichAnswerStream().update(part.source, true);
    const rootValues = richResolvedValues(doc, edited?.[part.key]);
    const awaiting = richAwaitedResults(doc, rootValues);
    const images: ReturnType<typeof markdownImages> = [];
    const hiddenValue = (id: string, values: RichValues) => richEvaluate(doc.nodes.get(id)?.props.hidden, values);
    const visit = (id: string, values: RichValues, path = '') => {
      const raw = doc.nodes.get(id);
      if (!raw) return;
      const condition = raw.props.hidden;
      if (condition != null && typeof condition === 'object' && hiddenValue(id, values) === undefined) return;
      const node = richLaidOut(raw, values);
      if (richHidden(node) || richReadsAwaited(node, awaiting) || richCalculationUnavailable(node, values)) return;
      const slot = `rich:${part.key}:${id}${path}`;
      if (node.kind === 'image') {
        const url = richMediaSource(node, values);
        if (url) images.push({ url, alt: richString(node, 'alt'), slot, cacheKey: message.key });
      } else if (node.kind === 'markdown') {
        images.push(...markdownImages(richMarkdown(node) ?? '', slot, `${message.key}:${part.key}:${id}`));
      }
      const value = values[richString(node, 'bind', id)];
      if (node.kind === 'details' && !value) return;
      if (node.kind === 'tabs') {
        const children = node.children.filter((child) => hiddenValue(child, values) !== true);
        const selected = children.includes(String(value)) ? String(value) : children[0];
        if (selected) visit(selected, values, path);
        return;
      }
      if (node.kind === 'repeat') {
        const { items, as } = richRepeat(node, values);
        items.forEach((item, index) => {
          const scope = richRepeatScope(values, as, item, index, items.length);
          node.children.forEach((child) => visit(child, scope, `${path}#${index}`));
        });
        return;
      }
      node.children.forEach((child) => visit(child, values, path));
    };
    doc.roots.forEach((id) => visit(id, rootValues));
    return images;
  });
}

export function isLightboxMediaKind(kind: string): kind is 'image' | 'video' {
  return kind === 'image' || kind === 'video';
}

export function collectMobileMessageGalleryImages(
  items: readonly MobileMessageRenderItem[],
  workdir?: string,
  remoteHostId?: string,
  sessionId?: string,
  getSentImagePreview?: GetSentMessageImagePreview,
  comparison?: ComparisonCollection,
): MobileMessageGalleryImage[] {
  const images: MobileMessageGalleryImage[] = [];
  const seenUrls = new Set<string>();
  let currentGroupKey = '';

  const push = (
    key: string,
    title: string,
    payload: Extract<MessagePayload, { kind: 'media' }>,
    previewUri?: string | null,
    comparisonSource?: { message: NormalizedRemoteMessage; slot: string },
  ) => {
    let url = payload.media.url.trim();
    if (!url || !isLightboxMediaKind(payload.media.kind)) return;
    if (comparison) {
      if (!comparisonSource || payload.media.kind !== 'image') return;
      if (/^xdt-file:\/\//i.test(url)) {
        let version: string | null;
        try {
          version = new URL(url).searchParams.get('v');
        } catch {
          return;
        }
        const scopedUrl = mobileMarkdownManagedImagePreviewUrl(url, workdir, version ?? undefined, remoteHostId, sessionId);
        if (!scopedUrl) return;
        url = scopedUrl;
      }
      const { message, slot } = comparisonSource;
      comparison.onImage({
        key: JSON.stringify([message.source.id, slot]), title, url,
        payload: url === payload.media.url ? payload : { ...payload, media: { ...payload.media, url } },
        createdAt: message.createdAt,
        ...(previewUri ? { previewUri } : {}),
      });
      return;
    }
    const dedupeKey = `${currentGroupKey}::${payload.galleryImageKey ? `slot:${payload.galleryImageKey}` : `url:${url}`}`;
    if (seenUrls.has(dedupeKey)) return;
    seenUrls.add(dedupeKey);
    seenUrls.add(`${currentGroupKey}::url:${url}`);
    images.push({ key, title, url, payload, groupKey: currentGroupKey, ...(previewUri ? { previewUri } : {}) });
  };

  const rendersMarkdownBody = (message: NormalizedRemoteMessage): boolean =>
    !message.orcaCard && !message.systemCardType;

  const visitMessage = (message: NormalizedRemoteMessage, keyPrefix: string, includeBodyImages: boolean, includesRenderedCards = false) => {
    if (comparison && message.source.sessionId !== comparison.sessionId) return;
    const pushFileImage = (name: string, source: string, slot: string) => {
      if (attachmentPreviewKind(name) !== 'image') return;
      const url = mobileMarkdownManagedImagePreviewUrl(source, workdir, undefined, remoteHostId, sessionId);
      if (url) push('', name, buildMediaPayload({ kind: 'image', url, previewable: false }, name), null, { message, slot });
    };
    const clientId = message.source.clientId ?? message.source.id;
    let imageIndex = -1;
    message.attachments?.forEach((rawAttachment, index) => {
      const displayAttachment = svgAttachmentForDisplay(rawAttachment, workdir, message.key, remoteHostId, sessionId);
      if (displayAttachment.kind === 'image') imageIndex += 1;
      if (displayAttachment.kind === 'image' && !displayAttachment.uri) return;
      const attachment = applySentAttachmentThumbOverlay(displayAttachment);
      const payload = buildAttachmentPayload(attachment);
      if (comparison && payload.kind === 'file' && payload.sourcePath) pushFileImage(attachment.name, payload.sourcePath, `attachment:${index}`);
      if (payload.kind !== 'media') return;
      const localPreview = attachment.kind === 'image' && clientId
        ? getSentImagePreview?.(clientId, imageIndex, displayAttachment.name, undefined, displayAttachment.sha256, displayAttachment.uri)
        : undefined;
      const previewUri = attachment.kind === 'image' && displayAttachment.uri
        ? (getSentAttachmentThumbUri(localPreview?.sourceRef ?? displayAttachment.uri) ?? localPreview?.uri)
          : null;
      const galleryImageKey = localPreview && clientId
        ? (localPreview.galleryImageKey ?? sentImageGalleryKey(clientId, localPreview.attachmentId))
        : undefined;
      push(galleryImageKey ?? `${keyPrefix}:attachment:${index}`, attachment.name,
        galleryImageKey ? { ...payload, galleryImageKey } : payload, previewUri,
        { message, slot: `attachment:${index}` });
    });
    message.media?.forEach((media, index) => pushMedia(media, `${keyPrefix}:media:${index}`, message, `media:${index}`));
    if (comparison) message.files?.forEach((file, index) => pushFileImage(file.title, file.url, `file:${index}`));
    if (includesRenderedCards && comparison?.readCardImages) {
      for (const callId of message.cardIds ?? []) {
        for (const block of comparison.readCardImages(message, callId)) {
          pushMedia({ kind: 'image', url: block.url, previewable: false }, '', message, `card:${JSON.stringify([block.callId, block.id])}`);
        }
      }
    }
    if (includeBodyImages && message.body && (!comparison || message.kind === 'user' || message.kind === 'assistant')) {
      const bodyImages: Array<{ url: string; alt?: string; slot?: string; cacheKey?: string }> = comparison
        ? comparisonBodyImages(message, comparison.readRichValues)
        : collectMobileMarkdownImages(message.body);
      bodyImages.forEach((image, index) => {
        const url = isMobileMarkdownImageDirectUrl(image.url) ? image.url : mobileMarkdownManagedImagePreviewUrl(
          image.url,
          workdir,
          image.cacheKey ?? message.key,
          remoteHostId,
          sessionId,
        );
        if (!url) return;
        const title = mobileMarkdownImageTitle(url, image.alt);
        const payload = buildMediaPayload(
          { kind: 'image', url, title, previewable: isMobileMarkdownImageDirectUrl(url) },
          title,
        );
        if (payload.kind === 'media') push(`${keyPrefix}:mdimg:${index}`, title, payload, null,
          { message, slot: image.slot ?? `markdown:${index}` });
      });
    }
  };

  const pushMedia = (media: NormalizedToolMedia, key: string, message: NormalizedRemoteMessage, slot: string) => {
    if (!isLightboxMediaKind(media.kind)) return;
    const fallback = media.kind === 'video'
      ? payloadMediaKindLabel('video')
      : i18n.t('message.renderer.imageFallbackTitle');
    const title = media.title || (comparison ? previewSourceName(media.url, fallback) : media.url.split('/').pop()) || fallback;
    const payload = buildMediaPayload(media, title);
    if (payload.kind === 'media') push(key, title, payload, null, { message, slot });
  };

  const visitChild = (child: MobileWorkChildItem) => {
    if (child.type === 'message' || child.type === 'thinking') {
      visitMessage(child.message, child.key, child.type === 'message' && rendersMarkdownBody(child.message));
      return;
    }
    if (child.type === 'tool_group') {
      child.tools.forEach((tool, index) => visitMessage(tool, `${child.key}:tool:${index}`, false));
      return;
    }
    if (child.type === 'work_group') child.children.forEach(visitChild);
  };

  const visitItem = (item: MobileMessageRenderItem) => {
    switch (item.type) {
      case 'message':
      case 'thinking':
        visitMessage(item.message, item.key, item.type === 'message' && rendersMarkdownBody(item.message));
        break;
      case 'tool_group':
        item.tools.forEach((tool, index) => visitMessage(tool, `${item.key}:tool:${index}`, false));
        break;
      case 'work_group':
        item.children.forEach(visitChild);
        break;
      case 'subagent_group':
        item.childItems.forEach(visitItem);
        break;
      case 'tool_media':
        if (comparison) item.tools.forEach((tool, index) => visitMessage(tool, `${item.key}:tool:${index}`, false, true));
        break;
      case 'todo':
        break;
      case 'agent_task':
        break;
      case 'fork_origin':
        break;
      case 'bot_started_tasks':
        break;
      case 'pending_send':
        if (comparison) break;
        item.thumbs.forEach((thumb, slot) => {
          const image = pendingSendGalleryImage(thumb, undefined, slot);
          if (image) push(image.key, image.title, image.payload, image.previewUri);
        });
        break;
      default:
        logUnhandledRenderItem(item);
    }
  };

  for (const item of items) {
    currentGroupKey = item.key;
    visitItem(item);
  }

  return images;
}

export function collectMessageImageComparisonCandidates(
  items: readonly MobileMessageRenderItem[],
  options: {
    sessionId: string;
    workdir?: string;
    remoteHostId?: string;
    getSentImagePreview?: GetSentMessageImagePreview;
    readRichValues?: ComparisonCollection['readRichValues'];
    readCardImages?: ComparisonCollection['readCardImages'];
  },
): MessageImageComparisonCandidate[] {
  const images = new Map<string, MessageImageComparisonCandidate>();
  const { workdir, remoteHostId, sessionId, getSentImagePreview } = options;
  collectMobileMessageGalleryImages(items, workdir, remoteHostId, sessionId, getSentImagePreview, {
    sessionId,
    readRichValues: options.readRichValues,
    readCardImages: options.readCardImages,
    onImage: (image) => {
      const { media } = image.payload;
      if (canCompareMessageImageSource(media, true)) images.set(image.key, image);
    },
  });
  return [...images.values()].reverse();
}

export function canCompareMessageImageSource(media: NormalizedToolMedia, hasResolver: boolean): boolean {
  if (media.kind !== 'image') return false;
  if (media.previewable) return isPayloadDirectPreviewableUrl(media.url)
    || /^(?:file|content|ph|assets-library):\/\//.test(media.url);
  return hasResolver && isDesktopLocalMediaUrl(media.url);
}

export function messageImageComparisonAlternatives(
  origin: MobileMessageGalleryImage,
  candidates: readonly MessageImageComparisonCandidate[],
  hasResolver: boolean,
  originRef = origin.url,
): MessageImageComparisonCandidate[] {
  const identity = (url: string) => {
    if (!/^xdt-file:\/\//i.test(url)) return url;
    try {
      const path = new URL(url).searchParams.get('path');
      if (!path) return url;
      const normalized = /^[a-z]:[\\/]/i.test(path)
        ? dropDotSegments(path.replace(/\\/g, '/')).toLowerCase()
        : dropDotSegments(path);
      return `xdt-file:${normalized}`;
    } catch {
      return url;
    }
  };
  const seen = new Set([identity(originRef)]);
  const originCacheKey = origin.payload.media.cacheKey;
  return candidates.filter((image) => {
    const key = identity(image.url);
    if (!canCompareMessageImageSource(image.payload.media, hasResolver) || seen.has(key)
      || (originCacheKey && image.payload.media.cacheKey === originCacheKey)) return false;
    seen.add(key);
    return true;
  });
}

export function galleryImageIndexForPayload(
  images: readonly MobileMessageGalleryImage[],
  payload: MessagePayload | null,
): number {
  if (!payload || payload.kind !== 'media' || !isLightboxMediaKind(payload.media.kind)) return -1;
  if (payload.galleryImageKey) {
    const identityIndex = images.findIndex((image) => image.key === payload.galleryImageKey);
    if (identityIndex >= 0 || payload.galleryImageSlot === undefined) return identityIndex;
    return images.findIndex((image) => image.payload.galleryImageSlot === payload.galleryImageSlot);
  }
  const url = payload.media.url.trim();
  if (!url) return -1;
  return images.findIndex((image) => image.url === url);
}

export function lightboxImagesForPayload(
  images: readonly MobileMessageGalleryImage[],
  payload: Extract<MessagePayload, { kind: 'media' }>,
  sourceGroupKey?: string | null,
  previousImages?: readonly MobileMessageGalleryImage[] | null,
  sourceGroupPresent = false,
  retainPendingSnapshot = false,
): MobileMessageGalleryImage[] {
  if (payload.galleryImageKey && sourceGroupKey) {
    const currentGroup = images.filter((image) => image.groupKey === sourceGroupKey);
    if (currentGroup.length > 0 || sourceGroupPresent) return currentGroup;
  }
  const url = payload.media.url.trim();
  const matches = images.filter((image) => payload.galleryImageKey
    ? image.key === payload.galleryImageKey
    : !!url && image.url === url);
  if (matches.length > 0) {
    if (sourceGroupKey && matches.some((image) => image.groupKey === sourceGroupKey)) {
      return images.filter((image) => image.groupKey === sourceGroupKey);
    }
    const groupKey = matches[0].groupKey;
    if (groupKey === undefined) return [...images];
    if (matches.every((image) => image.groupKey === groupKey)) {
      return images.filter((image) => image.groupKey === groupKey);
    }
  }
  if (payload.galleryImageKey && !retainPendingSnapshot) return [];
  if (payload.galleryImageKey && previousImages) {
    const previousGroup = previousImages.filter((image) => sourceGroupKey
      ? image.groupKey === sourceGroupKey
      : image.key === payload.galleryImageKey);
    if (previousGroup.length > 0) return sourceGroupKey ? previousGroup : [...previousImages];
  }
  return [{
    key: 'lightbox:payload',
    title: payload.title,
    url: payload.media.url,
    payload,
  }];
}

export function collectMobileMessageAttachmentPayloads(
  item: MobileMessageRenderItem,
  workdir?: string,
  remoteHostId?: string,
  sessionId?: string,
): MessagePayload[] {
  const payloads: MessagePayload[] = [];
  const visitMessage = (message: NormalizedRemoteMessage) => {
    for (const attachment of message.attachments ?? [])
      payloads.push(
        buildAttachmentPayload(
          applySentAttachmentThumbOverlay(
            svgAttachmentForDisplay(
              attachment,
              workdir,
              message.key,
              remoteHostId,
              sessionId,
            ),
          ),
        ),
      );
    for (const media of message.media ?? [])
      payloads.push(
        buildMediaPayload(
          media,
          media.title ?? payloadMediaKindLabel(media.kind),
        ),
      );
  };
  const visit = (row: MobileMessageRenderItem | MobileWorkChildItem) => {
    if (row.type === "message" || row.type === "thinking")
      visitMessage(row.message);
    else if (row.type === "tool_group") row.tools.forEach(visitMessage);
    else if (row.type === "work_group") row.children.forEach(visit);
    else if (row.type === "subagent_group") row.childItems.forEach(visit);
  };
  visit(item);
  for (const image of collectMobileMessageGalleryImages(
    [item],
    workdir,
    remoteHostId,
    sessionId,
  )) {
    if (
      !payloads.some(
        (payload) =>
          payload.kind === "media" && payload.media.url === image.url,
      )
    )
      payloads.push(image.payload);
  }
  return payloads;
}
