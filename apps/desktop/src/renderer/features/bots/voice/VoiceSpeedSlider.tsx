import { useTranslation } from 'react-i18next';
import { Slider } from '@/components/ui/slider';
import { TrackbarRow } from '@/components/ui/trackbar-row';

export function VoiceSpeedSlider({
  range,
  value,
  disabled,
  showScale = false,
  onChange,
  onCommit,
  'data-setting-id': settingId,
}: {
  range: { min: number; max: number };
  value: number;
  disabled: boolean;
  showScale?: boolean;
  onChange: (value: number) => void;
  onCommit: (value: number) => void;
  'data-setting-id'?: string;
}) {
  const { t } = useTranslation();
  const label = t('bots.voiceMode.speed');
  const format = (speed: number) => t('bots.voiceMode.speedValue', { speed: speed.toFixed(2).replace(/0$/, '') });
  const display = format(value);
  return (
    <TrackbarRow
      label={label}
      value={display}
      scale={showScale ? [format(range.min), format(range.max)] : undefined}
    >
      <Slider
        data-setting-id={settingId}
        aria-label={label}
        aria-valuetext={display}
        min={range.min}
        max={range.max}
        step={0.05}
        value={[value]}
        disabled={disabled}
        onValueChange={([speed]) => onChange(speed)}
        onValueCommit={([speed]) => onCommit(speed)}
      />
    </TrackbarRow>
  );
}
