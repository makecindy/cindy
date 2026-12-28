import type { FilePeerVideoCompat } from '@cindy/device-link';
import { attachmentPreviewKind, previewSourceName } from '@cindy/maker-shared/attachment-preview';
import type { NormalizedAttachment,
  NormalizedRemoteMessage,
  NormalizedToolDiff,
  NormalizedToolMedia,
} from '@/session/messageNormalize';
import {
  buildAttachmentPayload as buildSharedAttachmentPayload,
  buildDiffPayload as buildSharedDiffPayload,
  buildFilePayload as buildSharedFilePayload,
  buildMediaPayload as buildSharedMediaPayload,
  buildMermaidPayload as buildSharedMermaidPayload,
  buildPayloadToolDiff,
  buildTextPayload,
  extractPayloadToolResultMedia,
  formatPayloadToolUseSummary,
  formatDiffPayload as formatSharedDiffPayload,
  formatDiffPayloadRows as formatSharedDiffPayloadRows,
  formatDiffPayloadView as formatSharedDiffPayloadView,
  formatMediaActionNotice as formatSharedMediaActionNotice,
  isPayloadDesktopLocalMediaUrl,
  isPayloadDirectPreviewableUrl,
  payloadMediaKindLabel as sharedPayloadMediaKindLabel,
  summarizeMessagePayloadBody as summarizeSharedMessagePayloadBody,
  summarizeMessagePayloadPreview as summarizeSharedMessagePayloadPreview,
  summarizeMessagePayload as summarizeSharedMessagePayload,
  type FormattedDiffPayloadLine,
  type FormattedDiffPayloadRow,
  type FormattedDiffPayloadRowKind,
  type FormattedDiffPayloadSection,
  type FormattedDiffPayloadView,
  type MessagePayloadSummary,
  type MessagePayloadBodyPresentation,
  type MessagePayloadPreview,
  type MessagePayloadPreviewActionKind,
  type MessagePayloadPreviewOptions,
  type MessagePayloadPreviewSeverity,
  type PayloadAttachmentLike,
  type SharedMessagePayload,
} from '@cindy/maker-shared/payload-summary';
import { i18n } from '@/i18n';
import { mobilePresentationLocalizer } from '@/i18n/presentationLocalizer';
import { isDirectPreviewableMediaUrl, type ResolveRemoteMediaFn } from './remoteMedia';
import type { ResolvedPreviewFile } from './RemoteAttachmentPreview';

export type AudioAttachmentPhase = 'idle' | 'loading' | 'ready' | 'error';

export type MessagePayload = SharedMessagePayload<NormalizedToolDiff, NormalizedToolMedia> & {
  galleryMedia?: readonly NormalizedToolMedia[];
  galleryImageKey?: string;
  galleryImageSlot?: number;
  onAudioPhaseChange?: (phase: AudioAttachmentPhase) => void;
  preparedAudioSource?: ResolvedPreviewFile;
};

export function toRemoteAttachmentUrl(source: string): string {
  return /^[A-Za-z]:[\\/]/.test(source) || !/^[a-z][a-z0-9+.-]*:/i.test(source)
    ? `xdt-file://open?path=${encodeURIComponent(source)}`
    : source;
}

type AttachmentPayload = Extract<MessagePayload, { kind: 'file' | 'media' }>;

function attachmentRemoteUrl(payload: AttachmentPayload): string {
  return toRemoteAttachmentUrl(payload.kind === 'file' ? payload.sourcePath! : payload.media.url);
}

function attachmentSourceKind(payload: AttachmentPayload): 'audio' | 'video' | 'file' {
  if (payload.kind === 'media') return payload.media.kind === 'audio' || payload.media.kind === 'video' ? payload.media.kind : 'file';
  const kinds = [attachmentPreviewKind(payload.title), attachmentPreviewKind(previewSourceName(attachmentRemoteUrl(payload), ''))];
  return kinds.find(kind => kind === 'audio' || kind === 'video') as 'audio' | 'video' | undefined ?? 'file';
}

export function attachmentFileForShare(
  payload: AttachmentPayload,
  resolve: ResolveRemoteMediaFn | undefined,
): ((signal: AbortSignal) => ReturnType<ResolveRemoteMediaFn>) | undefined {
  const url = attachmentRemoteUrl(payload);
  if (!resolve || attachmentSourceKind(payload) !== 'audio' || isDirectPreviewableMediaUrl(url)) return undefined;
  return signal => resolve({ kind: 'file', url, previewable: false }, { front: true, signal });
}

export async function resolveAttachmentPreviewSource(
  payload: AttachmentPayload,
  resolve: ResolveRemoteMediaFn | undefined,
  signal: AbortSignal,
  forceRefresh = false,
  videoCompat?: FilePeerVideoCompat,
) {
  const kind = attachmentSourceKind(payload);
  const audio = kind === 'audio';
  if (payload.kind === 'media' && (audio
    ? isDirectPreviewableMediaUrl(payload.media.url)
    : payload.media.previewable && isPayloadDirectPreviewableUrl(payload.media.url))) {
    return { url: payload.media.url, mimeType: payload.media.mimeType };
  }
  if (!resolve) throw new Error('MEDIA_SOURCE_MISSING');
  return resolve(
    { kind, url: attachmentRemoteUrl(payload), previewable: false, ...(videoCompat ? { videoCompat } : {}) },
    {
      front: true,
      signal,
      ...(forceRefresh ? { forceRefresh: true } : {}),
    },
  );
}

