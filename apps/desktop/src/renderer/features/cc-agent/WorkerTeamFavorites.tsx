import { Pencil, Star, TriangleAlert } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import {
  listOrcaTeamFavorites,
  MAX_ORCA_TEAM_FAVORITE_NAME_LENGTH,
  removeOrcaTeamFavorite,
  renameOrcaTeamFavorite,
  saveOrcaTeamFavorite,
  subscribeOrcaTeamFavorites,
  type OrcaTeamFavorite,
  type OrcaTeamFavoriteWriteResult,
} from '@/state/orcaTeamFavorites';
import { cn } from '@/lib/utils';
import { isOrcaTeamModeEnabled } from './orcaTeamMode';
import type { WorkerFavoriteProjectIssue, WorkerMemberDraft } from './workerFormDraft';
import {
  useWorkerTeamDraftMemoryField,
  type WorkerTeamDraftScope,
  type WorkerTeamFavoriteScratch,
} from './workerTeamDraftMemory';
import {
  canUseWorkerTeamFavorites,
  createFavoriteProjectCheck,
  favoriteFieldValue,
  restoreWorkerTeamFavoriteMember,
  snapshotWorkerTeamMember,
  type FavoriteMemberField,
  type WorkerTeamFavoritesContext,
} from './workerTeamFavoriteDraft';

type Members = readonly WorkerMemberDraft[];
type Failure = Extract<OrcaTeamFavoriteWriteResult<unknown>, { ok: false }>['reason'];

const teamSignature = (members: Members) => JSON.stringify(members.map(({ values }) => snapshotWorkerTeamMember(values)));
const draftSignature = (members: Members) => JSON.stringify(members.map(({ id, values }) => [
  id, values.initialTask, snapshotWorkerTeamMember(values),
]));

