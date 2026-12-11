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

export const DESKTOP_MOTION = { changedShare: 0.02, stillAfterMs: 1_000 } as const;
