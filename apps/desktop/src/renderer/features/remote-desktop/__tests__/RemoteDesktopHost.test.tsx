// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { startDesktopCaptureHost } from '../captureHost';
const disposers: Array<() => void> = [];
import { nativeCaptureStream } from '../nativeCaptureStream';
import { RemoteDesktopHost } from '../RemoteDesktopHost';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/confirm-dialog', () => ({
  ConfirmDialog: ({ open, onOpenChange }: { open: boolean; onOpenChange(open: boolean): void }) =>
    open ? <button data-testid="permission-guide" onClick={() => onOpenChange(false)} /> : null,
}));
vi.mock('@/components/settings/RemoteDesktopPermissions', () => ({
  RemoteDesktopPermissions: () => null,
}));
vi.mock('../nativeCaptureStream', () => ({ nativeCaptureStream: vi.fn() }));
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('keeps system audio with cursor-free native video and stops cursor updates with the lease', async () => {
  vi.useFakeTimers();
  const audio = { kind: 'audio', stop: vi.fn() };
  const chromiumVideo = { kind: 'video', stop: vi.fn() };
  const nativeVideo = { kind: 'video', stop: vi.fn() };
  const tracks = [nativeVideo];
  const stream = {
    getTracks: () => tracks,
    getVideoTracks: () => [nativeVideo],
    getAudioTracks: () => tracks.filter((track) => track.kind === 'audio'),
    addTrack: (track: typeof audio) => tracks.push(track),
  };
  let cursorUpdate!: (value: any) => void;
  const stopNative = vi.fn();
  vi.mocked(nativeCaptureStream).mockImplementationOnce(async (_read, _alive, _failed, update) => {
    cursorUpdate = update!;
    return { stream, stop: stopNative, clear: vi.fn() } as any;
  });
  vi.stubGlobal('navigator', {
    mediaDevices: {
      getDisplayMedia: vi.fn(async () => ({
        getTracks: () => [audio, chromiumVideo],
        getVideoTracks: () => [chromiumVideo],
        getAudioTracks: () => [audio],
      })),
    },
  });
  let peer: any;
  class Peer {
    localDescription = { sdp: 'answer' };
    iceGatheringState = 'complete';
    close = vi.fn();
    addTrack = vi.fn();
    constructor() {
      peer = this;
    }
    getSenders() {
      return [];
    }
    async setRemoteDescription() {}
    async setLocalDescription() {}
    async createAnswer() {
      return {};
    }
  }
  vi.stubGlobal('RTCPeerConnection', Peer);
  let command!: (value: any) => void;
  const api = {
    onCommand: (fn: typeof command) => {
      command = fn;
      return () => {};
    },
    registerHost: vi.fn(async () => {}),
    reply: vi.fn(async () => {}),
  };
  disposers.push(startDesktopCaptureHost(api as any));
  await act(async () =>
    command({
      op: 'offer',
      id: 'offer',
      lease: 'lease',
      sdp: 'offer',
      attemptId: 'a',
      sourceId: 'screen:1',
      nativeCapture: true,
      cursorOverlay: true,
      settings: { audio: true, fps: 60 },
    }),
  );
  expect(api.reply).toHaveBeenCalledWith('offer', 'answer');
  expect(peer.addTrack.mock.calls.map(([track]: any[]) => track)).toEqual([nativeVideo, audio]);
  expect(chromiumVideo.stop).toHaveBeenCalledOnce();
  expect(audio.stop).not.toHaveBeenCalled();
  const channel = { label: 'input-v1', readyState: 'open', bufferedAmount: 0, send: vi.fn() };
  peer.ondatachannel({ channel });
  cursorUpdate({ x: 0.5 });
  await act(() => vi.advanceTimersByTimeAsync(50));
  expect(channel.send).toHaveBeenLastCalledWith(
    JSON.stringify({ type: 'cursor', cursor: { x: 0.5 } }),
  );
  channel.bufferedAmount = 65537;
  cursorUpdate({ x: 0.6 });
  await act(() => vi.advanceTimersByTimeAsync(50));
  expect(channel.send).toHaveBeenCalledTimes(1);
  command({ op: 'stop' });
  channel.bufferedAmount = 0;
  cursorUpdate({ x: 0.7 });
  await act(() => vi.advanceTimersByTimeAsync(100));
  expect(channel.send).toHaveBeenCalledTimes(1);
  expect(audio.stop).toHaveBeenCalledOnce();
  expect(nativeVideo.stop).toHaveBeenCalledOnce();
  expect(stopNative).toHaveBeenCalledOnce();
});

