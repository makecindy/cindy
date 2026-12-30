import type {
  AttachedFile,
  MentionedResource,
  SerializedAttachedFile,
} from '@/lib/fileTypes';
import type { FileRef, ImageRef, PersistedImageRef } from '@/lib/imageRef';
import { persistAnnotationMarks } from '@cindy/maker-shared/image-annotation-marks';
import { getAgentInputAttachmentBlockType, LOCAL_IMAGE_EXTENSIONS } from '../../shared/agentInputQueue';

export type InlineImageAttachment = {
  base64: string;
  mimeType: string;
  originalName?: string;
};

export type RenderImageAttachment = ImageRef | InlineImageAttachment;

export type SdkTextBlock = { type: 'text'; text: string };
export type SdkAttachmentBlock = {
  type: 'image' | 'file';
  path?: string;
  base64?: string;
  mimeType?: string;
  pathOrigin?: 'desktop-host';
  originalName?: string;
  originalPath?: string;
};
export type SdkMentionBlock = {
  type: 'mention';
  name: string;
  path: string;
  kind: MentionedResource['type'];
};
export type SdkUserContentBlock = SdkTextBlock | SdkAttachmentBlock | SdkMentionBlock;

export type MakerUserMessage = {
  type: 'user';
  content: string | SdkUserContentBlock[];
};

export interface UserMessageAttachmentPayload {
  serializedFiles?: SerializedAttachedFile[];
  imageAttachments?: RenderImageAttachment[];
  fileAttachments?: FileRef[];
  persistImageRefs: PersistedImageRef[];
  persistFileRefs: FileRef[];
}

type LegacyInlineAttachmentFields = {
  base64?: string;
  textContent?: string;
  truncated?: boolean;
};

function readLegacyInlineFields(file: AttachedFile | SerializedAttachedFile): LegacyInlineAttachmentFields {
  return file as LegacyInlineAttachmentFields;
}

export function isRemoteMaterializationValid(
  file: AttachedFile,
  targetRemoteDeviceId?: string | null,
): boolean {
  if (!targetRemoteDeviceId) return false;
  if (file.remoteTargetDeviceId !== targetRemoteDeviceId) return false;
  if (!file.remoteMediaUrl && !file.remoteStagedPath) return false;
  if (!file.annotated && (file.annotationStrokes?.length ?? 0) > 0) return false;
  if (
    file.remoteMaterializedSourceUrl !== undefined &&
    file.url !== file.remoteMaterializedSourceUrl
  ) {
    return false;
  }
  if (
    file.remoteMaterializedSourcePath !== undefined &&
    file.path !== file.remoteMaterializedSourcePath
  ) {
    return false;
  }
  return true;
}

export function isAvailableOnTarget(file: AttachedFile, targetRemoteDeviceId?: string | null): boolean {
  return isRemoteMaterializationValid(file, targetRemoteDeviceId) || isOriginalOnTarget(file, targetRemoteDeviceId);
}

function isOriginalOnTarget(file: AttachedFile, targetRemoteDeviceId?: string | null): boolean {
  return Boolean(targetRemoteDeviceId) && file.sourceDeviceId === targetRemoteDeviceId &&
    (file.annotated === true || !file.annotationStrokes?.length);
}

function fallsBackToLocalImagePath(file: SerializedAttachedFile): boolean {
  return getAgentInputAttachmentBlockType(file.category, file.ext) === 'image' &&
    !/^(?:xdt-image|cindy-media):\/\//.test(file.url ?? '') &&
    LOCAL_IMAGE_EXTENSIONS.has(/\.[^./\\]+$/.exec(file.path)?.[0].toLowerCase() ?? '');
}

export function countPathsFromOtherDevice(
  sent: readonly SerializedAttachedFile[] | undefined,
  sources: readonly AttachedFile[] | undefined,
  target: 'device' | 'local' | 'ssh',
): number {
  if (!sent || !sources || target === 'ssh') return 0;
  return sent.filter((file, index) => {
    const source = sources[index];
    return Boolean(source?.remoteTargetDeviceId && file.path) &&
      file.path === source?.remoteStagedPath &&
      !file.remoteMaterializedOnTarget &&
      !readLegacyInlineFields(file).base64 &&
      (!file.url || (target === 'local' && fallsBackToLocalImagePath(file)));
  }).length;
}

