import type { ReactNode } from 'react';
import { StatusBar } from 'react-native';
import {
  DEFAULT_READER_DISPLAY,
  READER_PALETTE_MODES,
} from '@cindy/maker-shared/reader-display';
import { ThemeOverrideProvider } from '@/theme';
import { readerPalettes } from '@/theme/tokens';
import { ReaderDisplayContext } from './readerMetrics';
import { useReaderDisplay } from './useReaderDisplay';

export function useReaderPageColor(): string | undefined {
  const { palette } = useReaderDisplay().display;
  return palette !== 'theme' ? readerPalettes[palette].surface : undefined;
}

export function ReaderAppearance({
  active,
  visible = true,
  children,
}: {
  active: boolean;
  visible?: boolean;
  children: ReactNode;
}) {
  const { display } = useReaderDisplay();
  const palette = active && display.palette !== 'theme' ? display.palette : null;
  const mode = palette ? READER_PALETTE_MODES[palette] : null;
  return (
    <ReaderDisplayContext.Provider value={active ? display : DEFAULT_READER_DISPLAY}>
      {mode && visible ? <StatusBar barStyle={mode === 'dark' ? 'light-content' : 'dark-content'} /> : null}
      <ThemeOverrideProvider mode={mode} colors={palette ? readerPalettes[palette] : undefined}>
        {children}
      </ThemeOverrideProvider>
    </ReaderDisplayContext.Provider>
  );
}
