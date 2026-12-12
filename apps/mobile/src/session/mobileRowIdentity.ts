import { sessionTaskProjectIconDirectory } from '@cindy/maker-shared/worktree-paths';
import type { HomeTaskInfoField } from './homeDisplaySettings';
import type { RemoteSessionListItem } from './sessionList';

export interface MobileRowIdentity {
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
  isRemoteUnavailable: boolean;
  showTaskOriginMark: boolean;
}

export function resolveMobileRowIdentity(input: {
  session: RemoteSessionListItem['session'] & {
    attached?: boolean;
    deviceLinkAttached?: boolean;
    deviceLinkDeviceId?: string | null;
    canonicalDeviceId?: string | null;
  };
  taskInfoFields: readonly HomeTaskInfoField[];
  inboxMode: boolean;
  pinnedRow?: boolean;
  projectLabel?: string;
  extraSourceLabel?: string;
  hideRemoteIcon?: boolean;
  remoteDisconnected?: boolean;
}): MobileRowIdentity {
  const {
    session,
    taskInfoFields,
    inboxMode,
    pinnedRow = false,
    projectLabel,
    extraSourceLabel,
    hideRemoteIcon = false,
    remoteDisconnected = false,
  } = input;

  const showProject = taskInfoFields.includes('project');
  const showProjectName = taskInfoFields.includes('projectName');
  const showHarness = taskInfoFields.includes('harness');
  const showAutomation = taskInfoFields.includes('automation');
  const showTeammate = taskInfoFields.includes('teammate');
  const showRemote = taskInfoFields.includes('remote');

  const deviceId = session.canonicalDeviceId ?? session.deviceLinkDeviceId ?? null;
  const projectDir = sessionTaskProjectIconDirectory(session);
  const isUngroupedProjectContext = inboxMode || pinnedRow || Boolean(projectLabel) || Boolean(extraSourceLabel);
  const isArchived = session.status === 'archived';
  const isAttached = session.attached === true || session.deviceLinkAttached === true;
  const leftSlotTakenBySpecial =
    session.source === 'plugin-page'
    || isAttached
    || (isArchived && !inboxMode);

  const showLeftProjectIcon =
    !leftSlotTakenBySpecial
    && !showHarness
    && showProject
    && projectDir !== null
    && Boolean(deviceId);

  const showLeftDialogueIcon =
    !leftSlotTakenBySpecial
    && !showHarness
    && showProject
    && isUngroupedProjectContext
    && projectDir === null
    && session.workspaceKind === 'dialogue';

  const showInlineProjectIcon =
    showProject
    && showHarness
    && projectDir !== null
    && Boolean(deviceId);

  const showInlineProjectName =
    showProjectName
    && isUngroupedProjectContext
    && Boolean(projectLabel)
    && session.workspaceKind !== 'dialogue';

  const hasRemoteDevice = Boolean(deviceId);
  const isRemoteUnavailable = hasRemoteDevice && remoteDisconnected;
  const showRemoteIcon =
    hasRemoteDevice
    && !hideRemoteIcon
    && (showRemote || isRemoteUnavailable);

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
    isRemoteUnavailable,
    showTaskOriginMark,
  };
}
