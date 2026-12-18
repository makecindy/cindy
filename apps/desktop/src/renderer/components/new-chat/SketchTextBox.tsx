import { useRef, type PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { SCREENSHOT_INK } from '@/features/region-screenshot/screenshotColors';
import { FONT, HEIGHT, TEXT_LINE_HEIGHT, textHandles, WIDTH, type Point, type TextHandle, type TextMark } from './sketch';

interface Props {
  label: TextMark;
  onChange: (patch: Partial<TextMark>) => void;
  onResize: (initial: TextMark, handle: TextHandle, delta: Point) => void;
  onDone: () => void;
}

export function SketchTextBox({ label, onChange, onResize, onDone }: Props) {
  const { t } = useTranslation();
  const drag = useRef<{
    id: number; handle?: TextHandle; x: number; y: number; scale: number; initial: TextMark;
  } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);

  function start(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !event.isPrimary || drag.current) return;
    const width = box.current?.parentElement?.getBoundingClientRect().width;
    if (!width) return;
    const handle = (event.target as HTMLElement).dataset.handle as TextHandle | undefined;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = {
      id: event.pointerId, handle, initial: label,
      x: event.clientX, y: event.clientY, scale: WIDTH / width,
    };
  }

  function move(event: PointerEvent) {
    const state = drag.current;
    if (state?.id !== event.pointerId) return;
    const { initial, scale, handle } = state;
    const dx = (event.clientX - state.x) * scale;
    const dy = (event.clientY - state.y) * scale;
    if (handle) onResize(initial, handle, { x: dx, y: dy });
    else onChange({ at: { x: initial.at.x + dx, y: initial.at.y + dy } });
  }

  return (
    <div ref={box} role="group" aria-label={t('sketch.move')} tabIndex={0}
      className="absolute -translate-y-1/2 cursor-move touch-none border p-1.5"
      style={{
        borderColor: SCREENSHOT_INK.blue,
        left: `calc(${label.at.x / WIDTH * 100}% - 7px)`,
        top: `${label.at.y / HEIGHT * 100}%`,
        width: `calc(${label.width / WIDTH * 100}% + 14px)`,
      }}
      onPointerDown={start}
      onPointerMove={move}
      onLostPointerCapture={event => {
        if (drag.current?.id === event.pointerId) drag.current = null;
      }}
      onDoubleClick={() => {
        input.current?.focus();
        input.current?.select();
      }}
      onKeyDown={event => {
        if (event.target !== event.currentTarget) return;
        const delta = event.shiftKey ? 10 : 1;
        const dx = event.key === 'ArrowLeft' ? -delta : event.key === 'ArrowRight' ? delta : 0;
        const dy = event.key === 'ArrowUp' ? -delta : event.key === 'ArrowDown' ? delta : 0;
        if (!dx && !dy) return;
        event.preventDefault();
        onChange({ at: { x: label.at.x + dx, y: label.at.y + dy } });
      }}
    >
      <input ref={input} autoFocus aria-label={t('regionScreenshot.tools.text')} value={label.text}
        maxLength={120} spellCheck={false}
        className="block origin-left cursor-move bg-transparent p-0 outline-none"
        style={{
          font: `${label.size / WIDTH * 100}cqw/${TEXT_LINE_HEIGHT} ${FONT}`, color: label.color,
          width: `${100 / label.scaleX}%`, transform: `scaleX(${label.scaleX})`,
        }}
        onChange={event => onChange({ text: event.target.value })}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) onDone();
        }}
      />
      {(Object.keys(textHandles) as TextHandle[]).map(handle => {
        const [x, y] = textHandles[handle];
        return (
          <span key={handle} data-handle={handle} aria-hidden="true"
            className="absolute grid size-3 -translate-x-1/2 -translate-y-1/2 place-items-center"
            style={{ left: `${(x + 1) * 50}%`, top: `${(y + 1) * 50}%`, cursor: `${handle}-resize` }}>
            <span className="pointer-events-none size-2 rounded-sm border"
              style={{ borderColor: SCREENSHOT_INK.blue, backgroundColor: SCREENSHOT_INK.white }} />
          </span>
        );
      })}
    </div>
  );
}
