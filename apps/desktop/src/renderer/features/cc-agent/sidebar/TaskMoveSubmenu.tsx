import { useEffect, useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { Session } from '@/lib/ccAgent.types';
import {
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@/components/ui/dropdown-menu';
import { loadDeviceLinkExistingProjects } from '@/components/new-chat/remoteExistingProjects';
import type { FolderPickerOption } from '@/components/new-chat/FolderPickerPopover';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { toast } from '@/lib/toast';
import { SessionProjectMoveSubmenu } from './SessionProjectMoveSubmenu';
import { MENU_ITEM_CLASS, MENU_ROW_CLASS } from './menuStyles';

// Static (non-focusable) loading line laid out like a menu row.
const LOADING_ROW_CLASS = 'flex h-8 select-none items-center gap-2 px-2 text-14 leading-[1.43]';

/** Same source-host business operation for recent projects, dialogue, and the folder picker. */
export async function moveRemoteTaskProject(session: Session, workingDir: string | null) {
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

/** Moves the task to another project on the computer it is on. Other computers: TaskMoveDialog. */
export function TaskMoveSubmenu({
  session,
  disabled,
  localProjects,
  onBrowseRemote,
}: {
  session: Session;
  disabled: boolean;
  localProjects: ReactNode;
  onBrowseRemote(): void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [projects, setProjects] = useState<FolderPickerOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [projectError, setProjectError] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!open) return;
    let disposed = false;
    const owner = getDataOwnerGeneration();
    const current = () => !disposed && isDataOwnerGenerationCurrent(owner);
    setLoading(true);
    setProjects([]);
    setProjectError(false);
    void Promise.allSettled([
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
  }, [open, session.deviceLinkDeviceId, retry]);
  const move = (path: string | null) => {
    const owner = getDataOwnerGeneration();
    void moveRemoteTaskProject(session, path)
      .then(() => {
        if (isDataOwnerGenerationCurrent(owner)) toast.success(t('taskMove.moved'));
      })
      .catch((error) => {
        if (!isDataOwnerGenerationCurrent(owner)) return;
        const code = /MIGRATION_[A-Z_]+/.exec(String(error))?.[0];
        toast.error(t(`taskMigration.errors.${code}`, { defaultValue: t('taskMove.failed') }));
      });
  };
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
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