it('exchanges replayable candidates without recapturing, tolerates transient disconnect and fences old attempts', async () => {
  vi.useFakeTimers();
  const peers: any[] = [];
  class Peer {
    connectionState = 'new';
    iceGatheringState = 'gathering';
    localDescription = { sdp: 'answer' };
    onconnectionstatechange = () => {};
    onicecandidate = (_event: any) => {};
    close = vi.fn(() => {
      this.connectionState = 'closed';
      this.onconnectionstatechange();
    });
    addIceCandidate = vi.fn(async () => {});
    constructor(public configuration: any) {
      peers.push(this);
    }
    addTrack() {}
    getSenders() {
      return [];
    }
    async setRemoteDescription() {}
    async setLocalDescription() {}
    async createAnswer() {
      return {};
    }
  }
  vi.stubGlobal('RTCPeerConnection', Peer);
  const track = { stop: vi.fn() },
    stream = { getTracks: () => [track], getVideoTracks: () => [track] };
  const capture = vi.fn().mockResolvedValue(stream);
  vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia: capture } });
  let command!: (value: any) => void;
  const reply = vi.fn().mockResolvedValue(undefined);
  const viewHeartbeat = vi.fn().mockResolvedValue(undefined);
  Object.assign(window, {
    electronAPI: {
      remoteDesktop: {
        onCommand: (cb: typeof command) => {
          command = cb;
          return () => {};
        },
        reply,
        viewHeartbeat,
        registerHost: vi.fn().mockResolvedValue(undefined),
        state: vi.fn().mockResolvedValue(null),
        stop: vi.fn().mockResolvedValue(undefined),
      },
    },
  });
  disposers.push(startDesktopCaptureHost(window.electronAPI.remoteDesktop as any));
  const offer = {
    op: 'offer',
    id: 'offer',
    lease: 'lease',
    sdp: 'sdp',
    sourceId: 'screen:1',
    attemptId: 'a',
  };
  await act(async () => command(offer));
  expect(reply).toHaveBeenCalledWith('offer', 'answer'); // No gather delay for new endpoints.
  expect(peers[0].configuration.bundlePolicy).toBe('max-bundle');
  const channel = {
    label: 'input-v1',
    readyState: 'open',
    send: vi.fn(),
    onmessage: (_event: any) => {},
  };
  peers[0].ondatachannel({ channel });
  await act(() => vi.advanceTimersByTimeAsync(8000));
  expect(channel.send).toHaveBeenCalledTimes(1);
  const firstChallenge = JSON.parse(channel.send.mock.calls[0][0]).challenge;
  channel.onmessage({ data: firstChallenge });
  expect(viewHeartbeat).toHaveBeenCalledWith('lease');
  await act(() => vi.advanceTimersByTimeAsync(2000));
  expect(channel.send).toHaveBeenCalledTimes(2);
  expect(JSON.parse(channel.send.mock.calls[1][0]).challenge).not.toBe(firstChallenge);
  const candidate = {
    candidate: 'candidate:1 1 UDP 100 192.0.2.1 5000 typ host',
    sdpMid: '0',
    sdpMLineIndex: 0,
  };
  peers[0].onicecandidate({ candidate });
  const ice = {
    op: 'ice',
    id: 'ice',
    lease: 'lease',
    attemptId: 'a',
    after: 0,
    candidates: [candidate],
  };
  await act(async () => command(ice));
  await act(async () => command({ ...ice, id: 'replay' }));
  expect(reply).toHaveBeenCalledWith('replay', {
    attemptId: 'a',
    next: 1,
    candidates: [candidate],
    complete: false,
  });
  expect(peers[0].addIceCandidate).toHaveBeenCalledTimes(1);
  expect(capture).toHaveBeenCalledTimes(1);
  expect(track.stop).not.toHaveBeenCalled();
  peers[0].connectionState = 'disconnected';
  peers[0].onconnectionstatechange();
  await act(() => vi.advanceTimersByTimeAsync(4999));
  expect(peers[0].close).not.toHaveBeenCalled();
  peers[0].connectionState = 'connected';
  peers[0].onconnectionstatechange();
  await act(() => vi.advanceTimersByTimeAsync(2));
  expect(peers[0].close).not.toHaveBeenCalled();
  await act(async () => command({ ...offer, id: 'new', attemptId: 'b' }));
  channel.onmessage({ data: JSON.parse(channel.send.mock.calls[1][0]).challenge });
  expect(viewHeartbeat).toHaveBeenCalledTimes(1);
  await act(async () => command({ ...ice, id: 'old' }));
  expect(reply).toHaveBeenCalledWith('old', { error: 'DESKTOP_VIDEO_STOPPED' });
  expect(peers[1].addIceCandidate).not.toHaveBeenCalled();
  expect(peers[1].close).not.toHaveBeenCalled();
  // Link-local host candidates are skipped and excess local candidates are capped without stopping.
  peers[1].onicecandidate({
    candidate: {
      candidate: 'candidate:1 1 udp 2122260223 169.254.49.51 60254 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
    },
  });
  for (let i = 0; i < 132; i++) {
    peers[1].onicecandidate({
      candidate: {
        candidate: `candidate:${i + 2} 1 udp 2122063615 192.168.68.96 ${20000 + i} typ host`,
        sdpMid: '0',
        sdpMLineIndex: 0,
      },
    });
  }
  expect(peers[1].close).not.toHaveBeenCalled();
  await act(async () =>
    command({ op: 'ice', id: 'cap-head', lease: 'lease', attemptId: 'b', after: 0, candidates: [] }),
  );
  const headReply = reply.mock.calls.find(([id]) => id === 'cap-head')?.[1];
  expect(headReply.next).toBe(16);
  expect(headReply.candidates.every((c: any) => !c.candidate.includes('169.254.'))).toBe(true);
  await act(async () =>
    command({
      op: 'ice',
      id: 'cap-tail',
      lease: 'lease',
      attemptId: 'b',
      after: 128,
      candidates: [],
    }),
  );
  expect(reply).toHaveBeenCalledWith('cap-tail', {
    attemptId: 'b',
    candidates: [],
    next: 128,
    complete: false,
  });
});

