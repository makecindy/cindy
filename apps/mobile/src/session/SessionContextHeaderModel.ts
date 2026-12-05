/**
 * sessionContextHeaderModel —— 无悬停移动端任务操作浮层的上下文摘要模型。
 * ---------------------------------------------------------------------------
 * 手机端无桌面 hover 浮层；任务栏精简为「项目图标 + 时间」后，长按 / 左滑打开任务操作 Sheet
 * 时在顶部集中展示完整上下文（完整标题、所属设备与图标、项目名称、Harness、自动化、派生/伙伴、
 * Token 与费用），零新增入口。
 */

import { formatCompactTokens } from '@cindy/maker-shared/usage-format';
import { sessionTaskProjectIconDirectory } from '@cindy/maker-shared/worktree-paths';
import { projectAliasComparisonKey, projectDirectoryName, type ProjectAliasesByDevice } from '@cindy/maker-shared/project-alias-sync';
import { projectDraftSessionTitle } from '@cindy/maker-shared/session-title';
import { formatRemoteMoney, resolveSessionTotalMoney } from './remoteMoney';
import { sessionHarnessKey } from './homeDisplaySettings';
import type { RemoteSession } from './types';

export interface SessionContextHeaderModel {
  title: string;
  deviceId: string | null;
  deviceName: string | null;
  projectDir: string | null;
  projectName: string | null;
  isDialogue: boolean;
  harnessLabel: string | null;
  isAutomation: boolean;
  teammateName: string | null;
  createdByTitle: string | null;
  tokensText: string | null;
  costText: string | null;
}

export function buildSessionContextHeaderModel(input: {
  session: RemoteSession;
  unnamedTitle: string;
  deviceName?: string | null;
  projectAliases?: ProjectAliasesByDevice;
  harnessLabels: {
    cc: string;
    codex: string;
    pi: string;
    acp: string;
  };
  pluginEngineName?: string | null;
}): SessionContextHeaderModel {
  const { session, unnamedTitle, projectAliases, harnessLabels, pluginEngineName } = input;
  const deviceId = session.canonicalDeviceId ?? session.deviceLinkDeviceId ?? null;
  const rawDeviceName = input.deviceName?.trim() || session.deviceLinkDeviceName?.trim() || null;
  const projectDir = sessionTaskProjectIconDirectory(session);
  const snapshot = deviceId ? projectAliases?.get(deviceId) : undefined;
  const projectKey = projectDir && snapshot ? projectAliasComparisonKey(
    session.remoteHostId ? `remote:${encodeURIComponent(session.remoteHostId)}:${projectDir}` : `local:${projectDir}`,
    snapshot.platform,
  ) : null;
  const projectAlias = projectKey && snapshot ? snapshot.aliases.find(
    (row) => projectAliasComparisonKey(row.projectKey, snapshot.platform) === projectKey,
  )?.alias : null;
  const projectName = projectDir
    ? (projectAlias?.trim() || projectDirectoryName(projectDir) || null)
    : null;
  const isDialogue = session.workspaceKind === 'dialogue' && !projectDir;

  let harnessLabel: string | null = null;
  if (session.source !== 'plugin-page') {
    const key = sessionHarnessKey(session);
    if (key === 'cc') harnessLabel = harnessLabels.cc;
    else if (key === 'codex') harnessLabel = harnessLabels.codex;
    else if (key === 'pi') harnessLabel = harnessLabels.pi;
    else if (key) harnessLabel = pluginEngineName?.trim() || harnessLabels.acp;
  }

  const tokens = session.totalTokenUsage;
  const tokensText =
    typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0
      ? formatCompactTokens(tokens)
      : null;
  const money = resolveSessionTotalMoney(session);
  const costText = money ? formatRemoteMoney(money) : null;

  return {
    title: projectDraftSessionTitle(session.title, unnamedTitle),
    deviceId,
    deviceName: rawDeviceName,
    projectDir,
    projectName,
    isDialogue,
    harnessLabel,
    isAutomation: session.source === 'scheduler',
    teammateName: session.taskTeammate?.name?.trim() || null,
    createdByTitle: session.createdBySession?.title?.trim() || null,
    tokensText,
    costText,
  };
}
