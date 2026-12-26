import type { RemoteDesktopVideoSettings } from '@cindy/device-link';

export interface DesktopVideoProfile {
  maxBitrate: number;
  minBitrateKbps: number;
  startBitrateKbps: number;
  degradation: 'maintain-framerate' | 'maintain-resolution' | 'balanced';
  sharpWhenStill: boolean;
  contentHint: '' | 'motion' | 'detail' | 'text';
  jpegQuality: number;
  physicalMaxEdge: number;
  captureMaxEdge: number;
  maxFrameBytes: number;
  windowsBitrate: 0 | 8_000_000 | 20_000_000;
}

const PROFILES: Record<RemoteDesktopVideoSettings['quality'], DesktopVideoProfile> = {
  auto: {
    maxBitrate: 20_000_000,
    minBitrateKbps: 1_000,
    startBitrateKbps: 4_000,
    degradation: 'balanced',
    sharpWhenStill: true,
    contentHint: 'motion',
    jpegQuality: 0.8,
    physicalMaxEdge: 2560,
    captureMaxEdge: 2560,
    maxFrameBytes: 1_500_000,
    windowsBitrate: 8_000_000,
  },
  saver: {
    maxBitrate: 2_000_000,
    minBitrateKbps: 500,
    startBitrateKbps: 1_500,
    degradation: 'maintain-framerate',
    sharpWhenStill: true,
    contentHint: 'motion',
    jpegQuality: 0.65,
    physicalMaxEdge: 0,
    captureMaxEdge: 1920,
    maxFrameBytes: 1_000_000,
    windowsBitrate: 0,
  },
  hd: {
    maxBitrate: 20_000_000,
    minBitrateKbps: 1_000,
    startBitrateKbps: 4_000,
    degradation: 'maintain-resolution',
    sharpWhenStill: false,
    contentHint: 'text',
    jpegQuality: 0.9,
    physicalMaxEdge: 3840,
    captureMaxEdge: 3840,
    maxFrameBytes: 3_000_000,
    windowsBitrate: 20_000_000,
  },
};

export function desktopVideoProfile(settings?: RemoteDesktopVideoSettings): DesktopVideoProfile {
  return PROFILES[settings?.quality ?? 'auto'];
}

export function desktopVideoFramerate(settings?: RemoteDesktopVideoSettings): 30 | 60 {
  return settings?.fps ?? 30;
}

export function desktopEncoderLimits(
  settings: RemoteDesktopVideoSettings,
  background: boolean,
): Pick<DesktopVideoProfile, 'maxBitrate' | 'degradation' | 'sharpWhenStill'> & {
  maxFramerate: 30 | 60;
} {
  const tier: RemoteDesktopVideoSettings = background
    ? { ...settings, quality: 'saver' }
    : settings;
  const { maxBitrate, degradation, sharpWhenStill } = desktopVideoProfile(tier);
  return {
    maxBitrate,
    degradation,
    sharpWhenStill,
    maxFramerate: background ? 30 : desktopVideoFramerate(settings),
  };
}

const BITRATE_HINTS = ['x-google-start-bitrate', 'x-google-min-bitrate', 'x-google-max-bitrate'];
const MEDIA_CODECS = /^(H264|VP8|VP9|AV1|H265)$/i;

export function withDesktopBitrateHints(sdp: string, profile: DesktopVideoProfile): string {
  const hints =
    `x-google-start-bitrate=${profile.startBitrateKbps};` +
    `x-google-min-bitrate=${profile.minBitrateKbps};` +
    `x-google-max-bitrate=${Math.round(profile.maxBitrate / 1000)}`;
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(eol);
  const trailing = lines.at(-1) === '' ? lines.pop() : undefined;
  const sections: string[][] = [[]];
  for (const line of lines) {
    if (line.startsWith('m=')) sections.push([]);
    sections[sections.length - 1].push(line);
  }
  const out = sections.flatMap((section) => {
    if (!section[0]?.startsWith('m=video')) return section;
    const media = new Set<string>();
    for (const line of section) {
      const rtpmap = /^a=rtpmap:(\d+) ([^/]+)\//.exec(line);
      if (rtpmap && MEDIA_CODECS.test(rtpmap[2])) media.add(rtpmap[1]);
    }
    const missing = new Set(media);
    const rewritten = section.map((line) => {
      const fmtp = /^a=fmtp:(\d+) (.*)$/.exec(line);
      if (!fmtp || !media.has(fmtp[1])) return line;
      missing.delete(fmtp[1]);
      const kept = fmtp[2]
        .split(';')
        .filter((p) => p && !BITRATE_HINTS.includes(p.split('=')[0].trim()));
      return `a=fmtp:${fmtp[1]} ${[...kept, hints].join(';')}`;
    });
    return [...rewritten, ...[...missing].map((pt) => `a=fmtp:${pt} ${hints}`)];
  });
  if (trailing !== undefined) out.push(trailing);
  return out.join(eol);
}