it('reports deduplicated host route, connection states, candidate counts and sanitized ice errors', async () => {
  vi.useFakeTimers();
  let peer: any;
  let statsMap = new Map<string, any>();
  class Peer {
    connectionState = 'new';
    iceConnectionState = 'new';
    iceGatheringState = 'gathering';
    localDescription = { sdp: 'answer' };
    onconnectionstatechange = () => {};
    onicecandidate = (_event: any) => {};
    onicecandidateerror = (_event: any) => {};
    ondatachannel = (_event: any) => {};
    close = vi.fn();
    addTrack = vi.fn();
    addIceCandidate = vi.fn(async () => {});
    getSenders = () => [];
    getStats = vi.fn(async () => statsMap);
    constructor() {
      peer = this;
    }
    async setRemoteDescription() {}
    async setLocalDescription() {}
    async createAnswer() {
      return {};
    }
  }
  vi.stubGlobal('RTCPeerConnection', Peer);
  const track = { stop: vi.fn() };
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
  vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia: vi.fn(async () => stream) } });

  let command!: (value: any) => void;
  const diagnostic = vi.fn(async () => {});
  const api = {
    onCommand: (fn: typeof command) => {
      command = fn;
      return () => {};
    },
    registerHost: vi.fn(async () => {}),
    reply: vi.fn(async () => {}),
    viewHeartbeat: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    diagnostic,
  };
  disposers.push(startDesktopCaptureHost(api as any));
  const offeredCandidate = 'candidate:8 1 udp 2122260223 192.0.2.8 5000 typ host';
  await act(async () =>
    command({
      op: 'offer',
      id: 'offer',
      lease: 'lease',
      sdp: ['v=0', 'm=video 9 UDP/TLS/RTP/SAVPF 96', 'a=' + offeredCandidate, ''].join('\r\n'),
      sourceId: 'screen:1',
      attemptId: 'attempt-route-1',
    }),
  );

  // Local link-local skipped, routable candidates counted, remote candidates counted.
  peer.onicecandidate({
    candidate: {
      candidate: 'candidate:1 1 udp 2122260223 169.254.10.2 5000 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
    },
  });
  peer.onicecandidate({
    candidate: {
      candidate: 'candidate:2 1 udp 2122063615 192.168.68.59 5001 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
    },
  });
  peer.onicecandidate({
    candidate: {
      candidate: 'candidate:3 1 udp 1685855999 161.29.200.234 5002 typ srflx raddr 192.168.68.59 rport 5001',
      sdpMid: '0',
      sdpMLineIndex: 0,
    },
  });

  // Ice candidate errors are sanitized (no raw URL) and deduplicated per (code, serverKind, transportKind).
  peer.onicecandidateerror({ errorCode: 701, url: 'turns:secret-turn.example:5349?transport=tcp' });
  peer.onicecandidateerror({ errorCode: 701, url: 'turns:another-turn.example:5349?transport=tcp' });
  expect(diagnostic).toHaveBeenCalledTimes(1);
  expect(diagnostic).toHaveBeenLastCalledWith('lease', {
    event: 'ice-error',
    attemptId: 'attempt-route-1',
    errorCode: 701,
    serverKind: 'turns',
    transportKind: 'tls',
  });
  expect(JSON.stringify(diagnostic.mock.calls)).not.toContain('secret-turn.example');

  statsMap = new Map<string, any>([
    ['rtp', { type: 'outbound-rtp', kind: 'video', transportId: 't1' }],
    ['t1', { type: 'transport', selectedCandidatePairId: 'pair1' }],
    ['pair1', { type: 'candidate-pair', localCandidateId: 'lc1', remoteCandidateId: 'rc1', currentRoundTripTime: 0.024 }],
    ['lc1', { type: 'local-candidate', candidateType: 'srflx', networkType: 'ethernet', protocol: 'udp' }],
    ['rc1', { type: 'remote-candidate', candidateType: 'relay' }],
  ]);
  const channel = { label: 'input-v1', readyState: 'open', send: vi.fn(), onmessage: () => {} };
  peer.ondatachannel({ channel });
  peer.connectionState = 'connected';
  peer.iceConnectionState = 'connected';
  peer.iceGatheringState = 'complete';
  await act(async () => {
    peer.onconnectionstatechange();
    await Promise.resolve();
  });

  expect(diagnostic).toHaveBeenCalledWith('lease', {
    event: 'state',
    attemptId: 'attempt-route-1',
    connectionState: 'connected',
    iceConnectionState: 'connected',
    iceGatheringState: 'complete',
    candidates: {
      localHost: 1,
      localSrflx: 1,
      localPrflx: 0,
      localRelay: 0,
      localLinkLocalSkipped: 1,
      localCapped: 0,
      remoteHost: 1,
      remoteSrflx: 0,
      remotePrflx: 0,
      remoteRelay: 0,
    },
  });
  expect(diagnostic).toHaveBeenCalledWith('lease', {
    event: 'route',
    attemptId: 'attempt-route-1',
    transport: 'relay',
    localType: 'srflx',
    remoteType: 'relay',
    localNetwork: 'ethernet',
    protocol: 'udp',
    relayProtocol: null,
    latencyMs: 24,
    candidates: {
      localHost: 1,
      localSrflx: 1,
      localPrflx: 0,
      localRelay: 0,
      localLinkLocalSkipped: 1,
      localCapped: 0,
      remoteHost: 1,
      remoteSrflx: 0,
      remotePrflx: 0,
      remoteRelay: 0,
    },
  });

  // Same selected pair on heartbeat tick does not spam duplicate route reports.
  const callsBeforeTick = diagnostic.mock.calls.length;
  await act(() => vi.advanceTimersByTimeAsync(2000));
  expect(diagnostic.mock.calls.length).toBe(callsBeforeTick);

  await act(async () =>
    command({
      op: 'ice',
      id: 'ice-1',
      lease: 'lease',
      attemptId: 'attempt-route-1',
      after: 0,
      candidates: [
        {
          candidate: offeredCandidate.replace(' udp ', ' UDP ') + ' ufrag duplicate',
          sdpMid: '0',
          sdpMLineIndex: 0,
        },
        {
          candidate: 'candidate:9 1 udp 41885439 203.0.113.5 5003 typ relay raddr 0.0.0.0 rport 0',
          sdpMid: '0',
          sdpMLineIndex: 0,
        },
      ],
    }),
  );
  statsMap.set('t1', { type: 'transport', selectedCandidatePairId: 'relay-pair-2' });
  statsMap.set('relay-pair-2', {
    type: 'candidate-pair',
    localCandidateId: 'lc1',
    remoteCandidateId: 'rc2',
    currentRoundTripTime: 0.031,
  });
  statsMap.set('rc2', { type: 'remote-candidate', candidateType: 'relay' });
  await act(() => vi.advanceTimersByTimeAsync(2000));
  expect(diagnostic).toHaveBeenCalledTimes(callsBeforeTick + 1);
  expect(diagnostic).toHaveBeenLastCalledWith(
    'lease',
    expect.objectContaining({
      event: 'route',
      transport: 'relay',
      localType: 'srflx',
      remoteType: 'relay',
      latencyMs: 31,
      candidates: expect.objectContaining({ remoteHost: 1, remoteRelay: 1 }),
    }),
  );
  expect(JSON.stringify(diagnostic.mock.calls)).not.toMatch(/relay-pair-2|192\.0\.2\.8/);

  // Pair upgrade to direct reports once with updated transport and types.
  statsMap = new Map<string, any>([
    ['t1', { type: 'transport', selectedCandidatePairId: 'pair2' }],
    ['pair2', { type: 'candidate-pair', localCandidateId: 'lc2', remoteCandidateId: 'rc2', currentRoundTripTime: 0.008 }],
    ['lc2', { type: 'local-candidate', candidateType: 'host', networkType: 'ethernet', protocol: 'udp' }],
    ['rc2', { type: 'remote-candidate', candidateType: 'srflx' }],
  ]);
  await act(() => vi.advanceTimersByTimeAsync(2000));
  expect(diagnostic).toHaveBeenLastCalledWith(
    'lease',
    expect.objectContaining({
      event: 'route',
      transport: 'direct',
      localType: 'host',
      remoteType: 'srflx',
      latencyMs: 8,
    }),
  );

  // Disconnect resets route signature and reports state; failed reports state before stopping.
  peer.connectionState = 'disconnected';
  peer.iceConnectionState = 'disconnected';
  peer.onconnectionstatechange();
  expect(diagnostic).toHaveBeenLastCalledWith(
    'lease',
    expect.objectContaining({ event: 'state', connectionState: 'disconnected' }),
  );
  peer.connectionState = 'failed';
  peer.iceConnectionState = 'failed';
  peer.onconnectionstatechange();
  expect(diagnostic).toHaveBeenLastCalledWith(
    'lease',
    expect.objectContaining({ event: 'state', connectionState: 'failed' }),
  );
  expect(peer.close).toHaveBeenCalledOnce();
});

