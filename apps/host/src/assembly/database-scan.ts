import { createDatabaseScanGrants } from '../agent/wave4/databaseScanGrants.js';
import type { createHostConfirmations } from '../host-confirmations.js';

type Ports = Parameters<typeof createDatabaseScanGrants>[0];

export function createDatabaseMaintenanceConfirm(
  confirmations: Pick<ReturnType<typeof createHostConfirmations>, 'confirmDocument'>,
  t: (key: string) => string,
): Ports['confirm'] {
  return (registration, { active, backupEnabled }, scope) => {
    scope.assertCurrent();
    if (scope.registration !== registration) return Promise.resolve(false);
    const title = active ? t('settings.about.storage.dbSlimmingIncludeActiveConfirmTitle')
      : t('settings.about.storage.dbSlimmingConfirmTitle');
    const body = [
      active && t('settings.about.storage.dbSlimmingIncludeActiveConfirmDescription'),
      !backupEnabled && t('settings.about.storage.dbSlimmingConfirmDescriptionWithoutBackup'),
    ].filter(Boolean).join('\n\n');
    return confirmations.confirmDocument(scope, {
      ghostId: 'host.database-maintenance', ghostName: 'Cindy', title, body, danger: true,
      confirmText: t('settings.about.storage.dbSlimmingRestartButton'),
      cancelText: t('settings.about.storage.cancelButton'),
    });
  };
}

export function createHostDatabaseScan(ports: Omit<Ports, 'scanDatabase' | 'captureDocument' | 'confirm'> & {
  confirmations: Pick<ReturnType<typeof createHostConfirmations>, 'captureDocument' | 'confirmDocument'>;
  translate(key: string): string;
}) {
  const { confirmations, translate: t } = ports;
  return createDatabaseScanGrants({
    authority: ports.authority,
    admission: () => ports.admission(),
    ownerLeaseRetired: ports.ownerLeaseRetired,
    get startup() { return ports.startup; },
    executor: ports.executor && (() => ports.executor!()),
    canSchedule: () => process.env.XDT_PASSIVE_SHARED_USER_DATA !== '1' && !!ports.canSchedule?.(),
    relaunch: ports.relaunch && (id => ports.relaunch!(id)),
    captureDocument: (...args) => confirmations.captureDocument(...args),
    confirm: createDatabaseMaintenanceConfirm(confirmations, t),
  });
}

export function createHostDatabaseScanOwner(ports: Omit<Parameters<typeof createHostDatabaseScan>[0],
  'startup' | 'canSchedule' | 'relaunch' | 'executor'> & { executor: NonNullable<Ports['executor']> }) {
  return createHostDatabaseScan({ ...ports, executor: () => ports.executor() });
}
