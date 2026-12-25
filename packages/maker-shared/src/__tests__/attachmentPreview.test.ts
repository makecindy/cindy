import { describe, expect, it } from 'vitest';
import { previewSourceName } from '../attachmentPreview.js';

describe('previewSourceName', () => {
  const localUrl = (scheme: string, path: string) =>
    `${scheme}://local/?path=${encodeURIComponent(path)}`;

  it.each([
    ['xdt-file', '/Users/me/增长50%.mp4', '增长50%.mp4'],
    ['xdt-file', '/Users/me/report%20final.png', 'report%20final.png'],
    ['xdt-audio', 'C:\\media\\100%.mp3', '100%.mp3'],
    ['xdt-file', '/Users/me/普通 文件.png', '普通 文件.png'],
  ])('keeps the real name of a %s source at %s', (scheme, path, expected) => {
    expect(previewSourceName(localUrl(scheme, path), 'fallback')).toBe(expected);
  });

  it('decodes a remote name and never exposes the query when decoding fails', () => {
    expect(previewSourceName('https://cdn.test/a/my%20clip.mp4?sig=1', 'video')).toBe('my clip.mp4');
    expect(previewSourceName('https://cdn.test/a/100%.mp4?sig=a/b', 'video')).toBe('100%.mp4');
  });

  it('keeps spaces and non-ASCII names when a remote name also contains a literal percent', () => {
    expect(previewSourceName('https://cdn.test/a/my 100%.mp4?sig=1', 'video')).toBe('my 100%.mp4');
    expect(previewSourceName('https://cdn.test/a/增长50%.mp4', 'video')).toBe('增长50%.mp4');
  });

  it('falls back when the source carries no name', () => {
    expect(previewSourceName('data:image/png;base64,AA==', 'image')).toBe('image');
    expect(previewSourceName('xdt-file://local/', 'image')).toBe('image');
    expect(previewSourceName('https://cdn.test/', 'image')).toBe('image');
  });
});
