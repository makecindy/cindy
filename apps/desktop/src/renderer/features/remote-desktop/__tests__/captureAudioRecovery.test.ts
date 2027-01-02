// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { DESKTOP_AUDIO_RETRY_MS } from '../../../../shared/remoteDesktop';
import { startDesktopCaptureHost } from '../captureHost';
import { gpuCaptureStream } from '../gpuCaptureStream';
import { nativeCaptureStream } from '../nativeCaptureStream';

vi.mock('../gpuCaptureStream', () => ({ gpuCaptureStream: vi.fn() }));
vi.mock('../nativeCaptureStream', () => ({ nativeCaptureStream: vi.fn() }));
const disposers: Array<() => void> = [];
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};
function media(audio = true) {
  const video = {
    kind: 'video',
    stop: vi.fn(),
    getSettings: () => ({ width: 1920, height: 1080 }),
  };
  const sound = { kind: 'audio', stop: vi.fn() };
  const tracks = audio ? [video, sound] : [video];
  return {
    video,
    sound,
    getTracks: () => tracks,
    getVideoTracks: () => tracks.filter((track) => track.kind === 'video'),
    getAudioTracks: () => tracks.filter((track) => track.kind === 'audio'),
    addTrack: (track: typeof sound) => tracks.push(track),
    removeTrack: (track: typeof sound) => tracks.splice(tracks.indexOf(track), 1),
  };
}
function setup(codecs: RTCRtpCodecParameters[] = []) {
  vi.useFakeTimers();
  const video = media(false);
  const nativeStop = vi.fn();
  const refresh = vi.fn();
  const hold = vi.fn();
  const resume = vi.fn(() => true);
  const setPaused = vi.fn();
  const nativeSource = {
    stream: video,
    stop: nativeStop,
    clear: vi.fn(),
    hold,
    resume,
    setPaused,
    refresh,
    recentMacTexture: false,
  };
  vi.mocked(nativeCaptureStream).mockResolvedValue(nativeSource as any);
  const capture = vi.fn().mockRejectedValue(new Error('NotAllowedError'));
  vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia: capture } });
  const peers: Peer[] = [];
  class Peer {
    remoteReady = false;
    localDescription = { sdp: 'answer' };
    iceGatheringState = 'complete';
    signalingState = 'have-remote-offer';
    setCodecPreferences = vi.fn();
    close = vi.fn();
    addTrack = vi.fn((track: any) => {
      if (track.kind === 'audio') this.audio.sender.track = track;
    });
    audio = {
      direction: 'recvonly',
      receiver: { track: { kind: 'audio' } },
      sender: {
        track: undefined as any,
        setStreams: vi.fn(),
        replaceTrack: vi.fn(async (_track: unknown) => {}),
      },
    };
    video = {
      track: video.video,
      replaceTrack: vi.fn(async (next: any) => {
        this.video.track = next;
      }),
      getParameters: () => ({
        encodings: [{}],
        ...(codecs.length ? { codecs } : {}),
      }),
      setParameters: vi.fn(async (_parameters: unknown) => {}),
    };
    constructor() {
      peers.push(this);
    }
    getSenders() {
      return this.audio.sender.track ? [this.video, this.audio.sender] : [this.video];
    }
    getTransceivers() {
      expect(this.remoteReady).toBe(true);
      return [
        this.audio,
        {
          receiver: { track: video.video },
          sender: this.video,
          setCodecPreferences: this.setCodecPreferences,
        },
      ];
    }
    remote: { sdp?: string } | undefined;
    async setRemoteDescription(description?: { sdp?: string }) {
      this.remoteReady = true;
      this.remote = description;
    }
    async setLocalDescription() {}
    async createAnswer() {
      return {};
    }
  }
  vi.stubGlobal('RTCPeerConnection', Peer);
  let command!: (value: any) => void;
  const reply = vi.fn(async () => {});
  const api = {
    request: vi.fn(async (_lease: string, _request: unknown): Promise<any> => ({
      ok: true,
      result: { ok: true },
    })),
    stop: vi.fn(async () => {}),
    viewHeartbeat: vi.fn(async (_lease: string) => {}),
    input: vi.fn(async (_lease: string, _sequence: number, _events: unknown[]) => {}),
    nativeAudio: vi.fn(async () => new Uint8Array(0)),
    onCommand: (callback: typeof command) => {
      command = callback;
      return () => {};
    },
    registerHost: vi.fn(async () => {}),
    reply,
  };
  disposers.push(startDesktopCaptureHost(api as any));
  const offer = (
    audio = true,
    overlay = true,
    nativeAudio = false,
    quality?: 'auto' | 'saver' | 'hd',
    fps: 30 | 60 = 30,
    sdp = 'offer',
    background = false,
  ) =>
    command({
      id: 'offer',
      op: 'offer',
      lease: 'lease',
      sdp,
      attemptId: 'attempt',
      sourceId: 'screen:1',
      nativeCapture: true,
      nativeAudio,
      cursorOverlay: overlay,
      settings: { audio, fps, ...(quality ? { quality } : {}) },
      background,
    });
  const offerWithoutSettings = (sdp: string) =>
    command({
      id: 'offer',
      op: 'offer',
      lease: 'lease',
      sdp,
      attemptId: 'attempt',
      sourceId: 'screen:1',
      nativeCapture: true,
      cursorOverlay: true,
    });
  return {
    api,
    command,
    video,
    nativeStop,
    nativeSource,
    refresh,
    hold,
    resume,
    setPaused,
    pause: (lease = 'lease') => command({ id: 'hold', op: 'display-hold', lease }),
    swap: (lease = 'lease') => command({ id: 'swap', op: 'display-swap', lease }),
    hide: (hidden: boolean, lease = 'lease') =>
      command({ id: 'hide', op: 'viewer-hidden', lease, hidden }),
    background: (background: boolean, lease = 'lease') =>
      command({ id: 'background', op: 'background-viewing', lease, background }),
    peers,
    capture,
    reply,
    offer,
    offerWithoutSettings,
    reset: (resume = false) =>
      command({ op: 'capture-reset', lease: 'lease', nativeAudio: resume }),
    restoreDisplay: (sourceId = 'screen:1') =>
      command({
        op: 'capture-reset',
        lease: 'lease',
        restoreDisplayCapture: true,
        sourceId,
      }),
    stop: () => command({ op: 'stop' }),
  };
}

it.each([
  ['MacIntel', true],
  ['MacIntel', false],
  ['Win32', true],
  ['Linux x86_64', true],
] as const)(
  'answers with the available codecs on %s when hardware H.264 is %s',
  async (platform, hardware) => {
    const vp8 = { mimeType: 'video/VP8' };
    const h264Legacy = {
      mimeType: 'video/H264',
      sdpFmtpLine: 'packetization-mode=0;profile-level-id=42001f',
    };
    const h264 = {
      mimeType: 'video/H264',
      sdpFmtpLine: 'packetization-mode=1;profile-level-id=42001f',
    };
    const rtx = { mimeType: 'video/rtx' };
    const negotiated = {
      ...h264,
      clockRate: 90000,
      payloadType: 103,
      sdpFmtpLine: h264.sdpFmtpLine + ';x-google-max-bitrate=20000',
    };
    const h = setup([negotiated]);
    const encodingInfo = vi.fn(async ({ video }: MediaEncodingConfiguration) => ({
      supported: true,
      powerEfficient:
        hardware &&
        (video?.contentType === 'video/H264;' + h264.sdpFmtpLine ||
          video?.contentType === 'video/H264;' + h264Legacy.sdpFmtpLine),
    }));
    vi.stubGlobal('navigator', {
      platform,
      mediaCapabilities: { encodingInfo },
      mediaDevices: { getDisplayMedia: h.capture },
    });
    vi.stubGlobal('RTCRtpSender', {
      getCapabilities: () => ({ codecs: [vp8, h264Legacy, rtx, h264] }),
    });
    vi.stubGlobal('RTCRtpReceiver', undefined);
    h.offer(false, true, false, 'auto');
    await flush();
    if (hardware) {
      expect(h.peers[0].setCodecPreferences).toHaveBeenCalledWith([h264, h264Legacy, vp8, rtx]);
      expect(h.peers[0].video.setParameters).toHaveBeenCalledWith(
        expect.objectContaining({ encodings: [{ codec: negotiated }] }),
      );
    } else expect(h.peers[0].setCodecPreferences).not.toHaveBeenCalled();
    expect(h.reply).toHaveBeenCalledWith('offer', 'answer');
  },
);

it('pushes cursor updates immediately over the input data channel without waiting for the 50ms interval', async () => {
  const h = setup();
  h.offer(false, true, false, 'auto');
  await flush();
  const reportCursor = vi.mocked(nativeCaptureStream).mock.calls.at(-1)?.[3];
  expect(reportCursor).toBeTypeOf('function');
  const send = vi.fn();
  const channel = {
    label: 'input-v1',
    readyState: 'open',
    bufferedAmount: 0,
    send,
    close: vi.fn(),
    onopen: null as (() => void) | null,
    onmessage: null as ((event: { data: unknown }) => void) | null,
  };
  (h.peers[0] as unknown as { ondatachannel?: (event: { channel: typeof channel }) => void }).ondatachannel?.({
    channel,
  });
  const cursor = {
    visible: true,
    x: 0.25,
    y: 0.5,
    width: 16,
    height: 16,
    hotX: 1,
    hotY: 1,
    png: 'iVBORw0KGgo=',
  };
  reportCursor!(cursor);
  expect(send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: 'cursor', cursor }));
  reportCursor!(cursor);
  expect(send).toHaveBeenCalledTimes(1);
});

function nativeSound() {
  const sound = media().sound;
  const close = vi.fn(async () => {});
  vi.stubGlobal(
    'AudioContext',
    class {
      close = close;
      async resume() {}
      createMediaStreamDestination() {
        return { stream: { getTracks: () => [sound], getAudioTracks: () => [sound] } };
      }
    },
  );
  return { sound, close };
}

