import { Fragment, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ChevronDown, ChevronRight, Folder, FolderPlus, MoreHorizontal, Pencil, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { SectionCollapse } from '@/features/cc-agent/sidebar/SectionCollapse';
import { teammateCanMoveFolder, teammateFolderPath, type TeammateFolder, type TeammateOrganization, type TeammateOrganizationAction } from './teammateOrganization';

export type TeammateFolderDialogRequest =
  | { kind: 'create'; parentId: string | null }
  | { kind: 'rename' | 'move-folder' | 'delete'; folder: TeammateFolder }
  | { kind: 'move-buddy'; key: string; name: string; mergedCindyMembers?: readonly string[] };

type MoveAction = Extract<TeammateOrganizationAction, { type: 'move-buddy' | 'move-folder' }>;

export function TeammateFolderDialog({ request, organization, submit, close, restoreFocus }: {
  request: TeammateFolderDialogRequest;
  organization: TeammateOrganization;
  submit: (action: TeammateOrganizationAction) => boolean;
  close: () => void;
  restoreFocus: (move?: MoveAction) => void;
}) {
  const { t } = useTranslation();
  const { folders, membership } = organization;
  const [name, setName] = useState(request.kind === 'rename' ? request.folder.name : '');
  const moving = request.kind === 'move-folder' || request.kind === 'move-buddy';
  const parentId = request.kind === 'move-folder' ? folders.find(folder => folder.id === request.folder.id)?.parentId
    : request.kind === 'move-buddy' ? membership[request.key] ?? null : null;
  const [chosenDestination, setChosenDestination] = useState<string>();
  const destination = chosenDestination ?? parentId ?? 'root';
  const [error, setError] = useState(false);
  const initial = useRef<HTMLElement | null>(null);
  const completedMove = useRef<MoveAction>(undefined);
  const inputId = useId();
  const title = request.kind === 'create' ? t(request.parentId ? 'bots.folders.createChild' : 'bots.folders.create')
    : request.kind === 'rename' ? t('bots.folders.rename')
      : request.kind === 'delete' ? t('bots.folders.delete')
        : t(request.kind === 'move-buddy' ? 'bots.folders.moveBuddy' : 'bots.folders.move');
  const rootLabel = t(request.kind === 'move-folder' ? 'bots.folders.root' : 'bots.folders.ungrouped');
  const path = (id: string | null | undefined) => teammateFolderPath(folders, id)
    .map(({ name }) => name.includes('/') || name.includes('"') || (moving && name === rootLabel) ? JSON.stringify(name) : name)
    .join(' / ');
  const description = request.kind === 'delete' ? t('bots.folders.deleteDescription', { name: request.folder.name })
    : request.kind === 'move-buddy' ? request.name + ' · ' + (path(parentId) || rootLabel)
      : request.kind === 'move-folder' ? path(request.folder.id)
        : request.kind === 'create' ? path(request.parentId) : '';

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    const target = destination === 'root' ? null : destination;
    if (moving && target === parentId) { close(); return; }
    let action: TeammateOrganizationAction;
    switch (request.kind) {
      case 'create': action = { type: 'create', folder: { id: Array.from(crypto.getRandomValues(new Uint32Array(4)), value => value.toString(16).padStart(8, '0')).join(''), name, parentId: request.parentId, collapsed: false } }; break;
      case 'rename': action = { type: 'rename', id: request.folder.id, name }; break;
      case 'delete': action = { type: 'delete', id: request.folder.id }; break;
      case 'move-folder': action = { type: 'move-folder', id: request.folder.id, parentId: target }; break;
      case 'move-buddy': action = { type: 'move-buddy', key: request.key, folderId: target, mergedCindyMembers: request.mergedCindyMembers }; break;
    }
    if (!submit(action)) { setError(true); return; }
    if (action.type === 'move-buddy' || action.type === 'move-folder') completedMove.current = action;
    close();
  };

  return (
    <Dialog.Root open onOpenChange={open => { if (!open) close(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-modal-raised m-auto h-fit max-h-[85vh] w-[min(400px,calc(100vw-32px))] overflow-y-auto p-4 outline-none"
          onOpenAutoFocus={event => { event.preventDefault(); (initial.current ?? document.getElementById(inputId))?.focus(); }}
          onCloseAutoFocus={event => { event.preventDefault(); restoreFocus(completedMove.current); }}
          onEscapeKeyDown={event => { if (event.isComposing || event.keyCode === 229) event.preventDefault(); }}
        >
          <form onSubmit={onSubmit}>
            <Dialog.Title className="text-18 font-medium text-[var(--confirm-title)]">{title}</Dialog.Title>
            <Dialog.Description className={description ? 'mt-1 break-words text-13 text-[var(--confirm-desc)]' : 'sr-only'}>
              {description || title}
            </Dialog.Description>
            {request.kind === 'create' || request.kind === 'rename' ? (
              <div className="mt-4">
                <FormField label={t('bots.folders.name')} required>
                  {control => <Input {...control} size="md" inputRef={node => { initial.current = node; }}
                    value={name} maxLength={40} onChange={value => { setName(value); setError(false); }}
                    onKeyDown={event => {
                      if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
                    }} />}
                </FormField>
              </div>
            ) : moving ? (
              <div className="mt-4 flex min-w-0 flex-col gap-1">
                <label htmlFor={inputId} className="text-13 font-medium">{t('bots.folders.destination')}</label>
                <Select id={inputId} label={t('bots.folders.destination')} width="full" truncateOptions
                  value={destination} onValueChange={value => { setChosenDestination(value); setError(false); }}
                  options={[{ value: 'root', label: rootLabel }, ...folders.map(folder => ({
                    value: folder.id,
                    label: path(folder.id),
                    disabled: request.kind === 'move-folder' && !teammateCanMoveFolder(folders, request.folder.id, folder.id),
                  }))]} />
              </div>
            ) : null}
            {error && <p role="alert" className="mt-2 text-13 text-[var(--error-fg)]">{t('bots.folders.saveFailed')}</p>}
            <div className="mt-4 flex justify-end gap-2">
              <Button ref={node => { if (request.kind === 'delete') initial.current = node; }} type="button" variant="secondary" onClick={close}>
                {t('logic.confirm.cancel')}
              </Button>
              <Button type="submit" disabled={(request.kind === 'create' || request.kind === 'rename') && !name.trim()}
                {...(request.kind === 'delete' ? { tone: 'danger' as const } : {})}>
                {t(request.kind === 'delete' ? 'bots.folders.delete' : 'bots.folders.save')}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

type Entry = { key: string; node: ReactNode; folderId?: string; pinned: boolean };

export function TeammateFolderList({ folders, entries, toggle, edit }: {
  folders: readonly TeammateFolder[];
  entries: readonly Entry[];
  toggle: (folder: TeammateFolder) => void;
  edit: (request: TeammateFolderDialogRequest, origin: HTMLElement | null) => void;
}) {
  const { t } = useTranslation();
  const prefix = useId();
  const childrenByParent = new Map<string | null, TeammateFolder[]>();
  const entriesByFolder = new Map<string | undefined, Entry[]>();
  for (const folder of folders) {
    const children = childrenByParent.get(folder.parentId) ?? [];
    children.push(folder);
    childrenByParent.set(folder.parentId, children);
  }
  for (const entry of entries) {
    const members = entriesByFolder.get(entry.folderId) ?? [];
    members.push(entry);
    entriesByFolder.set(entry.folderId, members);
  }
  const counts = new Map<string, number>();
  const countMembers = (folder: TeammateFolder): number => {
    const count = (entriesByFolder.get(folder.id)?.length ?? 0) +
      (childrenByParent.get(folder.id) ?? []).reduce((sum, child) => sum + countMembers(child), 0);
    counts.set(folder.id, count);
    return count;
  };
  const roots = childrenByParent.get(null) ?? [];
  roots.forEach(countMembers);
  const renderEntries = (members: readonly Entry[]) => members.filter(entry => !entry.pinned).map(entry =>
    <Fragment key={entry.key}>{entry.node}</Fragment>);
  const renderFolder = (folder: TeammateFolder, depth: number): ReactNode => {
    const children = childrenByParent.get(folder.id) ?? [];
    const members = entriesByFolder.get(folder.id) ?? [];
    const disclosure = prefix + folder.id;
    const Chevron = folder.collapsed ? ChevronRight : ChevronDown;
    const editFolder = (request: TeammateFolderDialogRequest) => {
      const origin = document.getElementById(disclosure)?.previousElementSibling?.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]');
      edit(request, origin ?? null);
    };
    return (
      <div key={folder.id} data-teammate-folder={folder.id}>
        <div className="flex h-8 min-w-0 items-center gap-0.5" style={{ paddingInlineStart: Math.min(depth, 3) * 12 }}>
          <button type="button" aria-expanded={!folder.collapsed} aria-controls={disclosure} data-teammate-folder-toggle={folder.id}
            className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 text-left text-13 text-[var(--sidebar-nav-text)] hover:bg-sidebar-item-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={() => toggle(folder)}>
            <Chevron size={12} aria-hidden className="shrink-0" /><Folder size={15} aria-hidden className="shrink-0" />
            <span className="min-w-0 flex-1 truncate font-medium" title={folder.name}>{folder.name}</span>
            <span aria-hidden="true" className="shrink-0 text-11 tabular-nums text-[var(--sidebar-list-muted)]">{counts.get(folder.id)}</span>
          </button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" aria-label={t('bots.folders.actions', { name: folder.name })}
                className="flex size-7 shrink-0 items-center justify-center rounded-lg text-[var(--sidebar-list-muted)] hover:bg-sidebar-item-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                <MoreHorizontal size={15} aria-hidden />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" onCloseAutoFocus={event => { if (document.querySelector('[role="dialog"]')) event.preventDefault(); }}>
              <DropdownMenuItem disabled={!teammateCanMoveFolder(folders, null, folder.id)}
                onSelect={() => editFolder({ kind: 'create', parentId: folder.id })}>
                <FolderPlus size={14} />{t('bots.folders.createChild')}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => editFolder({ kind: 'rename', folder })}>
                <Pencil size={14} />{t('bots.folders.rename')}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => editFolder({ kind: 'move-folder', folder })}>
                <Folder size={14} />{t('bots.folders.move')}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="danger" onSelect={() => editFolder({ kind: 'delete', folder })}>
                <Trash2 size={14} />{t('bots.folders.delete')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        <SectionCollapse id={disclosure} collapsed={folder.collapsed} inert={folder.collapsed}>
          <div className="flex min-w-0 flex-col gap-0.5">
            {children.map(child => renderFolder(child, depth + 1))}
            <div className="flex min-w-0 flex-col gap-0.5" style={{ paddingInlineStart: Math.min(depth + 1, 3) * 12 }}>
              {renderEntries(members)}
              {!children.length && !members.some(entry => !entry.pinned) && (
                <p className="px-2.5 py-1 text-12 text-[var(--sidebar-list-muted)]">
                  {t(members.length ? 'bots.folders.membersPinned' : 'bots.folders.empty')}
                </p>
              )}
            </div>
          </div>
        </SectionCollapse>
      </div>
    );
  };
  const ungrouped = renderEntries(entriesByFolder.get(undefined) ?? []);
  return (
    <>
      {roots.map(folder => renderFolder(folder, 0))}
      {folders.length > 0 && ungrouped.length > 0 && (
        <h3 className="px-2.5 py-1 text-12 font-medium text-[var(--sidebar-list-muted)]">{t('bots.folders.ungrouped')}</h3>
      )}
      {ungrouped}
    </>
  );
}
