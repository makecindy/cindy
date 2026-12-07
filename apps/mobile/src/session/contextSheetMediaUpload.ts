/**
 * 最近照片 → 上传候选(任务页、新建任务页、伙伴群聊共用)。
 *
 * 一次加入的照片共用一个批次号并带上选中序号:上传并发进行,先传完的不一定是先选的,
 * 托盘由 insertUploadedAttachment 按序号归位,不按完成先后排;发送时仍在上传的同批照片
 * 也按同一序号排(incomingShareSlotOrder)。
 */
import { buildMobileImageAttachmentCandidate } from './mobileImageAttachment';
import { MOBILE_IMAGE_PREPROCESS_MAX_BYTES } from './mobileImagePreprocess';
import type { MobileLocalAttachmentUploadCandidate } from './mobileLocalAttachmentUpload';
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

/** assets 按选中顺序传入;点照片单张加入时就是只有一张的一批。 */
export function contextSheetMediaUploadCandidates(
  assets: readonly ContextSheetMediaAsset[],
): MobileLocalAttachmentUploadCandidate[] {
  batchSequence += 1;
  const batchId = `recent-photos-${batchSequence}`;
  return assets.map((asset, index) => {
    // 仅登记本链路转码产出的缓存 JPEG,绝不删除相册原图(localUri / asset.uri)。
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
      resolve: async () => {
        const resolved = await resolveContextSheetMediaAssetForUpload(asset);
        if (resolved.optimized === true && resolved.uri !== asset.uri) {
          ownedConvertedUris.add(resolved.uri);
        }
        const candidate = buildMobileImageAttachmentCandidate({
          fileName: resolved.filename,
          uri: resolved.uri,
          width: resolved.width,
          height: resolved.height,
        }, index);
        if (candidate.resolve) {
          // 与 preprocess 共享 30 MiB 整图解码上限(体积未知时同样 fail-closed):
          // 超大或无法确认体积的 RAW/DNG/TIFF/HEIC 不进 ImageManipulator,避免整图解码 OOM。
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
          const converted = await candidate.resolve();
          if (converted.uri !== resolved.uri) ownedConvertedUris.add(converted.uri);
          return {
            uri: converted.uri,
            name: converted.name,
            mimeType: converted.mimeType,
            size: converted.size,
            skipPreprocess: converted.skipPreprocess === true,
          };
        }
        return {
          uri: candidate.uri,
          name: candidate.name,
          mimeType: candidate.mimeType,
          width: resolved.width,
          height: resolved.height,
          // HEIC 已在 resolve 阶段一次性转码 + 缩边,跳过 preprocess 防二次有损。
          skipPreprocess: resolved.optimized === true,
        };
      },
    };
  });
}
