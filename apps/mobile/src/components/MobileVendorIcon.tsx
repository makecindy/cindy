import { ANTIGRAVITY_MARK_DATA_URL } from '@cindy/maker-shared/branding';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';
import { RemoteSourceMark } from '@/session/RemoteSourceMark';
import { PluginEngineMark } from '@/session/PluginEngineMark';
import { useTheme } from '@/theme';

import { LoopMotion } from './LoopMotion';
import { RUNNING_BREATH_CYCLE_MS, RUNNING_BREATH_TRACKS } from './loopMotionTracks';
import { MobileAgentMark } from './MobileAgentMark';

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
  const color = colorOverride ?? (running ? colors.statusAccent : colors.textTertiary);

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
    <LoopMotion
      accessible
      accessibilityLabel={pluginEngineTask
        ? pluginEngine?.name
        : vendor === 'codex' ? 'Codex' : vendor === 'pi' ? 'Pi' : 'Claude Code'}
      accessibilityRole="image"
      duration={RUNNING_BREATH_CYCLE_MS}
      playing={animate}
      style={{ alignItems: 'center', height: size, justifyContent: 'center', width: size }}
      tracks={RUNNING_BREATH_TRACKS}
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
    </LoopMotion>
  );
}
