import { describe, expect, it } from 'vitest';
import { attachmentPreviewKind } from '../attachmentPreview.js';
import { isAudioOnlyWebm } from '../webmAudio.js';

const AUDIO_TRACK = 'ae8b8381028686415f4f505553';
const WEBM_UNKNOWN_SEGMENT_HEADER = '1a45dfa3874282847765626d18538067ff1654ae6b';
const WEBM_FINITE_SEGMENT_HEADER = '1a45dfa3874282847765626d1853806701000000000200001654ae6b';
const MATROSKA_UNKNOWN_SEGMENT_HEADER = '1a45dfa38b4282886d6174726f736b6118538067ff1654ae6b';

describe('isAudioOnlyWebm', () => {
  it('accepts audio-only WebM and rejects video tracks and Matroska containers', () => {
    const audioWebm = Uint8Array.from(Buffer.from(`${WEBM_UNKNOWN_SEGMENT_HEADER}8d${AUDIO_TRACK}`, 'hex'));
    const videoWebm = Uint8Array.from(
      Buffer.from(`${WEBM_UNKNOWN_SEGMENT_HEADER}92${AUDIO_TRACK}ae83838101`, 'hex'),
    );
    const audioMkv = Uint8Array.from(Buffer.from(`${MATROSKA_UNKNOWN_SEGMENT_HEADER}8d${AUDIO_TRACK}`, 'hex'));

    expect(isAudioOnlyWebm(audioWebm)).toBe(true);
    expect(isAudioOnlyWebm(videoWebm)).toBe(false);
    expect(isAudioOnlyWebm(audioMkv)).toBe(false);
  });

  it('supports header-prefix peeks when Segment declares a finite size larger than the peek buffer', () => {
    const partialAudioWebm = Uint8Array.from(
      Buffer.from(`${WEBM_FINITE_SEGMENT_HEADER}8d${AUDIO_TRACK}`, 'hex'),
    );

    expect(isAudioOnlyWebm(partialAudioWebm)).toBe(false);
    expect(isAudioOnlyWebm(partialAudioWebm, { allowPartialSegment: true })).toBe(true);
  });

  it('routes audio/webm to audio preview while keeping video/webm as video', () => {
    expect(attachmentPreviewKind('voice.webm', 'audio/webm')).toBe('audio');
    expect(attachmentPreviewKind('clip.webm', 'video/webm')).toBe('video');
    expect(attachmentPreviewKind('clip.webm')).toBe('video');
  });
});
