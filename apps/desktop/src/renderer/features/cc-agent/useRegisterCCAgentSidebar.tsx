import { useMemo } from 'react';

import { useRegisterSidebarUpper } from '../feature-context';
import { CCAgentSidebarUpper } from './CCAgentSidebarUpper';

export function useRegisterCCAgentSidebar(): void {
  const upper = useMemo(() => <CCAgentSidebarUpper />, []);
  useRegisterSidebarUpper(upper);
}
