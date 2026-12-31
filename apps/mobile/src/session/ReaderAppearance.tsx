import { useLayoutEffect, type ReactNode } from 'react';
import { StatusBar } from 'react-native';
import {
  DEFAULT_READER_DISPLAY,
  READER_PALETTE_MODES,
} from '@cindy/maker-shared/reader-display';
import { ThemeOverrideProvider, type ThemeMode } from '@/theme';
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
  onModeChange,
  children,
}: {
  active: boolean;
  visible?: boolean;
  onModeChange?: (mode: ThemeMode | null) => void;
  children: ReactNode;
}) {
  const { display } = useReaderDisplay();
  const palette = active && display.palette !== 'theme' ? display.palette : null;
  const mode = palette ? READER_PALETTE_MODES[palette] : null;
  const visibleMode = visible ? mode : null;
  useLayoutEffect(() => {
    if (!visibleMode || !onModeChange) return;
    onModeChange(visibleMode);
    return () => onModeChange(null);
  }, [visibleMode, onModeChange]);
  return (
    <ReaderDisplayContext.Provider value={active ? display : DEFAULT_READER_DISPLAY}>
      {visibleMode ? <StatusBar barStyle={visibleMode === 'dark' ? 'light-content' : 'dark-content'} /> : null}
      <ThemeOverrideProvider mode={mode} colors={palette ? readerPalettes[palette] : undefined}>
        {children}
      </ThemeOverrideProvider>
    </ReaderDisplayContext.Provider>
  );
}
