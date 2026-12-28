import { describe, expect, it } from 'vitest';
import { attachmentPreviewKind, hasVideoCover } from '../attachmentPreview.js';

it.each([
  ['xdt-file://open?path=%2Fwork%2F%E5%AF%B9%E6%AF%94%20100%25.MP4', true],
  ['xdt-file://local/?path=C%3A%5Cwork%5Cclip.mov&v=2', true],
  ['xdt-file://open?path=%2Fwork%2Fclip.mp4&sessionId=s&remoteHostId=h&workdir=%2Fwork', false],
  ['xdt-file://open?path=%2Fwork%2Fphoto.png', false],
  ['xdt-video://sess/clip.mp4', false],
  ['https://example.com/?path=%2Fclip.mp4', false],
])('asks for a video cover of %s: %s', (url, expected) => {
  expect(hasVideoCover(url)).toBe(expected);
});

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