export {
  buildPayloadToolDiff,
  buildTextPayload,
  extractPayloadToolResultMedia,
  formatPayloadToolUseSummary,
  isPayloadDesktopLocalMediaUrl,
  isPayloadDirectPreviewableUrl,
  type FormattedDiffPayloadLine,
  type FormattedDiffPayloadRow,
  type FormattedDiffPayloadRowKind,
  type FormattedDiffPayloadSection,
  type FormattedDiffPayloadView,
  type MessagePayloadSummary,
  type MessagePayloadBodyPresentation,
  type MessagePayloadPreview,
  type MessagePayloadPreviewActionKind,
  type MessagePayloadPreviewOptions,
  type MessagePayloadPreviewSeverity,
  type PayloadAttachmentLike,
};

export function buildToolResultPayload(tool: NormalizedRemoteMessage): MessagePayload | null {
  if (!tool.secondaryBody) return null;
  return buildTextPayload(i18n.t('message.renderer.toolOutputTitle', { label: tool.label || 'tool' }), tool.secondaryBody);
}

export function buildDiffPayload(diff: NormalizedToolDiff): MessagePayload {
  return buildSharedDiffPayload(diff, mobilePresentationLocalizer);
}

export function buildMediaPayload(
  media: NormalizedToolMedia,
  label: string,
): Extract<MessagePayload, { kind: 'media' }> {
  return buildSharedMediaPayload(media, label, mobilePresentationLocalizer);
}

export function buildAttachmentPayload(attachment: NormalizedAttachment): MessagePayload {
  const payload = buildSharedAttachmentPayload(attachment, mobilePresentationLocalizer);
  if (payload.kind === 'media' && attachment.mimeType) {
    return { ...payload, media: { ...payload.media, mimeType: attachment.mimeType } };
  }
  return payload;
}

export function buildFilePayload(title: string, sourcePath: string): Extract<MessagePayload, { kind: 'file' }> {
  return buildSharedFilePayload(title, sourcePath, mobilePresentationLocalizer);
}

export function filePayloadPreviewName(title: string, sourcePath?: string): string {
  if (attachmentPreviewKind(title) !== 'file' || !sourcePath) return title;
  const sourceName = previewSourceName(toRemoteAttachmentUrl(sourcePath), '');
  return sourceName && attachmentPreviewKind(sourceName) !== 'file' ? sourceName : title;
}

export function filePayloadPreviewKind(title: string, sourcePath?: string) {
  return attachmentPreviewKind(filePayloadPreviewName(title, sourcePath));
}

export function imagePreviewPayloadForFile(entry: MessagePayload): MessagePayload {
  if (entry.kind !== 'file' || !entry.sourcePath) return entry;
  if (filePayloadPreviewKind(entry.title, entry.sourcePath) !== 'image') return entry;
  const url = toRemoteAttachmentUrl(entry.sourcePath);
  return buildMediaPayload(
    { kind: 'image', url, previewable: isDirectPreviewableMediaUrl(url) },
    entry.title || previewSourceName(url, ''),
  );
}

export function buildMermaidPayload(source: string): Extract<MessagePayload, { kind: 'mermaid' }> {
  return buildSharedMermaidPayload(source, mobilePresentationLocalizer);
}

export function summarizeMessagePayload(payload: MessagePayload): MessagePayloadSummary {
  return summarizeSharedMessagePayload(payload, mobilePresentationLocalizer);
}

export function summarizeMessagePayloadBody(payload: MessagePayload): MessagePayloadBodyPresentation {
  return summarizeSharedMessagePayloadBody(payload, mobilePresentationLocalizer);
}

export function summarizeMessagePayloadPreview(
  payload: MessagePayload,
  options: MessagePayloadPreviewOptions = {},
): MessagePayloadPreview {
  return summarizeSharedMessagePayloadPreview(payload, options, mobilePresentationLocalizer);
}

export function payloadMediaKindLabel(kind: NormalizedToolMedia['kind']): string {
  return sharedPayloadMediaKindLabel(kind, mobilePresentationLocalizer);
}

export function formatDiffPayload(diff: NormalizedToolDiff): string {
  return formatSharedDiffPayload(diff, mobilePresentationLocalizer);
}

export function formatDiffPayloadRows(diff: NormalizedToolDiff): FormattedDiffPayloadRow[] {
  return formatSharedDiffPayloadRows(diff, mobilePresentationLocalizer);
}

export function formatDiffPayloadView(diff: NormalizedToolDiff): FormattedDiffPayloadView {
  return formatSharedDiffPayloadView(diff, mobilePresentationLocalizer);
}

export function formatMediaActionNotice(media: NormalizedToolMedia): string {
  return formatSharedMediaActionNotice(media, mobilePresentationLocalizer);
}
