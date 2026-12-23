import {
  buildMobileImageAttachmentCandidate,
  type BuildMobileImageAttachmentCandidateDeps,
} from '@/session/mobileImageAttachment';
import type { MobileLocalAttachmentUploadCandidate } from '@/session/mobileLocalAttachmentUpload';

export const COMPOSER_DROPPED_IMAGE_FILE_PREFIX = 'cindy-composer-drop-';

export interface DroppedImagePayloadItem {
  uri: string;
  fileName?: string | null;
  mimeType?: string | null;
  fileSize?: number | null;
  width?: number | null;
  height?: number | null;
  sha256?: string | null;
}

export interface DroppedImageBatchEvent {
  items: readonly DroppedImagePayloadItem[];
  totalCount: number;
  failedCount: number;
  truncatedCount?: number;
  dedupedCount?: number;
}

export interface PlannedDroppedImageBatch {
  accepted: DroppedImagePayloadItem[];
  cleanupUris: string[];
  limitExceeded: boolean;
  failedCount: number;
  dedupedCount: number;
}

export function isComposerDroppedImageUri(uri: string): boolean {
  return basenameFromUri(uri).startsWith(COMPOSER_DROPPED_IMAGE_FILE_PREFIX);
}

export function planDroppedImageBatch(
  batch: DroppedImageBatchEvent,
  options: {
    remainingSlots: number;
    existingSha256s?: ReadonlySet<string>;
  },
): PlannedDroppedImageBatch {
  const remainingSlots = Math.max(0, Math.floor(options.remainingSlots));
  const seenHashes = new Set<string>(options.existingSha256s ?? []);
  const seenUris = new Set<string>();
  const unique: DroppedImagePayloadItem[] = [];
  const cleanupUris: string[] = [];
  let dedupedCount = Math.max(0, Math.floor(batch.dedupedCount ?? 0));
  let invalidCount = 0;

  for (const item of batch.items) {
    const uri = item.uri?.trim();
    if (!uri) {
      invalidCount += 1;
      continue;
    }
    const sha256 = item.sha256?.trim().toLowerCase() || '';
    if (sha256) {
      if (seenHashes.has(sha256)) {
        dedupedCount += 1;
        if (isComposerDroppedImageUri(uri)) cleanupUris.push(uri);
        continue;
      }
      seenHashes.add(sha256);
    } else if (seenUris.has(uri)) {
      dedupedCount += 1;
      continue;
    }
    seenUris.add(uri);
    unique.push({ ...item, uri, sha256: sha256 || undefined });
  }

  const accepted = unique.slice(0, remainingSlots);
  const overflow = unique.slice(remainingSlots);
  for (const item of overflow) {
    if (isComposerDroppedImageUri(item.uri)) cleanupUris.push(item.uri);
  }

  const truncatedCount = Math.max(0, Math.floor(batch.truncatedCount ?? 0));
  const failedCount = Math.max(0, Math.floor(batch.failedCount ?? 0)) + invalidCount;
  const limitExceeded = truncatedCount > 0 || overflow.length > 0;

  return {
    accepted,
    cleanupUris,
    limitExceeded,
    failedCount,
    dedupedCount,
  };
}

export function buildDroppedImageUploadCandidate(
  item: DroppedImagePayloadItem,
  index: number,
  options: {
    cleanupLocalUris?: (uris: readonly string[]) => Promise<void>;
    onSettled?: () => void;
    deps?: BuildMobileImageAttachmentCandidateDeps;
  } = {},
): MobileLocalAttachmentUploadCandidate {
  const explicitName = item.fileName?.trim();
  const base = buildMobileImageAttachmentCandidate(
    {
      uri: item.uri,
      fileName: explicitName || undefined,
      fileSize: item.fileSize,
      mimeType: item.mimeType,
      width: item.width,
      height: item.height,
    },
    index,
    options.deps,
  );
  const name = !explicitName && base.name.startsWith('mobile-image-')
    ? base.name.replace(/^mobile-image-/, 'dropped-image-')
    : base.name;
  const ownsLocalFile = isComposerDroppedImageUri(base.uri);
  const settled = options.onSettled;
  return {
    kind: 'image',
    ...base,
    name,
    cleanupLocalUris: ownsLocalFile ? options.cleanupLocalUris : undefined,
    onAbandoned: settled,
    onConsumed: settled,
  };
}

function basenameFromUri(uri: string): string {
  const withoutQuery = uri.split(/[?#]/)[0] ?? uri;
  const slash = Math.max(withoutQuery.lastIndexOf('/'), withoutQuery.lastIndexOf('\\'));
  return slash >= 0 ? withoutQuery.slice(slash + 1) : withoutQuery;
}
