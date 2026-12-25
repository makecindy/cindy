import { useCallback, useState } from 'react';

type SheetBodyPhase = 'hidden' | 'shown' | 'closing';

export function useSheetBodyMounted(visible: boolean): [boolean, () => void] {
  const [phase, setPhase] = useState<SheetBodyPhase>(visible ? 'shown' : 'hidden');
  if (visible && phase !== 'shown') setPhase('shown');
  if (!visible && phase === 'shown') setPhase('closing');
  const settle = useCallback(() => setPhase((current) => (current === 'closing' ? 'hidden' : current)), []);
  return [phase !== 'hidden', settle];
}
