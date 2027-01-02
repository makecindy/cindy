import { previewSourceName } from '@cindy/maker-shared/attachment-preview';

const AUDIO_MIME_BY_EXT: Record<string, string> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  aac: 'audio/aac',
  flac: 'audio/flac',
  opus: 'audio/opus',
  webm: 'audio/webm',
};

export function inferAudioMimeType(mimeType: string | undefined, source?: string): string {
  const normalized = typeof mimeType === 'string' ? mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? '' : '';
  if (/^audio\/[a-z0-9._+-]+$/i.test(normalized) && normalized.length <= 128) {
    return normalized;
  }
  if (source) {
    const name = previewSourceName(source, '');
    const dot = name.lastIndexOf('.');
    const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
    const mapped = AUDIO_MIME_BY_EXT[ext];
    if (mapped) return mapped;
  }
  if (/^[a-z0-9._+-]+\/[a-z0-9._+-]+$/i.test(normalized) && normalized.length <= 128) {
    return normalized;
  }
  return 'application/octet-stream';
}
