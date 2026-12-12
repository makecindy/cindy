import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronDown, ChevronRight, Link2, Link2Off, RotateCw } from 'lucide-react';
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
  active: boolean;
  disabled: boolean;
  apply: (size: Size) => Promise<void>;
};

export function CustomResolution({ display, active, disabled, apply }: Props) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <div className="flex flex-col gap-2">
      {!open && !active && <p>{t('remoteDesktop.viewer.windowResolutionHint')}</p>}
      <Button
        variant="secondary"
        tone={active ? 'default' : 'quiet'}
        className="w-full justify-between px-3 tabular-nums"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => {
          setFailed(false);
          setOpen(!open);
        }}
      >
        <span className="flex min-w-0 items-center gap-2">
          {active && <Check size={15} />}
          <span className="truncate">
            {active
              ? t('remoteDesktop.viewer.fixedSize', {
                  width: display.width,
                  height: display.height,
                })
              : t('remoteDesktop.viewer.customResolution')}
          </span>
        </span>
        {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
      </Button>
      {!open && active && <p>{t('remoteDesktop.viewer.fixedHint')}</p>}
      {open && (
        <ResolutionEditor
          display={display}
          disabled={disabled}
          failed={failed}
          apply={async (size) => {
            setFailed(false);
            try {
              await apply(size);
              setOpen(false);
            } catch {
              setFailed(true);
            }
          }}
        />
      )}
    </div>
  );
}

function ResolutionEditor({
  display,
  disabled,
  failed,
  apply,
}: Omit<Props, 'active'> & { failed: boolean }) {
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
    setWidth(String(size.width));
    setHeight(String(size.height));
    setLock(size.width / size.height);
    setPreferPortrait(size.width < size.height);
  };
  const edit = (axis: 'width' | 'height', value: string) => {
    if (!/^\d*$/.test(value)) return;
    setPreferPortrait(portrait);
    const horizontal = axis === 'width';
    (horizontal ? setWidth : setHeight)(value);
    if (lock && value) {
      const other = Math.round(Number(value) * (horizontal ? 1 / lock : lock));
      (horizontal ? setHeight : setWidth)(String(other));
    }
  };
  return (
    <form
      className="flex min-w-0 flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid && !disabled) void apply({ width: w, height: h });
      }}
    >
      <div className="flex items-center justify-between">
        <span className="text-13 font-medium">{t('remoteDesktop.viewer.aspectRatio')}</span>
        <Button
          variant="secondary"
          tone="quiet"
          size="sm"
          compact
          disabled={disabled}
          onClick={() => {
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
        optionClassName="px-2 tabular-nums"
        aria-label={t('remoteDesktop.viewer.aspectRatio')}
        value={selected?.value ?? null}
        disabled={disabled}
        options={choices.map(({ value }) => ({ value, label: value }))}
        onValueChange={(value) => {
          const choice = choices.find((item) => item.value === value);
          if (choice) choose(choice.presets[1]);
        }}
      />
      <div className="grid grid-cols-3 gap-1.5">
        {(selected ?? choices[0]).presets.map((size) => {
          const current = w === size.width && h === size.height;
          return (
            <Button
              key={size.width}
              size="md"
              disabled={disabled}
              variant={current ? 'primary' : 'secondary'}
              aria-pressed={current}
              className="px-1 text-12 tabular-nums"
              onClick={() => choose(size)}
            >
              {size.width} × {size.height}
            </Button>
          );
        })}
      </div>
      <div className="flex items-end gap-2">
        <label className="flex min-w-0 flex-1 flex-col gap-1 text-12">
          {t('remoteDesktop.viewer.width')}
          <Input
            inputMode="numeric"
            maxLength={5}
            value={width}
            disabled={disabled}
            inputClassName="tabular-nums"
            onChange={(value) => edit('width', value)}
          />
        </label>
        <Tip text={t('remoteDesktop.viewer.lockRatio')}>
          <Button
            className="w-9 px-0"
            size="lg"
            variant="secondary"
            tone={lock ? 'default' : 'quiet'}
            aria-label={t('remoteDesktop.viewer.lockRatio')}
            aria-pressed={!!lock}
            disabled={disabled || (!lock && !valid)}
            onClick={() => setLock(lock ? null : w / h)}
          >
            {lock ? <Link2 size={17} /> : <Link2Off size={17} />}
          </Button>
        </Tip>
        <label className="flex min-w-0 flex-1 flex-col gap-1 text-12">
          {t('remoteDesktop.viewer.height')}
          <Input
            inputMode="numeric"
            maxLength={5}
            value={height}
            disabled={disabled}
            inputClassName="tabular-nums"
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
      <Button type="submit" variant="cta" disabled={!valid || disabled}>
        {t('remoteDesktop.viewer.applyResolution')}
      </Button>
    </form>
  );
}