export function useWorkerTeamFavorites({
  open, memoryScope, context, members, updateMembers, setupName, deviceAvailable, memberAvailable, validateMember,
}: {
  open: boolean;
  memoryScope: WorkerTeamDraftScope | null;
  context?: WorkerTeamFavoritesContext;
  members: Members;
  updateMembers: (update: (members: Members) => Members) => void;
  setupName: (members: Members) => string;
  deviceAvailable: (id: string) => boolean;
  memberAvailable: (member: WorkerMemberDraft) => boolean;
  validateMember: (member: WorkerMemberDraft) => boolean;
}) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const draftScope = context && owner.dataOwnerId !== null ? JSON.stringify([
    context.leadSessionId, context.leadHostDeviceId, owner.generation, owner.dataOwnerId,
  ]) : null;
  const enabled = isOrcaTeamModeEnabled();
  const scope = enabled && open && canUseWorkerTeamFavorites(context) ? draftScope : null;
  const [list, setList] = useState<{ scope: string; entries: OrcaTeamFavorite[] }>();
  const [selection, setSelection] = useWorkerTeamDraftMemoryField(memoryScope, 'selection');
  const [scratch, setScratch] = useWorkerTeamDraftMemoryField(memoryScope, 'scratch');
  const [marked, setMarked] = useState<ReadonlySet<string>>(new Set());
  const [failure, setFailure] = useState<Failure>();
  const [pending, setPending] = useState(false);
  const operation = useRef<symbol | null>(null);
  const latest = useRef({ open, draftScope, scope, members });
  latest.current = { open, draftScope, scope, members };
  const entries = scope && list?.scope === scope ? list.entries : [];
  const signature = teamSignature(members);
  const [baseline, setBaseline] = useState<{ scope: string; signature: string }>();

  useEffect(() => {
    if (!memoryScope) setScratch(undefined);
  }, [draftScope, memoryScope, setScratch]);

  useEffect(() => {
    if (open && enabled && draftScope) {
      setBaseline((previous) => previous?.scope === draftScope
        ? previous : { scope: draftScope, signature: draftSignature(memoryScope ? [] : latest.current.members) });
    } else if (!memoryScope) setBaseline(undefined);
  }, [draftScope, enabled, memoryScope, open]);

  useEffect(() => {
    operation.current = null;
    if (!memoryScope) setSelection(undefined);
    setMarked(new Set());
    setFailure(undefined);
    setPending(false);
    if (!scope) return;
    const read = () => setList({ scope, entries: listOrcaTeamFavorites(owner.dataOwnerId) });
    const unsubscribe = subscribeOrcaTeamFavorites(owner.dataOwnerId, read);
    read();
    return () => {
      operation.current = null;
      unsubscribe();
    };
  }, [scope, owner.dataOwnerId, memoryScope, setSelection]);

  const matchesSelection = selection?.signature === signature;
  const matched = !scope ? undefined : matchesSelection
    ? entries.find(({ id }) => id === selection?.favoriteId)
    : entries.find(({ members: saved }) => teamSignature(saved.map((item, index) => ({
      id: String(index), values: restoreWorkerTeamFavoriteMember(item),
    }))) === signature);
  const changedFromTemplate = (draft: Members) => selection?.templateDraftSignature !== undefined
    && draftSignature(draft) !== selection.templateDraftSignature;
  const changed = !!scope && baseline?.scope === scope && members.length > 0 && !matched
    && (matchesSelection ? changedFromTemplate(members)
      : scratch?.editing === true || draftSignature(members) !== baseline.signature);
  const preserveRemovedFavorite = useCallback((members: Members, signature: string) => {
    if (scratch && !scratch.editing) {
      setSelection({ favoriteId: null, signature });
    } else {
      setSelection(undefined);
      setScratch({ members, editing: true });
    }
  }, [scratch, setSelection, setScratch]);
  const selectedFavoriteMissing = !!scope && list?.scope === scope && !pending
    && matchesSelection && !!selection?.favoriteId && !matched;

  useEffect(() => {
    if (!scope || baseline?.scope !== scope) return;
    if (selectedFavoriteMissing) {
      preserveRemovedFavorite(members, signature);
      return;
    }
    if (changed) {
      setScratch((previous) => previous && (!previous.editing || previous.members === members)
        ? previous : { members, editing: true });
    } else {
      setScratch((previous) => previous?.editing
        ? matched || matchesSelection ? undefined : { ...previous, editing: false }
        : previous);
    }
  }, [scope, baseline?.scope, changed, members, matched, matchesSelection, selectedFavoriteMissing,
    preserveRemovedFavorite, signature, setScratch]);

  const isDraftCurrent = () => draftScope !== null && latest.current.open
    && latest.current.draftScope === draftScope && isDataOwnerGenerationCurrent(owner);
  const isCurrent = () => scope !== null && latest.current.scope === scope && isDraftCurrent();

  const begin = () => {
    if (operation.current || !isCurrent()) return null;
    const token = Symbol();
    operation.current = token;
    setPending(true);
    setFailure(undefined);
    return {
      ownerId: owner.dataOwnerId,
      current: () => operation.current === token && isCurrent(),
      finish: () => {
        if (operation.current !== token) return;
        operation.current = null;
        setPending(false);
      },
    };
  };

  const keepScratch = (members: Members) => {
    const validated = members.every(validateMember);
    const editedTemplate = changedFromTemplate(members);
    setScratch((previous) => previous?.editing || (!previous && editedTemplate)
      ? { members, editing: false, validated } : previous);
  };

  const markTemplate = (next: Members, settledMembers: Members) => {
    keepScratch(settledMembers);
    setSelection({ favoriteId: null, signature: teamSignature(next), templateDraftSignature: draftSignature(next) });
  };

  const getIssues = ({ values, favoriteProjectIssues }: WorkerMemberDraft, includeSaveFailures = true): FavoriteMemberField[] =>
    (favoriteProjectIssues ?? []).filter(({ field, value, source }) => (includeSaveFailures || source !== 'save')
      && favoriteFieldValue(values, field) === value).map(({ field }) => field);

  const canSave = (target: Members) => {
    const validated = target !== members && scratch?.members === target && !scratch.editing
      ? scratch.validated === true : target.every(validateMember);
    return validated && target.every((member) => memberAvailable(member) && getIssues(member, false).length === 0);
  };

  const apply = async (
    favorite: OrcaTeamFavorite,
    settledMembers: Members,
    createId: () => string,
    commit: (members: Members) => boolean,
  ) => {
    const transaction = begin();
    if (!transaction || !context) return;
    const original = draftSignature(latest.current.members);
    const settled = draftSignature(settledMembers);
    try {
      const check = createFavoriteProjectCheck(context);
      const restored = await Promise.all(favorite.members.map(async (snapshot) => ({
        values: restoreWorkerTeamFavoriteMember(snapshot),
        fields: (await check(snapshot, !snapshot.executionDeviceId || deviceAvailable(snapshot.executionDeviceId))).fields,
      })));
      const current = draftSignature(latest.current.members);
      if (!transaction.current() || (current !== original && current !== settled)) return;
      const next = restored.map(({ values, fields }): WorkerMemberDraft => ({
        id: createId(),
        values,
        ...(fields.length ? { favoriteProjectIssues: fields.map((field) => ({ field, value: favoriteFieldValue(values, field) })) } : {}),
      }));
      if (!commit(next)) return;
      keepScratch(settledMembers);
      setSelection({ favoriteId: favorite.id, signature: teamSignature(next) });
      setMarked((previous) => {
        const after = new Set(previous);
        if (restored.some(({ fields }) => fields.length)) after.add(favorite.id);
        else after.delete(favorite.id);
        return after;
      });
    } finally {
      transaction.finish();
    }
  };

  const save = async (target: Members) => {
    const transaction = begin();
    if (!transaction || !context) return;
    try {
      if (!canSave(target)) {
        setFailure('invalid-input');
        return;
      }
      const check = createFavoriteProjectCheck(context);
      const checked = await Promise.all(target.map(({ values }) => {
        const snapshot = snapshotWorkerTeamMember(values);
        return check(snapshot, !snapshot.executionDeviceId || deviceAvailable(snapshot.executionDeviceId), true);
      }));
      if (!transaction.current()) return;
      const byId = new Map(target.map(({ id, values }, index) => [id, { values, fields: checked[index].fields }]));
      const updateSaveIssues = (members: Members): Members => {
        if (latest.current.draftScope !== draftScope || !isDataOwnerGenerationCurrent(owner)) return members;
        const next = members.map((member) => {
          const checked = byId.get(member.id);
          if (!checked) return member;
          const previous = member.favoriteProjectIssues ?? [];
          const remaining = previous.filter(({ field, source, value }) =>
            source !== 'save' || favoriteFieldValue(checked.values, field) !== value);
          const added: WorkerFavoriteProjectIssue[] = checked.fields.flatMap((field) => {
            const value = favoriteFieldValue(checked.values, field);
            return favoriteFieldValue(member.values, field) === value ? [{ field, value, source: 'save' }] : [];
          });
          return remaining.length === previous.length && !added.length ? member
            : { ...member, favoriteProjectIssues: [...remaining, ...added] };
        });
        return next.some((member, index) => member !== members[index]) ? next : members;
      };
      const refreshScratch = (previous: WorkerTeamFavoriteScratch | undefined) => {
        if (!previous) return previous;
        const members = updateSaveIssues(previous.members);
        return members === previous.members ? previous : { ...previous, members };
      };
      updateMembers(updateSaveIssues);
      const invalid = checked.some(({ fields }) => fields.length);
      if (invalid) {
        setScratch(refreshScratch);
        setFailure('invalid-input');
        return;
      }
      const result = await saveOrcaTeamFavorite(transaction.ownerId, {
        name: setupName(target).slice(0, MAX_ORCA_TEAM_FAVORITE_NAME_LENGTH).trim(),
        members: checked.map(({ snapshot }) => snapshot),
      });
      if (!transaction.current()) return;
      if (!result.ok) {
        setScratch(refreshScratch);
        setFailure(result.reason);
        return;
      }
      const savedSignature = teamSignature(target);
      const savedCurrentSetup = teamSignature(latest.current.members) === savedSignature;
      if (savedCurrentSetup) setSelection({ favoriteId: result.value.id, signature: savedSignature });
      const targetHasTasks = target.some(({ values }) => values.initialTask.trim());
      setScratch((previous) => (!targetHasTasks && previous?.members === target) || (savedCurrentSetup && previous?.editing)
        ? undefined : refreshScratch(previous));
    } finally {
      transaction.finish();
    }
  };

  const change = async (id: string, name?: string) => {
    const transaction = begin();
    if (!transaction) return false;
    try {
      const result = name === undefined
        ? await removeOrcaTeamFavorite(transaction.ownerId, id)
        : await renameOrcaTeamFavorite(transaction.ownerId, id, name);
      if (!transaction.current()) return false;
      if (!result.ok) {
        setFailure(result.reason);
        return false;
      }
      if (name === undefined && matched?.id === id) {
        preserveRemovedFavorite(latest.current.members, signature);
      }
      return true;
    } finally {
      transaction.finish();
    }
  };

  return {
    enabled,
    available: !!scope,
    entries,
    scratch: scope && list?.scope === scope ? scratch : undefined,
    matched,
    changed,
    pending,
    failure,
    marked,
    isDraftCurrent,
    isCurrent,
    getIssues,
    canSave,
    apply,
    save,
    change,
    markTemplate,
    pickScratch: () => {
      if (scratch) setScratch({ ...scratch, editing: true });
      setSelection(undefined);
    },
  };
}

