import { useIsFocused } from 'expo-router';
import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type ComponentRef, type Ref, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Animated, Easing, Platform, StyleSheet, View } from 'react-native';
import { getRelativeCoords, useAnimatedRef, type AnimatedRef } from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { Gesture } from '@/platform/gestureHandler';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';
import { useTheme } from '@/theme';
import { useChatSnowActive } from '@/theme/chatSnowPreference';
import {
  ChatWinterCatArt,
  hitsWinterCatFace,
  winterCatPerchHeight,
  winterCatSize,
  type WinterCatExpression,
  type WinterCatGaze,
} from './ChatWinterCatArt';

type Point = { x: number; y: number };
export type ChatWinterCatHandle = {
  lookAtCaret: (point: Point, typing: boolean) => void;
  pet: (face?: Point) => void;
};

const center: WinterCatGaze = { x: 0, y: 0, turn: 0 };
const time = (value: Animated.Value, toValue: number, duration: number, easing = Easing.inOut(Easing.ease)) =>
  Animated.timing(value, { toValue, duration, easing, useNativeDriver: true, isInteraction: false });

export function useChatWinterCatVisible() {
  const snow = useChatSnowActive();
  const focused = useIsFocused();
  return Platform.OS === 'ios' && !Platform.isPad && snow && focused;
}

type WinterCatAnchor = AnimatedRef<ComponentRef<typeof View>>;

export function useChatWinterCatTap(visible: boolean, ref: RefObject<ChatWinterCatHandle | null>) {
  const anchor = useAnimatedRef<ComponentRef<typeof View>>();
  const enabled = useLoopingAnimation(visible);
  const pet = useCallback((face: Point) => ref.current?.pet(face), [ref]);
  const gesture = useMemo(() => Gesture.Tap()
    .enabled(enabled)
    .maxDuration(420)
    .maxDistance(6)
    .cancelsTouchesInView(true)
    .onTouchesDown(({ allTouches }, manager) => {
      const [touch] = allTouches;
      const face = touch && getRelativeCoords(anchor, touch.absoluteX, touch.absoluteY);
      if (allTouches.length !== 1 || !face || !hitsWinterCatFace(face.x, face.y)) manager.fail();
    })
    .onEnd(({ absoluteX, absoluteY }, success) => {
      if (!success) return;
      const face = getRelativeCoords(anchor, absoluteX, absoluteY);
      if (face) scheduleOnRN(pet, face);
    }), [anchor, enabled, pet]);
  return { anchor, gesture };
}

export function ChatWinterCat({ ref, anchor }: { ref: Ref<ChatWinterCatHandle>; anchor: WinterCatAnchor }) {
  const { t } = useTranslation();
  const { mode } = useTheme();
  const animating = useLoopingAnimation();
  const [eyes, setEyes] = useState<WinterCatExpression>('open');
  const [gaze, setGaze] = useState(center);
  const [motion] = useState(() => ({
    doze: new Animated.Value(0),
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
      time(motion.doze, 1, 2_700, Easing.bezier(0.38, 0, 0.24, 1)).start();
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
        time(motion.doze, 0, 320).start();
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
        motion.powder.setValue(0);
        time(motion.powder, 1, 970).start();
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

    function flick(ear: Animated.Value, direction: number) {
      Animated.sequence([time(ear, direction * 8, 198), time(ear, direction * -2, 211), time(ear, 0, 211)]).start();
    }

    function pet(face?: Point) {
      const wasAsleep = resting === 'asleep';
      wake();
      if (wasAsleep) return;
      if (face && face.y < 13) {
        if (face.x < winterCatSize.width * 0.43) flick(motion.leftEar, -1);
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
    };

    sleepAfterIdle();
    return () => {
      interaction.current = null;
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
  }, [anchor, animating, motion]);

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
        <ChatWinterCatArt mode={mode} gaze={gaze} eyes={eyes} {...motion} />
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
