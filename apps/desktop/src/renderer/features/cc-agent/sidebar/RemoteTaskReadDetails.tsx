import { useTranslation } from 'react-i18next';
import { ChevronRight } from 'lucide-react';
import type { TaskReadFailure } from '@/features/device-link/remoteTaskReads';
import type { TaskReadRow } from '@/features/device-link/useMachineSwitcher';

const reasons = {
  timeout: 'ccAgent.sidebar.machineSwitcher.read.timeout',
  disconnected: 'ccAgent.sidebar.machineSwitcher.read.disconnected',
  upgrading: 'ccAgent.sidebar.machineSwitcher.read.upgrading',
  invalid: 'ccAgent.sidebar.machineSwitcher.read.invalid',
  unknown: 'ccAgent.sidebar.machineSwitcher.read.unknown',
} as const satisfies Record<TaskReadFailure, string>;

function keepNoticeFocus(node: HTMLElement | null) {
  if (!node) return;
  return () => {
    const doc = node.ownerDocument;
    if (doc.activeElement !== node) return;
    const scope = node.closest<HTMLElement>('[data-remote-task-notices]');
    queueMicrotask(() => {
      if (!scope?.isConnected || doc.activeElement !== doc.body) return;
      const notices = scope.querySelectorAll<HTMLElement>('[data-remote-task-notice]');
      const next = notices[notices.length - 1] ?? scope.querySelector<HTMLElement>('[data-task-scope-trigger]');
      if (next && !next.closest('[hidden]')) next.focus();
    });
  };
}

export function RemoteTaskReadDetails({ failures, untrusted }: {
  failures: readonly TaskReadRow[];
  untrusted?: ReadonlySet<string>;
}) {
  const { t, i18n } = useTranslation();
  const date = new Intl.DateTimeFormat(i18n.language, { dateStyle: 'short', timeStyle: 'short' });
  return (
    <details className="group mt-1 text-left text-xs leading-relaxed [overflow-wrap:anywhere]">
      <summary
        ref={keepNoticeFocus}
        data-remote-task-notice
        className="inline-flex min-h-6 max-w-full cursor-pointer list-none items-center gap-1 rounded-sm font-medium text-[var(--text-primary)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
      >
        <ChevronRight size={13} aria-hidden className="shrink-0 group-open:rotate-90" />
        {t('ccAgent.sidebar.machineSwitcher.read.details')}
      </summary>
      {failures.map(({ deviceId, status, name, online, lastSuccessAt, failure }) => (
        <div key={deviceId + status} className="mt-2 border-t border-[var(--border-default)] pt-2">
          <p className="font-medium text-[var(--text-primary)]">
            <bdi>{name}</bdi> · {online === undefined
              ? t('ccAgent.sidebar.machineSwitcher.read.unconfirmed')
              : online
                ? t('ccAgent.sidebar.machineSwitcher.read.online')
                : t('ccAgent.sidebar.machineSwitcher.read.offline')}
          </p>
          <p className="mt-1">
            {status === 'archived' && <strong>{t('ccAgent.sidebar.machineSwitcher.read.archived')} · </strong>}
            {untrusted?.has(deviceId)
              ? t('ccAgent.sidebar.machineSwitcher.tasksIdentityUntrusted', { device: name })
              : t(reasons[failure ?? 'unknown'])}
          </p>
          <p className="mt-1 tabular-nums">
            {lastSuccessAt === null
              ? t('ccAgent.sidebar.machineSwitcher.read.never')
              : t('ccAgent.sidebar.machineSwitcher.read.last', { time: date.format(lastSuccessAt) })}
          </p>
        </div>
      ))}
    </details>
  );
}

export function RemoteTaskRecovery({ row }: { row: TaskReadRow }) {
  const { t } = useTranslation();
  return (
    <p
      ref={keepNoticeFocus}
      data-remote-task-notice
      role="status"
      tabIndex={-1}
      className="mx-3 rounded-sm text-xs text-[var(--text-secondary)] [overflow-wrap:anywhere] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
    >
      {row.status === 'archived' && <span>{t('ccAgent.sidebar.machineSwitcher.read.archived')} · </span>}
      {t('ccAgent.sidebar.machineSwitcher.read.recovered', { device: row.name })}
    </p>
  );
}
