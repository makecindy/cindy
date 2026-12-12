import { useEffect, useState } from 'react';

import { useDocumentVisible } from '@/hooks/useWindowVisible';
import { HIDDEN_ANIMATION_ATTR } from '@/lib/hiddenAnimationGate';

export function useLiveQuotaForeground(live: boolean): boolean {
  const visible = useDocumentVisible(live);
  const [nativeVisible, setNativeVisible] = useState(
    () => typeof document === 'undefined' || !document.documentElement.hasAttribute(HIDDEN_ANIMATION_ATTR),
  );
  useEffect(() => {
    if (!live) return;
    const update = () => setNativeVisible(!document.documentElement.hasAttribute(HIDDEN_ANIMATION_ATTR));
    update();
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: [HIDDEN_ANIMATION_ATTR] });
    return () => observer.disconnect();
  }, [live]);
  return visible && nativeVisible;
}
