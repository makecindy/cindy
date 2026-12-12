import { useEffect, useRef } from 'react';
import { ANTIGRAVITY_MARK_DATA_URL } from '@cindy/maker-shared/branding';
import { Animated, Easing } from 'react-native';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';
import { RemoteSourceMark } from '@/session/RemoteSourceMark';
import { PluginEngineMark } from '@/session/PluginEngineMark';
import { useTheme } from '@/theme';

import { MobileAgentMark } from './MobileAgentMark';

const RUNNING_BREATH_HALF_CYCLE_MS = 750;
const RUNNING_BREATH_MIN_OPACITY = 0.3;

type AgentMarkKind = 'claude-code' | 'codex' | 'pi';

const REMOTE_SIGNAL_ANCHOR: Record<AgentMarkKind, { x: number; y: number }> = {
  'claude-code': { x: 0.95, y: 0.13 },
  codex: { x: 0.9, y: 0.1 },
  pi: { x: 0.93, y: 0.19 },
};

interface MobileVendorIconProps {
  color?: string;
  running?: boolean;
  size?: number;
  vendor: 'cc' | 'codex' | string;
  remote?: boolean;
  pluginEngine?: { iconDataUrl?: string | null; name: string } | null;
}

export function MobileVendorIcon({
  color: colorOverride,
  running = false,
  size = 12,
  vendor,
  remote = false,
  pluginEngine = null,
}: MobileVendorIconProps) {
  const { colors } = useTheme();
  const animate = useLoopingAnimation(running);
  const opacity = useRef(new Animated.Value(animate ? RUNNING_BREATH_MIN_OPACITY : 1)).current;
  const color = colorOverride ?? (running ? colors.statusAccent : colors.textTertiary);

  useEffect(() => {
    opacity.stopAnimation();
    if (!animate) {
      opacity.setValue(1);
      return;
    }
    opacity.setValue(RUNNING_BREATH_MIN_OPACITY);
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, {
          duration: RUNNING_BREATH_HALF_CYCLE_MS,
          easing: Easing.inOut(Easing.ease),
          toValue: 1,
          useNativeDriver: true,
        }),
        Animated.timing(opacity, {
          duration: RUNNING_BREATH_HALF_CYCLE_MS,
          easing: Easing.inOut(Easing.ease),
          toValue: RUNNING_BREATH_MIN_OPACITY,
          useNativeDriver: true,
        }),
      ]),
    );
    loop.start();
    return () => {
      loop.stop();
    };
  }, [animate, opacity]);

  const agentKind: AgentMarkKind = vendor === 'codex' || vendor === 'pi' ? vendor : 'claude-code';
  const pluginEngineTask = vendor === 'acp';
  const pluginIcon = pluginEngine?.iconDataUrl;
  const keepArtworkColor = running && pluginIcon && pluginIcon !== ANTIGRAVITY_MARK_DATA_URL;
  const mark = pluginEngineTask
    ? (
      <PluginEngineMark
        iconDataUrl={pluginIcon}
        size={size}
        tint={keepArtworkColor ? undefined : color}
      />
    )
    : <MobileAgentMark agentKind={agentKind} color={color} size={size} />;
  const anchor = REMOTE_SIGNAL_ANCHOR[agentKind];
  return (
    <Animated.View
      accessible
      accessibilityLabel={pluginEngineTask
        ? pluginEngine?.name
        : vendor === 'codex' ? 'Codex' : vendor === 'pi' ? 'Pi' : 'Claude Code'}
      accessibilityRole="image"
      style={{ alignItems: 'center', height: size, justifyContent: 'center', opacity, width: size }}
    >
      {remote ? (
        <RemoteSourceMark
          color={color}
          inset={{ x: (1 - anchor.x) * size, y: anchor.y * size }}
          size={size}
        >
          {mark}
        </RemoteSourceMark>
      ) : (
        mark
      )}
    </Animated.View>
  );
}
