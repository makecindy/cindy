import {
  categorizeByFilename,
  categorizeFile,
  extractExt,
  getMimeType,
  type AttachedFile,
} from '@/lib/fileTypes';
import type { FileRef, ImageRef } from '@/lib/imageRef';
import { toEditableAnnotatedAttachment } from '@/lib/annotationRestore';
import { isRewritableMediaUrl, rewriteToRemoteMedia } from '../../shared/remoteMediaUrl';

export type RewindDraftImage =
  | (ImageRef & {
      baseAnnotated?: boolean;
    })
  | { base64: string; mimeType: string; originalName?: string };

function extForMime(mimeType: string): string {
  switch (mimeType) {
    case 'image/jpeg':
      return '.jpg';
    case 'image/gif':
      return '.gif';
    case 'image/webp':
      return '.webp';
    case 'image/png':
    default:
      return '.png';
  }
}

function basename(raw: string): string {
  return raw.split(/[\\/]/).filter(Boolean).pop() ?? raw;
}

function filenameFromXdtImageUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    const name = basename(decodeURIComponent(parsed.pathname));
    return name.length > 0 ? name : null;
  } catch {
    return null;
  }
}

function imageName(image: RewindDraftImage, index: number): string {
  const fallback = `image-${index + 1}${extForMime(image.mimeType)}`;
  if ('url' in image) {
    return image.originalName || filenameFromXdtImageUrl(image.url) || fallback;
  }
  return image.originalName || fallback;
}

function withRemoteImageMeta(
  file: AttachedFile,
  rawUrl: string,
  remoteDeviceId?: string | null,
): AttachedFile {
  if (!remoteDeviceId || !isRewritableMediaUrl(rawUrl)) return file;
  const displayUrl = rewriteToRemoteMedia(rawUrl, remoteDeviceId);
  return {
    ...file,
    url: displayUrl,
    remoteTargetDeviceId: remoteDeviceId,
    remoteMediaUrl: rawUrl,
    remoteMaterializedSourceUrl: displayUrl,
    remoteMaterializedSourcePath: rawUrl,
  };
}

function fileAttachmentFromRef(file: FileRef, remoteDeviceId?: string | null): AttachedFile | null {
  const name = file.name || basename(file.path);
  const ext = extractExt(name);
  const category = ext ? categorizeFile(ext) : (categorizeByFilename(name) ?? 'file');
  if (!category) return null;

  return {
    id: crypto.randomUUID(),
    name,
    path: file.path,
    ext,
    size: 0,
    category,
    mimeType: getMimeType(ext, category),
    stagedPathShared: true,
    ...(remoteDeviceId
      ? {
          remoteTargetDeviceId: remoteDeviceId,
          remoteStagedPath: file.path,
          remoteMaterializedSourcePath: file.path,
        }
      : {}),
  };
}

export function buildRewindDraftAttachments(input: {
  images?: readonly RewindDraftImage[];
  files?: readonly FileRef[];
  remoteDeviceId?: string | null;
}): AttachedFile[] {
  const attachments: AttachedFile[] = [];

  for (const image of input.images ?? []) {
    const name = imageName(image, attachments.length);
    const ext = extractExt(name) || extForMime(image.mimeType);
    const common = {
      id: crypto.randomUUID(),
      name,
      path: 'url' in image ? image.url : `clipboard://rewind-${attachments.length + 1}`,
      ext,
      size: 0,
      category: 'image' as const,
      mimeType: image.mimeType,
      originalName: name,
    };

    if ('url' in image && image.annotationSourceUrl && image.annotationStrokes?.length) {
      attachments.push(
        withRemoteImageMeta(
          {
            ...toEditableAnnotatedAttachment(common, {
              sourceUrl: image.annotationSourceUrl,
              strokes: image.annotationStrokes,
            }),
            cacheUrlShared: true,
          },
          image.annotationSourceUrl,
          input.remoteDeviceId,
        ),
      );
      continue;
    }
    attachments.push(
      'url' in image
        ? withRemoteImageMeta(
            {
              ...common,
              url: image.url,
              cacheUrlShared: true,
              ...(image.baseAnnotated ? { baseAnnotated: true } : {}),
            },
            image.url,
            input.remoteDeviceId,
          )
        : { ...common, base64: image.base64 },
    );
  }

  for (const file of input.files ?? []) {
    const attachment = fileAttachmentFromRef(file, input.remoteDeviceId);
    if (attachment) attachments.push(attachment);
  }

  return attachments;
}

export function hasRestorableAnnotationSources(
  images: readonly RewindDraftImage[] | undefined,
): boolean {
  return Boolean(
    images?.some(
      (image) =>
        'url' in image && image.annotationSourceUrl && image.annotationStrokes?.length,
    ),
  );
}

const SOURCE_PROBE_TIMEOUT_MS = 3000;

export function probeImageSource(
  url: string,
  timeoutMs = SOURCE_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  if (typeof Image === 'undefined') return Promise.resolve(true);
  return new Promise((resolve) => {
    const image = new Image();
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      image.onload = null;
      image.onerror = null;
      resolve(ok);
    };
    const timer = setTimeout(() => finish(true), timeoutMs);
    image.onload = () => finish(true);
    image.onerror = () => finish(false);
    image.src = url;
  });
}

export async function dropMissingAnnotationSources<T extends RewindDraftImage>(
  images: readonly T[],
  probe: (url: string) => Promise<boolean> = probeImageSource,
  remoteDeviceId?: string | null,
): Promise<T[]> {
  return Promise.all(
    images.map(async (image) => {
      if (!('url' in image) || !image.annotationSourceUrl || !image.annotationStrokes?.length) {
        return image;
      }
      let exists = true;
      try {
        exists = await probe(
          remoteDeviceId
            ? rewriteToRemoteMedia(image.annotationSourceUrl, remoteDeviceId)
            : image.annotationSourceUrl,
        );
      } catch {
        exists = true;
      }
      if (exists) return image;
      const burnedOnly: ImageRef & { baseAnnotated?: boolean } = { ...image, baseAnnotated: true };
      delete burnedOnly.annotationSourceUrl;
      delete burnedOnly.annotationStrokes;
      return burnedOnly as T;
    }),
  );
}

export interface RewindSourceProbe<T extends RewindDraftImage> {
  readonly images: readonly T[];
  imagesForDraft(): readonly T[];
}

export function startRewindSourceProbe<T extends RewindDraftImage>(
  images: readonly T[],
  probe: (url: string) => Promise<boolean> = probeImageSource,
  remoteDeviceId?: string | null,
): RewindSourceProbe<T> {
  let resolved: readonly T[] | null = null;
  if (hasRestorableAnnotationSources(images)) {
    void dropMissingAnnotationSources(images, probe, remoteDeviceId).then((checked) => {
      resolved = checked;
    });
  }
  return {
    images,
    imagesForDraft: () => resolved ?? images,
  };
}
