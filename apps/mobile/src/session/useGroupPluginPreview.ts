import { useEffect, useEffectEvent, useMemo, useState, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import { useTranslation } from 'react-i18next';
import { groupPluginCaption, resolveGroupPluginLinks, type BotGroupPluginCard, type GroupPluginLinkResult, groupPluginPreviews, groupPluginSummary, groupPluginSummaryReference } from '@cindy/maker-shared/botGroupChat';
import { groupPluginPresentation, groupPluginUrls } from '../../../../packages/maker-shared/src/botGroupPluginPreview';
import { readGroupPluginPreview } from '@/plugins/groupPluginShare';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { useAuth } from '@/auth/AuthContext';
import { BUILD_AUTH_REGION, getMobileEndpointForRealm } from '@/config/env';
import { peekPublicMarketShare, publicMarketPreviewWriter } from '@/plugins/usePluginMarket';

const readPreview = groupPluginPreviews(async url => ({ plugin: await readGroupPluginPreview(url) }), getMobileAuthOwner);

export function useGroupPluginSummary(text: string) {
  const { t } = useTranslation();
  const ref = groupPluginSummaryReference(text);
  const preview = useGroupPluginPreview(ref ?? '', !!ref);
  return groupPluginSummary(text, t('plugins.title'), preview?.links[0]);
}

export function useGroupPluginPreview(body: string, enabled: boolean, card?: BotGroupPluginCard, active = true, deviceId?: string) {
  const caption = enabled ? groupPluginCaption(body, card) : '';
  const { accountGeneration } = useAuth();
  const owner = useSyncExternalStore(subscribeMobileAuthOwner, getMobileAuthOwner);
  const base = caption.includes('/s/') ? getMobileEndpointForRealm(BUILD_AUTH_REGION, 'shareBaseUrl') : '';
  const initial = useMemo(() =>
    groupPluginUrls(caption, base).map(url => ({ url, plugin: peekPublicMarketShare(url, accountGeneration, deviceId) })),
  [caption, base, owner, accountGeneration, deviceId]);
  const [result, setResult] = useState<GroupPluginLinkResult>();
  const links = result?.initial === initial ? result.links : initial;
  const displayed = useEffectEvent(() => links);
  useEffect(() => {
    if (!active || !initial.length) return;
    let cancel: (() => void) | undefined;
    const refresh = () => {
      cancel?.();
      if (!isMobileAuthOwnerCurrent(owner)) return;
      const remember = publicMarketPreviewWriter(accountGeneration, deviceId);
      cancel = resolveGroupPluginLinks(displayed(), url => peekPublicMarketShare(url, accountGeneration, deviceId),
        readPreview, (plugin, url) => remember?.(plugin, url), next => {
          if (isMobileAuthOwnerCurrent(owner)) setResult({ initial, links: next });
        });
    };
    refresh();
    const subscription = AppState.addEventListener('change', state => { if (state === 'active') refresh(); });
    return () => { cancel?.(); subscription.remove(); };
  }, [initial, active, owner, accountGeneration, deviceId]);
  return enabled ? groupPluginPresentation(body, card, links) : null;
}