it.each([
  [undefined, 60, 'balanced', 60, 20_000_000, 'detail'],
  ['auto', 60, 'balanced', 60, 20_000_000, 'detail'],
  ['saver', 60, 'maintain-framerate', 60, 2_000_000, 'motion'],
  ['saver', 30, 'maintain-framerate', 30, 2_000_000, 'motion'],
  ['hd', 60, 'maintain-resolution', 60, 20_000_000, 'text'],
  ['hd', 30, 'maintain-resolution', 30, 20_000_000, 'text'],
] as const)(
  'applies the %s tier at %i fps as sender ceilings without restarting capture',
  async (quality, fps, degradationPreference, maxFramerate, maxBitrate, contentHint) => {
    const h = setup();
    h.offer(false, true, false, quality, fps);
    await flush();
    expect(h.peers[0].video.setParameters).toHaveBeenCalledExactlyOnceWith({
      degradationPreference,
      encodings: [{ maxFramerate, maxBitrate }],
    });
    expect(vi.mocked(nativeCaptureStream).mock.calls.at(-1)?.[4]).toBe(maxFramerate);
    expect((h.video.video as { contentHint?: string }).contentHint).toBe(contentHint);
    expect(h.peers).toHaveLength(1);
    expect(h.reply).toHaveBeenCalledWith('offer', 'answer');
    expect(h.nativeStop).not.toHaveBeenCalled();
  },
);

it('captures display video at 60Hz even when sender maxFramerate is 30fps', async () => {
  const h = setup();
  h.offer(false, false, false, 'auto', 30);
  await flush();
  expect(h.capture).toHaveBeenCalledWith({
    audio: false,
    video: { frameRate: { ideal: 60, max: 60 } },
  });
  const lastCall = h.peers[0].video.setParameters.mock.calls.at(-1)?.[0] as {
    encodings: Array<{ maxFramerate?: number }>;
  };
  expect(lastCall.encodings[0].maxFramerate).toBe(30);
});

it.each([
  ['auto', 1.5],
  ['saver', 2],
  ['hd', undefined],
] as const)(
  'scales 4K display capture according to %s tier captureMaxEdge',
  async (quality, expectedScale) => {
    const h = setup();
    (h.video.video as unknown as { getSettings: () => { width: number; height: number } }).getSettings =
      () => ({ width: 3840, height: 2160 });
    h.offer(false, false, false, quality, 60);
    await flush();
    const lastCall = h.peers[0].video.setParameters.mock.calls.at(-1)?.[0] as {
      encodings: Array<{ scaleResolutionDownBy?: number }>;
    };
    expect(lastCall.encodings[0].scaleResolutionDownBy).toBe(expectedScale);
  },
);

it('retunes the same native track in both directions before getSettings catches up', async () => {
  const h = setup();
  const size = { width: 3840, height: 2160 };
  Object.assign(h.nativeSource, { size });
  h.offer(false, true, false, 'auto', 30);
  await flush();
  const video = h.peers[0].video;
  const sender = video.setParameters.mock.calls.at(-1)![0] as {
    encodings: Array<{ scaleResolutionDownBy?: number }>;
  };
  video.getParameters = () => sender;
  const resize = vi.mocked(nativeCaptureStream).mock.calls.at(-1)![8]!;
  expect(sender.encodings[0].scaleResolutionDownBy).toBe(1.5);
  for (const [width, height, scale] of [[1920, 1080, 1], [3840, 2160, 1.5]]) {
    h.pause();
    h.swap();
    Object.assign(size, { width, height });
    resize();
    await flush();
    expect(sender.encodings[0].scaleResolutionDownBy).toBe(scale);
  }
});

it('aligns non-16:9 Retina display scaling to even encoder dimensions', async () => {
  const h = setup();
  (h.video.video as unknown as { getSettings: () => { width: number; height: number } }).getSettings =
    () => ({ width: 2940, height: 1912 });
  h.offer(false, false, false, 'auto', 60);
  await flush();
  const lastCall = h.peers[0].video.setParameters.mock.calls.at(-1)?.[0] as {
    encodings: Array<{ scaleResolutionDownBy?: number }>;
  };
  const scale = lastCall.encodings[0].scaleResolutionDownBy!;
  expect(scale).toBeGreaterThan(1);
  expect(Math.round(2940 / scale) % 2).toBe(0);
  expect(Math.round(1912 / scale) % 2).toBe(0);
});

it.each([
  ['auto', 60, true, true],
  ['auto', 60, false, false],
  ['auto', 30, true, false],
  ['hd', 60, true, false],
  ['saver', 60, true, false],
] as const)('limits queued Mac video only for auto 60 with a live texture (%s, %d, %s)', async (quality, fps, texture, enabled) => {
  const h = setup();
  h.nativeSource.recentMacTexture = texture;
  h.offer(false, true, false, quality, fps);
  await flush();
  const peer = h.peers[0];
  let packetsSent = 0;
  const getStats = vi.fn(async () => {
    packetsSent += 100;
    return new Map<string, unknown>([
      ['v', { id: 'v', type: 'outbound-rtp', kind: 'video', transportId: 't', packetsSent,
        totalPacketSendDelay: packetsSent * 0.12, framesEncoded: packetsSent / 10 }],
      ['t', { selectedCandidatePairId: 'pair' }],
      ['pair', { availableOutgoingBitrate: 20_000_000 }],
    ]);
  });
  Object.assign(peer, { getStats, connectionState: 'connected' });
  const ceiling = () => peer.video.setParameters.mock.calls
    .map(([value]) => (value as RTCRtpSendParameters).encodings[0].maxBitrate)
    .filter((bitrate) => bitrate !== undefined).at(-1);
  const baseline = ceiling();
  await vi.advanceTimersByTimeAsync(750);
  expect(ceiling()).toBe(enabled ? 10_000_000 : baseline);
  if (!enabled) {
    expect(getStats).not.toHaveBeenCalled();
    return;
  }
  h.hide(true);
  await flush();
  h.hide(false);
  await flush();
  expect(ceiling()).toBe(20_000_000);
  await vi.advanceTimersByTimeAsync(750);
  expect(ceiling()).toBe(10_000_000);
  h.background(true);
  await flush();
  expect(ceiling()).toBe(2_000_000);
  h.background(false);
  await flush();
  expect(ceiling()).toBe(20_000_000);
  await vi.advanceTimersByTimeAsync(750);
  expect(ceiling()).toBe(10_000_000);
  h.nativeSource.recentMacTexture = false;
  await vi.advanceTimersByTimeAsync(250);
  expect(ceiling()).toBe(20_000_000);
  h.stop();
  getStats.mockClear();
  await vi.advanceTimersByTimeAsync(1000);
  expect(getStats).not.toHaveBeenCalled();
});

it('reuses Mac pressure samples to serve a new request after motion stops before the next heartbeat', async () => {
  const h = setup();
  h.nativeSource.recentMacTexture = true;
  h.offer(false, true, false, 'auto', 60);
  await flush();
  const [peer] = h.peers as any[];
  const row = {
    type: 'outbound-rtp', id: 'v', kind: 'video', transportId: 't',
    framesEncoded: 40, packetsSent: 940, totalPacketSendDelay: 3, pliCount: 0, firCount: 0,
  };
  const stats = () => new Map<string, unknown>([
    ['v', { ...row }], ['t', { selectedCandidatePairId: 'pair' }],
    ['pair', { availableOutgoingBitrate: 20_000_000 }],
  ]);
  peer.getStats = vi.fn(async () => stats());
  peer.video.getStats = vi.fn(async () => stats());
  peer.connectionState = 'connected';
  vi.stubGlobal('crypto', { randomUUID: () => 'challenge' });
  peer.ondatachannel({
    channel: { label: 'input-v1', protocol: 'portrait-crop-v1', readyState: 'open', bufferedAmount: 0, send: vi.fn() },
  });
  await vi.advanceTimersByTimeAsync(250);
  row.framesEncoded += 12;
  row.pliCount++;
  await vi.advanceTimersByTimeAsync(500);
  expect(h.refresh).not.toHaveBeenCalled();
  row.pliCount += 2;
  await vi.advanceTimersByTimeAsync(250);
  expect(h.refresh).toHaveBeenCalledOnce();
  expect(peer.video.getStats).not.toHaveBeenCalled();
  expect(peer.getStats).toHaveBeenCalledTimes(4);
  row.firCount++;
  await vi.advanceTimersByTimeAsync(250);
  expect(h.refresh).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1000);
  expect(peer.video.getStats).toHaveBeenCalledOnce();
  expect(h.refresh).toHaveBeenCalledTimes(2);
});

it('keeps full resolution while the screen is still only for tiers that ask for it', async () => {
  const h = setup();
  h.offer(false, true, false, 'auto');
  await flush();
  const onMotion = vi.mocked(nativeCaptureStream).mock.calls.at(-1)?.[5];
  expect(onMotion).toBeTypeOf('function');
  const video = h.peers[0].video.setParameters;
  onMotion!(false);
  await flush();
  expect(video).toHaveBeenLastCalledWith(
    expect.objectContaining({ degradationPreference: 'maintain-resolution' }),
  );
  onMotion!(true);
  await flush();
  expect(video).toHaveBeenLastCalledWith(
    expect.objectContaining({ degradationPreference: 'balanced' }),
  );

  const hd = setup();
  hd.offer(false, true, false, 'hd');
  await flush();
  const hdMotion = vi.mocked(nativeCaptureStream).mock.calls.at(-1)?.[5];
  expect(hdMotion).toBeTypeOf('function');
  hdMotion!(false);
  await flush();
  hdMotion!(true);
  await flush();
  for (const [parameters] of hd.peers[0].video.setParameters.mock.calls)
    expect(parameters).toMatchObject({ degradationPreference: 'maintain-resolution' });
});

it('passes the tier bandwidth floor to the viewer offer, leaving legacy offers untouched', async () => {
  const sdp = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 100\r\na=rtpmap:100 VP8/90000\r\n';
  const h = setup();
  h.offer(false, true, false, 'saver', 30, sdp);
  await flush();
  expect(h.peers[0].remote?.sdp).toContain('a=fmtp:100 x-google-start-bitrate=1500;');
  const legacy = setup();
  legacy.offerWithoutSettings(sdp);
  await flush();
  expect(legacy.peers.at(-1)?.remote?.sdp).toBe(sdp);
});

it('clears locked audio and restores its existing sender after unlock without Chromium capture', async () => {
  const h = setup();
  const old = nativeSound();
  h.offer(true, true, true);
  await flush();
  h.capture.mockClear();
  h.reset();
  expect(old.sound.stop).toHaveBeenCalledOnce();
  const next = nativeSound();
  h.reset(true);
  await flush();
  expect(h.peers[0].audio.sender.replaceTrack).toHaveBeenCalledWith(next.sound);
  expect(h.video.getAudioTracks()).toEqual([next.sound]);
  expect(h.capture).not.toHaveBeenCalled();
  expect(h.peers[0].close).not.toHaveBeenCalled();
  h.stop();
  expect(next.sound.stop).toHaveBeenCalled();
});

