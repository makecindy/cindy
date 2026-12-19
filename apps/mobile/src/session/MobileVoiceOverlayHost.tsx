import { useCallback, useEffect, useLayoutEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  ActivityIndicator,
  AppState,
  BackHandler,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
  type ScrollViewInstance,
  type ViewInstance,
} from 'react-native';
import { ArrowUp, ChevronDown, Pencil, X } from 'lucide-react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { Defs, Ellipse, LinearGradient, Rect, Stop } from 'react-native-svg';
import { Text } from '@/components/AppText';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { playHaptic } from '@/platform/haptics';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, typeScale } from '@/theme/tokens';
import {
  chooseMobileVoiceOverlayAction,
  getMobileVoiceOverlaySnapshot,
  readMobileVoiceHistoryViewport,
  setMobileVoiceHistoryControls,
  setMobileVoiceOverlayZoneRects,
  subscribeMobileVoiceOverlay,
  type MobileVoiceOverlayState,
  type MobileVoiceOverlayRect,
} from './mobileVoiceOverlayStore';
import { voiceHistoryTouchShields } from './voiceHistoryTouchShields';

const COUNTDOWN_SECONDS = 10;
const WAVEFORM_BAR_COUNT = 25;
const FADE_HEIGHT = 120;
const ZONE_SIZE = 60;
const ARC_HEIGHT = 78;
const ROW_MAX_WIDTH = 520;
const BUBBLE_MAX_WIDTH = 640;
const BUBBLE_MAX_HEIGHT = 240;
const PANEL_HEIGHT_ESTIMATE = 184;

function resolveOverlayHint(state: MobileVoiceOverlayState, elapsedSeconds: number): string {
  const total = Math.max(1, Math.round(state.limitSeconds));
  const left = total - Math.floor(elapsedSeconds);
  if (state.tapMode) {
    if (state.held) {
      return state.strings.tapLimitReached.replace('{count}', String(total));
    }
    if (left <= COUNTDOWN_SECONDS && left > 0) {
      return state.strings.secondsLeft.replace('{count}', String(left));
    }
    return state.strings.tapToSend;
  }
  if (state.zone === 'cancel') return state.strings.releaseToCancel;
  if (state.zone === 'edit') return state.strings.releaseToEdit;
  if (left <= COUNTDOWN_SECONDS && left > 0) {
    return state.strings.secondsLeft.replace('{count}', String(left));
  }
  return state.strings.releaseToSend;
}

export function MobileVoiceOverlayHost() {
  const state = useSyncExternalStore(
    subscribeMobileVoiceOverlay,
    getMobileVoiceOverlaySnapshot,
    getMobileVoiceOverlaySnapshot,
  );
  if (!state) return null;
  return <MobileVoiceOverlaySurface state={state} />;
}

