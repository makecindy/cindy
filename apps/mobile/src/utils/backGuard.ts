import type { useRouter } from 'expo-router';

type Router = ReturnType<typeof useRouter>;

export function goBackGuarded(router: Router, fallback: Parameters<Router['replace']>[0] = '/'): void {
  const canGoBack = (router as { canGoBack?: () => boolean }).canGoBack?.() === true;
  if (canGoBack) {
    router.back();
    return;
  }
  router.replace(fallback);
}
