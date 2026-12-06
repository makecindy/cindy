import { deviceDisplayName } from '@/lib/deviceName';
import { invokeModelCatalog } from '@/lib/invokeModelCatalog';
import { parseModelCatalogKey } from '../../shared/controlledModelCatalog';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare';
/**
 * useVendorAuthGate —— vendor 未就绪时弹通用 confirmDialog,确认后跳 settings。
 *
 * Codex/Claude 聊天和语音输入共用这层门禁，避免每个入口各自维护一套
 * "缺连接/缺 API Key/缺组件" 的弹窗与跳转逻辑。
 *
 * 复用现有:
 *   - useVendorReadiness (cc / codex 的 ready/unauthenticated/binary-missing/loading)
 *   - voice-input:get-readiness (语音输入按当前 provider 判断 Codex/API Key)
 *   - useConfirmDialog (项目通用确认弹窗 Provider)
 *   - react-router-dom navigate
 *
 * 文案通过 i18n 构造,保持不同入口使用同一套 UI 语义。
 *
 * 调用方:
 *   const gate = useVendorAuthGate();
 *   const { proceed } = await gate.checkAndConfirm('cc'); // 或 'codex'
 *   if (!proceed) return;
 *   ... // ready,继续 send
 */

import { useCallback, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import {
  connectedProvidersForAgent,
  type AgentKind as ProviderAgentKind,
} from '@cindy/model-providers';

import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { useVendorReadiness, type Readiness } from '@/hooks/useVendorReadiness';
import {
  getCachedDeviceProviders,
  isDeviceProvidersUnsupportedError,
  parseDeviceProvidersPayload,
} from '@/hooks/useDeviceProviders';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { workerAgentDeviceErrorMessage } from '@/features/cc-agent/collaborationErrors';
import type { AgentKind } from '@/lib/ccAgent.types';
import { resolveVoiceInputReadinessRecovery } from '@/voice-input/readinessRecovery';

interface DialogCopy {
  title: string;
  description: string;
  confirmText: string;
  cancelText: string;
  settingsTab: SettingsTab;
}

type GatePurpose = 'send' | 'voice-input';
type SettingsTab = 'api-keys' | 'connections' | 'providers' | 'about';

type CopyKey =
  | 'no-source'
  | 'cc-binary-missing'
  | 'codex-binary-missing'
  | 'pi-binary-missing';

function buildCopy(t: (key: string) => string): Record<CopyKey, DialogCopy> {
  return {
    // 无可用来源(cc / codex 同构):该 agent 一个已连接来源都没有 → 复用模型选择器同款
    // 「无可用来源 → 去连接」文案,跳供应商页。send 门禁与 agent 类型无关,两个 agent 共用这一条。
    'no-source': {
      title: t('newChat.noProvider.title'),
      description: t('newChat.noProvider.description'),
      confirmText: t('newChat.noProvider.connect'),
      cancelText: t('logic.confirm.cancel'),
      settingsTab: 'providers',
    },
    // 断网首装后 Claude Code 尚未安装:「关于」页联网检查版本时会触发后台补装。
    'cc-binary-missing': {
      title: t('logic.confirm.ccBinaryMissingTitle'),
      description: t('logic.confirm.ccBinaryMissingDescription'),
      confirmText: t('logic.confirm.goToSettings'),
      cancelText: t('logic.confirm.cancel'),
      settingsTab: 'about',
    },
    'codex-binary-missing': {
      title: t('logic.confirm.codexBinaryMissingTitle'),
      description: t('logic.confirm.codexBinaryMissingDescription'),
      confirmText: t('logic.confirm.goToSettings'),
      cancelText: t('logic.confirm.cancel'),
      settingsTab: 'providers',
    },
    'pi-binary-missing': {
      title: t('logic.confirm.piBinaryMissingTitle'),
      description: t('logic.confirm.piBinaryMissingDescription'),
      confirmText: t('logic.confirm.goToSettings'),
      cancelText: t('logic.confirm.cancel'),
      settingsTab: 'about',
    },
  };
}

function pickCopy(
  copy: Record<CopyKey, DialogCopy>,
  vendor: AgentKind,
  readiness: Readiness,
): DialogCopy | null {
  if (readiness === 'binary-missing' && vendor === 'cc') return copy['cc-binary-missing'];
  if (readiness === 'binary-missing' && vendor === 'codex') return copy['codex-binary-missing'];
  if (readiness === 'binary-missing' && vendor === 'pi') return copy['pi-binary-missing'];
  if (readiness !== 'unauthenticated') return null;
  // 无可用来源:cc / codex 走同一条「连接来源」文案(send 门禁,与 agent 类型无关)。
  return copy['no-source'];
}

/**
 * device-link:推导**被控端**的 Readiness。纯函数,便于单测。
 *
 * 来源判定与本地(useVendorReadiness)/ 手机端同源:被控端 provider 目录里该 agent
 * 有已连接来源(`sourceReady`,隧道 maker:provider:list + connectedProvidersForAgent)
 * 即就绪。**不能**用 `maker:agent:status` 的 authReady 当来源门禁——它是 codex
 * OAuth / 网关 key 专属口径,认不出 provider 体系的其他来源(xAI / 通用 OAuth /
 * 自定义供应商),会把「没登 Codex 但配了其他 GPT 来源」的被控端误判成未登录。
 *
 * 三个输入均可为 null(= 对应信息在已确认的旧端兼容路径里不可用):
 *   - binaryReady:运行时前提,false 优先返回 binary-missing(断网首装时 cc 也可能缺失);
 *   - sourceReady:provider 维度来源判定,可用时是唯一真相;
 *   - authReady:老被控端(allowlist 无 maker:provider:list)的回退口径,仅在
 *     sourceReady 不可用时消费,维持旧行为;
 *   - 全部不可用 → ready(仅供两个相关 channel 都明确 unsupported 的旧端兼容路径)。
 * 真正的连接 / 协议失败由调用方在进入本函数前 fail closed，不能折叠成 null。
 */
export function deriveRemoteReadiness(
  vendor: AgentKind,
  input: {
    binaryReady: boolean | null;
    sourceReady: boolean | null;
    authReady: boolean | null;
  },
): Readiness {
  if (input.binaryReady === false) return 'binary-missing';
  if (input.sourceReady !== null) return input.sourceReady ? 'ready' : 'unauthenticated';
  if (input.authReady !== null) return input.authReady ? 'ready' : 'unauthenticated';
  return 'ready';
}

/**
 * device-link:把隧道 `maker:provider:list` 的响应解析成 sourceReady。纯函数,便于单测。
 * 协议异常返回 null；resolveRemoteProviderProbe 会把它结算为真实错误。只有
 * structured DEVICE_LINK_CHANNEL_NOT_ALLOWED 才允许走 authReady 旧端回退。
 */
export function sourceReadyFromProviderList(
  value: unknown,
  agent: ProviderAgentKind,
  opts?: { includeSuspended?: boolean },
): boolean | null {
  try {
    const { providers } = parseDeviceProvidersPayload(value);
    return connectedProvidersForAgent(providers, agent, {
      includeSuspended: opts?.includeSuspended === true,
    }).length > 0;
  } catch {
    return null;
  }
}

export type RemoteProviderProbe =
  | { status: 'ready'; sourceReady: boolean }
  | { status: 'unsupported'; sourceReady: null }
  | { status: 'error'; sourceReady: null };

/** provider:list 探测分类：只有结构化 channel unsupported 可进入旧端回退。 */
export function resolveRemoteProviderProbe(
  result: PromiseSettledResult<unknown>,
  agent: ProviderAgentKind,
  opts?: { includeSuspended?: boolean },
): RemoteProviderProbe {
  if (result.status === 'rejected') {
    return isDeviceProvidersUnsupportedError(result.reason)
      ? { status: 'unsupported', sourceReady: null }
      : { status: 'error', sourceReady: null };
  }
  const sourceReady = sourceReadyFromProviderList(result.value, agent, opts);
  return sourceReady === null
    ? { status: 'error', sourceReady: null }
    : { status: 'ready', sourceReady };
}

interface GateResult {
  proceed: boolean;
}

interface UseVendorAuthGateReturn {
  /**
   * 检查指定 vendor 的就绪状态:
   *   - unauthenticated → 弹 confirmDialog
   *       - 用户点确认 → navigate 到 /settings?tab=...,返回 { proceed: false }
   *       - 用户点取消 → 直接返回 { proceed: false }
   *   - binary-missing → 复用同一弹窗提示去对应设置页处理
   *   - 其他 (ready / loading) → { proceed: true },不拦截
   *
   * SSH:传 `remoteHostId` 时 Agent 在远端主机上运行,跳过本机运行时检查,只看来源。
   *
   * 语音输入会走 main 端 getReadiness,由当前 ASR provider 决定是检查
   * Codex 连接还是 API Key。
   *
   * device-link:传 `deviceId` 时(远程草稿 / 远程会话),就绪态以**被控端**为准——
   * 经隧道查被控端 `maker:provider:list`(来源判定)+ `maker:agent:status`(codex
   * binary 轴 / 老被控端回退),控制端本机有没有配 API Key / 连 Codex 无关。
   * 未就绪只弹纯信息弹窗(控制端无法代被控端跳设置),提示去那台设备配置。
   */
  checkAndConfirm: (
    vendor: AgentKind,
    options?: { purpose?: GatePurpose; deviceId?: string; existingSessionRoute?: boolean; remoteHostId?: string | null },
  ) => Promise<GateResult>;
}

export function useVendorAuthGate(): UseVendorAuthGateReturn {
  const navigate = useNavigate();
  const { confirm } = useConfirmDialog();
  const { t } = useTranslation();
  const copy = useMemo(() => buildCopy(t), [t]);
  // Gate only reads target.revalidate(...) on demand; skip eager mount probes
  // and unused readiness state updates so opening New Task / SessionView does
  // not fan out 3x getStatus + 3x listProviders or re-render the route on send.
  const cc = useVendorReadiness('cc', { eager: false, trackState: false });
  const codex = useVendorReadiness('codex', { eager: false, trackState: false });
  const pi = useVendorReadiness('pi', { eager: false, trackState: false });

  const checkAndConfirm = useCallback(
    async (
      vendor: AgentKind,
      options?: { purpose?: GatePurpose; deviceId?: string; existingSessionRoute?: boolean; remoteHostId?: string | null },
    ): Promise<GateResult> => {
      if (options?.purpose === 'voice-input') {
        const cached = window.electronAPI.voiceInput.getReadinessCached();
        const readiness = cached?.ok ? cached : await window.electronAPI.voiceInput.getReadiness();
        if (readiness.ok) return { proceed: true };

        const recovery = resolveVoiceInputReadinessRecovery(readiness, readiness.serviceMode);
        const ok = await confirm({
          title: t('settings.voiceInput.title'),
          description: t(recovery.messageKey),
          confirmText: t('logic.confirm.goToSettings'),
          cancelText: t('logic.confirm.cancel'),
          // 主操作("前往设置")是非破坏性的,默认焦点交给它,
          // 否则 Radix 默认聚焦 Cancel,会让"取消"天然带 focus ring。
          autoFocusConfirm: true,
        });
        if (ok) {
          navigate(`/settings?tab=${recovery.settingsTab}`);
        }
        return { proceed: false };
      }

      // device-link:远程草稿 / 远程会话 → 就绪态以**被控端**为准(控制端本机配置无关)。
      // 两条隧道查询并行:provider:list 提供与本地 / 手机同源的来源判定(唯一真相),
      // agent:status 提供 codex binary 轴 + 老被控端的 authReady 回退口径。
      // provider:list 只有结构化 unsupported 才能回退 agent:status。真实网络 / 协议失败
      // 必须 fail closed，否则模型选择器已经显示读取失败，发送门禁却仍会放行旧快照。
      const deviceId = options?.deviceId;
      if (deviceId) {
        const sourceDeviceId = parseModelCatalogKey(deviceId)?.agentDeviceId ?? deviceId;
        const selectedShare = isProviderShareAgentDeviceId(sourceDeviceId);
        const providerAgent: ProviderAgentKind =
          vendor === 'codex' ? 'codex' : vendor === 'pi' ? 'pi' : 'claude-code';
        const includeSuspended = options?.existingSessionRoute === true;
        // 模型选择器已读到的来源快照(被控端来源变化推送会令其失效)显示已有可用来源时直接复用:
        // provider:list 经隧道实测 1–5 秒,重拉一遍会整段挡在远程新建任务的第一步。
        // 快照缺失或显示未就绪时仍实时探测,旧快照只能放行、不能误弹「未连接」。
        // 普通 cc 有来源快照时跳过 binary 查询；所选分享仍实时检查暂停/删除，
        // 避免失效推送到达前信任旧快照。codex / pi 仍需 agent:status 查二进制。
        const cachedProviders = getCachedDeviceProviders(deviceId);
        const cachedSourceReady =
          cachedProviders !== null &&
          sourceReadyFromProviderList(cachedProviders, providerAgent, { includeSuspended }) ===
            true;
        const [statusRes, providersRes] = await Promise.allSettled([
          cachedSourceReady && vendor === 'cc' && !selectedShare
            ? Promise.resolve(null)
            : invokeModelCatalog(window.electronAPI.deviceLink, deviceId, 'maker:agent:status', [providerAgent]),
          cachedSourceReady
            ? Promise.resolve(cachedProviders)
            : invokeModelCatalog(window.electronAPI.deviceLink, deviceId, 'maker:provider:list', []),
        ]);
        const status =
          statusRes.status === 'fulfilled'
            ? (statusRes.value as { binaryReady: boolean; authReady: boolean } | null)
            : null;
        const providerProbe = resolveRemoteProviderProbe(providersRes, providerAgent, {
          includeSuspended,
        });
        const statusUnsupported =
          statusRes.status === 'rejected' &&
          isDeviceProvidersUnsupportedError(statusRes.reason);
        // Only classify the selected catalog. A missing sidebar row is not proof
        // of revocation; only the target's typed IPC denial can say paused/removed.
        const shareError = selectedShare
          ? [providersRes, statusRes].reduce<string | null>((message, result) => message ?? (
              result.status === 'rejected'
                ? workerAgentDeviceErrorMessage(result.reason, t, { sharedProvider: true }) : null
            ), null)
          : null;
        if (
          shareError ||
          (selectedShare && statusRes.status === 'rejected' && !statusUnsupported) ||
          providerProbe.status === 'error' ||
          (providerProbe.status === 'unsupported' &&
            statusRes.status === 'rejected' &&
            !statusUnsupported)
        ) {
          await confirm({
            title: t(selectedShare ? 'logic.confirm.remoteModelUnavailableTitle' : 'newChat.modelSelector.remoteLoadFailedShort'),
            description: shareError ?? t(selectedShare
              ? 'logic.confirm.remoteModelUnavailableDescription'
              : 'newChat.modelSelector.remoteLoadFailed'),
            confirmText: t('logic.confirm.gotIt'),
            showCancel: false,
            autoFocusConfirm: true,
          });
          return { proceed: false };
        }
        const sourceReady =
          providerProbe.status === 'ready' ? providerProbe.sourceReady : null;
        const remoteReadiness = deriveRemoteReadiness(vendor, {
          binaryReady: status?.binaryReady ?? null,
          sourceReady,
          authReady: status?.authReady ?? null,
        });
        if (remoteReadiness === 'ready') return { proceed: true };
        // 未就绪:纯信息弹窗(控制端无法代被控端跳设置)。文案按「未就绪原因 + agent」细分,
        // 直接说清哪台设备缺什么、去那台设备的哪个设置页处理:
        //   codex 二进制缺失 → 组件未就绪;来源未就绪 → 该 agent 暂无已连接的模型来源
        //   (去「设置 → 模型供应商」;codex / cc 文案对称)。
        const device = deviceDisplayName(sourceDeviceId, remoteProjectsStore.getDeviceName(sourceDeviceId));
        let title: string;
        let description: string;
        if (selectedShare && remoteReadiness === 'unauthenticated') {
          title = t('logic.confirm.remoteModelUnavailableTitle');
          description = t('logic.confirm.remoteModelUnavailableDescription');
        } else if (remoteReadiness === 'binary-missing') {
          title = t(vendor === 'pi'
            ? 'logic.confirm.remotePiBinaryMissingTitle'
            : vendor === 'cc'
              ? 'logic.confirm.remoteCcBinaryMissingTitle'
              : 'logic.confirm.remoteCodexBinaryMissingTitle');
          description = t('logic.confirm.remoteAuthDescription', { device });
        } else if (vendor === 'codex') {
          title = t('logic.confirm.remoteCodexNoSourceTitle');
          description = t('logic.confirm.remoteCodexNoSourceDescription', { device });
        } else if (vendor === 'pi') {
          title = t('logic.confirm.remotePiNoSourceTitle');
          description = t('logic.confirm.remotePiNoSourceDescription', { device });
        } else {
          title = t('logic.confirm.remoteCcNoSourceTitle');
          description = t('logic.confirm.remoteCcNoSourceDescription', { device });
        }
        await confirm({
          title,
          description,
          confirmText: t('logic.confirm.gotIt'),
          showCancel: false,
          autoFocusConfirm: true,
        });
        return { proceed: false };
      }

      // 触发一次最新检查——避免 stale state 误放行。
      const target = vendor === 'codex' ? codex : vendor === 'pi' ? pi : cc;
      // 已建会话的发送门禁计入 suspended 来源(见 useVendorReadiness 注释);草稿不传。
      const readiness = await target.revalidate({
        includeSuspended: options?.existingSessionRoute === true,
        // SSH 任务的 Agent 在远端主机上运行,不需要本机运行时。
        skipBinary: Boolean(options?.remoteHostId),
      });
      const dialogCopy = pickCopy(copy, vendor, readiness);
      if (!dialogCopy) return { proceed: true };

      const ok = await confirm({
        title: dialogCopy.title,
        description: dialogCopy.description,
        confirmText: dialogCopy.confirmText,
        cancelText: dialogCopy.cancelText,
        // 主操作("前往设置")是非破坏性的,默认焦点交给它,
        // 否则 Radix 默认聚焦 Cancel,会让"取消"天然带 focus ring。
        autoFocusConfirm: true,
      });
      if (ok) {
        navigate(`/settings?tab=${dialogCopy.settingsTab}`);
      }
      return { proceed: false };
    },
    [cc, codex, pi, confirm, copy, navigate, t],
  );

  return { checkAndConfirm };
}
