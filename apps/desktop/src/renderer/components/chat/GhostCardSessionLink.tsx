import { useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { isScopedPeer } from '@cindy/device-link';
import { parseGhostCardSessionLink } from '@cindy/maker-shared/ghost-card-form';
import { buildSessionDeepLink } from '@/lib/deepLink';
import { useSessionLinkTarget } from './SessionLinkChip';
import { isSeparateLinkActivation } from './linkInteraction';
import { toast } from '@/lib/toast';

export function GhostCardSessionLink({
  element,
  href,
  defaultDeviceId,
}: {
  element: HTMLElement;
  href?: string;
  defaultDeviceId?: string;
}) {
  const rawHref = href ?? element.dataset.ghostSessionLink ?? element.dataset.ghostLink ?? '';
  const resolvedHref = useMemo(() => {
    const parsed = parseGhostCardSessionLink(rawHref);
    if (!parsed || parsed.deviceId || !defaultDeviceId || isScopedPeer(defaultDeviceId)) return rawHref;
    return buildSessionDeepLink(parsed.sessionId, { deviceId: defaultDeviceId });
  }, [rawHref, defaultDeviceId]);
  const { openTarget, navigationMode } = useSessionLinkTarget(resolvedHref);
  const { t } = useTranslation();
  useEffect(() => {
    const open = (event: Event) => {
      event.preventDefault();
      event.stopPropagation();
      if ((element as HTMLButtonElement).disabled || element.getAttribute('aria-disabled') === 'true') return;
      const mouse = event as MouseEvent;
      void openTarget(navigationMode === 'sidebar-embedded' || isSeparateLinkActivation(mouse))
        .catch(() => toast.error(t('chat.ghostCall.linkOpenFailed')));
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Enter' || event.key === ' ') open(event);
    };
    const aux = (event: MouseEvent) => {
      if (event.button === 1) open(event);
    };
    element.addEventListener('click', open);
    element.addEventListener('auxclick', aux);
    element.addEventListener('keydown', key);
    return () => {
      element.removeEventListener('click', open);
      element.removeEventListener('auxclick', aux);
      element.removeEventListener('keydown', key);
    };
  }, [element, openTarget, navigationMode, t]);
  return null;
}
