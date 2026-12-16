import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { companionQuotaRows, type CompanionQuotaWindow } from '@cindy/maker-shared/codex-usage-buckets';

export function BuddyQuotaBar({
  model,
  windows,
  stamp,
}: {
  model: string;
  windows: CompanionQuotaWindow[];
  stamp?: number | null;
}) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = React.useState(false);
  const [, tick] = React.useReducer((n) => n + 1, 0);
  React.useEffect(() => {
    const id = setInterval(tick, 15000);
    return () => clearInterval(id);
  }, []);
  const rows = companionQuotaRows(windows, stamp).map((row) => ({
    ...row,
    label:
      row.minutes === 300 ? t('providerAccountUsage.kimi.limit_5h') : t('providerAccountUsage.kimi.limit_7d'),
  }));
  return (
    <div className="min-w-0 px-2 py-1 text-xs tabular-nums text-muted-foreground">
      <button
        type="button"
        className="flex w-full items-center gap-2 rounded hover:text-foreground focus-visible:ring-2"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span className="min-w-0 flex-1 truncate text-left" title={model}>
          {model}
        </span>
        <span>{t('billing.usage.remaining')}</span>
        {rows.map((row) => (
          <span key={row.minutes}>
            {row.label} {row.remaining === null ? '—' : row.remaining + '%'}
          </span>
        ))}
        <span aria-hidden>{open ? '▴' : '▾'}</span>
      </button>
      {open && (
        <div className="flex flex-wrap gap-x-3">
          {rows.map((row) => (
            <span key={row.minutes}>
              {row.label}{' '}
              {row.resetMs === null
                ? '—'
                : t('todaySpend.xai.resetAt', {
                    at: new Date(row.resetMs).toLocaleString(i18n.language, {
                      month: 'numeric',
                      day: 'numeric',
                      hour: '2-digit',
                      minute: '2-digit',
                    }),
                  })}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
