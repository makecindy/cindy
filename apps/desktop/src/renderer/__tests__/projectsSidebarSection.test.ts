import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const projectsSectionSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'sidebar', 'sections', 'ProjectsSection.tsx'),
  'utf8',
);
const mainLayoutSource = readFileSync(
  resolve(__dirname, '..', 'components', 'layout', 'MainLayout.tsx'),
  'utf8',
);
const sidebarUpperSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'CCAgentSidebarUpper.tsx'),
  'utf8',
);
const railNavSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'sidebar', 'RailNav.tsx'),
  'utf8',
);
const conversationSearchBoxSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'sidebar', 'ConversationSearchBox.tsx'),
  'utf8',
);

describe('Projects sidebar section', () => {
  it('locate-reveals transiently without writing the collapsed preference', () => {
    expect(projectsSectionSource).toContain('useSectionLocateReveal');
    expect(projectsSectionSource).toContain('locateReveal');
    expect(projectsSectionSource).toContain('mainListEffectiveCollapsed');
    expect(projectsSectionSource).not.toContain('useMainListExpandNonce');
    const blockStart = projectsSectionSource.indexOf('const target = pendingFocus.workingDir');
    const blockEnd = projectsSectionSource.indexOf('setRevealedProject({', blockStart);
    expect(blockStart).toBeGreaterThanOrEqual(0);
    expect(projectsSectionSource.slice(blockStart, blockEnd)).not.toContain('setMainListCollapsed(false)');
    expect(projectsSectionSource).toContain("className={instantReveal ? 'duration-0' : undefined}");
    const locateBlock = projectsSectionSource.slice(
      projectsSectionSource.indexOf('const locateHasTarget'),
      projectsSectionSource.indexOf('useSectionLocateReveal({'),
    );
    expect(locateBlock).toContain('renderedOrdinaryUnclassified.some');
    expect(locateBlock).toContain('pendingFocusMatchesSession');
    expect(projectsSectionSource).toContain('locating && !locating.pinned');
    expect(projectsSectionSource).toContain('setInstantReveal(true);\n      setLocateReveal(true);');
  });

  it('leaves session-only requests for the section locate hook', () => {
    const projectFocusHookSource = readFileSync(
      resolve(__dirname, '..', 'features', 'cc-agent', 'hooks', 'useSidebarProjectFocus.ts'),
      'utf8',
    );
    expect(projectsSectionSource).toContain('useSectionLocateReveal({');
    expect(projectFocusHookSource).toContain('if (!targetDir && opensSession) return;');
    expect(sidebarUpperSource).toContain('useSidebarProjectFocus({');
    expect(projectsSectionSource).not.toContain('locateRevealNonce');
  });

  it('locates the ordinary session from the navigator used by deep links and notifications', () => {
    expect(mainLayoutSource).toContain('useSessionEntryLocationCommits(navigateToSession)');
    expect(mainLayoutSource).toContain('onNotificationFocusSession((sessionId)');
    expect(mainLayoutSource).toContain('navigateToSession(sessionId)');
    expect(mainLayoutSource).toContain(
      "locateOrdinarySession: (sessionId, deviceId) => requestProjectFocus('', deviceId === undefined",
    );
    expect(mainLayoutSource).toContain('? { sessionId }');
    expect(mainLayoutSource).toContain(': { sessionId, deviceId }),');
    expect(mainLayoutSource).toContain('cancelSupersededSessionLocate(committedPath)');
    expect(mainLayoutSource).toContain('locateDirectSessionRoute(committedPath)');
    expect(mainLayoutSource).toContain('shouldLocateDirectSessionRoute({ previousCommittedPath, committedPath, restored, linkActivated, sidebarNavigation })');
    expect(mainLayoutSource).toContain('consumeSessionLinkActivation(committedPath)');
    expect(mainLayoutSource).toContain('consumeSidebarSessionNavigation(committedPath)');
    expect(mainLayoutSource).not.toContain('requestMainListSectionExpand');
  });

  it('tags sidebar-origin task switches so they skip direct-route locate reveals', () => {
    expect(sidebarUpperSource).toContain('markSidebarSessionNavigation(nextRoute)');
    expect(sidebarUpperSource).toContain('markSidebarSessionNavigation(workerRoute)');
    expect(railNavSource).toContain('markSidebarSessionNavigation(route)');
    expect(conversationSearchBoxSource).toContain('markSidebarSessionNavigation(baseRoute)');
  });

  it('marks cc-agent index redirects as automatic route restores', () => {
    const indexRedirectSource = readFileSync(
      resolve(__dirname, '..', 'features', 'cc-agent', 'CCAgentIndexRedirect.tsx'),
      'utf8',
    );
    expect(indexRedirectSource).toContain('markAutomaticSessionRouteRestore(route)');
  });

  it('keeps the group fold state machine (section collapse itself is gone)', () => {
    expect(projectsSectionSource).toContain('ChevronDown');
    expect(projectsSectionSource).toContain('ChevronRight');
    expect(projectsSectionSource).toContain('ChevronsDownUp');
    expect(projectsSectionSource).toContain('ChevronsUpDown');
    expect(projectsSectionSource).toContain(
      "'collapse-groups' | 'collapse-devices' | 'expand-all'",
    );
    expect(projectsSectionSource).toContain(
      "const FoldIcon = foldState === 'expand-all' ? ChevronsUpDown : ChevronsDownUp",
    );
    expect(projectsSectionSource).not.toContain('isSectionCollapsed');
    expect(projectsSectionSource).not.toContain('SectionToggleIcon');
  });

  it('header order: scope title dropdown → fold → filter', () => {
    const titleIndex = projectsSectionSource.indexOf('<MainListScopeHeader');
    const foldIndex = projectsSectionSource.indexOf('onClick: handleFoldAll');
    expect(titleIndex).toBeGreaterThanOrEqual(0);
    expect(foldIndex).toBeGreaterThan(titleIndex);
    expect(projectsSectionSource).toContain('hasMainListContent && foldState !== null');
    expect(projectsSectionSource).toContain(
      'disabled: projectNodesToggleDisabled && !hasDeviceLayer && !hasGroupLayer',
    );
    expect(projectsSectionSource).toContain(
      'const allVisibleProjectGroupsCollapsed = mixedEntries.every(',
    );
    expect(projectsSectionSource).toContain(
      "entry.kind !== 'project' || collapsed.has(entry.project.projectKey)",
    );
    expect(projectsSectionSource).toContain('allSessionGroupsCollapsed');
    expect(projectsSectionSource).toContain('flattenedSessionsForSourceLabels');
    expect(projectsSectionSource).toContain(
      "if (taskListMode === 'inbox' && inboxSessions) return inboxSessions",
    );
    expect(projectsSectionSource).toContain(
      '[...projects.flatMap((project) => project.sessions), ...dialogues, ...unclassified]',
    );
  });

  it('only shows project header actions while hovering or focusing the Projects header row', () => {
    const headerSource = readFileSync(
      resolve(
        __dirname,
        '..',
        'features',
        'cc-agent',
        'sidebar',
        'MainListScopeHeader.tsx',
      ),
      'utf8',
    );
    expect(headerSource).toContain('group/sidebar-header flex h-6');
    expect(headerSource).toContain(
      'pointer-events-none opacity-0 transition-opacity duration-150',
    );
    expect(headerSource).toContain(
      'group-hover/sidebar-header:pointer-events-auto group-hover/sidebar-header:opacity-100',
    );
    expect(headerSource).toContain(
      'has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100',
    );
    expect(headerSource).not.toContain(
      'group-focus-within/sidebar-header:pointer-events-auto',
    );
  });

  it('the project tree renders unconditionally (section collapse removed)', () => {
    expect(projectsSectionSource).not.toMatch(/<SectionCollapse collapsed=\{isSectionCollapsed\}>/);
    expect(projectsSectionSource).toContain('isCollapsed={collapsed.has(project.projectKey)}');
  });

  it('priority context merges remote activity (running / waiting / unread)', () => {
    expect(projectsSectionSource).toContain(
      "const remoteActivityRevision = useRemoteSessionActivityRevision('phase')",
    );
    expect(projectsSectionSource).toContain(
      'getRemoteSessionActivity(session.id, session.deviceLinkDeviceId)?.phase',
    );
    expect(projectsSectionSource).toContain('sidebarPriorityContext(');
    expect(projectsSectionSource).toContain('priorityContext,');
    expect(projectsSectionSource).toContain('useViewedPriorityHold(');
    expect(projectsSectionSource).toContain('holdViewedPriorityRank(');
    expect(projectsSectionSource).toContain('viewedSessionId ?? activeSessionId');
    expect(projectsSectionSource).toContain(
      'const next = new Set(priorityContext.attentionSessionIds)',
    );
    expect(projectsSectionSource).toContain(
      'for (const id of priorityContext.runningSessionIds) next.add(id)',
    );
    expect(projectsSectionSource).toContain(
      'entrySessions(entry).some((s) => lampFoldExemptIds.has(s.id))',
    );
    expect(projectsSectionSource.replace(/\s+/g, ' ')).toContain(
      'foldExemptSessionIds={ lampFoldExemptIds.size > 0 && project.sessions.some((session) => lampFoldExemptIds.has(session.id)) ? lampFoldExemptIds : undefined',
    );
  });

  it('device grouping splits the full list first, then collapses per section', () => {
    expect(projectsSectionSource).toContain(
      'return splitEntriesByDevice(mixedEntries, [...(remoteDeviceIndex?.keys() ?? [])], {',
    );
    const start = projectsSectionSource.indexOf('const mixedUnclassified = useMemo(');
    const input = projectsSectionSource.slice(start, projectsSectionSource.indexOf('const mixedEntries', start));
    expect(start).toBeGreaterThan(-1);
    expect(input).toContain('unclassifiedHidden');
    expect(input).toContain('? []');
    expect(input).toContain('deviceGroupingActive');
    expect(input).toContain('? unclassified');
    expect(input).toContain(
      'unclassified.filter((session) => isCindyMakeFamilySource(session.source))',
    );
    expect(input).toContain('[unclassified, unclassifiedHidden, deviceGroupingActive]');
    expect(projectsSectionSource).toContain('unclassified: mixedUnclassified,');
    expect(projectsSectionSource).toMatch(
      /const sectionView = collapseEntries\(\s*section\.entries,\s*expandedDeviceSections\.has\(key\),\s*\)/,
    );
    expect(projectsSectionSource).toContain('{sectionView.isOverflowing && (');
    expect(projectsSectionSource).toContain(
      'setExpandedDeviceSections((prev) => new Set(prev).add(key))',
    );
    expect(projectsSectionSource).toContain('{!deviceGroupingActive && projectsOverflow && (');
  });

  it('device grouping can stay on with custom project order', () => {
    expect(projectsSectionSource).toContain(
      'const deviceGroupingActive = deviceGroupingAvailable && filter.groupDevice;',
    );
    expect(projectsSectionSource).not.toContain("filter.sortBy !== 'manual'");
  });

  it('renders pre-grouped automation entries as one flat-list row', () => {
    expect(projectsSectionSource).toContain(
      "entry.kind === 'session' || entry.kind === 'automation-group'",
    );
    expect(projectsSectionSource).toContain('<SessionEntryRows');
    expect(projectsSectionSource).toContain('entries={[entry]}');
    expect(projectsSectionSource).not.toContain('sessions={[entry.session]}');
  });

  it('includes automation groups in the header batch fold state machine', () => {
    expect(projectsSectionSource).toContain(
      "const hasGroupLayer = mixedEntries.some((entry) => entry.kind !== 'session')",
    );
    expect(projectsSectionSource).toContain('useAutomationGroupsCollapsed(');
    expect(projectsSectionSource).toContain('setAllAutomationGroupsCollapsed(true)');
    expect(projectsSectionSource).toContain('setAllAutomationGroupsCollapsed(false)');
    expect(projectsSectionSource).toContain('allAutomationGroupsCollapsed');
    expect(projectsSectionSource).toContain(
      'automationGroupCollapsed={isAutomationGroupCollapsed}',
    );
    expect(projectsSectionSource).toContain(
      'onAutomationGroupCollapsedChange={setAutomationGroupCollapsed}',
    );
  });
});