function remoteInlineImageKey(file: AttachedFile, targetRemoteDeviceId?: string | null): string | undefined {
  if (targetRemoteDeviceId && file.category === 'image' && !file.url && file.base64) {
    return `clipboard://${file.id}`;
  }
  return undefined;
}

export function serializeAttachedFiles(
  files?: readonly AttachedFile[],
  targetRemoteDeviceId?: string | null,
  imageTargetRemoteDeviceId = targetRemoteDeviceId,
): SerializedAttachedFile[] | undefined {
  return files?.map((file) => {
    const legacy = readLegacyInlineFields(file);
    const deviceId = file.category === 'image' ? imageTargetRemoteDeviceId : targetRemoteDeviceId;
    const materializedOnTarget = isRemoteMaterializationValid(file, deviceId);
    const effectiveUrl = materializedOnTarget ? (file.remoteMediaUrl ?? file.url) : file.url;
    const effectivePath = materializedOnTarget
      ? (file.remoteStagedPath ?? file.remoteMediaUrl ?? file.path)
      : remoteInlineImageKey(file, deviceId) ?? file.path;
    return {
      id: file.id,
      name: file.name,
      path: effectivePath,
      ext: file.ext,
      size: file.size,
      category: file.category,
      mimeType: file.mimeType,
      originalName: file.originalName ?? file.name,
      ...(effectiveUrl ? { url: effectiveUrl } : {}),
      ...(materializedOnTarget
        ? { remoteMaterializedOnTarget: true }
        : isOriginalOnTarget(file, deviceId) ? { remoteOriginalIfMissing: true } : {}),
      ...(file.cacheUrlShared && effectiveUrl === file.url ? { cacheUrlShared: true } : {}),
      ...(file.stagedPathShared && effectivePath === file.path ? { stagedPathShared: true } : {}),
      ...(file.annotated || file.baseAnnotated ? { annotated: true } : {}),
      ...(file.annotated && file.annotationRegions?.length
        ? { annotationRegions: file.annotationRegions }
        : {}),
      ...(file.annotated && file.annotationCrop ? { annotationCrop: file.annotationCrop } : {}),
      ...(legacy.base64 && !materializedOnTarget ? { base64: legacy.base64 } : {}),
      ...(legacy.textContent !== undefined ? { textContent: legacy.textContent } : {}),
      ...(legacy.truncated !== undefined ? { truncated: legacy.truncated } : {}),
    };
  });
}

function buildImageAttachment(file: AttachedFile): RenderImageAttachment | null {
  if (file.category !== 'image') return null;
  if (file.url) {
    return {
      url: file.url,
      mimeType: file.mimeType,
      originalName: file.originalName ?? file.name,
      ...(file.annotated && file.annotationSourceUrl && file.annotationStrokes?.length
        ? {
            annotationSourceUrl: file.annotationSourceUrl,
            annotationStrokes: file.annotationStrokes,
          }
        : {}),
    };
  }

  const legacyBase64 = readLegacyInlineFields(file).base64;
  if (!legacyBase64) return null;
  return {
    base64: legacyBase64,
    mimeType: file.mimeType,
    originalName: file.originalName ?? file.name,
  };
}