it.each(['lock', 'stop'])('discards late native audio recovery after %s', async (end) => {
  const h = setup();
  nativeSound();
  h.offer(true, true, true);
  await flush();
  const next = nativeSound();
  let resolve!: (bytes: Uint8Array<ArrayBuffer>) => void;
  h.api.nativeAudio.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  h.reset(true);
  await flush();
  if (end === 'lock') h.reset();
  else h.stop();
  resolve(new Uint8Array(0));
  await flush();
  expect(next.sound.stop).toHaveBeenCalledOnce();
  expect(h.peers[0].audio.sender.replaceTrack).not.toHaveBeenCalled();
});

it.each(['startup', 'connected'] as const)(
  'isolates %s native audio failure from video and the lease',
  async (phase) => {
    const h = setup();
    const audio = nativeSound();
    if (phase === 'startup') h.api.nativeAudio.mockRejectedValueOnce(new Error('audio failed'));
    h.offer(true, true, true);
    await flush();
    expect(h.reply).toHaveBeenCalledWith('offer', 'answer');
    if (phase === 'connected') {
      h.api.nativeAudio.mockRejectedValueOnce(new Error('audio failed'));
      await vi.advanceTimersByTimeAsync(20);
    }
    expect(audio.sound.stop).toHaveBeenCalledOnce();
    expect(audio.close).toHaveBeenCalledOnce();
    expect(h.peers[0].close).not.toHaveBeenCalled();
    expect(h.nativeStop).not.toHaveBeenCalled();
    expect(h.video.video.stop).not.toHaveBeenCalled();
    expect(h.api.stop).not.toHaveBeenCalled();
  },
);

it.each(['resolve', 'reject'] as const)(
  'fences late native audio startup %s after a replacement offer',
  async (outcome) => {
    const h = setup();
    const old = nativeSound();
    let resolve!: (bytes: Uint8Array<ArrayBuffer>) => void;
    let reject!: (error: Error) => void;
    h.api.nativeAudio.mockImplementationOnce(
      () =>
        new Promise((yes, no) => {
          resolve = yes;
          reject = no;
        }),
    );
    h.offer(true, true, true);
    await flush();
    const current = nativeSound();
    h.offer(true, true, true);
    await flush();
    if (outcome === 'resolve') resolve(new Uint8Array(0));
    else reject(new Error('old audio failed'));
    await flush();
    expect(old.sound.stop).toHaveBeenCalledOnce();
    expect(current.sound.stop).not.toHaveBeenCalled();
    expect(h.peers).toHaveLength(1);
    expect(h.peers[0].close).not.toHaveBeenCalled();
    expect(h.api.stop).not.toHaveBeenCalled();
    expect(h.reply).toHaveBeenCalledTimes(1);
  },
);

it.each(['rejected', 'missing', 'without-overlay'])(
  'keeps video after %s audio and restores only its audio sender when permission becomes ready',
  async (mode) => {
    const h = setup();
    const empty = media(false);
    if (mode === 'missing') h.capture.mockResolvedValueOnce(empty);
    h.offer(true, mode !== 'without-overlay');
    await flush();
    const peer = h.peers[0];
    expect(h.reply).toHaveBeenCalledWith('offer', 'answer');
    expect(peer.audio.direction).toBe('sendonly');
    expect(peer.audio.sender.setStreams).toHaveBeenCalledWith(h.video);
    expect(h.video.video.stop).not.toHaveBeenCalled();
    const recovered = media();
    h.capture.mockResolvedValueOnce(recovered);
    await vi.advanceTimersByTimeAsync(DESKTOP_AUDIO_RETRY_MS[0]);
    expect(peer.audio.sender.replaceTrack).toHaveBeenCalledWith(recovered.sound);
    expect(h.peers).toHaveLength(1);
    expect(peer.close).not.toHaveBeenCalled();
    expect(recovered.video.stop).toHaveBeenCalledOnce();
    expect(recovered.sound.stop).not.toHaveBeenCalled();
    expect(h.video.getAudioTracks()).toEqual([recovered.sound]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.capture).toHaveBeenCalledTimes(2);
    h.stop();
    expect(recovered.sound.stop).toHaveBeenCalledOnce();
  },
);

it('exhausts audio retries without closing video or restarting capture', async () => {
  const h = setup();
  h.offer();
  await flush();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(h.capture).toHaveBeenCalledTimes(1 + DESKTOP_AUDIO_RETRY_MS.length);
  expect(h.peers).toHaveLength(1);
  expect(h.peers[0].close).not.toHaveBeenCalled();
  expect(h.video.video.stop).not.toHaveBeenCalled();
  expect(h.nativeStop).not.toHaveBeenCalled();
});

it('waits for a timed-out permission request to settle before retrying and stops its late tracks', async () => {
  const h = setup();
  let finish!: (value: unknown) => void;
  h.capture.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  h.offer();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.reply).toHaveBeenCalledWith('offer', 'answer');
  expect(h.capture).toHaveBeenCalledTimes(1);
  const late = media();
  finish(late);
  await flush();
  late.getTracks().forEach((track) => expect(track.stop).toHaveBeenCalledOnce());
  const recovered = media();
  h.capture.mockResolvedValueOnce(recovered);
  await vi.advanceTimersByTimeAsync(DESKTOP_AUDIO_RETRY_MS[0]);
  expect(h.peers[0].audio.sender.replaceTrack).toHaveBeenCalledWith(recovered.sound);
});

it.each(['capture', 'replaceTrack'] as const)(
  'fences late %s success after audio is disabled by a new offer',
  async (phase) => {
    const h = setup();
    h.offer();
    await flush();
    let finish!: (value?: any) => void;
    const recovered = media();
    if (phase === 'capture')
      h.capture.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
    else {
      h.capture.mockResolvedValueOnce(recovered);
      h.peers[0].audio.sender.replaceTrack.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
    }
    await vi.advanceTimersByTimeAsync(DESKTOP_AUDIO_RETRY_MS[0]);
    h.offer(false);
    await flush();
    finish(phase === 'capture' ? recovered : undefined);
    await flush();
    recovered.getTracks().forEach((track) => expect(track.stop).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.capture).toHaveBeenCalledTimes(2);
    expect(h.peers[1].audio.sender.replaceTrack).not.toHaveBeenCalled();
    expect(h.peers[1].close).not.toHaveBeenCalled();
  },
);

it('cancels scheduled recovery on stop and never attempts audio for an audio-off offer', async () => {
  const h = setup();
  h.offer();
  await flush();
  h.stop();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(h.capture).toHaveBeenCalledTimes(1);
  h.offer(false);
  await flush();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(h.capture).toHaveBeenCalledTimes(1);
  expect(h.peers[1].audio.sender.setStreams).not.toHaveBeenCalled();
});

it('keeps retrying locally after replaceTrack rejects without dropping the video peer', async () => {
  const h = setup();
  h.offer();
  await flush();
  const failed = media();
  h.capture.mockResolvedValueOnce(failed);
  h.peers[0].audio.sender.replaceTrack.mockRejectedValueOnce(new Error('InvalidStateError'));
  await vi.advanceTimersByTimeAsync(DESKTOP_AUDIO_RETRY_MS[0]);
  failed.getTracks().forEach((track) => expect(track.stop).toHaveBeenCalledOnce());
  const recovered = media();
  h.capture.mockResolvedValueOnce(recovered);
  await vi.advanceTimersByTimeAsync(DESKTOP_AUDIO_RETRY_MS[1]);
  expect(h.peers[0].audio.sender.replaceTrack).toHaveBeenLastCalledWith(recovered.sound);
  expect(h.peers[0].close).not.toHaveBeenCalled();
});

it('reports renewals the host answered slowly, counting the ones it leaves out', async () => {
  const h = setup();
  const diagnostic = vi.fn(async (_lease: string, _entry: { event: string }) => {});
  Object.assign(h.api, { diagnostic });
  h.offer(false);
  await flush();
  const [peer] = h.peers as any[];
  const channel: any = {
    label: 'input-v1',
    readyState: 'open',
    bufferedAmount: 0,
    send: vi.fn(),
    close: vi.fn(),
  };
  peer.ondatachannel({ channel });
  let now = 1000;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const renew = async (elapsedMs: number, op = 'heartbeat') => {
    h.api.request.mockImplementationOnce(async () => {
      now += elapsedMs;
      return { ok: true, result: { controlling: true } };
    });
    const request = op === 'heartbeat' ? { op, lease: 'lease' } : { op, lease: 'lease', enabled: true };
    channel.onmessage({ data: JSON.stringify({ type: 'request', id: `${op}-${now}`, request }) });
    await flush();
  };
  await renew(999);
  await renew(6000, 'hostMute');
  await renew(6000);
  await renew(1200);
  await renew(1200);
  now += 60_000;
  await renew(1300);
  expect(
    diagnostic.mock.calls.filter(([, entry]) => entry.event === 'slow-heartbeat'),
  ).toEqual([
    ['lease', { event: 'slow-heartbeat', attemptId: 'attempt', elapsedMs: 6000, skipped: 0 }],
    ['lease', { event: 'slow-heartbeat', attemptId: 'attempt', elapsedMs: 1300, skipped: 2 }],
  ]);
});

it('answers control requests on the input channel without risking the session', async () => {
  const h = setup();
  h.offer(false);
  await flush();
  const [peer] = h.peers as any[];
  const channel: any = {
    label: 'input-v1',
    readyState: 'open',
    bufferedAmount: 0,
    send: vi.fn(),
    close: vi.fn(),
  };
  peer.ondatachannel({ channel });
  const replies = () =>
    channel.send.mock.calls
      .map(([data]: [string]) => JSON.parse(data))
      .filter((message: any) => message.type === 'reply');
  const ask = async (id: string, request: unknown) => {
    channel.onmessage({ data: JSON.stringify({ type: 'request', id, request }) });
    await flush();
  };
  await ask('mute', { op: 'hostMute', lease: 'lease', enabled: true });
  expect(h.api.request).toHaveBeenCalledWith('lease', {
    op: 'hostMute',
    lease: 'lease',
    enabled: true,
  });
  expect(replies().at(-1)).toEqual({ type: 'reply', id: 'mute', ok: true, result: { ok: true } });
  h.api.request.mockResolvedValueOnce({ ok: false, error: 'DESKTOP_VIEW_ONLY' });
  await ask('control', { op: 'control', lease: 'lease', enabled: true });
  expect(replies().at(-1)).toEqual({
    type: 'reply',
    id: 'control',
    ok: false,
    error: 'DESKTOP_VIEW_ONLY',
  });
  h.api.request.mockClear();
  await ask('start', { op: 'start', displayId: '1' });
  await ask('list', { op: 'windowAction', lease: 'lease', action: 'list' });
  expect(h.api.request).not.toHaveBeenCalled();
  expect(
    replies()
      .slice(-2)
      .map((reply: any) => reply.error),
  ).toEqual(['DESKTOP_CHANNEL_UNSUPPORTED', 'DESKTOP_CHANNEL_UNSUPPORTED']);
  h.api.request.mockResolvedValueOnce({ ok: true, result: 'x'.repeat(40_000) });
  await ask('modes', { op: 'displayModes', lease: 'lease' });
  expect(replies().at(-1)).toMatchObject({ id: 'modes', error: 'DESKTOP_REPLY_TOO_LARGE' });
  h.api.request.mockImplementation(() => new Promise(() => {}));
  for (let i = 0; i < 9; i++) await ask(`slow-${i}`, { op: 'clipboardVersion', lease: 'lease' });
  expect(replies().at(-1)).toMatchObject({ id: 'slow-8', error: 'DESKTOP_CHANNEL_BUSY' });
  expect(h.api.stop).not.toHaveBeenCalled();
  expect(peer.close).not.toHaveBeenCalled();
  expect(channel.close).not.toHaveBeenCalled();
});

