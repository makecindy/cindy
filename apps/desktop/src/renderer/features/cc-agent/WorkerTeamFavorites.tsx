import { Tip } from '@/components/ui/tooltip';
import { Pencil, Plus, Star, TriangleAlert } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useRepositoryTrustGeneration } from '@/hooks/useRepositoryTrustGeneration';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import {
  listOrcaTeamFavorites,
  readOrcaTeamFavoritesStatus,
  MAX_ORCA_TEAM_FAVORITE_NAME_LENGTH,
  removeOrcaTeamFavorite,
  renameOrcaTeamFavorite,
  saveOrcaTeamFavorite,
  subscribeOrcaTeamFavorites,
  type OrcaTeamFavorite,
  type OrcaTeamFavoriteMember,
  type OrcaTeamFavoriteWriteResult,
} from '@/state/orcaTeamFavorites';
import { cn } from '@/lib/utils';
import { isOrcaTeamModeEnabled } from './orcaTeamMode';
import type { WorkerFavoriteProjectIssue, WorkerMemberDraft } from './workerFormDraft';
import {
  useWorkerTeamDraftMemory,
  type WorkerTeamDraftScope,
  type ParkedFavoriteDraft,
} from './workerTeamDraftMemory';
import {
  canUseWorkerTeamFavorites,
  createFavoriteProjectCheck,
  favoriteFieldValue,
  parkWorkerTeamDraft,
  restoreWorkerTeamFavoriteMember,
  snapshotWorkerTeamMember,
  workerTeamDraftSignature as draftSignature,
  type FavoriteMemberField,
  type WorkerTeamFavoritesContext,
} from './workerTeamFavoriteDraft';

type Members = readonly WorkerMemberDraft[];
type Failure = Extract<OrcaTeamFavoriteWriteResult<unknown>, { ok: false }>['reason'];

function favoriteProjectOf(snapshot: OrcaTeamFavoriteMember, directory = snapshot.workingDir ?? snapshot.projectPath) {
  return directory && snapshot.projectPath && !snapshot.executionDeviceId && !snapshot.workerDialogue
    ? { directory, projectPath: snapshot.projectPath } : undefined;
}

function snapshotForProjectCheck({ values, favoriteProject }: WorkerMemberDraft, companion?: { name: string }) {
  const snapshot = snapshotWorkerTeamMember(values, companion);
  return favoriteProject && !snapshot.executionDeviceId && snapshot.workingDir === favoriteProject.directory
    ? { ...snapshot, projectPath: favoriteProject.projectPath } : snapshot;
}

function withoutFavoriteDraft(drafts: ReadonlyMap<string, ParkedFavoriteDraft> | undefined, id: string) {
  if (!drafts?.has(id)) return drafts;
  const remaining = new Map(drafts);
  remaining.delete(id);
  return remaining.size ? remaining : undefined;
}

