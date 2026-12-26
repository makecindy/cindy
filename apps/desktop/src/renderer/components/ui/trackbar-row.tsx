import type { CSSProperties, ReactNode } from 'react';
import { SETTINGS_HINT } from './settings-rows';

export function TrackbarRow({
  label,
  description,
  descriptionId,
  value,
  scale,
  style,
  children,
}: {
  label: ReactNode;
  description?: string;
  descriptionId?: string;
  value: ReactNode;
  scale?: [string, string];
  style?: CSSProperties;
  children: ReactNode;
}) {
  return (
    <div className="w-full min-w-0 text-12 text-[var(--settings-section-sublabel)] [container-type:inline-size]" style={style}>
      <div
        style={{ display: 'grid' }}
        className="grid-cols-[minmax(0,2fr)_minmax(0,3fr)_fit-content(45%)] items-center gap-x-3 [overflow-wrap:anywhere] [@container(max-width:320px)]:grid-cols-[minmax(0,1fr)_fit-content(65%)]"
      >
        <div className="min-w-0">
          {label}
          {description && <p id={descriptionId} className={SETTINGS_HINT}>{description}</p>}
        </div>
        <div className="min-w-0 [@container(max-width:320px)]:col-span-full [@container(max-width:320px)]:row-start-2">
          {children}
          {scale && (
            <div aria-hidden="true" className="flex justify-between text-11 tabular-nums text-[var(--text-tertiary)]">
              <span>{scale[0]}</span>
              <span>{scale[1]}</span>
            </div>
          )}
        </div>
        {typeof value === 'string' || typeof value === 'number' ? (
          <span className="w-[max(2.5rem,6ch)] text-right tabular-nums">{value}</span>
        ) : value}
      </div>
    </div>
  );
}
