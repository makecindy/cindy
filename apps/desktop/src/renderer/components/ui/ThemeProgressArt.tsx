import { useSyncExternalStore } from 'react';
import { themeService } from '@/themes/theme-service';
import { decorationColorValue } from '@/themes/decorations';

const subscribe = (notify: () => void) => themeService.onDidChangeTheme(notify);
const currentTheme = () => themeService.getCurrentTheme();

export function ThemeProgressArt({ role, value, color }: {
  role: 'plan' | 'capacity'; value: number; color: string;
}) {
  const theme = useSyncExternalStore(subscribe, currentTheme);
  const art = theme?.decorations?.progress?.[role];
  if (!art?.paths?.length) return null;
  const ink = decorationColorValue(id => themeService.getColor(id), art.color, color);
  return (
    <svg aria-hidden="true" width="100%" height="100%" viewBox={art.viewBox.join(' ')} data-theme-progress=""
      fill="none" strokeWidth={art.strokeWidth ?? 1.5} strokeLinecap="round">
      {art.paths.map((d, index) => (
        <g key={index}>
          <path d={d} stroke={ink} opacity={0.3} />
          <path d={d} stroke={ink} pathLength={1} strokeDasharray="1 1" strokeDashoffset={1 - value} />
        </g>
      ))}
    </svg>
  );
}
