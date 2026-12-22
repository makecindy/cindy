import { createContext, useContext } from 'react';
import { DEFAULT_READING_SCALE, READING_SCALE_VALUES, type ReadingScale } from './tokens';

export const ReadingScaleContext = createContext<ReadingScale>(DEFAULT_READING_SCALE);

export function useReadingScale() {
  return useContext(ReadingScaleContext);
}

export function useReadingMultiplier() {
  return READING_SCALE_VALUES[useReadingScale()];
}
