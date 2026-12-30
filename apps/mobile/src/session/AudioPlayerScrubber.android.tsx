import { Host, Slider } from '@expo/ui/jetpack-compose';
import { fillMaxWidth, semantics, testID } from '@expo/ui/jetpack-compose/modifiers';
import { useCallback, useImperativeHandle, useLayoutEffect, useRef } from 'react';
import { useTheme } from '@/theme';
import type { AudioPlayerScrubberProps } from './AudioPlayerScrubber';

export function AudioPlayerScrubber({ enabled, seekability, time, duration, label, valueText, onPreview, onSeek }: AudioPlayerScrubberProps) {
  const { mode, colors } = useTheme();
  const pending = useRef<number | null>(null);
  const cancel = useCallback(() => { pending.current = null; }, []);
  useImperativeHandle(seekability?.cancelScrub, () => cancel, [cancel]);
  useLayoutEffect(() => {
    if (!enabled) cancel();
  }, [cancel, enabled]);
  const canScrub = () => enabled && (seekability?.canSeek() ?? true);
  return (
    <Host colorScheme={mode} style={{ height: 48 }}>
      <Slider min={0} max={duration > 0 ? duration : 1} value={time} enabled={enabled}
        colors={{ activeTrackColor: colors.cta, thumbColor: colors.cta, inactiveTrackColor: colors.borderStrong }}
        modifiers={[fillMaxWidth(), semantics({ contentDescription: `${label}, ${valueText}` }), testID('message.audioProgress.native')]}
        onValueChange={(target) => {
          if (!canScrub()) return;
          pending.current = target;
          onPreview(target);
        }}
        onValueChangeFinished={() => {
          if (canScrub() && pending.current !== null) onSeek(pending.current);
          pending.current = null;
          onPreview(null);
        }} />
    </Host>
  );
}