it.each([false, true])(
  'preserves capture on input overload (release rejects: %s)',
  async (reject) => {
    const h = setup();
    h.offer(false);
    await flush();
    const [peer] = h.peers as any[];
    const channel: any = {
      label: 'input-v1',
      readyState: 'open',
      bufferedAmount: 0,
      send: vi.fn(),
      close: vi.fn(),
    };
    peer.ondatachannel({ channel });
    const inputs: Array<{ resolve: () => void; reject: () => void }> = [];
    h.api.input.mockImplementation(
      () =>
        new Promise<void>((resolve, reject) => {
          inputs.push({ resolve, reject: () => reject(new Error('Input unavailable')) });
        }),
    );
    const batch = (sequence: number) =>
      channel.onmessage?.({
        data: JSON.stringify({ sequence, events: [{ kind: 'scroll', dx: 0, dy: 1 }] }),
      });
    for (let sequence = 1; sequence <= 8; sequence++) batch(sequence);
    channel.onmessage({
      data: JSON.stringify({
        type: 'request',
        id: 'mute',
        request: { op: 'hostMute', lease: 'lease', enabled: true },
      }),
    });
    await flush();
    expect(JSON.parse(channel.send.mock.calls.at(-1)[0])).toEqual({
      type: 'reply',
      id: 'mute',
      ok: true,
      result: { ok: true },
    });
    expect(h.api.stop).not.toHaveBeenCalled();
    batch(9);
    expect(h.api.input).toHaveBeenLastCalledWith('lease', 9, [{ kind: 'release' }]);
    channel.onmessage({
      data: JSON.stringify({
        type: 'request',
        id: 'during-release',
        request: { op: 'clipboardVersion', lease: 'lease' },
      }),
    });
    batch(10);
    expect(h.api.input).toHaveBeenCalledTimes(9);
    inputs.slice(0, 8).forEach((input) => input.resolve());
    await flush();
    expect(JSON.parse(channel.send.mock.calls.at(-1)[0])).toMatchObject({
      id: 'during-release',
      ok: true,
    });
    batch(11);
    expect(h.api.input).toHaveBeenCalledTimes(9);
    await vi.advanceTimersByTimeAsync(2000);
    const ping = channel.send.mock.calls
      .map(([data]: [string]) => JSON.parse(data))
      .find((message: any) => message.type === 'viewPing');
    channel.onmessage({ data: ping.challenge });
    expect(h.api.viewHeartbeat).toHaveBeenCalledWith('lease');
    expect(channel.close).not.toHaveBeenCalled();
    if (reject) inputs[8].reject();
    else inputs[8].resolve();
    await flush();
    if (reject) expect(channel.close).toHaveBeenCalledOnce();
    else {
      expect(channel.close).not.toHaveBeenCalled();
      batch(12);
      expect(h.api.input).toHaveBeenLastCalledWith('lease', 12, [{ kind: 'scroll', dx: 0, dy: 1 }]);
    }
    expect(h.api.stop).not.toHaveBeenCalled();
    expect(peer.close).not.toHaveBeenCalled();
    expect(h.nativeStop).not.toHaveBeenCalled();
    expect(h.video.video.stop).not.toHaveBeenCalled();
  },
);

it.each(['{', JSON.stringify({ sequence: 9, events: [{ kind: 'scroll', dx: 0, dy: 2001 }] })])(
  'still rejects malformed input when the input channel is full: %s',
  async (data) => {
    const h = setup();
    h.offer(false);
    await flush();
    const channel: any = { label: 'input-v1', readyState: 'open', close: vi.fn() };
    (h.peers[0] as any).ondatachannel({ channel });
    h.api.input.mockImplementation(() => new Promise(() => {}));
    for (let sequence = 1; sequence <= 8; sequence++)
      channel.onmessage({ data: JSON.stringify({ sequence, events: [] }) });
    channel.onmessage({ data });
    expect(h.api.stop).toHaveBeenCalledOnce();
    expect(h.api.input).toHaveBeenCalledTimes(8);
  },
);

it('follows a display swap on the same peer without restarting capture', async () => {
  const h = setup();
  h.offer(false);
  await flush();
  const [peer] = h.peers;
  h.pause('other-lease');
  h.swap('other-lease');
  expect(h.hold).not.toHaveBeenCalled();
  expect(h.resume).not.toHaveBeenCalled();
  expect(h.reply).toHaveBeenLastCalledWith('swap', false);
  h.pause();
  expect(h.hold).toHaveBeenCalledOnce();
  h.swap();
  await flush();
  expect(h.resume).toHaveBeenCalledOnce();
  expect(h.reply).toHaveBeenLastCalledWith('swap', true);
  expect(h.peers).toHaveLength(1);
  expect(peer.close).not.toHaveBeenCalled();
  expect(h.nativeStop).not.toHaveBeenCalled();
  expect(h.api.stop).not.toHaveBeenCalled();
});

it('reports a browser-captured stream as not kept, so the video is rebuilt', async () => {
  const h = setup();
  h.capture.mockResolvedValueOnce(media(false));
  const nativeStarts = vi.mocked(nativeCaptureStream).mock.calls.length;
  h.offer(false, false);
  await flush();
  expect(h.reply).toHaveBeenCalledWith('offer', 'answer');
  expect(vi.mocked(nativeCaptureStream).mock.calls).toHaveLength(nativeStarts);
  h.pause();
  h.swap();
  await flush();
  expect(h.hold).not.toHaveBeenCalled();
  expect(h.reply).toHaveBeenLastCalledWith('swap', false);
});

async function startMutedDisplay() {
  const h = setup();
  const initial = media();
  const replacement = media(false);
  const first = Promise.withResolvers<string | null>();
  const nativeFrame = vi.fn<(lease: string, keyframe: boolean) => Promise<string | null>>()
    .mockReturnValueOnce(first.promise);
  Object.assign(h.api, { nativeFrame });
  const actual = await vi.importActual<typeof import('../nativeCaptureStream')>(
    '../nativeCaptureStream',
  );
  vi.mocked(nativeCaptureStream).mockImplementation(actual.nativeCaptureStream);
  const drawImage = vi.fn();
  vi.stubGlobal('document', {
    createElement: () => ({
      getContext: () => ({ drawImage, clearRect: vi.fn() }),
      captureStream: () => replacement,
    }),
  });
  vi.stubGlobal('createImageBitmap', async () => ({ width: 800, height: 600, close: vi.fn() }));
  h.capture.mockResolvedValueOnce(initial);
  h.offer(true, false);
  await flush();
  const [peer] = h.peers;
  peer.video.track = initial.video;
  expect(h.reply).toHaveBeenCalledWith('offer', 'answer');
  (initial.video as { onmute?: () => void }).onmute?.();
  expect(nativeFrame).toHaveBeenCalledWith('lease', true);
  return { h, initial, replacement, peer, first, nativeFrame, drawImage };
}

it.each([null, 'AA=='])('coalesces lock resets during fallback and discards the old first frame (%s)', async (stale) => {
  const { h, initial, replacement, peer, first, nativeFrame, drawImage } = await startMutedDisplay();
  nativeFrame.mockResolvedValueOnce('AQ==');
  h.reset();
  h.reset();
  expect(nativeFrame).toHaveBeenCalledOnce();
  first.resolve(stale);
  await flush();
  expect(nativeFrame.mock.calls).toEqual([['lease', true], ['lease', true]]);
  expect(drawImage).toHaveBeenCalledOnce();
  expect(peer.video.replaceTrack).toHaveBeenCalledOnce();
  expect(peer.video.track).toBe(replacement.video);
  expect(initial.video.stop).toHaveBeenCalledOnce();
  expect(initial.sound.stop).not.toHaveBeenCalled();
  expect(peer.audio.sender.track).toBe(initial.sound);
  expect(peer.audio.sender.replaceTrack).not.toHaveBeenCalled();
  expect(peer.close).not.toHaveBeenCalled();
  expect(h.peers).toHaveLength(1);

  const restored = media();
  h.capture.mockResolvedValueOnce(restored);
  h.restoreDisplay();
  await flush();
  expect(peer.video.track).toBe(restored.video);
  expect(initial.getVideoTracks()).toEqual([restored.video]);
  expect(peer.video.replaceTrack).toHaveBeenCalledTimes(2);
  expect(replacement.video.stop).toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(100);
  expect(nativeFrame).toHaveBeenCalledTimes(2);
  expect(peer.close).not.toHaveBeenCalled();
});

it('does not retry a rejected capture permission on an overlapping reset', async () => {
  const { h, peer, first, nativeFrame } = await startMutedDisplay();
  h.reset();
  first.reject(new Error('PERMISSION_DENIED'));
  await flush();
  expect(nativeFrame).toHaveBeenCalledOnce();
  expect(peer.video.replaceTrack).not.toHaveBeenCalled();
  expect(peer.close).toHaveBeenCalledOnce();
});

it.each(['stop', 'offer'])('drops a pending fallback reset on %s', async (end) => {
  const { h, peer, first, nativeFrame } = await startMutedDisplay();
  h.reset();
  if (end === 'stop') h.stop();
  else {
    h.capture.mockResolvedValueOnce(media());
    h.command({ op: 'offer', id: 'next', lease: 'next', sourceId: 'screen:1', sdp: 'offer' });
    await flush();
    expect(h.reply).toHaveBeenCalledWith('next', 'answer');
  }
  first.resolve(null);
  await flush();
  expect(nativeFrame).toHaveBeenCalledOnce();
  expect(peer.video.replaceTrack).not.toHaveBeenCalled();
  expect(peer.close).toHaveBeenCalledOnce();
  if (end === 'offer') expect(h.peers[1].close).not.toHaveBeenCalled();
});

