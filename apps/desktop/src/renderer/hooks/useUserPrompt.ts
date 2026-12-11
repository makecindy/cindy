import { useCallback, useEffect, useState } from 'react';

import {
  getUserPrompt,
  setUserPrompt,
  subscribeUserPrompt,
} from '@/lib/userPromptStore';

export function useUserPrompt(): {
  value: string;
  setValue: (next: string) => void;
} {
  const [value, setValueState] = useState<string>(getUserPrompt);

  const setValue = useCallback((next: string) => {
    setUserPrompt(next);
  }, []);

  useEffect(() => subscribeUserPrompt(setValueState), []);

  return { value, setValue };
}
