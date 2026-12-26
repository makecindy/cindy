import { describe, expect, it } from 'vitest';
import { attachmentPreviewKind } from '../attachmentPreview.js';

describe('attachmentPreviewKind', () => {
  it.each([
    ['opaque-image', 'Image/PNG', 'image'],
    ['opaque-video', 'VIDEO/MP4', 'video'],
    ['opaque-audio', 'Audio/MPEG', 'audio'],
    ['opaque-parameterized', ' Image/PNG ; charset=binary ', 'image'],
    ['opaque-empty-mime', '  ', 'file'],
    ['opaque-non-media', ' Application/JSON ', 'file'],
  ] as const)('classifies %s with MIME %s as %s', (name, mimeType, kind) => {
    expect(attachmentPreviewKind(name, mimeType)).toBe(kind);
  });

  it('keeps webm audio hints ahead of the video fallback', () => {
    expect(attachmentPreviewKind('clip.webm', ' AUDIO/WEBM ; codecs=opus ')).toBe('audio');
    expect(attachmentPreviewKind('clip.webm', ' Video/WebM ')).toBe('video');
  });

  it('keeps explicit file extensions ahead of conflicting MIME hints', () => {
    expect(attachmentPreviewKind('photo.png', 'video/mp4')).toBe('image');
    expect(attachmentPreviewKind('clip.mp4', 'audio/mpeg')).toBe('video');
    expect(attachmentPreviewKind('track.mp3', 'image/png')).toBe('audio');
    expect(attachmentPreviewKind('notes.txt', 'image/png')).toBe('text');
  });

  it('keeps an extensionless file without a MIME hint as a file', () => {
    expect(attachmentPreviewKind('opaque-id')).toBe('file');
  });
});
