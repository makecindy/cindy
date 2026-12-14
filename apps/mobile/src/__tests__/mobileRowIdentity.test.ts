import { describe, expect, it } from 'vitest';
import { DEFAULT_HOME_TASK_INFO_FIELDS, type HomeTaskInfoField } from '@/session/homeDisplaySettings';
import { resolveMobileRowIdentity } from '@/session/mobileRowIdentity';

function makeSession(
  overrides: Partial<Parameters<typeof resolveMobileRowIdentity>[0]['session']> = {},
): Parameters<typeof resolveMobileRowIdentity>[0]['session'] {
  return {
    id: 's1',
    title: 'Task',
    status: 'active',
    agentKind: 'cc',
    model: 'claude-sonnet-4',
    workingDir: '/Users/dev/cindy',
    deviceLinkDeviceId: 'dev-mac',
    createdAt: '2026-12-05T00:00:00Z',
    updatedAt: '2026-12-05T01:00:00Z',
    ...overrides,
  };
}

describe('resolveMobileRowIdentity', () => {
  it('places project icon in the left anchor under v3 defaults and hides secondary marks', () => {
    const result = resolveMobileRowIdentity({
      session: makeSession(),
      taskInfoFields: DEFAULT_HOME_TASK_INFO_FIELDS,
      inboxMode: false,
      projectLabel: 'cindy',
      hideRemoteIcon: true,
    });
    expect(result).toMatchObject({
      projectDir: '/Users/dev/cindy',
      showLeftProjectIcon: true,
      showLeftDialogueIcon: false,
      hasLeftSlotIcon: true,
      showInlineProjectIcon: false,
      showInlineProjectName: false,
      showHarness: false,
      showAutomation: false,
      showTeammate: false,
      showRemoteIcon: false,
      showTaskOriginMark: false,
    });
  });

  it('moves project icon inline when harness takes the left slot and reveals projectName only when enabled', () => {
    const fields: HomeTaskInfoField[] = ['time', 'project', 'projectName', 'harness', 'automation'];
    const ungrouped = resolveMobileRowIdentity({
      session: makeSession(),
      taskInfoFields: fields,
      inboxMode: false,
      projectLabel: 'cindy',
    });
    expect(ungrouped).toMatchObject({
      showLeftProjectIcon: false,
      showInlineProjectIcon: true,
      showInlineProjectName: true,
      showHarness: true,
      showAutomation: true,
    });

    const grouped = resolveMobileRowIdentity({
      session: makeSession(),
      taskInfoFields: fields,
      inboxMode: false,
    });
    expect(grouped.showInlineProjectIcon).toBe(true);
    expect(grouped.showInlineProjectName).toBe(false);
  });

  it('uses lightweight dialogue left anchor in mixed ungrouped contexts without workingDir', () => {
    const dialogue = resolveMobileRowIdentity({
      session: makeSession({ workingDir: '', workspaceKind: 'dialogue' }),
      taskInfoFields: DEFAULT_HOME_TASK_INFO_FIELDS,
      inboxMode: true,
    });
    expect(dialogue).toMatchObject({
      projectDir: null,
      showLeftProjectIcon: false,
      showLeftDialogueIcon: true,
      hasLeftSlotIcon: true,
      showInlineProjectName: false,
    });

    const insideDialogueFolder = resolveMobileRowIdentity({
      session: makeSession({ workingDir: '', workspaceKind: 'dialogue' }),
      taskInfoFields: DEFAULT_HOME_TASK_INFO_FIELDS,
      inboxMode: false,
    });
    expect(insideDialogueFolder.showLeftDialogueIcon).toBe(false);
  });

  it.each([
    { label: 'enabled', taskInfoFields: ['time', 'project'], showIcon: true },
    { label: 'disabled', taskInfoFields: ['time'], showIcon: false },
  ] satisfies { label: string; taskInfoFields: HomeTaskInfoField[]; showIcon: boolean }[])(
    'respects the $label project icon setting for pinned dialogue tasks outside inbox',
    ({ taskInfoFields, showIcon }) => {
      const result = resolveMobileRowIdentity({
        session: makeSession({ workingDir: '', workspaceKind: 'dialogue' }),
        taskInfoFields,
        inboxMode: false,
        pinnedRow: true,
      });
      expect(result).toMatchObject({
        showLeftProjectIcon: false,
        showLeftDialogueIcon: showIcon,
        hasLeftSlotIcon: showIcon,
      });
    },
  );

  it('keeps the project icon and leaves the project name hidden for an unlabeled pinned project task', () => {
    const result = resolveMobileRowIdentity({
      session: makeSession({ workspaceKind: 'project' }),
      taskInfoFields: ['time', 'project', 'projectName'],
      inboxMode: false,
      pinnedRow: true,
    });
    expect(result).toMatchObject({
      showLeftProjectIcon: true,
      showLeftDialogueIcon: false,
      hasLeftSlotIcon: true,
      showInlineProjectName: false,
    });
  });

  it('lets archived inbox rows keep project left anchor while regular archived rows reserve the special slot', () => {
    const archivedInbox = resolveMobileRowIdentity({
      session: makeSession({ status: 'archived' }),
      taskInfoFields: DEFAULT_HOME_TASK_INFO_FIELDS,
      inboxMode: true,
    });
    expect(archivedInbox.showLeftProjectIcon).toBe(true);

    const archivedRegular = resolveMobileRowIdentity({
      session: makeSession({ status: 'archived' }),
      taskInfoFields: DEFAULT_HOME_TASK_INFO_FIELDS,
      inboxMode: false,
    });
    expect(archivedRegular.showLeftProjectIcon).toBe(false);
    expect(archivedRegular.hasLeftSlotIcon).toBe(true);
  });

  it('keeps cross-machine Orca Worker origin always visible while gating regular derived tasks behind teammate', () => {
    const orcaWorker = resolveMobileRowIdentity({
      session: makeSession({
        orcaRemoteLead: {
          leadDeviceId: 'lead-1',
          leadDeviceName: 'Mac Studio',
          leadSessionId: 'lead-s1',
          leadTitle: 'Lead Task',
          workerLabel: 'Worker',
        },
      }),
      taskInfoFields: DEFAULT_HOME_TASK_INFO_FIELDS,
      inboxMode: false,
    });
    expect(orcaWorker.showTaskOriginMark).toBe(true);

    const derivedDefault = resolveMobileRowIdentity({
      session: makeSession({ createdBySession: { kind: 'session', sessionId: 'p1', title: 'Parent' } }),
      taskInfoFields: DEFAULT_HOME_TASK_INFO_FIELDS,
      inboxMode: false,
    });
    expect(derivedDefault.showTaskOriginMark).toBe(false);

    const derivedWithTeammate = resolveMobileRowIdentity({
      session: makeSession({ createdBySession: { kind: 'session', sessionId: 'p1', title: 'Parent' } }),
      taskInfoFields: ['time', 'project', 'teammate'],
      inboxMode: false,
    });
    expect(derivedWithTeammate.showTaskOriginMark).toBe(true);
  });

  it.each([
    ['hidden inside device group even when remote enabled', { hideRemoteIcon: true, remoteDisconnected: false, fields: ['remote'] as HomeTaskInfoField[] }, false, false],
    ['hidden inside device group even when disconnected', { hideRemoteIcon: true, remoteDisconnected: true, fields: DEFAULT_HOME_TASK_INFO_FIELDS }, false, true],
    ['hidden outside device group when connected and remote off', { hideRemoteIcon: false, remoteDisconnected: false, fields: DEFAULT_HOME_TASK_INFO_FIELDS }, false, false],
    ['shown outside device group when remote enabled', { hideRemoteIcon: false, remoteDisconnected: false, fields: ['remote'] as HomeTaskInfoField[] }, true, false],
    ['shown outside device group on disconnect warning even when remote off', { hideRemoteIcon: false, remoteDisconnected: true, fields: DEFAULT_HOME_TASK_INFO_FIELDS }, true, true],
  ])('remote device icon: %s', (_label, cfg, expectedShow, expectedUnavailable) => {
    const result = resolveMobileRowIdentity({
      session: makeSession(),
      taskInfoFields: cfg.fields,
      inboxMode: false,
      hideRemoteIcon: cfg.hideRemoteIcon,
      remoteDisconnected: cfg.remoteDisconnected,
    });
    expect(result.showRemoteIcon).toBe(expectedShow);
    expect(result.isRemoteUnavailable).toBe(expectedUnavailable);
  });
});
