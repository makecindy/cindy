/**
 * mobileRowIdentity —— 移动端任务行标识推导（对齐桌面 sidebarRowIdentity.ts）。
 * ---------------------------------------------------------------------------
 * 统一「单一左锚点」规则（零 store 订阅，保持 HomeSessionRow memo 隔离）：
 *   - 协同任务（Orca Lead）图标等同于 Harness 图标，受「Harness 图标」开关统一控制；
 *   - 勾选「项目图标」且未开启「Harness 图标」时，无论置顶 / 平铺 / 收件箱还是按项目分组内，
 *     有项目的任务行首均展示项目微标（运行中叠 Heart Orange 同心圆角呼吸环）；
 *   - 置顶 / 平铺 / 收件箱混排中，无项目对话行在「项目图标」开启且未开启 Harness 时，
 *     显示轻量对话图标（MessageSquare）维持纵列对齐；
 *   - 按设备分组内或单设备范围内（hideRemoteIcon）：不重复显示远程设备图标；
 *     其余语境下仅显式勾选「远程设备图标」或远端断连时显示。
 */

import { sessionTaskProjectIconDirectory } from '@cindy/maker-shared/worktree-paths';
import type { HomeTaskInfoField } from './homeDisplaySettings';
import type { RemoteSessionListItem } from './sessionList';

export interface MobileRowIdentity {
  projectDir: string | null;
  /** 左锚点展示项目图标（勾选「项目图标」且未开启「Harness 图标」时）。 */
  showLeftProjectIcon: boolean;
  /** 非项目分组混排中，无项目对话行的轻量左锚点，用于保持纵列对齐。 */
  showLeftDialogueIcon: boolean;
  /** 行首是否存在左槽图标。 */
  hasLeftSlotIcon: boolean;
  /** 标题后内联展示项目图标（当 Harness 占了左槽，且同时勾选了项目图标时）。 */
  showInlineProjectIcon: boolean;
  /** 标题后内联展示项目名称文字（默认关闭，仅非项目分组上下文生效）。 */
  showInlineProjectName: boolean;
  showHarness: boolean;
  showAutomation: boolean;
  showTeammate: boolean;
  /** 远程设备图标：按设备分组 / 单设备作用域内一律隐藏；其余语境仅勾选 remote 或远端断连时显示。 */
  showRemoteIcon: boolean;
  isRemoteUnavailable: boolean;
  /** 派生来源标记：跨机 Orca Worker 常显；普通任务派生在勾选伙伴头像时显示。 */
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
  projectLabel?: string;
  extraSourceLabel?: string;
  /** 按设备分组或单设备范围内隐藏行尾远程设备图标（设备段头/顶栏已表明归属）。 */
  hideRemoteIcon?: boolean;
  /** 所属远程设备当前是否断连 / 不可用。 */
  remoteDisconnected?: boolean;
}): MobileRowIdentity {
  const {
    session,
    taskInfoFields,
    inboxMode,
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
  const isUngroupedProjectContext = inboxMode || Boolean(projectLabel) || Boolean(extraSourceLabel);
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
