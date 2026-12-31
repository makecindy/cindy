import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const readSource = (...segments: string[]): string =>
  readFileSync(resolve(__dirname, '..', ...segments), 'utf8').replace(/\r\n?/g, '\n');

const newMakerDraftRouteSource = readSource('features', 'cc-agent', 'NewMakerDraftRoute.tsx');
const remoteDefaultsSource = readSource('features', 'cc-agent', 'useRemoteDraftDefaults.ts');
const ccAgentSessionViewSource = readSource('features', 'cc-agent', 'CCAgentSessionView.tsx');

const worktreeChipsSource = readSource('components', 'new-chat', 'WorktreeChipsRow.tsx');

const folderPickerPopoverSource = readSource('components', 'new-chat', 'FolderPickerPopover.tsx');
const mainLayoutSource = readSource('components', 'layout', 'MainLayout.tsx');
const sidebarShellSource = readSource('components', 'sidebar', 'Sidebar.tsx');

const addRemoteProjectDialogSource = readSource(
  'components',
  'new-chat',
  'AddRemoteProjectDialog.tsx',
);

const projectPickerOptionsHookSource = readSource('hooks', 'useProjectPickerOptions.ts');

const deviceLinkProjectsHookSource = readSource('hooks', 'useDeviceLinkProjects.ts');

const remoteSessionHandoffSource = readSource('features', 'cc-agent', 'remoteSessionHandoff.ts');

const remoteCollabHandoffSource = readSource('features', 'cc-agent', 'remoteCollabHandoff.ts');

const deviceSwitcherPillSource = readSource('components', 'new-chat', 'DeviceSwitcherPill.tsx');

const controllableDevicesHookSource = readSource('hooks', 'useControllableDevices.ts');
const deviceListSource = readSource('features', 'device-link', 'useDeviceLinkDeviceList.ts');

const deviceLinkRemoteProjectsSource = readSource(
  'features',
  'device-link',
  'useDeviceLinkRemoteProjects.ts',
);

const deviceProvidersHookSource = readSource('hooks', 'useDeviceProviders.ts');

const agentCapabilitiesHookSource = readSource('hooks', 'useAgentCapabilities.ts');
const availableAgentsHookSource = readSource('hooks', 'useAvailableAgents.ts');

const scheduleFormDialogSource = readSource(
  'features',
  'scheduler',
  'components',
  'ScheduleFormDialog.tsx',
);

const scheduleChipsSource = readSource('features', 'scheduler', 'components', 'ScheduleChips.tsx');

const newGoalDialogSource = readSource('components', 'new-chat', 'NewGoalDialog.tsx');

const chatInputSource = readSource('components', 'new-chat', 'ChatInput.tsx');

const sidebarUpperSource = readSource('features', 'cc-agent', 'CCAgentSidebarUpper.tsx');

