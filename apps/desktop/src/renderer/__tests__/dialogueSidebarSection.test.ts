import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import { consumeSidebarSessionAttention } from '../features/cc-agent/lib/attentionNavigation';

const sidebarSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'CCAgentSidebarUpper.tsx'),
  'utf8',
);

const projectsSectionSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'sidebar', 'sections', 'ProjectsSection.tsx'),
  'utf8',
);

const mainListModelSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'lib', 'mainListModel.ts'),
  'utf8',
);

const newMakerDraftRouteSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'NewMakerDraftRoute.tsx'),
  'utf8',
);

function extractHandlerBlock(source: string, name: string): string {
  const match = source.match(new RegExp(`const ${name}\\s*=\\s*[\\s\\S]*?(?:\\}, \\[|\\};)`));
  expect(match, `expected to find handler ${name}`).not.toBeNull();
  return match![0];
}

const remoteProjectsHookSource = readFileSync(
  resolve(__dirname, '..', 'features', 'device-link', 'useDeviceLinkRemoteProjects.ts'),
  'utf8',
);

describe('Mixed main list (sidebar-redesign D 期)', () => {
  it('renders dialogues through the mixed ProjectsSection instead of a fixed DialogueSection', () => {
    expect(sidebarSource).toContain('dialogues={visibleDialogues}');
    expect(sidebarSource).not.toContain('<DialogueSection');
    expect(projectsSectionSource).toContain('useMainListEntries({');
    const entriesHook = readFileSync(
      resolve(__dirname, '..', 'features', 'cc-agent', 'hooks', 'useMainListEntries.ts'),
      'utf8',
    );
    expect(entriesHook).toContain('buildMainListEntries({');
    expect(entriesHook).toContain('projects, dialogues, unclassified');
  });

  it('drops the removed date-grouped section entirely', () => {
    expect(sidebarSource).not.toContain('<DateGroupedSessionsSection');
    expect(sidebarSource).not.toContain("filter.groupBy === 'date'");
  });

  it('lets the project filter include or exclude dialogues via DIALOGUE_FILTER_KEY', () => {
    expect(sidebarSource).toContain('DIALOGUE_FILTER_KEY');
    expect(sidebarSource).toContain('filter.projectsAsSet.has(DIALOGUE_FILTER_KEY)');
  });

  it('keeps custom project order scoped to project rows', () => {
    expect(mainListModelSource).toContain("projectOrder === 'custom'");
    expect(mainListModelSource).toContain('normalizeManualProjectOrder');
    expect(projectsSectionSource).toContain('customProjectOrder && !deviceGroupingActive');
  });

  it('holds the selected device priority before clearing its attention', () => {
    const clickHandler = sidebarSource.slice(sidebarSource.indexOf('  const handleSessionClick ='), sidebarSource.indexOf('  const sessionSwitchEnabled ='));
    expect(clickHandler).toContain('consumeSidebarSessionAttention(target, {');
    expect(clickHandler).toContain('hold: (selected) => holdSidebarViewedPriority(');
    expect(clickHandler).toContain('selected ? [selected] : []');
    expect(clickHandler).toContain('clear: (selected) => {');
    expect(clickHandler).toContain('clearNotification(id)');
    expect(clickHandler.indexOf('holdSidebarViewedPriority')).toBeLessThan(clickHandler.indexOf('clearNotification(id)'));
    const target = { id: 'task', deviceLinkDeviceId: 'mac' } as Session;
    const consumed: Array<[string, Session | undefined]> = [];
    consumeSidebarSessionAttention(target, {
      hold: (session) => consumed.push(['hold', session]),
      clear: (session) => consumed.push(['clear', session]),
    });
    expect(consumed).toEqual([['hold', target], ['clear', target]]);
    expect(consumed[0]?.[1]).toBe(target);
    expect(consumed[1]?.[1]).toBe(target);
  });

  it('offers the dialogue group as an opt-in toggle, not a fixed section', () => {
    expect(mainListModelSource).toContain('groupDialogue');
    expect(projectsSectionSource).toContain('SessionGroupNode');
    expect(projectsSectionSource).toContain("groupTitle ?? t('ccAgent.sidebar.dialogues')");
  });

  it('loads archived sessions on demand for the selected connected remote devices', () => {
    expect(sidebarSource).toContain("if (taskListMode !== 'inbox' && filter.status === 'active') return;");
    expect(sidebarSource).toContain("requestRemoteSessionStatus(device.deviceId, 'archived')");
    expect(sidebarSource).toContain('if (!device.connected) continue;');
    expect(sidebarSource).toContain('selectedRemoteIds && !selectedRemoteIds.has(device.deviceId)');
    expect(sidebarSource).toContain('statusFilteredSessionsWithRemote');
    expect(sidebarSource).toContain('matchesSidebarSessionStatus');
  });

  it('shows remote directory/task loading and failures before connecting or authoritative empty states', () => {
    const failureIndex = sidebarSource.indexOf(
      'remoteSessionBootstrapFailures.length > 0 && !hasVisibleSidebarContent',
    );
    const connectingIndex = sidebarSource.indexOf('selectedMachinePlaceholder ?');
    expect(failureIndex).toBeGreaterThanOrEqual(0);
    expect(connectingIndex).toBeGreaterThan(failureIndex);
    expect(sidebarSource).toContain("'ccAgent.sidebar.machineSwitcher.tasksLoadFailed'");
    expect(sidebarSource).toContain("'ccAgent.sidebar.machineSwitcher.tasksPartiallyFailed'");
    expect(sidebarSource).not.toContain('retryRemoteSessionBootstrap(device.deviceId)');
    expect(sidebarSource).not.toContain("'ccAgent.sidebar.machineSwitcher.retryTasks'");
    expect(sidebarSource).toContain("'ccAgent.sidebar.machineSwitcher.tasksLoading'");
    expect(sidebarSource).toContain("'ccAgent.sidebar.machineSwitcher.devicesLoading'");
    expect(sidebarSource).not.toContain('kind="devices"\n                  status="error"');
    expect(sidebarSource).not.toContain('retryDeviceLinkDeviceList');
    expect(sidebarSource).not.toContain("'ccAgent.sidebar.machineSwitcher.devicesLoadFailed'");
    expect(sidebarSource).not.toContain("'ccAgent.sidebar.machineSwitcher.devicesPartiallyFailed'");
    expect(sidebarSource).not.toContain("'ccAgent.sidebar.machineSwitcher.retryDevices'");
    expect(remoteProjectsHookSource).toContain("if (result === 'gave-up') {");
    expect(remoteProjectsHookSource).not.toContain(
      "result === 'gave-up' && !remoteProjectsStore.hasDevice(deviceId)",
    );
    expect(remoteProjectsHookSource).toContain(
      'remoteProjectsStore.markSessionStatusFailed(deviceId, status)',
    );
    expect(remoteProjectsHookSource).toContain('scheduleArchivedSessionRetry(deviceId)');
    expect(remoteProjectsHookSource).toContain("retryRemoteSessionStatus(deviceId, 'archived')");
    expect(sidebarSource).toContain('useRemoteArchivedFailedDeviceIds()');
    expect(sidebarSource).toContain('useRemoteArchivedLoadedDeviceIds()');
    expect(sidebarSource).toContain("if (filter.status === 'archived')");
  });

  it('keeps device directory loading as quiet text without a background panel', () => {
    expect(sidebarSource).toContain(
      "const quietDeviceLoading = kind === 'devices' && status === 'loading';",
    );
    expect(sidebarSource).toContain(
      "'mx-3 flex flex-col items-center gap-3 px-4 py-8 text-center text-[var(--text-secondary)]'",
    );
    expect(sidebarSource).toContain('!quietDeviceLoading &&');
    expect(sidebarSource).toContain('bg-[var(--surface-chip)] text-[var(--text-secondary)]');
  });

  it('keeps remote background loading from changing the sidebar layout', () => {
    const connectingIndex = sidebarSource.indexOf('selectedMachinePlaceholder ?');
    const pinnedSectionIndex = sidebarSource.indexOf('<PinnedSection', connectingIndex);
    expect(connectingIndex).toBeGreaterThanOrEqual(0);
    expect(pinnedSectionIndex).toBeGreaterThan(connectingIndex);
    const contentBranchBeforePinned = sidebarSource.slice(connectingIndex, pinnedSectionIndex);
    expect(sidebarSource).toContain(
      "remoteDeviceDirectoryStatus === 'loading' && !hasVisibleSidebarContent ?",
    );
    expect(sidebarSource).toContain(
      'remoteSessionBootstrapLoadingDevices.length > 0 && !hasVisibleSidebarContent ?',
    );
    expect(contentBranchBeforePinned).not.toContain('status="loading"');
    expect(contentBranchBeforePinned).not.toContain('kind="devices"');
    expect(sidebarSource).not.toMatch(
      /remoteDeviceDirectoryStatus === 'loading'\s*&&\s*\n?\s*\(\s*<RemoteSidebarLoadNotice[\s\S]*?partial\s*\/\>\s*\)/,
    );
    expect(sidebarSource).not.toMatch(
      /remoteSessionBootstrapLoadingDevices\.length > 0\s*&&\s*\n?\s*\(\s*<RemoteSidebarLoadNotice[\s\S]*?partial\s*\n?\s*\/\>\s*\)/,
    );
  });

  it('routes standalone dialogue targets through the mounted draft page transition', () => {
    const handler = extractHandlerBlock(sidebarSource, 'handleCreateDialogue');
    expect(sidebarSource).toContain(
      'resolveDialogueDeviceTarget(selectedMachineId, switcherDevices, deviceListSettled)',
    );
    expect(handler).toContain("selectedDialogueDeviceResolution.status === 'pending'");
    expect(handler).toContain('if (deviceTarget === undefined)');
    expect(handler).toContain('target = selectedDialogueDeviceResolution.target;');
    expect(handler).toContain('state: makeDialogueNewMakerRouteState(target)');
    expect(handler).not.toContain('resetDraftWorkspaceTargets');
    expect(handler).not.toContain('patchNewMakerDraft');
    expect(newMakerDraftRouteSource).toContain('readNewMakerDialogueTargetRequest(location.state)');
    expect(newMakerDraftRouteSource).toContain(
      'handledDialogueTargetRequestRef.current === dialogueTargetRequest.requestId',
    );
    expect(newMakerDraftRouteSource).toContain('patchCollab({ enabled: false });');
    expect(newMakerDraftRouteSource).toMatch(
      /applyDraftTarget\(\{\s*deviceId: dialogueTargetRequest\.deviceId,\s*deviceName: dialogueTargetRequest\.deviceName,\s*workingDir: defaultDir,\s*explicitNoProject:/,
    );
    expect(newMakerDraftRouteSource).toContain("workspacePrompt === 'generic'");
    expect(newMakerDraftRouteSource).toContain("workspacePrompt === 'dialogue'");
    expect(newMakerDraftRouteSource).toContain(
      'state: consumeNewMakerDialogueTargetRequest(location.state)',
    );
    expect(newMakerDraftRouteSource).toContain('replace: true');
    expect(handler).toContain("navigate('/cc-agent/new'");
    expect(sidebarSource).toContain('onCreateDialogue={handleCreateDialogue}');
    expect(sidebarSource).toContain('isCreateDialogueDisabled={dialogueCreatePending}');
  });

  it('creates the dialogue on the device that owns the group when grouping by device', () => {
    expect(projectsSectionSource).toContain('const sectionDialogueTarget = section.deviceId');
    expect(projectsSectionSource).toContain(
      'renderNonProjectEntry(entry, key, sectionDialogueTarget)',
    );
    expect(projectsSectionSource).toContain('renderNonProjectEntry(entry, DIALOGUE_GROUP_ALL_KEY)');
    expect(projectsSectionSource).toContain('setMakeCreateOpen(true)');
    expect(projectsSectionSource).toContain('onCreateDialogue(dialogueDeviceTarget)');
    expect(projectsSectionSource).toContain("t('ccAgent.remoteSession.actionsUnavailable')");
    expect(projectsSectionSource).toMatch(/const targetDeviceOffline = Boolean\(/);
    expect(projectsSectionSource).toContain(
      'dialogueDeviceTarget === undefined ? isCreateDialogueDisabled : false',
    );
  });

  it('does not double up dividers between standalone dialogues in list mode', () => {
    const sessionEntryListSource = readFileSync(
      resolve(__dirname, '..', 'features', 'cc-agent', 'sidebar', 'SessionEntryList.tsx'),
      'utf8',
    );
    expect(sessionEntryListSource).toContain('isFirst={showFirstDivider && index === 0}');
    expect(projectsSectionSource).toContain('showFirstDivider={false}');
    const pinnedSectionSource = readFileSync(
      resolve(__dirname, '..', 'features', 'cc-agent', 'sidebar', 'sections', 'PinnedSection.tsx'),
      'utf8',
    );
    expect(pinnedSectionSource).not.toContain('showFirstDivider');
  });

  it('allows the shared create route to send a standalone dialogue without picking a project', () => {
    expect(newMakerDraftRouteSource).not.toContain('selectProjectRequired');
    expect(newMakerDraftRouteSource).toContain(
      "workspaceKind: workingDir ? 'project' : 'dialogue'",
    );
  });
});