it.each(['unrelated', 'empty', 'repeated'])('bounds failed first-frame recovery after %s resets', async (reset) => {
  const { h, peer, first, nativeFrame, initial } = await startMutedDisplay();
  const retry = Promise.withResolvers<null>();
  nativeFrame.mockReturnValueOnce(retry.promise);
  if (reset === 'unrelated') {
    h.command({ op: 'capture-reset', lease: 'other' });
    (initial.video as { onended?: () => void }).onended?.();
  } else h.reset();
  first.resolve(null);
  await flush();
  if (reset === 'repeated') h.reset();
  retry.resolve(null);
  await flush();
  expect(nativeFrame).toHaveBeenCalledTimes(reset === 'unrelated' ? 1 : 2);
  expect(peer.video.replaceTrack).not.toHaveBeenCalled();
  expect(peer.close).toHaveBeenCalledOnce();
});

it('falls back to native capture on lock or UAC, restores GPU capture on unlock, and can fall back again', async () => {
  const h = setup();
  const initial = media(true);
  const restored = media(true);
  const nativeFirst = media(false);
  const nativeSecond = media(false);
  const stopFirst = vi.fn();
  const stopSecond = vi.fn();
  vi.mocked(nativeCaptureStream)
    .mockResolvedValueOnce({
      stream: nativeFirst,
      stop: stopFirst,
      clear: vi.fn(),
      hold: vi.fn(),
      resume: vi.fn(() => true),
      setPaused: vi.fn(),
      refresh: vi.fn(),
    } as any)
    .mockResolvedValueOnce({
      stream: nativeSecond,
      stop: stopSecond,
      clear: vi.fn(),
      hold: vi.fn(),
      resume: vi.fn(() => true),
      setPaused: vi.fn(),
      refresh: vi.fn(),
    } as any);
  h.capture
    .mockResolvedValueOnce(initial)
    .mockRejectedValueOnce(new Error('NotAllowedError'))
    .mockResolvedValueOnce(restored);

  h.offer(true, false, false, 'auto', 60);
  await flush();
  const [peer] = h.peers;
  peer.video.track = initial.video;
  expect(h.reply).toHaveBeenCalledWith('offer', 'answer');

  (initial.video as { onmute?: () => void }).onmute?.();
  await flush();
  expect(peer.video.replaceTrack).toHaveBeenLastCalledWith(nativeFirst.video);
  expect(initial.video.stop).toHaveBeenCalledOnce();

  h.restoreDisplay('screen:1');
  await flush();
  expect(stopFirst).not.toHaveBeenCalled();

  h.restoreDisplay('screen:1');
  await flush();
  expect(peer.video.replaceTrack).toHaveBeenLastCalledWith(restored.video);
  expect(peer.audio.sender.replaceTrack).toHaveBeenLastCalledWith(restored.sound);
  expect(stopFirst).toHaveBeenCalledOnce();

  h.reset();
  await flush();
  expect(peer.video.replaceTrack).toHaveBeenLastCalledWith(nativeSecond.video);
  expect(restored.video.stop).toHaveBeenCalledOnce();
});

it.each(['gpu', 'unlock'])('disposes all unclaimed tracks when %s replacement fails', async (source) => {
  const h = setup();
  if (source === 'gpu') {
    Object.assign(h.api, { gpuCapture: vi.fn(), gpuFallback: vi.fn(async () => 'screen:1') });
    vi.mocked(gpuCaptureStream).mockResolvedValueOnce({ stream: media(false), stop: vi.fn() } as any);
    h.command({
      id: 'offer', op: 'offer', lease: 'lease', sdp: 'offer', attemptId: 'attempt',
      gpuCapture: true, settings: { audio: false, fps: 30, quality: 'auto' },
    });
  } else h.offer(true, false);
  await flush();
  const replacement = media(true);
  h.capture.mockResolvedValueOnce(replacement);
  h.peers[0].video.replaceTrack.mockRejectedValueOnce(new Error('InvalidModificationError'));
  if (source === 'gpu') h.command({ op: 'capture-reset', lease: 'lease', gpuFallback: true });
  else h.restoreDisplay();
  await flush();
  expect(h.peers[0].video.replaceTrack).toHaveBeenCalledWith(replacement.video);
  expect(replacement.video.stop).toHaveBeenCalledOnce();
  expect(replacement.sound.stop).toHaveBeenCalledOnce();
});

it.each(['unlock', 'relock', 'stop'])('honors the last display request during native fallback (%s)', async (end) => {
  const h = setup();
  const initial = media(false);
  const restored = media(false);
  h.capture.mockResolvedValueOnce(initial).mockResolvedValueOnce(restored);
  h.offer(false, false);
  await flush();
  let finish!: () => void;
  vi.mocked(nativeCaptureStream).mockImplementationOnce(
    () => new Promise((resolve) => { finish = () => resolve(h.nativeSource as any); }),
  );
  h.reset();
  h.restoreDisplay('screen:2');
  if (end === 'relock') h.reset();
  if (end === 'stop') h.stop();
  finish();
  await flush();
  expect(h.capture).toHaveBeenCalledTimes(end === 'unlock' ? 2 : 1);
  if (end === 'unlock') expect(h.peers[0].video.track).toBe(restored.video);
  else expect(h.peers[0].video.replaceTrack).not.toHaveBeenCalledWith(restored.video);
});

it.each(['success', 'failure'])('rolls back a display switch invalidated by a new lock (%s)', async (outcome) => {
  const h = setup();
  h.offer(false, false);
  await flush();
  const peer = h.peers[0];
  const original = peer.video.track;
  const replacement = media(false);
  h.capture.mockResolvedValueOnce(replacement);
  let finish!: () => void;
  peer.video.replaceTrack.mockImplementationOnce(
    (next) => new Promise<void>((resolve) => {
      finish = () => { peer.video.track = next; resolve(); };
    }),
  );
  if (outcome === 'failure')
    peer.video.replaceTrack.mockRejectedValueOnce(new Error('InvalidModificationError'));
  h.restoreDisplay();
  await flush();
  h.reset();
  finish();
  await flush();
  expect(peer.video.replaceTrack).toHaveBeenLastCalledWith(original);
  expect(peer.close).toHaveBeenCalledTimes(outcome === 'failure' ? 1 : 0);
  expect(replacement.video.stop).toHaveBeenCalledOnce();
  if (outcome === 'success') expect(peer.video.track).toBe(original);
});

it('reports a native stream that already ended as not kept', async () => {
  const h = setup();
  h.offer(false);
  await flush();
  h.resume.mockReturnValueOnce(false);
  h.pause();
  h.swap();
  await flush();
  expect(h.reply).toHaveBeenLastCalledWith('swap', false);
});

it('pauses and resumes the video encoder in place while the viewer is hidden', async () => {
  const h = setup();
  h.offer(false, true, false, 'auto');
  await flush();
  const [peer] = h.peers;
  const tuned = { maxFramerate: 30, maxBitrate: 20_000_000 };
  let current = { encodings: [{ ...tuned }] } as RTCRtpSendParameters;
  peer.video.getParameters = () => structuredClone(current) as any;
  const setParameters = vi.fn(async (next: any) => {
    current = structuredClone(next);
  });
  peer.video.setParameters = setParameters;

  h.hide(true, 'other-lease');
  await flush();
  expect(setParameters).not.toHaveBeenCalled();
  expect(h.reply).toHaveBeenLastCalledWith('hide', false);
  h.hide(true);
  await flush();
  expect(current.encodings).toEqual([{ ...tuned, active: false }]);
  expect(h.reply).toHaveBeenLastCalledWith('hide', true);
  expect(h.setPaused).toHaveBeenLastCalledWith(true);
  vi.mocked(nativeCaptureStream).mock.calls.at(-1)?.[5]?.(false);
  await flush();
  expect(current).toMatchObject({
    encodings: [{ active: false }],
    degradationPreference: 'maintain-resolution',
  });
  h.hide(true);
  await flush();
  expect(setParameters).toHaveBeenCalledTimes(2);
  h.hide(false);
  await flush();
  expect(current.encodings).toEqual([{ ...tuned, active: true }]);
  expect(h.setPaused).toHaveBeenLastCalledWith(false);
  expect(h.peers).toHaveLength(1);
  expect(peer.close).not.toHaveBeenCalled();
  expect(h.nativeStop).not.toHaveBeenCalled();
  expect(h.api.stop).not.toHaveBeenCalled();
});

it('applies a pause that arrives while the new peer is still being set up', async () => {
  const h = setup();
  h.offer(false, true, false, 'auto');
  h.hide(true);
  await flush();
  const [peer] = h.peers;
  expect(peer.video.setParameters).toHaveBeenLastCalledWith(
    expect.objectContaining({ encodings: [expect.objectContaining({ active: false })] }),
  );
  expect(h.setPaused).toHaveBeenLastCalledWith(true);
});

it('reports a rejected encoder resume so the viewer rebuilds the video', async () => {
  const h = setup();
  h.offer(false, true, false, 'auto');
  await flush();
  const [peer] = h.peers;
  peer.video.setParameters = vi.fn(async () => {
    throw new Error('InvalidModificationError');
  });
  h.hide(false);
  await flush();
  expect(h.reply).toHaveBeenLastCalledWith('hide', false);
  peer.video.setParameters = vi.fn(async (_parameters: unknown) => {});
  h.hide(true);
  await flush();
  expect(h.reply).toHaveBeenLastCalledWith('hide', true);
  expect(peer.close).not.toHaveBeenCalled();
});

it('caps a background viewer at the saver tier in place and restores its own tier', async () => {
  const h = setup();
  h.offer(false, true, false, 'hd', 60);
  await flush();
  const [peer] = h.peers;
  let current = structuredClone(peer.video.setParameters.mock.calls[0][0]) as RTCRtpSendParameters;
  peer.video.getParameters = () => structuredClone(current) as any;
  const setParameters = vi.fn(async (next: any) => {
    current = structuredClone(next);
  });
  peer.video.setParameters = setParameters;

  h.background(true, 'other-lease');
  await flush();
  expect(setParameters).not.toHaveBeenCalled();
  h.background(true);
  await flush();
  expect(current).toEqual({
    degradationPreference: 'maintain-framerate',
    encodings: [{ maxFramerate: 30, maxBitrate: 2_000_000 }],
  });
  h.background(true);
  await flush();
  expect(setParameters).toHaveBeenCalledOnce();
  h.background(false);
  await flush();
  expect(current).toEqual({
    degradationPreference: 'maintain-resolution',
    encodings: [{ maxFramerate: 60, maxBitrate: 20_000_000 }],
  });
  expect(h.peers).toHaveLength(1);
  expect(peer.close).not.toHaveBeenCalled();
  expect(h.nativeStop).not.toHaveBeenCalled();
});