export function useWorkerTeamFavorites({
  open, memoryScope, context, members, updateMembers, setupName, companionByKey, deviceAvailable, memberAvailable, validateMember, appending = false,
}: {
  open: boolean;
  memoryScope: WorkerTeamDraftScope | null;
  context?: WorkerTeamFavoritesContext;
  members: Members;
  updateMembers: (update: (members: Members) => Members) => void;
  setupName: (members: Members) => string;
  companionByKey: ReadonlyMap<string, { name: string }>;
  deviceAvailable: (id: string) => boolean;
  memberAvailable: (member: WorkerMemberDraft) => boolean;
  validateMember: (member: WorkerMemberDraft) => boolean;
  appending?: boolean;
}) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const draftScope = context && owner.dataOwnerId !== null ? JSON.stringify([
    context.leadSessionId, context.leadHostDeviceId, context.sshRemote === true, owner.generation, owner.dataOwnerId, memoryScope?.key,
  ]) : null;
  const enabled = isOrcaTeamModeEnabled();
  const scope = enabled && open && canUseWorkerTeamFavorites(context) ? draftScope : null;
  const canRestoreDraft = Boolean(scope || (open && enabled && appending && draftScope && memoryScope));
  const [list, setList] = useState<{ scope: string; entries: OrcaTeamFavorite[] }>();
  const [{ selection, unsavedDraft, favoriteDrafts }, updateMemory] = useWorkerTeamDraftMemory(memoryScope);
  const [marked, setMarked] = useState<ReadonlySet<string>>(new Set());
  const [failure, setFailure] = useState<Failure>();
  const [readFailure, setReadFailure] = useState<Failure>();
  const [pending, setPending] = useState(false);
  const operation = useRef<symbol | null>(null);
  const latest = useRef({ open, draftScope, scope, members });
  latest.current = { open, draftScope, scope, members };
  const entries = scope && list?.scope === scope ? list.entries : [];
  const signature = draftSignature(members);
  const [baseline, setBaseline] = useState<{ scope: string; signature: string }>();

  useEffect(() => {
    if (!memoryScope) updateMemory(() => ({}));
  }, [draftScope, memoryScope, updateMemory]);

  useEffect(() => {
    if (open && enabled && draftScope) {
      setBaseline((previous) => previous?.scope === draftScope
        ? previous : { scope: draftScope, signature: draftSignature(memoryScope ? [] : latest.current.members) });
    } else if (!memoryScope) setBaseline(undefined);
  }, [draftScope, enabled, memoryScope, open]);

  useEffect(() => {
    operation.current = null;
    setMarked(new Set());
    setFailure(undefined);
    setReadFailure(undefined);
    setPending(false);
    if (!scope) return;
    const read = () => {
      const status = readOrcaTeamFavoritesStatus(owner.dataOwnerId);
      setReadFailure(status.error);
      if (status.ready) setList({ scope, entries: listOrcaTeamFavorites(owner.dataOwnerId) });
    };
    const unsubscribe = subscribeOrcaTeamFavorites(owner.dataOwnerId, read);
    read();
    return () => {
      operation.current = null;
      unsubscribe();
    };
  }, [scope, owner.dataOwnerId]);

  const activeFavorite = selection?.favoriteId != null ? selection : undefined;
  const activeId = activeFavorite?.favoriteId ?? null;
  const matched = activeId ? entries.find(({ id }) => id === activeId) : undefined;
  const baselineSignature = selection?.signature ?? baseline?.signature;
  const hasEdits = (draft: Members) => draft.length > 0 && draftSignature(draft) !== baselineSignature;
  const modified = !!matched && hasEdits(members) && signature !== activeFavorite?.justSavedSignature;
  const matchSignature = !matched && entries.length > 0 && members.some(({ values }) => values.selectedBotKey)
    ? draftSignature(members, { companionByKey }) : signature;
  const favoriteSignature = (entry: OrcaTeamFavorite) => draftSignature(entry.members.map((member, index) => ({
    id: String(index), values: restoreWorkerTeamFavoriteMember(member),
  })));
  const matchesSelection = matched && (matched.revision === activeFavorite?.revision
    || favoriteSignature(matched) === (activeFavorite?.persistedSignature ?? baselineSignature));
  const saved = modified ? undefined : matched
    ? matchesSelection ? matched : undefined
    : entries.find((entry) => entry.id !== activeId && favoriteSignature(entry) === matchSignature);
  const changed = !!scope && !matched && !activeId && baseline?.scope === scope && hasEdits(members);

  useEffect(() => {
    if (!scope || list?.scope !== scope || pending) return;
    const ids = new Set(list.entries.map(({ id }) => id));
    if (!activeId || ids.has(activeId)) {
      if (!favoriteDrafts || [...favoriteDrafts.keys()].every((id) => ids.has(id))) return;
    }
    updateMemory((memory) => {
      const remaining = memory.favoriteDrafts && new Map(
        [...memory.favoriteDrafts].filter(([id]) => ids.has(id)),
      );
      const removedActive = memory.selection?.favoriteId && !ids.has(memory.selection.favoriteId);
      return {
        ...memory,
        favoriteDrafts: remaining?.size ? remaining : undefined,
        selection: removedActive
          ? { favoriteId: null, signature: memory.unsavedDraft ? signature : draftSignature([]) }
          : memory.selection,
      };
    });
  }, [activeId, favoriteDrafts, list, pending, scope, signature, updateMemory]);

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

  const trustGeneration = useRepositoryTrustGeneration();
  const checkedTrustGeneration = useRef(trustGeneration);
  useEffect(() => {
    if (pending || !context || !isCurrent() || checkedTrustGeneration.current === trustGeneration) return;
    checkedTrustGeneration.current = trustGeneration;
    const allFlagged = latest.current.members.filter(({ favoriteProjectIssues }) => favoriteProjectIssues?.length);
    const flagged = allFlagged.filter(({ values }) => !values.executionDeviceId);
    if (!flagged.length) return;
    const check = createFavoriteProjectCheck(context);
    void Promise.all(flagged.map(async (member) => {
      const snapshot = snapshotForProjectCheck(member);
      const { fields } = await check(snapshot, true);
      return [member.id, { values: member.values, fields }] as const;
    })).then((results) => {
      if (checkedTrustGeneration.current !== trustGeneration || !isCurrent()) return;
      const byId = new Map(results);
      updateMembers((current) => current.map((member) => {
        const checked = byId.get(member.id);
        const remaining = checked && member.favoriteProjectIssues?.filter(({ field, value }) =>
          checked.fields.includes(field) || favoriteFieldValue(checked.values, field) !== value);
        return !remaining || remaining.length === member.favoriteProjectIssues?.length ? member
          : { ...member, favoriteProjectIssues: remaining.length ? remaining : undefined };
      }));
      if (activeId && flagged.length === allFlagged.length && results.every(([, { fields }]) => !fields.length)) {
        setMarked((current) => new Set([...current].filter((id) => id !== activeId)));
      }
    }, () => undefined);
  }, [pending, scope, trustGeneration]);

  const parkCurrent = (settledMembers: Members) => {
    updateMemory((memory) => parkWorkerTeamDraft(memory, settledMembers, baselineSignature));
  };

  const markTemplate = (next: Members, settledMembers: Members) => {
    if (!canRestoreDraft) return;
    parkCurrent(settledMembers);
    updateMemory((memory) => ({
      ...memory, selection: { favoriteId: null, signature: draftSignature(next) },
    }));
  };

  const clearSelection = () => {
    if (isDraftCurrent()) updateMemory((memory) => memory.selection ? { ...memory, selection: undefined } : memory);
  };

  const restoreUnsaved = (settledMembers: Members, commit: (members: Members) => boolean) => {
    if (!unsavedDraft?.length || !commit(unsavedDraft)) return;
    updateMemory((memory) => ({
      ...parkWorkerTeamDraft({ ...memory, unsavedDraft: undefined }, settledMembers, baselineSignature),
      selection: undefined,
    }));
  };

  const parkUnsaved = (settledMembers: Members) => {
    if (!canRestoreDraft) return;
    updateMemory((memory) => {
      if (!settledMembers.length
        || draftSignature(settledMembers) === (memory.selection?.signature ?? baselineSignature)) return memory;
      return { ...memory, unsavedDraft: settledMembers };
    });
  };

  const canRetryOnSave = ({ source }: WorkerFavoriteProjectIssue) => activeId === null || source === 'save';
  const getIssues = ({ values, favoriteProjectIssues }: WorkerMemberDraft, includeRetryable = true): FavoriteMemberField[] =>
    (favoriteProjectIssues ?? []).filter((issue) => (includeRetryable || !canRetryOnSave(issue))
      && favoriteFieldValue(values, issue.field) === issue.value).map(({ field }) => field);

  const canSave = (target: Members) => target.every((member) =>
    validateMember(member) && memberAvailable(member) && getIssues(member, false).length === 0);

  const apply = async (
    favorite: OrcaTeamFavorite,
    settledMembers: Members,
    createId: () => string,
    commit: (members: Members) => boolean,
    discard = false,
  ) => {
    if (!isCurrent() || operation.current) return;
    if (discard && activeId !== favorite.id) {
      updateMemory((memory) => ({
        ...memory, favoriteDrafts: withoutFavoriteDraft(memory.favoriteDrafts, favorite.id),
      }));
      return;
    }
    const selectingCurrent = activeId === favorite.id;
    const transaction = begin();
    if (!transaction || !context) return;
    const original = draftSignature(latest.current.members);
    const settled = draftSignature(settledMembers);
    try {
      const check = createFavoriteProjectCheck(context);
      const originalMembers = favorite.members.map((snapshot) => ({
        snapshot,
        member: {
          id: createId(),
          values: restoreWorkerTeamFavoriteMember(snapshot),
          favoriteProject: favoriteProjectOf(snapshot),
        },
      }));
      const parked = discard ? undefined : favoriteDrafts?.get(favorite.id);
      const editingCurrent = !discard && selectingCurrent && hasEdits(settledMembers);
      const edited = editingCurrent ? settledMembers : parked?.members;
      const base = editingCurrent ? activeFavorite : parked;
      const target = edited?.map((member) => ({ member, snapshot: snapshotForProjectCheck(member) })) ?? originalMembers;
      const next = await Promise.all(target.map(async ({ member, snapshot }): Promise<WorkerMemberDraft> => {
        const { fields } = await check(snapshot, !snapshot.executionDeviceId || deviceAvailable(snapshot.executionDeviceId));
        return {
          ...member,
          favoriteProjectIssues: fields.length
            ? fields.map((field) => ({ field, value: favoriteFieldValue(member.values, field) }))
            : undefined,
        };
      }));
      const current = draftSignature(latest.current.members);
      if (!transaction.current() || (current !== original && current !== settled) || !commit(next)) return;
      if (!selectingCurrent) parkCurrent(settledMembers);
      updateMemory((memory) => ({
        ...memory,
        favoriteDrafts: withoutFavoriteDraft(memory.favoriteDrafts, favorite.id),
        selection: {
          favoriteId: favorite.id,
          revision: base?.revision ?? favorite.revision,
          signature: base?.signature ?? draftSignature(originalMembers.map(({ member }) => member)),
          justSavedSignature: base?.justSavedSignature,
          persistedSignature: base?.persistedSignature,
        },
      }));
      setMarked((previous) => {
        const after = new Set(previous);
        if (next.some(({ favoriteProjectIssues }) => favoriteProjectIssues?.length)) after.add(favorite.id);
        else after.delete(favorite.id);
        return after;
      });
    } finally {
      transaction.finish();
    }
  };

  const save = async (target: Members, mode: 'new' | 'update') => {
    if (appending) return;
    const overwrite = mode === 'update' && matched && activeFavorite
      ? { id: activeFavorite.favoriteId, expectedRevision: activeFavorite.revision } : null;
    if (mode === 'update' && !overwrite) return;
    const transaction = begin();
    if (!transaction || !context) return;
    try {
      if (!canSave(target)) {
        setFailure('invalid-input');
        return;
      }
      const check = createFavoriteProjectCheck(context);
      const checked = await Promise.all(target.map((member) => {
        const { selectedBotKey } = member.values;
        const snapshot = snapshotForProjectCheck(member, selectedBotKey ? companionByKey.get(selectedBotKey) : undefined);
        return check(snapshot, !snapshot.executionDeviceId || deviceAvailable(snapshot.executionDeviceId), true);
      }));
      if (!transaction.current()) return;
      const byId = new Map(target.map(({ id, values }, index) => [id, { values, ...checked[index] }]));
      const updateSaveIssues = (members: Members): Members => {
        if (latest.current.draftScope !== draftScope || !isDataOwnerGenerationCurrent(owner)) return members;
        const next = members.map((member) => {
          const checked = byId.get(member.id);
          if (!checked) return member;
          const previous = member.favoriteProjectIssues ?? [];
          const remaining = previous.filter((issue) =>
            !canRetryOnSave(issue) || favoriteFieldValue(checked.values, issue.field) !== issue.value);
          const added: WorkerFavoriteProjectIssue[] = checked.fields.flatMap((field) => {
            const value = favoriteFieldValue(checked.values, field);
            return favoriteFieldValue(member.values, field) === value ? [{ field, value, source: 'save' }] : [];
          });
          return remaining.length === previous.length && !added.length ? member
            : { ...member, favoriteProjectIssues: [...remaining, ...added] };
        });
        return next.some((member, index) => member !== members[index]) ? next : members;
      };
      updateMembers(updateSaveIssues);
      if (checked.some(({ fields }) => fields.length)) {
        setFailure('invalid-input');
        return;
      }
      const input = {
        name: (overwrite && matched?.name) || setupName(target).slice(0, MAX_ORCA_TEAM_FAVORITE_NAME_LENGTH).trim(),
        members: checked.map(({ snapshot }) => snapshot),
      };
      const result = await saveOrcaTeamFavorite(transaction.ownerId, overwrite ? { ...input, ...overwrite } : input);
      if (!transaction.current()) return;
      if (!result.ok) {
        setFailure(result.reason);
        return;
      }
      const withSavedWorktreeSource = (member: WorkerMemberDraft) => {
        const saved = byId.get(member.id);
        const sourceBranch = saved?.snapshot.worktree?.sourceBranch;
        if (!saved || !sourceBranch || member.values.project.sourceBranch
          || favoriteFieldValue(saved.values, 'worktree') !== favoriteFieldValue(member.values, 'worktree')) return member;
        return { ...member, values: { ...member.values, project: { ...member.values.project, sourceBranch } } };
      };
      updateMembers((current) => current.map((member) => {
        const saved = byId.get(member.id);
        if (!saved || favoriteFieldValue(saved.values, 'project') !== favoriteFieldValue(member.values, 'project')) return member;
        const favoriteProject = favoriteProjectOf(saved.snapshot, snapshotWorkerTeamMember(saved.values).workingDir);
        const next = withSavedWorktreeSource(member);
        return favoriteProject || member.favoriteProject ? { ...next, favoriteProject } : next;
      }));
      const savedDraft = target.map(withSavedWorktreeSource);
      updateMemory((memory) => ({
        ...memory,
        unsavedDraft: !matched && hasEdits(target) ? undefined : memory.unsavedDraft,
        favoriteDrafts: withoutFavoriteDraft(memory.favoriteDrafts, result.value.id),
        selection: latest.current.members.length ? {
          favoriteId: result.value.id, revision: result.value.revision, signature: draftSignature(savedDraft, { withTasks: false }),
          justSavedSignature: draftSignature(savedDraft),
          persistedSignature: favoriteSignature(result.value),
        } : undefined,
      }));
      setMarked((previous) => {
        if (!previous.has(result.value.id)) return previous;
        const after = new Set(previous);
        after.delete(result.value.id);
        return after;
      });
    } finally {
      transaction.finish();
    }
  };

  const change = async (id: string, revision: number, name?: string) => {
    const transaction = begin();
    if (!transaction) return false;
    try {
      const result = name === undefined
        ? await removeOrcaTeamFavorite(transaction.ownerId, id, revision)
        : await renameOrcaTeamFavorite(transaction.ownerId, id, name, revision);
      if (!transaction.current()) return false;
      if (!result.ok) {
        setFailure(result.reason);
        return false;
      }
      if (result.value) {
        const nextRevision = result.value.revision;
        updateMemory((memory) => {
          const selection = memory.selection;
          const parked = memory.favoriteDrafts?.get(id);
          const activeMatches = selection?.favoriteId === id && selection.revision === revision;
          if (!activeMatches && parked?.revision !== revision) return memory;
          return {
            ...memory,
            selection: activeMatches ? { ...selection, revision: nextRevision } : selection,
            favoriteDrafts: parked?.revision === revision
              ? new Map(memory.favoriteDrafts).set(id, { ...parked, revision: nextRevision }) : memory.favoriteDrafts,
          };
        });
      }
      return true;
    } finally {
      transaction.finish();
    }
  };

  return {
    enabled,
    available: !!scope,
    canRestoreDraft,
    checkingAvailability: open && context?.leadIsOnCurrentComputer === true && context.sshRemote !== true
      && context.capabilities?.supportsOrcaWorkerProject === undefined,
    entries,
    listReady: !!scope && list?.scope === scope,
    matched,
    saved,
    changed,
    modified,
    isModified: (id: string) => id === activeId ? modified : favoriteDrafts?.has(id) === true,
    favoriteSize: (favorite: OrcaTeamFavorite) => favoriteDrafts?.get(favorite.id)?.members.length ?? favorite.members.length,
    parkedFavorite: (id: string) => favoriteDrafts?.get(id)?.members,
    unsavedSize: unsavedDraft?.length ?? 0,
    pending,
    failure,
    readFailure,
    marked,
    isDraftCurrent,
    isCurrent,
    getIssues,
    canSave,
    apply,
    save,
    rename: (id: string, revision: number, name: string) => change(id, revision, name),
    remove: (id: string, revision: number) => change(id, revision),
    markTemplate,
    parkUnsaved,
    clearSelection,
    restoreUnsaved,
  };
}