describe('Shared create project picker', () => {
  it('builds project options from the persistent recent_workdirs table, not from live sessions', () => {
    expect(projectPickerOptionsHookSource).toContain('useRecentWorkdirs()');
    expect(projectPickerOptionsHookSource).toContain('extractDisplayName(');
    expect(projectPickerOptionsHookSource).toContain('getProjectPickerEmptyLabelKey');
    expect(newMakerDraftRouteSource).toContain(
      'const recentProjectOptions = useProjectPickerOptions()',
    );
    expect(newMakerDraftRouteSource).not.toContain('groupSessions(projectCandidates).projects');
    expect(newMakerDraftRouteSource).not.toContain('sortProjectsForSidebar(');
  });

  it('keeps the CREATE AGENT route from rendering internal project/sidebar chrome', () => {
    expect(newMakerDraftRouteSource).toContain('projectOptions={projectPickerOptions}');
    expect(newMakerDraftRouteSource).toContain('data-testid="create-agent-mode-pill"');
    expect(newMakerDraftRouteSource).not.toContain('emptyProjectLabel={emptyProjectLabel}');
    expect(newMakerDraftRouteSource).not.toContain(
      'getProjectPickerEmptyLabelKey(workspacePrompt)',
    );
    expect(newMakerDraftRouteSource).toMatch(/<WorktreeChipsRow[\s\S]*?variant="advancedOnly"/);
    expect((newMakerDraftRouteSource.match(/<WorktreeChipsRow/g) ?? []).length).toBe(1);
    expect(newMakerDraftRouteSource).not.toContain('data-testid="create-agent-sidebar"');
    expect(worktreeChipsSource).toContain("t('newChat.folderPicker.dialogue')");
    expect(worktreeChipsSource).toContain('emptyProjectLabel ??');
    expect(folderPickerPopoverSource).toContain("handleSelectPath('', 'dialogue')");
  });

  it('automation form uses the same project picker source and popover', () => {
    expect(scheduleFormDialogSource).toContain('const projectOptions = useProjectPickerOptions()');
    expect(scheduleFormDialogSource).not.toContain('useProjectGroups(');
    expect(scheduleFormDialogSource).not.toContain('useCCSessions(');
    expect(scheduleChipsSource).toContain('FolderPickerPopover');
    expect(scheduleChipsSource).toContain('projectOptions={projectOptions}');
    expect(scheduleChipsSource).toContain("source === 'dialogue'");
    expect(scheduleChipsSource).toContain("getProjectPickerEmptyLabelKey('generic')");
  });

  it('waits for async folder selection before closing the controlled popover', () => {
    const start = folderPickerPopoverSource.indexOf('const handleSelectPath = async');
    const end = folderPickerPopoverSource.indexOf('const handleRemoveProject', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = folderPickerPopoverSource.slice(start, end);
    const selectAt = body.indexOf('await onSelect(folderPath, source, option);');
    const closeAt = body.indexOf('onOpenChange(false);');
    expect(selectAt).toBeGreaterThan(-1);
    expect(closeAt).toBeGreaterThan(selectAt);
    expect(body).toContain('finally {');
  });

  it('restores a hidden local project before applying the selected folder to the draft', () => {
    const handlerStart = newMakerDraftRouteSource.indexOf(
      'const handleModePickerSelect = useCallback(',
    );
    const handlerEnd = newMakerDraftRouteSource.indexOf(
      'const handleWtEnabledChange = useCallback(',
      handlerStart,
    );
    const handler = newMakerDraftRouteSource.slice(handlerStart, handlerEnd);

    expect(handler).toContain("source !== 'dialogue' && !effectiveDeviceLinkDeviceId");
    expect(handler).toContain('await requestSidebarProjectRestore(localProjectKey)');
    expect(handler).toContain('selectionSeq !== modePickerSelectionSeqRef.current');
    expect(handler.indexOf('await requestSidebarProjectRestore(localProjectKey)')).toBeLessThan(
      handler.indexOf("handleWorkingDirChange(source === 'dialogue' ? null : path)"),
    );
    expect(sidebarUpperSource).toContain('registerSidebarProjectRestoreHandler((projectKey) =>');
    expect(sidebarUpperSource).toContain('restoreSelectedHiddenProject({');
  });

  it('holds the existing creation lock until project restoration commits the draft target', () => {
    const handlerStart = newMakerDraftRouteSource.indexOf(
      'const handleModePickerSelect = useCallback(',
    );
    const handlerEnd = newMakerDraftRouteSource.indexOf(
      'const handleWtEnabledChange = useCallback(',
      handlerStart,
    );
    const handler = newMakerDraftRouteSource.slice(handlerStart, handlerEnd);
    const guardAt = handler.indexOf('if (sendInFlightRef.current || directoryRecoveryRef.current?.isSelecting()) return;');
    const selectionAt = handler.indexOf(
      'const selectionSeq = ++modePickerSelectionSeqRef.current;',
    );
    const lockAt = handler.indexOf('markSendInFlight(true);');
    const restoreAt = handler.indexOf('await requestSidebarProjectRestore(localProjectKey);');
    const applyAt = handler.indexOf('handleWorkingDirChange(path);');
    const unlockAt = handler.indexOf('markSendInFlight(false);');

    expect(guardAt).toBeGreaterThan(-1);
    expect(selectionAt).toBeGreaterThan(guardAt);
    expect(lockAt).toBeGreaterThan(selectionAt);
    expect(restoreAt).toBeGreaterThan(lockAt);
    expect(applyAt).toBeGreaterThan(restoreAt);
    expect(unlockAt).toBeGreaterThan(applyAt);
    expect(handler.slice(lockAt, unlockAt)).toContain('finally {');
  });

  it('keeps picker choices disabled until the accepted selection finishes', () => {
    expect(folderPickerPopoverSource).toContain('if (selectionPendingRef.current) return;');
    expect(folderPickerPopoverSource).toContain('selectionPendingRef.current = true;');
    expect((folderPickerPopoverSource.match(/disabled=\{selectionPending\}/g) ?? []).length).toBe(
      9,
    );
    expect(folderPickerPopoverSource).toContain('quick.disabled || selectionPending');

    const handlerStart = folderPickerPopoverSource.indexOf('const handleSelectPath = async (');
    const handlerEnd = folderPickerPopoverSource.indexOf(
      'const handleRemoveProject =',
      handlerStart,
    );
    const handler = folderPickerPopoverSource.slice(handlerStart, handlerEnd);
    expect(handler.indexOf('selectionPendingRef.current = true;')).toBeLessThan(
      handler.indexOf('await onSelect(folderPath, source, option);'),
    );
    expect(handler.indexOf('await onSelect(folderPath, source, option);')).toBeLessThan(
      handler.indexOf('onOpenChange(false);'),
    );
  });

  it('mounts the sidebar restore owner on demand instead of keeping collapsed new-task content mounted', () => {
    expect(mainLayoutSource).not.toContain(
      "forceMountFeatureContent={location.pathname === '/cc-agent/new'}",
    );
    expect(sidebarShellSource).toContain('usePendingSidebarProjectRestore()');
    expect(sidebarShellSource).toContain('settleUnfulfilledSidebarProjectRestoreRequests()');
  });

  it('invalidates an in-flight folder restore before applying a same-route dialogue target', () => {
    const effectStart = newMakerDraftRouteSource.indexOf(
      'handledDialogueTargetRequestRef.current = dialogueTargetRequest.requestId;',
    );
    const effectEnd = newMakerDraftRouteSource.indexOf(
      'const handleRemoteProjectAdded = useCallback(',
      effectStart,
    );
    const effect = newMakerDraftRouteSource.slice(effectStart, effectEnd);
    const invalidateAt = effect.indexOf('modePickerSelectionSeqRef.current += 1;');
    const applyAt = effect.indexOf('applyDraftTarget({');

    expect(invalidateAt).toBeGreaterThan(-1);
    expect(applyAt).toBeGreaterThan(invalidateAt);
  });

  it('keeps dialogue outside of the project group in the picker menu', () => {
    const topHeadingIndex = folderPickerPopoverSource.indexOf(
      "t('newChat.folderPicker.dialogueOrSelectProject')",
    );
    const dialogueOptionIndex = folderPickerPopoverSource.indexOf(
      "t('newChat.folderPicker.dialogue')",
    );
    const projectsHeadingIndex = folderPickerPopoverSource.indexOf(
      "t('newChat.folderPicker.projects')",
    );

    expect(topHeadingIndex).toBeGreaterThanOrEqual(0);
    expect(dialogueOptionIndex).toBeGreaterThan(topHeadingIndex);
    expect(projectsHeadingIndex).toBeGreaterThan(dialogueOptionIndex);
    expect(folderPickerPopoverSource).toContain("t('newChat.folderPicker.browseProjectFolder')");
  });

  it('keeps route-local placeholder state out of CREATE AGENT after sidebar ownership moved to the app shell', () => {
    expect(newMakerDraftRouteSource).not.toContain(
      'getWorkspacePromptFromRouteState(location.state)',
    );
    expect(newMakerDraftRouteSource).not.toContain("setWorkspacePrompt('dialogue')");
    expect(newMakerDraftRouteSource).toContain('getDefaultNewTaskWorkingDir(dataOwnerId)');
    expect(newMakerDraftRouteSource).not.toContain(
      '[location.key, location.state, routeWorkspacePrompt]',
    );
  });

  it('keeps remote worktree preferences authoritative and blocks unresolved worktree drafts', () => {
    expect(newMakerDraftRouteSource).toContain("'maker:apply-new-maker-worktree-pref'");
    const toggleHandler = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf('const handleWtEnabledChange = useCallback('),
      newMakerDraftRouteSource.indexOf('const handleWtSourceBranchChange = useCallback('),
    );
    expect(toggleHandler.indexOf('setWtEnabled(enabled)')).toBeGreaterThan(
      toggleHandler.indexOf("'maker:apply-new-maker-worktree-pref'"),
    );
    expect(newMakerDraftRouteSource).toContain(
      'const next = resolveDeviceLinkWorktreeEnabled(previous, frame);',
    );
    expect(newMakerDraftRouteSource).toContain('if (next !== null) setWtEnabled(next);');
    expect(newMakerDraftRouteSource).toContain('wt.enabled && wt.baseRepo');
    const sendGuardStart = newMakerDraftRouteSource.indexOf(
      '&& selectedWorktree.confirmedIneligible !== true',
    );
    expect(sendGuardStart).toBeGreaterThan(-1);
    const sendGuard = newMakerDraftRouteSource.slice(
      sendGuardStart,
      newMakerDraftRouteSource.indexOf('const dataOwnerAtSend = getDataOwnerGeneration();'),
    );
    expect(sendGuard).toContain('worktreeMissingRepo');
    expect(sendGuard).toContain('!selectedWorktree.branchPreferenceReady');
    expect(sendGuard).toContain('selectedWorktree.supportsRecoveryKeyDiscard !== true');
    expect(sendGuard).toContain('return false;');
  });

  it('only forwards a worktree-eligible repo root to fail-closed creation gates', () => {
    expect(worktreeChipsSource).toContain('const gitEligible: boolean | null = detect.data');
    expect(worktreeChipsSource).toContain('detect.data.gitInstalled && detect.data.isGitRepo && !detect.data.isInsideWorktree');
    expect(worktreeChipsSource).toContain('const baseRepo = gitEligible ? (detect.data!.repoRoot ?? null) : null;');
  });

  it('mirrors the repo-scoped source branch through the selected working device', () => {
    expect(newMakerDraftRouteSource).toContain(
      'window.electronAPI.getNewMakerWorktreeBranchPreference(wtBaseRepo)',
    );
    expect(newMakerDraftRouteSource).toContain(
      "'maker:get-new-maker-worktree-branch-pref'",
    );
    expect(newMakerDraftRouteSource).toContain(
      'window.electronAPI.applyNewMakerWorktreeBranchPreference(',
    );
    expect(newMakerDraftRouteSource).toContain(
      "'maker:apply-new-maker-worktree-branch-pref'",
    );
    expect(newMakerDraftRouteSource).toContain(
      'snapshot.revision < previous.revision',
    );
    expect(newMakerDraftRouteSource).toContain(
      'sameDraftWorktreeBranchTarget(requestTarget, currentTarget)',
    );
    expect(newMakerDraftRouteSource).toContain(
      'window.electronAPI.onNewMakerWorktreeBranchChanged(',
    );
    expect(newMakerDraftRouteSource).toContain(
      "push.channel !== 'maker:new-maker-worktree-branch:changed'",
    );
    expect(newMakerDraftRouteSource).toContain(
      'push.deviceId !== target.deviceId',
    );
    expect(newMakerDraftRouteSource).toContain('disabled={wtCreating || sendInFlight || directoryRecoverySelecting}');
    expect(newMakerDraftRouteSource).toContain(
      'branchDisabled={wtBranchPreferenceLoading || wtBranchPreferenceSaving}',
    );
    expect(newMakerDraftRouteSource).toContain(
      'checkboxDisabled={wtPreferenceSaving}',
    );
    expect(newMakerDraftRouteSource).toContain('if (snapshot === null) {');
    expect(newMakerDraftRouteSource).toContain(
      'if (isWorktreeBranchPreferenceChannelUnsupported(error)) {',
    );
    expect(newMakerDraftRouteSource).toContain('wtBranchPreferenceErrorRef.current = true;');

    const branchHandler = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf('const handleWtSourceBranchChange = useCallback('),
      newMakerDraftRouteSource.indexOf('const handleWtBaseRepoChange = useCallback('),
    );
    expect(branchHandler).not.toContain('setWtEnabled(');
    expect(branchHandler).not.toContain('setWorktreePreference(');
  });

  it('treats checkbox and branch host writes as independent creation transactions', () => {
    const sendStart = newMakerDraftRouteSource.indexOf('const handleSend = useCallback(');
    const goalStart = newMakerDraftRouteSource.indexOf('const handleCreateGoal = useCallback(');
    const send = newMakerDraftRouteSource.slice(sendStart, goalStart);
    const goal = newMakerDraftRouteSource.slice(goalStart);

    for (const flow of [send, goal]) {
      expect(flow).toContain('wtPreferenceSavingRef.current');
      expect(flow).toContain('wtPreferenceAuthorityUnknownRef.current');
      expect(flow).toContain('wtBranchPreferenceSavingRef.current');
    }
    expect(newMakerDraftRouteSource).toContain('wtPreferenceWriteChainRef.current');
    expect(newMakerDraftRouteSource).toContain('wtBranchWriteChainRef.current');
    expect(newMakerDraftRouteSource).toContain('wtBranchWriteSeqRef.current');
  });

  it('only commits a branch write after host authority observes that exact requested branch', () => {
    const branchHandler = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf('const handleWtSourceBranchChange = useCallback('),
      newMakerDraftRouteSource.indexOf('const handleWtBaseRepoChange = useCallback('),
    );

    expect(branchHandler).toContain('parsedSnapshot!.sourceBranch === normalized');
    expect(branchHandler).toContain('parsedSnapshot!.revision > revisionAtStart');

    expect((branchHandler.match(/current\.sourceBranch === normalized/g) ?? []).length).toBe(2);
    expect(branchHandler).not.toContain('armWtBranchCommittedValue(parsedSnapshot!.sourceBranch)');
    expect(branchHandler).not.toContain('armWtBranchCommittedValue(current.sourceBranch)');

    expect(branchHandler).not.toContain('wtBranchSyncRef.current = null;');
    expect(branchHandler).toContain('setWtSourceBranch(normalized);');
    expect(branchHandler).toContain('setWtBranchPreferenceError(true);');
  });

  it('refreshes both creation callbacks when the remote plan selection changes', () => {
    for (const handler of ['handleSend', 'handleCreateGoal']) {
      const start = newMakerDraftRouteSource.indexOf(`const ${handler} = useCallback(`);
      expect(start).toBeGreaterThan(-1);
      const end = newMakerDraftRouteSource.indexOf('\n  );', start);
      const callback = newMakerDraftRouteSource.slice(start, end);
      const dependencies = callback.slice(callback.lastIndexOf('\n    ['));
      expect(callback).toContain('planModeEnabled: effectivePlanMode');
      expect(dependencies).toMatch(/\beffectivePlanMode\s*,/);
    }
  });

  it('creates managed worktrees before starting either local or device-link goals', () => {
    const goal = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf('const handleCreateGoal = useCallback('),
    );
    const localCreate = goal.indexOf('const newSession = await createSession({');
    const localWorktree = goal.indexOf('await prepareLocalGoalWorktree({', localCreate);
    const localGoalRequest = goal.indexOf('const setGoal = () => window.electronAPI.maker.setGoal(', localWorktree);
    const localSetGoal = goal.indexOf('await setGoal();', localGoalRequest);
    expect(localCreate).toBeGreaterThan(-1);
    expect(localWorktree).toBeGreaterThan(localCreate);
    expect(localGoalRequest).toBeGreaterThan(localWorktree);
    expect(localSetGoal).toBeGreaterThan(localGoalRequest);
    expect(goal.indexOf('goalAccepted = true;', localSetGoal)).toBeGreaterThan(localSetGoal);

    const remoteWorktree = goal.indexOf("invokeRemote('worktree:create'");
    const remoteClaim = goal.indexOf('createRemoteSessionWithPrecreatedWorktree({', remoteWorktree);
    const pendingGoal = goal.indexOf('setPendingGoal(remoteSessionId', remoteClaim);
    expect(goal.indexOf('recoverPendingRemotePrecreatedWorktrees({')).toBeGreaterThan(-1);
    expect(remoteWorktree).toBeGreaterThan(-1);
    expect(remoteClaim).toBeGreaterThan(remoteWorktree);
    expect(pendingGoal).toBeGreaterThan(remoteClaim);
  });

  it('merges branch and worktree into a single calm capsule with progressive popover disclosure', () => {
    expect(worktreeChipsSource).toContain('function BranchWorktreeChip');
    expect(worktreeChipsSource).toContain('data-testid="create-agent-branch-worktree"');
    expect(worktreeChipsSource).toContain(
      '!(disabled || branchDisabled || environmentDisabled || checkout.busy) &&',
    );
    expect(worktreeChipsSource).toContain('aria-disabled={!canOpenPopover}');
    expect(worktreeChipsSource).toContain('tabIndex={canOpenPopover ? 0 : -1}');
    expect(worktreeChipsSource).not.toMatch(/\n\s+disabled=\{!branchInteractive\}/);
    expect(worktreeChipsSource).toContain(
      'effectiveWorktreeEnabled || branchListWanted ? baseRepo : null',
    );
    expect(worktreeChipsSource).not.toContain(
      'useBranches(effectiveWorktreeEnabled ? baseRepo : null',
    );
    expect(worktreeChipsSource).toContain('checked || branchSourceSelected');
    expect(worktreeChipsSource).not.toContain('function BranchChip');
    expect(worktreeChipsSource).not.toContain('function WorktreeChip(');
  });

  it('keeps remote project drafts out of local workspace probes', () => {
    expect(newMakerDraftRouteSource).toContain('if (wd && !isRemoteProjectDraft');
    expect(worktreeChipsSource).toContain('deviceLinkReconnectEpoch + branchCheckEpoch,');
    expect(newMakerDraftRouteSource).toContain(
      'deviceLinkReconnectEpoch={remoteDraftRefreshEpoch}',
    );
    expect(worktreeChipsSource).not.toContain("sourceBranch || branches.current || 'main'");
  });

  it('invalidates worktree probe-derived fields when the selected project changes', () => {
    const start = newMakerDraftRouteSource.indexOf('const handleWorkingDirChange');
    const end = newMakerDraftRouteSource.indexOf(
      'useEffect(() => {\n    if (getDraft().extraDirs.length > 0 || getDraft().writableDirs.length > 0) {',
      start,
    );
    const handler = newMakerDraftRouteSource.slice(start, end);
    const actionStart = newMakerDraftRouteSource.indexOf('const applyDraftTarget = useCallback(');
    const actionEnd = newMakerDraftRouteSource.indexOf('const handleRemoteProjectAdded = useCallback(', actionStart);
    const action = newMakerDraftRouteSource.slice(actionStart, actionEnd);

    expect(handler).toContain('applyDraftTarget({');
    expect(action).toContain('if (deviceChanged || workingDirChanged)');
    expect(action).toContain('setWtBaseRepo(null)');
    expect(action).toContain("setWtSourceBranch('')");
  });

  it('wires the remote project entry into the CREATE AGENT mode-pill picker', () => {
    expect(newMakerDraftRouteSource).toContain('import { useHasAnyRemoteTarget }');
    expect(newMakerDraftRouteSource).toContain(
      'const hasAnyRemoteTarget = useHasAnyRemoteTarget()',
    );
    expect(newMakerDraftRouteSource).toContain('onAddRemoteProject={');
    expect(newMakerDraftRouteSource).toContain('hasAnyRemoteTarget || folderPickerDeviceScope');
    expect(newMakerDraftRouteSource).toContain('useDraftProjectPins(effectiveDeviceLinkDeviceId, activeProjectOptions,');
    expect(newMakerDraftRouteSource).toContain('projectOptions={projectPins.sorted}');
    expect(newMakerDraftRouteSource).toContain('deviceScope={folderPickerDeviceScope}');
    expect(deviceLinkProjectsHookSource).toContain('loadDeviceLinkExistingProjects(deviceId)');
    expect(deviceLinkProjectsHookSource).toContain('removeDeviceLinkExistingProject(');
    expect(deviceLinkProjectsHookSource).toContain("status: 'error'");
    expect(deviceLinkProjectsHookSource).toContain('retry: () => void');
    expect(folderPickerPopoverSource).toContain("deviceScope?.status === 'error'");
    expect(folderPickerPopoverSource).toContain(
      "t('newChat.folderPicker.remoteProjectsLoadFailed'",
    );
    expect(folderPickerPopoverSource).toContain("t('newChat.folderPicker.retryRemoteProjects')");
    expect(addRemoteProjectDialogSource).toContain("res.hosts.filter((h) => h.status === 'ready')");
    expect(addRemoteProjectDialogSource).toContain('useControllableDevices()');
    expect(addRemoteProjectDialogSource).toContain('sourceGroupSsh');
    expect(addRemoteProjectDialogSource).toContain('sourceGroupDevice');
    expect(addRemoteProjectDialogSource).not.toContain('res.hosts.filter((h) => h.autoConnect)');
    expect(newMakerDraftRouteSource).toContain('resolveDeviceLinkSubmission({');
    expect(newMakerDraftRouteSource).not.toContain('buildDeviceLinkCreateArgs({');
  });

  it('gates the vendor switcher by runtime-registered agents (list-available-agents)', () => {
    expect(availableAgentsHookSource).toContain('api.listAvailableAgents()');
    expect(availableAgentsHookSource).toContain(
      "invokeModelCatalog(dl, deviceId, 'maker:list-available-agents', [])",
    );
    expect(availableAgentsHookSource).toContain("agent === 'claude-code' ? 'cc' : agent");
    expect(availableAgentsHookSource).toContain('refreshLocalCapabilities');
    expect(availableAgentsHookSource).toContain('evictDeviceCapabilities');
    expect(availableAgentsHookSource).toContain('prefetchDeviceCapabilities');
    expect(availableAgentsHookSource).toMatch(/loaded/);

    expect(newMakerDraftRouteSource).toMatch(
      /useAvailableAgents\(\s*catalogDeviceId,?\s*\)/,
    );
    expect(newMakerDraftRouteSource).not.toMatch(
      /hiddenSwitcherVendors\.includes\(draft\.vendor\)/,
    );

    expect(newMakerDraftRouteSource).toContain('hiddenVendors={hiddenSwitcherVendors}');
    expect(chatInputSource).toMatch(/useAvailableAgents\(catalogDeviceId\)/);
    expect(chatInputSource).toContain('unifiedAgents={effectiveUnifiedAgents}');
    expect(chatInputSource).toContain('if (!runtimeAgentsLoaded) return undefined;');
    expect(chatInputSource).toContain(
      '(!preserveDraftModel && kind === agentKind) || runtimeAvailableVendors.has(agentKindToVendor(kind)),',
    );
  });

  it('does not hide SSH targets for Pi (Pi SSH remote runtime landed)', () => {
    expect(addRemoteProjectDialogSource).toContain('const excludeSsh = false;');
    expect(newMakerDraftRouteSource).toContain('agentVendor={draft.vendor}');
    expect(newMakerDraftRouteSource).not.toContain("t('ccAgent.draft.piRemoteUnsupported')");
  });

  it('keeps the local machine visible in expanded mode and hides the single-device compact pill', () => {
    expect(newMakerDraftRouteSource).toContain(
      'const { devices: selectableDevices, loaded: selectableDevicesLoaded } = useSelectableDevices();',
    );
    expect(newMakerDraftRouteSource).toContain('<DeviceSwitcherPill');
    expect(deviceSwitcherPillSource).toContain('if (!expanded && devices.length === 0 && !shared.length && !selectedShare) return null');
    expect(deviceSwitcherPillSource).toContain('disabled={!device.online}');
    expect(newMakerDraftRouteSource).toContain('const handleDeviceChange = useCallback(');
    expect(newMakerDraftRouteSource).toContain('resolveDeviceSwitchWorkspace(');
    expect(newMakerDraftRouteSource).toContain('rememberDeviceTaskWorkspace(');
  });

  it('treats a picked device alone as a device-link draft so cross-device dialogues work', () => {
    expect(newMakerDraftRouteSource).toContain(
      'const isDeviceLinkDraft = effectiveDeviceLinkDeviceId != null',
    );
    expect(newMakerDraftRouteSource).toContain(
      'if (isDeviceLinkDraft && effectiveDeviceLinkDeviceId) {',
    );
    expect(newMakerDraftRouteSource).toMatch(/&&\s*wt\.supportsRecoveryKeyDiscard === true/);
    expect(newMakerDraftRouteSource).toContain(
      'onRecoveryKeyDiscardSupportChange={handleWtRecoveryKeyDiscardSupportChange}',
    );
    expect(worktreeChipsSource).toContain('detect.data.supportsRecoveryKeyDiscard === true');
  });

  it('lets goal creation accept a device-only draft (same shape as normal send)', () => {
    expect(newMakerDraftRouteSource).not.toContain(
      'if (!effectiveDeviceLinkDeviceId || !effectiveWorkingDir) {',
    );
    expect(newMakerDraftRouteSource).toContain('if (!effectiveDeviceLinkDeviceId) {');
    expect(newMakerDraftRouteSource).toContain('workingDir: remoteWorkingDir,');
  });

  it('carries the current device when only the workspace changes', () => {
    const handler = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf('const handleWorkingDirChange = useCallback('),
    );
    const body = handler.slice(0, handler.indexOf('    [applyDraftTarget'));
    expect(body).toContain('deviceId: draft.deviceLinkDeviceId,');
    expect(body).toContain('workingDir: dir,');
    const action = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf('const applyDraftTarget = useCallback('),
    );
    expect(action).toContain('deviceLinkDeviceId: req.deviceId,');
    expect(action).toContain('deviceLinkDeviceName: req.deviceName,');
  });

  it('falls back to local when the selected device is no longer selectable', () => {
    expect(newMakerDraftRouteSource).toContain(
      'if (selectableDevices.some((d) => d.deviceId === effectiveDeviceLinkDeviceId)) return;',
    );
    expect(newMakerDraftRouteSource).toContain('if (!selectableDevicesLoaded) return;');
  });

  it('restores the optimistically removed row when both remove and reload fail', () => {
    expect(deviceLinkProjectsHookSource).toContain('const restored = removedRow;');
    expect(deviceLinkProjectsHookSource).toContain('removedIndex');
  });

  it('routes folder browsing through the selected device instead of the local native picker', () => {
    expect(folderPickerPopoverSource).toContain('if (deviceScope) {');
    expect(folderPickerPopoverSource).toContain('onAddRemoteProject?.(deviceScope.deviceId);');
  });

  it('hides the add-remote-project entry once a device is selected', () => {
    expect(folderPickerPopoverSource).toContain(
      '{isProjectPicker && onAddRemoteProject && !deviceScope && (',
    );
    expect(folderPickerPopoverSource).toContain('onAddRemoteProject();');
    const emptyState = folderPickerPopoverSource.slice(
      folderPickerPopoverSource.indexOf('deviceScope && onAddRemoteProject ? ('),
    );
    expect(emptyState.slice(0, emptyState.indexOf(') : ('))).toContain(
      'onAddRemoteProject(deviceScope.deviceId);',
    );
    expect(newMakerDraftRouteSource).toMatch(
      /hasAnyRemoteTarget \|\|\s*folderPickerDeviceScope\s*\?\s*handleOpenRemoteProject\s*:\s*undefined/,
    );
  });

  it('distinguishes a loaded-empty device snapshot from a not-yet-loaded one', () => {
    expect(controllableDevicesHookSource).toContain(
      'export function useSelectableDevices(): SelectableDevicesSnapshot',
    );
    expect(controllableDevicesHookSource).toContain("status === 'ready' && (list === null || authoritative)");
    expect(newMakerDraftRouteSource).toContain('if (!selectableDevicesLoaded) return;');
    expect(newMakerDraftRouteSource).not.toContain('if (selectableDevices.length === 0) return;');
  });

  it('uses the current composer key for project-relative mention cleanup', () => {
    expect(newMakerDraftRouteSource).toContain('stripDraftProjectMentions(NEW_MAKER_DRAFT_KEY, deviceChanged)');
    expect(newMakerDraftRouteSource).toContain('useNewMakerWorkspaceVisibility(NEW_MAKER_DRAFT_KEY)');
  });

  it('ignores reselecting the current device before touching either draft store', () => {
    expect(newMakerDraftRouteSource).toContain(
      'if (deviceId === (effectiveDeviceLinkDeviceId ?? null)) return;',
    );
  });

  it('restores concurrently removed rows without gating on the shared request id', () => {
    const tail = deviceLinkProjectsHookSource.slice(
      deviceLinkProjectsHookSource.indexOf('const restored = removedRow;'),
    );
    expect(tail).not.toContain('requestIdRef.current !== requestId');
    expect(deviceLinkProjectsHookSource).toContain(
      'if (current.some((row) => row.path === restored.path)) return;',
    );
  });

  it('binds loaded rows to their owning device so a mismatch cannot be rendered', () => {
    expect(deviceLinkProjectsHookSource).toContain('const [loaded, setLoaded] = useState<{');
    expect(deviceLinkProjectsHookSource).toContain(
      'const commitRows = useCallback((ownerDeviceId: string | null, next: ExistingRemoteProject[])',
    );
    expect(deviceLinkProjectsHookSource).toContain('deviceId && loaded.deviceId === deviceId');
    expect(deviceLinkProjectsHookSource).toContain(
      "requestState.deviceId !== deviceId || requestState.status === 'idle'",
    );
    expect(deviceLinkProjectsHookSource).toContain("loading: status === 'loading'");
  });

  it('captures the removed row from a synchronous mirror, not a setState updater side effect', () => {
    expect(deviceLinkProjectsHookSource).toContain('const loadedRef = useRef<typeof loaded>');
    expect(deviceLinkProjectsHookSource).toContain(
      'loadedRef.current = { deviceId: ownerDeviceId, rows: next, scope };',
    );
    expect(deviceLinkProjectsHookSource).toContain(
      'const before = loadedRef.current.deviceId === target.deviceId ? loadedRef.current.rows : [];',
    );
    expect(deviceLinkProjectsHookSource).toContain(
      'const removedIndex = before.findIndex((row) => row.path === option.path);',
    );
    const bareSet =
      deviceLinkProjectsHookSource.match(/setLoaded\((?!loadedRef\.current\))/g) ?? [];
    expect(bareSet.length).toBe(0);
  });

  it('invalidates worktree state when the project picker switches workspaces', () => {
    const action = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf('const applyDraftTarget = useCallback('),
    );
    const wt = action.slice(action.indexOf('if (deviceChanged || workingDirChanged) {'));
    const block = wt.slice(0, wt.indexOf('      }'));
    expect(block).not.toContain('setWtEnabled(false);');
    expect(block).toContain('setWtBaseRepo(null);');
    expect(block).toContain("setWtSourceBranch('');");
  });

  it('announces the selected device in the switcher aria-label', () => {
    expect(deviceSwitcherPillSource).toContain(
      "const triggerLabel = showShares ? t('deviceShare.received') : `${t('newChat.deviceSwitcher.label')}: ${displayLabel}`;",
    );
    expect(deviceSwitcherPillSource).toContain('aria-label={triggerLabel}');
  });

  it('enforces that an explicitly requested device never falls back', () => {
    expect(addRemoteProjectDialogSource).not.toContain('falls back to the first available target');
    const preferredStart = addRemoteProjectDialogSource.indexOf(
      'const preferredKey = initialDeviceId ? `device:${initialDeviceId}` : null;',
    );
    const fallbackSelect = addRemoteProjectDialogSource.indexOf(
      'setSelectedKey(targets[0]?.key ?? null);',
      preferredStart,
    );
    expect(preferredStart).toBeGreaterThan(-1);
    expect(fallbackSelect).toBeGreaterThan(preferredStart);
    const preferredBranch = addRemoteProjectDialogSource.slice(preferredStart, fallbackSelect);
    expect(preferredBranch).toContain('if (preferredKey) {');
    expect(preferredBranch).toContain(
      'setSelectedKey(targets.some((target) => target.key === preferredKey) ? preferredKey : null);',
    );
    expect(preferredBranch).toContain('return;');
    expect(addRemoteProjectDialogSource).toContain(
      'const requestedDeviceUnavailable =\n    initialDeviceId != null && !targets.some((tg) => tg.key === `device:${initialDeviceId}`);',
    );
  });

  it('preserves runtime selection and extra dirs when browsing the same device', () => {
    const actionStart = newMakerDraftRouteSource.indexOf('const applyDraftTarget = useCallback(');
    const action = newMakerDraftRouteSource.slice(
      actionStart,
      newMakerDraftRouteSource.indexOf('const handleRemoteProjectAdded = useCallback(', actionStart),
    );
    expect(action).toContain('if (deviceChanged) {\n          setDlSel(\n');
    expect(action).toContain(
      '...(deviceChanged || req.workingDir == null || req.clearExtraDirs ? { extraDirs: [], writableDirs: [] } : {}),',
    );
    expect(action).toContain('if (deviceChanged || workingDirChanged) {');
    expect(action).not.toContain('setWtEnabled(false);');
  });

  it('disables and guards workspace switching while a send is in flight', () => {
    expect(
      (newMakerDraftRouteSource.match(/disabled=\{\s*wtCreating \|\| (?:wtCheckoutBusy \|\| )?sendInFlight \|\| directoryRecoverySelecting\s*\}/g) ?? []).length,
    ).toBe(3);
    const handler = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf('const handleModePickerSelect = useCallback('),
    );
    expect(handler.slice(0, handler.indexOf('handleWorkingDirChange('))).toContain(
      'if (sendInFlightRef.current || directoryRecoveryRef.current?.isSelecting()) return;',
    );
    for (const marker of [
      'const handleWtEnabledChange = useCallback(',
      'const handleWtSourceBranchChange = useCallback(',
    ]) {
      const worktreeHandler = newMakerDraftRouteSource.slice(
        newMakerDraftRouteSource.lastIndexOf(marker),
      );
      expect(worktreeHandler.slice(0, worktreeHandler.indexOf('\n  const ', 1))).toContain(
        'if (sendInFlightRef.current || directoryRecoveryRef.current?.isSelecting()) return;',
      );
    }
  });

  it('strips project-relative mention chips whenever the project changes, not just the device', () => {
    const action = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf('const applyDraftTarget = useCallback('),
    );
    expect(action).toContain(
      'if (deviceChanged || workingDirChanged) stripProjectRelativeMentions(deviceChanged);',
    );
    expect(action).not.toContain('dropPathBackedAttachments');
    expect(newMakerDraftRouteSource).toContain('const stripProjectRelativeMentions = useCallback(');
    expect(newMakerDraftRouteSource).not.toContain('const dropPathBackedAttachments = useCallback(');
    expect(newMakerDraftRouteSource).not.toContain('const cleanupCrossFilesystemDraftContext');
    expect(newMakerDraftRouteSource).not.toContain('cleanupCrossFilesystemDraftContext()');
  });

  it('scopes pending removals per device', () => {
    expect(deviceLinkProjectsHookSource).toContain('useRef<Map<string, Set<string>>>(new Map())');
    expect(deviceLinkProjectsHookSource).toContain(
      'pendingRemovalsRef.current.get(target.deviceId)',
    );
  });

  it('preserves other in-flight deletions when a failed removal reloads', () => {
    expect(deviceLinkProjectsHookSource).toContain('pendingRemovalsRef');
    expect(deviceLinkProjectsHookSource).toContain('devicePending.add(option.path);');
    expect(deviceLinkProjectsHookSource).toContain('(path) => path !== option.path,');
    expect(deviceLinkProjectsHookSource).toContain('set?.delete(option.path);');
  });

  it('never falls back to a different target when a device was explicitly requested', () => {
    expect(addRemoteProjectDialogSource).toContain('if (preferredKey) {');
    expect(addRemoteProjectDialogSource).toContain(
      'setSelectedKey(targets.some((target) => target.key === preferredKey) ? preferredKey : null);',
    );
  });

  it('blocks send and goal creation until remote models/defaults are ready, including terminal errors', () => {
    expect(newMakerDraftRouteSource).toContain('resolveRemoteModelListStatus({');
    expect(newMakerDraftRouteSource.match(/remoteModelListStatus !== 'ready'/g)).toHaveLength(3);
    expect(newMakerDraftRouteSource).toContain(
      "toast.error(t('newChat.modelSelector.remoteLoadFailed'))",
    );
    expect(newMakerDraftRouteSource).toContain(
      "throw new Error(t('newChat.modelSelector.remoteLoadFailed'))",
    );
    expect(newMakerDraftRouteSource).toContain("remoteDraftState.status === 'error'");
    expect(newMakerDraftRouteSource).not.toContain('remoteDraftState.loaded');
    expect(newMakerDraftRouteSource).toContain(
      "toast.error(t('ccAgent.draft.remoteDefaultsLoadFailed'))",
    );
    expect(newMakerDraftRouteSource).toContain(
      "throw new Error(t('ccAgent.draft.remoteDefaultsLoadFailed'))",
    );
    expect(newMakerDraftRouteSource).toContain('setRemoteDraftRetryEpoch((value) => value + 1)');
    expect(newMakerDraftRouteSource).toContain(
      "if (extractIpcError(error)?.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') return null;",
    );
  });

  it('discards superseded device-list refreshes', () => {
    const hook = controllableDevicesHookSource.slice(
      controllableDevicesHookSource.indexOf('export function useSelectableDevices()'),
    );
    const body = hook.slice(0, hook.indexOf('export function useControllableDevices()'));
    expect(body).toContain('useDeviceLinkDeviceList()');
    expect(body).toContain('useDeviceLinkDeviceListRequestState()');
    expect(body).not.toContain('.listDevices(');
    expect((deviceListSource.match(/gen !== loadGeneration/g) ?? []).length)
      .toBeGreaterThanOrEqual(2);
  });

  it('resets worktree state during the automatic local fallback too', () => {
    const effect = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf('selected device is no longer selectable'),
    );
    const body = effect.slice(0, effect.indexOf('  }, ['));
    expect(body).toContain(
      'applyDraftTarget({ deviceId: null, deviceName: null, workingDir: null });',
    );
    expect(effect.slice(effect.indexOf('  }, ['), effect.indexOf('  }, [') + 200)).toContain(
      'applyDraftTarget',
    );
  });

  it('gates the failed-delete restoration by current device as well', () => {
    const restore = deviceLinkProjectsHookSource.slice(
      deviceLinkProjectsHookSource.indexOf('const restored = removedRow;'),
    );
    expect(restore.slice(0, restore.indexOf('commitRows('))).toContain(
      'if (currentDeviceIdRef.current !== target.deviceId) return;',
    );
  });

  it('rejects and disables device switching while a send is in flight', () => {
    const handler = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf('const handleDeviceChange = useCallback('),
    );
    expect(handler.slice(0, handler.indexOf('patchDraft('))).toContain(
      'if (sendInFlightRef.current || directoryRecoveryRef.current?.isSelecting()) return;',
    );
    expect(newMakerDraftRouteSource).toContain('disabled={wtCreating || sendInFlight || directoryRecoverySelecting}');
    expect(newMakerDraftRouteSource).toContain('const markSendInFlight = useCallback(');
    expect(newMakerDraftRouteSource).not.toContain('sendInFlightRef.current = true;');
  });

  it('invalidates the previous device remote-default snapshots before switching', () => {
    const action = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf('const applyDraftTarget = useCallback('),
    );
    const body = action.slice(0, action.indexOf('      patchDraft({'));
    const fallback = body.slice(body.indexOf('} else if (deviceChanged) {'));
    expect(fallback).toContain('setDlSel(null);');
    expect(fallback).toContain('dlSeedKeyRef.current = null;');
    expect(fallback).toContain("setRemoteDraftState({ status: 'loading', value: null });");
    expect(body).toContain('skipDefaultsRefetchRef.current = true;');
  });

  it('never opens the local picker in a remote scope, even without onAddRemoteProject', () => {
    expect(folderPickerPopoverSource).toContain('if (deviceScope) {');
    expect(folderPickerPopoverSource).toContain('onAddRemoteProject?.(deviceScope.deviceId);');
    expect(newMakerDraftRouteSource).toMatch(
      /hasAnyRemoteTarget \|\|\s*folderPickerDeviceScope\s*\?\s*handleOpenRemoteProject\s*:\s*undefined/,
    );
  });

  it('strips remote mention chips during the automatic local fallback too', () => {
    const effect = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf('selected device is no longer selectable'),
    );
    expect(effect.slice(0, effect.indexOf('  }, ['))).toContain(
      'applyDraftTarget({ deviceId: null',
    );
    const action = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf('const applyDraftTarget = useCallback('),
    );
    expect(action).toContain(
      'if (deviceChanged || workingDirChanged) stripProjectRelativeMentions(deviceChanged);',
    );
  });

  it('keeps the last known device rows when listDevices fails', () => {
    expect(controllableDevicesHookSource).toContain(
      'previous.devices.map((d) => (d.online ? { ...d, online: false } : d))',
    );
    expect(controllableDevicesHookSource).toContain("status === 'ready' && (list === null || authoritative)");
    const failure = deviceListSource.slice(
      deviceListSource.indexOf('markRequestFailed(error);'),
      deviceListSource.indexOf('finishRefresh(gen, background);',
        deviceListSource.indexOf('markRequestFailed(error);')),
    );
    expect(failure).toContain('scheduleRetry();');
    expect(failure).not.toMatch(/setDevices\(|clearDevices\(/);
  });

  it('gates the post-delete authoritative reload on device identity, not the shared request id', () => {
    expect(deviceLinkProjectsHookSource).toContain(
      'if (currentDeviceIdRef.current !== target.deviceId) return;',
    );
  });

  it('sizes the device popover to its content with an upper bound, truncating long names', () => {
    expect(deviceSwitcherPillSource).toContain('w-auto min-w-[200px] max-w-[320px]');
    expect(deviceSwitcherPillSource).toContain('flex min-w-0 flex-1 flex-col items-start');
    expect({
      rendersDeviceLabel: deviceSwitcherPillSource.includes('<DeviceInstanceLabel name={name}'),
      truncatesDeviceName: readSource('features', 'remote-device', 'DeviceInstanceLabel.tsx').includes(
        '<span className="truncate">{name}</span>',
      ),
    }).toEqual({ rendersDeviceLabel: true, truncatesDeviceName: true });
  });

  it('routes post-create mirror refresh through the non-throwing shared helper', () => {
    expect(remoteSessionHandoffSource).toContain(
      'void refreshRemoteDeviceSessions(p.deviceId, p.deviceName)',
    );
    expect(newMakerDraftRouteSource).not.toContain("'local-db:sessions:list'");
    expect(newMakerDraftRouteSource).not.toContain('setDeviceSessions(');
    expect(newMakerDraftRouteSource).not.toContain('refreshRemoteDeviceSessions');
    expect(remoteCollabHandoffSource).toContain('void refreshRemoteDeviceSessions(p.deviceId)');
  });

  it('pins the remote session origin before refreshing the mirror', () => {
    const pinAt = remoteSessionHandoffSource.indexOf(
      'remoteProjectsStore.pinSessionOrigin(p.deviceId, p.remoteSessionId)',
    );
    const rowAt = remoteSessionHandoffSource.indexOf('remoteProjectsStore.mergeDeviceSessions(');
    const refreshAt = remoteSessionHandoffSource.indexOf('void refreshRemoteDeviceSessions(');
    expect(pinAt).toBeGreaterThan(-1);
    expect(rowAt).toBeGreaterThan(pinAt);
    expect(refreshAt).toBeGreaterThan(rowAt);
  });

  it('does not block the handoff on the mirror refresh', () => {
    expect(remoteSessionHandoffSource).toContain(
      'export function commitRemoteSessionHandoff(p: RemoteSessionHandoffParams): void {',
    );
    expect(remoteSessionHandoffSource).not.toContain(
      'export async function commitRemoteSessionHandoff',
    );
    expect(remoteSessionHandoffSource).not.toContain('await refreshRemoteDeviceSessions(');
    expect(newMakerDraftRouteSource).not.toContain('await commitRemoteSessionHandoff(');
    const previewNavigation = newMakerDraftRouteSource.indexOf('navigate(`/cc-agent/${presetSessionId}`');
    const sendCommit = newMakerDraftRouteSource.indexOf('commitRemoteSessionHandoff({', previewNavigation);
    const firstDelivery = newMakerDraftRouteSource.indexOf('makerChatStore.sendMessage(', sendCommit);
    const pendingFallback = newMakerDraftRouteSource.indexOf('setPending(remoteSessionId', sendCommit);
    expect(previewNavigation).toBeGreaterThan(-1);
    expect(sendCommit).toBeGreaterThan(previewNavigation);
    expect(firstDelivery).toBeGreaterThan(sendCommit);
    expect(pendingFallback).toBeGreaterThan(firstDelivery);
    const goalPart = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf("logTag: 'draft goal'"),
    );
    expect(goalPart.slice(0, goalPart.indexOf('navigate('))).toContain(
      'setPendingGoal(remoteSessionId',
    );
  });

  it('routes every remote create path through the shared handoff', () => {
    const handoffCalls =
      newMakerDraftRouteSource.match(/\n\s+commitRemoteSessionHandoff\(\{/g) ?? [];
    expect(handoffCalls.length).toBe(3);
    expect(newMakerDraftRouteSource).not.toContain('pinSessionOrigin(');
    expect(newMakerDraftRouteSource).not.toContain('mergeDeviceSessions(');
    expect(newMakerDraftRouteSource).not.toContain('buildProvisionalRemoteSession(');
    for (const marker of [
      "logTag: 'draft send plugin engine'",
      "logTag: 'draft send'",
      "logTag: 'draft goal'",
    ]) {
      const callStart = newMakerDraftRouteSource.lastIndexOf(
        'commitRemoteSessionHandoff({',
        newMakerDraftRouteSource.lastIndexOf(marker),
      );
      const callEnd = newMakerDraftRouteSource.indexOf('});', callStart);
      expect(newMakerDraftRouteSource.slice(callStart, callEnd)).toContain('createArgs,');
    }
    expect((newMakerDraftRouteSource.match(/workDir: created\??\.workDir,/g) ?? []).length).toBe(3);
  });

  it('takes the in-flight lock before the first await in handleSend', () => {
    const handler = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf('const handleSend = useCallback('),
    );
    const lockAt = handler.indexOf('markSendInFlight(true);');
    const refreshAt = handler.indexOf('await collabPolicy.refresh()');
    expect(lockAt).toBeGreaterThan(-1);
    expect(refreshAt).toBeGreaterThan(lockAt);
    expect(handler.slice(lockAt, refreshAt + 400)).toContain('markSendInFlight(false);');
  });

  it('keeps the row remove affordance on an allowed radius tier', () => {
    expect(folderPickerPopoverSource).not.toContain('rounded-[6px]');
    expect(folderPickerPopoverSource).toContain(
      'flex h-6 w-6 shrink-0 items-center justify-center rounded-full',
    );
  });

  it('keeps transferable attachments when switching device', () => {
    const action = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf('const applyDraftTarget = useCallback('),
      newMakerDraftRouteSource.indexOf('const applyDraftTarget = useCallback(') + 6000,
    );
    expect(action).not.toContain('attachmentState.removeFile');
    expect(newMakerDraftRouteSource).not.toContain('dropPathBackedAttachments');
    expect(action).toContain('stripProjectRelativeMentions(deviceChanged);');
  });

  it('routes every draft-target transition through the single action', () => {
    const calls = newMakerDraftRouteSource.match(/applyDraftTarget\(\{/g) ?? [];
    expect(calls.length).toBe(12);
    expect(newMakerDraftRouteSource).not.toContain('deviceLinkDeviceId: deviceId,');
    expect(newMakerDraftRouteSource).not.toContain('deviceLinkDeviceId: target.deviceId,');
    expect(newMakerDraftRouteSource).not.toContain('deviceLinkDeviceId: null,');
    for (const marker of [
      'setWtBaseRepo(null);',
      'evictDeviceCapabilities(',
      'evictDeviceProviders(',
      'evictDeviceGitSafetySettings(',
    ]) {
      const n = newMakerDraftRouteSource.split(marker).length - 1;
      expect({ marker, n }).toEqual({ marker, n: 1 });
    }
  });

  it('binds each connected state to the half of the target it actually depends on', () => {
    const action = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf('const applyDraftTarget = useCallback('),
    );
    const body = action.slice(0, action.indexOf('      patchDraft({'));
    expect(body).toContain('const deviceChanged = !isSameNewMakerDevice(req.deviceId, {');
    expect(body).toContain('remoteHostId: effectiveRemoteHostId,');
    expect(body).toContain('const workingDirChanged = req.workingDir !== draft.workingDir;');
    expect(body).toContain(
      'if (deviceChanged || workingDirChanged) stripProjectRelativeMentions(deviceChanged);',
    );
    expect(body).not.toContain('dropPathBackedAttachments');
    expect(body).toContain('if (req.deviceId && req.remoteSnapshot) {');
    expect(body).toContain('evictDeviceCapabilities(req.deviceId, { directOnly: true });');
    expect(body).toContain('if (req.deviceId && (deviceChanged || req.remoteSnapshot)) {');
    expect(body).toContain('if (deviceChanged || workingDirChanged) {');
    const deps = action.slice(action.indexOf('    [', action.indexOf('patchDraft({')));
    expect(deps.slice(0, deps.indexOf('  );'))).toContain('draft.workingDir,');
    expect(deps.slice(0, deps.indexOf('  );'))).toContain('effectiveRemoteHostId,');
  });

  it('evicts the target device snapshots on explicit re-verification while preserving warm catalogs across ordinary switches', () => {
    const action = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf('const applyDraftTarget = useCallback('),
    );
    const snapshotEvictBlock = action.slice(
      action.indexOf('if (req.deviceId && req.remoteSnapshot) {'),
    );
    expect(snapshotEvictBlock.slice(0, snapshotEvictBlock.indexOf('      }'))).toContain(
      'evictDeviceCapabilities(req.deviceId, { directOnly: true });',
    );
    expect(snapshotEvictBlock.slice(0, snapshotEvictBlock.indexOf('      }'))).toContain(
      'evictDeviceProviders(req.deviceId, { directOnly: true });',
    );
    const gitSafetyEvictBlock = action.slice(
      action.indexOf('if (req.deviceId && (deviceChanged || req.remoteSnapshot)) {'),
    );
    expect(gitSafetyEvictBlock.slice(0, gitSafetyEvictBlock.indexOf('      }'))).toContain(
      'evictDeviceGitSafetySettings(req.deviceId);',
    );
    const handler = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf('const handleRemoteProjectAdded = useCallback('),
    );
    const applyAt = handler.indexOf('applyDraftTarget({');
    const prefetchAt = handler.indexOf('prefetchDeviceCapabilities(target.deviceId)');
    expect(applyAt).toBeGreaterThan(-1);
    expect(prefetchAt).toBeGreaterThan(applyAt);
    expect(sidebarUpperSource).not.toContain('evictDeviceCapabilities(targetDeviceId);');
    expect(sidebarUpperSource).not.toContain('evictDeviceProviders(targetDeviceId);');
    expect(sidebarUpperSource).toContain('evictDeviceGitSafetySettings(targetDeviceId);');
  });

  it('pairs every eviction of a still-usable device with a refetch', () => {
    const handler = sidebarUpperSource.slice(
      sidebarUpperSource.indexOf('const handleCreateInProject = useStableCallback('),
    );
    const body = handler.slice(0, handler.indexOf('navigate('));
    for (const call of [
      'prefetchDeviceCapabilities(targetDeviceId)',
      'prefetchDeviceProviders(targetDeviceId)',
      'prefetchDeviceGitSafetySettings(targetDeviceId)',
    ]) {
      expect(body).toContain(call);
    }
    expect(body.indexOf('prefetchDeviceGitSafetySettings')).toBeGreaterThan(
      body.indexOf('evictDeviceGitSafetySettings'),
    );
    const added = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf('const handleRemoteProjectAdded = useCallback('),
    );
    const addedHead = added.slice(0, added.indexOf('return;'));
    expect(addedHead).toContain('prefetchDeviceCapabilities(target.deviceId)');
    expect(addedHead).toContain('prefetchDeviceProviders(target.deviceId)');
    expect(addedHead).toContain('prefetchDeviceGitSafetySettings(target.deviceId)');
    expect(deviceLinkRemoteProjectsSource).toContain('void refreshRemoteCatalogSnapshot(push.deviceId, push.payload);');
    const refreshSource = readSource('lib', 'remoteCatalogSnapshot.ts');
    const evictAt = refreshSource.search(/evictDeviceProviders\(deviceId(?:,|\))/);
    expect(evictAt).toBeGreaterThan(-1);
    expect(refreshSource).toContain('prefetchDeviceProviders(deviceId)');
    expect(evictAt).toBeLessThan(
      refreshSource.indexOf('prefetchDeviceProviders(deviceId)'),
    );
  });

  it('does not evict same-device snapshots when only the workspace changes', () => {
    expect(agentCapabilitiesHookSource).toContain('}, [agentKind, deviceId]);');
    expect(deviceProvidersHookSource).toContain('}, [deviceId]);');
    const action = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf('const applyDraftTarget = useCallback('),
    );
    expect(action).toContain('if (req.deviceId && (deviceChanged || req.remoteSnapshot)) {');
    const handler = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf('const handleWorkingDirChange = useCallback('),
    );
    const body = handler.slice(0, handler.indexOf('    [applyDraftTarget'));
    expect(body).not.toContain('remoteSnapshot');
    expect(body).not.toContain('evictDevice');
  });

  it('seeds a provisional session row so the first message can hand off without the snapshot', () => {
    expect(remoteSessionHandoffSource).toContain('workDir: p.workDir,');
    expect(remoteSessionHandoffSource).toContain('if (p.workDir) {');
    expect(remoteSessionHandoffSource).toContain('remoteProjectsStore.mergeDeviceSessions(');
    expect(remoteSessionHandoffSource).not.toContain('setDeviceSessions(');
    expect(remoteSessionHandoffSource).toContain('args: p.createArgs,');
  });

  it('accepts files from the picker and both drop entry points for remote drafts', () => {
    expect(newMakerDraftRouteSource).toContain('attachmentState={attachmentState}');
    expect(newMakerDraftRouteSource).not.toContain('guardedAttachmentState');
    expect((newMakerDraftRouteSource.match(/attachmentState\.addFiles\(/g) ?? []).length).toBe(2);
  });

  it('hides the reference-directory picker on remote drafts', () => {
    expect(newMakerDraftRouteSource).toContain(
      'onExtraDirsChange={sharedDraft || isDeviceLinkDraft ? undefined : handleExtraDirsChange}',
    );
    expect(chatInputSource).toMatch(
      /onWritableDirsChange\s*&&\s*writableGrantScope\s*&&\s*!remoteHostId\s*&&\s*deviceLinkDeviceId === null/,
    );
    const directoryAction = chatInputSource.slice(
      chatInputSource.indexOf("id: 'add-extra-dir'"),
      chatInputSource.indexOf('if (remoteComposerGhosts.failed)'),
    );
    expect(directoryAction).toContain('run: () => openAddDirectoryViewRef.current()');
    const directoryHandlers = chatInputSource.slice(
      chatInputSource.indexOf('const handleAddRecentDir = useCallback('),
      chatInputSource.indexOf('const dispatchSendInFlightKeysRef = useRef(new Set<string>());'),
    );
    expect(directoryHandlers).toContain('writableDirs: writableDirs ?? []');
    expect(directoryHandlers).toContain('extraDirs: writableDirs ?? []');
    expect(directoryHandlers.match(/otherDirs: extraDirs \?\? \[\]/g)).toHaveLength(2);
    expect(directoryHandlers.match(/writableGrantScope,/g)?.length).toBeGreaterThanOrEqual(2);
    expect(directoryHandlers.match(/onChange: onWritableDirsChange/g)).toHaveLength(2);
    expect(chatInputSource).not.toContain("id: 'add-writable-dir'");
    expect(chatInputSource).toMatch(
      /hasReferenceDirs=\{\s*!settingsLocked\s*&&\s*\(onExtraDirsChange !== undefined \|\| onWritableDirsChange !== undefined\)\s*\}/,
    );
  });

  it('hides remote add while preserving capability-gated writable grant revocation', () => {
    expect(newMakerDraftRouteSource).toContain(
      'sharedDraft || isDeviceLinkDraft || isRemoteProjectDraft\n                        ? undefined\n                        : handleWritableDirsChange',
    );
    expect(agentCapabilitiesHookSource).toContain('writableDirs?: CapabilityStatus;');
    expect(ccAgentSessionViewSource).toContain(
      'canExposeWritableDirsChange({\n      capabilities: sessionCaps,',
    );
    expect(ccAgentSessionViewSource).toContain(
      'writableDirsChangeSupported ? handleWritableDirsChange : undefined',
    );
    expect(ccAgentSessionViewSource).toContain(
      'writableDirsChangeSupported ? handleWritableDirRemove : undefined',
    );
    expect(ccAgentSessionViewSource).toContain(
      'session?.remoteHostId != null && sessionCaps?.writableDirs?.supported === true',
    );
    expect(chatInputSource).toMatch(/&&\s*writableGrantScope/);
    expect(chatInputSource).toMatch(/&&\s*!remoteHostId/);
    expect(chatInputSource).toMatch(/&&\s*deviceLinkDeviceId === null/);
    expect(chatInputSource).toContain('!settingsLocked && onWritableDirsChange');
    expect(chatInputSource).toContain('void onWritableDirRemove(path);');
    expect(chatInputSource).toContain('(writableDirs ?? []).filter((item) => item !== path)');
    expect(ccAgentSessionViewSource).toContain(
      'const isRemoteWorktreeSession = Boolean(session?.deviceLinkDeviceId || session?.remoteHostId)',
    );
  });

  it('preserves in-flight attachment ingestion for the remote upload pipeline', () => {
    expect(newMakerDraftRouteSource).not.toContain('attachmentState.removeFile(f.id)');
    expect(newMakerDraftRouteSource).toContain('rehomeDraftAttachments(files, presetSessionId');
  });

  it('holds the in-flight lock for the whole goal creation', () => {
    const handler = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf('const handleCreateGoal = useCallback('),
    );
    const head = handler.slice(0, handler.indexOf('let policyEnabled'));
    expect(head).toContain('markSendInFlight(true);');
    expect(head).toContain('try {');
    expect(handler.slice(0, handler.indexOf('\n    },'))).toContain('markSendInFlight(false);');
    expect(newGoalDialogSource).toContain('const busy = saving || stoppingVoice;');
    expect(newGoalDialogSource).toContain('if (busy || voice.isBusy) event.preventDefault();');
  });

  it('rejects duplicate goal creation instead of resolving as success', () => {
    const save = newGoalDialogSource.slice(
      newGoalDialogSource.indexOf('const save = async () => {'),
    );
    const saveBody = save.slice(0, save.indexOf('\n  };'));
    expect(saveBody).toContain('await onCreate(finalTrimmed, limits);');
    expect(saveBody).toContain('onCreated?.();');
    expect(saveBody).toContain('onOpenChange(false);');
    expect(saveBody).toContain('} catch (err) {');
    const handler = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf('const handleCreateGoal = useCallback('),
    );
    const guard = handler.slice(0, handler.indexOf('markSendInFlight(true);'));
    expect(guard).toContain("throw new Error(t('goal.newGoalDialog.busy'));");
    expect(guard).not.toContain('if (sendInFlightRef.current || directoryRecoveryRef.current?.isSelecting()) return;');
    expect(guard.indexOf('throw new Error')).toBeGreaterThan(
      guard.indexOf('if (sendInFlightRef.current || directoryRecoveryRef.current?.isSelecting())'),
    );
    const send = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf('const handleSend = useCallback('),
    );
    expect(send.slice(0, send.indexOf('if (effectiveCollab.enabled'))).toContain(
      'if (sendInFlightRef.current || directoryRecoveryRef.current?.isSelecting()) return false;',
    );
  });

  it('gives the unselected target state a real placeholder option and a reason', () => {
    expect(addRemoteProjectDialogSource).toContain('{selectedKey === null && (');
    expect(addRemoteProjectDialogSource).toContain('<option value="" disabled>');
    expect(addRemoteProjectDialogSource).toContain(
      "t('newChat.addRemoteProject.selectTargetPlaceholder')",
    );
    expect(addRemoteProjectDialogSource).toContain('const requestedDeviceUnavailable =');
    expect(addRemoteProjectDialogSource).toContain(
      "t('newChat.addRemoteProject.requestedDeviceUnavailable')",
    );
  });

  it('revalidates a preserved remote selection against the freshly fetched capabilities', () => {
    const action = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf('const applyDraftTarget = useCallback('),
    );
    const body = action.slice(0, action.indexOf('      patchDraft({'));
    expect(body).toContain('} else {');
    expect(body).toContain('setDlSel((prev) =>');
    expect(body).toContain('model: prev.model,');
    expect(body).toContain('permissionMode: prev.permissionMode,');
    expect((body.match(/resolveDeviceLinkDraftDefaults\(/g) ?? []).length).toBeGreaterThanOrEqual(
      3,
    );
    expect((body.match(/freshProviders,/g) ?? []).length).toBeGreaterThanOrEqual(3);
    expect(body).not.toContain('agentCatalogProviders');
  });

  it('uses the selected provider catalog for remote effort recalculation', () => {
    const pushStart = remoteDefaultsSource.indexOf(
      'const re = resolveDeviceLinkDraftDefaults(',
    );
    const pushBlock = remoteDefaultsSource.slice(
      pushStart,
      remoteDefaultsSource.indexOf('return { ...prev', pushStart),
    );
    const modelSwitchStart = newMakerDraftRouteSource.indexOf(
      'const resolved = resolveDeviceLinkDraftDefaults(',
    );
    const modelSwitchBlock = newMakerDraftRouteSource.slice(
      modelSwitchStart,
      newMakerDraftRouteSource.indexOf('setDlSel((prev) =>', modelSwitchStart),
    );
    const unifiedStart = newMakerDraftRouteSource.indexOf('const baseline = capabilities');
    const unifiedBlock = newMakerDraftRouteSource.slice(
      unifiedStart,
      newMakerDraftRouteSource.indexOf('if (!baseline) return previous;', unifiedStart),
    );

    for (const block of [pushBlock, modelSwitchBlock, unifiedBlock]) {
      expect(block).toContain('agentCatalogProviders,');
    }
    expect(unifiedBlock).toContain('providerId: selection.providerId,');
  });

  it('reapplies refreshed regional defaults only while the remote runtime is untouched', () => {
    const seed = remoteDefaultsSource.slice(
      remoteDefaultsSource.indexOf('export function useRemoteDraftSelection('),
      remoteDefaultsSource.indexOf('export function useRemoteDraftPush('),
    );
    expect(seed).toContain('shouldReseedDeviceLinkDraftDefaults({');
    expect(seed).toContain('capabilitiesChanged,');
    expect(seed).toContain('!capabilities');
    expect(seed).toContain('capabilitiesLoading');
    expect(seed).toContain('!deviceDraftDefaultsReady');
    expect(seed).toContain('!deviceProviderCatalogReady');
    expect(seed).toContain('controllerTouched: dlRuntimeTouchedRef.current,');
    expect(seed).toContain('remoteModelChosenByUser: deviceDraftDefaults?.modelChosenByUser,');
    expect(seed).toContain('modelChosenByUser: true,');
    expect(seed).toContain('current.model,');

    const runtimeHandlers = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf('const handleModelDidChange = useCallback('),
      newMakerDraftRouteSource.indexOf('const projectInfo = useProjectInfo('),
    );
    expect((runtimeHandlers.match(/dlRuntimeTouchedRef\.current = true;/g) ?? []).length).toBe(7);
  });

  it('advances the device-link seed key to the engine the user just picked', () => {
    const seed = remoteDefaultsSource.slice(
      remoteDefaultsSource.indexOf('export function useRemoteDraftSelection('),
      remoteDefaultsSource.indexOf('export function useRemoteDraftPush('),
    );
    expect(seed).toContain('const key = `${catalogDeviceId}:${capabilityAgentKind}`;');

    const unified = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf('const handleUnifiedDraftSelect = useCallback('),
      newMakerDraftRouteSource.indexOf('const projectInfo = useProjectInfo('),
    );
    const branch = unified.indexOf('if (usesDeviceCatalog && !switchesAgentDevice) {');
    const touched = unified.indexOf('dlRuntimeTouchedRef.current = true;', branch);
    const seedKey = unified.indexOf('dlSeedKeyRef.current = `${catalogDeviceId}:${dbToMakerAgentKind(', branch);
    const edit = unified.indexOf('editDlSelection((prev) => {', branch);
    expect(branch).toBeGreaterThan(-1);
    expect(touched).toBeGreaterThan(branch);
    expect(seedKey).toBeGreaterThan(touched);
    expect(edit).toBeGreaterThan(seedKey);
    expect(unified.slice(seedKey, edit)).toContain('normalizeDbAgentKind(selection.vendor),');
    const wrapper = newMakerDraftRouteSource.indexOf('const editDlSelection = useCallback(');
    expect(wrapper).toBeGreaterThan(-1);
    expect(newMakerDraftRouteSource.slice(wrapper, newMakerDraftRouteSource.indexOf('}, [', wrapper))).toContain('setDlSel(update);');
  });

  it('shows a token-backed focus ring on device menu rows', () => {
    const row = deviceSwitcherPillSource.slice(
      deviceSwitcherPillSource.indexOf('function DeviceRow('),
    );
    expect(row).toContain(
      'focus-visible:ring-2 focus-visible:ring-[var(--create-agent-focus-ring)]',
    );
    expect(deviceSwitcherPillSource).toContain(
      'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--create-agent-focus-ring)]',
    );
  });

  it('preserves an explicit device-link connection and resolves only implicit defaults', () => {
    const derive = newMakerDraftRouteSource.slice(
      newMakerDraftRouteSource.indexOf('const chatInitialProviderId = useMemo<string | null>('),
    );
    const body = derive.slice(0, derive.indexOf('}, ['));
    expect(body).toContain('if (!usesDeviceCatalog) return localProviderIdForDraft;');
    expect(body).toContain('effectiveSourceIdForModel(');
    expect(body).toContain('targetSelectableProviders,');
    expect(newMakerDraftRouteSource).toContain(
      '() => (effectiveAgentDeviceId ? remoteAgentProviders(deviceProviders) : deviceProviders),',
    );
    expect(body).toContain('draftInitialModel,');
    expect(body).toContain('const seedProviderId = resolveDraftProviderForModel(');
    expect(body).toContain('explicitDraftProviderId,');
    expect(body).toContain('return seedProviderId || effectiveSourceIdForModel(');
  });

  it('keeps recent-folder storage out of project-option selection', () => {
    expect(folderPickerPopoverSource).toContain('projectOptions?: readonly FolderPickerOption[]');
    expect(folderPickerPopoverSource).toContain(
      'const isProjectPicker = projectOptions !== undefined',
    );
    expect(folderPickerPopoverSource).toContain(
      'open && !isProjectPicker ? getRecentFolders() : []',
    );
    expect(worktreeChipsSource).toContain("if (source !== 'project') addRecentFolder(path)");
  });
});

