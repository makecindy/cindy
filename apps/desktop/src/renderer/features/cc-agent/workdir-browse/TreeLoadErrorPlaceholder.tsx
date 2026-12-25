import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';

export function TreeLoadErrorPlaceholder({
  kind,
  onRetry,
}: {
  kind: 'channel-not-allowed' | 'load-failed';
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
      <span className="text-12 text-[var(--text-tertiary)]">
        {t(
          kind === 'channel-not-allowed'
            ? 'rightSidebar.fileBrowser.channelNotAllowed'
            : 'rightSidebar.fileBrowser.loadFailed',
        )}
      </span>
      {kind === 'load-failed' && (
        <Button variant="secondary" size="xs" compact tone="quiet" type="button" onClick={onRetry}>
          {t('ccAgent.workdirBrowse.treeAction.refresh')}
        </Button>
      )}
    </div>
  );
}