// Main window guide (RemoteDesktopHost): it used to call remoteDesktop.state()
// every 1000ms for the whole life of the main window just to learn whether the
// permission guide was open. It now reads once on mount and again only when
// Main pushes a guide open/close change; a burst during a read coalesces into a
// single follow-up read so the last change is still applied.
it('reads the permission guide state on mount and on Main pushes instead of polling', async () => {
  vi.useFakeTimers();
  let guide = false;
  const pending: Array<() => void> = [];
  let holdReads = false;
  const state = vi.fn(
    () =>
      new Promise<{ enabled: boolean; permissionGuide: boolean }>((resolve) => {
        const answer = () => resolve({ enabled: true, permissionGuide: guide });
        if (holdReads) pending.push(answer);
        else answer();
      }),
  );
  let push: (() => void) | undefined;
  const unsubscribe = vi.fn();
  const dismissPermissionGuide = vi.fn(async () => {
    guide = false;
  });
  Object.assign(window, {
    electronAPI: {
      remoteDesktop: {
        state,
        dismissPermissionGuide,
        onPermissionGuideChanged: (listener: () => void) => {
          push = listener;
          return unsubscribe;
        },
      },
    },
  });
  try {
    const view = render(<RemoteDesktopHost />);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(state).toHaveBeenCalledTimes(1);
    expect(view.queryByTestId('permission-guide')).toBeNull();

    guide = true;
    await act(async () => push!());
    expect(state).toHaveBeenCalledTimes(2);
    expect(view.getByTestId('permission-guide')).toBeTruthy();

    // Three pushes while one read is in flight: one follow-up read, latest state wins.
    holdReads = true;
    act(() => push!());
    act(() => push!());
    act(() => push!());
    expect(state).toHaveBeenCalledTimes(3);
    guide = false;
    holdReads = false;
    await act(async () => pending.shift()!());
    expect(state).toHaveBeenCalledTimes(4);
    expect(view.queryByTestId('permission-guide')).toBeNull();

    guide = true;
    await act(async () => push!());
    act(() => view.getByTestId('permission-guide').click());
    expect(dismissPermissionGuide).toHaveBeenCalledOnce();
    expect(view.queryByTestId('permission-guide')).toBeNull();

    view.unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
  } finally {
    Reflect.deleteProperty(window, 'electronAPI');
  }
});
