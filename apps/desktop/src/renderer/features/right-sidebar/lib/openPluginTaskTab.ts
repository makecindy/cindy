import { getActiveGlobalTabId, requestRevealSessionTab, setActiveGlobalTabId } from '../globalTabs';
import { addTab, ensureHydrated, getBucket, patchTabState, setActiveTab } from '../store';
import type { PluginTaskTabState } from '../plugins/plugin-task';
import { getTabGroup, setGroupActiveTabId } from '../tabGroups';
import { isTabPoppedOut } from '@/lib/sidebarTabWindowState';
import { isDataOwnerPushStampCurrent } from '@/contexts/dataOwnerGeneration';
import type { PluginViewUsageActivation } from '../../../../shared/pluginUsage';
import type { RsbPluginFileOpenerAuth } from '../../../../shared/rightSidebarWindow';
import {
  buildAuthorizedPluginFilePreviewInput,
  clearEphemeralPluginResourceInput,
  getEphemeralPluginInstanceRevision,
  matchesAuthorizedPluginFilePreviewInput,
  setEphemeralPluginResourceInput,
  taskPluginResourceKey,
} from './ephemeralPluginResourceInput';
import { routeSidebarCommand } from './detachedSidebarRouting';
import { requestRightSidebarVisibility } from './sidebarCommands';
import { isTabHostedHere } from './tabHosting';

/**
 * 在指定任务的右侧栏打开插件任务页(taskView):同一任务里每个插件实例至多一个
 * 任务页页签,已有则聚焦。后台插件请求传 userInitiated:false，不抢分离侧栏的前台；
 * 显式跳转只接受 Main 已验证真实手势的来源，并在目标 Shell 挂载前保留选中。
 */