export function withOpusStereoHints(sdp: string, hints: readonly string[] = ['stereo=1', 'sprop-stereo=1']): string {
  if (typeof sdp !== 'string' || !sdp) return sdp;
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(eol);
  const trailing = lines.at(-1) === '' ? lines.pop() : undefined;
  const sections: string[][] = [[]];
  for (const line of lines) {
    if (line.startsWith('m=')) sections.push([]);
    sections[sections.length - 1]!.push(line);
  }
  const out = sections.flatMap((section) => {
    if (!section[0]?.startsWith('m=audio')) return section;
    const opus = new Set<string>();
    for (const line of section) {
      const rtpmap = /^a=rtpmap:(\d+) opus\/48000(?:\/2)?$/i.exec(line);
      if (rtpmap) opus.add(rtpmap[1]!);
    }
    if (!opus.size) return section;
    const written = new Set<string>();
    const rewritten = section.map((line) => {
      const fmtp = /^a=fmtp:(\d+) (.*)$/.exec(line);
      if (!fmtp || !opus.has(fmtp[1]!)) return line;
      written.add(fmtp[1]!);
      const kept = fmtp[2]!.split(';').filter((p) => p && !/^(?:sprop-)?stereo=/i.test(p.trim()));
      return `a=fmtp:${fmtp[1]} ${[...kept, ...hints].join(';')}`;
    });
    return [...rewritten, ...[...opus].filter((pt) => !written.has(pt)).map((pt) => `a=fmtp:${pt} ${hints.join(';')}`)];
  });
  if (trailing !== undefined) out.push(trailing);
  return out.join(eol);
}

export function desktopFrameChange(previous: Uint8ClampedArray, next: Uint8ClampedArray): number {
  if (previous.length !== next.length || !next.length) return 1;
  let changed = 0;
  for (let i = 0; i < next.length; i += 4) {
    if (
      Math.abs(previous[i] - next[i]) > 10 ||
      Math.abs(previous[i + 1] - next[i + 1]) > 10 ||
      Math.abs(previous[i + 2] - next[i + 2]) > 10
    )
      changed++;
  }
  return changed / (next.length / 4);
}

export function desktopScaleResolutionDownBy(
  width: number,
  height: number,
  maxEdge: number,
): number | undefined {
  if (maxEdge <= 0 || width <= 0 || height <= 0) return undefined;
  const longEdge = Math.max(width, height);
  const shortEdge = Math.min(width, height);
  if (longEdge <= maxEdge) return undefined;
  const ceiling = Math.min(maxEdge, longEdge) & ~1;
  if (ceiling < 2) return longEdge / maxEdge;
  const minCandidate = Math.max(2, ceiling - 128);
  let exact8: number | undefined;
  let round8: number | undefined;
  let exact2: number | undefined;
  let round2: number | undefined;
  for (let targetLong = ceiling; targetLong >= minCandidate; targetLong -= 2) {
    const scaledShort = (shortEdge * targetLong) / longEdge;
    const roundedShort = Math.round(scaledShort);
    const flooredShort = Math.floor(scaledShort + 1e-6);
    if (roundedShort < 2 || roundedShort % 2 !== 0) continue;
    const scale = longEdge / targetLong;
    if (targetLong % 8 === 0 && roundedShort % 8 === 0) {
      if (flooredShort === roundedShort) {
        exact8 ??= scale;
        break;
      }
      round8 ??= scale;
    }
    if (flooredShort === roundedShort) exact2 ??= scale;
    else round2 ??= scale;
  }
  return exact8 ?? round8 ?? exact2 ?? round2 ?? longEdge / ceiling;
}

export const DESKTOP_MOTION = { changedShare: 0.02, stillAfterMs: 1_000 } as const;
