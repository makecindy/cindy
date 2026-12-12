import { isGhostProviderId } from '@cindy/plugin-protocol';

export function pluginComposerProviderId(value: string | null | undefined): string | null | undefined {
  return value == null || isGhostProviderId(value) ? value : undefined;
}

export function pluginComposerAttachmentName(value: string | undefined): string | undefined {
  const basename = value?.split(/[\\/]/).pop();
  return basename && !/[:\x00-\x1f]/.test(basename) ? basename : undefined;
}

export function pluginComposerAttachmentMimeType(value: string | undefined): string | undefined {
  const mimeType = value?.split(';', 1)[0].trim();
  return mimeType && /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(mimeType) ? mimeType : undefined;
}
