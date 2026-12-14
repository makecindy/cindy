import type { CloudInstanceView } from '../../../shared/cloudInstanceControl';

export const stableInstanceState = (view: CloudInstanceView) =>
  view.desiredState !== 'deleted' &&
  !view.upgradeOperation?.active &&
  !view.resourceChanging &&
  view.upgradeState !== 'verifying' &&
  ((view.desiredState === 'running' && view.runtimeState === 'running' && view.ready) ||
    (view.desiredState === 'stopped' && ['stopped', 'missing'].includes(view.runtimeState)) ||
    view.runtimeState === 'error');

export const canChangeInstancePower = (view: CloudInstanceView) =>
  stableInstanceState(view) ||
  (view.loginRequired === true && view.desiredState === 'running' &&
    !view.upgradeOperation?.active && !view.resourceChanging && view.upgradeState !== 'verifying');

export const instanceStatus = (view: CloudInstanceView) =>
  view.upgradeOperation?.active || view.upgradeState === 'verifying'
    ? 'upgrading'
    : view.runtimeState === 'error'
      ? 'error'
      : view.desiredState === 'stopped'
        ? ['stopped', 'missing'].includes(view.runtimeState)
          ? 'asleep'
          : 'stopping'
        : view.runtimeState === 'running' && view.ready
          ? 'running'
          : 'starting';

const UPGRADE_ENDED_PHASES = new Set(['completed', 'cancelled', 'backup-deferred', 'recovery-hold']);
export const instanceUpgrading = (view: CloudInstanceView, linkOffline: boolean) => {
  if (instanceStatus(view) === 'upgrading') return true;
  const operation = view.upgradeOperation;
  return (
    linkOffline &&
    view.desiredState === 'running' &&
    !view.loginRequired &&
    !!operation &&
    (!UPGRADE_ENDED_PHASES.has(operation.phase) ||
      (view.observedAtMs !== null && operation.updatedAtMs > view.observedAtMs))
  );
};

export const canRequestUpgrade = (view: CloudInstanceView) =>
  view.manualUpgrade === true &&
  view.updateAvailable &&
  !view.upgradeOperation?.active &&
  !view.resourceChanging &&
  !view.loginRequired &&
  view.upgradeState !== 'verifying' &&
  view.desiredState === 'running' &&
  view.runtimeState === 'running';

export const UPGRADE_NOTICE_MS = 30 * 60_000;
export const upgradeNoticeVisible = (
  operation: CloudInstanceView['upgradeOperation'],
  now = Date.now(),
) =>
  !!operation &&
  (operation.active ||
    operation.phase === 'recovery-hold' ||
    now - operation.updatedAtMs < UPGRADE_NOTICE_MS);

export type UpgradeOutcome =
  | { kind: 'queued' | 'updating'; offline: boolean }
  | { kind: 'done' }
  | { kind: 'failed'; reason: 'skipped' | 'rolled-back' | 'held' };
export function upgradeOutcome(
  view: CloudInstanceView,
  linkOffline: boolean,
  now = Date.now(),
): UpgradeOutcome | null {
  const operation = view.upgradeOperation;
  if (instanceUpgrading(view, linkOffline))
    return {
      kind: operation?.active && operation.phase === 'requested' ? 'queued' : 'updating',
      offline: linkOffline,
    };
  if (!operation || !upgradeNoticeVisible(operation, now)) return null;
  if (view.upgradeState === 'rolled-back') return { kind: 'failed', reason: 'rolled-back' };
  if (operation.phase === 'recovery-hold') return { kind: 'failed', reason: 'held' };
  if (operation.phase === 'cancelled' || operation.phase === 'backup-deferred')
    return { kind: 'failed', reason: 'skipped' };
  if (operation.phase === 'completed') return { kind: 'done' };
  return null;
}