it('starts a peer negotiated in the background at the saver ceilings, keeping its capture rate', async () => {
  const h = setup();
  h.offer(false, true, false, 'auto', 60, 'offer', true);
  await flush();
  expect(h.peers[0].video.setParameters).toHaveBeenCalledExactlyOnceWith({
    degradationPreference: 'maintain-framerate',
    encodings: [{ maxFramerate: 30, maxBitrate: 2_000_000 }],
  });
  expect(vi.mocked(nativeCaptureStream).mock.calls.at(-1)?.[4]).toBe(60);
});

it('applies a background change that arrives while the new peer is still being set up', async () => {
  const h = setup();
  h.offer(false, true, false, 'auto', 60);
  h.background(true);
  await flush();
  expect(h.peers[0].video.setParameters).toHaveBeenLastCalledWith(
    expect.objectContaining({ encodings: [{ maxFramerate: 30, maxBitrate: 2_000_000 }] }),
  );
});

it('keeps a still HD screen sharp under the background saver ceilings', async () => {
  const h = setup();
  h.offer(false, true, false, 'hd', 60);
  await flush();
  const onMotion = vi.mocked(nativeCaptureStream).mock.calls.at(-1)?.[5];
  const video = h.peers[0].video.setParameters;
  h.background(true);
  await flush();
  expect(video).toHaveBeenLastCalledWith(
    expect.objectContaining({ degradationPreference: 'maintain-framerate' }),
  );
  onMotion!(false);
  await flush();
  expect(video).toHaveBeenLastCalledWith({
    degradationPreference: 'maintain-resolution',
    encodings: [{ maxFramerate: 30, maxBitrate: 2_000_000 }],
  });
});

it('retries a missing native first frame before the two-second heartbeat', async () => {
  const h = setup();
  h.offer(false, true, false, 'auto');
  await flush();
  const [peer] = h.peers as any[];
  const outbound = { type: 'outbound-rtp', kind: 'video', framesEncoded: 0 };
  peer.video.getStats = async () => new Map([['video', outbound]]);
  peer.connectionState = 'connected';
  peer.onconnectionstatechange();
  await vi.advanceTimersByTimeAsync(249);
  expect(h.refresh).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(h.refresh).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.refresh).toHaveBeenCalledTimes(2);
});

async function stillViewer(protocol = '', readyState = 'open') {
  const h = setup();
  h.offer(false, true, false, 'auto');
  await flush();
  const [peer] = h.peers as any[];
  const outbound = { type: 'outbound-rtp', kind: 'video', framesEncoded: 1 };
  peer.video.getStats = vi.fn(async () => new Map([['video', outbound]]));
  peer.connectionState = 'connected';
  peer.onconnectionstatechange();
  const channel: any = { label: 'input-v1', readyState, protocol, bufferedAmount: 0, send: vi.fn() };
  peer.ondatachannel({ channel });
  return { h, outbound, peer, channel };
}

it('repaints a single native picture for legacy viewers until a second frame is encoded', async () => {
  const { h, outbound } = await stillViewer();
  await vi.advanceTimersByTimeAsync(249);
  expect(h.refresh).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(81);
  expect(h.refresh).toHaveBeenCalledTimes(4);
  outbound.framesEncoded++;
  await vi.advanceTimersByTimeAsync(500);
  expect(h.refresh).toHaveBeenCalledTimes(4);
});

it('bounds legacy startup repaints even if the encoder suppresses every duplicate', async () => {
  const { h, peer } = await stillViewer();
  await vi.advanceTimersByTimeAsync(1200);
  expect(h.refresh).toHaveBeenCalledTimes(7);
  expect(peer.video.getStats).toHaveBeenCalledTimes(6);
});

it('handles a late legacy channel without adding work for a current viewer', async () => {
  const { h, channel } = await stillViewer('', 'connecting');
  await vi.advanceTimersByTimeAsync(400);
  expect(h.refresh).toHaveBeenCalledOnce();
  channel.readyState = 'open';
  channel.onopen();
  await vi.advanceTimersByTimeAsync(50);
  expect(h.refresh).toHaveBeenCalledTimes(3);
});

it('leaves negotiated viewers on their single-frame path', async () => {
  const { h } = await stillViewer('portrait-crop-v1');
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.refresh).toHaveBeenCalledOnce();
});

it.each(['hidden', 'stopped', 'disconnected', 'replaced', 'closed'])(
  'ends legacy startup checks when the stream is %s',
  async (reason) => {
    const { h, peer, channel } = await stillViewer();
    await vi.advanceTimersByTimeAsync(250);
    expect(h.refresh).toHaveBeenCalledTimes(2);
    if (reason === 'hidden') h.hide(true);
    if (reason === 'stopped') h.stop();
    if (reason === 'disconnected') peer.connectionState = 'disconnected';
    if (reason === 'replaced') peer.video.track = { kind: 'video' };
    if (reason === 'closed') channel.readyState = 'closed';
    await vi.advanceTimersByTimeAsync(500);
    expect(h.refresh).toHaveBeenCalledTimes(2);
  },
);

it('refreshes the native picture on connection and once per new receiver keyframe request', async () => {
  const h = setup();
  h.offer(false, true, false, 'auto');
  await flush();
  const [peer] = h.peers as any[];
  const outbound = { type: 'outbound-rtp', kind: 'video', framesEncoded: 1, pliCount: 0 };
  peer.video.getStats = async () => new Map([['video', outbound]]);
  peer.connectionState = 'connected';
  peer.onconnectionstatechange();
  vi.stubGlobal('crypto', { randomUUID: () => 'challenge' });
  peer.ondatachannel({
    channel: { label: 'input-v1', readyState: 'open', bufferedAmount: 0, send: vi.fn() },
  });
  await vi.advanceTimersByTimeAsync(2000);
  expect(h.refresh).toHaveBeenCalledOnce();
  outbound.pliCount++;
  await vi.advanceTimersByTimeAsync(4000);
  expect(h.refresh).toHaveBeenCalledTimes(2);
});

it('converges a rejected background retune on the next heartbeat tick', async () => {
  const h = setup();
  h.offer(false, true, false, 'hd', 60);
  await flush();
  const [peer] = h.peers as any[];
  let current = structuredClone(peer.video.setParameters.mock.calls[0][0]);
  peer.video.getParameters = () => structuredClone(current);
  let reject = true;
  const setParameters = vi.fn(async (next: any) => {
    if (reject) throw new Error('InvalidModificationError');
    current = structuredClone(next);
  });
  peer.video.setParameters = setParameters;
  vi.stubGlobal('crypto', { randomUUID: () => 'challenge' });
  peer.ondatachannel({
    channel: { label: 'input-v1', readyState: 'open', bufferedAmount: 0, send: vi.fn() },
  });
  h.background(true);
  await flush();
  expect(current.encodings).toEqual([{ maxFramerate: 60, maxBitrate: 20_000_000 }]);
  reject = false;
  await vi.advanceTimersByTimeAsync(2000);
  expect(current.encodings).toEqual([{ maxFramerate: 30, maxBitrate: 2_000_000 }]);
  const calls = setParameters.mock.calls.length;
  await vi.advanceTimersByTimeAsync(4000);
  expect(setParameters).toHaveBeenCalledTimes(calls);
  expect(peer.close).not.toHaveBeenCalled();
});

it('prefers hardware HEVC ahead of H.264 when supported and power efficient', async () => {
  const h = setup();
  const vp8 = { mimeType: 'video/VP8', clockRate: 90000 };
  const h264 = {
    mimeType: 'video/H264',
    clockRate: 90000,
    sdpFmtpLine: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f',
  };
  const h265 = {
    mimeType: 'video/H265',
    clockRate: 90000,
    sdpFmtpLine: 'level-id=123;profile-id=1;tier-flag=0;tx-mode=SRST',
  };
  vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [vp8, h264, h265] }) });
  Object.defineProperty(navigator, 'mediaCapabilities', {
    configurable: true,
    value: {
      encodingInfo: vi.fn(async () => ({ supported: true, smooth: true, powerEfficient: true })),
    },
  });
  h.offer(false, false, false, 'auto', 60);
  await flush();
  expect(h.peers[0].setCodecPreferences).toHaveBeenCalledWith([h265, h264, vp8]);
});

it('routes unordered input-move-v1 moves monotonically and boosts 30fps capture to 60fps during active input', async () => {
  const h = setup();
  h.capture.mockResolvedValueOnce(h.video);
  h.offer(false, false, false, 'auto', 30);
  await flush();
  const [peer] = h.peers as any[];
  const initialCall = peer.video.setParameters.mock.calls.at(-1)?.[0] as {
    encodings: Array<{ maxFramerate?: number }>;
  };
  expect(initialCall.encodings[0].maxFramerate).toBe(30);
  const reliable = {
    label: 'input-v1',
    readyState: 'open',
    bufferedAmount: 0,
    send: vi.fn(),
    close: vi.fn(),
    onmessage: null as any,
  };
  const move = {
    label: 'input-move-v1',
    readyState: 'open',
    bufferedAmount: 0,
    send: vi.fn(),
    close: vi.fn(),
    onmessage: null as any,
  };
  peer.ondatachannel({ channel: reliable });
  peer.ondatachannel({ channel: move });
  move.onmessage({
    data: JSON.stringify({ sequence: 2, after: 0, events: [{ kind: 'move', x: 0.4, y: 0.5 }] }),
  });
  await flush();
  expect(h.api.input).toHaveBeenCalledWith('lease', 2, [{ kind: 'move', x: 0.4, y: 0.5 }], true);
  const boostedCall = peer.video.setParameters.mock.calls.at(-1)?.[0] as {
    encodings: Array<{ maxFramerate?: number }>;
  };
  expect(boostedCall.encodings[0].maxFramerate).toBe(60);
  move.onmessage({
    data: JSON.stringify({ sequence: 1, after: 0, events: [{ kind: 'move', x: 0.1, y: 0.1 }] }),
  });
  await flush();
  expect(h.api.input).toHaveBeenCalledTimes(1);
  reliable.onmessage({
    data: JSON.stringify({
      sequence: 5,
      events: [{ kind: 'button', button: 0, down: true, x: 0.4, y: 0.5 }],
    }),
  });
  await flush();
  expect(h.api.input).toHaveBeenCalledTimes(2);
  move.onmessage({
    data: JSON.stringify({ sequence: 3, after: 4, events: [{ kind: 'move', x: 0.2, y: 0.2 }] }),
  });
  await flush();
  expect(h.api.input).toHaveBeenCalledTimes(2);
  move.onmessage({
    data: JSON.stringify({
      sequence: 4,
      after: 5,
      events: [{ kind: 'button', button: 0, down: false, x: 0.2, y: 0.2 }],
    }),
  });
  expect(move.close).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(2000);
  const decayedCall = peer.video.setParameters.mock.calls.at(-1)?.[0] as {
    encodings: Array<{ maxFramerate?: number }>;
  };
  expect(decayedCall.encodings[0].maxFramerate).toBe(30);
});