describe('New Maker 草稿的 wire model id 口径', () => {
  it('统一面板选中直接把 wire id 写进 vendor 槽,不做任何 id 加工', () => {
    const handlerStart = newMakerDraftRouteSource.indexOf(
      'const handleUnifiedDraftSelect = useCallback(',
    );
    expect(handlerStart).toBeGreaterThan(-1);
    const handler = newMakerDraftRouteSource.slice(
      handlerStart,
      newMakerDraftRouteSource.indexOf('const projectInfo = useProjectInfo(', handlerStart),
    );
    expect((handler.match(/model: selection\.modelId,/g) ?? []).length).toBe(6);
    expect(handler).not.toContain('rowModelId');
  });

  it('草稿收藏选中只认 uid,不拿草稿当前模型/来源去对快照', () => {
    expect(newMakerDraftRouteSource).toContain('draftFavoriteAnchor?.uid ?? null');
    expect(newMakerDraftRouteSource).not.toContain(
      'draftFavoriteAnchor.wireModelId === draftInitialModel',
    );
    expect(newMakerDraftRouteSource).not.toContain('favorite.modelId !== draftInitialModel');
    expect(newMakerDraftRouteSource).toContain('wireModelId: selection.modelId,');
    expect(newMakerDraftRouteSource).toContain('providerId: selection.providerId,');
  });

  it('草稿锚点不做「不符即删槽」的清理 effect(持久化后瞬态失配会永久误删)', () => {
    expect(newMakerDraftRouteSource).not.toContain(
      "setDraftFavoriteAnchor(normalizeDbAgentKind(draft.vendor), null)",
    );
  });

  it('六条建会话成功路径都把草稿锚点延续到会话槽,且用各分支实际提交的 model/providerId', () => {
    const carryCalls =
      newMakerDraftRouteSource.match(/carryDraftFavoriteAnchorToSession\(/g) ?? [];
    expect(carryCalls.length).toBe(6);
    expect(newMakerDraftRouteSource).toContain('const sshVendor = normalizeDbAgentKind(sshPreference.agentKind)');
    expect(newMakerDraftRouteSource).toMatch(/createSession\(\{\s*agentKind: sshVendor,\s*workingDir: target.path,/);
    expect(newMakerDraftRouteSource).toContain(
      'carryDraftFavoriteAnchorToSession(newSession.id, sshVendor, sshModel, sshProviderId)',
    );
    expect(
      (newMakerDraftRouteSource.match(
        /carryDraftFavoriteAnchorToSession\(\s*remoteSessionId,\s*persistedAgentKind,\s*createArgs\.model,/g,
      ) ?? []).length,
    ).toBe(2);
  });
});
