import { beforeAll, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import {
  buildAttachmentPayload,
  buildFilePayload,
  attachmentFileForShare,
  resolveAttachmentPreviewSource,
  buildDiffPayload,
  buildMediaPayload,
  buildMermaidPayload,
  buildToolResultPayload,
  formatDiffPayload,
  formatDiffPayloadRows,
  formatDiffPayloadView,
  formatMediaActionNotice,
  filePayloadPreviewKind,
  filePayloadPreviewName,
  imagePreviewPayloadForFile,
  isPayloadDesktopLocalMediaUrl,
  isPayloadDirectPreviewableUrl,
  payloadMediaKindLabel,
  summarizeMessagePayloadBody,
  summarizeMessagePayloadPreview,
} from '@/session/messagePayload';
import { ComposerAttachmentPreview } from '@/session/ComposerAttachmentPreview';
import { resolveMobileRemoteMedia, type ResolveRemoteMediaFn } from '@/session/remoteMedia';

vi.mock('@/session/ImageLightbox', () => ({ ImageLightbox: () => null }));
vi.mock('@/session/RemoteAttachmentPreview', () => ({ RemoteAttachmentPreview: () => null }));

import type { NormalizedRemoteMessage } from '@/session/messageNormalize';

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});

describe('messagePayload', () => {
  it('formats full diff payloads without losing later segments', () => {
    const diff = {
      filePath: '/repo/app.ts',
      insertions: 3,
      deletions: 2,
      segments: [
        { key: 'edit:0', oldString: 'old A\nold B', newString: 'new A' },
        { key: 'edit:1', oldString: '', newString: 'new C\nnew D', label: 'Second edit' },
      ],
    };

    expect(formatDiffPayload(diff)).toBe(
      '/repo/app.ts\n\n'
      + '+3 / -2 行\n\n'
      + 'Edit 1/2\n'
      + '- old A\n'
      + '- old B\n'
      + '+ new A\n\n'
      + 'Second edit\n'
      + '+ new C\n'
      + '+ new D',
    );

    expect(buildDiffPayload(diff)).toMatchObject({
      kind: 'diff',
      title: '/repo/app.ts',
      body: expect.stringContaining('Second edit'),
    });

    expect(formatDiffPayloadRows(diff).map((row) => [row.kind, row.text])).toEqual([
      ['header', '/repo/app.ts'],
      ['stats', '+3 / -2 行'],
      ['segment', 'Edit 1/2'],
      ['delete', '- old A'],
      ['delete', '- old B'],
      ['add', '+ new A'],
      ['segment', 'Second edit'],
      ['add', '+ new C'],
      ['add', '+ new D'],
    ]);

    expect(formatDiffPayloadView(diff)).toEqual({
      filePath: '/repo/app.ts',
      stats: '+3 / -2 行',
      sections: [
        {
          key: 'edit:0',
          label: 'Edit 1/2',
          oldLines: [
            { key: 'edit:0:old:0', lineNumber: 1, text: 'old A' },
            { key: 'edit:0:old:1', lineNumber: 2, text: 'old B' },
          ],
          newLines: [
            { key: 'edit:0:new:0', lineNumber: 1, text: 'new A' },
          ],
        },
        {
          key: 'edit:1',
          label: 'Second edit',
          oldLines: [],
          newLines: [
            { key: 'edit:1:new:0', lineNumber: 1, text: 'new C' },
            { key: 'edit:1:new:1', lineNumber: 2, text: 'new D' },
          ],
        },
      ],
    });
  });

  it('builds full tool-result payloads from normalized tool messages', () => {
    const payload = buildToolResultPayload({
      key: 'read',
      kind: 'tool',
      role: 'tool_use',
      label: 'Read',
      body: 'Read(/repo/app.ts)',
      secondaryBody: 'line 1\nline 2\nline 3',
      align: 'agent',
      createdAt: '2026-01-01T00:00:00.000Z',
      source: {
        id: 'read',
        clientId: 'read',
        sessionId: 's1',
        role: 'tool_use',
        toolUseId: 'read',
        content: {},
        agentMeta: null,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    } satisfies NormalizedRemoteMessage);

    expect(payload).toEqual({
      kind: 'text',
      title: 'Read 输出',
      body: 'line 1\nline 2\nline 3',
    });
  });

  it('keeps remote media as a pending mobile resolver payload', () => {
    const payload = buildMediaPayload({
      kind: 'image',
      url: 'xdt-image://lizi-art-media-images/a.png',
      previewable: false,
    }, 'a.png');
    expect(payload).toMatchObject({
      kind: 'media',
      title: 'a.png',
      body: expect.stringContaining('移动端会尝试从远程电脑取回媒体'),
    });
    expect(summarizeMessagePayloadBody(payload).media).toMatchObject({
      kindLabel: '图片',
      needsRemoteFetch: true,
      canInlineDirectImage: false,
    });

    expect(buildAttachmentPayload({
      kind: 'image',
      name: 'photo.png',
      previewable: true,
      uri: 'data:image/png;base64,aaa',
    })).toMatchObject({
      kind: 'media',
      media: {
        kind: 'image',
        title: 'photo.png',
        url: 'data:image/png;base64,aaa',
      },
      title: 'photo.png',
    });
    expect(summarizeMessagePayloadBody(buildAttachmentPayload({
      kind: 'image',
      name: 'photo.png',
      previewable: true,
      uri: 'data:image/png;base64,aaa',
    }))).toMatchObject({
      bodyText: '内联图片数据 · PNG · 2 B',
      media: {
        canInlineDirectImage: true,
        directPreviewable: true,
      },
    });
    expect(summarizeMessagePayloadPreview(buildAttachmentPayload({
      kind: 'image',
      name: 'photo.png',
      previewable: true,
      uri: 'data:image/png;base64,aaa',
    }))).toMatchObject({
      previewText: '内联图片数据 · PNG · 2 B',
    });

    expect(buildAttachmentPayload({
      kind: 'file',
      name: 'spec.md',
      path: '/repo/spec.md',
      previewable: false,
    })).toEqual({
      kind: 'file',
      title: 'spec.md',
      body: '/repo/spec.md',
      sourcePath: '/repo/spec.md',
    });

    expect(buildAttachmentPayload({
      kind: 'file',
      name: 'voice.ogg',
      path: 'cindy-media://blobs/aa11bb22.ogg',
      mimeType: 'audio/ogg',
      previewable: false,
    })).toMatchObject({
      kind: 'media',
      media: {
        kind: 'audio',
        previewable: false,
        url: 'cindy-media://blobs/aa11bb22.ogg',
      },
    });
  });

  it('surfaces desktop media actions as read-only mobile guidance', () => {
    const media = {
      kind: 'image' as const,
      url: 'xdt-image://lizi-art-media-images/a.png',
      previewable: false,
      actions: {
        provider: 'mivo' as const,
        jobId: 'job-1',
        buttons: [
          { customId: 'MJ::JOB::upsample::1::abc' },
          { customId: 'MJ::JOB::variation::2::abc', label: 'V2' },
        ],
      },
    };

    expect(formatMediaActionNotice(media)).toBe([
      '电脑端为这个媒体提供了后续操作。',
      '可用操作：U1 / V2',
      '手机上暂时只能查看这些操作，请在电脑端操作。',
    ].join('\n'));
    expect(buildMediaPayload(media, 'a.png').body).toContain('可用操作：U1 / V2');
  });

  it('builds full Mermaid source payloads', () => {
    expect(buildMermaidPayload('graph TD\nA --> B')).toEqual({
      kind: 'mermaid',
      title: 'Mermaid 图表源码',
      body: 'graph TD\nA --> B',
    });
  });

  it('exposes shared payload body presentation through the mobile adapter', () => {
    const payload = buildMediaPayload({
      kind: 'video',
      url: 'https://example.com/video.mp4',
      previewable: true,
    }, 'video.mp4');

    expect(summarizeMessagePayloadBody(payload).media).toMatchObject({
      canDirectOpen: true,
      canInlineDirectPlayer: true,
      kindLabel: '视频',
    });
    expect(summarizeMessagePayloadPreview(payload)).toMatchObject({
      actionKind: 'open-url',
      actionLabel: '预览媒体',
      canInlinePreview: true,
      detail: '可直接预览',
      severity: 'neutral',
    });
    expect(payloadMediaKindLabel('audio')).toBe('音频');
    expect(isPayloadDesktopLocalMediaUrl('xdt-file://artifact')).toBe(true);
    expect(isPayloadDirectPreviewableUrl('https://example.com/image.png')).toBe(true);
  });
});

describe('attachment preview source', () => {
  it.each(['https://media.example.invalid/clip.mp3', 'data:audio/mpeg;base64,SUQz'])('plays direct audio %s without remote fetching', async (url) => {
    const resolve = vi.fn();
    const payload = buildMediaPayload({ kind: 'audio', url, previewable: false, mimeType: 'audio/mpeg' }, 'clip.mp3');
    await expect(resolveAttachmentPreviewSource(payload, resolve, new AbortController().signal))
      .resolves.toEqual({ url, mimeType: 'audio/mpeg' });
    expect(resolve).not.toHaveBeenCalled();
  });
  it('preserves remote audio kind and passes through explicit refresh and cancellation', async () => {
    const signal = new AbortController().signal;
    const resolved = { url: 'data:audio/wav;base64,UklGRg==', mimeType: 'audio/wav' };
    const resolve = vi.fn().mockResolvedValue(resolved);
    const payload = buildMediaPayload({ kind: 'audio', url: `cindy-media://blobs/${'a'.repeat(64)}.wav`, previewable: false }, 'clip.wav');
    await expect(resolveAttachmentPreviewSource(payload, resolve, signal, true)).resolves.toBe(resolved);
    expect(resolve).toHaveBeenCalledExactlyOnceWith(
      { kind: 'audio', url: payload.media.url, previewable: false }, { front: true, signal, forceRefresh: true },
    );
  });
});

describe('audio attachments sent as files', () => {
  it('streams for playback and exports the saved copy for sharing', async () => {
    const signal = new AbortController().signal;
    const resolve = vi.fn().mockResolvedValue({ url: 'https://media.example.invalid/voice.mp3' });
    const payload = buildFilePayload('voice.mp3', '/out/voice.mp3');
    const url = 'xdt-file://open?path=%2Fout%2Fvoice.mp3';
    await resolveAttachmentPreviewSource(payload, resolve, signal);
    expect(resolve).toHaveBeenLastCalledWith({ kind: 'audio', url, previewable: false }, { front: true, signal });
    await attachmentFileForShare(payload, resolve)!(signal);
    expect(resolve).toHaveBeenLastCalledWith({ kind: 'file', url, previewable: false }, { front: true, signal });
  });
});

describe('Windows attachment fetching', () => {
  it('fetches message and draft documents through the host-file protocol', async () => {
    const fetchRemoteMedia = vi.fn(async () => ({ ossKey: 'fixture/document', mimeType: 'text/plain', size: 20 }));
    const presignGet = vi.fn(async () => ({ getUrl: 'https://fixture.invalid/document', expiresAt: '2099-01-01T00:00:00Z' }));
    const resolve: ResolveRemoteMediaFn = (media, opts) => resolveMobileRemoteMedia(media, { fetchRemoteMedia, presignGet }, opts);
    const signal = new AbortController().signal;
    for (const extension of ['pdf', 'md', 'txt', 'html', 'json', 'csv']) {
      for (const source of [`D:\\Cindy 附件\\sample.${extension}`, `d:/Cindy 附件/sample.${extension}`]) {
        const message = () => resolveAttachmentPreviewSource(buildFilePayload(`sample.${extension}`, source), resolve, signal);
        const draft = ComposerAttachmentPreview({
          attachments: [{ id: 'doc', name: `sample.${extension}`, path: source, ext: extension, size: 20, category: 'text', mimeType: 'text/plain' }],
          images: [], selectedId: 'doc', annotation: { submitLabel: 'Save', onSubmit() {} }, resolveRemoteMedia: resolve, onClose() {},
        })!;
        for (const fetch of [message, () => draft.props.children.props.resolve(signal)]) {
          fetchRemoteMedia.mockClear();
          await expect(fetch()).resolves.toMatchObject({ url: 'https://fixture.invalid/document' });
          expect(fetchRemoteMedia).toHaveBeenCalledExactlyOnceWith(
            `xdt-file://open?path=${encodeURIComponent(source)}`, { signal },
          );
        }
      }
    }
  });

  it('preserves existing URI sources and POSIX paths, and allows a failed fetch to retry', async () => {
    const signal = new AbortController().signal;
    const fetchRemoteMedia = vi.fn(async () => ({ ossKey: 'fixture/document', mimeType: 'text/plain', size: 20 }));
    const presignGet = vi.fn(async () => ({ getUrl: 'https://fixture.invalid/document', expiresAt: '2099-01-01T00:00:00Z' }));
    const resolve: ResolveRemoteMediaFn = (media, opts) => resolveMobileRemoteMedia(media, { fetchRemoteMedia, presignGet }, opts);
    for (const source of ['/home/cindy/report.txt', 'xdt-file://open?path=D%3A%2Freport.txt', 'cindy-media://blobs/aa11bb22.txt']) {
      fetchRemoteMedia.mockClear();
      await expect(resolveAttachmentPreviewSource(buildFilePayload('report.txt', source), resolve, signal))
        .resolves.toMatchObject({ url: 'https://fixture.invalid/document' });
      expect(fetchRemoteMedia).toHaveBeenCalledExactlyOnceWith(
        source.startsWith('/') ? 'xdt-file://open?path=%2Fhome%2Fcindy%2Freport.txt' : source, { signal },
      );
    }
    const failure = new Error('host offline');
    fetchRemoteMedia.mockRejectedValueOnce(failure);
    const payload = buildFilePayload('report.txt', 'C:/report.txt');
    await expect(resolveAttachmentPreviewSource(payload, resolve, signal)).rejects.toBe(failure);
    await expect(resolveAttachmentPreviewSource(payload, resolve, signal)).resolves.toMatchObject({ url: 'https://fixture.invalid/document' });
    const passthrough = vi.fn();
    for (const source of ['https://fixture.invalid/a.txt', 'data:text/plain;base64,YQ==', 'custom:opaque']) {
      await resolveAttachmentPreviewSource(buildFilePayload('report.txt', source), passthrough, signal);
      expect(passthrough).toHaveBeenLastCalledWith({ kind: 'file', url: source, previewable: false }, { front: true, signal });
    }
  });

  it('routes file payloads identified as audio by title or source path with kind audio', async () => {
    const signal = new AbortController().signal;
    const resolve = vi.fn(async () => ({
      url: 'http://127.0.0.1:41234/' + 'a'.repeat(43),
      ossKey: '',
      mimeType: 'audio/mpeg',
      size: 1024,
      expiresAt: '2099-01-01T00:00:00Z',
      previewable: true,
    }));
    await resolveAttachmentPreviewSource(buildFilePayload('voice.mp3', 'D:\\audio\\voice.mp3'), resolve, signal);
    expect(resolve).toHaveBeenLastCalledWith(
      { kind: 'audio', url: `xdt-file://open?path=${encodeURIComponent('D:\\audio\\voice.mp3')}`, previewable: false },
      { front: true, signal },
    );
    await resolveAttachmentPreviewSource(buildFilePayload('recording', 'xdt-file://open?path=%2Faudio%2Fclip.flac'), resolve, signal, true);
    expect(resolve).toHaveBeenLastCalledWith(
      { kind: 'audio', url: 'xdt-file://open?path=%2Faudio%2Fclip.flac', previewable: false },
      { front: true, signal, forceRefresh: true },
    );
  });
});

describe('file payload preview kind and name fallback', () => {
  const imageUrl = 'xdt-file://open?path=D%3A%5Cproject%5Ccindy%5Cdocs%5C01-%E5%B0%81%E9%9D%A2.png';
  const rawWindowsImageWithHash = 'D:\\project\\draft#1\\01-封面.png';
  const markdownUrl = 'xdt-file://open?path=%2Fdocs%2F%E6%96%87%E6%A1%88.md';

  it('detects preview kind from the source path when the display title has no extension', () => {
    expect(filePayloadPreviewKind('贴图1-封面', imageUrl)).toBe('image');
    expect(filePayloadPreviewKind('01-封面.png', imageUrl)).toBe('image');
    expect(filePayloadPreviewKind('贴图1-封面', rawWindowsImageWithHash)).toBe('image');
    expect(filePayloadPreviewKind('贴图文案 + 发布说明', markdownUrl)).toBe('markdown');
    expect(filePayloadPreviewKind('演示录像', 'xdt-file://open?path=%2Fdocs%2Fdemo.mp4')).toBe('video');
    expect(filePayloadPreviewKind('语音播报', 'D:\\audio\\#1\\voice.mp3')).toBe('audio');
    expect(filePayloadPreviewKind('附件', 'https://fixture.invalid/download')).toBe('file');
  });

  it('falls back preview name to the source basename only when the title lacks a preview extension', () => {
    expect(filePayloadPreviewName('01-封面.png', imageUrl)).toBe('01-封面.png');
    expect(filePayloadPreviewName('贴图1-封面', imageUrl)).toBe('01-封面.png');
    expect(filePayloadPreviewName('贴图1-封面', rawWindowsImageWithHash)).toBe('01-封面.png');
    expect(filePayloadPreviewName('贴图文案 + 发布说明', markdownUrl)).toBe('文案.md');
    expect(filePayloadPreviewName('附件', 'https://fixture.invalid/download')).toBe('附件');
  });

  it('converts image file payloads to image media previews even without an extension in the title', () => {
    expect(imagePreviewPayloadForFile(buildFilePayload('贴图1-封面', imageUrl))).toMatchObject({
      kind: 'media',
      title: '贴图1-封面',
      media: { kind: 'image', url: imageUrl, previewable: false },
    });
    expect(imagePreviewPayloadForFile(buildFilePayload('贴图1-封面', rawWindowsImageWithHash))).toMatchObject({
      kind: 'media',
      title: '贴图1-封面',
      media: {
        kind: 'image',
        url: `xdt-file://open?path=${encodeURIComponent(rawWindowsImageWithHash)}`,
        previewable: false,
      },
    });
    expect(imagePreviewPayloadForFile(buildFilePayload('贴图文案 + 发布说明', markdownUrl))).toMatchObject({
      kind: 'file',
      title: '贴图文案 + 发布说明',
    });
  });
});
