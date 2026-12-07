import { useEffect, useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import type { Session } from '@/lib/ccAgent.types';
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@/components/ui/dropdown-menu';
import { loadDeviceLinkExistingProjects } from '@/components/new-chat/remoteExistingProjects';
import { DeviceIcon } from '@/features/remote-device/DeviceIcon';
import type { FolderPickerOption } from '@/components/new-chat/FolderPickerPopover';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { toast } from '@/lib/toast';
import { SessionProjectMoveSubmenu } from './SessionProjectMoveSubmenu';
import { MENU_ITEM_CLASS, MENU_ROW_CLASS } from './menuStyles';
import {
  askRunningTaskMove,
  isRemoteTaskMoveRunning,
  moveTaskAfterTurn,
  remoteTaskMoveWorkers,
  taskMoveTargetName,
} from './runningTaskMove';
import { moveTaskNow } from './taskMoveDispatch';

// Static (non-focusable) loading line laid out like a menu row.
const LOADING_ROW_CLASS = 'flex h-8 select-none items-center gap-2 px-2 text-14 leading-[1.43]';

/** Same source-host business operation for recent projects, dialogue, and the folder picker. */
async function performRemoteTaskProjectMove(session: Session, workingDir: string | null) {
  const device = session.deviceLinkDeviceId;
  if (!device) throw new Error('MIGRATION_FAILED');
  const owner = getDataOwnerGeneration();
  const result = await window.electronAPI.deviceLink
    .taskMigration(device, {
      action: 'move-project',
      sessionId: session.id,
      workingDir,
    })
    .catch((error) => {
      if (String(error).includes('MIGRATION_INVALID_REQUEST'))
        throw new Error('MIGRATION_UNSUPPORTED');
      throw error;
    });
  if (!isDataOwnerGenerationCurrent(owner)) return;
  if (result.projectMove?.sessionId !== session.id) throw new Error('MIGRATION_FAILED');
  // Refresh through the existing remote projection, retaining its push-vs-read race guard.
  const valid = remoteProjectsStore.captureSessionRead(device, session.id);
  const row = (await window.electronAPI.deviceLink.invoke(device, 'local-db:sessions:get', [
    session.id,
  ])) as Session;
  if (!isDataOwnerGenerationCurrent(owner) || !valid()) return;
  if (row?.id !== session.id) throw new Error('MIGRATION_FAILED');
  remoteProjectsStore.mergeDeviceSessions(
    device,
    remoteProjectsStore.getDeviceName(device) ?? device,
    [valid.mergeActivity(row)],
  );
}

/**
 * Moves a task on another computer to one of that computer's projects (or to a chat), with the
 * same feedback from every entry. A running task first asks whether to wait for this turn or stop
 * it, as moves within this computer do.
 */
export function moveRemoteTaskProject(session: Session, workingDir: string | null): Promise<void> {
  return moveTaskNow(session.id, session.deviceLinkDeviceId, () => performRemoteTaskProjectMove(session, workingDir));
}

export async function moveRemoteTaskProjectWhenIdle(
  session: Session,
  workingDir: string | null,
  projects: readonly { path: string; name: string }[],
  /** Absent where no confirmation can be shown (a bare render): the computer refuses a running task. */
  confirmThree: Parameters<typeof askRunningTaskMove>[0] | undefined,
  t: TFunction,
  propagateImmediateError = false,
): Promise<void> {
  const owner = getDataOwnerGeneration();
  const move = async () => {
    await performRemoteTaskProjectMove(session, workingDir);
    if (isDataOwnerGenerationCurrent(owner)) toast.success(t('taskMove.moved'));
  };
  const reportFailure = (error: unknown) => {
    if (!isDataOwnerGenerationCurrent(owner)) return;
    const code = /MIGRATION_[A-Z_]+/.exec(String(error))?.[0];
    toast.error(t(`taskMigration.errors.${code}`, { defaultValue: t('taskMove.failed') }));
  };
  const device = session.deviceLinkDeviceId;
  try {
    if (device && confirmThree) {
      const workers = await remoteTaskMoveWorkers(session, device);
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (isRemoteTaskMoveRunning(session.id, device, workers)) {
        const name = taskMoveTargetName(t, workingDir, projects);
        const choice = await askRunningTaskMove(confirmThree, t, name);
        if (!choice || !isDataOwnerGenerationCurrent(owner)) return;
        moveTaskAfterTurn({
          sessionId: session.id,
          deviceId: device,
          memberIds: [session.id],
          remoteWorkers: workers,
          choice,
          name,
          t,
          move,
          onFailed: reportFailure,
        });
        return;
      }
    }
    await moveTaskNow(session.id, device, move);
  } catch (error) {
    if (propagateImmediateError) throw error;
    reportFailure(error);
  }
}

/**
 * Moves the task: to another project on the computer it is on, or (with `onContinueElsewhere`) to
 * another computer, where picking one opens TaskMoveDialog with that computer chosen.
 */
export function TaskMoveSubmenu({
  session,
  disabled,
  localProjects,
  onBrowseRemote,
  onContinueElsewhere,
}: {
  session: Session;
  disabled: boolean;
  localProjects: ReactNode;
  onBrowseRemote(): void;
  /** Set when the task can continue on another computer. */
  onContinueElsewhere?(deviceId: string): void;
}) {
  const { t } = useTranslation();
  const confirmThree = useOptionalConfirmDialog()?.confirmThree;
  const [open, setOpen] = useState(false);
  const [projects, setProjects] = useState<FolderPickerOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [projectError, setProjectError] = useState(false);
  const [devices, setDevices] = useState<DeviceLinkDeviceView[] | null>(null);
  const [deviceError, setDeviceError] = useState(false);
  const [retry, setRetry] = useState(0);
  const otherComputers = !!onContinueElsewhere;
  useEffect(() => {
    if (!open) return;
    let disposed = false;
    const owner = getDataOwnerGeneration();
    const current = () => !disposed && isDataOwnerGenerationCurrent(owner);
    setLoading(true);
    setProjects([]);
    setProjectError(false);
    setDevices(null);
    setDeviceError(false);
    // The task's own computer is not a destination; phones never run tasks.
    const source = session.deviceLinkDeviceId;
    void Promise.allSettled([
      otherComputers
        ? window.electronAPI.deviceLink
            .listDevices()
            .then(({ devices: list }) => {
              if (current())
                setDevices(
                  list.filter(
                    (d) =>
                      (source ? d.deviceId !== source : !d.isSelf) &&
                      !['ios', 'android'].includes(d.platform ?? ''),
                  ),
                );
            })
            .catch(() => {
              if (current()) setDeviceError(true);
            })
        : Promise.resolve(),
      session.deviceLinkDeviceId
        ? loadDeviceLinkExistingProjects(session.deviceLinkDeviceId)
            .then((rows) => {
              if (current())
                setProjects(
                  rows
                    .filter((row) => row.exists !== false)
                    .map((row) => ({ ...row, description: row.path })),
                );
            })
            .catch(() => {
              if (current()) setProjectError(true);
            })
        : Promise.resolve(),
    ]).then(() => {
      if (current()) setLoading(false);
    });
    return () => {
      disposed = true;
    };
  }, [open, session.deviceLinkDeviceId, retry, otherComputers]);
  const move = (path: string | null) =>
    void moveRemoteTaskProjectWhenIdle(session, path, projects, confirmThree, t);
  return (
    <DropdownMenuSub open={open} onOpenChange={setOpen}>
      <DropdownMenuSubTrigger disabled={disabled} className={MENU_ROW_CLASS}>
        <span className="flex-1">{t('ccAgent.sidebar.sessionMenu.moveToProject')}</span>
        <ChevronRight size={14} className="ml-2 shrink-0 text-[var(--cmd-palette-item-meta)]" />
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent sideOffset={4} className="w-[320px] overflow-hidden">
        {session.deviceLinkDeviceId ? (
          <>
            {loading && <div className={LOADING_ROW_CLASS}>{t('taskMove.loading')}</div>}
            {projectError && (
              <DropdownMenuItem
                className={MENU_ITEM_CLASS}
                onSelect={(e) => {
                  e.preventDefault();
                  setRetry((n) => n + 1);
                }}
              >
                {t('taskMove.retry')}
              </DropdownMenuItem>
            )}
            <SessionProjectMoveSubmenu
              heading={t('taskMove.sourceProjects')}
              projectOptions={projects}
              currentSession={session}
              isDialogue={session.workspaceKind === 'dialogue'}
              onSelectProject={move}
              onBrowseProject={onBrowseRemote}
              onMoveToDialogue={() => move(null)}
            />
          </>
        ) : (
          localProjects
        )}
        {otherComputers && (
          <>
            <DropdownMenuSeparator />
            <div className="px-3 py-1.5 text-xs text-[var(--cmd-palette-item-meta)]">
              {t('taskMove.otherComputers')}
            </div>
            {deviceError ? (
              <DropdownMenuItem
                className={MENU_ITEM_CLASS}
                onSelect={(e) => {
                  e.preventDefault();
                  setRetry((n) => n + 1);
                }}
              >
                {t('taskMove.retry')}
              </DropdownMenuItem>
            ) : devices === null ? (
              <div className={LOADING_ROW_CLASS}>{t('taskMove.loading')}</div>
            ) : devices.length === 0 ? (
              <div className="px-3 py-2 text-sm text-[var(--cmd-palette-item-meta)]">
                {t('taskMigration.noDevices')}
              </div>
            ) : (
              devices.map((device) => (
                <DropdownMenuItem
                  key={device.deviceId}
                  className={MENU_ITEM_CLASS}
                  disabled={!device.online}
                  onSelect={() => onContinueElsewhere?.(device.deviceId)}
                >
                  <span
                    aria-hidden
                    className="inline-flex h-4 w-4 shrink-0 items-center justify-center text-[var(--text-secondary)]"
                  >
                    <DeviceIcon
                      deviceId={device.deviceId}
                      platform={device.platform}
                      isMobile={false}
                      modelLabel={device.deviceInfo?.modelLabel}
                      osVersion={device.deviceInfo?.osVersion}
                      name={device.isSelf ? device.selfName || device.name : device.name}
                      app={device.app}
                      size={14}
                    />
                  </span>
                  {/* The dialog that follows says what moves along and how the task arrives. */}
                  <span className="min-w-0 flex-1 truncate">
                    {t('taskMove.toComputer', { name: device.name })}
                  </span>
                  {device.isSelf && (
                    <span className="ml-2 shrink-0 text-xs text-[var(--cmd-palette-item-meta)]">
                      {t('settings.devices.thisDevice')}
                    </span>
                  )}
                  {!device.online && (
                    <span className="ml-2 shrink-0 text-xs text-[var(--cmd-palette-item-meta)]">
                      {t('taskMove.offline')}
                    </span>
                  )}
                </DropdownMenuItem>
              ))
            )}
          </>
        )}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}