export function TeamFavoriteRows({
  favorites, loadingDevices, canApply, capacityHint, unavailable, onApply, onRestore, onRemove, onSaveCurrent, saveCurrentDisabled,
}: {
  favorites: ReturnType<typeof useWorkerTeamFavorites>;
  loadingDevices: boolean;
  canApply: (members: number) => boolean;
  capacityHint?: (members: number) => string | undefined;
  unavailable: (favorite: OrcaTeamFavorite) => boolean;
  onApply: (favorite: OrcaTeamFavorite) => void;
  onRestore: (favorite: OrcaTeamFavorite) => void;
  onRemove: (id: string, trigger: HTMLButtonElement) => void;
  onSaveCurrent?: () => void;
  saveCurrentDisabled: boolean;
}) {
  const { t } = useTranslation();
  const warningId = useId();
  const { available, checkingAvailability, entries, listReady, matched, pending, marked } = favorites;
  return (
    <section className="grid gap-1">
      <h2 className="px-1 text-12 font-medium text-[var(--text-secondary)]">{t('orca.teamView.favorites.title')}</h2>
      {!available ? <p className="px-1 text-12 text-[var(--text-secondary)]">{
        checkingAvailability ? t('ccAgent.common.loading') : t('orca.teamView.favorites.unavailable')
      }</p> : (
        <>
          {onSaveCurrent && <Button type="button" size="sm" variant="secondary" tone="quiet"
            aria-label={t('orca.teamView.favorites.saveNew')}
            disabled={saveCurrentDisabled}
            className="mb-1 w-full min-w-0 justify-start rounded-lg border border-dashed border-[var(--border-default)] px-2"
            onClick={onSaveCurrent}>
            <Star size={13} aria-hidden />
            <span className="min-w-0 flex-1 truncate text-left">{t('orca.teamView.favorites.new')}</span>
            <Plus size={13} aria-hidden />
          </Button>}
          {listReady && !entries.length && <p className="px-1 text-12 text-[var(--text-secondary)]">{t('orca.teamView.favorites.empty')}</p>}
          {entries.map((favorite, index) => {
            const invalid = !loadingDevices && (marked.has(favorite.id) || unavailable(favorite));
            const waitingForDevice = loadingDevices && (favorite.members.some(member => member.executionDeviceId)
              || favorites.parkedFavorite(favorite.id)?.some(member => member.values.executionDeviceId));
            const modified = favorites.isModified(favorite.id);
            const size = favorites.favoriteSize(favorite);
            const limitHint = capacityHint?.(size);
            const warning = invalid ? `${warningId}-${index}` : undefined;
            const badge = modified ? `${warningId}-modified-${index}` : undefined;
            const button = (
              <button type="button" aria-pressed={matched?.id === favorite.id}
                aria-label={favorite.name} aria-describedby={[badge, warning].filter(Boolean).join(' ') || undefined}
                disabled={pending || waitingForDevice || !canApply(size)}
                className={cn('flex w-full min-w-0 items-center gap-1 rounded-lg px-2 py-2 text-left text-13 hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:text-[var(--text-disabled)] group-hover/favorite:pr-[72px] group-focus-within/favorite:pr-[72px]',
                  limitHint && 'pointer-events-none')}
                onClick={() => onApply(favorite)}>
                <Star size={13} className="shrink-0 fill-current text-[var(--favorite-star)]" aria-hidden />
                <span className="truncate" title={favorite.name}>{favorite.name}</span>
                {modified && <span id={badge} className="shrink-0 text-11 text-[var(--text-secondary)]">
                  {t(onSaveCurrent ? 'orca.teamView.favorites.modified' : 'orca.teamView.favorites.adjustedForThisRun')}
                </span>}
                {invalid && <TriangleAlert id={warning} size={13} className="shrink-0 text-[var(--warning-fg)]"
                  role="img" aria-label={t('orca.teamView.favorites.invalid')} />}
              </button>
            );
            return (
              <div key={favorite.id} className={cn('group/favorite relative min-w-0 rounded-lg', matched?.id === favorite.id && 'bg-[var(--surface-chip)]')}>
                {limitHint ? <Tip text={limitHint} side="right">
                  <span className="block" tabIndex={0}>{button}</span>
                </Tip> : button}
                <div className="pointer-events-none absolute inset-y-0 right-0 flex items-center opacity-0 group-hover/favorite:pointer-events-auto group-hover/favorite:opacity-100 group-focus-within/favorite:pointer-events-auto group-focus-within/favorite:opacity-100">
                  <FavoriteRename favorite={favorite} disabled={pending} onRename={favorites.rename}
                    restoreDisabled={!!waitingForDevice || (matched?.id === favorite.id && !canApply(favorite.members.length))}
                    onRestore={modified ? () => onRestore(favorite) : undefined} />
                  <FavoriteStar saved name={favorite.name} disabled={pending} onClick={(trigger) => onRemove(favorite.id, trigger)} />
                </div>
              </div>
            );
          })}
        </>
      )}
    </section>
  );
}

