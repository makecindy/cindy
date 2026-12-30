import { forwardRef, type CSSProperties, type HTMLAttributes } from 'react';
import { READER_LINE_SPACING_FACTORS, READER_PALETTE_MODES } from '@cindy/maker-shared/reader-display';

import { useReaderDisplay } from '@/hooks/useReaderDisplay';
import { cn } from '@/lib/utils';

import './reader-display.css';

export const ReaderSurface = forwardRef<
  HTMLDivElement,
  HTMLAttributes<HTMLDivElement> & { rendered?: boolean }
>(function ReaderSurface({ rendered = false, className, style, ...props }, ref) {
  const { display } = useReaderDisplay();
  const dark = rendered && display.palette !== 'theme' && READER_PALETTE_MODES[display.palette] === 'dark';
  return (
    <div
      ref={ref}
      {...props}
      data-reader-palette={display.palette === 'theme' ? undefined : display.palette}
      className={cn(className, rendered && 'reader-surface-rendered', dark && 'dark')}
      style={
        {
          ...style,
          '--reader-scale': display.fontScale,
          '--reader-leading': READER_LINE_SPACING_FACTORS[display.lineSpacing],
        } as CSSProperties
      }
    />
  );
});
