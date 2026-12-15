import { createContext, useContext } from 'react';

export const AppearanceMotionContext = createContext(false);
export const useAppearanceReducedMotion = () => useContext(AppearanceMotionContext);