export function buildUserMessageAttachmentPayload(
  files?: readonly AttachedFile[],
  targetRemoteDeviceId?: string | null,
  imageTargetRemoteDeviceId = targetRemoteDeviceId,
): UserMessageAttachmentPayload {
  const serializedFiles = serializeAttachedFiles(files, targetRemoteDeviceId, imageTargetRemoteDeviceId)?.map((file) => (
    getAgentInputAttachmentBlockType(file.category, file.ext) === 'image'
      ? { ...file, pathOrigin: 'desktop-host' as const }
      : file
  ));
  const imageAttachments = files
    ?.map(buildImageAttachment)
    .filter((image): image is RenderImageAttachment => image !== null);
  const fileAttachments = files
    ?.filter((file) => file.category !== 'image')
    .map((file) => ({ name: file.name, path: file.path }));
  const persistImageRefs = (files ?? []).flatMap((file): PersistedImageRef[] => {
    if (file.category !== 'image') return [];
    const url = isRemoteMaterializationValid(file, imageTargetRemoteDeviceId)
      ? (file.remoteMediaUrl ?? file.url)
      : file.url || remoteInlineImageKey(file, imageTargetRemoteDeviceId);
    if (!url) return [];
    return [{
      url,
      mimeType: file.mimeType,
      originalName: file.originalName ?? file.name,
      ...(file.annotated && file.annotationSourceUrl && file.annotationStrokes?.length
        ? {
            annotationSourceUrl: file.annotationSourceUrl,
            ...persistAnnotationMarks(file.annotationStrokes),
          }
        : {}),
    }];
  });
  const persistFileRefs = (files ?? [])
    .filter((file) => file.category !== 'image')
    .map((file) => {
      const materializedOnTarget =
        Boolean(targetRemoteDeviceId) &&
        file.remoteTargetDeviceId === targetRemoteDeviceId &&
        Boolean(file.remoteMediaUrl || file.remoteStagedPath);
      return {
        name: file.name,
        path: materializedOnTarget ? (file.remoteStagedPath ?? file.path) : file.path,
      };
    });

  return {
    ...(serializedFiles && serializedFiles.length > 0 ? { serializedFiles } : {}),
    ...(imageAttachments && imageAttachments.length > 0 ? { imageAttachments } : {}),
    ...(fileAttachments && fileAttachments.length > 0 ? { fileAttachments } : {}),
    persistImageRefs,
    persistFileRefs,
  };
}

function buildAttachmentBlock(file: SerializedAttachedFile): SdkAttachmentBlock | null {
  const type = getAgentInputAttachmentBlockType(file.category, file.ext);
  const pathOrigin = type === 'image' ? { pathOrigin: 'desktop-host' as const } : {};
  if (file.url) {
    const originalPath = file.path && !file.path.startsWith('clipboard://') && !file.path.startsWith('xdt-image://')
      ? file.path
      : undefined;
    return {
      type,
      path: file.url,
      mimeType: file.mimeType,
      ...pathOrigin,
      originalName: file.originalName ?? file.name,
      ...(originalPath ? { originalPath } : {}),
    };
  }
  if (file.path && !file.path.startsWith('clipboard://')) {
    return {
      type,
      path: file.path,
      mimeType: file.mimeType,
      ...pathOrigin,
      originalName: file.originalName ?? file.name,
    };
  }

  const legacyBase64 = readLegacyInlineFields(file).base64;
  if (legacyBase64) {
    return {
      type,
      base64: legacyBase64,
      mimeType: file.mimeType,
      ...pathOrigin,
      originalName: file.originalName ?? file.name,
    };
  }

  return null;
}

export function buildMakerUserContentBlocks(
  text: string,
  mentions?: readonly MentionedResource[],
  files?: readonly SerializedAttachedFile[],
): SdkUserContentBlock[] {
  const blocks: SdkUserContentBlock[] = [];
  if (text.length > 0) {
    blocks.push({ type: 'text', text });
  }

  for (const mention of mentions ?? []) {
    blocks.push({
      type: 'mention',
      name: mention.name,
      path: mention.path,
      kind: mention.type,
    });
  }

  for (const file of files ?? []) {
    const block = buildAttachmentBlock(file);
    if (block) blocks.push(block);
  }

  return blocks;
}

export function buildMakerUserMessage(
  text: string,
  mentions?: readonly MentionedResource[],
  files?: readonly SerializedAttachedFile[],
): MakerUserMessage {
  const blocks = buildMakerUserContentBlocks(text, mentions, files);
  const firstBlock = blocks[0];
  if (blocks.length === 1 && firstBlock?.type === 'text') {
    return { type: 'user', content: firstBlock.text };
  }
  return { type: 'user', content: blocks };
}
