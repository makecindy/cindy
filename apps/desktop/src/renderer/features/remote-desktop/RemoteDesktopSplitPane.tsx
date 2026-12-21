import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowUpRight, Maximize2, Monitor, X } from 'lucide-react';
import {
  REMOTE_DESKTOP_ICE_SERVERS,
  RemoteDesktopViewerSession,
  type DesktopInput,
  type RemoteDesktopDisplay,
  type RemoteDesktopRequest,
  type RemoteDesktopVideoQuality,
  type RemoteDesktopVideoSettings,
} from '@cindy/device-link';
import type { RemoteDesktopViewerApi } from '../../../shared/remoteDesktopViewer';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';

const HEARTBEAT_INTERVAL_MS = 4_000;
const ICE_GATHER_TIMEOUT_MS = 4_000;

export interface RemoteDesktopSplitPaneProps {
  api: RemoteDesktopViewerApi;
  generation: number;
  display: RemoteDesktopDisplay;
  displayLabel: string;
  fps: RemoteDesktopVideoSettings['fps'];
  quality: RemoteDesktopVideoQuality;
  focused: boolean;
  onFocus(): void;
  onDetach(): void;
  onPromote(): void;
  onClose(): void;
}

function normalizedVideoPoint(
  video: HTMLVideoElement,
  clientX: number,
  clientY: number,
): { x: number; y: number } | null {
  const rect = video.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const naturalW = video.videoWidth || rect.width;
  const naturalH = video.videoHeight || rect.height;
  const boxRatio = rect.width / rect.height;
  const videoRatio = naturalW / naturalH;
  let renderW = rect.width;
  let renderH = rect.height;
  let offsetX = 0;
  let offsetY = 0;
  if (videoRatio > boxRatio) {
    renderH = rect.width / videoRatio;
    offsetY = (rect.height - renderH) / 2;
  } else {
    renderW = rect.height * videoRatio;
    offsetX = (rect.width - renderW) / 2;
  }
  const relX = (clientX - rect.left - offsetX) / renderW;
  const relY = (clientY - rect.top - offsetY) / renderH;
  if (relX < 0 || relX > 1 || relY < 0 || relY > 1) return null;
  return {
    x: Math.max(0, Math.min(1, relX)),
    y: Math.max(0, Math.min(1, relY)),
  };
}

