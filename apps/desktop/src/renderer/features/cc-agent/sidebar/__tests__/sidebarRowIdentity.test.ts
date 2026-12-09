import { describe, expect, it } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import { DEFAULT_TASK_INFO_FIELDS, type TaskInfoField } from '../../hooks/helpers/sidebarFilterCore';
import { resolveSidebarRowIdentity } from '../sidebarRowIdentity';

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'session-1',
    title: 'Test task',
    status: 'active',
    source: 'desktop',
    agentKind: 'claude-code',
    workspaceKind: 'project',
    workingDir: '/Users/dash/Code/Cindy',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  } as Session;
}

const PROJECT_ICON_FIELDS: readonly TaskInfoField[] = ['time', 'project'];

describe('resolveSidebarRowIdentity', () => {
  it('shows no left identity icon by default in flat, grouped and inbox rows', () => {
    const contexts = [
      { inboxMode: false, sourceLabel: 'Cindy' },
      { inboxMode: false, sourceLabel: undefined },
      { inboxMode: true, sourceLabel: 'Cindy' },
    ] as const;
    const sessions = [
      makeSession(),
      makeSession({ workspaceKind: 'dialogue', workingDir: '/tmp/dialogue' }),
      makeSession({ orcaRole: 'lead' }),
    ];
    for (const context of contexts) {
      for (const session of sessions) {
        const result = resolveSidebarRowIdentity({
          session,
          taskInfoFields: DEFAULT_TASK_INFO_FIELDS,
          ...context,
          remoteIconKind: null,
          remoteIconConnectionStatus: null,
        });
        expect(result.showLeftProjectIcon).toBe(false);
        expect(result.showLeftDialogueIcon).toBe(false);
        expect(result.hasLeftSlotIcon).toBe(false);
        expect(result.showInlineProjectIcon).toBe(false);
      }
    }

    const archivedInbox = resolveSidebarRowIdentity({
      session: makeSession({ status: 'archived' }),
      taskInfoFields: DEFAULT_TASK_INFO_FIELDS,
      inboxMode: true,
      sourceLabel: 'Cindy',
      remoteIconKind: null,
      remoteIconConnectionStatus: null,
    });
    expect(archivedInbox.hasLeftSlotIcon).toBe(false);
  });

  it('shows project or dialogue identity on direct pinned rows with default fields in both modes', () => {
    for (const inboxMode of [false, true]) {
      const input = {
        taskInfoFields: DEFAULT_TASK_INFO_FIELDS,
        inboxMode,
        sourceLabel: 'Cindy',
        remoteIconKind: null,
        remoteIconConnectionStatus: null,
      } as const;
      const project = resolveSidebarRowIdentity({ ...input, session: makeSession(), pinnedRow: true });
      expect(project.showLeftProjectIcon).toBe(true);
      expect(project.hasLeftSlotIcon).toBe(true);

      const groupedChild = resolveSidebarRowIdentity({ ...input, session: makeSession() });
      expect(groupedChild.showLeftProjectIcon).toBe(false);
      expect(groupedChild.hasLeftSlotIcon).toBe(false);

      const dialogue = resolveSidebarRowIdentity({
        ...input,
        session: makeSession({ workspaceKind: 'dialogue', workingDir: '/tmp/dialogue' }),
        sourceLabel: undefined,
        pinnedRow: true,
      });
      expect(dialogue.showLeftDialogueIcon).toBe(true);
      expect(dialogue.showLeftProjectIcon).toBe(false);

      const harness = resolveSidebarRowIdentity({
        ...input,
        session: makeSession(),
        taskInfoFields: ['time', 'harness'],
        pinnedRow: true,
      });
      expect(harness.showLeftProjectIcon).toBe(false);
      expect(harness.showInlineProjectIcon).toBe(true);
      expect(harness.hasLeftSlotIcon).toBe(true);
    }
  });

  it('respects special left slot occupants on direct pinned rows', () => {
    for (const session of [
      makeSession({ source: 'plugin-page' }),
      makeSession({ status: 'archived' }),
    ]) {
      const result = resolveSidebarRowIdentity({
        session,
        taskInfoFields: DEFAULT_TASK_INFO_FIELDS,
        pinnedRow: true,
        inboxMode: false,
        sourceLabel: 'Cindy',
        remoteIconKind: null,
        remoteIconConnectionStatus: null,
      });
      expect(result.showLeftProjectIcon).toBe(false);
      expect(result.hasLeftSlotIcon).toBe(true);
    }
    const attached = resolveSidebarRowIdentity({
      session: makeSession(),
      taskInfoFields: DEFAULT_TASK_INFO_FIELDS,
      pinnedRow: true,
      inboxMode: true,
      isAttached: true,
      remoteIconKind: null,
      remoteIconConnectionStatus: null,
    });
    expect(attached.showLeftProjectIcon).toBe(false);
    expect(attached.hasLeftSlotIcon).toBe(true);
  });

  it('uses a single left project icon in pinned / flat list when project icon is enabled', () => {
    const result = resolveSidebarRowIdentity({
      session: makeSession({ deviceLinkDeviceId: 'mac-studio' }),
      taskInfoFields: PROJECT_ICON_FIELDS,
      inboxMode: false,
      sourceLabel: 'Cindy',
      hideRemoteIcon: false,
      remoteIconKind: 'device-link',
      remoteIconConnectionStatus: 'connected',
    });

    expect(result.showLeftProjectIcon).toBe(true);
    expect(result.showLeftDialogueIcon).toBe(false);
    expect(result.hasLeftSlotIcon).toBe(true);
    expect(result.showInlineProjectIcon).toBe(false);
    expect(result.showInlineProjectName).toBe(false);
    expect(result.showHarness).toBe(false);
    expect(result.showAutomation).toBe(false);
    expect(result.showTeammate).toBe(false);
    expect(result.showRemoteIcon).toBe(false);
    expect(result.showTaskOriginMark).toBe(false);
  });

  it('still shows project icon inside project groups when project icon is enabled, and hides it when unchecked', () => {
    const enabled = resolveSidebarRowIdentity({
      session: makeSession(),
      taskInfoFields: PROJECT_ICON_FIELDS,
      inboxMode: false,
      sourceLabel: undefined,
      hideRemoteIcon: true,
      remoteIconKind: null,
      remoteIconConnectionStatus: null,
    });

    expect(enabled.showLeftProjectIcon).toBe(true);
    expect(enabled.showLeftDialogueIcon).toBe(false);
    expect(enabled.hasLeftSlotIcon).toBe(true);
    expect(enabled.showInlineProjectIcon).toBe(false);
    expect(enabled.showInlineProjectName).toBe(false);
    expect(enabled.showHarness).toBe(false);

    const disabled = resolveSidebarRowIdentity({
      session: makeSession(),
      taskInfoFields: ['time'],
      inboxMode: false,
      sourceLabel: undefined,
      hideRemoteIcon: true,
      remoteIconKind: null,
      remoteIconConnectionStatus: null,
    });

    expect(disabled.showLeftProjectIcon).toBe(false);
    expect(disabled.hasLeftSlotIcon).toBe(false);
  });

  it('unifies inbox rows with flat / pinned rows, including subtle dialogue icon and archived inbox project icon', () => {
    const dialogue = resolveSidebarRowIdentity({
      session: makeSession({ workspaceKind: 'dialogue', workingDir: '/tmp/dialogue' }),
      taskInfoFields: PROJECT_ICON_FIELDS,
      inboxMode: true,
      sourceLabel: '对话',
      remoteIconKind: null,
      remoteIconConnectionStatus: null,
    });
    expect(dialogue.showLeftProjectIcon).toBe(false);
    expect(dialogue.showLeftDialogueIcon).toBe(true);
    expect(dialogue.hasLeftSlotIcon).toBe(true);

    const archivedInbox = resolveSidebarRowIdentity({
      session: makeSession({ status: 'archived' }),
      taskInfoFields: PROJECT_ICON_FIELDS,
      inboxMode: true,
      sourceLabel: 'Cindy',
      remoteIconKind: null,
      remoteIconConnectionStatus: null,
    });
    expect(archivedInbox.showLeftProjectIcon).toBe(true);

    const archivedRegular = resolveSidebarRowIdentity({
      session: makeSession({ status: 'archived' }),
      taskInfoFields: PROJECT_ICON_FIELDS,
      inboxMode: false,
      sourceLabel: 'Cindy',
      remoteIconKind: null,
      remoteIconConnectionStatus: null,
    });
    expect(archivedRegular.showLeftProjectIcon).toBe(false);
  });

  it('treats Orca Lead icon identically to Harness icon while preserving attached / plugin-page icons', () => {
    const orcaWithProject = resolveSidebarRowIdentity({
      session: makeSession({ orcaRole: 'lead' }),
      taskInfoFields: PROJECT_ICON_FIELDS,
      inboxMode: false,
      sourceLabel: 'Cindy',
      remoteIconKind: null,
      remoteIconConnectionStatus: null,
    });
    expect(orcaWithProject.showLeftProjectIcon).toBe(true);
    expect(orcaWithProject.hasLeftSlotIcon).toBe(true);

    const orcaNoIcons = resolveSidebarRowIdentity({
      session: makeSession({ orcaRole: 'lead' }),
      taskInfoFields: ['time'],
      inboxMode: false,
      sourceLabel: 'Cindy',
      remoteIconKind: null,
      remoteIconConnectionStatus: null,
    });
    expect(orcaNoIcons.showLeftProjectIcon).toBe(false);
    expect(orcaNoIcons.hasLeftSlotIcon).toBe(false);

    const orcaWithHarness = resolveSidebarRowIdentity({
      session: makeSession({ orcaRole: 'lead' }),
      taskInfoFields: ['time', 'harness', 'project'],
      inboxMode: false,
      sourceLabel: 'Cindy',
      remoteIconKind: null,
      remoteIconConnectionStatus: null,
    });
    expect(orcaWithHarness.showHarness).toBe(true);
    expect(orcaWithHarness.showLeftProjectIcon).toBe(false);
    expect(orcaWithHarness.showInlineProjectIcon).toBe(true);
    expect(orcaWithHarness.hasLeftSlotIcon).toBe(true);

    const attached = resolveSidebarRowIdentity({
      session: makeSession(),
      taskInfoFields: PROJECT_ICON_FIELDS,
      inboxMode: false,
      sourceLabel: 'Cindy',
      isAttached: true,
      remoteIconKind: null,
      remoteIconConnectionStatus: null,
    });
    expect(attached.showLeftProjectIcon).toBe(false);
    expect(attached.hasLeftSlotIcon).toBe(true);
  });

  it('moves project icon inline when harness is explicitly enabled alongside project icon', () => {
    const result = resolveSidebarRowIdentity({
      session: makeSession(),
      taskInfoFields: ['time', 'harness', 'project', 'projectName', 'automation', 'teammate', 'remote'],
      inboxMode: true,
      sourceLabel: 'Cindy',
      hideRemoteIcon: false,
      remoteIconKind: 'device-link',
      remoteIconConnectionStatus: 'connected',
    });

    expect(result.showHarness).toBe(true);
    expect(result.showLeftProjectIcon).toBe(false);
    expect(result.showInlineProjectIcon).toBe(true);
    expect(result.showInlineProjectName).toBe(true);
    expect(result.showAutomation).toBe(true);
    expect(result.showTeammate).toBe(true);
    expect(result.showRemoteIcon).toBe(true);
    expect(result.showTaskOriginMark).toBe(true);
  });

  it('suppresses remote icon inside device groups and keeps disconnected remote icon visible outside device groups', () => {
    const insideDeviceGroup = resolveSidebarRowIdentity({
      session: makeSession({ deviceLinkDeviceId: 'offline-mac', deviceLinkConnectionStatus: 'disconnected' }),
      taskInfoFields: ['time', 'project', 'remote'],
      inboxMode: false,
      sourceLabel: 'Cindy',
      hideRemoteIcon: true,
      remoteIconKind: 'device-link',
      remoteIconConnectionStatus: 'disconnected',
    });
    expect(insideDeviceGroup.showRemoteIcon).toBe(false);

    const disconnectedInInbox = resolveSidebarRowIdentity({
      session: makeSession({ deviceLinkDeviceId: 'offline-mac', deviceLinkConnectionStatus: 'disconnected' }),
      taskInfoFields: PROJECT_ICON_FIELDS,
      inboxMode: true,
      sourceLabel: 'Cindy',
      hideRemoteIcon: false,
      remoteIconKind: 'device-link',
      remoteIconConnectionStatus: 'disconnected',
    });
    expect(disconnectedInInbox.showRemoteIcon).toBe(true);
  });
});
