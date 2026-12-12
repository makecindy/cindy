import { memo } from 'react';
import {
  ANTIGRAVITY_MARK_DATA_URL,
  ANTIGRAVITY_MARK_PATH,
  GOOGLE_GEMINI_MARK_DATA_URL,
  GOOGLE_GEMINI_MARK_PATH,
} from '@cindy/maker-shared/branding';
import Svg, { Path } from 'react-native-svg';
import { Puzzle } from 'lucide-react-native';
import { Image, View } from 'react-native';

import { iconSize, iconStroke, radius, useTheme } from '@/theme';
import { RemoteSourceMark, RoutedCornerMark } from './RemoteSourceMark';

export interface PluginEngineMarkProps {
  iconDataUrl?: string | null;
  size?: number;
  tint?: string;
  glyphColor?: string;
  routed?: boolean;
  remote?: boolean;
  testID?: string;
}

export const PluginEngineMark = memo(function PluginEngineMark({ iconDataUrl, size = iconSize.sm, tint, glyphColor, routed, remote, testID }: PluginEngineMarkProps) {
  const { colors } = useTheme();
  const ink = tint ?? glyphColor ?? colors.textSecondary;
  const glyph = iconDataUrl === GOOGLE_GEMINI_MARK_DATA_URL ? (
    <Svg width={size} height={size} viewBox="0 0 24 24" testID={testID}>
      <Path d={GOOGLE_GEMINI_MARK_PATH} fill={ink} />
    </Svg>
  ) : iconDataUrl === ANTIGRAVITY_MARK_DATA_URL ? (
    <Svg width={size} height={size} viewBox="0 0 24 24" testID={testID}>
      <Path d={ANTIGRAVITY_MARK_PATH} fill={ink} />
    </Svg>
  ) : iconDataUrl ? (
    <View accessible={false} pointerEvents="none" style={{ height: size, width: size }} testID={testID}>
      <Image
        accessibilityIgnoresInvertColors
        resizeMode="contain"
        source={{ uri: iconDataUrl }}
        style={{ borderRadius: radius.micro, height: size, width: size, ...(tint ? { tintColor: tint } : {}) }}
      />
    </View>
  ) : (
    <Puzzle
      color={ink}
      size={size}
      strokeWidth={iconStroke.regular}
      testID={testID}
    />
  );
  if (routed) {
    return (
      <RoutedCornerMark color={ink} inset={{ x: 0, y: 0 }} size={size}>
        {glyph}
      </RoutedCornerMark>
    );
  }
  if (!remote) return glyph;
  return (
    <RemoteSourceMark color={ink} inset={{ x: 0, y: 0 }} size={size}>
      {glyph}
    </RemoteSourceMark>
  );
});
