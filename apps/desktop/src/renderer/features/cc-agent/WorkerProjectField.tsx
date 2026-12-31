import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { Folder, ChevronDown, MessageCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  FolderPickerPopover,
  type FolderPickerSelectSource,
} from '@/components/new-chat/FolderPickerPopover';
import { BranchWorktreeChip } from '@/components/new-chat/WorktreeChipsRow';
import { AddRemoteProjectDialog } from '@/components/new-chat/AddRemoteProjectDialog';
import { useRepositoryTrustGeneration } from '@/hooks/useRepositoryTrustGeneration';
import { orcaWorkflowsForDevice } from '@/lib/makerTransport';
import { repositoryTrustGeneration } from '@/lib/repositoryTrust';
import type { ListBranchesResp } from '@/lib/worktree.types';
import { ErrorNotice } from '@/components/ui/error-notice';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { cn } from '@/lib/utils';
import { workingDirEquals } from '../../../shared/workingDir';
import {
  qualifyLocalWorkerBranch,
  type WorkerProjectContext,
  type WorkerWorktreeRequest,
} from '../../../shared/orca-worker-project';
import { readDraftWorkerProject, type DraftWorkerLeadProject } from './draftWorkerProject';
import { EMPTY_WORKER_PROJECT_DRAFT, type WorkerProjectDraft } from './workerFormDraft';

const basename = (value: string) =>
  value
    .replace(/[\\/]$/, '')
    .split(/[\\/]/)
    .pop() || value;

export function workerProjectName(context: WorkerProjectContext): string {
  return basename(context.selected.baseRepo ?? context.selected.directory);
}

export function requireWorkerProjectContext(context: WorkerProjectContext): WorkerProjectContext {
  if (!context?.selected || typeof context.selected.directory !== 'string'
    || !context.inherited || typeof context.inherited.directory !== 'string' || !Array.isArray(context.projects))
    throw new Error('Invalid Worker project context');
  return context;
}

export type ReadWorkerProjectBaseContext = (() => Promise<WorkerProjectContext>) & { reset: () => void };

export function shareWorkerProjectContext(load: () => Promise<WorkerProjectContext>): ReadWorkerProjectBaseContext {
  let request: Promise<WorkerProjectContext> | undefined;
  let failed = false;
  let trustGeneration = repositoryTrustGeneration();
  const read = () => {
    if (trustGeneration !== repositoryTrustGeneration()) {
      trustGeneration = repositoryTrustGeneration();
      request = undefined;
      failed = false;
    }
    if (request) return request;
    const next = Promise.resolve().then(load).then(requireWorkerProjectContext).catch((error: unknown) => {
      if (request === next) failed = true;
      throw error;
    });
    request = next;
    return next;
  };
  return Object.assign(read, {
    reset: () => {
      if (!failed) return;
      request = undefined;
      failed = false;
    },
  });
}

