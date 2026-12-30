import {
  collectMobileMarkdownImages,
  isMobileMarkdownImageDirectUrl,
  mobileMarkdownImageTitle,
  mobileMarkdownManagedImagePreviewUrl,
} from '@/session/messageMarkdown';
import type { NormalizedRemoteMessage, NormalizedToolMedia } from '@/session/messageNormalize';
import type { MessagePayload } from '@/session/messagePayload';
import { buildAttachmentPayload, buildFilePayload, buildMediaPayload, payloadMediaKindLabel } from '@/session/messagePayload';
import type { MobileMessageRenderItem, MobileWorkChildItem } from '@/session/messageRenderModel';
import { logUnhandledRenderItem } from '@/session/assertNever';
import { applySentAttachmentThumbOverlay, getSentAttachmentThumbUri } from '@/session/sentAttachmentThumbStore';
import { sentImageGalleryKey, type GetSentMessageImagePreview } from '@/session/sentMessageImagePreviews';
import { i18n } from '@/i18n';
import { svgAttachmentForDisplay } from '@/session/messageAttachments';
import { pendingSendGalleryImage } from '@/session/pendingSendImages';

export interface MobileMessageGalleryImage {
  key: string;
  title: string;
  url: string;
  payload: Extract<MessagePayload, { kind: 'media' }>;
  subtitle?: string;
  groupKey?: string;
  previewUri?: string;
  pendingUpload?: boolean;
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
): MobileMessageGalleryImage[] {
  const images: MobileMessageGalleryImage[] = [];
  const seenUrls = new Set<string>();
  let currentGroupKey = '';

  const push = (
    key: string,
    title: string,
    payload: Extract<MessagePayload, { kind: 'media' }>,
    previewUri?: string | null,
  ) => {
    const url = payload.media.url.trim();
    if (!url || !isLightboxMediaKind(payload.media.kind)) return;
    const dedupeKey = `${currentGroupKey}::${payload.galleryImageKey ? `slot:${payload.galleryImageKey}` : `url:${url}`}`;
    if (seenUrls.has(dedupeKey)) return;
    seenUrls.add(dedupeKey);
    seenUrls.add(`${currentGroupKey}::url:${url}`);
    images.push({ key, title, url, payload, groupKey: currentGroupKey, ...(previewUri ? { previewUri } : {}) });
  };

  const rendersMarkdownBody = (message: NormalizedRemoteMessage): boolean =>
    !message.orcaCard && !message.systemCardType;

  const visitMessage = (message: NormalizedRemoteMessage, keyPrefix: string, includeBodyImages: boolean) => {
    const clientId = message.source.clientId ?? message.source.id;
    let imageIndex = -1;
    message.attachments?.forEach((rawAttachment, index) => {
      const displayAttachment = svgAttachmentForDisplay(rawAttachment, workdir, message.key, remoteHostId, sessionId);
      if (displayAttachment.kind === 'image') imageIndex += 1;
      if (displayAttachment.kind === 'image' && !displayAttachment.uri) return;
      const attachment = applySentAttachmentThumbOverlay(displayAttachment);
      const payload = buildAttachmentPayload(attachment);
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
        galleryImageKey ? { ...payload, galleryImageKey } : payload, previewUri);
    });
    message.media?.forEach((media, index) => pushMedia(media, `${keyPrefix}:media:${index}`));
    if (includeBodyImages && message.body) {
      collectMobileMarkdownImages(message.body).forEach((image, index) => {
        const url = isMobileMarkdownImageDirectUrl(image.url) ? image.url : mobileMarkdownManagedImagePreviewUrl(
          image.url,
          workdir,
          message.key,
          remoteHostId,
          sessionId,
        );
        if (!url) return;
        const title = mobileMarkdownImageTitle(url, image.alt);
        const payload = buildMediaPayload(
          { kind: 'image', url, title, previewable: isMobileMarkdownImageDirectUrl(url) },
          title,
        );
        if (payload.kind === 'media') push(`${keyPrefix}:mdimg:${index}`, title, payload);
      });
    }
  };

  const pushMedia = (media: NormalizedToolMedia, key: string) => {
    if (!isLightboxMediaKind(media.kind)) return;
    const title = media.title || media.url.split('/').pop() || (media.kind === 'video'
      ? payloadMediaKindLabel('video')
      : i18n.t('message.renderer.imageFallbackTitle'));
    const payload = buildMediaPayload(media, title);
    if (payload.kind === 'media') push(key, title, payload);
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
      case 'silent_turns':
        for (const child of item.turns.flatMap(turn => turn.items)) {
          currentGroupKey = child.key;
          visitItem(child);
        }
        break;
      case 'tool_media':
        if (items.length === 1) item.tools.forEach((tool, index) => visitMessage(tool, `${item.key}:tool:${index}`, false));
        break;
      case 'todo':
        break;
      case 'agent_task':
        break;
      case 'fork_origin':
      case 'history_gap':
        break;
      case 'bot_started_tasks':
        break;
      case 'turn_changes':
        break;
      case 'pending_send':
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
  if (payload.galleryMedia?.length && payload.galleryMedia.some(item => item.url === payload.media.url)) {
    const pages = new Map<string, MobileMessageGalleryImage>();
    for (const media of payload.galleryMedia) {
      if (!isLightboxMediaKind(media.kind) || !media.url || pages.has(media.url)) continue;
      const title = media.title || payloadMediaKindLabel(media.kind);
      pages.set(media.url, { key: 'rich:' + pages.size, title, url: media.url, payload: buildMediaPayload(media, title) });
    }
    if (pages.size > 1) return [...pages.values()];
  }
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

export function attachmentSource(payload: MessagePayload) {
  return payload.kind === 'media' ? payload.media.url : payload.kind === 'file' ? payload.sourcePath : undefined;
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
    for (const file of message.files ?? []) payloads.push(buildFilePayload(file.name ?? file.title, file.url));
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
    else if (row.type === "tool_media") {
      const files = new Map(row.tools.flatMap(tool => tool.files ?? []).map(file => [file.url, file]));
      for (const file of files.values()) payloads.push(buildFilePayload(file.name ?? file.title, file.url));
      const media = new Map(row.tools.flatMap(tool => tool.media ?? []).map(value => [value.url, value]));
      for (const value of media.values()) payloads.push(buildMediaPayload(value, value.title ?? payloadMediaKindLabel(value.kind)));
    } else if (row.type === "tool_group") row.tools.forEach(visitMessage);
    else if (row.type === "work_group") row.children.forEach(visit);
    else if (row.type === "subagent_group") row.childItems.forEach(visit);
    else if (row.type === "silent_turns") row.turns.forEach(turn => turn.items.forEach(visit));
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
