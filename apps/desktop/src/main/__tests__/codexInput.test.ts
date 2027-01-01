import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  CODEX_LOCAL_AUDIO_MAX_BYTES,
  toAppServerInput,
} from '../../../../../packages/maker-core/src/agents/codex/index';
import { supportsCodexLocalAudioInput } from '../../../../../packages/maker-core/src/agents/codex/version-gates';
import type { UserMessage } from '../../../../../packages/maker-core/src/types/common';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-codex-input-'));
  tempDirs.push(dir);
  return dir;
}

const WEBM_AUDIO_TRACK = 'ae8b8381028686415f4f505553';
const WEBM_SEGMENT_HEADER = '1a45dfa3874282847765626d18538067ff1654ae6b';
const AUDIO_ONLY_WEBM_BYTES = Buffer.from(`${WEBM_SEGMENT_HEADER}8d${WEBM_AUDIO_TRACK}`, 'hex');
const VIDEO_WEBM_BYTES = Buffer.from(`${WEBM_SEGMENT_HEADER}92${WEBM_AUDIO_TRACK}ae83838101`, 'hex');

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

  it('sends supported local audio files as localAudio when enabled and falls back otherwise', async () => {
    const dir = await makeTempDir();
    const clips = await Promise.all(
      ['voice.wav', 'note.mp3', 'memo.m4a', 'clip.webm', 'podcast.ogg'].map(async (name) => {
        const filePath = path.join(dir, name);
        await fs.writeFile(filePath, name === 'clip.webm' ? AUDIO_ONLY_WEBM_BYTES : Buffer.from('audio-bytes'));
        return filePath;
      }),
    );
    const content: UserMessage['content'] = [
      { type: 'text', text: 'Transcribe these recordings' },
      ...clips.map((filePath) => ({
        type: 'file' as const,
        path: filePath,
        ...(filePath.endsWith('.webm') ? { mimeType: 'audio/webm' } : {}),
      })),
    ];

    expect(await toAppServerInput(content, dir, { supportsLocalAudio: true })).toEqual([
      { type: 'text', text: 'Transcribe these recordings' },
      ...clips.map((filePath) => ({ type: 'localAudio' as const, path: filePath })),
    ]);

    const fallback = await toAppServerInput(content, dir, { supportsLocalAudio: false });
    expect(fallback.some((item) => item.type === 'localAudio')).toBe(false);
    expect(fallback).toEqual([
      {
        type: 'text',
        text: expect.stringContaining('# Files mentioned by the user:'),
      },
    ]);
  });

  it('falls back to file references for unsupported audio formats, video/webm, untyped video webm, empty, missing, and oversized files', async () => {
    const dir = await makeTempDir();
    const flacPath = path.join(dir, 'lossless.flac');
    const videoWebmPath = path.join(dir, 'screencast.webm');
    const untypedVideoWebmPath = path.join(dir, 'untyped-video.webm');
    const untypedAudioWebmPath = path.join(dir, 'untyped-audio.webm');
    const emptyPath = path.join(dir, 'empty.mp3');
    const oversizedPath = path.join(dir, 'huge.wav');
    const missingPath = path.join(dir, 'missing.m4a');
    await fs.writeFile(flacPath, Buffer.from('flac'));
    await fs.writeFile(videoWebmPath, VIDEO_WEBM_BYTES);
    await fs.writeFile(untypedVideoWebmPath, VIDEO_WEBM_BYTES);
    await fs.writeFile(untypedAudioWebmPath, AUDIO_ONLY_WEBM_BYTES);
    await fs.writeFile(emptyPath, Buffer.alloc(0));
    const oversizedHandle = await fs.open(oversizedPath, 'w');
    try {
      await oversizedHandle.truncate(CODEX_LOCAL_AUDIO_MAX_BYTES + 1);
    } finally {
      await oversizedHandle.close();
    }

    const inputs = await toAppServerInput(
      [
        { type: 'file', path: flacPath, mimeType: 'audio/flac' },
        { type: 'file', path: videoWebmPath, mimeType: 'video/webm' },
        { type: 'file', path: untypedVideoWebmPath },
        { type: 'file', path: untypedAudioWebmPath },
        { type: 'file', path: emptyPath, mimeType: 'audio/mpeg' },
        { type: 'file', path: oversizedPath, mimeType: 'audio/wav' },
        { type: 'file', path: missingPath, mimeType: 'audio/mp4' },
        { type: 'text', text: 'Inspect files' },
      ],
      dir,
      { supportsLocalAudio: true },
    );

    expect(inputs.filter((item) => item.type === 'localAudio')).toEqual([
      { type: 'localAudio', path: untypedAudioWebmPath },
    ]);
    const textInput = inputs.find((item) => item.type === 'text');
    expect(textInput?.type === 'text' ? textInput.text : '').toContain('lossless.flac');
    expect(textInput?.type === 'text' ? textInput.text : '').toContain('screencast.webm');
    expect(textInput?.type === 'text' ? textInput.text : '').toContain('untyped-video.webm');
    expect(textInput?.type === 'text' ? textInput.text : '').not.toContain('untyped-audio.webm');
    expect(textInput?.type === 'text' ? textInput.text : '').toContain('empty.mp3');
    expect(textInput?.type === 'text' ? textInput.text : '').toContain('huge.wav');
    expect(textInput?.type === 'text' ? textInput.text : '').toContain('missing.m4a');
  });

  it('gates Codex native localAudio support on Codex 0.177.0+', () => {
    expect(supportsCodexLocalAudioInput(undefined)).toBe(false);
    expect(supportsCodexLocalAudioInput('codex-rs/0.175.0')).toBe(false);
    expect(supportsCodexLocalAudioInput('codex-rs/0.176.9')).toBe(false);
    expect(supportsCodexLocalAudioInput('codex-rs/0.177.0')).toBe(true);
    expect(supportsCodexLocalAudioInput('codex-rs/0.177.1 (macOS)')).toBe(true);
    expect(supportsCodexLocalAudioInput('codex-rs/0.178.0')).toBe(true);
  });
});
