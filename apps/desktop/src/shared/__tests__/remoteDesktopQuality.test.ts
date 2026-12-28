import { describe, expect, it } from 'vitest';
import {
  DESKTOP_MOTION,
  desktopEncoderLimits,
  desktopFrameChange,
  desktopScaleResolutionDownBy,
  desktopVideoFramerate,
  desktopVideoProfile,
  withDesktopBitrateHints,
  withOpusStereoHints,
} from '../remoteDesktopQuality';

const offer = [
  'v=0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=rtpmap:111 opus/48000/2',
  'a=fmtp:111 minptime=10;useinbandfec=1',
  'm=video 9 UDP/TLS/RTP/SAVPF 96 97 100 101',
  'a=rtpmap:96 H264/90000',
  'a=fmtp:96 packetization-mode=1;x-google-min-bitrate=30',
  'a=rtpmap:97 rtx/90000',
  'a=fmtp:97 apt=96',
  'a=rtpmap:100 VP8/90000',
  'a=rtpmap:101 rtx/90000',
  'a=fmtp:101 apt=100',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  '',
].join('\r\n');

describe('remote desktop quality tiers', () => {
  it('adds stereo Opus fmtp hints to answers while keeping other audio and video parameters', () => {
    const answer = withOpusStereoHints(offer);
    expect(answer).toContain('a=fmtp:111 minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1');
    expect(answer).toContain('a=fmtp:96 packetization-mode=1;x-google-min-bitrate=30');
    expect(answer).not.toContain('a=fmtp:97 stereo=1');
    expect(withOpusStereoHints(answer)).toBe(answer);
    expect(withOpusStereoHints(offer, ['stereo=1'])).toContain('a=fmtp:111 minptime=10;useinbandfec=1;stereo=1\r\n');
    const withoutFmtp = offer.replace('a=fmtp:111 minptime=10;useinbandfec=1\r\n', '');
    expect(withOpusStereoHints(withoutFmtp)).toContain('a=fmtp:111 stereo=1;sprop-stereo=1');
    const mono = offer.replace('minptime=10;useinbandfec=1', 'minptime=10;stereo=0');
    expect(withOpusStereoHints(mono)).toContain('a=fmtp:111 minptime=10;stereo=1;sprop-stereo=1');
    const videoOnly = ['v=0', 'm=video 9 UDP/TLS/RTP/SAVPF 96', 'a=rtpmap:96 H264/90000', ''].join('\r\n');
    expect(withOpusStereoHints(videoOnly)).toBe(videoOnly);
  });

  it('lets the host own each tier while the viewer owns the frame rate', () => {
    expect(desktopVideoProfile()).toMatchObject({
      degradation: 'balanced',
      contentHint: 'motion',
      captureMaxEdge: 2560,
    });
    expect(desktopVideoProfile({ fps: 60, quality: 'saver', audio: false })).toMatchObject({
      degradation: 'maintain-framerate',
      contentHint: 'motion',
      captureMaxEdge: 1920,
    });
    expect(desktopVideoProfile({ fps: 60, quality: 'hd', audio: false })).toMatchObject({
      degradation: 'maintain-resolution',
      sharpWhenStill: false,
      contentHint: 'text',
      captureMaxEdge: 3840,
    });
    expect(desktopVideoFramerate({ fps: 60, quality: 'saver', audio: false })).toBe(60);
    expect(desktopVideoFramerate({ fps: 60, quality: 'auto', audio: false })).toBe(60);
    for (const quality of ['auto', 'saver', 'hd'] as const) {
      const p = desktopVideoProfile({ fps: 30, quality, audio: false });
      expect(p.minBitrateKbps).toBeLessThanOrEqual(p.startBitrateKbps);
      expect(p.startBitrateKbps * 1000).toBeLessThanOrEqual(p.maxBitrate);
    }
  });

  it('caps a background viewer at the saver tier without changing its own choice', () => {
    const hd = { fps: 60, quality: 'hd', audio: true } as const;
    expect(desktopEncoderLimits(hd, false)).toEqual({
      maxBitrate: 20_000_000,
      maxFramerate: 60,
      degradation: 'maintain-resolution',
      sharpWhenStill: false,
    });
    expect(desktopEncoderLimits(hd, true)).toEqual({
      maxBitrate: 2_000_000,
      maxFramerate: 30,
      degradation: 'maintain-framerate',
      sharpWhenStill: true,
    });
    expect(hd.quality).toBe('hd');
    const saver = { fps: 30, quality: 'saver', audio: false } as const;
    expect(desktopEncoderLimits(saver, true)).toEqual(desktopEncoderLimits(saver, false));
  });

  it('adds bandwidth hints to every video media codec only', () => {
    const profile = desktopVideoProfile({ fps: 30, quality: 'saver', audio: false });
    const lines = withDesktopBitrateHints(offer, profile).split('\r\n');
    const hints = 'x-google-start-bitrate=1500;x-google-min-bitrate=500;x-google-max-bitrate=2000';
    expect(lines).toContain(`a=fmtp:96 packetization-mode=1;${hints}`);
    expect(lines).toContain(`a=fmtp:100 ${hints}`);
    expect(lines).toContain('a=fmtp:97 apt=96');
    expect(lines).toContain('a=fmtp:101 apt=100');
    expect(lines).toContain('a=fmtp:111 minptime=10;useinbandfec=1');
    expect(lines.indexOf(`a=fmtp:100 ${hints}`)).toBeLessThan(
      lines.indexOf('m=application 9 UDP/DTLS/SCTP webrtc-datachannel'),
    );
    expect(lines.at(-1)).toBe('');
  });

  it('rewrites an fmtp line that precedes its rtpmap instead of adding a second one', () => {
    const profile = desktopVideoProfile();
    const reordered = [
      'm=video 9 UDP/TLS/RTP/SAVPF 100',
      'a=fmtp:100 x-google-min-bitrate=30',
      'a=rtpmap:100 VP8/90000',
      '',
    ].join('\n');
    const lines = withDesktopBitrateHints(reordered, profile).split('\n');
    expect(lines.filter((line) => line.startsWith('a=fmtp:100'))).toEqual([
      'a=fmtp:100 x-google-start-bitrate=4000;x-google-min-bitrate=1000;x-google-max-bitrate=20000',
    ]);
    expect(lines.at(-1)).toBe('');
  });

  it('separates large screen changes from small localized activity', () => {
    const frame = (fill: number) => new Uint8ClampedArray(64 * 36 * 4).fill(fill);
    const still = frame(100);
    expect(desktopFrameChange(still, frame(100))).toBe(0);
    const caret = frame(100);
    caret.set([255, 255, 255, 255], 4 * 500);
    expect(desktopFrameChange(still, caret)).toBeLessThan(DESKTOP_MOTION.changedShare);
    const scrolled = frame(100);
    scrolled.fill(140, 0, scrolled.length / 4);
    expect(desktopFrameChange(still, scrolled)).toBeGreaterThan(DESKTOP_MOTION.changedShare);
    expect(desktopFrameChange(still, new Uint8ClampedArray(4))).toBe(1);
  });

  it('picks even-aligned scaleResolutionDownBy for non-16:9 high-DPI displays', () => {
    expect(desktopScaleResolutionDownBy(3840, 2160, 2560)).toBe(1.5);
    expect(desktopScaleResolutionDownBy(3840, 2160, 1920)).toBe(2);
    expect(desktopScaleResolutionDownBy(2560, 1440, 2560)).toBeUndefined();
    expect(desktopScaleResolutionDownBy(0, 1080, 1920)).toBeUndefined();
    const cases: Array<[number, number, number]> = [
      [2940, 1912, 2560],
      [2940, 1912, 1920],
      [3024, 1964, 2560],
      [3456, 2234, 2560],
      [3840, 1600, 2560],
      [1912, 2940, 2560],
    ];
    for (const [width, height, maxEdge] of cases) {
      const scale = desktopScaleResolutionDownBy(width, height, maxEdge);
      expect(scale).toBeGreaterThan(1);
      const outW = Math.round(width / scale!);
      const outH = Math.round(height / scale!);
      expect(Math.max(outW, outH)).toBeLessThanOrEqual(maxEdge);
      expect(outW % 8).toBe(0);
      expect(outH % 8).toBe(0);
      expect(Math.round(outW * 0.75) % 2).toBe(0);
      expect(Math.round(outH * 0.75) % 2).toBe(0);
    }
  });
});
