import { Host, Slider } from '@expo/ui/jetpack-compose';
import { fillMaxWidth, semantics, testID } from '@expo/ui/jetpack-compose/modifiers';
import { useRef, useState } from 'react';
import { Dimensions, View, type ViewInstance } from 'react-native';
import { useTheme } from '@/theme';
import type { AudioPlayerScrubberProps } from './AudioPlayerScrubber';

export function AudioPlayerScrubber({ enabled, time, duration, label, valueText, onPreview, onSeek }: AudioPlayerScrubberProps) {
  const { mode, colors } = useTheme();
  const screen = Dimensions.get('screen');
  const tablet = Math.min(screen.width, screen.height) >= 600;
  const track = useRef<ViewInstance>(null);
  const [host, setHost] = useState(0);
  const drag = useRef<{ host: number; width: number; target: number | null }>({ host: 0, width: 0, target: null });
  function cancelIfResized(measuredWidth = 0) {
    const current = drag.current;
    if (current.host !== host) return true;
    const width = track.current?.clientWidth || Math.round(measuredWidth);
    if (!Number.isFinite(width) || width <= 0) return false;
    const resized = current.width > 0 && current.width !== width;
    current.width = width;
    if (!resized || current.target === null) return false;
    drag.current = { host: host + 1, width: 0, target: null };
    setHost(host + 1);
    onPreview(null);
    return true;
  }
  const slider = (
    <Host key={host} colorScheme={mode} style={{ height: 48 }}
      onLayoutContent={tablet ? ({ nativeEvent }) => cancelIfResized(nativeEvent.width) : undefined}
    >
      <Slider min={0} max={duration > 0 ? duration : 1} value={time} enabled={enabled}
        colors={{ activeTrackColor: colors.cta, thumbColor: colors.cta, inactiveTrackColor: colors.borderStrong }}
        modifiers={[fillMaxWidth(), semantics({ contentDescription: `${label}, ${valueText}` }), testID('message.audioProgress.native')]}
        onValueChange={(target) => {
          const current = drag.current;
          if (!enabled || current.host !== host) return;
          if (current.target === null) current.width = track.current?.clientWidth || current.width;
          current.target = target;
          onPreview(target);
        }}
        onValueChangeFinished={() => {
          if (cancelIfResized()) return;
          const current = drag.current;
          if (enabled && current.target !== null) onSeek(current.target);
          current.target = null;
          onPreview(null);
        }} />
    </Host>
  );
  return tablet ? <View ref={track} collapsable={false}>{slider}</View> : slider;
}