export function FavoriteStar({ disabled, saved, name, onClick, text, updateName }: {
  disabled?: boolean; saved?: boolean; name?: string; onClick: (trigger: HTMLButtonElement) => void; text?: boolean; updateName?: string;
}) {
  const { t } = useTranslation();
  const label = updateName ? t('orca.teamView.favorites.updateNamed', { name: updateName })
    : !saved ? t('orca.teamView.favorites.save')
    : name ? t('orca.teamView.favorites.removeNamed', { name }) : t('orca.teamView.favorites.remove');
  return (
    <Button type="button" size="sm" variant="secondary" tone="quiet" disabled={disabled}
      aria-label={updateName ? undefined : label} title={label}
      className={cn(
        text ? 'border-[var(--border-default)] [--button-face-bg:transparent] [--button-face-border:transparent]' : 'h-8 w-8 shrink-0 px-0',
        updateName && 'h-full rounded-e-none border-transparent focus-visible:ring-inset [--button-face-outset:0px]',
      )}
      onClick={(event) => onClick(event.currentTarget)}>
      <Star size={15} className={cn(text && 'text-[var(--favorite-star)]', saved && 'fill-current')} aria-hidden />
      {text && (saved ? t('orca.teamView.favorites.saved') : updateName ? t('orca.teamView.favorites.update') : label)}
    </Button>
  );
}

