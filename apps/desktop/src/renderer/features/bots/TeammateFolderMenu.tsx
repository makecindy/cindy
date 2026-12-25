import { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ChevronDown, ChevronRight, Ellipsis, Folder, FolderPlus, Pencil, FolderMinus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem,
  DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { folderNameTaken, useTeammateFolders, type FolderChange, type TeammateFolder } from './teammateFolders';

type Edit = { type: 'create'; member: string } | { type: 'rename'; id: string; name: string };

export function useTeammateFolderMenu(ownerId: string | null) {
  const { t } = useTranslation();
  const { folders, save } = useTeammateFolders(ownerId);
  const [edit, setEdit] = useState<{ ownerId: string | null; draft: Edit } | null>(null);
  useEffect(() => setEdit(null), [ownerId]);
  const apply = (change: FolderChange) => {
    if (save(change)) return true;
    toast.error(t('bots.folders.failed'));
    return false;
  };
  return {
    folders, apply,
    open: (draft: Edit) => setEdit({ ownerId, draft }),
    dialog: edit && edit.ownerId === ownerId ? (
      <FolderNameDialog draft={edit.draft} folders={folders} close={() => setEdit(null)} apply={apply} />
    ) : null,
  };
}

type Menu = ReturnType<typeof useTeammateFolderMenu>;

export function TeammateFolderMenu({ menu, member }: { menu: Menu; member: string }) {
  const { t } = useTranslation();
  const current = menu.folders.find(folder => folder.members.includes(member))?.id ?? '';
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <Folder size={14} className="mr-2" />
        {t('bots.folders.label')}
        <ChevronRight size={14} className="ml-auto" />
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="max-h-[min(20rem,var(--radix-dropdown-menu-content-available-height))] min-w-40 max-w-64 overflow-y-auto">
        <DropdownMenuItem onSelect={() => menu.open({ type: 'create', member })}>
          <FolderPlus size={14} className="mr-2" />
          {t('bots.folders.create')}
        </DropdownMenuItem>
        {menu.folders.length > 0 && <>
          <DropdownMenuSeparator />
          <DropdownMenuRadioGroup value={current} onValueChange={id => {
            if (id !== current) menu.apply({ type: 'move', member, id: id || null });
          }}>
            <DropdownMenuRadioItem value="">{t('bots.folders.none')}</DropdownMenuRadioItem>
            {menu.folders.map(folder => (
              <DropdownMenuRadioItem key={folder.id} value={folder.id}>
                <span className="truncate" title={folder.name}>{folder.name}</span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </>}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

export function TeammateFolderHeader({ menu, folder, count, attention, selected }: {
  menu: Menu; folder: TeammateFolder; count: number; attention: boolean; selected: boolean;
}) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const remove = async () => {
    const owner = getDataOwnerGeneration();
    const accepted = await confirm({
      title: t('bots.folders.remove'), description: t('bots.folders.removeHint', { name: folder.name }),
      confirmText: t('bots.folders.remove'), cancelText: t('bots.cancel'),
    });
    if (accepted && isDataOwnerGenerationCurrent(owner)) menu.apply({ type: 'remove', id: folder.id });
  };
  const Chevron = folder.collapsed ? ChevronRight : ChevronDown;
  return (
    <div className="group/folder flex items-center rounded-lg pr-2 text-13 text-[var(--sidebar-list-muted)] hover:bg-sidebar-item-hover">
      <button type="button" aria-expanded={!folder.collapsed} title={folder.name}
        className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-lg px-2 text-left hover:text-foreground"
        onClick={() => menu.apply({ type: 'toggle', id: folder.id })}>
        <Chevron size={14} className="shrink-0" />
        <span className={selected && folder.collapsed ? 'truncate font-medium text-foreground' : 'truncate font-medium text-[var(--sidebar-nav-text)]'}>{folder.name}</span>
        <span className="text-12 tabular-nums">{count}</span>
        {attention && folder.collapsed && <span className="size-1.5 shrink-0 rounded-full bg-[var(--error-fg)]" />}
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" aria-label={t('bots.folders.manage', { name: folder.name })}
            className="flex size-6 shrink-0 items-center justify-center rounded-md opacity-0 group-hover/folder:opacity-100 hover:text-foreground focus-visible:opacity-100 data-[state=open]:opacity-100">
            <Ellipsis size={15} />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => menu.open({ type: 'rename', id: folder.id, name: folder.name })}>
            <Pencil size={14} className="mr-2" />{t('bots.folders.rename')}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => void remove()}>
            <FolderMinus size={14} className="mr-2" />{t('bots.folders.remove')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function FolderNameDialog({ draft, folders, close, apply }: {
  draft: Edit; folders: TeammateFolder[]; close: () => void; apply: Menu['apply'];
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(draft.type === 'rename' ? draft.name : '');
  const duplicate = name.trim().toLowerCase() === t('bots.folders.none').toLowerCase()
    || folderNameTaken(folders, name, draft.type === 'rename' ? draft.id : undefined);
  const valid = !!name.trim() && !duplicate;
  return (
    <Dialog.Root open onOpenChange={open => { if (!open) close(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content aria-describedby={undefined}
          onEscapeKeyDown={event => { if (event.isComposing || event.keyCode === 229) event.preventDefault(); }}
          className="modal-panel fixed inset-0 z-modal-raised m-auto h-fit w-[min(360px,calc(100vw-32px))] p-4 outline-none">
          <form onSubmit={event => {
            event.preventDefault();
            if (valid && apply({ ...draft, name: name.trim() })) close();
          }}>
            <Dialog.Title className="mb-3 text-14 font-medium text-[var(--text-primary)]">
              {t(draft.type === 'create' ? 'bots.folders.create' : 'bots.folders.rename')}
            </Dialog.Title>
            <Input size="md" value={name} onChange={setName} maxLength={40}
              aria-label={t('bots.folders.name')} placeholder={t('bots.folders.name')} />
            {duplicate && <p role="alert" className="mt-2 text-12 text-[var(--error-fg)]">{t('bots.folders.duplicate')}</p>}
            <div className="mt-4 flex justify-end gap-2">
              <Button type="button" variant="secondary" size="sm" onClick={close}>{t('bots.cancel')}</Button>
              <Button type="submit" variant="cta" size="sm" disabled={!valid}>
                {t(draft.type === 'create' ? 'bots.folders.createAndMove' : 'bots.save')}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