function MobileVoiceOverlaySurface({ state }: { state: MobileVoiceOverlayState }) {
  const { colors, mode } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const reduceMotion = useReduceMotionEnabled();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const fadeGradientId = `mobileVoiceOverlayFade-${useId().replace(/:/g, '')}`;
  const [panelHeight, setPanelHeight] = useState(PANEL_HEIGHT_ESTIMATE + insets.bottom);
  const [bubbleFrame, setBubbleFrame] = useState<{ run: string; height: number } | null>(null);
  const [rootFrame, setRootFrame] = useState<{ run: string; windowWidth: number; windowHeight: number; rect: MobileVoiceOverlayRect } | null>(null);
  const rootRef = useRef<ViewInstance | null>(null);
  const rootMeasureRevisionRef = useRef(0);
  const controlsMeasureRevisionRef = useRef(0);
  const bubbleMeasureRef = useRef<ViewInstance | null>(null);
  const panelMeasureRef = useRef<ViewInstance | null>(null);
  const readHistoryViewport = useCallback(() => readMobileVoiceHistoryViewport(state.sessionId), [state.sessionId]);
  const historyViewport = useSyncExternalStore(subscribeMobileVoiceOverlay, readHistoryViewport, readHistoryViewport);
  const measureRootFrame = useCallback(() => {
    const revision = ++rootMeasureRevisionRef.current;
    rootRef.current?.measureInWindow((x, y, width, height) => {
      if (rootMeasureRevisionRef.current !== revision) return;
      setRootFrame({ run: state.sessionId, windowWidth, windowHeight, rect: { x, y, width, height } });
    });
  }, [state.sessionId, windowWidth, windowHeight]);
  useEffect(() => {
    if (!state.historyScope) return;
    const frame = requestAnimationFrame(measureRootFrame);
    return () => { cancelAnimationFrame(frame); ++rootMeasureRevisionRef.current; };
  }, [measureRootFrame, state.historyScope]);
  const [elapsedSeconds, setElapsedSeconds] = useState(() => (Date.now() - state.startedAt) / 1000);
  const [waveSamples, setWaveSamples] = useState<number[]>(
    () => Array.from({ length: WAVEFORM_BAR_COUNT }, () => 0.06),
  );
  const scrollRef = useRef<ScrollViewInstance | null>(null);
  const cancelRef = useRef<ViewInstance | null>(null);
  const editRef = useRef<ViewInstance | null>(null);

  const measureZones = useCallback(() => {
    cancelRef.current?.measureInWindow((x, y, width, height) => {
      if (width > 0 && height > 0) {
        setMobileVoiceOverlayZoneRects({ cancel: { x, y, width, height } });
      }
    });
    editRef.current?.measureInWindow((x, y, width, height) => {
      if (width > 0 && height > 0) {
        setMobileVoiceOverlayZoneRects({ edit: { x, y, width, height } });
      }
    });
  }, []);

  useEffect(() => {
    const frame = requestAnimationFrame(measureZones);
    return () => cancelAnimationFrame(frame);
  }, [measureZones, state.sessionId, windowWidth]);

  useEffect(() => {
    setWaveSamples(Array.from({ length: WAVEFORM_BAR_COUNT }, () => 0.06));
  }, [state.sessionId]);

  useEffect(() => {
    if (reduceMotion) return;
    setWaveSamples((previous) => [...previous.slice(1), Math.max(0.06, Math.min(1, state.level))]);
  }, [reduceMotion, state.level]);

  useEffect(() => {
    if (state.closing || state.held) return undefined;
    const timer = setInterval(() => {
      const nextElapsed = Math.min(
        (Date.now() - state.startedAt) / 1000,
        state.limitSeconds,
      );
      setElapsedSeconds(nextElapsed);
      if (nextElapsed >= state.limitSeconds) {
        clearInterval(timer);
        if (state.tapMode) {
          chooseMobileVoiceOverlayAction(state.sessionId, 'limitReached');
        } else {
          chooseMobileVoiceOverlayAction(state.sessionId, state.zone);
        }
      }
    }, 250);
    return () => clearInterval(timer);
  }, [state.closing, state.held, state.limitSeconds, state.sessionId, state.startedAt, state.tapMode, state.zone]);

  useEffect(() => {
    const appSub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'background') {
        chooseMobileVoiceOverlayAction(state.sessionId, 'interrupted');
      }
    });
    const backSub = BackHandler.addEventListener('hardwareBackPress', () => {
      chooseMobileVoiceOverlayAction(state.sessionId, 'cancel');
      return true;
    });
    return () => {
      appSub.remove();
      backSub.remove();
    };
  }, [state.sessionId]);

  const transcriptEmpty = state.settled.length === 0 && state.pending.length === 0;
  const cancelling = state.zone === 'cancel';
  const interactiveTap = state.tapMode && !state.closing;
  const canMinimize = interactiveTap && state.minimizeSupported;
  const hint = useMemo(
    () => resolveOverlayHint(state, elapsedSeconds),
    [elapsedSeconds, state],
  );

  const handleChoose = useCallback((action: 'send' | 'edit' | 'cancel' | 'minimize') => {
    if (!interactiveTap) return;
    playHaptic('selection');
    chooseMobileVoiceOverlayAction(state.sessionId, action);
  }, [interactiveTap, state.sessionId]);

  const handlePanelLayout = useCallback((event: LayoutChangeEvent) => {
    const next = Math.round(event.nativeEvent.layout.height);
    if (next > 0) setPanelHeight(next);
  }, []);

  const showBubble = !transcriptEmpty || state.phase === 'preparing';
  const historyScope = state.historyScope;
  const historyRun = state.sessionId;
  const measureHistoryControls = useCallback(() => {
    if (!historyScope || rootFrame?.run !== historyRun
      || rootFrame.windowWidth !== windowWidth || rootFrame.windowHeight !== windowHeight) return;
    const target = showBubble ? bubbleMeasureRef.current : panelMeasureRef.current;
    const revision = ++controlsMeasureRevisionRef.current;
    target?.measureInWindow((_x, y, width, height) => {
      if (revision !== controlsMeasureRevisionRef.current || !(width > 0 && height > 0) || !Number.isFinite(y)) return;
      setMobileVoiceHistoryControls(historyScope, historyRun, {
        frame: rootFrame.rect,
        height: rootFrame.rect.y + rootFrame.rect.height - y,
        windowWidth, windowHeight,
      });
    });
  }, [historyScope, historyRun, rootFrame, showBubble, windowWidth, windowHeight]);
  useLayoutEffect(() => {
    if (!historyScope) return;
    // Request fresh positions even if a fixed-height child emits no new layout event.
    const frame = requestAnimationFrame(measureHistoryControls);
    return () => { cancelAnimationFrame(frame); ++controlsMeasureRevisionRef.current; };
  }, [historyScope, measureHistoryControls]);
  const heightAbovePanel = showBubble ? (bubbleFrame?.run === state.sessionId ? bubbleFrame.height + 6 : null) : 0;
  const historyShields = heightAbovePanel !== null && rootFrame?.run === state.sessionId
    && rootFrame.windowWidth === windowWidth && rootFrame.windowHeight === windowHeight
    ? voiceHistoryTouchShields(rootFrame.rect, historyViewport, windowWidth, windowHeight, panelHeight + heightAbovePanel)
    : null;
  const arcTotalHeight = ARC_HEIGHT + insets.bottom;
  const veilOpacity = mode === 'dark' ? 0.6 : 0.5;
  const listeningHint = transcriptEmpty && state.phase !== 'preparing'
    ? `${state.strings.listening} ${hint}`
    : hint;

  return (
    <View
      accessibilityViewIsModal
      collapsable={false}
      ref={rootRef}
      onLayout={state.historyScope ? measureRootFrame : undefined}
      pointerEvents={state.tapMode ? historyShields ? 'box-none' : 'auto' : 'none'}
      style={styles.root}
      testID="mobileVoiceOverlay.root"
    >
      <View pointerEvents="none" style={[styles.veil, { opacity: veilOpacity }]} />
      <View pointerEvents="none" style={[styles.fade, { bottom: panelHeight }]}>
        <Svg height={FADE_HEIGHT} width="100%">
          <Defs>
            <LinearGradient id={fadeGradientId} x1="0" x2="0" y1="0" y2="1">
              <Stop offset="0" stopColor={colors.surface} stopOpacity={0} />
              <Stop offset="0.4" stopColor={colors.surface} stopOpacity={0.35} />
              <Stop offset="0.75" stopColor={colors.surface} stopOpacity={0.8} />
              <Stop offset="1" stopColor={colors.surface} stopOpacity={1} />
            </LinearGradient>
          </Defs>
          <Rect fill={`url(#${fadeGradientId})`} height={FADE_HEIGHT} width="100%" x={0} y={0} />
        </Svg>
      </View>
      <View pointerEvents="none" style={[styles.panelBackground, { height: panelHeight }]} />
      {historyShields?.map(({ x, y, width, height }) => (
        <View key={`${x}:${y}:${width}:${height}`} pointerEvents="auto" collapsable={false}
          importantForAccessibility="no-hide-descendants" style={[styles.scrollShield, { left: x, top: y, width, height }]} />
      ))}
      <View pointerEvents={historyShields ? 'box-none' : undefined} style={styles.content}>
        {canMinimize && !historyShields ? (
          <Pressable
            accessible={false}
            onPress={() => handleChoose('minimize')}
            style={styles.spacer}
            testID="mobileVoiceOverlay.minimizeBackdrop"
          />
        ) : <View pointerEvents={historyShields ? 'none' : undefined} style={styles.spacer} />}
        {canMinimize ? (
          <View pointerEvents={historyShields ? 'box-none' : undefined} style={styles.minimizeRow}>
            {!historyShields ? (
              <Pressable
                accessible={false}
                onPress={() => handleChoose('minimize')}
                style={StyleSheet.absoluteFill}
              />
            ) : null}
            <Pressable
              accessibilityRole="button"
              onPress={() => handleChoose('minimize')}
              style={styles.minimize}
              testID="mobileVoiceOverlay.minimize"
            >
              <ChevronDown color={colors.textPrimary} size={iconSize.sm} />
              <Text style={styles.minimizeLabel}>{state.strings.minimize}</Text>
            </Pressable>
          </View>
        ) : null}
        {showBubble ? (
          <View
            style={[
              styles.bubble,
              transcriptEmpty ? styles.bubbleCompact : styles.bubbleExpanded,
              cancelling && styles.bubbleCancelling,
            ]}
            ref={historyScope ? bubbleMeasureRef : undefined}
            collapsable={historyScope ? false : undefined}
            onLayout={historyScope ? event => {
              setBubbleFrame({ run: historyRun, height: event.nativeEvent.layout.height });
              measureHistoryControls();
            } : undefined}
            testID="mobileVoiceOverlay.bubble"
          >
            {transcriptEmpty ? (
              <View style={styles.preparingRow}>
                <ActivityIndicator color={colors.textSecondary} size="small" />
                <Text style={styles.preparingText}>{state.strings.preparing}</Text>
              </View>
            ) : (
              <View style={[styles.transcriptWrap, cancelling && styles.transcriptCancelling]}>
                <ScrollView
                  ref={scrollRef}
                  onContentSizeChange={() => {
                    scrollRef.current?.scrollToEnd({ animated: false });
                  }}
                  showsVerticalScrollIndicator={false}
                  style={styles.transcriptScroll}
                >
                  <Text style={styles.transcriptText} testID="mobileVoiceOverlay.text">
                    <Text style={styles.transcriptSettled}>{state.settled}</Text>
                    <Text style={styles.transcriptPending}>{state.pending}</Text>
                  </Text>
                </ScrollView>
                {state.closing && !cancelling ? (
                  <View pointerEvents="none" style={styles.closingSpinner}>
                    <ActivityIndicator color={colors.textSecondary} size="small" />
                  </View>
                ) : null}
              </View>
            )}
          </View>
        ) : null}

        <View
          ref={historyScope ? panelMeasureRef : undefined}
          collapsable={historyScope ? false : undefined}
          onLayout={historyScope ? event => {
            handlePanelLayout(event);
            if (!showBubble) measureHistoryControls();
          } : handlePanelLayout}
          testID="mobileVoiceOverlay.panel"
        >
          <View style={styles.zoneRow}>
            <View ref={cancelRef} collapsable={false} onLayout={measureZones}>
              <Pressable
                accessibilityLabel={state.strings.cancel}
                accessibilityRole="button"
                disabled={!interactiveTap}
                onPress={() => handleChoose('cancel')}
                style={styles.zoneItem}
                testID="mobileVoiceOverlay.cancel"
              >
                <View
                  style={[
                    styles.zoneCircle,
                    state.zone === 'cancel' && styles.zoneCircleActive,
                  ]}
                >
                  <X
                    color={state.zone === 'cancel' ? colors.ctaText : colors.textPrimary}
                    size={iconSize.xl}
                    strokeWidth={iconStroke.medium}
                  />
                </View>
                <Text
                  style={[
                    styles.zoneLabel,
                    state.zone === 'cancel' && styles.zoneLabelActive,
                  ]}
                >
                  {state.strings.cancel}
                </Text>
              </Pressable>
            </View>

            <View style={styles.hintSlot}>
              <Text
                accessibilityLabel={listeningHint}
                numberOfLines={2}
                style={[styles.hintText, state.zone !== 'send' && styles.hintTextActive]}
                testID="mobileVoiceOverlay.hint"
              >
                {hint}
              </Text>
            </View>

            <View ref={editRef} collapsable={false} onLayout={measureZones}>
              <Pressable
                accessibilityLabel={state.strings.edit}
                accessibilityRole="button"
                disabled={!interactiveTap}
                onPress={() => handleChoose('edit')}
                style={styles.zoneItem}
                testID="mobileVoiceOverlay.edit"
              >
                <View
                  style={[
                    styles.zoneCircle,
                    state.zone === 'edit' && styles.zoneCircleActive,
                  ]}
                >
                  <Pencil
                    color={state.zone === 'edit' ? colors.ctaText : colors.textPrimary}
                    size={iconSize.xl}
                    strokeWidth={iconStroke.medium}
                  />
                </View>
                <Text
                  style={[
                    styles.zoneLabel,
                    state.zone === 'edit' && styles.zoneLabelActive,
                  ]}
                >
                  {state.strings.edit}
                </Text>
              </Pressable>
            </View>
          </View>

          <Pressable
            accessibilityLabel={state.tapMode ? state.strings.send : state.strings.releaseToSend}
            accessibilityRole="button"
            disabled={!interactiveTap}
            onPress={() => handleChoose('send')}
            style={[styles.sendArcHit, { height: arcTotalHeight }]}
            testID="mobileVoiceOverlay.send"
          >
            <View pointerEvents="none" style={StyleSheet.absoluteFill}>
              <Svg height={arcTotalHeight} width={windowWidth}>
                <Ellipse
                  cx={windowWidth / 2}
                  cy={arcTotalHeight * 1.1}
                  fill={colors.surfaceElevated}
                  opacity={state.zone === 'send' ? 1 : 0.6}
                  rx={windowWidth * 0.9}
                  ry={arcTotalHeight * 1.1}
                  stroke={colors.border}
                  strokeWidth={StyleSheet.hairlineWidth}
                />
              </Svg>
            </View>
            <View pointerEvents="none" style={styles.sendArcContent}>
              {(!state.tapMode || !state.held) ? (
                <View style={styles.waveformRow}>
                  {waveSamples.map((sample, index) => {
                    const value = reduceMotion ? state.level : sample;
                    const ratio = 0.35 + (0.65 * index) / (WAVEFORM_BAR_COUNT - 1);
                    return (
                      <View
                        key={index}
                        style={[
                          styles.waveformBar,
                          {
                            backgroundColor: state.zone === 'send' ? colors.textPrimary : colors.textTertiary,
                            opacity: ratio,
                            height: 4 + 24 * Math.max(0.06, Math.min(1, value)),
                          },
                        ]}
                      />
                    );
                  })}
                </View>
              ) : null}
              {state.tapMode ? (
                <View style={styles.tapSendLabelRow}>
                  <ArrowUp color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.bold} />
                  <Text style={styles.tapSendLabel}>{state.strings.send}</Text>
                </View>
              ) : null}
            </View>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

