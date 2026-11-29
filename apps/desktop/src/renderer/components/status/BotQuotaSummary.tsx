import type { ReactNode } from 'react';
import { useChipMetricPreferences } from '@/hooks/useChipMetricPreferences';

/** Hiding the summary unmounts its quota readers as well as the visible chip. */
export function BotQuotaSummary({ visible, children }: { visible: boolean; children: ReactNode }) {
  const { botQuotaEnabled } = useChipMetricPreferences();
  return visible && botQuotaEnabled ? <>{children}</> : null;
}
