import { useId, useState, type ReactNode } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ChevronDown, ChevronRight, EllipsisVertical, Layers, Pencil, Plus, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import type { Session } from '@/lib/ccAgent.types';
import {
  PROJECT_FOLDER_NAME_LIMIT,
  type SidebarProjectFolder,
} from '../../lib/sidebarProjectFolders';
import type { SessionLampAggregate } from '../../lib/sessionLampAggregation';
import { SectionCollapse } from '../SectionCollapse';
import { SidebarRightStatusIndicator } from '../SidebarRightStatusIndicator';
import { MENU_ITEM_CLASS } from '../menuStyles';
import { useExpandLocatedGroup } from '../useSidebarSessionLocator';

export function ProjectFolderMenu({
  folders,
  currentId,
  onCreate,
  onMove,
}: {
  folders: readonly SidebarProjectFolder[];
  currentId: string | null;
  onCreate: () => void;
  onMove: (id: string | null) => void;
}) {
  const { t } = useTranslation();
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger className={MENU_ITEM_CLASS}>
        <Layers className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        {t('ccAgent.sidebar.projectFolder.move')}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="max-h-[min(18rem,var(--radix-dropdown-menu-content-available-height))] max-w-60 overflow-y-auto">
        <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={onCreate}>
          <Plus className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          {t('ccAgent.sidebar.projectFolder.create')}
        </DropdownMenuItem>
        {folders.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuRadioGroup value={currentId ?? ''} onValueChange={(id) => onMove(id || null)}>
              <DropdownMenuRadioItem value="">{t('ccAgent.sidebar.projectFolder.ungrouped')}</DropdownMenuRadioItem>
              {folders.map((folder) => (
                <DropdownMenuRadioItem key={folder.id} value={folder.id}>
                  <span className="min-w-0 truncate" title={folder.name}>{folder.name}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </>
        )}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

export function ProjectFolder({
  folder,
  sessions,
  lamp,
  onCollapse,
  onRename,
  onRemove,
  children,
}: {
  folder: SidebarProjectFolder;
  sessions: readonly Session[];
  lamp?: SessionLampAggregate;
  onCollapse: (collapsed: boolean) => void;
  onRename: () => void;
  onRemove: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const contentsId = useId();
  useExpandLocatedGroup(folder.collapsed, sessions, () => onCollapse(false));
  const Chevron = folder.collapsed ? ChevronRight : ChevronDown;

  return (
    <div className="min-w-0" data-sidebar-project-folder={folder.id}>
      <div className="flex h-8 min-w-0 items-center rounded-full pr-1 hover:bg-sidebar-item-hover">
        <button
          type="button"
          aria-expanded={!folder.collapsed}
          aria-controls={contentsId}
          aria-label={folder.name}
          data-scroll-key={`project-folder:${folder.id}`}
          className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-full pl-3 text-left text-sm font-semibold text-[var(--sidebar-nav-text)] focus-visible:outline focus-visible:outline-1"
          onClick={() => onCollapse(!folder.collapsed)}
        >
          <Chevron size={13} aria-hidden="true" className="shrink-0" />
          <Layers size={15} aria-hidden="true" className="shrink-0 text-[var(--sidebar-list-muted)]" />
          <span className="min-w-0 flex-1 truncate" title={folder.name}>{folder.name}</span>
          {folder.collapsed && lamp?.running && <SidebarRightStatusIndicator kind="running" isActive={false} />}
          {folder.collapsed && lamp?.dotTone && <SidebarRightStatusIndicator kind={lamp.dotTone} isActive={false} />}
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={t('ccAgent.sidebar.projectFolder.actions', { name: folder.name })}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--sidebar-action-icon)] hover:bg-sidebar-item-hover focus-visible:outline focus-visible:outline-1"
            >
              <EllipsisVertical size={14} aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={onRename}>
              <Pencil className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              {t('ccAgent.sidebar.projectFolder.rename')}
            </DropdownMenuItem>
            <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={onRemove}>
              <Trash2 className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              {t('ccAgent.sidebar.projectFolder.remove')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <SectionCollapse id={contentsId} collapsed={folder.collapsed}>
        <div className="flex flex-col gap-1 pl-3">{children}</div>
      </SectionCollapse>
    </div>
  );
}

export function ProjectFolderNameDialog({
  initialName,
  onClose,
  onSave,
}: {
  initialName?: string;
  onClose: () => void;
  onSave: (name: string) => void;
}) {
  const { t } = useTranslation();
  const [value, setValue] = useState(initialName ?? '');
  const title = initialName === undefined
    ? t('ccAgent.sidebar.projectFolder.create')
    : t('ccAgent.sidebar.projectFolder.rename');

  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          aria-describedby={undefined}
          className="modal-panel fixed left-1/2 top-1/2 z-modal-raised w-[min(360px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 p-4 outline-none"
        >
          <Dialog.Title className="text-16 font-medium text-[var(--confirm-title)]">{title}</Dialog.Title>
          <form
            className="mt-4 flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (value.trim()) onSave(value.trim());
            }}
          >
            <FormField label={t('ccAgent.sidebar.projectFolder.name')}>
              {(control) => <Input {...control} value={value} onChange={setValue} maxLength={PROJECT_FOLDER_NAME_LIMIT} />}
            </FormField>
            <div className="flex justify-end gap-2">
              <Dialog.Close asChild>
                <Button type="button" variant="secondary" palette="confirmation">
                  {t('ccAgent.sidebar.newProjectDialog.cancel')}
                </Button>
              </Dialog.Close>
              <Button type="submit" palette="confirmation" disabled={!value.trim()}>
                {t('ccAgent.sidebar.projectFolder.save')}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