it.each([
  ['Windows', 'auto', 30, 8_000_000, 20_000_000],
  ['Windows', 'auto', 60, 8_000_000, 20_000_000],
  ['Windows', 'hd', 60, 20_000_000, 20_000_000],
  ['Windows', 'saver', 30, 2_000_000, 2_000_000],
  ['Macintosh', 'auto', 30, 20_000_000, 20_000_000],
] as const)('uses a temporary drag ceiling on %s %s %i fps', async (platform, quality, fps, drag, idle) => {
  const h = setup();
  Object.defineProperty(navigator, 'userAgent', { value: platform });
  h.capture.mockResolvedValueOnce(h.video);
  h.offer(false, false, false, quality, fps);
  await flush();
  const peer = h.peers[0] as any;
  const channel = (label: string) => {
    const ch = { label, readyState: 'open', send: vi.fn(), close: vi.fn(), onmessage: null as any };
    peer.ondatachannel({ channel: ch });
    let sequence = 0;
    return async (event: object) => {
      ch.onmessage({ data: JSON.stringify({ sequence: ++sequence, events: [event] }) });
      await flush();
    };
  };
  const reliable = channel('input-v1');
  const move = channel('input-move-v1');
  const settings = () => peer.video.setParameters.mock.calls.at(-1)[0].encodings[0];
  const left = { kind: 'button', button: 0, x: 0.4, y: 0.5 };
  const motion = { kind: 'move', x: 0.5, y: 0.5 };
  await move(motion);
  expect(settings().maxBitrate).toBe(idle);
  await reliable({ ...left, down: true });
  expect(settings().maxBitrate).toBe(idle);
  await move(motion);
  expect(settings()).toMatchObject({ maxBitrate: drag, maxFramerate: 60 });
  const calls = peer.video.setParameters.mock.calls.length;
  await move(motion);
  expect(peer.video.setParameters.mock.calls).toHaveLength(calls);
  await reliable({ ...left, down: false });
  expect(settings().maxBitrate).toBe(idle);
  await reliable({ ...left, down: true });
  await reliable(motion);
  expect(settings().maxBitrate).toBe(drag);
  await reliable({ kind: 'release' });
  expect(settings().maxBitrate).toBe(idle);
  await reliable({ ...left, down: true });
  await move(motion);
  await vi.advanceTimersByTimeAsync(2100);
  expect(settings()).toMatchObject({ maxBitrate: idle, maxFramerate: fps });
});

it('starts native video at full settings fps for preferNativeVideo and avoids audio-less retry on failed in-flight capture-reset', async () => {
  const h = setup();
  const displayMedia = media(true);
  h.capture.mockResolvedValue(displayMedia);
  vi.mocked(nativeCaptureStream).mockClear();

  h.command({
    id: 'offer-prefer-native',
    op: 'offer',
    lease: 'lease',
    sdp: 'offer',
    attemptId: 'attempt-prefer',
    sourceId: 'screen:1',
    nativeCapture: true,
    preferNativeVideo: true,
    cursorOverlay: false,
    settings: { audio: true, fps: 60, quality: 'hd' },
  });
  await flush();
  expect(nativeCaptureStream).toHaveBeenCalledOnce();
  expect(vi.mocked(nativeCaptureStream).mock.calls[0]?.[4]).toBe(60);
  expect(displayMedia.video.stop).toHaveBeenCalledOnce();
  expect(displayMedia.sound.stop).not.toHaveBeenCalled();
  expect(h.reply).toHaveBeenCalledWith('offer-prefer-native', 'answer');

  let resolveDisplayMedia!: (value: ReturnType<typeof media>) => void;
  const inflightMedia = media(true);
  h.capture.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveDisplayMedia = resolve;
      }),
  );
  vi.mocked(nativeCaptureStream).mockClear();
  h.command({
    id: 'offer-inflight-reset',
    op: 'offer',
    lease: 'lease',
    sdp: 'offer',
    attemptId: 'attempt-reset',
    sourceId: 'screen:1',
    nativeCapture: true,
    cursorOverlay: false,
    settings: { audio: true, fps: 60, quality: 'hd' },
  });
  await flush();
  h.reset(false);
  resolveDisplayMedia(inflightMedia);
  await flush();
  expect(nativeCaptureStream).toHaveBeenCalledOnce();
  expect(vi.mocked(nativeCaptureStream).mock.calls[0]?.[4]).toBe(60);
  expect(inflightMedia.video.stop).toHaveBeenCalledOnce();
  expect(inflightMedia.sound.stop).not.toHaveBeenCalled();
  expect(h.reply).toHaveBeenCalledWith('offer-inflight-reset', 'answer');

  let resolveFailingSwitchMedia!: (value: ReturnType<typeof media>) => void;
  const failingMedia = media(true);
  h.capture.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveFailingSwitchMedia = resolve;
      }),
  );
  vi.mocked(nativeCaptureStream).mockClear();
  vi.mocked(nativeCaptureStream).mockRejectedValueOnce(new Error('DESKTOP_VIDEO_UNAVAILABLE'));
  h.command({
    id: 'offer-inflight-reset-fail',
    op: 'offer',
    lease: 'lease',
    sdp: 'offer',
    attemptId: 'attempt-reset-fail',
    sourceId: 'screen:1',
    nativeCapture: true,
    cursorOverlay: false,
    settings: { audio: true, fps: 60, quality: 'hd' },
  });
  await flush();
  h.reset(false);
  resolveFailingSwitchMedia(failingMedia);
  await flush();
  expect(nativeCaptureStream).toHaveBeenCalledOnce();
  expect(failingMedia.video.stop).toHaveBeenCalledOnce();
  expect(failingMedia.sound.stop).toHaveBeenCalledOnce();
  expect(h.reply).toHaveBeenCalledWith('offer-inflight-reset-fail', {
    error: 'DESKTOP_VIDEO_UNAVAILABLE',
  });
});

it('coalesces moves that overtake a reliable press and discards moves overtaken by release', async () => {
  const h = setup();
  h.capture.mockResolvedValueOnce(h.video);
  h.offer(false, false, false, 'auto', 30);
  await flush();
  const peer = h.peers[0] as any;
  const reliable = { label: 'input-v1', readyState: 'open', close: vi.fn(), onmessage: null as any };
  const move = { ...reliable, label: 'input-move-v1' };
  peer.ondatachannel({ channel: reliable });
  peer.ondatachannel({ channel: move });
  const motion = { kind: 'move', x: 0.2, y: 0.5 };
  const press = { kind: 'button', button: 0, down: true, x: 0.1, y: 0.5 };
  const sendMove = (sequence: number, after: number) =>
    move.onmessage({ data: JSON.stringify({ sequence, after, events: [motion] }) });
  sendMove(1, 5);
  sendMove(2, 5);
  expect(h.api.input).not.toHaveBeenCalled();
  reliable.onmessage({ data: JSON.stringify({ sequence: 5, events: [press] }) });
  expect(h.api.input.mock.calls).toEqual([['lease', 5, [press]], ['lease', 2, [motion], true]]);
  sendMove(3, 6);
  reliable.onmessage({ data: JSON.stringify({ sequence: 7, events: [{ kind: 'release' }] }) });
  await vi.advanceTimersByTimeAsync(120);
  expect(h.api.input).toHaveBeenCalledTimes(3);
  reliable.onmessage({ data: JSON.stringify({ sequence: 8, events: [press] }) });
  sendMove(4, 9);
  await vi.advanceTimersByTimeAsync(120);
  expect(h.api.input).toHaveBeenLastCalledWith('lease', 8, [press]);
  const up = { ...press, down: false };
  reliable.onmessage({ data: JSON.stringify({ sequence: 9, events: [up] }) });
  expect(h.api.input).toHaveBeenCalledTimes(5);
  expect(h.api.input).toHaveBeenLastCalledWith('lease', 9, [up]);
  sendMove(5, 9);
  expect(h.api.input).toHaveBeenLastCalledWith('lease', 5, [motion], true);
});

it.each(['drain', 'release', 'close', 'hide', 'stop', 'overtake'] as const)(
  'keeps only the latest saturated move without crossing a control boundary (%s)',
  async (end) => {
    const h = setup();
    h.capture.mockResolvedValueOnce(h.video);
    h.offer(false, false, false, 'auto', 60);
    await flush();
    const peer = h.peers[0] as any;
    const reliable = { label: 'input-v1', readyState: 'open', close: vi.fn(), onmessage: null as any };
    const move = { ...reliable, label: 'input-move-v1', onclose: null as any };
    peer.ondatachannel({ channel: reliable });
    peer.ondatachannel({ channel: move });
    const complete: (() => void)[] = [];
    h.api.input.mockImplementation(() => new Promise<void>((resolve) => complete.push(resolve)));
    const motion = (sequence: number) => ({ kind: 'move', x: sequence / 100, y: 0.5 });
    const send = (sequence: number, after = 0) => move.onmessage({
      data: JSON.stringify({ sequence, after, events: [motion(sequence)] }),
    });
    for (let sequence = 1; sequence <= 20; sequence++) send(sequence);
    expect(h.api.input).toHaveBeenCalledTimes(8);
    if (end === 'release')
      reliable.onmessage({ data: JSON.stringify({ sequence: 1, events: [{ kind: 'release' }] }) });
    else if (end === 'close') {
      move.readyState = 'closed';
      move.onclose?.();
    } else if (end === 'hide') h.hide(true);
    else if (end === 'stop') h.stop();
    else if (end === 'overtake') send(21, 1);
    complete[0]();
    await flush();
    if (end === 'overtake') {
      expect(h.api.input).toHaveBeenCalledTimes(8);
      const press = { kind: 'button', button: 0, x: 0.3, y: 0.5, down: true };
      reliable.onmessage({ data: JSON.stringify({ sequence: 1, events: [press] }) });
      expect(h.api.input.mock.calls.slice(-2)).toEqual([
        ['lease', 1, [press]], ['lease', 21, [motion(21)], true],
      ]);
    } else if (end === 'drain') {
      expect(h.api.input).toHaveBeenLastCalledWith('lease', 20, [motion(20)], true);
    }
    for (const finish of complete) finish();
    await vi.advanceTimersByTimeAsync(120);
    expect(h.api.input).toHaveBeenCalledTimes(
      end === 'overtake' ? 10 : end === 'release' || end === 'drain' ? 9 : 8,
    );
  },
);

