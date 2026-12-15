import { useIsFocused } from 'expo-router';
import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type ComponentRef, type Ref, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Animated, Easing, Platform, StyleSheet, View } from 'react-native';
import Reanimated, {
  cancelAnimation, Easing as MotionEasing, getRelativeCoords, measure, useAnimatedRef, useAnimatedStyle,
  useSharedValue, withSpring, withTiming, type AnimatedRef, type SharedValue,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { Gesture } from '@/platform/gestureHandler';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';
import { useTheme } from '@/theme';
import { useChatSnowActive } from '@/theme/chatSnowPreference';
import {
  ChatWinterCatArt,
  hitsWinterCatChest,
  hitsWinterCatFace,
  winterCatFacePoint,
  winterCatPerchHeight,
  winterCatSize,
  type WinterCatExpression,
  type WinterCatGaze,
} from './ChatWinterCatArt';

type Point = { x: number; y: number };
export type ChatWinterCatHandle = {
  lookAtCaret: (point: Point, typing: boolean) => void;
  pet: (face?: Point) => void;
  brush: () => void;
  wake: () => void;
  listen: () => void;
};

const center: WinterCatGaze = { x: 0, y: 0, turn: 0 };
const time = (value: Animated.Value, toValue: number, duration: number, easing = Easing.inOut(Easing.ease)) =>
  Animated.timing(value, { toValue, duration, easing, useNativeDriver: true, isInteraction: false });

export function useChatWinterCatVisible() {
  const snow = useChatSnowActive();
  const focused = useIsFocused();
  return Platform.OS === 'ios' && snow && focused;
}

type WinterCatAnchor = AnimatedRef<ComponentRef<typeof View>>;

type WinterCatMotion = {
  doze: SharedValue<number>;
  carryX: SharedValue<number>;
  carryY: SharedValue<number>;
  carryTilt: SharedValue<number>;
};

export function useChatWinterCatGestures(visible: boolean, ref: RefObject<ChatWinterCatHandle | null>) {
  const anchor = useAnimatedRef<ComponentRef<typeof View>>();
  const snowAnchor = useAnimatedRef<ComponentRef<typeof View>>();
  const enabled = useLoopingAnimation(visible);
  const doze = useSharedValue(0);
  const carryX = useSharedValue(0);
  const carryY = useSharedValue(0);
  const carryTilt = useSharedValue(0);
  const rimOpacity = useSharedValue(1);
  const holding = useSharedValue(false);
  const dragging = useSharedValue(false);
  const sweeping = useSharedValue(false);
  const resetRim = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pet = useCallback((face: Point) => ref.current?.pet(face), [ref]);
  const wake = useCallback(() => ref.current?.wake(), [ref]);
  const brush = useCallback(() => {
    ref.current?.brush();
    clearTimeout(resetRim.current);
    resetRim.current = setTimeout(() => { rimOpacity.value = withTiming(1, { duration: 950 }); }, 2_000);
  }, [ref, rimOpacity]);

  useEffect(() => () => {
    clearTimeout(resetRim.current);
    rimOpacity.value = 1;
    holding.value = dragging.value = sweeping.value = false;
    carryX.value = carryY.value = carryTilt.value = 0;
  }, [enabled, carryTilt, carryX, carryY, dragging, holding, rimOpacity, sweeping]);

  const gesture = useMemo(() => {
    const tap = Gesture.Tap().enabled(enabled).maxDuration(300).maxDistance(6).cancelsTouchesInView(true)
      .onTouchesDown(({ allTouches }, manager) => {
        const [touch] = allTouches;
        const point = touch && getRelativeCoords(anchor, touch.absoluteX, touch.absoluteY);
        if (allTouches.length !== 1 || !point || holding.value) {
          manager.fail();
          return;
        }
        const face = winterCatFacePoint(point.x - carryX.value, point.y - carryY.value, doze.value);
        if (!hitsWinterCatFace(face.x, face.y)) manager.fail();
      })
      .onEnd(({ absoluteX, absoluteY }, success) => {
        if (!success) return;
        const p = getRelativeCoords(anchor, absoluteX, absoluteY);
        if (p) scheduleOnRN(pet, winterCatFacePoint(p.x, p.y, doze.value));
      });

    const carry = Gesture.Pan().enabled(enabled).maxPointers(1).activateAfterLongPress(360)
      .cancelsTouchesInView(true)
      .onTouchesDown(({ allTouches }, manager) => {
        const [touch] = allTouches;
        const p = touch && getRelativeCoords(anchor, touch.absoluteX, touch.absoluteY);
        if (allTouches.length !== 1 || !p || holding.value) {
          manager.fail();
          return;
        }
        const face = winterCatFacePoint(p.x - carryX.value, p.y - carryY.value, doze.value);
        if (!hitsWinterCatFace(face.x, face.y) && !hitsWinterCatChest(p.x, p.y)) manager.fail();
      })
      .onStart(() => {
        holding.value = dragging.value = true;
        carryY.value = withTiming(-10, { duration: 150 });
        scheduleOnRN(wake);
      })
      .onUpdate(({ translationX, translationY }) => {
        carryX.value = Math.max(-124, Math.min(124, translationX));
        carryY.value = Math.max(-166, Math.min(7, translationY - 10));
        carryTilt.value = Math.max(-18, Math.min(18, translationX / 6));
      })
      .onEnd(({ velocityX, velocityY }) => {
        const spring = { damping: 17, stiffness: 132, mass: 0.8, overshootClamping: true };
        carryX.value = withSpring(0, { ...spring, velocity: Math.max(-280, Math.min(280, velocityX)) });
        carryY.value = withSpring(0, { ...spring, velocity: Math.max(-380, Math.min(380, velocityY)) });
        carryTilt.value = withSpring(0, spring, () => { holding.value = false; });
      })
      .onFinalize((_event, success) => {
        if (!success && dragging.value) {
          holding.value = false;
          carryX.value = withTiming(0, { duration: 170 });
          carryY.value = withTiming(0, { duration: 170 });
          carryTilt.value = withTiming(0, { duration: 170 });
        }
        dragging.value = false;
      });

    const sweep = Gesture.Pan().enabled(enabled).maxPointers(1)
      .activeOffsetX([-14, 14]).failOffsetY([-8, 8]).cancelsTouchesInView(true)
      .onTouchesDown(({ allTouches }, manager) => {
        const [touch] = allTouches;
        const snow = touch && getRelativeCoords(snowAnchor, touch.absoluteX, touch.absoluteY);
        const frame = measure(snowAnchor);
        const cat = touch && getRelativeCoords(anchor, touch.absoluteX, touch.absoluteY);
        if (allTouches.length !== 1 || !snow || !frame || !cat
          || snow.y < -4 || snow.y > 12 || snow.x < 9 || snow.x > frame.width - 9
          || cat.x >= -7 && cat.x <= winterCatSize.width + 7) {
          manager.fail();
        }
      })
      .onStart(() => { sweeping.value = true; })
      .onUpdate(({ translationX }) => {
        rimOpacity.value = Math.max(0, 1 - (Math.abs(translationX) - 17) / 48);
      })
      .onEnd(() => {
        rimOpacity.value = withTiming(0, { duration: 140 });
        scheduleOnRN(brush);
      })
      .onFinalize((_event, success) => {
        if (!success && sweeping.value) rimOpacity.value = withTiming(1, { duration: 220 });
        sweeping.value = false;
      });

    return Gesture.Race(tap, carry, sweep);
  }, [anchor, brush, carryTilt, carryX, carryY, doze, dragging, enabled, holding, pet, rimOpacity, snowAnchor, sweeping, wake]);
  const motion = useMemo(() => ({ doze, carryX, carryY, carryTilt }), [doze, carryX, carryY, carryTilt]);
  return { anchor, gesture, motion, rimOpacity, snowAnchor };
}

export function ChatWinterCat({ ref, anchor, pose, listening }: {
  ref: Ref<ChatWinterCatHandle>; anchor: WinterCatAnchor; pose: WinterCatMotion; listening?: boolean;
}) {
  const { t } = useTranslation();
  const { mode } = useTheme();
  const animating = useLoopingAnimation();
  const { doze, carryX, carryY, carryTilt } = pose;
  const carry = useAnimatedStyle(() => ({ transform: [
    { translateX: carryX.value }, { translateY: carryY.value }, { rotate: `${carryTilt.value}deg` },
  ] }));
  const [eyes, setEyes] = useState<WinterCatExpression>('open');
  const [gaze, setGaze] = useState(center);
  const [motion] = useState(() => ({
    headSnow: new Animated.Value(0),
    headSnowSize: new Animated.Value(0),
    backSnow: new Animated.Value(0),
    backSnowSize: new Animated.Value(0),
    shake: new Animated.Value(0),
    stretch: new Animated.Value(0),
    breath: new Animated.Value(0),
    tailSway: new Animated.Value(0),
    leftEar: new Animated.Value(0),
    rightEar: new Animated.Value(0),
    pawTap: new Animated.Value(0),
    powder: new Animated.Value(0),
  }));
  const interaction = useRef<ChatWinterCatHandle | null>(null);
  useImperativeHandle(ref, () => ({
    lookAtCaret: (point, typing) => interaction.current?.lookAtCaret(point, typing),
    pet: (face) => interaction.current?.pet(face),
    brush: () => interaction.current?.brush(),
    wake: () => interaction.current?.wake(),
    listen: () => interaction.current?.listen(),
  }), []);

  useEffect(() => {
    if (!animating) {
      setEyes('open');
      setGaze(center);
      return;
    }

    let resting: WinterCatExpression = 'open';
    let hasSnow = false;
    let earlierTyping = -Infinity;
    let lastPosition = 0;
    let gazeTimer: ReturnType<typeof setTimeout> | undefined;
    let smileTimer: ReturnType<typeof setTimeout> | undefined;
    let sleepingMotion: Animated.CompositeAnimation | undefined;
    const napTimers: Array<ReturnType<typeof setTimeout>> = [];

    function clearNap() {
      napTimers.forEach(clearTimeout);
      napTimers.length = 0;
    }

    function showEyes(next: WinterCatExpression) {
      resting = next;
      setEyes(next);
    }

    function settleSnow(opacity: Animated.Value, size: Animated.Value) {
      hasSnow = true;
      time(opacity, 1, 2_000, Easing.out(Easing.ease)).start();
      time(size, 1, 16_000, Easing.linear).start();
    }

    function fallAsleep() {
      showEyes('asleep');
      doze.value = withTiming(1, { duration: 2_700, easing: MotionEasing.bezier(0.38, 0, 0.24, 1) });
      sleepingMotion = Animated.parallel([
        Animated.loop(Animated.sequence([time(motion.breath, 1, 1_800), time(motion.breath, 0, 1_800)])),
        Animated.loop(Animated.sequence([
          Animated.delay(9_900), time(motion.tailSway, 5, 950), time(motion.tailSway, 0, 1_250), Animated.delay(3_900),
        ])),
      ]);
      sleepingMotion.start();
      napTimers.push(
        setTimeout(() => settleSnow(motion.headSnow, motion.headSnowSize), 3_000),
        setTimeout(() => settleSnow(motion.backSnow, motion.backSnowSize), 4_500),
      );
    }

    function sleepAfterIdle() {
      clearNap();
      napTimers.push(
        setTimeout(() => showEyes('bored'), 4_800),
        setTimeout(() => {
          showEyes('yawn');
          time(motion.shake, -4, 350).start();
          napTimers.push(setTimeout(() => {
            time(motion.shake, 0, 300).start();
            fallAsleep();
          }, 420));
        }, 12_000),
      );
    }

    function wake() {
      clearTimeout(smileTimer);
      if (resting === 'asleep') {
        sleepingMotion?.stop();
        time(motion.breath, 0, 260).start();
        doze.value = withTiming(0, { duration: 320 });
        motion.stretch.setValue(0);
        time(motion.stretch, 1, 1_120, Easing.bezier(0.2, 0.8, 0.3, 1)).start();
        Animated.sequence([time(motion.tailSway, 8, 440), time(motion.tailSway, -3, 350), time(motion.tailSway, 0, 330)]).start();
      }
      if (hasSnow) {
        hasSnow = false;
        Animated.parallel([
          time(motion.headSnow, 0, 130),
          time(motion.backSnow, 0, 130),
          time(motion.headSnowSize, 0, 160),
          time(motion.backSnowSize, 0, 160),
        ]).start();
        dust();
        Animated.sequence([
          time(motion.shake, -4, 65),
          time(motion.shake, 3, 95),
          time(motion.shake, -2, 100),
          time(motion.shake, 0, 80),
        ]).start();
      }
      if (resting !== 'open') showEyes('open');
      sleepAfterIdle();
    }

    function dust() {
      motion.powder.setValue(0);
      time(motion.powder, 1, 970).start();
    }

    function flick(ear: Animated.Value, direction: number) {
      Animated.sequence([time(ear, direction * 8, 198), time(ear, direction * -2, 211), time(ear, 0, 211)]).start();
    }

    function pet(face?: Point) {
      const wasAsleep = resting === 'asleep';
      wake();
      if (wasAsleep) return;
      if (face && face.y < 25) {
        if (face.x < 37) flick(motion.leftEar, -1);
        else flick(motion.rightEar, 1);
        return;
      }
      showEyes('smile');
      Animated.sequence([time(motion.shake, 2.6, 190), time(motion.shake, 0, 390)]).start();
      smileTimer = setTimeout(() => showEyes('open'), 800);
    }

    interaction.current = {
      lookAtCaret(point, typing) {
        wake();
        if (typing && Date.now() - earlierTyping > 230) {
          earlierTyping = Date.now();
          flick(motion.leftEar, -1);
          flick(motion.rightEar, 1);
          Animated.sequence([time(motion.pawTap, 1, 260), time(motion.pawTap, 0, 162)]).start();
        }

        const position = ++lastPosition;
        anchor.current?.measureInWindow((left, top, width, height) => {
          if (position !== lastPosition || width === 0 || height === 0) return;
          const dx = point.x - left - width * 0.42;
          const dy = point.y - top - height * 0.35;
          const x = Math.tanh(dx / 60);
          const y = Math.tanh(dy / 85);
          const length = Math.max(1, Math.hypot(x, y));
          setGaze({ x: 1.65 * x / length, y: 0.92 * y / length, turn: Math.tanh(dx / 110) });
          clearTimeout(gazeTimer);
          gazeTimer = setTimeout(() => setGaze(center), 950);
        });
      },
      pet,
      wake,
      brush() {
        wake();
        dust();
        flick(motion.rightEar, 1);
      },
      listen() {
        wake();
        flick(motion.leftEar, -1);
        flick(motion.rightEar, 1);
      },
    };

    sleepAfterIdle();
    return () => {
      interaction.current = null;
      cancelAnimation(doze);
      doze.value = 0;
      lastPosition += 1;
      clearNap();
      clearTimeout(gazeTimer);
      clearTimeout(smileTimer);
      sleepingMotion?.stop();
      for (const value of Object.values(motion)) {
        value.stopAnimation();
        value.setValue(0);
      }
    };
  }, [anchor, animating, doze, motion]);

  useEffect(() => {
    if (listening && animating) interaction.current?.listen();
  }, [animating, listening]);

  return (
    <View pointerEvents="none" style={styles.perch}>
      <View
        ref={anchor}
        collapsable={false}
        pointerEvents="none"
        accessible={animating}
        accessibilityLabel={t('settings.appearance.appIcon.options.cat')}
        accessibilityRole="button"
        onAccessibilityTap={() => interaction.current?.pet()}
        style={styles.cat}
        testID="session.winterCat"
      >
        <Reanimated.View style={[StyleSheet.absoluteFill, carry]}>
          <ChatWinterCatArt mode={mode} gaze={gaze} eyes={eyes} doze={doze} {...motion} />
        </Reanimated.View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  perch: {
    height: winterCatSize.height,
    marginBottom: winterCatPerchHeight - winterCatSize.height,
    alignItems: 'center',
    overflow: 'visible',
    zIndex: 1,
  },
  cat: winterCatSize,
});
