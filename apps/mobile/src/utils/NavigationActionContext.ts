import { createContext, type ContextType } from 'react';
import { NavigationContext } from 'expo-router/react-navigation';

export const NavigationActionContext = createContext<ContextType<typeof NavigationContext>>(undefined);