it('backs off during a queued drag and restores the idle ceiling on release', async () => {
  const h = setup();
  Object.defineProperty(navigator, 'userAgent', { value: 'Windows' });
  h.capture.mockResolvedValueOnce(h.video);
  h.offer(false, false, false, 'auto', 60);
  await flush();
  const peer = h.peers[0] as any;
  const reliable = { label: 'input-v1', readyState: 'open', close: vi.fn(), onmessage: null as any };
  const move = { ...reliable, label: 'input-move-v1' };
  peer.ondatachannel({ channel: reliable });
  peer.ondatachannel({ channel: move });
  const motion = { kind: 'move', x: 0.2, y: 0.5 };
  const press = { kind: 'button', button: 0, down: true, x: 0.1, y: 0.5 };
  const send = (sequence: number, event: object) =>
    reliable.onmessage({ data: JSON.stringify({ sequence, events: [event] }) });
  const row = { id: 'v', type: 'outbound-rtp', kind: 'video', packetsSent: 100, totalPacketSendDelay: 0 };
  peer.video.getStats = async () => new Map([['v', { ...row }]]);
  send(1, press);
  send(2, motion);
  await flush();
  const ceiling = () => peer.video.setParameters.mock.calls.at(-1)[0].encodings[0].maxBitrate;
  expect(ceiling()).toBe(8_000_000);
  await vi.advanceTimersByTimeAsync(200);
  row.packetsSent += 100;
  row.totalPacketSendDelay = 2.68;
  send(3, motion);
  await flush();
  expect(ceiling()).toBe(6_000_000);
  send(4, { ...press, down: false });
  await flush();
  expect(ceiling()).toBe(20_000_000);
});

it('releases the Windows drag ceiling on input overload and ignores late moves', async () => {
  const h = setup();
  Object.defineProperty(navigator, 'userAgent', { value: 'Windows' });
  h.capture.mockResolvedValueOnce(h.video);
  h.offer(false, false, false, 'auto', 60);
  await flush();
  const peer = h.peers[0] as any;
  const reliable = { label: 'input-v1', readyState: 'open', close: vi.fn(), onmessage: null as any };
  const move = { ...reliable, label: 'input-move-v1' };
  peer.ondatachannel({ channel: reliable });
  peer.ondatachannel({ channel: move });
  const motion = { kind: 'move', x: 0.2, y: 0.5 };
  const press = { kind: 'button', button: 0, down: true, x: 0.1, y: 0.5 };
  const send = (sequence: number, event: object) =>
    reliable.onmessage({ data: JSON.stringify({ sequence, events: [event] }) });
  send(1, press);
  send(2, motion);
  await flush();
  const ceiling = () => peer.video.setParameters.mock.calls.at(-1)[0].encodings[0].maxBitrate;
  expect(ceiling()).toBe(8_000_000);
  for (let i = 3; i <= 10; i++) send(i, motion);
  send(11, { ...press, down: false });
  await flush();
  expect(h.api.input).toHaveBeenLastCalledWith('lease', 11, [{ kind: 'release' }]);
  move.onmessage({ data: JSON.stringify({ sequence: 6, after: 10, events: [motion] }) });
  expect(h.api.input).toHaveBeenLastCalledWith('lease', 11, [{ kind: 'release' }]);
  send(12, motion);
  await flush();
  expect(ceiling()).toBe(20_000_000);
});

it.each([
  { protocol: 'portrait-crop-v1', pliCount: 0, refreshes: 0 },
  { protocol: 'portrait-crop-v1', pliCount: 1, refreshes: 2 },
  { protocol: '', pliCount: 0, refreshes: 2 },
  { protocol: '', pliCount: 1, refreshes: 2 },
  { protocol: undefined, pliCount: 0, refreshes: 0 },
  { protocol: undefined, pliCount: 1, refreshes: 2 },
])('recovers a single GPU picture for legacy viewers or keyframe feedback ($protocol, $pliCount)', async ({ protocol, pliCount, refreshes }) => {
  const h = setup();
  Object.assign(h.api, { gpuCapture: vi.fn() });
  const gpu = { stream: media(false), stop: vi.fn(), refresh: vi.fn() };
  vi.mocked(gpuCaptureStream).mockResolvedValueOnce(gpu as any);
  h.command({
    id: 'offer', op: 'offer', lease: 'lease', sdp: 'offer', attemptId: 'attempt',
    gpuCapture: true, settings: { audio: false, fps: 30, quality: 'auto' },
  });
  await flush();
  const [peer] = h.peers as any[];
  const stat = { type: 'outbound-rtp', kind: 'video', framesEncoded: 1, pliCount };
  peer.video.getStats = async () => new Map([['video', stat]]);
  peer.connectionState = 'connected';
  peer.onconnectionstatechange();
  if (protocol !== undefined) {
    peer.ondatachannel({ channel: {
      label: 'input-v1', readyState: 'open', protocol, bufferedAmount: 0, send: vi.fn(),
    } });
  }
  await vi.advanceTimersByTimeAsync(290);
  expect(gpu.refresh).toHaveBeenCalledTimes(refreshes);
  stat.framesEncoded = 2;
  await vi.advanceTimersByTimeAsync(500);
  expect(gpu.refresh).toHaveBeenCalledTimes(refreshes);
  expect(h.refresh).not.toHaveBeenCalled();
});

it.each(['startup', 'runtime'])('revalidates the display on GPU %s failure', async (phase) => {
  const h = setup();
  const fallback = vi.fn(async () => 'screen:1');
  const stopGpuCapture = vi.fn();
  Object.assign(h.api, { gpuCapture: vi.fn(), gpuFallback: fallback, stopGpuCapture });
  const gpu = { stream: media(false), stop: vi.fn() };
  if (phase === 'startup') vi.mocked(gpuCaptureStream).mockRejectedValueOnce(new Error('unsupported'));
  else vi.mocked(gpuCaptureStream).mockResolvedValueOnce(gpu as any);
  const replacement = media(false);
  h.capture.mockResolvedValueOnce(replacement);
  h.command({
    id: 'offer', op: 'offer', lease: 'lease', sdp: 'offer', attemptId: 'attempt',
    gpuCapture: true, settings: { audio: false, fps: 30, quality: 'auto' },
  });
  await flush();
  if (phase === 'runtime') {
    expect(fallback).not.toHaveBeenCalled();
    h.command({ op: 'capture-reset', lease: 'lease', gpuFallback: true });
    await flush();
    expect(h.peers[0].video.replaceTrack).toHaveBeenCalledWith(replacement.video);
    expect(gpu.stop).toHaveBeenCalledOnce();
  }
  expect(fallback).toHaveBeenCalledWith('lease');
  expect(h.capture).toHaveBeenCalledOnce();
  expect(h.reply).toHaveBeenCalledWith('offer', 'answer');
  h.stop();
  expect(stopGpuCapture).not.toHaveBeenCalled();
});

it('caps Windows auto video between drags and probes back up only after the queue drains', async () => {
  const h = setup();
  Object.defineProperty(navigator, 'userAgent', { value: 'Windows' });
  h.capture.mockResolvedValueOnce(h.video);
  const sdp = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 100\r\na=rtpmap:100 VP8/90000\r\n';
  h.offer(false, false, false, 'auto', 60, sdp);
  await flush();
  const peer = h.peers[0] as any;
  const row = {
    id: 'v', type: 'outbound-rtp', kind: 'video', transportId: 't',
    packetsSent: 0, totalPacketSendDelay: 0,
  };
  expect(peer.remote.sdp).toContain('x-google-min-bitrate=350;');
  let availableOutgoingBitrate = 1_000_000;
  peer.getStats = vi.fn(async () => new Map<string, object>([
    ['v', { ...row }],
    ['t', { selectedCandidatePairId: 'p' }],
    ['p', { availableOutgoingBitrate }],
    ['unused', { availableOutgoingBitrate: 30_000_000 }],
  ]));
  const sample = async (delay: number, packets = 100) => {
    row.packetsSent += packets;
    row.totalPacketSendDelay += delay * packets / 1000;
    await vi.advanceTimersByTimeAsync(250);
  };
  const ceiling = () => peer.video.setParameters.mock.calls.at(-1)[0].encodings[0].maxBitrate;
  await sample(0);
  await sample(0);
  expect(ceiling()).toBe(20_000_000);
  await sample(725.6, 6);
  expect(ceiling()).toBe(800_000);
  availableOutgoingBitrate = 20_000_000;
  for (let i = 0; i < 3; i++) await sample(0);
  expect(ceiling()).toBe(800_000);
  await sample(0);
  expect(ceiling()).toBe(1_200_000);
  for (let i = 0; i < 20; i++) await sample(0);
  expect(ceiling()).toBe(20_000_000);
  h.stop();
  peer.getStats.mockClear();
  await vi.advanceTimersByTimeAsync(500);
  expect(peer.getStats).not.toHaveBeenCalled();
});

it.each([false, true])('answers GPU offers before loopback audio settles (stopped: %s)', async (stopped) => {
  const h = setup();
  Object.assign(h.api, { gpuCapture: vi.fn() });
  const gpu = { stream: media(false), stop: vi.fn() };
  vi.mocked(gpuCaptureStream).mockResolvedValueOnce(gpu as any);
  const source = media();
  let resolve!: (value: typeof source) => void;
  h.capture.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
  h.command({
    id: 'offer', op: 'offer', lease: 'lease', sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
    attemptId: 'attempt', gpuCapture: true, sourceId: 'screen:1',
    settings: { audio: true, fps: 60, quality: 'auto' },
  });
  await flush();
  expect(h.reply).toHaveBeenCalledWith('offer', 'answer');
  expect(h.capture).not.toHaveBeenCalled();
  const transceiver = h.peers[0]!.audio;
  expect(transceiver.direction).toBe('sendonly');
  await vi.advanceTimersByTimeAsync(0);
  expect(h.capture).toHaveBeenCalledOnce();
  if (stopped) h.stop();
  resolve(source);
  await flush();
  expect(source.video.stop).toHaveBeenCalledOnce();
  if (stopped) {
    expect(source.sound.stop).toHaveBeenCalledOnce();
    expect(transceiver.sender.replaceTrack).not.toHaveBeenCalled();
  } else {
    expect(transceiver.sender.replaceTrack).toHaveBeenCalledWith(source.sound);
    expect(gpu.stream.getAudioTracks()).toEqual([source.sound]);
    expect(source.sound.stop).not.toHaveBeenCalled();
  }
});