function FavoriteRename({ favorite, disabled, onRename, onRestore, restoreDisabled }: {
  favorite: OrcaTeamFavorite;
  disabled: boolean;
  onRename: (id: string, revision: number, value: string) => Promise<boolean>;
  onRestore?: () => void;
  restoreDisabled: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(favorite.name);
  const startedRevision = useRef(favorite.revision);
  const label = t('orca.teamView.favorites.renameNamed', { name: favorite.name });
  return (
    <Popover open={open} onOpenChange={(next) => {
      if (next) {
        startedRevision.current = favorite.revision;
        setName(favorite.name);
      }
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
          if (name.trim() && !disabled) void onRename(favorite.id, startedRevision.current, name.trim()).then((ok) => { if (ok) setOpen(false); });
        }}>
          <Input aria-label={t('orca.teamView.favorites.name')} value={name} onChange={setName}
            maxLength={MAX_ORCA_TEAM_FAVORITE_NAME_LENGTH} />
          <Button type="submit" size="sm" disabled={disabled || !name.trim()}>{t('orca.teamView.favorites.rename')}</Button>
        </form>
        {onRestore && <Button type="button" size="sm" variant="secondary" tone="quiet" disabled={disabled || restoreDisabled}
          className="mt-2 w-full" onClick={() => { setOpen(false); onRestore(); }}>
          {t('orca.teamView.favorites.restore')}
        </Button>}
      </PopoverContent>
    </Popover>
  );
}
