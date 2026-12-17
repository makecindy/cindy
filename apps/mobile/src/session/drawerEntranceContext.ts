import { createContext, useContext } from 'react';

export const DrawerEntranceSettledContext = createContext(true);

export function useDrawerEntranceSettled(): boolean {
  return useContext(DrawerEntranceSettledContext);
}