export function TeamFavoriteRows({
  favorites, canApply, unavailable, onApply, onPickScratch, onSave,
}: {
  favorites: ReturnType<typeof useWorkerTeamFavorites>;
  canApply: (members: number) => boolean;
  unavailable: (favorite: OrcaTeamFavorite) => boolean;
  onApply: (favorite: OrcaTeamFavorite) => void;
  onPickScratch: () => void;
  onSave: (members: Members) => void;
}) {
  const { t } = useTranslation();
  const warningId = useId();
  const { available, entries, scratch, matched, pending, marked } = favorites;
  return (
    <section className="grid gap-1">
      <h2 className="px-1 text-12 font-medium text-[var(--text-secondary)]">{t('orca.teamView.favorites.title')}</h2>
      {!available ? <p className="px-1 text-12 text-[var(--text-secondary)]">{t('orca.teamView.favorites.unavailable')}</p> : (
        <>
          {scratch && <div className={cn('flex min-w-0 items-center rounded-lg border border-dashed border-[var(--border-default)]', scratch.editing && 'bg-[var(--surface-chip)]')}>
            <button type="button" aria-pressed={scratch.editing} disabled={pending || !canApply(scratch.members.length)}
              onClick={onPickScratch} className="min-w-0 grow rounded-lg px-2 py-2 text-left text-13 focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]">
              {t('orca.teamView.favorites.new')}
            </button>
            <FavoriteStar disabled={pending} onClick={() => onSave(scratch.members)} />
          </div>}
          {!scratch && !entries.length && <p className="px-1 text-12 text-[var(--text-secondary)]">{t('orca.teamView.favorites.empty')}</p>}
          {entries.map((favorite, index) => {
            const invalid = marked.has(favorite.id) || unavailable(favorite);
            const description = invalid ? `${warningId}-${index}` : undefined;
            return (
              <div key={favorite.id} className={cn('flex min-w-0 items-center rounded-lg', matched?.id === favorite.id && 'bg-[var(--surface-chip)]')}>
                <button type="button" aria-pressed={matched?.id === favorite.id}
                  aria-label={favorite.name} aria-describedby={description}
                  disabled={pending || !canApply(favorite.members.length)}
                  className="flex min-w-0 grow items-center gap-1 rounded-lg px-2 py-2 text-left text-13 hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:text-[var(--text-disabled)]"
                  onClick={() => onApply(favorite)}>
                  <span className="truncate" title={favorite.name}>{favorite.name}</span>
                  {invalid && <TriangleAlert id={description} size={13} className="shrink-0 text-[var(--warning-fg)]"
                    role="img" aria-label={t('orca.teamView.favorites.invalid')} />}
                </button>
                <FavoriteRename favorite={favorite} disabled={pending} onRename={favorites.change} />
                <FavoriteStar saved name={favorite.name} disabled={pending} onClick={() => void favorites.change(favorite.id)} />
              </div>
            );
          })}
        </>
      )}
    </section>
  );
}

