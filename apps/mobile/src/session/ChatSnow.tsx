import { requireNativeView, requireOptionalNativeModule } from 'expo';
import { useIsFocused } from 'expo-router';
import { Platform, StyleSheet, View } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';
import { useTheme } from '@/theme';
import { supportsChatSnow, useChatSnowEnabled } from '@/theme/chatSnowPreference';

type SnowScene = 'field' | 'rim' | 'button';
type SnowProps = { scene: SnowScene; ice: string; dark: boolean; style: object; pointerEvents: 'none' };

const NativeSnow = supportsChatSnow(Platform.OS) && requireOptionalNativeModule('CindyChatSnow')
  ? requireNativeView<SnowProps>('CindyChatSnow') : null;

const RIM = 'M1 13 Q3 10 6 10 Q7 8 10 8 C14 9 15 5 18 5 Q20 3 23 6 C27 5 27 9 31 8 Q33 10 37 9 L42 10 Q45 8 48 8 Q51 6 54 9 L58 10 Q60 9 63 10 L67 10 Q69 8 72 9 C75 8 75 6 78 7 Q81 4 84 7 Q88 6 89 9 Q92 8 94 10 Q98 10 99 13 Q96 11 91 12 Q88 14 84 12 Q80 13 74 12 Q68 11 65 12 L56 12 Q52 11 47 12 Q39 13 36 12 Q30 11 27 12 Q24 14 22 12 Q18 11 15 13 Q11 12 9 12 Q4 11 1 13Z';
const BUTTON = 'M8 19 Q9 15 13 13 Q13 10 17 10 Q19 6 22 7 Q24 4 28 6 Q32 5 34 8 Q38 7 39 11 Q44 12 46 18 Q43 17 40 15 Q37 16 35 13 Q30 12 26 13 Q23 12 20 13 Q17 16 15 15 Q12 16 8 19Z';
const RIM_LIGHT = 'M6 10 Q7 8 10 8 C14 9 15 5 18 5 Q20 3 23 6 C27 5 27 9 31 8 M45 9 Q51 5 54 9 M72 9 C75 8 75 6 78 7 Q81 4 84 7 Q88 6 89 9';
const BUTTON_LIGHT = 'M13 13 Q13 10 17 10 Q19 6 22 7 Q24 4 28 6 Q32 5 34 8 Q38 7 39 11';

export function ChatSnowfall() {
  return supportsChatSnow(Platform.OS) && NativeSnow ? <FocusedSnow scene="field" /> : null;
}

export function ChatSnowcap({ inset = 0, button = false }: { inset?: number; button?: boolean }) {
  return supportsChatSnow(Platform.OS) ? <FocusedSnow scene={button ? 'button' : 'rim'} inset={inset} /> : null;
}

function FocusedSnow({ scene, inset = 0 }: { scene: SnowScene; inset?: number }) {
  const enabled = useChatSnowEnabled();
  const focused = useIsFocused();
  return enabled && focused ? <SnowDecoration scene={scene} inset={inset} /> : null;
}

function SnowDecoration({ scene, inset }: { scene: SnowScene; inset: number }) {
  const animating = useLoopingAnimation();
  const { colors, mode } = useTheme();
  const dark = mode === 'dark';
  const field = scene === 'field';
  const button = scene === 'button';
  const shape = button ? BUTTON : RIM;
  const snow = dark ? colors.textPrimary : colors.surfaceElevated;
  const edge = dark ? colors.textPrimary : colors.inputCaret;
  if (field && !animating) return null;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={field ? styles.field : button ? styles.button : [styles.cap, { left: inset + 12 }]}
      testID={field ? 'chatSnowfall' : button ? 'chatSnowButton' : 'chatSnowcap'}
    >
      {animating && NativeSnow ? <NativeSnow scene={scene} dark={dark} ice={colors.inputCaret}
        pointerEvents="none" style={field ? styles.field : styles.landing} /> : null}
      {!field && (
        <Svg width="100%" height={20} viewBox={button ? '0 0 55 20' : '0 0 100 20'} preserveAspectRatio="none">
          <Path d={shape} fill={snow} fillOpacity={dark ? 0.56 : 1} stroke={edge}
            strokeOpacity={dark ? 0.36 : 0.45} strokeWidth={0.75} vectorEffect="non-scaling-stroke" />
          <Path d={shape} fill={edge} fillOpacity={dark ? 0.22 : 0.16} translateY={1.2} />
          <Path d={button ? BUTTON_LIGHT : RIM_LIGHT} fill="none" stroke={snow}
            strokeWidth={1.5} strokeOpacity={0.96} translateY={0.85} vectorEffect="non-scaling-stroke" />
        </Svg>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  field: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, overflow: 'hidden' },
  cap: { position: 'absolute', top: -11, height: 20, right: 12 },
  button: { position: 'absolute', top: -11, height: 20, left: 0, right: 0 },
  landing: { position: 'absolute', height: 100, bottom: 1, left: 0, right: 0 },
});
