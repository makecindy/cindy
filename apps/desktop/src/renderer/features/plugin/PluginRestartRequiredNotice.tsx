import { useTranslation } from 'react-i18next';

import { pluginRestartRequiredKey } from '@/cindy-brain/installErrorKey';
import { HostServiceRestartButton } from '@/components/HostServiceRestartButton';

export function PluginRestartRequiredNotice() {
  const { t } = useTranslation();
  return (
    <div role="status" className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2">
      <p className="text-13 text-[var(--warning-fg)]">{t(pluginRestartRequiredKey())}</p>
      <HostServiceRestartButton />
    </div>
  );
}