export function FavoriteStar({ disabled, saved, name, onClick, text }: {
  disabled?: boolean; saved?: boolean; name?: string; onClick: () => void; text?: boolean;
}) {
  const { t } = useTranslation();
  const label = !saved ? t('orca.teamView.favorites.save')
    : name ? t('orca.teamView.favorites.removeNamed', { name }) : t('orca.teamView.favorites.remove');
  return (
    <Button type="button" size="sm" variant="secondary" tone="quiet" disabled={disabled}
      aria-label={label} title={label} className={cn(!text && 'h-8 w-8 shrink-0 px-0')} onClick={onClick}>
      <Star size={15} className={cn(saved && 'fill-current')} aria-hidden />
      {text && (saved ? t('orca.teamView.favorites.saved') : label)}
    </Button>
  );
}

function FavoriteRename({ favorite, disabled, onRename }: {
  favorite: OrcaTeamFavorite;
  disabled: boolean;
  onRename: (id: string, value: string) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(favorite.name);
  const label = t('orca.teamView.favorites.renameNamed', { name: favorite.name });
  return (
    <Popover open={open} onOpenChange={(next) => {
      if (next) setName(favorite.name);
      setOpen(next);
    }}>
      <PopoverTrigger asChild>
        <Button type="button" size="sm" variant="secondary" tone="quiet" aria-label={label}
          title={label} disabled={disabled} className="h-8 w-8 shrink-0 px-0">
          <Pencil size={13} aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" collisionPadding={8} className="z-modal-popover-nested w-[min(270px,calc(100vw-32px))]"
        onEscapeKeyDown={(event) => { if (event.isComposing || event.keyCode === 229) event.preventDefault(); }}>
        <form className="grid gap-2" onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
        }} onSubmit={(event) => {
          event.preventDefault();
          if (name.trim() && !disabled) void onRename(favorite.id, name.trim()).then((ok) => { if (ok) setOpen(false); });
        }}>
          <Input aria-label={t('orca.teamView.favorites.name')} value={name} onChange={setName}
            maxLength={MAX_ORCA_TEAM_FAVORITE_NAME_LENGTH} />
          <Button type="submit" size="sm" disabled={disabled || !name.trim()}>{t('orca.teamView.favorites.rename')}</Button>
        </form>
      </PopoverContent>
    </Popover>
  );
}
