import { buildMobileImageAttachmentCandidate } from './mobileImageAttachment';
import { MOBILE_IMAGE_PREPROCESS_MAX_BYTES } from './mobileImagePreprocess';
import type { MobileLocalAttachmentUploadCandidate } from './mobileLocalAttachmentUpload';
import {
  getSendOriginalImagesPreference,
  isSendOriginalImagesPreferenceReady,
  loadSendOriginalImagesPreference,
} from './originalImagePreference';
import { resolveContextSheetMediaAssetForUpload, type ContextSheetMediaAsset } from './useContextSheetMediaAssets';

let batchSequence = 0;

async function statLocalFileSize(uri: string): Promise<number | null> {
  try {
    const { getInfoAsync } = await import('expo-file-system/legacy');
    const info = await getInfoAsync(uri);
    return info.exists && typeof info.size === 'number' && Number.isFinite(info.size) && info.size > 0
      ? info.size
      : null;
  } catch {
    return null;
  }
}

async function deleteLocalFileUris(uris: readonly string[]): Promise<void> {
  const files = uris.filter((uri) => uri.startsWith('file://'));
  if (files.length === 0) return;
  const { deleteAsync } = await import('expo-file-system/legacy');
  await Promise.all(files.map((uri) => deleteAsync(uri, { idempotent: true }).catch(() => undefined)));
}

export function contextSheetMediaUploadCandidates(
  assets: readonly ContextSheetMediaAsset[],
  options?: { original?: boolean },
): MobileLocalAttachmentUploadCandidate[] {
  batchSequence += 1;
  const batchId = `recent-photos-${batchSequence}`;
  const initialOriginal = options?.original !== undefined
    ? options.original
    : isSendOriginalImagesPreferenceReady()
      ? getSendOriginalImagesPreference()
      : undefined;
  return assets.map((asset, index) => {
    const ownedConvertedUris = new Set<string>();
    return {
      kind: 'image' as const,
      uri: asset.uri,
      name: asset.filename,
      size: 0,
      sourceId: asset.id,
      incomingShareOrder: { batchId, index },
      cleanupLocalUris: async (uris) => {
        const owned = uris.filter((uri) => ownedConvertedUris.has(uri));
        if (owned.length === 0) return;
        for (const uri of owned) ownedConvertedUris.delete(uri);
        await deleteLocalFileUris(owned);
      },
      resolve: async (signal) => {
        const original = initialOriginal ?? await loadSendOriginalImagesPreference();
        const resolved = await resolveContextSheetMediaAssetForUpload(asset, { original, signal });
        const generatedDuringAssetResolve = resolved.optimized === true && resolved.uri !== asset.uri;
        if (generatedDuringAssetResolve) {
          ownedConvertedUris.add(resolved.uri);
        }
        const candidate = buildMobileImageAttachmentCandidate({
          fileName: resolved.filename,
          uri: resolved.uri,
          width: resolved.width,
          height: resolved.height,
        }, index, { original });
        if (candidate.resolve) {
          const sourceSize = resolved.size !== undefined
            ? resolved.size
            : await statLocalFileSize(resolved.uri);
          if (sourceSize == null || sourceSize > MOBILE_IMAGE_PREPROCESS_MAX_BYTES) {
            return {
              uri: candidate.uri,
              name: candidate.name,
              mimeType: 'application/octet-stream',
              size: sourceSize ?? 0,
              width: resolved.width,
              height: resolved.height,
              skipPreprocess: true,
            };
          }
          const converted = await candidate.resolve(signal);
          const generatedDuringCandidateConvert = converted.uri !== resolved.uri;
          if (generatedDuringCandidateConvert) ownedConvertedUris.add(converted.uri);
          return {
            uri: converted.uri,
            name: converted.name,
            mimeType: converted.mimeType,
            size: converted.size,
            skipPreprocess: converted.skipPreprocess === true,
            ...(generatedDuringCandidateConvert ? { alreadySnapshotted: true } : {}),
          };
        }
        return {
          uri: candidate.uri,
          name: candidate.name,
          mimeType: candidate.mimeType,
          width: resolved.width,
          height: resolved.height,
          skipPreprocess: original || resolved.optimized === true,
          ...(generatedDuringAssetResolve ? { alreadySnapshotted: true } : {}),
        };
      },
    };
  });
}
