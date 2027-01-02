import { describe, expect, it } from 'vitest';
import {
  deriveLegacySessionImageUrl,
  isReservedXdtImageHost,
  managedFileAttachmentUrl,
  parseCanonicalCindyMediaBlobUrl,
  parseCanonicalSessionImageUrl,
} from '../managedAttachmentRef.js';

describe('managedAttachmentRef', () => {
  const hash = 'a'.repeat(64);
  const sessionId = 'beb118ea-ed99-4b76-b6c3-588374638885';
  const rotatedId = '11111111-2222-4333-8444-555555555555';
  const filename = '046e1625-4f74-4a25-bd0a-e863eea456b0-1798605140059.svg';

  it('parses canonical cindy-media blob URLs and rejects malformed variants', () => {
    expect(parseCanonicalCindyMediaBlobUrl(`cindy-media://blobs/${hash}.svg`)).toEqual({
      hash,
      ext: '.svg',
      url: `cindy-media://blobs/${hash}.svg`,
    });
    expect(parseCanonicalCindyMediaBlobUrl(`cindy-media://blobs/${hash}.mp3`)).toEqual({
      hash,
      ext: '.mp3',
      url: `cindy-media://blobs/${hash}.mp3`,
    });
    for (const invalid of [
      '',
      null,
      `cindy-media://blobs/${hash}.pdf`,
      `cindy-media://blobs/${hash}.txt`,
      `cindy-media://blobs/${hash}.svg?x=1`,
      `cindy-media://blobs/${hash}.svg#frag`,
      `cindy-media://blobs/${hash.toUpperCase()}.svg`,
      `cindy-media://blobs/${hash.slice(0, 63)}.svg`,
      `cindy-media://other/${hash}.svg`,
      `cindy-media://blobs/${hash}`,
    ]) {
      expect(parseCanonicalCindyMediaBlobUrl(invalid)).toBeNull();
    }
  });

  it('parses canonical session xdt-image URLs and rejects reserved hosts, metadata, and extras', () => {
    const valid = `xdt-image://${sessionId}/${filename}`;
    expect(parseCanonicalSessionImageUrl(valid)).toEqual({
      sessionId,
      filename,
      url: valid,
    });
    expect(isReservedXdtImageHost('feishu-media-images')).toBe(true);
    expect(isReservedXdtImageHost(sessionId)).toBe(false);

    for (const invalid of [
      '',
      `xdt-image://feishu-media-images/doc.jpg`,
      `xdt-image://feishu-media-files/doc.pdf`,
      `xdt-image://lizi-confluence-attachments/att.png`,
      `xdt-image://lizi-jira-attachments/att.png`,
      `xdt-image://lizi-art-media-images/art.png`,
      `xdt-image://${sessionId}/${filename}?v=1`,
      `xdt-image://${sessionId}/${filename}#top`,
      `xdt-image://user@${sessionId}/${filename}`,
      `xdt-image://${sessionId}:8080/${filename}`,
      `xdt-image://${sessionId}/${filename}.xdt-meta.json`,
      `xdt-image://${sessionId}/archive.zip.contents`,
      `xdt-image://${sessionId}/..%2Fsecret.svg`,
      `xdt-image://${sessionId}/sub%2Ffile.svg`,
      `xdt-image://${sessionId}/`,
      `xdt-image://${sessionId}/%E0%A4%A.svg`,
      `xdt-image://../${filename}`,
    ]) {
      expect(parseCanonicalSessionImageUrl(invalid)).toBeNull();
    }
  });

  it('derives session-scoped xdt-image URLs from legacy POSIX and Windows cache paths', () => {
    const allowed = new Set([sessionId, rotatedId]);
    expect(
      deriveLegacySessionImageUrl(
        `/home/xdanger/.config/Cindy/cc-agent/images/${sessionId}/${filename}`,
        allowed,
      ),
    ).toBe(`xdt-image://${sessionId}/${filename}`);
    expect(
      deriveLegacySessionImageUrl(
        `C:\\Users\\alice\\AppData\\Roaming\\Cindy\\cc-agent\\images\\${rotatedId}\\report.pdf`,
        allowed,
      ),
    ).toBe(`xdt-image://${rotatedId}/report.pdf`);

    for (const rejected of [
      `/home/xdanger/.config/Cindy/cc-agent/images/other-session/${filename}`,
      `/home/xdanger/.config/Cindy/cc-agent/images/${sessionId}/${filename}.xdt-meta.json`,
      `/home/xdanger/.config/Cindy/cc-agent/images/${sessionId}/folder.contents`,
      `/home/xdanger/.config/Cindy/cc-agent/images/feishu-media-files/doc.pdf`,
      `/home/xdanger/.config/Cindy/cc-agent/images/${sessionId}/sub/${filename}`,
      `/home/xdanger/.config/Cindy/cc-agent/images/${sessionId}/../${filename}`,
      `/home/xdanger/.config/Cindy/cc-agent/images/${sessionId}/`,
      `/etc/passwd`,
      `relative/cc-agent/images/${sessionId}/${filename}`,
      `/home/xdanger/.config/Cindy/cc-agent/images/${sessionId}/bad\nname.svg`,
    ]) {
      expect(deriveLegacySessionImageUrl(rejected, allowed)).toBeUndefined();
    }
    expect(
      deriveLegacySessionImageUrl(
        `/home/xdanger/.config/Cindy/cc-agent/images/${sessionId}/${filename}`,
        new Set(),
      ),
    ).toBeUndefined();
  });

  it('resolves managed file URLs with session scoping and drops unmanaged or cross-session entries', () => {
    const allowed = new Set([sessionId]);
    const ownUrl = `xdt-image://${sessionId}/${filename}`;
    const otherUrl = `xdt-image://${rotatedId}/${filename}`;
    const blobUrl = `cindy-media://blobs/${hash}.mp3`;
    const unsupportedBlobUrl = `cindy-media://blobs/${hash}.pdf`;

    expect(managedFileAttachmentUrl({ name: 'Logo.svg', url: ownUrl }, allowed)).toBe(ownUrl);
    expect(managedFileAttachmentUrl({ name: 'Logo.svg', url: otherUrl }, allowed)).toBeUndefined();
    expect(managedFileAttachmentUrl({ name: 'Logo.svg', url: otherUrl })).toBe(otherUrl);
    expect(managedFileAttachmentUrl({ name: 'voice.mp3', url: blobUrl }, allowed)).toBe(blobUrl);
    expect(managedFileAttachmentUrl({ name: 'voice.mp3', path: blobUrl }, allowed)).toBe(blobUrl);
    expect(managedFileAttachmentUrl({ name: 'doc.pdf', url: unsupportedBlobUrl }, allowed)).toBeUndefined();
    expect(
      managedFileAttachmentUrl(
        {
          name: 'doc.pdf',
          url: unsupportedBlobUrl,
          path: `/home/xdanger/.config/Cindy/cc-agent/images/${sessionId}/doc.pdf`,
        },
        allowed,
      ),
    ).toBe(`xdt-image://${sessionId}/doc.pdf`);
    expect(
      managedFileAttachmentUrl(
        {
          name: 'Logo.svg',
          path: `/home/xdanger/.config/Cindy/cc-agent/images/${sessionId}/${filename}`,
        },
        allowed,
      ),
    ).toBe(ownUrl);
    expect(
      managedFileAttachmentUrl(
        {
          name: 'Logo.svg',
          path: `/home/xdanger/.config/Cindy/cc-agent/images/${sessionId}/${filename}`,
        },
        undefined,
      ),
    ).toBeUndefined();
    expect(
      managedFileAttachmentUrl({ name: 'secret.txt', path: '/etc/passwd', url: 'file:///etc/passwd' }, allowed),
    ).toBeUndefined();
  });
});
