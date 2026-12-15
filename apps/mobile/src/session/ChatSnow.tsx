import { requireNativeViewManager, requireOptionalNativeModule } from 'expo-modules-core';
import { useIsFocused } from 'expo-router';
import { Image, Platform, StyleSheet, View } from 'react-native';
import snowRim from '../../assets/chat-snow-rim.png';
import snowButton from '../../assets/chat-snow-button.png';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';
import { useTheme } from '@/theme';
import { supportsChatSnow, useChatSnowActive } from '@/theme/chatSnowPreference';

type SnowScene = 'field' | 'rim' | 'button';
type SnowProps = { scene: SnowScene; ice: string; dark: boolean; style: object; pointerEvents: 'none' };

const NativeSnow = supportsChatSnow(Platform.OS) && requireOptionalNativeModule('CindyChatSnow')
  ? requireNativeViewManager<SnowProps>('CindyChatSnow') : null;

export function ChatSnowfall() {
  return supportsChatSnow(Platform.OS) && NativeSnow ? <FocusedSnow scene="field" /> : null;
}

export function ChatSnowcap({ inset = 0, button = false }: { inset?: number; button?: boolean }) {
  return supportsChatSnow(Platform.OS) ? <FocusedSnow scene={button ? 'button' : 'rim'} inset={inset} /> : null;
}

function FocusedSnow({ scene, inset = 0 }: { scene: SnowScene; inset?: number }) {
  const enabled = useChatSnowActive();
  const focused = useIsFocused();
  return enabled && focused ? <SnowDecoration scene={scene} inset={inset} /> : null;
}

function SnowDecoration({ scene, inset }: { scene: SnowScene; inset: number }) {
  const animating = useLoopingAnimation();
  const { colors, mode } = useTheme();
  const dark = mode === 'dark';
  const field = scene === 'field';
  const button = scene === 'button';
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
        pointerEvents="none" style={field ? styles.field : button ? styles.buttonLanding : styles.landing} /> : null}
      {!field && (
        <Image source={button ? snowButton : snowRim} resizeMode="stretch" accessible={false} fadeDuration={0}
          style={button ? styles.buttonSnow : styles.rimSnow} />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  field: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, overflow: 'hidden' },
  cap: { position: 'absolute', top: -11, height: 20, right: 12 },
  button: { position: 'absolute', top: 0, bottom: 0, left: 0, right: 0 },
  buttonSnow: { position: 'absolute', top: '-20%', width: '100%', height: '100%' },
  rimSnow: { position: 'absolute', top: 0, left: 9, right: 9, width: undefined, height: 12 },
  buttonLanding: { position: 'absolute', height: 100, top: -94, left: 0, right: 0 },
  landing: { position: 'absolute', height: 100, bottom: 1, left: 0, right: 0 },
});
