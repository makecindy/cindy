import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  buildAttachmentPayload,
  buildDiffPayload,
  buildFilePayload,
  buildMediaPayload,
  buildMermaidPayload,
  buildPayloadToolDiff,
  buildTextPayload,
  extractPayloadToolResultMedia,
  extractPayloadTurnEndCardIds,
  formatDiffPayload,
  formatDiffPayloadRows,
  formatDiffPayloadView,
  formatMediaActionNotice,
  formatPayloadToolUseSummary,
  isPayloadDesktopLocalMediaUrl,
  isPayloadDirectPreviewableUrl,
  parseToolResultPayload,
  payloadMediaKindLabel,
  summarizeMessagePayloadBody,
  summarizeMessagePayloadPreview,
  summarizeMessagePayload,
  type PayloadToolDiffLike,
} from '../payloadSummary';
import { formatByteSize } from '../filePreview';
import { formatToolResultCompactionBytes } from '../toolResultCompaction';

describe('payloadSummary', () => {
  const diff: PayloadToolDiffLike = {
    filePath: '/repo/app.ts',
    insertions: 3,
    deletions: 2,
    segments: [
      { key: 'edit:0', oldString: 'old A\nold B', newString: 'new A' },
      { key: 'edit:1', oldString: '', newString: 'new C\nnew D', label: 'Second edit' },
    ],
  };

  it('formats full diff payloads and stable compare sections', () => {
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

  it('projects desktop tool inputs into summaries and diff payloads', () => {
    expect(formatPayloadToolUseSummary('Read', { file_path: '/repo/src/app.ts' })).toBe(
      'Read(/repo/src/app.ts)',
    );
    expect(formatPayloadToolUseSummary('Bash', {
      command: 'pnpm --filter mobile test -- --runInBand --very-long-argument',
    })).toBe('Bash(pnpm --filter mobile test -- --runInBand --very-long-argu...)');
    expect(formatPayloadToolUseSummary('UnknownTool', { value: 'x' })).toBe('UnknownTool()');
    expect(
      formatPayloadToolUseSummary('collab:wait', {
        senderThreadId: '019d8f44-1111-7222-8333-444444444444',
        receiverThreadIds: [],
      }),
    ).toBe('');
    expect(
      formatPayloadToolUseSummary('collab:wait', {
        targets: ['scout', 'reviewer'],
        targetCount: 2,
      }),
    ).toBe('scout, reviewer');
    expect(
      formatPayloadToolUseSummary('collab:sendInput', {
        targets: ['scout'],
        prompt: 'Verify the build',
      }),
    ).toBe('Verify the build');

    expect(buildPayloadToolDiff('Edit', {
      file_path: '/repo/app.ts',
      old_string: 'old A\nold B',
      new_string: 'new A',
    })).toEqual({
      deletions: 2,
      filePath: '/repo/app.ts',
      insertions: 1,
      segments: [{ key: 'edit:0', oldString: 'old A\nold B', newString: 'new A' }],
    });

    expect(buildPayloadToolDiff('Write', {
      file_path: '/repo/new.ts',
      content: 'line A\nline B',
    })).toEqual({
      deletions: 0,
      filePath: '/repo/new.ts',
      insertions: 2,
      segments: [{ key: 'write:0', oldString: '', newString: 'line A\nline B' }],
    });

    expect(buildPayloadToolDiff('MultiEdit', {
      file_path: '/repo/app.ts',
      edits: [
        { old_string: 'a', new_string: 'b' },
        { old_string: '', new_string: 'c\nd' },
      ],
    })).toEqual({
      deletions: 1,
      filePath: '/repo/app.ts',
      insertions: 3,
      segments: [
        { key: 'edit:0', oldString: 'a', newString: 'b', label: 'Edit 1/2' },
        { key: 'edit:1', oldString: '', newString: 'c\nd', label: 'Edit 2/2' },
      ],
    });

    // 中间空行计入改动行；结尾换行不额外多算一行。
    expect(buildPayloadToolDiff('Write', { file_path: '/repo/a.txt', content: 'a\n\nb' })?.insertions).toBe(3);
    expect(buildPayloadToolDiff('Write', { file_path: '/repo/a.txt', content: 'a\n' })?.insertions).toBe(1);

    expect(buildPayloadToolDiff('Read', { file_path: '/repo/app.ts' })).toBeUndefined();
    expect(buildPayloadToolDiff('Edit', { old_string: 'a', new_string: 'b' })).toBeUndefined();
  });

  it('builds pi edit diffs from both the declared edits[] and the legacy top-level shape', () => {
    // 声明 schema 形态:{ path, edits: [{ oldText, newText }] }。
    expect(buildPayloadToolDiff('edit', {
      path: '/repo/app.ts',
      edits: [
        { oldText: 'a', newText: 'b' },
        { oldText: '', newText: 'c\nd' },
      ],
    })).toEqual({
      deletions: 1,
      filePath: '/repo/app.ts',
      insertions: 3,
      segments: [
        { key: 'edit:0', oldString: 'a', newString: 'b', label: 'Edit 1/2' },
        { key: 'edit:1', oldString: '', newString: 'c\nd', label: 'Edit 2/2' },
      ],
    });

    // legacy 顶层单段:{ path, oldText, newText } —— 必须产出真实 diff 而非空段。
    expect(buildPayloadToolDiff('edit', {
      path: '/repo/app.ts',
      oldText: 'old A\nold B',
      newText: 'new A',
    })).toEqual({
      deletions: 2,
      filePath: '/repo/app.ts',
      insertions: 1,
      segments: [{ key: 'edit:0', oldString: 'old A\nold B', newString: 'new A' }],
    });

    // pi write 用 path + content。
    expect(buildPayloadToolDiff('write', {
      path: '/repo/new.ts',
      content: 'line A\nline B',
    })).toEqual({
      deletions: 0,
      filePath: '/repo/new.ts',
      insertions: 2,
      segments: [{ key: 'write:0', oldString: '', newString: 'line A\nline B' }],
    });
  });

  it('summarizes payload chrome data without UI dependencies', () => {
    expect(summarizeMessagePayload(buildDiffPayload(diff))).toEqual({
      kind: 'diff',
      kindLabel: 'DIFF',
      title: '/repo/app.ts',
      subtitle: '+3 / -2 行',
      copyableText: expect.stringContaining('Second edit'),
      sourcePath: '/repo/app.ts',
      openTarget: { kind: 'file', value: '/repo/app.ts' },
    });

    expect(summarizeMessagePayload(buildFilePayload('spec.md', '/repo/spec.md'))).toMatchObject({
      kind: 'file',
      kindLabel: 'FILE',
      title: 'spec.md',
      subtitle: '/repo/spec.md',
      sourcePath: '/repo/spec.md',
      openTarget: { kind: 'file', value: '/repo/spec.md' },
    });

    expect(summarizeMessagePayload(buildMermaidPayload('graph TD\nA --> B'))).toMatchObject({
      kind: 'mermaid',
      kindLabel: 'MERMAID',
      subtitle: '图表源码',
    });

    expect(summarizeMessagePayload(buildTextPayload('Read 输出', 'line 1'))).toMatchObject({
      kind: 'text',
      kindLabel: 'TEXT',
      copyableText: 'line 1',
    });
  });

  it('summarizes payload body presentation without native UI dependencies', () => {
    expect(summarizeMessagePayloadBody(buildDiffPayload(diff))).toMatchObject({
      bodyText: expect.stringContaining('Second edit'),
      diff: {
        filePath: '/repo/app.ts',
        sectionCount: 2,
        stats: '+3 / -2 行',
      },
      kind: 'diff',
      textMonospace: true,
    });

    expect(summarizeMessagePayloadBody(buildFilePayload('spec.md', '/repo/spec.md'))).toMatchObject({
      bodyText: '/repo/spec.md',
      file: {
        displayPath: '/repo/spec.md',
        sourcePath: '/repo/spec.md',
      },
      kind: 'file',
      textMonospace: true,
    });

    expect(summarizeMessagePayloadBody(buildMermaidPayload('graph TD\nA --> B'))).toMatchObject({
      bodyText: 'graph TD\nA --> B',
      emptyText: '空 Mermaid 图表。',
      kind: 'mermaid',
      mermaid: { source: 'graph TD\nA --> B' },
      textMonospace: true,
    });

    expect(summarizeMessagePayloadBody(buildTextPayload('Read 输出', 'line 1'))).toEqual({
      bodyText: 'line 1',
      emptyText: '没有可展示的文本内容。',
      kind: 'text',
      textMonospace: false,
    });
  });

  it('projects payload previews with severity and primary actions', () => {
    expect(summarizeMessagePayloadPreview(buildDiffPayload(diff))).toMatchObject({
      actionKind: 'view',
      actionLabel: '查看 diff',
      canInlinePreview: false,
      detail: '/repo/app.ts · +3 / -2 行',
      kind: 'diff',
      meta: ['+3 / -2 行', '2 处编辑'],
      needsRemoteFetch: false,
      previewText: expect.stringContaining('- old A'),
      severity: 'info',
      shouldUseMonospacePreview: true,
      title: '/repo/app.ts',
    });

    expect(summarizeMessagePayloadPreview(buildFilePayload('missing.txt', ''))).toMatchObject({
      actionKind: 'view',
      actionLabel: '查看详情',
      detail: '没有远程路径',
      kind: 'file',
      meta: ['缺少远程路径'],
      severity: 'warning',
    });

    expect(summarizeMessagePayloadPreview(buildMermaidPayload('graph TD\nA --> B'))).toMatchObject({
      actionLabel: '查看图表',
      canInlinePreview: true,
      detail: 'Mermaid 图表源码',
      shouldUseMonospacePreview: true,
    });

    expect(summarizeMessagePayloadPreview(buildTextPayload('Read 输出', 'line 1'), { maxPreviewChars: 24 })).toMatchObject({
      actionKind: 'view',
      actionLabel: '查看内容',
      detail: '文本输出',
      previewText: 'line 1',
      severity: 'neutral',
    });
  });

  it('keeps remote media action guidance model-side', () => {
    const media = {
      kind: 'image' as const,
      url: 'xdt-image://lizi-art-media-images/a.png',
      previewable: false,
      actions: {
        provider: 'mivo',
        jobId: 'job-1',
        buttons: [
          { customId: 'MJ::JOB::upsample::1::abc' },
          { customId: 'MJ::JOB::variation::2::abc', label: 'V2' },
        ],
      },
    };

    expect(formatMediaActionNotice(media)).toBe([
      '桌面端为这个媒体提供了后续操作。',
      '可用操作：U1 / V2',
      '手机版 V1 只安全展示这些操作，暂不远程触发。请回到电脑端点击。',
    ].join('\n'));

    const payload = buildMediaPayload(media, 'a.png');
    expect(payload.body).toContain('可用操作：U1 / V2');
    expect(summarizeMessagePayload(payload)).toEqual({
      kind: 'media',
      kindLabel: 'IMAGE',
      title: 'a.png',
      subtitle: '需要远程取件',
      copyableText: 'xdt-image://lizi-art-media-images/a.png',
      openTarget: undefined,
    });
    expect(summarizeMessagePayloadBody(payload).media).toMatchObject({
      canDirectOpen: false,
      canInlineDirectImage: false,
      directPreviewable: false,
      kindLabel: '图片',
      needsRemoteFetch: true,
      placeholderText: '正在准备远程媒体取件',
    });
    expect(summarizeMessagePayloadPreview(payload)).toMatchObject({
      actionKind: 'fetch-remote-media',
      actionLabel: '取回媒体',
      detail: '需要从电脑端取回媒体',
      meta: ['图片', '待取件'],
      needsRemoteFetch: true,
      severity: 'info',
    });
  });

  it('projects mobile attachments into shared payloads', () => {
    expect(buildAttachmentPayload({
      kind: 'image',
      name: 'photo.png',
      previewable: true,
      uri: 'data:image/png;base64,aaa',
    })).toEqual({
      body: 'data:image/png;base64,aaa',
      kind: 'media',
      media: {
        kind: 'image',
        previewable: true,
        title: 'photo.png',
        url: 'data:image/png;base64,aaa',
      },
      title: 'photo.png',
    });
    expect(summarizeMessagePayload(buildAttachmentPayload({
      kind: 'image',
      name: 'photo.png',
      previewable: true,
      uri: 'data:image/png;base64,aaa',
    }))).toMatchObject({
      copyableText: 'data:image/png;base64,aaa',
      openTarget: { kind: 'url', value: 'data:image/png;base64,aaa' },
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

    // 约 1 MiB 的内联图片:档位要按取整后的展示值选,不能留在 KB 档显示 "1024 KB"。
    // 1048575 字节的 base64 载荷,按解码后的字节数计(无 padding)。
    const nearMibB64 = 'A'.repeat(1398100);
    expect(summarizeMessagePayloadBody(buildAttachmentPayload({
      kind: 'image',
      name: 'big.png',
      previewable: true,
      uri: `data:image/png;base64,${nearMibB64}`,
    }))).toMatchObject({
      bodyText: '内联图片数据 · PNG · 1.0 MB',
    });

    expect(buildAttachmentPayload({
      kind: 'file',
      name: 'spec.md',
      path: '/repo/spec.md',
      previewable: false,
    })).toEqual({
      body: '/repo/spec.md',
      kind: 'file',
      sourcePath: '/repo/spec.md',
      title: 'spec.md',
    });

    expect(buildAttachmentPayload({
      kind: 'file',
      name: 'clip.mp4',
      path: 'cindy-media://blobs/aa11bb22.mp4',
      mimeType: 'video/mp4',
      previewable: false,
    })).toMatchObject({
      kind: 'media',
      media: {
        kind: 'video',
        previewable: false,
        title: 'clip.mp4',
        url: 'cindy-media://blobs/aa11bb22.mp4',
      },
      title: 'clip.mp4',
    });
    expect(summarizeMessagePayloadBody(buildAttachmentPayload({
      kind: 'file',
      name: 'voice.ogg',
      path: 'cindy-media://blobs/cc33dd44.ogg',
      mimeType: 'audio/ogg; codecs=opus',
      previewable: false,
    })).media).toMatchObject({
      kindLabel: '音频',
      needsRemoteFetch: true,
    });

    expect(summarizeMessagePayloadPreview(buildAttachmentPayload({
      kind: 'file',
      name: 'missing.txt',
      previewable: false,
    }))).toMatchObject({
      actionKind: 'view',
      detail: '没有远程路径',
      severity: 'warning',
    });
  });

  it('extracts structured media from desktop tool results', () => {
    const media = extractPayloadToolResultMedia(JSON.stringify({
      xdt_image_url: 'xdt-image://lizi-art-media-images/cover.png',
      xdt_image_urls: [
        'xdt-image://lizi-art-media-images/cover.png',
        'xdt-image://lizi-art-media-images/variant.png',
      ],
      xdt_video_urls: ['xdt-video://lizi-art-media-videos/v.mp4'],
      _xdt_audio_tracks: [
        { title: 'Narration', xdt_audio_url: 'xdt-audio://lizi-art-media-audio/a.mp3' },
      ],
      _xdt_actions: {
        provider: 'mivo',
        jobId: 'job-1',
        buttons: [
          { customId: 'MJ::JOB::upsample::1::abc', label: 'U1' },
          { customId: 'MJ::JOB::variation::2::abc', emoji: 'V2' },
        ],
      },
    }));

    expect(media).toEqual([
      {
        actions: {
          buttons: [
            { customId: 'MJ::JOB::upsample::1::abc', label: 'U1', emoji: undefined },
            { customId: 'MJ::JOB::variation::2::abc', label: undefined, emoji: 'V2' },
          ],
          jobId: 'job-1',
          provider: 'mivo',
        },
        kind: 'image',
        previewable: false,
        title: undefined,
        url: 'xdt-image://lizi-art-media-images/cover.png',
      },
      {
        actions: {
          buttons: [
            { customId: 'MJ::JOB::upsample::1::abc', label: 'U1', emoji: undefined },
            { customId: 'MJ::JOB::variation::2::abc', label: undefined, emoji: 'V2' },
          ],
          jobId: 'job-1',
          provider: 'mivo',
        },
        kind: 'image',
        previewable: false,
        title: undefined,
        url: 'xdt-image://lizi-art-media-images/variant.png',
      },
      {
        actions: {
          buttons: [
            { customId: 'MJ::JOB::upsample::1::abc', label: 'U1', emoji: undefined },
            { customId: 'MJ::JOB::variation::2::abc', label: undefined, emoji: 'V2' },
          ],
          jobId: 'job-1',
          provider: 'mivo',
        },
        kind: 'video',
        previewable: false,
        title: undefined,
        url: 'xdt-video://lizi-art-media-videos/v.mp4',
      },
      {
        kind: 'audio',
        previewable: false,
        title: 'Narration',
        url: 'xdt-audio://lizi-art-media-audio/a.mp3',
      },
    ]);

    expect(extractPayloadToolResultMedia(JSON.stringify({
      _xdt_render_image: false,
      xdt_image_url: 'xdt-image://hidden.png',
    }))).toEqual([]);
    expect(extractPayloadToolResultMedia('not json xdt_image_url')).toEqual([]);
  });

  it('does not expose nested inline media as standalone cards, but keeps explicit and ordinary media', () => {
    const nested = { xdt_image_url: 'xdt-image://nested.png', xdt_video_url: 'xdt-video://nested.mp4' };
    const explicit = 'xdt-image://explicit.png';
    expect(extractPayloadToolResultMedia(JSON.stringify({
      ok: true, result: { ...nested, xdt_media_inline: true }, xdt_image_url: explicit,
    })).map(({ url }) => url)).toEqual([explicit]);
    expect(extractPayloadToolResultMedia(JSON.stringify({
      ok: true, result: nested,
    })).map(({ url }) => url)).toEqual([nested.xdt_image_url, nested.xdt_video_url]);
  });

  it('extracts ghost-world audio tracks (xdt_audio_tracks + cindy-media,意识 xd-mivo 链路)', () => {
    const media = extractPayloadToolResultMedia(JSON.stringify({
      xdt_audio_tracks: [
        { kind: 'music', title: '雨后城市', xdt_audio_url: 'cindy-media://blobs/aa.mp3' },
        { kind: 'music', title: '坏协议', xdt_audio_url: 'https://evil.example/x.mp3' },
      ],
    }));
    expect(media).toEqual([
      { kind: 'audio', previewable: false, title: '雨后城市', url: 'cindy-media://blobs/aa.mp3' },
    ]);
    // fallback 数组同样双协议。
    expect(extractPayloadToolResultMedia(JSON.stringify({
      xdt_audio_urls: ['cindy-media://blobs/bb.mp3', 'file:///etc/x.mp3'],
    }))).toEqual([
      { kind: 'audio', previewable: false, title: undefined, url: 'cindy-media://blobs/bb.mp3' },
    ]);
  });

  it('extracts cindy-media blob URLs from tool results (媒体总仓迁移后的新地址形态)', () => {
    const media = extractPayloadToolResultMedia(JSON.stringify({
      xdt_image_url: 'cindy-media://blobs/aa11bb22cc33.png',
      xdt_image_urls: ['cindy-media://blobs/dd44ee55ff66.webp'],
      xdt_video_urls: ['cindy-media://blobs/1122334455aa.mp4'],
    }));
    expect(media).toEqual([
      {
        kind: 'image',
        previewable: false,
        title: undefined,
        url: 'cindy-media://blobs/aa11bb22cc33.png',
      },
      {
        kind: 'image',
        previewable: false,
        title: undefined,
        url: 'cindy-media://blobs/dd44ee55ff66.webp',
      },
      {
        kind: 'video',
        previewable: false,
        title: undefined,
        url: 'cindy-media://blobs/1122334455aa.mp4',
      },
    ]);
    // 非托管协议仍然被过滤,不放行任意 scheme
    expect(extractPayloadToolResultMedia(JSON.stringify({
      xdt_image_url: 'file:///etc/passwd',
      xdt_image_urls: ['javascript:alert(1)'],
    }))).toEqual([]);
  });

  it('classifies direct payload media URLs for mobile viewer decisions', () => {
    const image = buildMediaPayload({
      kind: 'image',
      previewable: true,
      url: 'https://example.com/a.png',
    }, 'a.png');
    expect(summarizeMessagePayloadBody(image).media).toMatchObject({
      canDirectOpen: true,
      canInlineDirectImage: true,
      canInlineDirectPlayer: false,
      directPreviewable: true,
      kindLabel: '图片',
      needsRemoteFetch: false,
    });
    expect(summarizeMessagePayloadPreview(image)).toMatchObject({
      actionKind: 'open-url',
      actionLabel: '预览媒体',
      canInlinePreview: true,
      detail: '可直接预览',
      meta: ['图片', '可预览'],
      severity: 'neutral',
    });

    const video = buildMediaPayload({
      kind: 'video',
      previewable: true,
      url: 'https://example.com/a.mp4',
    }, 'a.mp4');
    expect(summarizeMessagePayloadBody(video).media).toMatchObject({
      canInlineDirectImage: false,
      canInlineDirectPlayer: true,
      kindLabel: '视频',
    });

    expect(payloadMediaKindLabel('audio')).toBe('音频');
    expect(isPayloadDesktopLocalMediaUrl('xdt-audio://track')).toBe(true);
    // 媒体总仓 blob 地址走 remote-media resolver 取件,同属"桌面端本机媒体"
    expect(isPayloadDesktopLocalMediaUrl('cindy-media://blobs/aa11bb22.png')).toBe(true);
    expect(isPayloadDirectPreviewableUrl('cindy-media://blobs/aa11bb22.png')).toBe(false);
    expect(isPayloadDirectPreviewableUrl('data:image/png;base64,aaa')).toBe(true);
  });

  // Test value: parseToolResultPayload runs on every tool result when desktop
  // builds ask-user context and when mobile normalizes a transcript. It now
  // skips JSON.parse unless the first non-whitespace character is `{`, since
  // plain-text tool output would otherwise throw (~10us each). Nothing else
  // tested this parser directly. These cases fix the boundary: JSON objects
  // led by RFC 8259 whitespace still parse; text, arrays and other JSON values
  // stay null. Minimal failing input: "\n {...}". Tier: unit.
  it('parses tool result objects led by JSON whitespace and rejects everything else', () => {
    const envelope = { ok: true, result: { xdt_card_turn_end: true, xdt_card_id: 'card-1' } };
    for (const text of [JSON.stringify(envelope), ` \t\r\n${JSON.stringify(envelope, null, 2)}\n`]) {
      expect(parseToolResultPayload(text)).toMatchObject({ ok: true, xdt_card_id: 'card-1' });
      expect(extractPayloadTurnEndCardIds(text)).toEqual(['card-1']);
    }
    for (const text of ['', '   ', 'Exit code 0\n{"ok":true}', '[{"ok":true}]', '"{}"', 'null', '\u00a0{"ok":true}', '{not json']) {
      expect(parseToolResultPayload(text)).toBeNull();
      expect(extractPayloadTurnEndCardIds(text)).toEqual([]);
    }
  });
});

/*
 * 测试价值（fix 历史 → 性质）
 * - 生产入口与可观察结果：聊天里内联图片的「· 1.0 MB」（summarizeMessagePayloadBody）、文件预览的
 *   formatByteSize、工具结果压缩说明的 formatToolResultCompactionBytes，以及 Write/Edit 卡片的 +N/-N。
 * - Bug 依据：d57c4de8f97 / 874d9d7028f（档位按未取整值选，1048575 B 显示成「1024 KB」，三处各修一次）；
 *   1fadcc491cd（中间空行不计入 +N/-N）。
 * - 现有覆盖缺口：相邻用例只钉 1048575 一个边界；这里对所有字节数断言：展示值 < 1024（最高档除外）、
 *   换算回字节后误差 ≤ 5%、随字节数单调不减；行数等于「按换行切分、去掉结尾哨兵」的参考模型。
 * - 回退验证（换入各 fix 的父版本，四条性质全部失败）：874d9d7028f 前 formatByteSize / 内联图片在
 *   1048575 B 显示「1024.0 KB」「1024 KB」；d57c4de8f97 前 formatToolResultCompactionBytes 同一输入失败；
 *   1fadcc491cd 前 Write 内容 `"\na"` 只计 +1。
 * - tier：unit（纯函数，固定 seed）；单文件实测约 0.6 秒（内联图片性质构造 ≤2.8 MB 字符串，限 40 次）。
 */
describe('properties from fix history', () => {
  const UNIT = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 } as Record<string, number>;
  const parseLabel = (label: string) => {
    const match = /^(\d+(?:\.\d+)?) (B|KB|MB|GB)$/.exec(label);
    expect(match, label).not.toBeNull();
    return { value: Number(match![1]), unit: match![2], bytes: Number(match![1]) * UNIT[match![2]] };
  };
  // 偏向各档边界附近：k·1024^u ± 小偏移。
  const bytes = fc.oneof(
    fc.integer({ min: 1, max: 4 * 1024 ** 3 }),
    fc
      .tuple(fc.integer({ min: 1, max: 3 }), fc.integer({ min: 1, max: 1023 }), fc.integer({ min: -600, max: 600 }))
      .map(([unit, k, delta]) => Math.max(1, k * 1024 ** unit + delta)),
    fc.integer({ min: 1, max: 3 }).map((unit) => 1024 ** unit - 1),
  );
  const formatters: Array<[string, (n: number) => string, string]> = [
    ['formatByteSize', formatByteSize, 'GB'],
    ['formatToolResultCompactionBytes', formatToolResultCompactionBytes, 'GB'],
  ];

  it.each(formatters)('%s never shows a value the next unit owns, stays within 5%% and is monotonic', (_name, format, top) => {
    fc.assert(
      fc.property(bytes, bytes, (a, b) => {
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        const low = parseLabel(format(lo));
        const high = parseLabel(format(hi));
        if (low.unit !== top) expect(low.value).toBeLessThan(1024);
        expect(Math.abs(low.bytes - lo) / lo).toBeLessThanOrEqual(0.05);
        expect(low.bytes).toBeLessThanOrEqual(high.bytes);
      }),
      { seed: 20261230, numRuns: 500 },
    );
  });

  it('inline image payload sizes follow the same unit rule', () => {
    // 只取 KB/MB 边界附近，base64 载荷保持在 ~2.8 MB 以内控制耗时。
    const size = fc.oneof(
      fc.integer({ min: 1, max: 4096 }),
      fc.integer({ min: -400, max: 400 }).map((delta) => 1024 ** 2 + delta),
      fc.integer({ min: 1, max: 2 * 1024 ** 2 }),
    );
    fc.assert(
      fc.property(size, (n) => {
        const b64 = 'A'.repeat(Math.ceil((n * 4) / 3));
        const decoded = Math.floor((b64.length * 3) / 4);
        const body = summarizeMessagePayloadBody(buildAttachmentPayload({
          kind: 'image', name: 'x.png', previewable: true, uri: `data:image/png;base64,${b64}`,
        }));
        const label = /· ([\d.]+ (?:B|KB|MB))$/.exec(String((body as { bodyText?: string }).bodyText))?.[1];
        const parsed = parseLabel(label ?? '');
        if (parsed.unit !== 'MB') expect(parsed.value).toBeLessThan(1024);
        expect(Math.abs(parsed.bytes - decoded) / decoded).toBeLessThanOrEqual(0.05);
      }),
      { seed: 20261231, numRuns: 40 },
    );
  });

  it('Write / Edit / MultiEdit +N/-N equal the line count of the text, blank lines included', () => {
    const text = fc
      .array(fc.constantFrom('a', 'bb', '', ' ', '中文', '\t'), { maxLength: 12 })
      .chain((lines) => fc.boolean().map((trailing) => (lines.length === 0 ? '' : lines.join('\n') + (trailing ? '\n' : ''))));
    const reference = (value: string) => {
      if (value === '') return 0;
      const lines = value.split('\n');
      return value.endsWith('\n') ? lines.length - 1 : lines.length;
    };
    fc.assert(
      fc.property(text, text, fc.array(fc.tuple(text, text), { maxLength: 3 }), (before, after, edits) => {
        const write = buildPayloadToolDiff('Write', { file_path: '/a.ts', content: after });
        expect([write?.insertions, write?.deletions]).toEqual([reference(after), 0]);
        const edit = buildPayloadToolDiff('Edit', { file_path: '/a.ts', old_string: before, new_string: after });
        expect([edit?.insertions, edit?.deletions]).toEqual([reference(after), reference(before)]);
        const multi = buildPayloadToolDiff('MultiEdit', {
          file_path: '/a.ts',
          edits: edits.map(([oldString, newString]) => ({ old_string: oldString, new_string: newString })),
        });
        expect(multi?.insertions).toBe(edits.reduce((sum, [, n]) => sum + reference(n), 0));
        expect(multi?.deletions).toBe(edits.reduce((sum, [o]) => sum + reference(o), 0));
      }),
      { seed: 20261232, numRuns: 400 },
    );
  });
});
