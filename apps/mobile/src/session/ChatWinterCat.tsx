import { useIsFocused } from 'expo-router';
import { useEffect, useImperativeHandle, useRef, useState, type ComponentRef, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { Animated, Platform, Pressable, StyleSheet, View, type GestureResponderEvent } from 'react-native';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';
import { useTheme } from '@/theme';
import { useChatSnowActive } from '@/theme/chatSnowPreference';
import { ChatWinterCatArt, winterCatSize } from './ChatWinterCatArt';

type Point = { x: number; y: number };
type Expression = 'open' | 'asleep' | 'smile' | 'yawn';
type Timer = ReturnType<typeof setTimeout>;
export type ChatWinterCatHandle = { lookAtCaret: (point: Point, typing: boolean) => void };

const center: Point = { x: 0, y: 0 };
const napDelay = 8_000;
const time = (value: Animated.Value, toValue: number, duration: number) =>
  Animated.timing(value, { toValue, duration, useNativeDriver: true, isInteraction: false });

export function useChatWinterCatVisible() {
  const snow = useChatSnowActive();
  const focused = useIsFocused();
  return Platform.OS === 'ios' && !Platform.isPad && snow && focused;
}

export function ChatWinterCat({ ref }: { ref: Ref<ChatWinterCatHandle> }) {
  const { t } = useTranslation();
  const { mode } = useTheme();
  const animating = useLoopingAnimation();
  const anchor = useRef<ComponentRef<typeof View>>(null);
  const [eyes, setEyes] = useState<Expression>('open');
  const [gaze, setGaze] = useState(center);
  const [motion] = useState(() => ({
    doze: new Animated.Value(0),
    headSnow: new Animated.Value(0),
    backSnow: new Animated.Value(0),
    shake: new Animated.Value(0),
    stretch: new Animated.Value(0),
    leftEar: new Animated.Value(0),
    rightEar: new Animated.Value(0),
    paw: new Animated.Value(0),
    powder: new Animated.Value(0),
  }));
  const interaction = useRef<{
    look: ChatWinterCatHandle['lookAtCaret'];
    pet: (event: GestureResponderEvent) => void;
  } | null>(null);
  useImperativeHandle(ref, () => ({ lookAtCaret: (point, typing) => interaction.current?.look(point, typing) }), []);

  useEffect(() => {
    if (!animating) {
      setEyes('open');
      setGaze(center);
      return;
    }

    let resting: Expression = 'open';
    let hasSnow = false;
    let earlierPet = -Infinity;
    let earlierTyping = -Infinity;
    let lastPosition = 0;
    let gazeTimer: Timer | undefined;
    let smileTimer: Timer | undefined;
    const napTimers: Timer[] = [];

    function clearNap() {
      napTimers.forEach(clearTimeout);
      napTimers.length = 0;
    }

    function showEyes(next: Expression) {
      resting = next;
      setEyes(next);
    }

    function sleepAfterIdle() {
      clearNap();
      napTimers.push(setTimeout(() => {
        showEyes('yawn');
        napTimers.push(setTimeout(() => {
          showEyes('asleep');
          time(motion.doze, 1, 570).start();
          napTimers.push(
            setTimeout(() => {
              hasSnow = true;
              time(motion.headSnow, 1, 620).start();
            }, 1_050),
            setTimeout(() => time(motion.backSnow, 1, 800).start(), 2_550),
          );
        }, 600));
      }, napDelay));
    }

    function wake() {
      clearTimeout(smileTimer);
      if (resting === 'asleep') {
        time(motion.doze, 0, 320).start();
        Animated.sequence([time(motion.stretch, 1, 350), time(motion.stretch, 0, 580)]).start();
      }
      if (hasSnow) {
        hasSnow = false;
        Animated.parallel([time(motion.headSnow, 0, 210), time(motion.backSnow, 0, 240)]).start();
        motion.powder.setValue(0);
        time(motion.powder, 1, 970).start();
        Animated.sequence([
          time(motion.shake, -2, 65),
          time(motion.shake, 2, 120),
          time(motion.shake, -1.6, 105),
          time(motion.shake, 0, 170),
        ]).start();
      }
      if (resting !== 'open') showEyes('open');
      sleepAfterIdle();
    }

    function flick(ear: Animated.Value, direction: number) {
      Animated.sequence([time(ear, direction * 2.1, 80), time(ear, 0, 200)]).start();
    }

    interaction.current = {
      look(point, typing) {
        wake();
        if (typing && Date.now() - earlierTyping > 230) {
          earlierTyping = Date.now();
          flick(motion.leftEar, -1);
          flick(motion.rightEar, 1);
          Animated.sequence([time(motion.paw, -3.4, 95), time(motion.paw, 0, 145)]).start();
        }

        const position = ++lastPosition;
        anchor.current?.measureInWindow((left, top, width, height) => {
          if (position !== lastPosition || width === 0 || height === 0) return;
          setGaze({
            x: 3.15 * Math.tanh((point.x - left - width * 0.44) / 74),
            y: 1.55 * Math.tanh((point.y - top - height * 0.43) / 52),
          });
          clearTimeout(gazeTimer);
          gazeTimer = setTimeout(() => setGaze(center), 950);
        });
      },
      pet({ nativeEvent: { locationX, locationY } }) {
        if (Date.now() - earlierPet < 280 || locationX < 0 || locationX > winterCatSize.width || locationY < 0 || locationY > winterCatSize.height) return;
        earlierPet = Date.now();
        const wasAsleep = resting === 'asleep';
        wake();
        if (wasAsleep) return;
        if (locationY > 1 && locationY < 16) {
          if (locationX < winterCatSize.width * 0.43) flick(motion.leftEar, -1);
          else flick(motion.rightEar, 1);
          return;
        }
        showEyes('smile');
        Animated.sequence([time(motion.shake, 1.3, 190), time(motion.shake, 0, 390)]).start();
        smileTimer = setTimeout(() => showEyes('open'), 800);
      },
    };

    sleepAfterIdle();
    return () => {
      interaction.current = null;
      lastPosition += 1;
      clearNap();
      clearTimeout(gazeTimer);
      clearTimeout(smileTimer);
      for (const value of Object.values(motion)) {
        value.stopAnimation();
        value.setValue(0);
      }
    };
  }, [animating, motion]);

  return (
    <View pointerEvents="box-none" style={styles.perch}>
      <View ref={anchor} collapsable={false} pointerEvents="box-none" style={styles.cat}>
        <ChatWinterCatArt mode={mode} gaze={gaze} eyes={eyes} {...motion} />
        {animating && (
          <Pressable
            accessibilityLabel={t('settings.appearance.appIcon.options.cat')}
            accessibilityRole="button"
            onPress={(event) => interaction.current?.pet(event)}
            onPressMove={(event) => interaction.current?.pet(event)}
            style={StyleSheet.absoluteFill}
            testID="session.winterCat"
          />
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  perch: { height: winterCatSize.height, alignItems: 'center', justifyContent: 'flex-end' },
  cat: winterCatSize,
});
