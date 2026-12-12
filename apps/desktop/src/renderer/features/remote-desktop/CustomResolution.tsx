import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, LockKeyhole, LockKeyholeOpen, RotateCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Tip } from '@/components/ui/tooltip';
import { windowDisplaySize, type Size } from './displayChoices';

const ratios = [
  { x: 16, y: 9, widths: [1280, 1920, 2560] },
  { x: 16, y: 10, widths: [1280, 1920, 2560] },
  { x: 4, y: 3, widths: [1024, 1280, 1600] },
  { x: 3, y: 2, widths: [1200, 1800, 2160] },
  { x: 21, y: 9, widths: [1680, 2100, 2520] },
];

type Props = {
  display: Size;
  disabled: boolean;
  apply: (size: Size) => Promise<void>;
};

export function CustomResolution({ display, disabled, apply }: Props) {
  const [failed, setFailed] = useState(false);
  const { t } = useTranslation();
  const [initial] = useState(
    () => windowDisplaySize(display.width, display.height) ?? { width: 1920, height: 1080 },
  );
  const [width, setWidth] = useState(String(initial.width));
  const [height, setHeight] = useState(String(initial.height));
  const [preferPortrait, setPreferPortrait] = useState(initial.width < initial.height);
  const [lock, setLock] = useState<number | null>(null);
  const w = Number(width);
  const h = Number(height);
  const valid = [w, h].every((n) => Number.isInteger(n) && n >= 320 && n <= 2560);
  const portrait = valid && w !== h ? w < h : preferPortrait;
  const ratio = lock ?? w / h;
  const choices = ratios.map(({ x, y, widths }) => ({
    value: portrait ? `${y}:${x}` : `${x}:${y}`,
    factor: portrait ? y / x : x / y,
    presets: widths.map((long) => {
      const short = (long * y) / x;
      return portrait ? { width: short, height: long } : { width: long, height: short };
    }),
  }));
  const selected = choices.find(({ factor }) => Math.abs(ratio - factor) < 0.0001);
  const choose = (size: Size) => {
    setFailed(false);
    setWidth(String(size.width));
    setHeight(String(size.height));
    setLock(size.width / size.height);
    setPreferPortrait(size.width < size.height);
  };
  const edit = (axis: 'width' | 'height', value: string) => {
    if (!/^\d*$/.test(value)) return;
    setFailed(false);
    setPreferPortrait(portrait);
    const horizontal = axis === 'width';
    (horizontal ? setWidth : setHeight)(value);
    if (lock && value) {
      const other = Math.round(Number(value) * (horizontal ? 1 / lock : lock));
      (horizontal ? setHeight : setWidth)(String(other));
    }
  };
  const unit = (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-12 text-[var(--text-secondary)]"
    >
      px
    </span>
  );
  return (
    <form
      className="flex min-w-0 flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid && !disabled) {
          setFailed(false);
          void apply({ width: w, height: h }).catch(() => setFailed(true));
        }
      }}
    >
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <span className="text-13 font-medium">{t('remoteDesktop.viewer.aspectRatio')}</span>
          <Button
            variant="secondary"
            tone="quiet"
            size="sm"
            className="gap-1 px-1 text-12 text-[var(--text-secondary)]"
            disabled={disabled}
            onClick={() => {
              setFailed(false);
              setWidth(height);
              setHeight(width);
              setPreferPortrait(!portrait);
              if (lock) setLock(1 / lock);
            }}
          >
            <RotateCw size={14} />
            {t(portrait ? 'remoteDesktop.viewer.toLandscape' : 'remoteDesktop.viewer.toPortrait')}
          </Button>
        </div>
        <SegmentedControl
          fullWidth
          className="remote-viewer-choices remote-viewer-ratios"
          height={64}
          optionHeight={64}
          optionClassName="flex-col rounded-lg px-0 tabular-nums"
          aria-label={t('remoteDesktop.viewer.aspectRatio')}
          value={selected?.value ?? null}
          disabled={disabled}
          options={choices.map(({ value, factor }) => ({
            value,
            label: (
              <>
                <span className="flex h-7 items-center justify-center" aria-hidden="true">
                  <span
                    className="rounded-[3px] border-[1.5px] border-current"
                    style={{ width: 28 * Math.min(1, factor), height: 28 / Math.max(1, factor) }}
                  />
                </span>
                {value}
              </>
            ),
          }))}
          onValueChange={(value) => {
            const choice = choices.find((item) => item.value === value);
            if (choice) choose(choice.presets[1]);
          }}
        />
      </div>
      <div className="flex flex-col gap-1">
        <span className="mb-1 text-13 font-medium">{t('remoteDesktop.viewer.resolution')}</span>
        {(selected ?? choices[0]).presets.map((size) => {
          const current = w === size.width && h === size.height;
          return (
            <Button
              key={size.width}
              size="lg"
              disabled={disabled}
              variant="secondary"
              tone="quiet"
              aria-pressed={current}
              className="remote-viewer-preset justify-between rounded-lg px-3 text-13 font-normal tabular-nums text-[var(--text-primary)]"
              onClick={() => choose(size)}
            >
              {size.width} × {size.height}
              {current && <Check size={16} />}
            </Button>
          );
        })}
      </div>
      <div className="flex items-end gap-2 border-t border-[var(--border-default)] pt-4">
        <label className="flex min-w-0 flex-1 flex-col gap-1 text-12">
          {t('remoteDesktop.viewer.width')}
          <Input
            inputMode="numeric"
            maxLength={5}
            value={width}
            disabled={disabled}
            inputClassName="rounded-lg px-3 text-14 tabular-nums"
            trailing={unit}
            onChange={(value) => edit('width', value)}
          />
        </label>
        <Tip text={t('remoteDesktop.viewer.lockRatio')}>
          <Button
            className="w-8 shrink-0 rounded-lg px-0 text-[var(--text-secondary)]"
            size="lg"
            variant="secondary"
            tone="quiet"
            aria-label={t('remoteDesktop.viewer.lockRatio')}
            aria-pressed={!!lock}
            disabled={disabled || (!lock && !valid)}
            onClick={() => setLock(lock ? null : w / h)}
          >
            {lock ? <LockKeyhole size={16} /> : <LockKeyholeOpen size={16} />}
          </Button>
        </Tip>
        <label className="flex min-w-0 flex-1 flex-col gap-1 text-12">
          {t('remoteDesktop.viewer.height')}
          <Input
            inputMode="numeric"
            maxLength={5}
            value={height}
            disabled={disabled}
            inputClassName="rounded-lg px-3 text-14 tabular-nums"
            trailing={unit}
            onChange={(value) => edit('height', value)}
          />
        </label>
      </div>
      {!valid ? (
        <span role="alert" className="text-12 text-[var(--error-fg)]">
          {t('remoteDesktop.viewer.sizeRange')}
        </span>
      ) : failed ? (
        <span role="alert" className="text-12 text-[var(--error-fg)]">
          {t('remoteDesktop.viewer.settingsFailed')}
        </span>
      ) : (
        <p>{t('remoteDesktop.viewer.fixedHint')}</p>
      )}
      <Button
        type="submit"
        variant="cta"
        className="rounded-lg"
        size="lg"
        disabled={!valid || disabled}
      >
        {t('remoteDesktop.viewer.applyResolution')}
      </Button>
    </form>
  );
}
