import { createContext, useContext, useState, type Dispatch, type SetStateAction } from 'react';

export const HomePopupsDismissedContext = createContext(false);

export function useHomePopupState<T>(closed: T): readonly [T, Dispatch<SetStateAction<T>>] {
  const dismissed = useContext(HomePopupsDismissedContext);
  const [value, setValue] = useState<T>(() => closed);
  if (dismissed && value !== closed) setValue(() => closed);
  return [dismissed ? closed : value, setValue];
}