function makeStyles(colors: ThemeColors) {
  return StyleSheet.create({
    root: {
      ...StyleSheet.absoluteFill,
      zIndex: 9999,
      elevation: 100,
    },
    scrollShield: { position: 'absolute' },
    veil: {
      ...StyleSheet.absoluteFill,
      backgroundColor: colors.surface,
    },
    fade: {
      height: FADE_HEIGHT,
      left: 0,
      position: 'absolute',
      right: 0,
    },
    panelBackground: {
      backgroundColor: colors.surface,
      bottom: 0,
      left: 0,
      position: 'absolute',
      right: 0,
    },
    content: {
      flex: 1,
      justifyContent: 'flex-end',
    },
    spacer: {
      flex: 1,
      minHeight: 80,
    },
    minimizeRow: {
      alignItems: 'center',
      alignSelf: 'stretch',
      position: 'relative',
    },
    minimize: {
      alignItems: 'center',
      alignSelf: 'center',
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.pill,
      borderWidth: 0.5,
      boxShadow: [{ offsetX: 0, offsetY: 6, blurRadius: 18, color: colors.voiceOverlayShadow }],
      flexDirection: 'row',
      gap: 4,
      marginBottom: 10,
      minHeight: 34,
      paddingHorizontal: 12,
    },
    minimizeLabel: {
      color: colors.textPrimary,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.caption,
    },
    bubble: {
      alignSelf: 'center',
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      marginBottom: 6,
      marginHorizontal: 16,
      maxWidth: BUBBLE_MAX_WIDTH,
      overflow: 'hidden',
    },
    bubbleCompact: {
      minWidth: 96,
    },
    bubbleExpanded: {
      alignSelf: 'stretch',
    },
    bubbleCancelling: {
      transform: [{ scale: 0.97 }],
    },
    preparingRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: 10,
      paddingHorizontal: 20,
      paddingVertical: 16,
    },
    preparingText: {
      color: colors.textSecondary,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
    },
    transcriptWrap: {
      maxHeight: BUBBLE_MAX_HEIGHT,
      position: 'relative',
    },
    transcriptCancelling: {
      opacity: 0.4,
    },
    transcriptScroll: {
      maxHeight: BUBBLE_MAX_HEIGHT,
    },
    transcriptText: {
      fontSize: typeScale.subtitle,
      lineHeight: lineHeight.subtitle,
      paddingHorizontal: 20,
      paddingVertical: 16,
    },
    transcriptSettled: {
      color: colors.textPrimary,
    },
    transcriptPending: {
      color: colors.textTertiary,
    },
    closingSpinner: {
      bottom: 10,
      position: 'absolute',
      right: 10,
    },
    zoneRow: {
      alignItems: 'flex-start',
      alignSelf: 'center',
      flexDirection: 'row',
      gap: 8,
      maxWidth: ROW_MAX_WIDTH,
      paddingBottom: 10,
      paddingHorizontal: 28,
      paddingTop: 12,
      width: '100%',
    },
    zoneItem: {
      alignItems: 'center',
      gap: 6,
    },
    zoneCircle: {
      alignItems: 'center',
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      height: ZONE_SIZE,
      justifyContent: 'center',
      width: ZONE_SIZE,
    },
    zoneCircleActive: {
      backgroundColor: colors.cta,
      borderWidth: 0,
      transform: [{ scale: 1.12 }],
    },
    zoneLabel: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    zoneLabelActive: {
      color: colors.textPrimary,
    },
    hintSlot: {
      alignItems: 'center',
      flex: 1,
      justifyContent: 'center',
      minHeight: ZONE_SIZE,
    },
    hintText: {
      color: colors.textSecondary,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.medium,
      fontVariant: ['tabular-nums'],
      textAlign: 'center',
    },
    hintTextActive: {
      color: colors.textPrimary,
    },
    sendArcHit: {
      overflow: 'hidden',
      position: 'relative',
      width: '100%',
    },
    sendArcContent: {
      alignItems: 'center',
      gap: 8,
      height: ARC_HEIGHT,
      justifyContent: 'center',
      width: '100%',
    },
    waveformRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: 3,
      height: 28,
      justifyContent: 'center',
    },
    waveformBar: {
      borderRadius: radius.pill,
      width: 3,
    },
    tapSendLabelRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: 6,
    },
    tapSendLabel: {
      color: colors.textPrimary,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.semibold,
    },
  });
}
