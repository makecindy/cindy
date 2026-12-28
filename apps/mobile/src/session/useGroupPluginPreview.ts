import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { groupPluginLink, groupPluginSummary, groupPluginSummaryReference, type GroupPluginPreview } from '@cindy/maker-shared/botGroupChat';
import { readGroupPluginPreview } from '@/plugins/groupPluginShare';

export function useGroupPluginSummary(text: string) {
  const { t } = useTranslation();
  const ref = groupPluginSummaryReference(text);
  const preview = useGroupPluginPreview(ref ?? '', !!ref);
  return groupPluginSummary(text, t('plugins.title'), preview?.plugin ? preview.url : undefined);
}

export function useGroupPluginPreview(body: string, enabled: boolean, active = true) {
  const link = enabled ? groupPluginLink(body) : null;
  const url = link?.organizationPluginId ? undefined : link?.url;
  const [result, setResult] = useState<{ url: string; plugin: GroupPluginPreview }>();
  useEffect(() => {
    if (!active || !url) return;
    let live = true;
    void readGroupPluginPreview(url).then(plugin => { if (live) setResult(plugin ? { url, plugin } : undefined); });
    return () => { live = false; };
  }, [url, active]);
  if (link?.organizationPluginId) return { ...link, plugin: null };
  return link && result && result.url === url ? { ...link, plugin: result.plugin } : null;
}
