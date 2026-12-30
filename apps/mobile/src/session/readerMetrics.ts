import { createContext, useContext, useMemo } from 'react';
import {
  DEFAULT_READER_DISPLAY,
  READER_LINE_SPACING_FACTORS,
  type ReaderDisplay,
} from '@cindy/maker-shared/reader-display';

export const ReaderDisplayContext = createContext<ReaderDisplay>(DEFAULT_READER_DISPLAY);

export function useReaderMetrics(): { scale: number; leading: number } {
  const { fontScale, lineSpacing } = useContext(ReaderDisplayContext);
  return useMemo(
    () => ({ scale: fontScale, leading: READER_LINE_SPACING_FACTORS[lineSpacing] }),
    [fontScale, lineSpacing],
  );
}
