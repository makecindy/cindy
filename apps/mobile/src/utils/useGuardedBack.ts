import { useCallback, useEffect, useRef } from 'react';
import { useNavigation, usePathname, useRouter } from 'expo-router';

import { goBackGuarded } from './backGuard';

type Router = ReturnType<typeof useRouter>;

export const BACK_VERIFY_DELAY_MS = 200;

export function useGuardedBack(fallback: Parameters<Router['replace']>[0] = '/'): () => void {
  const router = useRouter();
  const navigation = useNavigation();
  const pathname = usePathname();
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;
  const verifyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (verifyTimerRef.current) clearTimeout(verifyTimerRef.current);
  }, []);
  return useCallback(() => {
    const before = pathnameRef.current;
    goBackGuarded(router, fallback);
    if (verifyTimerRef.current) clearTimeout(verifyTimerRef.current);
    verifyTimerRef.current = setTimeout(() => {
      verifyTimerRef.current = null;
      if (pathnameRef.current === before && navigation.isFocused()) router.replace(fallback);
    }, BACK_VERIFY_DELAY_MS);
  }, [fallback, navigation, router]);
}
