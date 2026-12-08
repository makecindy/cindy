import type { DeviceLinkConnectionStatus, Session } from '@/lib/ccAgent.types';
import { sessionTaskProjectIconDirectory } from '@cindy/maker-shared/worktree-paths';
import type { TaskInfoField } from '../hooks/helpers/sidebarFilterCore';

export interface SidebarRowIdentity {
  projectDir: string | null;
  showLeftProjectIcon: boolean;
  showLeftDialogueIcon: boolean;
  hasLeftSlotIcon: boolean;
  showInlineProjectIcon: boolean;
  showInlineProjectName: boolean;
  showHarness: boolean;
  showAutomation: boolean;
  showTeammate: boolean;
  showRemoteIcon: boolean;
  showDeviceName: boolean;
  showTaskOriginMark: boolean;
}

export function resolveSidebarRowIdentity(input: {
  session: Session;
  taskInfoFields: readonly TaskInfoField[];
  inboxMode: boolean;
  sourceLabel?: string;
  hideRemoteIcon?: boolean;
  showDeviceName?: boolean;
  isAttached?: boolean;
  remoteIconKind: 'device-link' | 'ssh' | null;
  remoteIconConnectionStatus: DeviceLinkConnectionStatus | null;
}): SidebarRowIdentity {
  const {
    session,
    taskInfoFields,
    inboxMode,
    sourceLabel,
    hideRemoteIcon = false,
    showDeviceName: wantsDeviceName = false,
    isAttached = false,
    remoteIconKind,
    remoteIconConnectionStatus,
  } = input;

  const showProject = taskInfoFields.includes('project');
  const showProjectName = taskInfoFields.includes('projectName');
  const showHarness = taskInfoFields.includes('harness');
  const showAutomation = taskInfoFields.includes('automation');
  const showTeammate = taskInfoFields.includes('teammate');
  const showRemote = taskInfoFields.includes('remote');

  const projectDir = sessionTaskProjectIconDirectory(session);
  const isUngroupedProjectContext = inboxMode || sourceLabel !== undefined;
  const isArchived = session.status === 'archived';
  const leftSlotTakenBySpecial =
    session.source === 'plugin-page' ||
    isAttached ||
    (isArchived && !inboxMode);

  const showLeftProjectIcon =
    !leftSlotTakenBySpecial &&
    !showHarness &&
    showProject &&
    projectDir !== null;

  const showLeftDialogueIcon =
    !leftSlotTakenBySpecial &&
    !showHarness &&
    showProject &&
    isUngroupedProjectContext &&
    projectDir === null &&
    session.workspaceKind === 'dialogue';

  const showInlineProjectIcon =
    showProject &&
    showHarness &&
    projectDir !== null;

  const showInlineProjectName =
    showProjectName &&
    isUngroupedProjectContext &&
    Boolean(sourceLabel) &&
    session.workspaceKind !== 'dialogue';

  const isRemoteUnavailable =
    remoteIconKind === 'device-link' &&
    (remoteIconConnectionStatus === 'disconnected' || remoteIconConnectionStatus === 'connecting');
  const showDeviceName = wantsDeviceName && remoteIconKind === 'device-link' && !hideRemoteIcon;
  const showRemoteIcon =
    !showDeviceName &&
    remoteIconKind !== null &&
    !hideRemoteIcon &&
    (showRemote || isRemoteUnavailable);

  const hasLeftSlotIcon =
    leftSlotTakenBySpecial || showHarness || showLeftProjectIcon || showLeftDialogueIcon;

  const showTaskOriginMark = Boolean(session.orcaRemoteLead) || showTeammate;

  return {
    projectDir,
    showLeftProjectIcon,
    showLeftDialogueIcon,
    hasLeftSlotIcon,
    showInlineProjectIcon,
    showInlineProjectName,
    showHarness,
    showAutomation,
    showTeammate,
    showRemoteIcon,
    showDeviceName,
    showTaskOriginMark,
  };
}
