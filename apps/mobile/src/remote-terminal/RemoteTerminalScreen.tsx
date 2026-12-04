import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import {
  ActivityIndicator,
  AppState,
  KeyboardAvoidingView,
  type LayoutChangeEvent,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useLocalSearchParams, useRouter } from 'expo-router';
import * as Clipboard from 'expo-clipboard';
import { useTranslation } from 'react-i18next';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ClipboardPaste,
  CornerDownLeft,
  Eraser,
  Lock,
  Power,
  RotateCw,
  Terminal as TerminalIcon,
} from 'lucide-react-native';
import {
  DL_REMOTE_TERMINAL_CHANNEL,
  REMOTE_TERMINAL_MAX_COLS,
  REMOTE_TERMINAL_MAX_ROWS,
  REMOTE_TERMINAL_MIN_COLS,
  REMOTE_TERMINAL_MIN_ROWS,
  REMOTE_TERMINAL_PING_INTERVAL_MS,
  isScopedPeer,
  parseRemoteTerminalOpenReply,
  parseRemoteTerminalPingReply,
  parseRemoteTerminalReadReply,
  parseRemoteTerminalStatusReply,
  remoteTerminalPushDataChunks,
  type RemoteTerminalCloseReason,
  type RemoteTerminalExitInfo,
  type RemoteTerminalPushPayload,
} from '@cindy/device-link';
import {
  subscribeRemoteTerminalEvent,
  subscribeRemoteTerminalHostDisconnected,
  useDeviceLink,
} from '@/device-link/DeviceLinkContext';
import { Text, TextInput } from '@/components/AppText';
import { ErrorNotice } from '@/components/ErrorNotice';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { SimpleStackHeader, simpleScreenSafeAreaEdges } from '@/platform/chrome';
import { goBackGuarded } from '@/utils/backGuard';
import {
  iconSize,
  iconStroke,
  monoFont,
  radius,
  spacing,
  typeScale,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from '@/theme';
import { fontWeight, lineHeight } from '@/theme/tokens';
import {
  AnsiTerminalBuffer,
  TERMINAL_SHORTCUT_SEQUENCES,
  encodeCtrlKey,
  type AnsiTone,
  type TerminalBufferSnapshot,
} from './terminalBuffer';
import {
  classifyRemoteTerminalError,
  type RemoteTerminalErrorKind,
} from './errorClassifier';

type SessionPhase =
  | 'connecting'
  | 'running'
  | 'exited'
  | 'disconnected'
  | 'error';

const CHAR_WIDTH_ESTIMATE = 9;
const LINE_HEIGHT_ESTIMATE = lineHeight.bodySmall;
const RESIZE_DEBOUNCE_MS = 180;
const MAX_REPLAY_PAGES = 64;
const MAX_BUFFERED_PUSH_EVENTS = 256;

function readParam(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

function clampCols(value: number): number {
  return Math.max(
    REMOTE_TERMINAL_MIN_COLS,
    Math.min(REMOTE_TERMINAL_MAX_COLS, Math.floor(value)),
  );
}

function clampRows(value: number): number {
  return Math.max(
    REMOTE_TERMINAL_MIN_ROWS,
    Math.min(REMOTE_TERMINAL_MAX_ROWS, Math.floor(value)),
  );
}

function toneColor(tone: AnsiTone, colors: ThemeColors): string {
  switch (tone) {
    case 'muted':
      return colors.textTertiary;
    case 'red':
      return colors.toolError;
    case 'green':
      return colors.statusReady;
    case 'yellow':
      return colors.warningFg;
    case 'blue':
      return colors.syntaxFunction;
    case 'magenta':
      return colors.syntaxKeyword;
    case 'cyan':
      return colors.syntaxProperty;
    case 'default':
    default:
      return colors.textPrimary;
  }
}

export default function RemoteTerminalScreen() {
  const params = useLocalSearchParams<{
    deviceId?: string | string[];
    deviceName?: string | string[];
    cwd?: string | string[];
  }>();
  const deviceId = readParam(params.deviceId);
  const deviceName = readParam(params.deviceName);
  const initialCwd = readParam(params.cwd) || undefined;

  const router = useRouter();
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { invoke, status: linkStatus } = useDeviceLink();

  const [phase, setPhase] = useState<SessionPhase>('connecting');
  const [errorKind, setErrorKind] = useState<RemoteTerminalErrorKind | null>(null);
  const [closeReason, setCloseReason] = useState<RemoteTerminalCloseReason | null>(null);
  const [shellLabel, setShellLabel] = useState<string>('');
  const [cwdLabel, setCwdLabel] = useState<string>(initialCwd ?? '');
  const [exitInfo, setExitInfo] = useState<RemoteTerminalExitInfo | null>(null);
  const [hostTruncated, setHostTruncated] = useState(false);
  const [draft, setDraft] = useState('');
  const [ctrlArmed, setCtrlArmed] = useState(false);
  const [secureInput, setSecureInput] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [autoFollow, setAutoFollow] = useState(true);

  const bufferRef = useRef<AnsiTerminalBuffer>(new AnsiTerminalBuffer({ cols: 80 }));
  const [snapshot, setSnapshot] = useState<TerminalBufferSnapshot>(() =>
    bufferRef.current.snapshot(),
  );

  const sessionIdRef = useRef<string | null>(null);
  const generationRef = useRef<string | null>(null);
  /** Highest contiguous output seq applied to `bufferRef`; never skips across an unfilled gap. */
  const lastSeqRef = useRef<number>(0);
  const replayingRef = useRef<boolean>(false);
  /** True while a detected gap, failed/incomplete replay, or pre-exit tail still awaits `read` catch-up. */
  const gapPendingRef = useRef<boolean>(false);
  /** Observed process exit held until output catch-up reaches the host's final cursor. */
  const pendingExitRef = useRef<RemoteTerminalExitInfo | null>(null);
  /** Highest host output cursor observed from open/ping/exit; never finalize `exited` below it. */
  const knownHostCursorRef = useRef<number>(0);
  /** True when an exit signal omitted `cursor` (older host) and still needs one post-exit `read`. */
  const pendingExitNeedsTailReadRef = useRef<boolean>(false);
  const bufferedEventsRef = useRef<RemoteTerminalPushPayload[]>([]);
  const draftRef = useRef<string>('');
  /** Timestamp of the most recent Backspace keyPress handled while local draft was non-empty (iOS fires keyPress before changeText). */
  const lastNonEmptyBackspaceKeyAtRef = useRef<number>(0);
  /** Timestamp when user editing cleared the local draft without an earlier keyPress (Android may fire changeText before keyPress). */
  const lastDraftEditedEmptyAtRef = useRef<number>(0);
  const mountedRef = useRef(true);
  const phaseRef = useRef<SessionPhase>('connecting');
  phaseRef.current = phase;
  const geometryRef = useRef<{ cols: number; rows: number }>({ cols: 80, rows: 24 });
  const resizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollRef = useRef<ComponentRef<typeof ScrollView> | null>(null);
  const inputRef = useRef<ComponentRef<typeof TextInput> | null>(null);
  const autoFollowRef = useRef(true);
  autoFollowRef.current = autoFollow;
  const connectAttemptRef = useRef(0);
  const prevLinkStatusRef = useRef(linkStatus);

  const flushSnapshot = useCallback(() => {
    setSnapshot(bufferRef.current.snapshot());
  }, []);

  const updateDraft = useCallback((next: string) => {
    draftRef.current = next;
    setDraft(next);
  }, []);

  const resetStreamSyncState = useCallback(() => {
    replayingRef.current = false;
    gapPendingRef.current = false;
    pendingExitRef.current = null;
    knownHostCursorRef.current = 0;
    pendingExitNeedsTailReadRef.current = false;
    bufferedEventsRef.current = [];
  }, []);

  const bufferPushEvent = useCallback((payload: RemoteTerminalPushPayload) => {
    if (bufferedEventsRef.current.length < MAX_BUFFERED_PUSH_EVENTS) {
      bufferedEventsRef.current.push(payload);
    } else {
      setHostTruncated(true);
    }
  }, []);

  const applyClosedEvent = useCallback(
    (reason: RemoteTerminalCloseReason) => {
      sessionIdRef.current = null;
      generationRef.current = null;
      resetStreamSyncState();
      setCloseReason(reason);
      if (reason === 'disabled') {
        setErrorKind('disabled');
        setPhase('error');
      } else if (reason === 'revoked') {
        setErrorKind('revoked');
        setPhase('error');
      } else {
        setPhase('disconnected');
      }
    },
    [resetStreamSyncState],
  );

  const catchUpOutput = useCallback(
    async (
      sid: string,
      generation: string,
      fromCursor: number,
    ): Promise<{ completed: boolean; sawHostExit: boolean }> => {
      let cursor = fromCursor;
      let sawHostExit = false;
      for (let round = 0; round < MAX_REPLAY_PAGES; round += 1) {
        const raw = await invoke(deviceId, DL_REMOTE_TERMINAL_CHANNEL, [
          { op: 'read', sessionId: sid, cursor, generation },
        ]);
        const reply = parseRemoteTerminalReadReply(raw);
        if (
          !reply ||
          !mountedRef.current ||
          sessionIdRef.current !== sid ||
          generationRef.current !== generation
        ) {
          return { completed: false, sawHostExit };
        }
        if (reply.resetRequired) {
          bufferRef.current.clear();
          lastSeqRef.current = 0;
        }
        if (reply.truncated) setHostTruncated(true);
        for (const chunk of reply.chunks) {
          if (chunk.seq <= lastSeqRef.current) continue;
          bufferRef.current.append(chunk.data);
          lastSeqRef.current = Math.max(lastSeqRef.current, chunk.seq);
        }
        // Advance contiguous cursor to host reply.cursor (covers resetRequired skips or empty chunks).
        lastSeqRef.current = Math.max(lastSeqRef.current, reply.cursor);
        const prevCursor = cursor;
        cursor = reply.cursor;
        flushSnapshot();
        if (reply.exit) {
          pendingExitRef.current = reply.exit;
          sawHostExit = true;
        }
        if (!reply.hasMore) return { completed: true, sawHostExit };
        if (reply.chunks.length === 0 && reply.cursor <= prevCursor) {
          return { completed: false, sawHostExit };
        }
      }
      return { completed: false, sawHostExit };
    },
    [deviceId, flushSnapshot, invoke],
  );

  const catchUpAndDrain = useCallback(
    async (sid: string, generation: string, expectedAttempt?: number) => {
      if (replayingRef.current) return;
      replayingRef.current = true;
      const startedWithPendingTailRead = pendingExitNeedsTailReadRef.current;
      let outcome = { completed: false, sawHostExit: false };
      try {
        outcome = await catchUpOutput(sid, generation, lastSeqRef.current);
      } catch {
        outcome = { completed: false, sawHostExit: false };
      } finally {
        const stillActive =
          mountedRef.current &&
          (expectedAttempt === undefined || connectAttemptRef.current === expectedAttempt) &&
          sessionIdRef.current === sid &&
          generationRef.current === generation;
        replayingRef.current = false;

        if (!stillActive) {
          bufferedEventsRef.current = [];
          return;
        }

        // A terminal `closed` push always takes precedence even when catch-up fails.
        const closedEvent = bufferedEventsRef.current.find(
          (item): item is RemoteTerminalPushPayload & { event: { type: 'closed'; reason: RemoteTerminalCloseReason } } =>
            item.event.type === 'closed',
        );
        if (closedEvent) {
          applyClosedEvent(closedEvent.event.reason);
          return;
        }

        if (!outcome.completed) {
          // Keep the gap open and preserve buffered future frames so the next heartbeat or
          // reconnect retries `read` from `lastSeqRef.current` without losing missing output.
          gapPendingRef.current = true;
          return;
        }

        if (outcome.sawHostExit || startedWithPendingTailRead) {
          pendingExitNeedsTailReadRef.current = false;
        }

        let needAnotherCatchUp = false;
        while (bufferedEventsRef.current.length > 0) {
          const next = bufferedEventsRef.current[0]!;
          const ev = next.event;
          if (ev.type === 'closed') {
            bufferedEventsRef.current.shift();
            applyClosedEvent(ev.reason);
            return;
          }
          if (ev.type === 'exit') {
            bufferedEventsRef.current.shift();
            pendingExitRef.current = ev.exit;
            if (ev.cursor !== undefined) {
              knownHostCursorRef.current = Math.max(knownHostCursorRef.current, ev.cursor);
            } else if (!outcome.sawHostExit) {
              pendingExitNeedsTailReadRef.current = true;
            }
            if (lastSeqRef.current < knownHostCursorRef.current || pendingExitNeedsTailReadRef.current) {
              needAnotherCatchUp = true;
              break;
            }
            continue;
          }
          const items = remoteTerminalPushDataChunks(ev);
          const firstSeq = items[0]?.seq ?? ev.seq;
          if (firstSeq > lastSeqRef.current + 1) {
            // Another gap opened while replaying; stop draining and keep remaining frames buffered.
            needAnotherCatchUp = true;
            break;
          }
          bufferedEventsRef.current.shift();
          if (ev.truncated) setHostTruncated(true);
          let appended = false;
          for (const item of items) {
            if (item.seq <= lastSeqRef.current) continue;
            if (item.data.length > 0) {
              bufferRef.current.append(item.data);
              appended = true;
            }
            lastSeqRef.current = Math.max(lastSeqRef.current, item.seq);
          }
          if (items.length === 0 && ev.seq > lastSeqRef.current) {
            lastSeqRef.current = ev.seq;
          }
          if (appended) flushSnapshot();
        }

        if (
          needAnotherCatchUp ||
          lastSeqRef.current < knownHostCursorRef.current ||
          pendingExitNeedsTailReadRef.current
        ) {
          gapPendingRef.current = true;
          void catchUpAndDrain(sid, generation, expectedAttempt);
          return;
        }

        gapPendingRef.current = false;
        if (pendingExitRef.current) {
          const finalExit = pendingExitRef.current;
          pendingExitRef.current = null;
          setExitInfo(finalExit);
          setPhase('exited');
        }
      }
    },
    [applyClosedEvent, catchUpOutput, flushSnapshot],
  );

  const applyPushPayload = useCallback(
    (payload: RemoteTerminalPushPayload) => {
      if (!mountedRef.current) return;
      if (!sessionIdRef.current || payload.sessionId !== sessionIdRef.current) return;
      if (generationRef.current && payload.generation !== generationRef.current) return;

      const ev = payload.event;
      if (ev.type === 'closed') {
        applyClosedEvent(ev.reason);
        return;
      }

      if (replayingRef.current || gapPendingRef.current) {
        bufferPushEvent(payload);
        return;
      }

      if (ev.type === 'data') {
        const items = remoteTerminalPushDataChunks(ev);
        const firstSeq = items[0]?.seq ?? ev.seq;
        // Detect any silent push drop — including loss of the very first frame (lastSeq === 0,
        // firstSeq >= 2): hold this frame and catch up from the last contiguous seq before applying.
        if (firstSeq > lastSeqRef.current + 1 && sessionIdRef.current && generationRef.current) {
          gapPendingRef.current = true;
          bufferPushEvent(payload);
          void catchUpAndDrain(sessionIdRef.current, generationRef.current);
          return;
        }
        if (ev.truncated) setHostTruncated(true);
        let appended = false;
        for (const item of items) {
          if (item.seq <= lastSeqRef.current) continue;
          if (item.data.length > 0) {
            bufferRef.current.append(item.data);
            appended = true;
          }
          lastSeqRef.current = Math.max(lastSeqRef.current, item.seq);
        }
        if (items.length === 0 && ev.seq > lastSeqRef.current) {
          lastSeqRef.current = ev.seq;
        }
        if (appended) {
          flushSnapshot();
        }
        return;
      }

      if (ev.type === 'exit') {
        if (ev.cursor !== undefined) {
          knownHostCursorRef.current = Math.max(knownHostCursorRef.current, ev.cursor);
        }
        if (ev.cursor !== undefined && ev.cursor <= lastSeqRef.current) {
          setExitInfo(ev.exit);
          setPhase('exited');
          return;
        }
        // Final frames emitted right before process exit may have been lost in transit;
        // catch up to the host's final cursor before finalizing `exited`.
        pendingExitRef.current = ev.exit;
        if (ev.cursor === undefined) {
          pendingExitNeedsTailReadRef.current = true;
        }
        gapPendingRef.current = true;
        if (sessionIdRef.current && generationRef.current) {
          void catchUpAndDrain(sessionIdRef.current, generationRef.current);
        }
      }
    },
    [applyClosedEvent, bufferPushEvent, catchUpAndDrain, flushSnapshot],
  );

  const closeCurrentSession = useCallback(
    async (explicit = false) => {
      const sid = sessionIdRef.current;
      sessionIdRef.current = null;
      generationRef.current = null;
      lastSeqRef.current = 0;
      resetStreamSyncState();
      draftRef.current = '';
      if (mountedRef.current) {
        setDraft('');
        setSecureInput(false);
        setCtrlArmed(false);
      }
      if (sid && deviceId && !isScopedPeer(deviceId)) {
        try {
          await invoke(deviceId, DL_REMOTE_TERMINAL_CHANNEL, [{ op: 'close', sessionId: sid }]);
        } catch {
          // Best-effort teardown; host watchdog also reclaims idle sessions.
        }
      }
      if (explicit && mountedRef.current) {
        setCloseReason('closed');
        setPhase('disconnected');
      }
    },
    [deviceId, invoke, resetStreamSyncState],
  );

  const connectOrReattach = useCallback(
    async (reattach: boolean) => {
      if (!deviceId || isScopedPeer(deviceId)) {
        setErrorKind('revoked');
        setPhase('error');
        return;
      }
      const attempt = ++connectAttemptRef.current;
      resetStreamSyncState();
      setPhase('connecting');
      setErrorKind(null);
      setCloseReason(null);

      try {
        const statusRaw = await invoke(deviceId, DL_REMOTE_TERMINAL_CHANNEL, [{ op: 'status' }]);
        if (!mountedRef.current || connectAttemptRef.current !== attempt) return;
        const statusReply = parseRemoteTerminalStatusReply(statusRaw);
        if (!statusReply) {
          setErrorKind('generic');
          setPhase('error');
          return;
        }
        if (!statusReply.enabled) {
          setErrorKind('disabled');
          setPhase('error');
          return;
        }

        const existingId = reattach ? sessionIdRef.current : null;
        const { cols, rows } = geometryRef.current;
        const openRaw = await invoke(deviceId, DL_REMOTE_TERMINAL_CHANNEL, [
          {
            op: 'open',
            ...(existingId ? { sessionId: existingId } : {}),
            ...(initialCwd ? { cwd: initialCwd } : {}),
            cols,
            rows,
          },
        ]);
        const opened = parseRemoteTerminalOpenReply(openRaw);
        if (!mountedRef.current || connectAttemptRef.current !== attempt) {
          if (
            opened?.sessionId &&
            (!mountedRef.current || opened.sessionId !== sessionIdRef.current)
          ) {
            void invoke(deviceId, DL_REMOTE_TERMINAL_CHANNEL, [
              { op: 'close', sessionId: opened.sessionId },
            ]).catch(() => undefined);
          }
          return;
        }
        if (!opened) {
          setErrorKind('generic');
          setPhase('error');
          return;
        }

        const prevGeneration = generationRef.current;
        const prevCursor = lastSeqRef.current;
        const keepBuffer = opened.reattached && prevGeneration === opened.generation;
        const startCursor = keepBuffer ? prevCursor : 0;
        const needsCatchUp = opened.cursor > startCursor;
        knownHostCursorRef.current = Math.max(keepBuffer ? knownHostCursorRef.current : 0, opened.cursor);
        bufferRef.current.setCols(opened.cols);

        // Hold live push events until reconnect replay drains so live frames cannot
        // advance lastSeqRef past un-replayed history.
        if (needsCatchUp) {
          gapPendingRef.current = true;
          bufferedEventsRef.current = [];
        }

        sessionIdRef.current = opened.sessionId;
        generationRef.current = opened.generation;
        setShellLabel(opened.shellDisplayName);
        setCwdLabel(opened.cwd);

        if (!keepBuffer) {
          bufferRef.current.resetAll();
          setHostTruncated(false);
          lastSeqRef.current = 0;
          flushSnapshot();
        }

        if (opened.status === 'exited' && !needsCatchUp) {
          pendingExitRef.current = null;
          setExitInfo(opened.exit);
          setPhase('exited');
        } else {
          pendingExitRef.current = opened.status === 'exited' ? opened.exit : null;
          setExitInfo(null);
          setPhase('running');
        }

        if (needsCatchUp) {
          await catchUpAndDrain(opened.sessionId, opened.generation, attempt);
        }
      } catch (err) {
        resetStreamSyncState();
        if (!mountedRef.current || connectAttemptRef.current !== attempt) return;
        setErrorKind(classifyRemoteTerminalError(err));
        setPhase('error');
      }
    },
    [catchUpAndDrain, deviceId, flushSnapshot, initialCwd, invoke, resetStreamSyncState],
  );

  // Initial connect and cleanup on unmount.
  useEffect(() => {
    mountedRef.current = true;
    void connectOrReattach(false);
    return () => {
      mountedRef.current = false;
      if (resizeTimerRef.current) {
        clearTimeout(resizeTimerRef.current);
        resizeTimerRef.current = null;
      }
      void closeCurrentSession(false);
    };
  }, [closeCurrentSession, connectOrReattach]);

  // Subscribe to host terminal output / exit / closed push events.
  useEffect(() => {
    if (!deviceId) return;
    const offEvent = subscribeRemoteTerminalEvent(
      (srcDeviceId: string, payload: RemoteTerminalPushPayload) => {
        if (srcDeviceId !== deviceId) return;
        applyPushPayload(payload);
      },
    );

    const offDisconnect = subscribeRemoteTerminalHostDisconnected((srcDeviceId: string) => {
      if (srcDeviceId !== deviceId) return;
      if (phaseRef.current === 'running' || phaseRef.current === 'connecting') {
        setPhase('disconnected');
      }
    });

    return () => {
      offEvent();
      offDisconnect();
    };
  }, [applyPushPayload, deviceId]);

  // Auto-reattach or catch up missed output when Device Link returns online.
  useEffect(() => {
    const prev = prevLinkStatusRef.current;
    prevLinkStatusRef.current = linkStatus;
    if (linkStatus !== 'online' || !sessionIdRef.current) return;
    if (phase === 'disconnected' && closeReason === null) {
      void connectOrReattach(true);
      return;
    }
    if (prev !== 'online' && phase === 'running' && generationRef.current && !replayingRef.current) {
      void catchUpAndDrain(sessionIdRef.current, generationRef.current);
    }
  }, [catchUpAndDrain, closeReason, connectOrReattach, linkStatus, phase]);

  // Keepalive heartbeat while running in foreground.
  useEffect(() => {
    if (phase !== 'running' || !deviceId) return;
    let active = AppState.currentState === 'active';
    const sub = AppState.addEventListener('change', (state) => {
      active = state === 'active';
    });
    const timer = setInterval(() => {
      const sentSid = sessionIdRef.current;
      const sentGen = generationRef.current;
      if (!active || !sentSid || !sentGen) return;
      void invoke(deviceId, DL_REMOTE_TERMINAL_CHANNEL, [{ op: 'ping', sessionId: sentSid }])
        .then((raw) => {
          if (
            !mountedRef.current ||
            sessionIdRef.current !== sentSid ||
            generationRef.current !== sentGen
          ) {
            return;
          }
          const reply = parseRemoteTerminalPingReply(raw);
          if (!reply) return;
          if (reply.cursor !== undefined) {
            knownHostCursorRef.current = Math.max(knownHostCursorRef.current, reply.cursor);
          }
          if (reply.status === 'exited') {
            pendingExitRef.current = reply.exit ?? { code: null, signal: null };
            if (reply.cursor === undefined) {
              // Older host omitted final cursor on ping: confirm tail via one post-exit `read`.
              pendingExitNeedsTailReadRef.current = true;
            }
          }
          const needsCatchUp =
            gapPendingRef.current ||
            lastSeqRef.current < knownHostCursorRef.current ||
            pendingExitNeedsTailReadRef.current;
          if (needsCatchUp) {
            gapPendingRef.current = true;
            if (!replayingRef.current) {
              void catchUpAndDrain(sentSid, sentGen);
            }
            return;
          }
          if (pendingExitRef.current && !replayingRef.current) {
            const finalExit = pendingExitRef.current;
            pendingExitRef.current = null;
            setExitInfo(finalExit);
            setPhase('exited');
          }
        })
        .catch(() => {
          if (
            mountedRef.current &&
            sessionIdRef.current === sentSid &&
            generationRef.current === sentGen &&
            phaseRef.current === 'running'
          ) {
            setPhase('disconnected');
          }
        });
    }, REMOTE_TERMINAL_PING_INTERVAL_MS);
    return () => {
      sub.remove();
      clearInterval(timer);
    };
  }, [catchUpAndDrain, deviceId, invoke, phase]);

  const sendData = useCallback(
    async (data: string) => {
      const sid = sessionIdRef.current;
      if (!sid || !deviceId || phaseRef.current !== 'running' || !data) return;
      try {
        await invoke(deviceId, DL_REMOTE_TERMINAL_CHANNEL, [
          { op: 'write', sessionId: sid, data },
        ]);
      } catch (err) {
        if (!mountedRef.current) return;
        const kind = classifyRemoteTerminalError(err);
        if (kind === 'offline') {
          setPhase('disconnected');
        } else {
          setErrorKind(kind);
          setPhase('error');
        }
      }
    },
    [deviceId, invoke],
  );

  const handleViewportLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { width, height } = event.nativeEvent.layout;
      if (width <= 0 || height <= 0) return;
      const nextCols = clampCols((width - spacing.md * 2) / CHAR_WIDTH_ESTIMATE);
      const nextRows = clampRows((height - spacing.md * 2) / LINE_HEIGHT_ESTIMATE);
      if (
        nextCols === geometryRef.current.cols &&
        nextRows === geometryRef.current.rows
      ) {
        return;
      }
      geometryRef.current = { cols: nextCols, rows: nextRows };
      bufferRef.current.setCols(nextCols);
      if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current);
      resizeTimerRef.current = setTimeout(() => {
        resizeTimerRef.current = null;
        const sid = sessionIdRef.current;
        if (!sid || !deviceId || phaseRef.current !== 'running') return;
        void invoke(deviceId, DL_REMOTE_TERMINAL_CHANNEL, [
          { op: 'resize', sessionId: sid, cols: nextCols, rows: nextRows },
        ]).catch(() => undefined);
      }, RESIZE_DEBOUNCE_MS);
    },
    [deviceId, invoke],
  );

  const sendShortcut = useCallback(
    (seq: string, mode: 'flush-draft' | 'clear-draft' = 'flush-draft') => {
      const pending = draftRef.current;
      lastDraftEditedEmptyAtRef.current = 0;
      if (pending.length > 0) {
        updateDraft('');
      }
      setCtrlArmed(false);
      if (mode === 'clear-draft') {
        setSecureInput(false);
        void sendData(seq);
        return;
      }
      void sendData(pending.length > 0 ? `${pending}${seq}` : seq);
    },
    [sendData, updateDraft],
  );

  const handleDraftChange = useCallback(
    (nextText: string) => {
      const prev = draftRef.current;
      if (ctrlArmed) {
        const typed =
          nextText.length === 1
            ? nextText
            : nextText.startsWith(prev) && nextText.length === prev.length + 1
              ? nextText.slice(-1)
              : null;
        if (typed) {
          const encoded = encodeCtrlKey(typed);
          if (encoded) {
            setCtrlArmed(false);
            lastDraftEditedEmptyAtRef.current = 0;
            updateDraft('');
            const payload =
              encoded === TERMINAL_SHORTCUT_SEQUENCES.ctrlC || prev.length === 0
                ? encoded
                : `${prev}${encoded}`;
            void sendData(payload);
            return;
          }
        }
      }
      if (prev.length > 0 && nextText.length === 0) {
        const now = Date.now();
        if (now - lastNonEmptyBackspaceKeyAtRef.current > 50) {
          lastDraftEditedEmptyAtRef.current = now;
        }
        lastNonEmptyBackspaceKeyAtRef.current = 0;
      } else if (nextText.length > 0) {
        lastDraftEditedEmptyAtRef.current = 0;
        lastNonEmptyBackspaceKeyAtRef.current = 0;
      }
      updateDraft(nextText);
    },
    [ctrlArmed, sendData, updateDraft],
  );

  const handleInputKeyPress = useCallback(
    (event: { nativeEvent: { key: string } }) => {
      if (event.nativeEvent.key !== 'Backspace') return;
      if (phaseRef.current !== 'running') return;
      if (draftRef.current.length > 0) {
        lastNonEmptyBackspaceKeyAtRef.current = Date.now();
        return;
      }
      // On Android, deleting the final draft character can dispatch onChangeText('') immediately
      // before onKeyPress('Backspace'); suppress that paired event so local draft deletion never
      // leaks an extra DEL to the PTY.
      if (
        lastDraftEditedEmptyAtRef.current > 0 &&
        Date.now() - lastDraftEditedEmptyAtRef.current < 80
      ) {
        lastDraftEditedEmptyAtRef.current = 0;
        return;
      }
      setCtrlArmed(false);
      void sendData(TERMINAL_SHORTCUT_SEQUENCES.backspace);
    },
    [sendData],
  );

  const handleSubmitDraft = useCallback(() => {
    const pending = draftRef.current;
    const payload = pending.length > 0 ? `${pending}\r` : '\r';
    lastDraftEditedEmptyAtRef.current = 0;
    updateDraft('');
    setCtrlArmed(false);
    setSecureInput(false);
    void sendData(payload);
  }, [sendData, updateDraft]);

  const handlePaste = useCallback(async () => {
    try {
      const text = await Clipboard.getStringAsync();
      if (text) {
        const pending = draftRef.current;
        lastDraftEditedEmptyAtRef.current = 0;
        if (pending.length > 0) updateDraft('');
        setCtrlArmed(false);
        await sendData(pending.length > 0 ? `${pending}${text}` : text);
      }
    } catch {
      // Clipboard read unavailable; ignore cleanly.
    }
  }, [sendData, updateDraft]);

  const handleClear = useCallback(() => {
    bufferRef.current.clear();
    setHostTruncated(false);
    flushSnapshot();
    if (phaseRef.current === 'running') {
      void sendData(TERMINAL_SHORTCUT_SEQUENCES.clear);
    }
  }, [flushSnapshot, sendData]);

  const handleRestart = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid || !deviceId || restarting) return;
    setRestarting(true);
    try {
      const { cols, rows } = geometryRef.current;
      const raw = await invoke(deviceId, DL_REMOTE_TERMINAL_CHANNEL, [
        { op: 'restart', sessionId: sid, cols, rows },
      ]);
      if (!mountedRef.current) return;
      const opened = parseRemoteTerminalOpenReply(raw);
      if (opened) {
        resetStreamSyncState();
        generationRef.current = opened.generation;
        lastSeqRef.current = 0;
        bufferRef.current.resetAll();
        setHostTruncated(false);
        flushSnapshot();
        setExitInfo(null);
        setPhase('running');
        if (opened.cursor > 0) {
          gapPendingRef.current = true;
          await catchUpAndDrain(opened.sessionId, opened.generation);
        }
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorKind(classifyRemoteTerminalError(err));
      setPhase('error');
    } finally {
      if (mountedRef.current) setRestarting(false);
    }
  }, [catchUpAndDrain, deviceId, flushSnapshot, invoke, resetStreamSyncState, restarting]);

  const statusDotColor = useMemo(() => {
    switch (phase) {
      case 'running':
        return colors.statusReady;
      case 'connecting':
        return colors.statusConnecting;
      case 'exited':
        return colors.warningFg;
      case 'disconnected':
      case 'error':
      default:
        return colors.statusOffline;
    }
  }, [colors, phase]);

  const statusText = useMemo(() => {
    switch (phase) {
      case 'running':
        return shellLabel
          ? t('remoteTerminal.statusRunningWithShell', { shell: shellLabel })
          : t('remoteTerminal.statusRunning');
      case 'connecting':
        return t('remoteTerminal.statusConnecting');
      case 'exited':
        return t('remoteTerminal.statusExited', {
          code: exitInfo?.code ?? exitInfo?.signal ?? 0,
        });
      case 'disconnected':
        return closeReason === 'idle-timeout'
          ? t('remoteTerminal.closedIdle')
          : t('remoteTerminal.statusDisconnected');
      case 'error':
      default:
        return t('remoteTerminal.statusUnavailable');
    }
  }, [closeReason, exitInfo, phase, shellLabel, t]);

  const errorMessage = useMemo(() => {
    switch (errorKind) {
      case 'upgrade-required':
        return t('remoteTerminal.errors.upgradeRequired');
      case 'disabled':
        return t('remoteTerminal.errors.disabled');
      case 'remote-control-disabled':
        return t('remoteTerminal.errors.remoteControlDisabled');
      case 'revoked':
        return t('remoteTerminal.errors.revoked');
      case 'limit':
        return t('remoteTerminal.errors.limit');
      case 'offline':
        return t('remoteTerminal.errors.offline');
      case 'generic':
      default:
        return t('remoteTerminal.errors.generic');
    }
  }, [errorKind, t]);

  const truncatedVisible = hostTruncated || snapshot.truncated;
  const inputEnabled = phase === 'running';

  return (
    <SafeAreaView
      edges={simpleScreenSafeAreaEdges()}
      style={styles.screen}
      testID="remoteTerminal.screen"
    >
      <SimpleStackHeader
        title={deviceName || t('remoteTerminal.title')}
        backTestID="remoteTerminal.back"
        onBack={() => {
          void closeCurrentSession(false);
          goBackGuarded(router);
        }}
        action={
          phase === 'running'
            ? {
                label: t('remoteTerminal.disconnect'),
                onPress: () => void closeCurrentSession(true),
                testID: 'remoteTerminal.disconnect',
              }
            : phase === 'disconnected'
              ? {
                  label: t('remoteTerminal.reconnect'),
                  onPress: () => void connectOrReattach(Boolean(sessionIdRef.current)),
                  testID: 'remoteTerminal.reconnectHeader',
                }
              : undefined
        }
      />

      {/* Compact status strip */}
      <View style={styles.statusStrip} testID="remoteTerminal.statusStrip">
        <View style={[styles.statusDot, { backgroundColor: statusDotColor }]} />
        <TerminalIcon
          color={colors.textSecondary}
          size={iconSize.xs}
          strokeWidth={iconStroke.regular}
        />
        <Text numberOfLines={1} style={styles.statusLabel}>
          {statusText}
        </Text>
        {cwdLabel ? (
          <Text ellipsizeMode="middle" numberOfLines={1} style={styles.cwdLabel}>
            {cwdLabel}
          </Text>
        ) : null}
      </View>

      {truncatedVisible ? (
        <View style={styles.noticeStrip} testID="remoteTerminal.truncatedBanner">
          <Text style={styles.noticeText}>{t('remoteTerminal.outputTruncated')}</Text>
        </View>
      ) : null}

      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        style={styles.body}
      >
        {phase === 'error' ? (
          <View style={styles.centerState} testID="remoteTerminal.errorState">
            <ErrorNotice accessibilityRole="alert" message={errorMessage}>
              <MainWindowActionButton
                action={{
                  label: t('remoteTerminal.retry'),
                  onPress: () => void connectOrReattach(Boolean(sessionIdRef.current)),
                  testID: 'remoteTerminal.retry',
                }}
                style={styles.retryButton}
              />
            </ErrorNotice>
          </View>
        ) : (
          <>
            {/* Terminal output surface */}
            <Pressable
              accessibilityLabel={t('remoteTerminal.outputArea')}
              onLayout={handleViewportLayout}
              onPress={() => inputRef.current?.focus()}
              style={styles.viewport}
              testID="remoteTerminal.viewport"
            >
              {phase === 'connecting' && snapshot.lines.length <= 1 && snapshot.lines[0]?.spans.length === 0 ? (
                <View style={styles.loadingState}>
                  <ActivityIndicator color={colors.textSecondary} />
                  <Text style={styles.loadingText}>{t('remoteTerminal.statusConnecting')}</Text>
                </View>
              ) : (
                <ScrollView
                  ref={scrollRef}
                  contentContainerStyle={styles.outputContent}
                  keyboardShouldPersistTaps="handled"
                  onContentSizeChange={() => {
                    if (autoFollowRef.current) {
                      scrollRef.current?.scrollToEnd({ animated: false });
                    }
                  }}
                  onScroll={(e) => {
                    const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
                    const nearBottom =
                      contentOffset.y + layoutMeasurement.height >= contentSize.height - 32;
                    if (nearBottom !== autoFollowRef.current) {
                      setAutoFollow(nearBottom);
                    }
                  }}
                  scrollEventThrottle={100}
                  style={styles.outputScroll}
                  testID="remoteTerminal.outputScroll"
                >
                  {snapshot.lines.map((line) => (
                    <Text key={line.id} selectable style={styles.terminalLine}>
                      {line.spans.length === 0 ? ' ' : line.spans.map((span, idx) => (
                        <Text
                          key={idx}
                          style={[
                            styles.terminalSpan,
                            {
                              color: span.inverse
                                ? colors.ctaText
                                : toneColor(span.tone, colors),
                              backgroundColor: span.inverse ? colors.cta : undefined,
                              fontWeight: span.bold ? fontWeight.bold : fontWeight.regular,
                              fontStyle: span.italic ? 'italic' : 'normal',
                              textDecorationLine: span.underline ? 'underline' : 'none',
                              opacity: span.dim ? 0.65 : 1,
                            },
                          ]}
                        >
                          {span.text}
                        </Text>
                      ))}
                    </Text>
                  ))}
                </ScrollView>
              )}

              {!autoFollow && phase === 'running' ? (
                <Pressable
                  accessibilityLabel={t('remoteTerminal.jumpToBottom')}
                  accessibilityRole="button"
                  onPress={() => {
                    setAutoFollow(true);
                    scrollRef.current?.scrollToEnd({ animated: true });
                  }}
                  style={({ pressed }) => [
                    styles.jumpButton,
                    pressed && mobileInteractionStyles.pressed,
                  ]}
                  testID="remoteTerminal.jumpToBottom"
                >
                  <ArrowDown color={colors.ctaText} size={iconSize.xs} strokeWidth={iconStroke.bold} />
                  <Text style={styles.jumpButtonText}>{t('remoteTerminal.jumpToBottom')}</Text>
                </Pressable>
              ) : null}
            </Pressable>

            {/* Exited / Disconnected action banner */}
            {phase === 'exited' ? (
              <View style={styles.actionBanner} testID="remoteTerminal.exitedBanner">
                <Text style={styles.actionBannerText}>{statusText}</Text>
                <Pressable
                  accessibilityRole="button"
                  disabled={restarting}
                  onPress={() => void handleRestart()}
                  style={({ pressed }) => [
                    styles.bannerButton,
                    pressed && mobileInteractionStyles.pressed,
                  ]}
                  testID="remoteTerminal.restart"
                >
                  <RotateCw color={colors.ctaText} size={iconSize.xs} strokeWidth={iconStroke.regular} />
                  <Text style={styles.bannerButtonText}>{t('remoteTerminal.restart')}</Text>
                </Pressable>
              </View>
            ) : phase === 'disconnected' ? (
              <View style={styles.actionBanner} testID="remoteTerminal.disconnectedBanner">
                <Text style={styles.actionBannerText}>{statusText}</Text>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void connectOrReattach(Boolean(sessionIdRef.current))}
                  style={({ pressed }) => [
                    styles.bannerButton,
                    pressed && mobileInteractionStyles.pressed,
                  ]}
                  testID="remoteTerminal.reconnect"
                >
                  <Power color={colors.ctaText} size={iconSize.xs} strokeWidth={iconStroke.regular} />
                  <Text style={styles.bannerButtonText}>{t('remoteTerminal.reconnect')}</Text>
                </Pressable>
              </View>
            ) : null}

            {/* Mobile shortcut key bar */}
            <View style={styles.shortcutBarWrap} testID="remoteTerminal.shortcutBar">
              <ScrollView
                contentContainerStyle={styles.shortcutBar}
                horizontal
                keyboardShouldPersistTaps="always"
                showsHorizontalScrollIndicator={false}
              >
                <Pressable
                  accessibilityLabel={t('remoteTerminal.keys.ctrl')}
                  accessibilityRole="button"
                  accessibilityState={{ selected: ctrlArmed }}
                  disabled={!inputEnabled}
                  onPress={() => {
                    setCtrlArmed((v) => !v);
                    inputRef.current?.focus();
                  }}
                  style={({ pressed }) => [
                    styles.shortcutKey,
                    ctrlArmed && styles.shortcutKeyActive,
                    !inputEnabled && styles.shortcutKeyDisabled,
                    pressed && mobileInteractionStyles.pressed,
                  ]}
                  testID="remoteTerminal.key.ctrl"
                >
                  <Text
                    style={[
                      styles.shortcutKeyText,
                      ctrlArmed && styles.shortcutKeyTextActive,
                    ]}
                  >
                    Ctrl
                  </Text>
                </Pressable>

                <Pressable
                  accessibilityLabel={t('remoteTerminal.keys.secret')}
                  accessibilityRole="button"
                  accessibilityState={{ selected: secureInput }}
                  disabled={!inputEnabled}
                  onPress={() => {
                    setSecureInput((v) => !v);
                    inputRef.current?.focus();
                  }}
                  style={({ pressed }) => [
                    styles.shortcutKey,
                    secureInput && styles.shortcutKeyActive,
                    !inputEnabled && styles.shortcutKeyDisabled,
                    pressed && mobileInteractionStyles.pressed,
                  ]}
                  testID="remoteTerminal.key.secret"
                >
                  <Lock
                    color={secureInput ? colors.ctaText : colors.textPrimary}
                    size={iconSize.xs}
                    strokeWidth={iconStroke.regular}
                  />
                  <Text
                    style={[
                      styles.shortcutKeyText,
                      secureInput && styles.shortcutKeyTextActive,
                    ]}
                  >
                    {t('remoteTerminal.keys.secret')}
                  </Text>
                </Pressable>

                <Pressable
                  accessibilityLabel={t('remoteTerminal.keys.ctrlC')}
                  accessibilityRole="button"
                  disabled={!inputEnabled}
                  onPress={() => sendShortcut(TERMINAL_SHORTCUT_SEQUENCES.ctrlC, 'clear-draft')}
                  style={({ pressed }) => [
                    styles.shortcutKey,
                    !inputEnabled && styles.shortcutKeyDisabled,
                    pressed && mobileInteractionStyles.pressed,
                  ]}
                  testID="remoteTerminal.key.ctrlC"
                >
                  <Text style={styles.shortcutKeyText}>Ctrl+C</Text>
                </Pressable>

                <Pressable
                  accessibilityLabel={t('remoteTerminal.keys.tab')}
                  accessibilityRole="button"
                  disabled={!inputEnabled}
                  onPress={() => sendShortcut(TERMINAL_SHORTCUT_SEQUENCES.tab, 'flush-draft')}
                  style={({ pressed }) => [
                    styles.shortcutKey,
                    !inputEnabled && styles.shortcutKeyDisabled,
                    pressed && mobileInteractionStyles.pressed,
                  ]}
                  testID="remoteTerminal.key.tab"
                >
                  <Text style={styles.shortcutKeyText}>Tab</Text>
                </Pressable>

                <Pressable
                  accessibilityLabel={t('remoteTerminal.keys.esc')}
                  accessibilityRole="button"
                  disabled={!inputEnabled}
                  onPress={() => sendShortcut(TERMINAL_SHORTCUT_SEQUENCES.esc, 'flush-draft')}
                  style={({ pressed }) => [
                    styles.shortcutKey,
                    !inputEnabled && styles.shortcutKeyDisabled,
                    pressed && mobileInteractionStyles.pressed,
                  ]}
                  testID="remoteTerminal.key.esc"
                >
                  <Text style={styles.shortcutKeyText}>Esc</Text>
                </Pressable>

                <Pressable
                  accessibilityLabel={t('remoteTerminal.keys.up')}
                  accessibilityRole="button"
                  disabled={!inputEnabled}
                  onPress={() => sendShortcut(TERMINAL_SHORTCUT_SEQUENCES.up, 'flush-draft')}
                  style={({ pressed }) => [
                    styles.shortcutIconKey,
                    !inputEnabled && styles.shortcutKeyDisabled,
                    pressed && mobileInteractionStyles.pressed,
                  ]}
                  testID="remoteTerminal.key.up"
                >
                  <ArrowUp color={colors.textPrimary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                </Pressable>

                <Pressable
                  accessibilityLabel={t('remoteTerminal.keys.down')}
                  accessibilityRole="button"
                  disabled={!inputEnabled}
                  onPress={() => sendShortcut(TERMINAL_SHORTCUT_SEQUENCES.down, 'flush-draft')}
                  style={({ pressed }) => [
                    styles.shortcutIconKey,
                    !inputEnabled && styles.shortcutKeyDisabled,
                    pressed && mobileInteractionStyles.pressed,
                  ]}
                  testID="remoteTerminal.key.down"
                >
                  <ArrowDown color={colors.textPrimary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                </Pressable>

                <Pressable
                  accessibilityLabel={t('remoteTerminal.keys.left')}
                  accessibilityRole="button"
                  disabled={!inputEnabled}
                  onPress={() => sendShortcut(TERMINAL_SHORTCUT_SEQUENCES.left, 'flush-draft')}
                  style={({ pressed }) => [
                    styles.shortcutIconKey,
                    !inputEnabled && styles.shortcutKeyDisabled,
                    pressed && mobileInteractionStyles.pressed,
                  ]}
                  testID="remoteTerminal.key.left"
                >
                  <ArrowLeft color={colors.textPrimary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                </Pressable>

                <Pressable
                  accessibilityLabel={t('remoteTerminal.keys.right')}
                  accessibilityRole="button"
                  disabled={!inputEnabled}
                  onPress={() => sendShortcut(TERMINAL_SHORTCUT_SEQUENCES.right, 'flush-draft')}
                  style={({ pressed }) => [
                    styles.shortcutIconKey,
                    !inputEnabled && styles.shortcutKeyDisabled,
                    pressed && mobileInteractionStyles.pressed,
                  ]}
                  testID="remoteTerminal.key.right"
                >
                  <ArrowRight color={colors.textPrimary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                </Pressable>

                <Pressable
                  accessibilityLabel={t('remoteTerminal.keys.paste')}
                  accessibilityRole="button"
                  disabled={!inputEnabled}
                  onPress={() => void handlePaste()}
                  style={({ pressed }) => [
                    styles.shortcutKey,
                    !inputEnabled && styles.shortcutKeyDisabled,
                    pressed && mobileInteractionStyles.pressed,
                  ]}
                  testID="remoteTerminal.key.paste"
                >
                  <ClipboardPaste
                    color={colors.textPrimary}
                    size={iconSize.xs}
                    strokeWidth={iconStroke.regular}
                  />
                  <Text style={styles.shortcutKeyText}>{t('remoteTerminal.keys.paste')}</Text>
                </Pressable>

                <Pressable
                  accessibilityLabel={t('remoteTerminal.keys.clear')}
                  accessibilityRole="button"
                  onPress={handleClear}
                  style={({ pressed }) => [
                    styles.shortcutKey,
                    pressed && mobileInteractionStyles.pressed,
                  ]}
                  testID="remoteTerminal.key.clear"
                >
                  <Eraser
                    color={colors.textPrimary}
                    size={iconSize.xs}
                    strokeWidth={iconStroke.regular}
                  />
                  <Text style={styles.shortcutKeyText}>{t('remoteTerminal.keys.clear')}</Text>
                </Pressable>
              </ScrollView>
            </View>

            {/* Command / interactive input bar */}
            <View style={styles.inputBar}>
              <TextInput
                ref={inputRef}
                accessibilityLabel={t('remoteTerminal.inputPlaceholder')}
                autoCapitalize="none"
                autoComplete="off"
                autoCorrect={false}
                blurOnSubmit={false}
                editable={inputEnabled}
                onChangeText={handleDraftChange}
                onKeyPress={handleInputKeyPress}
                onSubmitEditing={handleSubmitDraft}
                placeholder={
                  secureInput
                    ? t('remoteTerminal.secretPlaceholder')
                    : ctrlArmed
                      ? t('remoteTerminal.ctrlArmedPlaceholder')
                      : t('remoteTerminal.inputPlaceholder')
                }
                placeholderTextColor={colors.textPlaceholder}
                returnKeyType="send"
                secureTextEntry={secureInput}
                spellCheck={false}
                style={styles.inputField}
                testID="remoteTerminal.input"
                textContentType="none"
                value={draft}
              />
              <Pressable
                accessibilityLabel={t('remoteTerminal.send')}
                accessibilityRole="button"
                disabled={!inputEnabled}
                hitSlop={4}
                onPress={handleSubmitDraft}
                style={({ pressed }) => [
                  styles.sendButton,
                  !inputEnabled && styles.shortcutKeyDisabled,
                  pressed && mobileInteractionStyles.pressed,
                ]}
                testID="remoteTerminal.send"
              >
                <CornerDownLeft
                  color={colors.ctaText}
                  size={iconSize.sm}
                  strokeWidth={iconStroke.bold}
                />
              </Pressable>
            </View>
          </>
        )}
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

function makeStyles(colors: ThemeColors) {
  return StyleSheet.create({
    screen: {
      flex: 1,
      backgroundColor: colors.surface,
    },
    statusStrip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.border,
      backgroundColor: colors.surfaceElevated,
    },
    statusDot: {
      width: 8,
      height: 8,
      borderRadius: radius.pill,
    },
    statusLabel: {
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
      color: colors.textTertiary,
    },
    cwdLabel: {
      flex: 1,
      textAlign: 'right',
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
      fontFamily: monoFont,
      color: colors.textTertiary,
    },
    noticeStrip: {
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
      backgroundColor: colors.surfaceChip,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.border,
    },
    noticeText: {
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
      color: colors.textSecondary,
    },
    body: {
      flex: 1,
    },
    centerState: {
      flex: 1,
      justifyContent: 'center',
      padding: spacing.lg,
    },
    retryButton: {
      marginTop: spacing.sm,
    },
    viewport: {
      flex: 1,
      backgroundColor: colors.chatCodeSurface,
      position: 'relative',
    },
    loadingState: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.sm,
    },
    loadingText: {
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
      color: colors.textSecondary,
    },
    outputScroll: {
      flex: 1,
    },
    outputContent: {
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.sm,
      flexGrow: 1,
    },
    terminalLine: {
      fontFamily: monoFont,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      color: colors.textPrimary,
    },
    terminalSpan: {
      fontFamily: monoFont,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
    },
    jumpButton: {
      position: 'absolute',
      right: spacing.md,
      bottom: spacing.md,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
      borderRadius: radius.pill,
      backgroundColor: colors.cta,
    },
    jumpButtonText: {
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
      color: colors.ctaText,
    },
    actionBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      backgroundColor: colors.surfaceElevated,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
    },
    actionBannerText: {
      flex: 1,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
      color: colors.textSecondary,
    },
    bannerButton: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
      minHeight: 36,
      borderRadius: radius.pill,
      backgroundColor: colors.cta,
    },
    bannerButtonText: {
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
      color: colors.ctaText,
    },
    shortcutBarWrap: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
      backgroundColor: colors.surfaceElevated,
    },
    shortcutBar: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
    },
    shortcutKey: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 4,
      minHeight: 36,
      minWidth: 44,
      paddingHorizontal: spacing.sm,
      borderRadius: radius.control,
      backgroundColor: colors.surfaceChip,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
    },
    shortcutIconKey: {
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: 36,
      minWidth: 40,
      borderRadius: radius.control,
      backgroundColor: colors.surfaceChip,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
    },
    shortcutKeyActive: {
      backgroundColor: colors.cta,
      borderColor: colors.cta,
    },
    shortcutKeyDisabled: {
      opacity: 0.45,
    },
    shortcutKeyText: {
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
      fontFamily: monoFont,
      color: colors.textPrimary,
    },
    shortcutKeyTextActive: {
      color: colors.ctaText,
    },
    inputBar: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
      backgroundColor: colors.surface,
    },
    inputField: {
      flex: 1,
      minHeight: 40,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
      borderRadius: radius.control,
      backgroundColor: colors.surfaceElevated,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.chatCodeBorder,
      fontFamily: monoFont,
      fontSize: typeScale.body,
      color: colors.textPrimary,
    },
    sendButton: {
      width: 40,
      height: 40,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.control,
      backgroundColor: colors.cta,
    },
  });
}