export async function openPluginTaskTab(
  sessionId: string,
  instanceId: string,
  options: {
    userInitiated?: boolean;
    resourceViewId?: string;
    resourceInput?: Record<string, unknown>;
    resourceWorkingDir?: string;
    fileOpenerAuth?: RsbPluginFileOpenerAuth;
    usageActivation?: PluginViewUsageActivation;
    /** Optional cancellation predicate checked before each async sidebar mutation/delivery. */
    isCancelled?: () => boolean;
    /** Optional Main/Host revalidation hook invoked after async hydration before writing ephemeral file-opener input. */
    revalidateFileOpener?: () => Promise<boolean>;
  } = {},
): Promise<boolean> {
  const userInitiated = options.userInitiated !== false;
  const { usageActivation, fileOpenerAuth, isCancelled, revalidateFileOpener } = options;
  const instanceRevAtStart = getEphemeralPluginInstanceRevision(instanceId);
  if (isCancelled?.()) return false;
  const ephemeralFilePreview = Boolean(fileOpenerAuth && options.resourceViewId);
  let effectiveResourceInput = options.resourceInput;
  if (ephemeralFilePreview && fileOpenerAuth && options.resourceViewId) {
    const effectiveWorkingDir = fileOpenerAuth.workingDir ?? options.resourceWorkingDir ?? null;
    if (
      !matchesAuthorizedPluginFilePreviewInput(
        options.resourceInput,
        fileOpenerAuth.filePath,
        effectiveWorkingDir,
      )
    ) {
      clearEphemeralPluginResourceInput(
        taskPluginResourceKey(sessionId, instanceId, options.resourceViewId),
      );
      return false;
    }
    effectiveResourceInput = buildAuthorizedPluginFilePreviewInput(
      fileOpenerAuth.filePath,
      effectiveWorkingDir,
    );
  }
  const resource = {
    ...(options.resourceViewId ? { resourceViewId: options.resourceViewId } : {}),
    ...(effectiveResourceInput ? { resourceInput: effectiveResourceInput } : {}),
    ...(options.resourceWorkingDir ? { resourceWorkingDir: options.resourceWorkingDir } : {}),
  };
  // File-opener preview inputs stay ephemeral in memory and are never persisted to SQLite.
  const persistedResource = {
    ...(options.resourceViewId ? { resourceViewId: options.resourceViewId } : {}),
    ...(!ephemeralFilePreview && effectiveResourceInput ? { resourceInput: effectiveResourceInput } : {}),
    ...(options.resourceWorkingDir ? { resourceWorkingDir: options.resourceWorkingDir } : {}),
  };
  const route = await routeSidebarCommand(
    {
      type: 'open-plugin-task',
      sessionId,
      instanceId,
      ...resource,
      ...(fileOpenerAuth ? { fileOpenerAuth } : {}),
      ...(usageActivation ? { usageActivation } : {}),
    },
    { userInitiated },
  );
  if (isCancelled?.()) return false;
  let forwardedPoppedOutFilePreview = false;
  if (route === 'attached') {
    await ensureHydrated(sessionId);
    if (isCancelled?.()) return false;
    if (ephemeralFilePreview && fileOpenerAuth && options.resourceViewId) {
      const ephemeralKey = taskPluginResourceKey(sessionId, instanceId, options.resourceViewId);
      if (getEphemeralPluginInstanceRevision(instanceId) !== instanceRevAtStart) {
        clearEphemeralPluginResourceInput(ephemeralKey);
        return false;
      }
      if (revalidateFileOpener) {
        const stillAuthorized = await revalidateFileOpener().catch(() => false);
        if (isCancelled?.()) return false;
        if (!stillAuthorized || getEphemeralPluginInstanceRevision(instanceId) !== instanceRevAtStart) {
          clearEphemeralPluginResourceInput(ephemeralKey);
          return false;
        }
      }
    }
    const bucket = getBucket(sessionId);
    const existing = bucket.tabs.find(
      (tab) =>
        tab.kind === 'plugin-task' &&
        (tab.state as PluginTaskTabState | null)?.instanceId === instanceId &&
        (tab.state as PluginTaskTabState | null)?.resourceViewId === options.resourceViewId,
    );
    const poppedOutElsewhere = Boolean(
      existing && isTabPoppedOut(existing.id) && !isTabHostedHere(existing.id),
    );
    if (options.resourceViewId) {
      const ephemeralKey = taskPluginResourceKey(sessionId, instanceId, options.resourceViewId);
      if (ephemeralFilePreview && fileOpenerAuth && !poppedOutElsewhere) {
        setEphemeralPluginResourceInput(
          ephemeralKey,
          instanceId,
          effectiveResourceInput ?? {},
          fileOpenerAuth.approvalToken,
          fileOpenerAuth,
        );
      } else {
        clearEphemeralPluginResourceInput(ephemeralKey);
      }
    }
    let tabId = existing?.id;
    if (existing) {
      if (options.resourceViewId || effectiveResourceInput) {
        await patchTabState(sessionId, existing.id, state => {
          const prev = state as PluginTaskTabState;
          if (ephemeralFilePreview) {
            const { resourceInput: _dropped, ...rest } = prev;
            return { ...rest, resourceWorkingDir: options.resourceWorkingDir };
          }
          return {
            ...prev,
            resourceInput: effectiveResourceInput ?? {},
            resourceWorkingDir: options.resourceWorkingDir,
          };
        });
        if (isCancelled?.()) return false;
      }
      if (ephemeralFilePreview && fileOpenerAuth && options.resourceViewId && poppedOutElsewhere) {
        const focus = window.electronAPI?.sidebarTabWindow?.focus;
        const delivered = typeof focus === 'function'
          ? await focus(existing.id, {
            userInitiated,
            pluginFilePreview: {
              instanceId,
              resourceViewId: options.resourceViewId,
              scope: 'task',
              resourceInput: effectiveResourceInput ?? {},
              fileOpenerAuth,
            },
          }).catch(() => false)
          : false;
        if (isCancelled?.()) return false;
        if (delivered !== true) return false;
        forwardedPoppedOutFilePreview = true;
      } else {
        await setActiveTab(sessionId, existing.id, { userInitiated });
        if (isCancelled?.()) return false;
      }
    } else {
      tabId = (await addTab(sessionId, 'plugin-task', { instanceId, ...persistedResource } satisfies PluginTaskTabState))
        .id;
      if (isCancelled?.()) return false;
    }
    if (tabId) {
      // 跨任务导航可能尚未挂载目标 Shell，不能只发送会丢失的一次性 reveal。
      // 直接写既有激活位；组归属和弹出位置仍以用户的放置记忆为准。
      if (userInitiated && !isTabPoppedOut(tabId)) {
        const groupId = getTabGroup(tabId);
        setGroupActiveTabId(groupId, sessionId, tabId);
        const globalTabId = getActiveGlobalTabId();
        if (globalTabId && getTabGroup(globalTabId) === groupId && !isTabPoppedOut(globalTabId)) {
          setActiveGlobalTabId(null);
        }
      }
      if (!forwardedPoppedOutFilePreview) {
        requestRevealSessionTab(sessionId, tabId);
      }
      if (usageActivation?.kind === 'task-view' && usageActivation.instanceId === instanceId &&
          isDataOwnerPushStampCurrent(usageActivation.owner) && getBucket(sessionId).tabs.some(tab => tab.id === tabId)) {
        void window.electronAPI?.ghosts?.recordViewActivation?.(usageActivation).catch(() => undefined);
      }
    }
  }
  if (isCancelled?.()) return false;
  if (route === 'attached' || route === 'routed') {
    if (!forwardedPoppedOutFilePreview) {
      requestRightSidebarVisibility('open', { sessionId, userInitiated });
    }
    return true;
  }
  // Detached sidebar queued the command for replay once ready; do not treat it as
  // declined or callers would fall back to native preview and later duplicate-open.
  return route === 'queued';
}