export function useWorkerProjectSelection(
  open: boolean,
  leadSessionId: string | undefined,
  enabled: boolean,
  options: {
    deviceId?: string;
    active?: boolean;
    windows?: boolean;
    keepExplicitCurrentProject?: boolean;
    draft?: { value: WorkerProjectDraft; onChange: Dispatch<SetStateAction<WorkerProjectDraft>> };
    readBaseContext?: ReadWorkerProjectBaseContext;
    draftLeadProject?: DraftWorkerLeadProject;
  } = {},
) {
  const { t } = useTranslation();
  const { deviceId, active = enabled, windows = false, readBaseContext, draftLeadProject } = options;
  const owner = getDataOwnerGeneration();
  const baseScope = JSON.stringify([open, leadSessionId, deviceId, owner]);
  const scope = JSON.stringify([baseScope, active]);
  const latestSelectionScope = useRef(scope);
  latestSelectionScope.current = scope;
  const [localDraft, setLocalDraft] = useState(EMPTY_WORKER_PROJECT_DRAFT);
  const draft = options.draft?.value ?? localDraft;
  const setDraft = options.draft?.onChange ?? setLocalDraft;
  const draftScope = useRef(scope);
  const currentDraft = draftScope.current === scope ? draft : EMPTY_WORKER_PROJECT_DRAFT;
  const { target, worktreeChecked: checked, sourceBranch } = currentDraft;
  const dialogueSelected = !!target && 'dialogue' in target;
  const directory = target && 'directory' in target ? target.directory : undefined;
  const [retry, setRetry] = useState(0);
  const trustGeneration = useRepositoryTrustGeneration(!deviceId);
  const baseSnapshot = useRef<{ scope: string; context: WorkerProjectContext; trustGeneration: number } | undefined>(
    undefined,
  );
  const [snapshot, setSnapshot] = useState<{
    key: string;
    context?: WorkerProjectContext;
    preferredBranch?: string;
    failed?: boolean;
  }>();
  const baseKey = JSON.stringify([baseScope, draftLeadProject?.workingDir, draftLeadProject?.worktreePath]);
  const key = JSON.stringify([baseKey, scope, enabled, directory, retry]);
  const rejectionScope = useRef({ key, active: true });
  if (rejectionScope.current.key !== key) rejectionScope.current = { key, active: true };
  const rejection = rejectionScope.current;
  useEffect(() => {
    rejection.active = true;
    return () => { rejection.active = false; };
  }, [rejection]);
  useEffect(() => {
    if (draftScope.current !== scope) {
      draftScope.current = scope;
      setDraft(EMPTY_WORKER_PROJECT_DRAFT);
    }
    setSnapshot(undefined);
    if (baseSnapshot.current?.scope !== baseScope || !open || (!deviceId && !active)) baseSnapshot.current = undefined;
  }, [scope, baseScope, open, active, deviceId, setDraft]);
  useEffect(() => {
    if (deviceId && active && !enabled) baseSnapshot.current = undefined;
  }, [deviceId, active, enabled]);
  useEffect(() => {
    if (!open || !enabled || (!leadSessionId && !readBaseContext)) return;
    let cancelled = false;
    const capturedOwner = getDataOwnerGeneration();
    const read = async (): Promise<WorkerProjectContext> => {
      const workflows = deviceId ? orcaWorkflowsForDevice(deviceId) : window.electronAPI.localDb.orcaWorkflows;
      let base = !draftLeadProject && baseSnapshot.current?.scope === baseScope
        && baseSnapshot.current.trustGeneration === trustGeneration ? baseSnapshot.current.context : undefined;
      if (!base) {
        base = readBaseContext ? await readBaseContext() : requireWorkerProjectContext(await workflows.projectContext(leadSessionId!));
        if (!cancelled && isDataOwnerGenerationCurrent(capturedOwner)) baseSnapshot.current = { scope: baseScope, context: base, trustGeneration };
      }
      if (directory === undefined || cancelled || !isDataOwnerGenerationCurrent(capturedOwner)) return base;
      const selected = await (draftLeadProject ? readDraftWorkerProject(directory, true) : workflows.projectContext(leadSessionId!, directory));
      if (!selected || typeof selected.directory !== 'string') throw new Error('Invalid Worker project selection');
      return { ...base, selected };
    };
    void read().then(
      async (context) => {
        let preferredBranch: string | undefined;
        if (
          !deviceId && context.selected.directory !== context.inherited.directory &&
          context.selected.baseRepo &&
          !workingDirEquals(context.selected.baseRepo, context.inherited.baseRepo, {
            windows: window.electronAPI.platform === 'win32',
          })
        ) {
          try {
            const baseRepo = context.selected.baseRepo;
            const pref = await window.electronAPI.getNewMakerWorktreeBranchPreference(baseRepo);
            const remembered = (pref as { sourceBranch?: string } | null)?.sourceBranch;
            if (remembered) {
              const listed = await window.electronAPI.worktreeListBranches({ baseRepo });
              const branches = listed as { branches: string[]; remoteDefaultBranch?: string };
              if (
                branches.branches.includes(remembered) ||
                branches.remoteDefaultBranch === remembered
              )
                preferredBranch = remembered;
            }
          } catch {
          }
        }
        const current = getDataOwnerGeneration();
        if (
          !cancelled &&
          current.dataOwnerId === capturedOwner.dataOwnerId &&
          current.generation === capturedOwner.generation
        )
          setSnapshot({ key, context, preferredBranch });
      },
      () => {
        if (!cancelled && isDataOwnerGenerationCurrent(capturedOwner))
          setSnapshot((current) => (current?.key === key && current.context ? current : { key, failed: true }));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [key, baseScope, open, enabled, leadSessionId, directory, deviceId, readBaseContext, draftLeadProject, trustGeneration]);
  const context = enabled && snapshot?.key === key ? snapshot.context : undefined;
  const sameDir = (a: string | null | undefined, b: string | null | undefined) =>
    deviceId ? workingDirEquals(a, b, { windows }) : a === b;
  const sameProject = !dialogueSelected && !!context && sameDir(context.selected.directory, context.inherited.directory);
  const explicitSelection = active && (directory !== undefined || checked || dialogueSelected);
  const failed = enabled && snapshot?.key === key && snapshot.failed;
  const useDefault = () => setDraft(EMPTY_WORKER_PROJECT_DRAFT);
  const canWorktree =
    !dialogueSelected && !!context?.selected.exists &&
    !!context.selected.baseRepo &&
    context.selected.headState !== 'unborn' &&
    !(sameProject && context.dialogue);
  const explicitBranch =
    sourceBranch || (snapshot?.key === key ? snapshot.preferredBranch : undefined);
  const currentBranch = context?.selected.branch ?? '';
  const branch = explicitBranch || currentBranch;
  const detached = context?.selected.headState === 'detached';
  const currentBranchLabel = detached
    ? t('orca.workerProject.detachedHead', { sha: context.selected.branch?.slice(0, 8) })
    : (context?.selected.branch ?? '—');
  const sourceBranchLabel = detached && branch === context?.selected.branch
    ? currentBranchLabel
    : branch.replace(/^refs\/(?:heads|remotes)\//, '');
  const checkoutSource =
    explicitBranch || context?.selected.headState === 'branch'
      ? qualifyLocalWorkerBranch(branch)
      : branch;
  return {
    context,
    dialogueSelected,
    followsDraftLead: !!draftLeadProject && !explicitSelection,
    draftLeadProject: !!draftLeadProject,
    sameProject,
    canWorktree,
    checked,
    setChecked: (worktreeChecked: boolean) => setDraft((current) => ({ ...current, worktreeChecked })),
    branch,
    currentBranchLabel,
    sourceBranchLabel,
    setSourceBranch: (sourceBranch: string) => setDraft((current) => ({ ...current, sourceBranch })),
    failed,
    explicitSelection,
    scope,
    useDefault,
    reload: () => {
      if (failed && baseSnapshot.current?.scope !== baseScope) readBaseContext?.reset();
      setRetry((value) => value + 1);
    },
    refreshRejectedDirectory: async () => {
      const isCurrent = () => rejection.active && rejectionScope.current === rejection
        && isDataOwnerGenerationCurrent(owner);
      if (!deviceId || !leadSessionId || !context || !isCurrent()) return;
      try {
        const selected = await orcaWorkflowsForDevice(deviceId).projectContext(leadSessionId, context.selected.directory);
        if (!selected || typeof selected.directory !== 'string') throw new Error('Invalid Worker project selection');
        if (!isCurrent()) return;
        const refreshed = { ...context, selected };
        if (directory === undefined) baseSnapshot.current = { scope: baseScope, context: refreshed, trustGeneration };
        setSnapshot({ key, context: refreshed });
      } catch {
        if (isCurrent()) setSnapshot({ key, failed: true });
      }
    },
    ready: dialogueSelected || (!!context?.selected.exists && (!checked || (canWorktree && !!branch)))
      || (!!deviceId && !draftLeadProject && !explicitSelection && !context),
    select: (value: string, source: FolderPickerSelectSource = 'project') => {
      if (latestSelectionScope.current !== scope || !isDataOwnerGenerationCurrent(owner)) return;
      const current = draftLeadProject?.workingDir ?? context?.inherited.baseRepo ?? context?.recordedDirectory;
      const target = source === 'dialogue'
        ? { dialogue: true } as const
        : !options.keepExplicitCurrentProject && source !== 'browse' && sameDir(value, current) ? undefined : { directory: value };
      setDraft({ ...EMPTY_WORKER_PROJECT_DRAFT, target });
    },
    fields: (dialogueSelected ? { workerDialogue: true } : context
      ? {
          ...(directory !== undefined && (!sameProject || draftLeadProject)
            ? { projectPath: context.selected.baseRepo ?? context.selected.directory }
            : {}),
          ...((draftLeadProject ? directory !== undefined || (checked && canWorktree) : !sameDir(context.selected.directory, context.recordedDirectory))
            ? { workingDir: context.selected.directory }
            : {}),
          ...(checked && canWorktree ? { worktree: { sourceBranch: checkoutSource } } : {}),
        }
      : {}) as { projectPath?: string; workingDir?: string; worktree?: WorkerWorktreeRequest; workerDialogue?: true },
  };
}

export function WorkerProjectField({
  selection,
  disabled,
  remoteDevice,
  dialogueAllowed = false,
  panel = false,
}: {
  selection: ReturnType<typeof useWorkerProjectSelection>;
  disabled: boolean;
  remoteDevice?: { deviceId: string; deviceName: string };
  dialogueAllowed?: boolean;
  panel?: boolean;
}) {
  const { t } = useTranslation();
  const followLeadLabel = t('orca.teamView.followLeadProject');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [browseOpen, setBrowseOpen] = useState(false);
  const [branchSnapshot, setBranchSnapshot] = useState<{
    scope: string;
    values: string[];
    remoteDefaultBranch?: string;
    failed?: boolean;
  }>();
  const [branchLoading, setBranchLoading] = useState(false);
  const { context, dialogueSelected, sameProject, canWorktree, checked, branch, currentBranchLabel, sourceBranchLabel } = selection;
  const base = context?.selected.baseRepo ?? '';
  const branchScope = JSON.stringify([selection.scope, remoteDevice?.deviceId, base, context?.selected.directory]);
  const branchScopeRef = useRef(branchScope);
  branchScopeRef.current = branchScope;
  const branchRequest = useRef(0);
  const browseScopeRef = useRef(selection.scope);
  browseScopeRef.current = selection.scope;
  useEffect(() => { setBrowseOpen(false); setPickerOpen(false); }, [selection.scope]);
  useEffect(() => {
    branchRequest.current++;
    setBranchSnapshot(undefined);
    setBranchLoading(false);
  }, [branchScope]);
  const loadBranches = () => {
    if (!base) return;
    const request = ++branchRequest.current;
    setBranchLoading(true);
    const read = remoteDevice
      ? window.electronAPI.deviceLink.invoke(remoteDevice.deviceId, 'worktree:list-branches', [{ baseRepo: base }]) as Promise<ListBranchesResp>
      : window.electronAPI.worktreeListBranches({ baseRepo: base });
    const isCurrent = () => request === branchRequest.current && branchScopeRef.current === branchScope;
    void read.then(
        (value) => {
          if (isCurrent())
            setBranchSnapshot({
              scope: branchScope,
              values: value.branches,
              remoteDefaultBranch: value.remoteDefaultBranch,
            });
        },
        () => {
          if (isCurrent())
            setBranchSnapshot({ scope: branchScope, values: [], failed: true });
        },
      )
      .finally(() => {
        if (isCurrent()) setBranchLoading(false);
      });
  };
  const detached = context?.selected.headState === 'detached';
  const selectedName = context ? workerProjectName(context) : '';
  const currentProjectLabel = t('orca.workerProject.current');
  const currentDialogue = sameProject && context?.dialogue;
  const projects = context?.dialogue ? context.projects.filter(project =>
    ![context.recordedDirectory, context.inherited.directory]
      .some(directory => workingDirEquals(project.path, directory, { windows: true }))) : context?.projects;
  const projectOptions = remoteDevice ? projects?.map(project => ({ ...project, remoteDevice })) : projects;
  const currentProject = selection.followsDraftLead || sameProject;
  const displayedProject = dialogueSelected ? t('newChat.folderPicker.dialogue')
    : currentProject ? currentProjectLabel : selectedName;
  const sharedName = context
    ? `${selectedName}${context.selected.isWorktree ? ` (${context.selected.worktreeName ?? basename(context.selected.directory)})` : ''}`
    : '';
  const pickerState = branchSnapshot?.scope === branchScope ? branchSnapshot : undefined;
  const worktreePicker = (
    <BranchWorktreeChip
      branchOnly
      compact
      branchLabel={branch}
      baseRepo={base}
      deviceId={remoteDevice?.deviceId}
      remoteDefaultBranch={pickerState?.remoteDefaultBranch}
      branchDisplayLabel={sourceBranchLabel}
      branches={pickerState?.values ?? []}
      branchesLoading={branchLoading}
      branchesFailed={pickerState?.failed === true}
      onRetryBranches={loadBranches}
      checked={false}
      branchSourceSelected
      branchInteractive={!disabled}
      onPick={selection.setSourceBranch}
      onOpenRequested={loadBranches}
      onToggle={() => {}}
    />
  );
  return (
    <div className={cn('space-y-2 text-12 text-[var(--text-secondary)]', !panel && 'mb-4')}>
      <div className={cn(!panel && 'font-medium text-[var(--text-tertiary)]')}>{t('orca.workerProject.label')}</div>
      {!context ? (
        <div role="status">
          {selection.failed ? (
            <>
              {remoteDevice ? (
                <ErrorNotice
                  message={t('orca.workerProject.loadFailed')}
                  description={!selection.explicitSelection ? t('orca.workerProject.fallbackDefault') : undefined}
                  actions={<>
                    <Button size="sm" variant="secondary" tone="quiet" onClick={selection.reload}>{t('commonUi.retry')}</Button>
                    {selection.explicitSelection && <Button size="sm" variant="secondary" tone="quiet" onClick={selection.useDefault}>{t('orca.workerProject.useDefault')}</Button>}
                  </>}
                />
              ) : <>
                {t('orca.workerProject.loadFailed')}{' '}
                <Button size="sm" variant="secondary" tone="quiet" onClick={selection.reload}>
                  {t('commonUi.retry')}
                </Button>
                {selection.draftLeadProject && selection.explicitSelection && <Button size="sm" variant="secondary" tone="quiet" onClick={selection.useDefault}>{followLeadLabel}</Button>}
              </>}
            </>
          ) : (
            t('ccAgent.common.loading')
          )}
        </div>
      ) : (
        <>
          <FolderPickerPopover
            open={pickerOpen && !disabled}
            onOpenChange={setPickerOpen}
            allowDialogue={dialogueAllowed}
            alwaysShowProjectSearch={dialogueAllowed}
            allowRemove={false}
            projectOptions={projectOptions}
            deviceScope={remoteDevice ? { ...remoteDevice, status: 'ready' } : undefined}
            onAddRemoteProject={remoteDevice ? () => setBrowseOpen(true) : undefined}
            onSelect={selection.select}
            align="start"
          >
            <button
              type="button"
              disabled={disabled}
              aria-label={panel ? t('orca.workerProject.label') : undefined}
              data-worker-project-field={panel ? '' : undefined}
              className={cn('flex min-h-8 max-w-full items-center gap-2 border border-[var(--border-default)] px-3 text-13 text-[var(--text-primary)] hover:bg-[var(--surface-hover)]',
                panel ? 'w-full rounded-lg bg-[var(--settings-input-bg)]' : 'rounded-full')}
            >
              {dialogueSelected ? <MessageCircle size={14} className="shrink-0" /> : <Folder size={14} className="shrink-0" />}
              <span className="min-w-0 truncate" title={panel && !dialogueSelected && !currentProject ? selectedName : undefined}>
                {displayedProject}
              </span>
              <ChevronDown size={12} className={cn('shrink-0', panel && 'ml-auto')} />
            </button>
          </FolderPickerPopover>
          {(selection.draftLeadProject || context?.dialogue) && selection.explicitSelection && (
            <Button size="sm" variant="secondary" tone="quiet" onClick={selection.useDefault}>{followLeadLabel}</Button>
          )}
          {remoteDevice && browseOpen ? <AddRemoteProjectDialog
            open={browseOpen}
            onOpenChange={setBrowseOpen}
            initialDeviceId={remoteDevice.deviceId}
            fixedDeviceId={remoteDevice.deviceId}
            existingOnly
            title={t('orca.workerProject.label')}
            confirmText={t('newChat.folderPicker.selectFolder')}
            onProjectAdded={(target) => {
              if (target.kind !== 'device-link' || target.deviceId !== remoteDevice.deviceId
                || browseScopeRef.current !== selection.scope) return;
              selection.select(target.path, 'browse');
            }}
          /> : null}
          {dialogueSelected ? (
            <div>{t('orca.createWorker.remoteDirChatHint', { device: remoteDevice?.deviceName ?? t('settings.remoteControl.v2.node.thisComputer') })}</div>
          ) : <>
          {!currentDialogue && context.selected.exists &&
            context.selected.baseRepo &&
            context.selected.headState !== 'unborn' &&
            !checked && (
              <div className="break-words" title={context.selected.directory}>
                {sameProject
                  ? t('orca.workerProject.shared', {
                      project: sharedName,
                      branch: currentBranchLabel,
                    })
                  : t(
                      detached ? 'orca.workerProject.directDetached' : 'orca.workerProject.direct',
                      {
                        project: selectedName,
                        branch: currentBranchLabel,
                      },
                    )}
              </div>
            )}
          {context.selected.exists &&
            sameProject &&
            !currentDialogue && context.selected.directory !== context.recordedDirectory && (
              <div>{t('orca.workerProject.inferred')}</div>
            )}
          {context.selected.exists && !sameProject && !checked && context.selected.dirty && (
            <div>{t('orca.workerProject.dirty')}</div>
          )}
          {!context.selected.exists ? (
            <div role="status">
              {t('orca.workerProject.missingDirectory')}
              {remoteDevice && selection.explicitSelection && <Button size="sm" variant="secondary" tone="quiet" onClick={selection.useDefault}>{t('orca.workerProject.useDefault')}</Button>}
            </div>
          ) : canWorktree ? (
            <>
              <label className="flex min-h-8 cursor-pointer items-center gap-2">
                <Checkbox
                  checked={checked}
                  disabled={disabled}
                  onChange={(event) => selection.setChecked(event.target.checked)}
                />
                {t('orca.workerProject.newWorktree')}
              </label>
              {checked && (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <span>{t('orca.workerProject.from')}</span>
                    {worktreePicker}
                    <span>{t('orca.workerProject.fromSuffix')}</span>
                  </div>
                  {sameProject && (
                    <div className="leading-relaxed">
                      {t('orca.workerProject.splitWarning', { branch: sourceBranchLabel })}
                    </div>
                  )}
                </>
              )}
            </>
          ) : (
            <div className="break-words">
              {currentDialogue ? t('orca.workerProject.dialogue')
                : t(context.selected.headState === 'unborn' ? 'orca.workerProject.emptyRepo' : 'orca.workerProject.notGit', {
                  directory: context.selected.directory,
                })}
            </div>
          )}
          </>}
        </>
      )}
    </div>
  );
}
