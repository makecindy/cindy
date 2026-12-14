import { requireNativeView, requireOptionalNativeModule } from 'expo';
import { useIsFocused } from 'expo-router';
import { Image, Platform, StyleSheet, View } from 'react-native';
import snowRim from '../../assets/snow-rim-six.png';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';
import { useTheme } from '@/theme';
import { supportsChatSnow, useChatSnowActive } from '@/theme/chatSnowPreference';

type SnowScene = 'field' | 'rim' | 'button';
type SnowProps = { scene: SnowScene; ice: string; dark: boolean; style: object; pointerEvents: 'none' };

const NativeSnow = supportsChatSnow(Platform.OS) && requireOptionalNativeModule('CindyChatSnow')
  ? requireNativeView<SnowProps>('CindyChatSnow') : null;

const PLATES = 6;
const RIM_HEIGHT = 10;
const BUTTON_HEIGHT = 8;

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
        pointerEvents="none" style={field ? styles.field : styles.landing} /> : null}
      {!field && (
        <View style={button ? styles.buttonCrop : styles.rimCrop} pointerEvents="none">
          <Image source={snowRim} resizeMode="stretch" accessible={false} fadeDuration={0}
            style={[styles.atlas, { height: PLATES * (button ? BUTTON_HEIGHT : RIM_HEIGHT), opacity: dark ? 0.79 : 1 }]} />
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  field: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, overflow: 'hidden' },
  cap: { position: 'absolute', top: -11, height: 20, right: 12 },
  button: { position: 'absolute', top: -11, height: 20, left: 0, right: 0 },
  rimCrop: { position: 'absolute', overflow: 'hidden', top: 3, left: 5, right: 5, height: RIM_HEIGHT },
  buttonCrop: { position: 'absolute', overflow: 'hidden', top: 5, left: 14, right: 14, height: BUTTON_HEIGHT },
  atlas: { position: 'absolute', bottom: 0, width: '100%' },
  landing: { position: 'absolute', height: 100, bottom: 1, left: 0, right: 0 },
});