function createSplitAttemptId(): string {
  const random =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '')
      : `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  return `split-${random}`;
}

export function RemoteDesktopSplitPane({
  api,
  generation,
  display,
  displayLabel,
  fps,
  quality,
  focused,
  onFocus,
  onDetach,
  onPromote,
  onClose,
}: RemoteDesktopSplitPaneProps) {
  const { t } = useTranslation();
  const stageRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const sessionRef = useRef<RemoteDesktopViewerSession | null>(null);
  const reliableChannelRef = useRef<RTCDataChannel | null>(null);
  const moveChannelRef = useRef<RTCDataChannel | null>(null);
  const sequenceRef = useRef(0);
  const [status, setStatus] = useState<'connecting' | 'live' | 'error'>('connecting');
  const [controlling, setControlling] = useState(false);

  const sendInput = useCallback(
    (events: DesktopInput[], preferUnordered = false) => {
      const session = sessionRef.current;
      const lease = session?.lease;
      if (!lease || !lease.controlling || !events.length) return;
      const sequence = ++sequenceRef.current;
      const payload = JSON.stringify({ lease: lease.lease, sequence, events });
      const channel =
        preferUnordered && moveChannelRef.current?.readyState === 'open'
          ? moveChannelRef.current
          : reliableChannelRef.current?.readyState === 'open'
            ? reliableChannelRef.current
            : null;
      if (channel) {
        try {
          channel.send(payload);
          return;
        } catch {
        }
      }
      void api
        .request(generation, { op: 'input', lease: lease.lease, sequence, events })
        .catch(() => {});
    },
    [api, generation],
  );

  useEffect(() => {
    let cancelled = false;
    let peer: RTCPeerConnection | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    const attemptId = createSplitAttemptId();

    const session = new RemoteDesktopViewerSession(
      <T,>(req: RemoteDesktopRequest) =>
        api.request(
          generation,
          req,
          req.op === 'offer' || req.op === 'ice' ? attemptId : undefined,
        ) as Promise<T>,
    );
    sessionRef.current = session;
    sequenceRef.current = 0;
    setStatus('connecting');
    setControlling(false);

    const start = async () => {
      try {
        const { lease, caps } = await session.connect({
          displayId: display.id,
          requireDisplay: true,
          multiDisplay: true,
          control: true,
          isCurrent: () => !cancelled,
        });
        if (cancelled) return;
        let hasControl = lease.controlling === true;
        if (!hasControl && caps.canControl) {
          const grant = await session.control(true).catch(() => ({ controlling: false }));
          hasControl = grant.controlling === true;
        }
        if (cancelled) return;
        setControlling(hasControl);

        heartbeatTimer = setInterval(() => {
          void session
            .heartbeat()
            .then((reply) => {
              if (!cancelled) setControlling(reply.controlling);
            })
            .catch(() => {});
        }, HEARTBEAT_INTERVAL_MS);

        if (typeof RTCPeerConnection === 'undefined') {
          setStatus('live');
          return;
        }
        const iceConfig = await api.ice(generation, attemptId, true).catch(() => ({
          kind: 'stun' as const,
        }));
        if (cancelled) return;
        const iceServers =
          iceConfig &&
          'iceServers' in iceConfig &&
          Array.isArray(iceConfig.iceServers)
            ? iceConfig.iceServers
            : REMOTE_DESKTOP_ICE_SERVERS;
        const pc = new RTCPeerConnection({ iceServers });
        peer = pc;
        pc.addTransceiver('video', { direction: 'recvonly' });
        const reliable = pc.createDataChannel('input-v1', { ordered: true });
        const move = pc.createDataChannel('input-move-v1', { ordered: false, maxRetransmits: 0 });
        reliableChannelRef.current = reliable;
        moveChannelRef.current = move;

        pc.ontrack = (event) => {
          if (cancelled) return;
          const el = videoRef.current;
          if (!el) return;
          const stream = event.streams[0] ?? new MediaStream([event.track]);
          el.srcObject = stream;
          void el.play().catch(() => {});
          setStatus('live');
        };
        pc.onconnectionstatechange = () => {
          if (cancelled) return;
          if (pc.connectionState === 'connected') setStatus('live');
          if (pc.connectionState === 'failed') setStatus('error');
        };

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        if (pc.iceGatheringState !== 'complete') {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, ICE_GATHER_TIMEOUT_MS);
            pc.onicegatheringstatechange = () => {
              if (pc.iceGatheringState === 'complete') {
                clearTimeout(timer);
                resolve();
              }
            };
          });
        }
        if (cancelled || !pc.localDescription?.sdp) return;

        const answer = (await api.request(
          generation,
          {
            op: 'offer',
            lease: lease.lease,
            sdp: pc.localDescription.sdp,
            settings: { fps, quality, audio: false },
          },
          attemptId,
        )) as { sdp?: string };
        if (cancelled || !answer?.sdp) return;
        await pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
      } catch {
        if (!cancelled) setStatus('error');
      }
    };

    void start();

    return () => {
      cancelled = true;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      reliableChannelRef.current = null;
      moveChannelRef.current = null;
      if (peer) {
        try {
          peer.close();
        } catch {
        }
      }
      const el = videoRef.current;
      if (el) el.srcObject = null;
      sessionRef.current = null;
      void session.stop().catch(() => {});
    };
  }, [api, generation, display.id, fps, quality]);

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const video = videoRef.current;
    if (!video) return;
    const pt = normalizedVideoPoint(video, event.clientX, event.clientY);
    if (!pt) return;
    sendInput([{ kind: 'move', x: pt.x, y: pt.y }], true);
  };

  const handlePointerButton = (event: React.PointerEvent<HTMLDivElement>, down: boolean) => {
    if (down) {
      onFocus();
      stageRef.current?.focus();
    }
    const video = videoRef.current;
    if (!video) return;
    const pt = normalizedVideoPoint(video, event.clientX, event.clientY);
    if (!pt) return;
    const button: 0 | 1 | 2 =
      event.button === 1 ? 1 : event.button === 2 ? 2 : 0;
    sendInput([
      { kind: 'move', x: pt.x, y: pt.y },
      { kind: 'button', button, down, x: pt.x, y: pt.y },
    ]);
  };

  const handleWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    const dx = Math.round(event.deltaX);
    const dy = Math.round(event.deltaY);
    if (dx === 0 && dy === 0) return;
    sendInput([{ kind: 'scroll', dx, dy }]);
  };

  const handleKey = (event: React.KeyboardEvent<HTMLDivElement>, down: boolean) => {
    if (!focused) return;
    if ((event.metaKey || event.altKey) && /^Digit[1-9]$/.test(event.code)) return;
    event.preventDefault();
    event.stopPropagation();
    sendInput([{ kind: 'key', code: event.code, down }]);
  };

  return (
    <section
      className={`remote-viewer-split-pane${focused ? ' remote-viewer-split-pane-focused' : ''}`}
      aria-label={displayLabel}
      onPointerDown={onFocus}
    >
      <div className="remote-viewer-pane-bar">
        <div className="remote-viewer-pane-title">
          <span
            className={`remote-viewer-pane-dot${status === 'live' ? ' remote-viewer-pane-dot-live' : ''}`}
            aria-hidden="true"
          />
          <Monitor size={12} aria-hidden="true" />
          <span className="truncate">{displayLabel}</span>
          <span className="remote-viewer-pane-meta tabular-nums">
            {display.width} × {display.height}
          </span>
          {focused && controlling && (
            <span className="remote-viewer-pane-badge">{t('remoteDesktop.controlling')}</span>
          )}
        </div>
        <div className="remote-viewer-pane-actions">
          <Tip text={t('remoteDesktop.viewer.focusSingleDisplay')} side="bottom">
            <Button
              type="button"
              variant="secondary"
              tone="quiet"
              className="remote-viewer-pane-btn"
              aria-label={t('remoteDesktop.viewer.focusSingleDisplay')}
              onClick={onPromote}
            >
              <Maximize2 size={12} />
            </Button>
          </Tip>
          <Tip
            text={t('remoteDesktop.viewer.detachDisplayWindow', { display: displayLabel })}
            side="bottom"
          >
            <Button
              type="button"
              variant="secondary"
              tone="quiet"
              className="remote-viewer-pane-btn"
              aria-label={t('remoteDesktop.viewer.detachDisplayWindow', { display: displayLabel })}
              onClick={onDetach}
            >
              <ArrowUpRight size={13} />
            </Button>
          </Tip>
          <Tip text={t('remoteDesktop.viewer.exitSplitView')} side="bottom">
            <Button
              type="button"
              variant="secondary"
              tone="quiet"
              className="remote-viewer-pane-btn"
              aria-label={t('remoteDesktop.viewer.exitSplitView')}
              onClick={onClose}
            >
              <X size={13} />
            </Button>
          </Tip>
        </div>
      </div>
      <div
        ref={stageRef}
        className="remote-viewer-split-stage"
        tabIndex={0}
        onPointerMove={handlePointerMove}
        onPointerDown={(e) => handlePointerButton(e, true)}
        onPointerUp={(e) => handlePointerButton(e, false)}
        onContextMenu={(e) => e.preventDefault()}
        onWheel={handleWheel}
        onKeyDown={(e) => handleKey(e, true)}
        onKeyUp={(e) => handleKey(e, false)}
      >
        <video
          ref={videoRef}
          className="remote-viewer-split-video"
          autoPlay
          playsInline
          muted
        />
        {status !== 'live' && (
          <div className="remote-viewer-split-status">
            {status === 'connecting' ? (
              <>
                <Spinner size={16} />
                <span>{t('remoteDesktop.connecting')}</span>
              </>
            ) : (
              <span>{t('remoteDesktop.viewer.openDisplayFailed')}</span>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
