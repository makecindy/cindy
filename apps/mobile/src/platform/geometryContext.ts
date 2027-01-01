import { createContext } from 'react';
import type { WindowGeometry } from './windowGeometry';

export const GeometryContext = createContext<WindowGeometry | null>(null);
