import type { BotImPluginConnectionView } from '../../../shared/botImConnection';
import { useBotTranslation } from './botPronounContext';

export function BotImPluginConnectionStatus({ connection }: { connection: BotImPluginConnectionView }) {
  const { t } = useBotTranslation();
  const { availability, status } = connection;
  const enabled = availability === 'enabled';
  const dotColor = !enabled ? 'var(--text-disabled)' : status.kind === 'connected'
    ? 'var(--settings-badge-connected)' : status.kind === 'error' ? 'var(--error-fg)' : 'var(--settings-badge-needs-config)';

  return (
    <div className="min-w-0 text-12 text-[var(--text-secondary)]">
      <p className="flex items-center gap-1.5">
        <span aria-hidden className="size-1.5 shrink-0 rounded-full" style={{ backgroundColor: dotColor }} />
        {enabled ? t(`bots.channels.status.${status.kind}`) : t(`bots.channels.plugin.${availability}`)}
      </p>
      {enabled && status.detail ? <p className="break-words">{status.detail}</p> : null}
    </div>
  );
}
