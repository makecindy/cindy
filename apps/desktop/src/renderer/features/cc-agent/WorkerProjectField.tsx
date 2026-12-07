import { useEffect, useRef, useState } from 'react';
import { Folder, ChevronDown, MessageCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  FolderPickerPopover,
  type FolderPickerSelectSource,
} from '@/components/new-chat/FolderPickerPopover';
import { BranchWorktreeChip } from '@/components/new-chat/WorktreeChipsRow';
import { AddRemoteProjectDialog } from '@/components/new-chat/AddRemoteProjectDialog';
import { orcaWorkflowsForDevice } from '@/lib/makerTransport';
import type { ListBranchesResp } from '@/lib/worktree.types';
import { ErrorNotice } from '@/components/ui/error-notice';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { workingDirEquals } from '../../../shared/workingDir';
import {
  qualifyLocalWorkerBranch,
  type WorkerProjectContext,
  type WorkerWorktreeRequest,
} from '../../../shared/orca-worker-project';

const basename = (value: string) =>
  value
    .replace(/[\\/]$/, '')
    .split(/[\\/]/)
    .pop() || value;

/** 选中项目的显示名:主仓目录名,不带 worktree 后缀。 */
export function workerProjectName(context: WorkerProjectContext): string {
  return basename(context.selected.baseRepo ?? context.selected.directory);
}

