import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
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
import { ArrowUp, Pencil, X } from 'lucide-react-native';
import { Text } from '@/components/AppText';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { playHaptic } from '@/platform/haptics';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, typeScale } from '@/theme/tokens';
import {
  beginMobileVoiceOverlayZoneMeasurement,
  chooseMobileVoiceOverlayAction,
  commitMobileVoiceOverlayZoneMeasurement,
  getMobileVoiceOverlaySnapshot,
  releaseMobileVoiceOverlayPointer,
  subscribeMobileVoiceOverlay,
  type MobileVoiceOverlayRect,
  type MobileVoiceOverlayState,
} from './mobileVoiceOverlayStore';

const COUNTDOWN_SECONDS = 10;
const LEVEL_WEIGHTS = [0.45, 0.75, 1, 0.75, 0.45];
const WAVEFORM_BAR_COUNT = 25;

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
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const reduceMotion = useReduceMotionEnabled();
  const { width: windowWidth } = useWindowDimensions();
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [waveSamples, setWaveSamples] = useState<number[]>(
    () => Array.from({ length: WAVEFORM_BAR_COUNT }, () => 0.06),
  );
  const scrollRef = useRef<ScrollViewInstance | null>(null);
  const cancelRef = useRef<ViewInstance | null>(null);
  const editRef = useRef<ViewInstance | null>(null);

  const rootFrameRef = useRef<{
    instanceId: number;
    hasPositiveFrame: boolean;
    rect: MobileVoiceOverlayRect | null;
  } | null>(null);
  const { geometryInstanceId } = state;

  const measureZones = useCallback((rootChanged = false) => {
    const root = rootFrameRef.current;
    if (root?.instanceId === geometryInstanceId && !root.rect) return;
    const measurement = beginMobileVoiceOverlayZoneMeasurement(geometryInstanceId, rootChanged);
    if (measurement === null) return;
    let cancel: MobileVoiceOverlayRect | undefined;
    let edit: MobileVoiceOverlayRect | undefined;
    const commit = () => {
      if (cancel && edit) commitMobileVoiceOverlayZoneMeasurement(geometryInstanceId, measurement, { cancel, edit });
    };
    cancelRef.current?.measureInWindow((x, y, width, height) => {
      cancel = { x, y, width, height };
      commit();
    });
    editRef.current?.measureInWindow((x, y, width, height) => {
      edit = { x, y, width, height };
      commit();
    });
  }, [geometryInstanceId]);

  const measureCurrentZones = useCallback(() => measureZones(), [measureZones]);
  const handleRootLayout = useCallback((event: LayoutChangeEvent) => {
    const { x, y, width, height } = event.nativeEvent.layout;
    const previous = rootFrameRef.current?.instanceId === geometryInstanceId ? rootFrameRef.current : null;
    if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) {
      if (previous && !previous.rect) return;
      const hadPositiveFrame = previous?.hasPositiveFrame === true;
      rootFrameRef.current = { instanceId: geometryInstanceId, hasPositiveFrame: hadPositiveFrame, rect: null };
      beginMobileVoiceOverlayZoneMeasurement(geometryInstanceId, hadPositiveFrame);
      return;
    }
    const rect = { x, y, width, height };
    const last = previous?.rect;
    const rootChanged = previous?.hasPositiveFrame === true
      && (!last || last.x !== x || last.y !== y || last.width !== width || last.height !== height);
    rootFrameRef.current = { instanceId: geometryInstanceId, hasPositiveFrame: true, rect };
    measureZones(rootChanged);
  }, [geometryInstanceId, measureZones]);

  useEffect(() => {
    const frame = requestAnimationFrame(measureCurrentZones);
    return () => cancelAnimationFrame(frame);
  }, [measureCurrentZones, windowWidth]);

  useEffect(() => {
    setElapsedSeconds(0);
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
          releaseMobileVoiceOverlayPointer(state.sessionId);
        }
      }
    }, 250);
    return () => clearInterval(timer);
  }, [state.closing, state.held, state.limitSeconds, state.sessionId, state.startedAt, state.tapMode]);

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
  const hint = useMemo(
    () => resolveOverlayHint(state, elapsedSeconds),
    [elapsedSeconds, state],
  );

  const handleChoose = useCallback((action: 'send' | 'edit' | 'cancel') => {
    if (!interactiveTap) return;
    playHaptic('selection');
    chooseMobileVoiceOverlayAction(state.sessionId, action);
  }, [interactiveTap, state.sessionId]);

  const domeWidth = Math.max(windowWidth * 1.8, 540);
  const domeLeft = (windowWidth - domeWidth) / 2;

  return (
    <View
      accessibilityViewIsModal
      onLayout={handleRootLayout}
      pointerEvents={state.tapMode ? 'auto' : 'none'}
      style={styles.root}
      testID="mobileVoiceOverlay.root"
    >
      <View pointerEvents="none" style={styles.backdrop} />
      <View style={styles.content}>
        <View style={styles.spacer} />
        <View
          style={[
            styles.bubble,
            transcriptEmpty ? styles.bubbleCompact : styles.bubbleExpanded,
            cancelling && styles.bubbleCancelling,
          ]}
          testID="mobileVoiceOverlay.bubble"
        >
          {state.phase === 'preparing' && transcriptEmpty ? (
            <View style={styles.preparingRow}>
              <ActivityIndicator color={colors.textSecondary} size="small" />
              <Text style={styles.preparingText}>{state.strings.preparing}</Text>
            </View>
          ) : transcriptEmpty ? (
            <View style={styles.levelBarsRow}>
              {LEVEL_WEIGHTS.map((weight, index) => (
                <View
                  key={index}
                  style={[
                    styles.levelBar,
                    {
                      height: 6 + 18 * weight * Math.max(0.08, Math.min(1, state.level)),
                    },
                  ]}
                />
              ))}
            </View>
          ) : (
            <View style={styles.transcriptWrap}>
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

        <Text style={styles.hintText} testID="mobileVoiceOverlay.hint">
          {hint}
        </Text>

        <View style={styles.zoneRow}>
          <View ref={cancelRef} collapsable={false} onLayout={measureCurrentZones}>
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
                  size={iconSize.xxl}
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

          <View ref={editRef} collapsable={false} onLayout={measureCurrentZones}>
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
                  size={iconSize.xxl}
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
          style={styles.sendArcHit}
          testID="mobileVoiceOverlay.send"
        >
          <View
            pointerEvents="none"
            style={[
              styles.sendArcDome,
              {
                width: domeWidth,
                left: domeLeft,
                borderRadius: domeWidth / 2,
              },
              state.zone !== 'send' && styles.sendArcDomeDimmed,
            ]}
          />
          <View
            pointerEvents="none"
            style={[
              styles.sendArcContent,
              state.tapMode && !state.held ? styles.sendArcContentTapWave : styles.sendArcContentCentered,
            ]}
          >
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
  );
}

function makeStyles(colors: ThemeColors) {
  return StyleSheet.create({
    root: {
      ...StyleSheet.absoluteFill,
      zIndex: 9999,
      elevation: 100,
    },
    backdrop: {
      ...StyleSheet.absoluteFill,
      backgroundColor: colors.surface,
      opacity: 0.92,
    },
    content: {
      flex: 1,
      justifyContent: 'flex-end',
    },
    spacer: {
      flex: 1,
      minHeight: 80,
    },
    bubble: {
      alignSelf: 'center',
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      marginHorizontal: 24,
      overflow: 'hidden',
    },
    bubbleCompact: {
      minWidth: 96,
    },
    bubbleExpanded: {
      alignSelf: 'stretch',
    },
    bubbleCancelling: {
      opacity: 0.4,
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
    levelBarsRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: 4,
      height: 62,
      justifyContent: 'center',
      paddingHorizontal: 26,
      paddingVertical: 18,
    },
    levelBar: {
      backgroundColor: colors.textPrimary,
      borderRadius: radius.pill,
      width: 4,
    },
    transcriptWrap: {
      maxHeight: 260,
      position: 'relative',
    },
    transcriptScroll: {
      maxHeight: 260,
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
    hintText: {
      color: colors.textSecondary,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.medium,
      marginTop: 16,
      textAlign: 'center',
    },
    zoneRow: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      paddingBottom: 24,
      paddingHorizontal: 40,
      paddingTop: 34,
    },
    zoneItem: {
      alignItems: 'center',
      gap: 10,
    },
    zoneCircle: {
      alignItems: 'center',
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      height: 72,
      justifyContent: 'center',
      width: 72,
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
    sendArcHit: {
      height: 140,
      overflow: 'hidden',
      position: 'relative',
      width: '100%',
    },
    sendArcDome: {
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderWidth: StyleSheet.hairlineWidth,
      height: 308,
      position: 'absolute',
      top: 0,
    },
    sendArcDomeDimmed: {
      opacity: 0.6,
    },
    sendArcContent: {
      alignItems: 'center',
      gap: 10,
      width: '100%',
    },
    sendArcContentTapWave: {
      paddingTop: 34,
    },
    sendArcContentCentered: {
      paddingTop: 50,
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
