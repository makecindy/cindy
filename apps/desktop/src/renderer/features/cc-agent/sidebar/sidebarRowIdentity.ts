import type { DeviceLinkConnectionStatus, Session } from '@/lib/ccAgent.types';
import { sessionTaskProjectIconDirectory } from '@cindy/maker-shared/worktree-paths';
import type { TaskInfoField } from '../hooks/helpers/sidebarFilterCore';

export interface SidebarRowIdentity {
  projectDir: string | null;
  /** 左锚点展示项目图标（勾选「项目图标」且未开启「Harness 图标」时，含按项目分组内）。 */
  showLeftProjectIcon: boolean;
  /** 置顶 / 平铺 / 收件箱混排中，无项目对话行的轻量左锚点，用于保持标题纵列对齐。 */
  showLeftDialogueIcon: boolean;
  /** 行首是否存在左槽图标（项目微标 / 对话微标 / 特殊态图标 / Harness），用于统一 16px 左轨与列表预览缩进。 */
  hasLeftSlotIcon: boolean;
  /** 标题后内联展示项目图标（当 Harness 占了左槽，且同时勾选了项目图标时）。 */
  showInlineProjectIcon: boolean;
  /** 标题后内联展示项目名称文字（默认关闭）。 */
  showInlineProjectName: boolean;
  showHarness: boolean;
  showAutomation: boolean;
  showTeammate: boolean;
  /** 远程设备图标：按设备分组内一律隐藏；其余语境下仅显式勾选 remote 或远端断连/连接中时显示。 */
  showRemoteIcon: boolean;
  /** 派生来源标记：跨机 Orca Worker 常显；普通任务派生在勾选伙伴头像时显示，其余移入悬停浮层。 */
  showTaskOriginMark: boolean;
}

/**
 * 普通任务列表与收件箱共用的行标识推导（零 store 订阅，保持 memo 隔离）。
 * 统一「单一左锚点」规则：
 *   - 协同任务（Orca Lead）图标等同于 Harness 图标，受「Harness 图标」开关统一控制；
 *   - 勾选「项目图标」且未开启「Harness 图标」时，无论置顶 / 平铺 / 收件箱还是按项目分组内，
 *     有项目的任务行首均展示项目微标；
 *   - 设备分组内（hideRemoteIcon）：一律不重复显示远程设备图标。
 */
export function resolveSidebarRowIdentity(input: {
  session: Session;
  taskInfoFields: readonly TaskInfoField[];
  inboxMode: boolean;
  sourceLabel?: string;
  hideRemoteIcon?: boolean;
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
  const showRemoteIcon =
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
    showTaskOriginMark,
  };
}