export function useWorkerProjectSelection(
  open: boolean,
  leadSessionId: string | undefined,
  enabled: boolean,
  options: { deviceId?: string; active?: boolean; windows?: boolean } = {},
) {
  const { deviceId, active = enabled, windows = false } = options;
  const owner = getDataOwnerGeneration();
  const baseScope = JSON.stringify([open, leadSessionId, deviceId, owner]);
  const scope = JSON.stringify([baseScope, active]);
  const [target, setTarget] = useState<{ scope: string; directory?: string; dialogue?: true }>();
  const dialogueSelected = target?.scope === scope && target.dialogue === true;
  const directory = target?.scope === scope ? target.directory : undefined;
  const [checked, setChecked] = useState(false);
  const [sourceBranch, setSourceBranch] = useState('');
  const [retry, setRetry] = useState(0);
  const baseSnapshot = useRef<{ scope: string; context: WorkerProjectContext } | undefined>(
    undefined,
  );
  const [snapshot, setSnapshot] = useState<{
    key: string;
    context?: WorkerProjectContext;
    preferredBranch?: string;
    failed?: boolean;
  }>();
  const key = JSON.stringify([scope, enabled, directory, retry]);
  const rejectionScope = useRef({ key, active: true });
  if (rejectionScope.current.key !== key) rejectionScope.current = { key, active: true };
  const rejection = rejectionScope.current;
  useEffect(() => {
    rejection.active = true;
    return () => { rejection.active = false; };
  }, [rejection]);
  useEffect(() => {
    setTarget(undefined);
    setChecked(false);
    setSourceBranch('');
    setSnapshot(undefined);
    if (baseSnapshot.current?.scope !== baseScope || !open || (!deviceId && !active)) baseSnapshot.current = undefined;
  }, [scope, baseScope, open, active, deviceId]);
  useEffect(() => {
    // Capability eviction invalidates B's opening snapshot, but keeps explicit user
    // selection intent so a reconnect cannot silently replace the selected directory.
    if (deviceId && active && !enabled) baseSnapshot.current = undefined;
  }, [deviceId, active, enabled]);
  useEffect(() => {
    if (!open || !enabled || !leadSessionId) return;
    let cancelled = false;
    const capturedOwner = getDataOwnerGeneration();
    const read = async (): Promise<WorkerProjectContext> => {
      const workflows = deviceId ? orcaWorkflowsForDevice(deviceId) : window.electronAPI.localDb.orcaWorkflows;
      let base = baseSnapshot.current?.scope === baseScope ? baseSnapshot.current.context : undefined;
      if (!base) {
        base = await workflows.projectContext(leadSessionId);
        if (!base?.selected || typeof base.selected.directory !== 'string'
          || !base.inherited || typeof base.inherited.directory !== 'string' || !Array.isArray(base.projects))
          throw new Error('Invalid Worker project context');
        if (!cancelled && isDataOwnerGenerationCurrent(capturedOwner)) baseSnapshot.current = { scope: baseScope, context: base };
      }
      if (directory === undefined || cancelled || !isDataOwnerGenerationCurrent(capturedOwner)) return base;
      const selected = await workflows.projectContext(
        leadSessionId,
        directory,
      );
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
            /* Old hosts without this read keep the checkout's current branch. */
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
        if (!cancelled && isDataOwnerGenerationCurrent(capturedOwner)) setSnapshot({ key, failed: true });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [key, baseScope, open, enabled, leadSessionId, directory, deviceId]);
  const context = enabled && snapshot?.key === key ? snapshot.context : undefined;
  const sameDir = (a: string | null | undefined, b: string | null | undefined) =>
    deviceId ? workingDirEquals(a, b, { windows }) : a === b;
  const sameProject = !dialogueSelected && !!context && sameDir(context.selected.directory, context.inherited.directory);
  const explicitSelection = active && (directory !== undefined || checked || dialogueSelected);
  const failed = enabled && snapshot?.key === key && snapshot.failed;
  const useDefault = () => {
    setTarget({ scope });
    setChecked(false);
    setSourceBranch('');
  };
  const canWorktree =
    !dialogueSelected && !!context?.selected.exists &&
    !!context.selected.baseRepo &&
    context.selected.headState !== 'unborn' &&
    !(sameProject && context.dialogue);
  const explicitBranch =
    sourceBranch || (snapshot?.key === key ? snapshot.preferredBranch : undefined);
  const currentBranch = context?.selected.branch ?? '';
  const branch = explicitBranch || currentBranch;
  // Picker and preference values already use a full ref for the remote option.
  const checkoutSource =
    explicitBranch || context?.selected.headState === 'branch'
      ? qualifyLocalWorkerBranch(branch)
      : branch;
  return {
    context,
    dialogueSelected,
    sameProject,
    canWorktree,
    checked,
    setChecked,
    branch,
    setSourceBranch,
    failed,
    explicitSelection,
    scope,
    useDefault,
    reload: () => setRetry((value) => value + 1),
    // A failed create is authoritative, but its directory reason also covers policy
    // denials. Re-probe the selected B directory once to distinguish a missing path.
    refreshRejectedDirectory: async () => {
      const isCurrent = () => rejection.active && rejectionScope.current === rejection
        && isDataOwnerGenerationCurrent(owner);
      if (!deviceId || !leadSessionId || !context || !isCurrent()) return;
      try {
        const selected = await orcaWorkflowsForDevice(deviceId).projectContext(leadSessionId, context.selected.directory);
        if (!selected || typeof selected.directory !== 'string') throw new Error('Invalid Worker project selection');
        if (!isCurrent()) return;
        const refreshed = { ...context, selected };
        if (directory === undefined) baseSnapshot.current = { scope: baseScope, context: refreshed };
        setSnapshot({ key, context: refreshed });
      } catch {
        if (isCurrent()) setSnapshot({ key, failed: true });
      }
    },
    ready: dialogueSelected || (!!context?.selected.exists && (!checked || (canWorktree && !!branch)))
      || (!!deviceId && failed === true && !explicitSelection),
    select: (value: string, source: FolderPickerSelectSource = 'project') => {
      const current = context?.inherited.baseRepo ?? context?.recordedDirectory;
      setTarget(source === 'dialogue'
        ? { scope, dialogue: true }
        : { scope, directory: source !== 'browse' && sameDir(value, current) ? undefined : value });
      setChecked(false);
      setSourceBranch('');
    },
    fields: (dialogueSelected ? { workerDialogue: true } : context
      ? {
          ...(directory !== undefined && !sameProject
            ? { projectPath: context.selected.baseRepo ?? context.selected.directory }
            : {}),
          ...(!sameDir(context.selected.directory, context.recordedDirectory)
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
}: {
  selection: ReturnType<typeof useWorkerProjectSelection>;
  disabled: boolean;
  remoteDevice?: { deviceId: string; deviceName: string };
  dialogueAllowed?: boolean;
}) {
  const { t } = useTranslation();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [browseOpen, setBrowseOpen] = useState(false);
  const [branchSnapshot, setBranchSnapshot] = useState<{
    scope: string;
    values: string[];
    remoteDefaultBranch?: string;
    failed?: boolean;
  }>();
  const [branchLoading, setBranchLoading] = useState(false);
  const { context, dialogueSelected, sameProject, canWorktree, checked, branch } = selection;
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
  const selectedName = context ? workerProjectName(context) : '';
  const inheritedLabel = context?.dialogue && dialogueAllowed ? t('orca.workerProject.leadDialogue') : t('orca.workerProject.current');
  const projectOptions = context && (remoteDevice || (context.dialogue && dialogueAllowed))
    ? context.projects.map(project => ({
        ...project,
        ...(context.dialogue && dialogueAllowed && project.path === (context.inherited.baseRepo ?? context.recordedDirectory)
          ? { name: inheritedLabel } : {}),
        ...(remoteDevice ? { remoteDevice } : {}),
      }))
    : context?.projects;
  const sharedName = context
    ? `${selectedName}${context.selected.isWorktree ? ` (${context.selected.worktreeName ?? basename(context.selected.directory)})` : ''}`
    : '';
  const detached = context?.selected.headState === 'detached';
  const currentBranchLabel = detached
    ? t('orca.workerProject.detachedHead', { sha: context.selected.branch?.slice(0, 8) })
    : (context?.selected.branch ?? '—');
  const sourceBranchLabel =
    detached && branch === context?.selected.branch
      ? currentBranchLabel
      : branch.replace(/^refs\/remotes\//, '');
  return (
    <div className="mb-4 space-y-2 text-12 text-[var(--text-secondary)]">
      <div className="font-medium text-[var(--text-tertiary)]">{t('orca.workerProject.label')}</div>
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
              className="flex min-h-8 max-w-full items-center gap-2 rounded-full border border-[var(--border-default)] px-3 text-13 text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
            >
              {dialogueSelected ? <MessageCircle size={14} className="shrink-0" /> : <Folder size={14} className="shrink-0" />}
              <span className="truncate">
                {dialogueSelected ? t('newChat.folderPicker.dialogue') : sameProject ? inheritedLabel : selectedName}
              </span>
              <ChevronDown size={12} className="shrink-0" />
            </button>
          </FolderPickerPopover>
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
          {context.selected.exists &&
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
            context.selected.directory !== context.recordedDirectory && (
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
                    <BranchWorktreeChip
                      branchOnly
                      compact
                      branchLabel={branch}
                      baseRepo={base}
                      deviceId={remoteDevice?.deviceId}
                      remoteDefaultBranch={
                        branchSnapshot?.scope === branchScope
                          ? branchSnapshot.remoteDefaultBranch
                          : undefined
                      }
                      branchDisplayLabel={sourceBranchLabel}
                      branches={branchSnapshot?.scope === branchScope ? branchSnapshot.values : []}
                      branchesLoading={branchLoading}
                      branchesFailed={
                        branchSnapshot?.scope === branchScope && branchSnapshot.failed === true
                      }
                      onRetryBranches={loadBranches}
                      checked={false}
                      branchSourceSelected
                      branchInteractive={!disabled}
                      onPick={selection.setSourceBranch}
                      onOpenRequested={loadBranches}
                      onToggle={() => {}}
                    />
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
              {t(
                sameProject && context.dialogue
                  ? 'orca.workerProject.dialogue'
                  : context.selected.headState === 'unborn'
                    ? 'orca.workerProject.emptyRepo'
                    : 'orca.workerProject.notGit',
                { directory: context.selected.directory },
              )}
            </div>
          )}
          </>}
        </>
      )}
    </div>
  );
}
