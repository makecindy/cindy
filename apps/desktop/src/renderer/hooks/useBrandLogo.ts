import { useIsDarkMode } from '@/components/markdown/useIsDarkMode';

import logoLight from '@/assets/logo-light.png';
import logoDark from '@/assets/logo-dark.png';

export { logoLight, logoDark };

export function useBrandLogo(): string {
  return useIsDarkMode() ? logoDark : logoLight;
}
