import { companionWindowBootRoute } from '../bots/companionChatTarget';
/**
 * SecondaryWindowBootGate — 「在新窗口打开」副窗的启动路由网关。
 * ---------------------------------------------------------------------------
 * 支持两种进入形态:
 *  1. 冷启动副窗(`?secondaryWindow=1&bootSession=<id>`):立即读取 bootSession，
 *     经 resolveSessionRoute 解析出 canonical route 后 navigate(replace) 过去。
 *  2. 预热 spare 副窗(`?secondaryWindow=1&spare=1`):已提前通过 Auth / LocalDbGate
 *     并挂好 MainLayout 壳，停在本中性网关向 main 上报 renderer-ready 待命；收到
 *     main 的 assign IPC 后立即同步活跃 turn、解析路由并 navigate，并在目标页首帧
 *     提交后上报 presentation-ready 让 main 瞬间 show+focus。
 */

import { useEffect, useState, useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router-dom';

import {
  applySecondaryWindowAssignment,
  getBootDeviceId,
  getBootMessageClientId,
  getBootSessionId,
  getSecondaryWindowAssignment,
  isSecondaryWindowWaitingForAssignment,
  subscribeSecondaryWindowAssignment,
} from '@/lib/secondaryWindow';
import { confirmSessionOrigin } from '@/features/device-link/confirmSessionOrigin';
import { resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { makerChatStore } from '@/lib/makerChatStore';
import { rebaseDraftFromStorage } from '@/state/newMakerDraft';
import {
  makeNewTaskSecondaryWindowRouteState,
  NEW_TASK_SECONDARY_WINDOW_TARGET,
  parseNewTaskSecondaryWindowTarget,
} from './lib/newTaskSecondaryWindow';
import { SessionEntryError, sessionEntryFailure } from './SessionEntryError';
import { createLogger } from '@/lib/logger';

const log = createLogger('SecondaryWindowBootGate');

/**
 * 导航离开 BootGate 后仍独立完成首帧提交回报(不随 BootGate unmount 取消):
 * 双 rAF 等待目标视图提交一帧，并用 50ms 定时器兜底避免隐藏窗口节流卡住。
 */
function notifyPresentationReadyAfterCommit(assignmentId: number): void {
  if (assignmentId <= 0) return;
  const notify = window.electronAPI?.maker?.notifySecondaryWindowPresentationReady;
  if (!notify) return;
  let sent = false;
  const flush = () => {
    if (sent) return;
    sent = true;
    notify(assignmentId);
  };
  const fallbackTimer = window.setTimeout(flush, 50);
  if (typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        window.clearTimeout(fallbackTimer);
        flush();
      });
    });
  }
}

export function SecondaryWindowBootGate() {
  const navigate = useNavigate();
  const [failure, setFailure] = useState<ReturnType<typeof sessionEntryFailure> | null>(null);
  const [retry, setRetry] = useState(0);
  const hotAssignment = useSyncExternalStore(
    subscribeSecondaryWindowAssignment,
    getSecondaryWindowAssignment,
  );
  const waitingForAssignment = isSecondaryWindowWaitingForAssignment();

  // 预热 spare 待命阶段:先挂 assign 监听再报 renderer-ready，确保不会漏接指派。
  useEffect(() => {
    if (!waitingForAssignment) return;
    const makerApi = window.electronAPI?.maker;
    const unsubscribe = makerApi?.onSecondaryWindowAssign?.((assignment) => {
      applySecondaryWindowAssignment(assignment);
      // 待命期间跳过了高频 maker:event 广播，唤醒时补齐一次运行中任务状态。
      makerChatStore.syncActiveTurnsFromMain();
    });
    makerApi?.notifySecondaryWindowRendererReady?.();
    return () => {
      unsubscribe?.();
    };
  }, [waitingForAssignment]);

  useEffect(() => {
    if (waitingForAssignment) return;

    const assignmentId = hotAssignment?.assignmentId ?? 0;
    const bootSessionId = getBootSessionId();
    if (!bootSessionId) {
      // 异常进入(直接打开 /cc-agent/boot 而无 bootSession)→ 回落默认入口。
      navigate('/cc-agent', { replace: true });
      notifyPresentationReadyAfterCommit(assignmentId);
      return;
    }
    const newTaskDraftHint = parseNewTaskSecondaryWindowTarget(bootSessionId);
    if (newTaskDraftHint) {
      // Prewarmed spare windows may have missed or throttled cross-window `storage` events
      // while hidden; rebase persisted preferences before mounting `/cc-agent/new`.
      rebaseDraftFromStorage();
      navigate(NEW_TASK_SECONDARY_WINDOW_TARGET, {
        replace: true,
        state: makeNewTaskSecondaryWindowRouteState(getBootDeviceId(), newTaskDraftHint),
      });
      notifyPresentationReadyAfterCommit(assignmentId);
      return;
    }

    setFailure(null);
    let cancelled = false;
    const owner = getDataOwnerGeneration();
    const active = () => !cancelled && isDataOwnerGenerationCurrent(owner);
    const bootDeviceId = getBootDeviceId();
    const messageClientId = getBootMessageClientId();
    const companionRoute = companionWindowBootRoute(bootSessionId);
    void (async () => {
      if (companionRoute) return companionRoute;
      if (!bootDeviceId) return resolveSessionRoute(bootSessionId);

      const remoteSession = await confirmSessionOrigin(bootSessionId, bootDeviceId, active);
      return resolveSessionRoute(bootSessionId, remoteSession, { remote: true });
    })()
      .then((target) => {
        if (!active()) return;
        navigate(target, {
          replace: true,
          ...(!companionRoute && messageClientId
            ? {
                state: {
                  searchJump: {
                    kind: 'conversation-search',
                    sessionId: bootSessionId,
                    messageId: messageClientId,
                    messageIdKind: 'clientId',
                    messageClientId,
                  },
                },
              }
            : {}),
        });
        notifyPresentationReadyAfterCommit(assignmentId);
      })
      .catch((err) => {
        log.warn('failed to resolve boot session route', {
          bootSessionId,
          error: err instanceof Error ? err.message : String(err),
        });
        if (!active()) return;
        if (bootDeviceId) setFailure(sessionEntryFailure(err));
        else navigate('/cc-agent', { replace: true });
        notifyPresentationReadyAfterCommit(assignmentId);
      });

    return () => {
      cancelled = true;
    };
  }, [hotAssignment, navigate, retry, waitingForAssignment]);

  if (failure) return <SessionEntryError reason={failure} onRetry={() => setRetry(value => value + 1)} />;

  // 中性占位:解析完成前(或 spare 待命期)不渲染任何 session 视图,只铺 content-area 底色撑满,
  // 避免空白帧 / 单栏闪现(规则 12)。
  return <div className="h-full w-full bg-content-area" />;
}
