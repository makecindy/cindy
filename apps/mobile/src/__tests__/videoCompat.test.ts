import { describe, expect, it } from 'vitest';
import {
  isIosUnplayableWebm,
  isWebmPathOrUrl,
  videoCompatForPlatform,
} from '@/session/videoCompat';

describe('videoCompat', () => {
  it('detects .webm paths and xdt-file query URLs', () => {
    expect(isWebmPathOrUrl('/tmp/drizzle-cross.webm')).toBe(true);
    expect(isWebmPathOrUrl('dir/CLIP.WEBM')).toBe(true);
    expect(isWebmPathOrUrl('xdt-file://open?path=%2Ftmp%2Fdrizzle-cross.webm&maxBytes=100')).toBe(true);
    expect(isWebmPathOrUrl('https://cdn.example/demo.webm?sig=1')).toBe(true);
    expect(isWebmPathOrUrl('/tmp/demo.mp4')).toBe(false);
    expect(isWebmPathOrUrl('xdt-file://open?path=%2Ftmp%2Fdemo.mp4')).toBe(false);
    expect(isWebmPathOrUrl('')).toBe(false);
    expect(isWebmPathOrUrl(null)).toBe(false);
  });

  it('requests mp4 transcoding only on iOS for WebM sources', () => {
    expect(videoCompatForPlatform('/tmp/drizzle-cross.webm', 'ios')).toBe('mp4');
    expect(videoCompatForPlatform('xdt-file://open?path=%2Ftmp%2Fa.webm', 'ios')).toBe('mp4');
    expect(videoCompatForPlatform('/tmp/drizzle-cross.webm', 'android')).toBeUndefined();
    expect(videoCompatForPlatform('/tmp/drizzle-cross.webm', 'web')).toBeUndefined();
    expect(videoCompatForPlatform('/tmp/demo.mp4', 'ios')).toBeUndefined();
  });

  it('identifies unplayable iOS WebM fallback while clearing transcoded MP4 results', () => {
    expect(isIosUnplayableWebm('/tmp/drizzle-cross.webm', 'video/webm', 'ios')).toBe(true);
    expect(isIosUnplayableWebm('/tmp/drizzle-cross.webm', 'application/octet-stream', 'ios')).toBe(true);
    expect(isIosUnplayableWebm('/tmp/drizzle-cross.webm', undefined, 'ios')).toBe(true);
    expect(isIosUnplayableWebm('/tmp/drizzle-cross.webm', 'video/mp4', 'ios')).toBe(false);
    expect(isIosUnplayableWebm('/tmp/demo.mp4', 'video/mp4', 'ios')).toBe(false);
    expect(isIosUnplayableWebm('/tmp/drizzle-cross.webm', 'video/webm', 'android')).toBe(false);
  });
});
