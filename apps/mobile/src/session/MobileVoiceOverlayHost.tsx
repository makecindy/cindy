import { createContext, memo, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import {
  ActivityIndicator,
  AppState,
  BackHandler,
  PanResponder,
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
  setMobileVoiceOverlayZoneRects,
  subscribeMobileVoiceOverlay,
  type MobileVoiceOverlayState,
} from './mobileVoiceOverlayStore';

const WAVEFORM_BAR_COUNT = 25;
const FADE_HEIGHT = 120;
const ZONE_SIZE = 60;
const ARC_HEIGHT = 78;
const ROW_MAX_WIDTH = 520;
const BUBBLE_MAX_WIDTH = 640;
const BUBBLE_MAX_HEIGHT = 240;
const BUBBLE_MARGIN_HORIZONTAL = 16;
const PANEL_HEIGHT_ESTIMATE = 184;
const BUBBLE_MARGIN_BOTTOM = 6;
const BUBBLE_OVERLAP = 24;
const MINIMIZE_DISTANCE = 20;

const VoiceLevelContext = createContext(0);
type OverlaySurfaceProps = Omit<MobileVoiceOverlayState, 'level'>;

function resolveOverlayHint(state: OverlaySurfaceProps): string {
  if (state.tapMode) return state.strings.tapToSend;
  if (state.zone === 'cancel') return state.strings.releaseToCancel;
  if (state.zone === 'edit') return state.strings.releaseToEdit;
  return state.strings.releaseToSend;
}

export function MobileVoiceOverlayHost() {
  const state = useSyncExternalStore(
    subscribeMobileVoiceOverlay,
    getMobileVoiceOverlaySnapshot,
    getMobileVoiceOverlaySnapshot,
  );
  if (!state) return null;
  const { level, ...surface } = state;
  return (
    <VoiceLevelContext.Provider value={level}>
      <MobileVoiceOverlaySurface {...surface} />
    </VoiceLevelContext.Provider>
  );
}

const MobileVoiceOverlaySurface = memo(function MobileVoiceOverlaySurface(state: OverlaySurfaceProps) {
  const { colors, mode } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { height: windowHeight, width: windowWidth } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const fadeGradientId = `mobileVoiceOverlayFade-${useId().replace(/:/g, '')}`;
  const [panelHeight, setPanelHeight] = useState(PANEL_HEIGHT_ESTIMATE + insets.bottom);
  const scrollRef = useRef<ScrollViewInstance | null>(null);
  const cancelRef = useRef<ViewInstance | null>(null);
  const editRef = useRef<ViewInstance | null>(null);
  const panelHeightRef = useRef(panelHeight);
  panelHeightRef.current = panelHeight;
  const [bubbleHeight, setBubbleHeight] = useState(0);
  const bubbleFrameRef = useRef({ x: 0, y: 0, width: 0, height: 0 });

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
  const hint = resolveOverlayHint(state);

  const handleChoose = useCallback((action: 'send' | 'edit' | 'cancel' | 'minimize') => {
    if (!interactiveTap) return;
    playHaptic('selection');
    chooseMobileVoiceOverlayAction(state.sessionId, action);
  }, [interactiveTap, state.sessionId]);

  const minimize = useCallback(() => handleChoose('minimize'), [handleChoose]);

  const minimizeSwipe = useMemo(() => PanResponder.create({
    onMoveShouldSetPanResponderCapture: (_event, { dx, dy, x0, y0 }) => {
      if (!canMinimize || Math.hypot(dx, dy) < MINIMIZE_DISTANCE) return false;
      if (y0 >= windowHeight - panelHeightRef.current) return dy > Math.abs(dx);
      const frame = bubbleFrameRef.current;
      const scrollable = frame.height >= BUBBLE_MAX_HEIGHT;
      const onBubble = x0 >= frame.x && x0 <= frame.x + frame.width
        && y0 >= frame.y && y0 <= frame.y + frame.height;
      return !(scrollable && onBubble);
    },
    onPanResponderGrant: minimize,
  }), [canMinimize, minimize, windowHeight]);

  const handlePanelLayout = useCallback((event: LayoutChangeEvent) => {
    const next = Math.round(event.nativeEvent.layout.height);
    if (next > 0) setPanelHeight(next);
  }, []);

  const arcTotalHeight = ARC_HEIGHT + insets.bottom;
  const bubbleWidth = Math.min(Math.max(0, windowWidth - BUBBLE_MARGIN_HORIZONTAL * 2), BUBBLE_MAX_WIDTH);
  const solidHeight = panelHeight + (state.tapMode && state.minimizeSupported && !transcriptEmpty
    ? Math.max(0, bubbleHeight + BUBBLE_MARGIN_BOTTOM - BUBBLE_OVERLAP) : 0);
  const veilOpacity = mode === 'dark' ? 0.6 : 0.5;
  const listeningHint = transcriptEmpty
    ? `${state.phase === 'preparing' ? state.strings.preparing : state.strings.listening} ${hint}`
    : hint;

  return (
    <View
      accessibilityViewIsModal
      pointerEvents={state.tapMode ? 'auto' : 'none'}
      style={styles.root}
      testID="mobileVoiceOverlay.root"
    >
      <View pointerEvents="none" style={[styles.veil, { opacity: veilOpacity }]} />
      <View pointerEvents="none" style={[styles.fade, { bottom: solidHeight }]}>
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
      <View pointerEvents="none" style={[styles.panelBackground, { height: solidHeight }]} />
      <View {...minimizeSwipe.panHandlers} style={styles.content}>
        <Backdrop collapsible={Boolean(canMinimize)} onPress={minimize}>
          {canMinimize ? (
            <Pressable
              accessibilityLabel={state.strings.minimize}
              accessibilityRole="button"
              onPress={minimize}
              style={styles.minimize}
              testID="mobileVoiceOverlay.minimize"
            >
              <ChevronDown color={colors.textTertiary} opacity={0.6} size={iconSize.xl} strokeWidth={iconStroke.regular} />
            </Pressable>
          ) : null}
          {!transcriptEmpty ? (
            <View
              onLayout={(event) => {
                const { x, y, width, height } = event.nativeEvent.layout;
                bubbleFrameRef.current = { x, y, width, height };
                setBubbleHeight(Math.round(height));
              }}
              style={[styles.bubble, { width: bubbleWidth }, cancelling && styles.bubbleCancelling]}
              testID="mobileVoiceOverlay.bubble"
            >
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
            </View>
          ) : null}
        </Backdrop>

        <View onLayout={handlePanelLayout} testID="mobileVoiceOverlay.panel">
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
              <VoiceWaveform key={state.sessionId} color={state.zone === 'send' ? colors.textPrimary : colors.textTertiary} />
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
});

const VoiceWaveform = memo(function VoiceWaveform({ color }: { color: string }) {
  const level = useContext(VoiceLevelContext);
  const reduceMotion = useReduceMotionEnabled();
  const [samples, setSamples] = useState(() => Array.from({ length: WAVEFORM_BAR_COUNT }, () => 0.06));
  useEffect(() => {
    if (reduceMotion) return;
    setSamples(previous => [...previous.slice(1), level]);
  }, [reduceMotion, level]);
  return <WaveformBars color={color} samples={samples} uniformLevel={reduceMotion ? level : undefined} />;
});

const WaveformBars = memo(function WaveformBars({ color, samples, uniformLevel }: {
  color: string;
  samples: number[];
  uniformLevel: number | undefined;
}) {
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={styles.waveformRow}>
      {samples.map((sample, index) => (
        <View
          key={index}
          style={[
            styles.waveformBar,
            {
              backgroundColor: color,
              opacity: 0.35 + (0.65 * index) / (WAVEFORM_BAR_COUNT - 1),
              height: 4 + 24 * Math.max(0.06, Math.min(1, uniformLevel ?? sample)),
            },
          ]}
        />
      ))}
    </View>
  );
});

function Backdrop({ collapsible, onPress, children }: {
  collapsible: boolean;
  onPress(): void;
  children: ReactNode;
}) {
  const styles = useThemedStyles(makeStyles);
  return (
    <Pressable
      accessible={false}
      disabled={!collapsible}
      onPress={onPress}
      style={styles.backdrop}
      testID={collapsible ? 'mobileVoiceOverlay.minimizeBackdrop' : undefined}
    >
      {children}
    </Pressable>
  );
}

function makeStyles(colors: ThemeColors) {
  return StyleSheet.create({
    root: {
      ...StyleSheet.absoluteFill,
      zIndex: 9999,
      elevation: 100,
    },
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
    backdrop: {
      flex: 1,
      justifyContent: 'flex-end',
      minHeight: 80,
    },
    minimize: {
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: 44,
    },
    bubble: {
      alignSelf: 'center',
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      marginBottom: BUBBLE_MARGIN_BOTTOM,
      marginHorizontal: BUBBLE_MARGIN_HORIZONTAL,
      maxWidth: BUBBLE_MAX_WIDTH,
      overflow: 'hidden',
    },
    bubbleCancelling: {
      transform: [{ scale: 0.97 }],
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
