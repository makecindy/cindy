import { describe, expect, it } from 'vitest';

import { toAppServerInput } from '../../../../../packages/maker-core/src/agents/codex/index';
import type { UserMessage } from '../../../../../packages/maker-core/src/types/common';

describe('Codex app-server input', () => {
  it('keeps each manually merged attachment beside its confirmed paragraph', async () => {
    const content: UserMessage['content'] = [
      { type: 'text', text: 'A revised' },
      { type: 'image', path: 'https://example.org/A.png' },
      { type: 'text', text: 'Inserted paragraph' },
      { type: 'text', text: 'B revised' },
      { type: 'file', path: '/fixtures/B.txt', manualMergeAttachment: true },
    ];
    expect(await toAppServerInput(content)).toEqual([
      { type: 'text', text: 'A revised' },
      { type: 'image', url: 'https://example.org/A.png' },
      { type: 'text', text: 'Inserted paragraph' },
      { type: 'text', text: 'B revised' },
      { type: 'text', text: '# Files mentioned by the user:\n\n## B.txt: /fixtures/B.txt' },
    ]);
  });

  it('keeps the file preamble for an ordinary message containing interleaved text and images', async () => {
    expect(await toAppServerInput([
      { type: 'text', text: 'First' },
      { type: 'image', path: 'https://example.org/A.png' },
      { type: 'text', text: 'Second' },
      { type: 'file', path: '/fixtures/B.txt' },
    ])).toEqual([
      { type: 'text', text: '# Files mentioned by the user:\n\n## B.txt: /fixtures/B.txt\n\n## My request for Codex:\nFirst\nSecond' },
      { type: 'image', url: 'https://example.org/A.png' },
    ]);
  });

  it('formats file attachments with the same files-mentioned preamble shape as Codex Desktop', async () => {
    const content: UserMessage['content'] = [
      { type: 'text', text: 'Read this file' },
      { type: 'file', path: 'E:\\repo\\README.md', mimeType: 'text/markdown' },
      { type: 'file', path: 'E:\\repo\\notes.md', mimeType: 'text/markdown' },
    ];

    expect(await toAppServerInput(content)).toEqual([
      {
        type: 'text',
        text: [
          '# Files mentioned by the user:',
          '',
          '## README.md: E:\\repo\\README.md',
          '',
          '## notes.md: E:\\repo\\notes.md',
          '',
          '## My request for Codex:',
          'Read this file',
        ].join('\n'),
      },
    ]);
  });

  it('strips file URL prefixes for local images and file references', async () => {
    const content: UserMessage['content'] = [
      { type: 'image', path: 'file://C:\\tmp\\shot.png', mimeType: 'image/png' },
      { type: 'file', path: 'file://C:\\tmp\\notes.txt', mimeType: 'text/plain' },
    ];

    expect(await toAppServerInput(content)).toEqual([
      { type: 'localImage', path: 'C:\\tmp\\shot.png' },
      {
        type: 'text',
        text: ['# Files mentioned by the user:', '', '## notes.txt: C:\\tmp\\notes.txt'].join('\n'),
      },
    ]);
  });

  it('keeps the original Host-managed URI when a local image is projected to Codex', async () => {
    const managedUrl = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    const content: UserMessage['content'] = [
      { type: 'image', path: '/tmp/context.png', mimeType: 'image/png' },
      {
        type: 'image',
        path: '/tmp/original.png',
        managedUrl,
        mimeType: 'image/png',
      },
      { type: 'text', text: 'Edit this image' },
    ];

    const inputs = await toAppServerInput(content, '/tmp');

    expect(inputs).toContainEqual({ type: 'localImage', path: '/tmp/context.png' });
    expect(inputs).toContainEqual({ type: 'localImage', path: '/tmp/original.png' });
    expect(inputs).toContainEqual({
      type: 'text',
      text: expect.stringContaining(JSON.stringify({ image: 2, uri: managedUrl })),
    });
  });

  it('does not project arbitrary caller-provided URLs as Host attachment identities', async () => {
    const inputs = await toAppServerInput([{
      type: 'image',
      path: '/tmp/original.png',
      managedUrl: 'https://example.test/not-host-managed.png',
      mimeType: 'image/png',
    }]);

    expect(inputs).toEqual([{ type: 'localImage', path: '/tmp/original.png' }]);
  });

  it('keeps extracted document evidence, the PDF reference, and the image in one review turn', async () => {
    const content: UserMessage['content'] = [
      {
        type: 'text',
        text: 'Markdown budget: 100 vs 80 + 50. PDF payment: 30 days vs 60 days.',
      },
      { type: 'file', path: '/tmp/contract.pdf', mimeType: 'application/pdf' },
      { type: 'image', path: '/tmp/poster.png', mimeType: 'image/png' },
    ];

    const inputs = await toAppServerInput(content, '/tmp');

    expect(inputs).toContainEqual({ type: 'localImage', path: '/tmp/poster.png' });
    expect(JSON.stringify(inputs)).toContain('contract.pdf');
    expect(JSON.stringify(inputs)).toContain('Markdown budget: 100 vs 80 + 50');
    expect(JSON.stringify(inputs)).toContain('PDF payment: 30 days vs 60 days');
  });

  it('resolves relative mention chips against the working directory', async () => {
    const content: UserMessage['content'] = [
      { type: 'text', text: 'Read @src/app.ts' },
      { type: 'mention', name: 'app.ts', path: 'src\\app.ts', kind: 'file' },
    ];

    expect(await toAppServerInput(content, 'E:\\repo')).toEqual([
      {
        type: 'text',
        text: [
          '# Files mentioned by the user:',
          '',
          '## app.ts: E:\\repo\\src\\app.ts',
          '',
          '## My request for Codex:',
          'Read @src/app.ts',
        ].join('\n'),
      },
    ]);
  });

  it('preserves app and plugin mentions as structured tool mentions', async () => {
    const content: UserMessage['content'] = [
      { type: 'text', text: 'Use $demo' },
      { type: 'mention', name: 'Demo App', path: 'app://demo-app' },
      { type: 'mention', name: 'Sample Plugin', path: 'plugin://sample@test' },
    ];

    expect(await toAppServerInput(content, 'E:\\repo')).toEqual([
      { type: 'text', text: 'Use $demo' },
      { type: 'mention', name: 'Demo App', path: 'app://demo-app' },
      { type: 'mention', name: 'Sample Plugin', path: 'plugin://sample@test' },
    ]);
  });
});
