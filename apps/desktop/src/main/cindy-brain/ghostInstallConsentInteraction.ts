/**
 * Agent 发起的插件安装／更新确认，投成任务里的宿主权限确认卡。
 *
 * 复用通用 `permission` 交互（hostOwnedConfirmation 标记），因此桌面对话、手机远控和
 * IM 渠道卡都能直接显示「允许／拒绝」，旧版手机也不需要升级；它由 Main 主动发起，
 * 不经 Agent 自身的审批回调，Full Access 也跳不过。
 *
 * 文案在 Main 侧按当前界面语言渲染成纯文本：第一行是版本与来源，其后是权限清单。
 * 手机按原样逐行显示；桌面卡片把第一行作为说明、其余放进可滚动的操作区。
 */
import { randomUUID } from 'node:crypto';

import type { InteractionDecision, InteractionRequest } from '@cindy/maker-core';

import type { GhostPermissionItem } from '../../shared/ghost.js';
import { permissionItemDetail } from '../../shared/ghostPermissionDetail.js';
import { isPluginMarketSourceIdentity } from '../../shared/pluginMarket.js';
import {
  GHOST_INSTALL_CONSENT_TOOL_NAME,
  ghostInstallConsentOriginSourceText,
  ghostInstallSourceChangedNoticeKey,
  ghostInstallSourceNoticeKey,
  validRunningEngineTurnCount,
  type GhostInstallConsentRequest,
} from '../../shared/ghostInstallConsent.js';
import { deviceName } from '../device-link/deviceName.js';
import { t as mainTranslate } from '../i18n.desktop.js';
import {
  trackGhostInstallConsentPrompt,
  type GhostInstallConsentPrompt,
} from './ghostInstallConsent.js';

export const GHOST_INSTALL_CONSENT_HOST_CONFIRMATION = 'plugin_install';

type Translate = (key: string) => string;

function interpolate(template: string, args: Record<string, unknown> | undefined): string {
  if (!args) return template;
  return template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(args, name) ? String(args[name]) : match,
  );
}

function consentText(translate: Translate, key: string, args?: Record<string, string>): string {
  return interpolate(translate(`settings.ghosts.installConsent.${key}`), args);
}
/** Shared copy for native file imports and task permission cards. */
export function ghostInstallTargetText(translate: Translate, target: GhostInstallConsentRequest['target']): string[] {
  if (!target) return [];
  return [
    consentText(translate, 'targetIdentity', { name: target.namespace === 'local' ? consentText(translate, 'localTarget') : target.namespace || consentText(translate, 'personalTarget') }),
    ...(target.organizationIdentityUnavailable ? [consentText(translate, 'localOidcUnavailable')] : []),
    ...(target.sourceChanged ? [consentText(translate, 'sourceChanged')] : []),
    ...(target.otherCopies > 0 ? [consentText(translate, 'otherCopies', { count: String(target.otherCopies) })] : []),
  ];
}

/** 来源说明：包从哪里来，Agent 发起时再标明发起方。桌面确认框与任务卡共用。 */
export function ghostInstallConsentSourceText(
  translate: Translate,
  request: Pick<GhostInstallConsentRequest, 'initiator' | 'origin' | 'originLabel' | 'originSource'>,
): string {
  const market =
    request.origin === 'market'
      ? consentText(translate, 'originMarket')
      : request.origin === 'custom-market'
        ? request.originLabel
          ? consentText(translate, 'originCustomMarket', { name: request.originLabel })
          : consentText(translate, 'originCustomMarketUnnamed')
        : request.origin === 'local-file'
          ? consentText(translate, 'originLocalFile')
          : consentText(translate, 'originForge');
  // 自定义市场再写明包来自哪个仓库（Main 生成的去敏身份），任务卡与 IM 卡共用。
  const repository = ghostInstallConsentOriginSourceText(request, (key, args) => consentText(translate, key, args));
  const origin = repository ? `${market} · ${repository}` : market;
  return request.initiator === 'agent'
    ? consentText(translate, 'initiatedByAgent', { origin })
    : origin;
}

function permissionLine(translate: Translate, item: GhostPermissionItem): string {
  const lines = [
    `• ${interpolate(translate(`settings.ghosts.perm.${item.labelKey}`), item.labelArgs)}`,
  ];
  if (item.detailKey) {
    lines.push(
      `  ${permissionItemDetail(item, (key, args) => interpolate(translate(key), args))}`,
    );
  }
  if (item.detail) {
    for (const detailLine of item.detail.split('\n')) {
      lines.push(`  ${detailLine}`);
    }
  }
  return lines.join('\n');
}

/** 把一次确认渲染成标题、首行说明与权限清单（纯文本）。 */
export function renderGhostInstallConsentText(
  request: Omit<GhostInstallConsentRequest, 'requestId'>,
  translate: Translate = mainTranslate,
): { title: string; description: string } {
  const { facts } = request;
  const source = ghostInstallConsentSourceText(translate, request);
  const lines: string[] = [];
  const targetLines = ghostInstallTargetText(translate, request.target);
  const runningEngineTurnCount = validRunningEngineTurnCount(request.runningEngineTurnCount);
  if (facts.kind === 'install') {
    lines.push(consentText(translate, 'installMeta', { version: facts.version, source }));
    lines.push(...targetLines);
    if (runningEngineTurnCount > 0) {
      lines.push(consentText(translate, 'runningEngineTasksWarning', { count: String(runningEngineTurnCount) }));
    }
    // 换源确认按首装展示（契约 V2.4b）：完整权限之前先说明来源变了、旧账号与数据隔离。
    const sourceChangedNotice = ghostInstallSourceChangedNoticeKey(request);
    if (sourceChangedNotice) lines.push(translate(sourceChangedNotice));
    lines.push(consentText(translate, 'installDescription'));
    const sourceNotice = ghostInstallSourceNoticeKey(request.origin, request.communityMarket);
    if (sourceNotice) lines.push(translate(sourceNotice));
    if (facts.permissions.length === 0) {
      lines.push(consentText(translate, 'noPermissions'));
    } else {
      lines.push(consentText(translate, 'grantsTitle'));
      for (const item of facts.permissions) lines.push(permissionLine(translate, item));
    }
    return {
      title: consentText(translate, 'installTitle', { name: facts.name }),
      description: lines.join('\n'),
    };
  }
  lines.push(
    consentText(translate, 'updateMeta', { from: facts.previousVersion, to: facts.version, source }),
  );
  lines.push(...targetLines);
  if (runningEngineTurnCount > 0) {
    lines.push(consentText(translate, 'runningEngineTasksWarning', { count: String(runningEngineTurnCount) }));
  }
  const sourceChangedNotice = ghostInstallSourceChangedNoticeKey(request);
  if (sourceChangedNotice) lines.push(translate(sourceChangedNotice));
  lines.push(consentText(translate, 'updateDescription'));
  if (facts.builtinOauthClientChanged) lines.push(consentText(translate, 'oauthClientChanged'));
  if (facts.added.length > 0) {
    lines.push(consentText(translate, 'addedTitle'));
    for (const item of facts.added) lines.push(permissionLine(translate, item));
  }
  if (facts.removed.length > 0) {
    lines.push(consentText(translate, 'removedTitle'));
    for (const item of facts.removed) lines.push(permissionLine(translate, item));
  }
  if (facts.unchangedCount > 0) {
    lines.push(consentText(translate, 'unchangedCount', { count: String(facts.unchangedCount) }));
  }
  return {
    title: consentText(translate, 'updateTitle', { name: facts.name }),
    description: lines.join('\n'),
  };
}

/** 构造投给任务的宿主权限确认卡。不带会话级「总是允许」建议，每次都要用户点头。 */
export function buildGhostInstallConsentInteraction(
  requestId: string,
  request: Omit<GhostInstallConsentRequest, 'requestId'>,
  translate: Translate = mainTranslate,
  publisher?: string | null,
  targetDevice?: string,
): Extract<InteractionRequest, { kind: 'permission' }> {
  const text = renderGhostInstallConsentText(request, translate);
  return {
    kind: 'permission',
    requestId,
    toolName: GHOST_INSTALL_CONSENT_TOOL_NAME,
    // 结构化来源（契约第 2 版 V2.4 第 3 处）：控制端据此显示仓库，缺身份的自定义市场卡不在控制端批准；
    // originSourceChanged 见契约 V2.4b。
    // 卡输入不进模型上下文（宿主交互不是 Agent 的工具调用）；IM 卡把它当参数显示，其中 sourceId 是
    // 本机密钥生成的不透明标识，仓库名本来就在说明文字里。
    input: {
      ghost_id: request.facts.ghostId,
      version: request.facts.version,
      operation: request.facts.kind,
      origin: request.origin,
      ...(request.origin === 'custom-market' && isPluginMarketSourceIdentity(request.originSource)
        ? { source: request.originSource }
        : {}),
      // 自定义市场的实际来源与已装的不同（确认后旧账号与数据隔离保存）：控制端据此在卡片收起时也能提示。换源确认按
      // 首装展示完整权限，所以这里的 operation 是 'install'（契约 V2.4b）。
      ...(ghostInstallSourceChangedNoticeKey(request)
        ? { originSourceChanged: true }
        : {}),
    },
    title: text.title,
    description: [targetDevice?.replace(/[\r\n]+/g, ' ') ?? deviceName(), publisher?.replace(/[\r\n]+/g, ' '), text.description].filter(Boolean).join(' · '),
    metadata: { hostOwnedConfirmation: GHOST_INSTALL_CONSENT_HOST_CONFIRMATION },
  };
}

/** 向指定任务投宿主权限确认卡并等待回答；会话不存在或实例不匹配返回 null。 */
export type HostPermissionRequester = (
  sessionId: string,
  sessionInstanceId: string,
  request: Extract<InteractionRequest, { kind: 'permission' }>,
  signal: AbortSignal,
) => Promise<InteractionDecision | null>;

/** 路由不存在或处理失败：确认根本没送到用户面前，不能当成用户拒绝。 */
const INSTALL_CONSENT_UNDELIVERED_REASONS = new Set([
  'no_interaction_route',
  'interaction_handler_failed',
  'duplicate_request_id',
]);

/**
 * Agent 发起的插件安装／更新确认：投给调用所在的任务，桌面、手机远控与 IM 渠道卡
 * 都能处理。缺任务语境或宿主未注入时 fail closed，由调用方按「无法显示确认」收口。
 */
export function createTaskInstallConsentPrompt(
  task: { sessionId: string; sessionInstanceId: string } | null,
  requestHostPermission: HostPermissionRequester | undefined,
  publisher?: string | null,
  targetDevice?: string,
  signal?: AbortSignal,
): GhostInstallConsentPrompt {
  const prompt: GhostInstallConsentPrompt = async (request) => {
    if (!task || !requestHostPermission) {
      throw new Error('Plugin install confirmation requires the calling task');
    }
    const controller = new AbortController();
    const untrack = trackGhostInstallConsentPrompt(controller);
    try {
      const decision = await requestHostPermission(
        task.sessionId,
        task.sessionInstanceId,
        buildGhostInstallConsentInteraction(randomUUID(), request, mainTranslate, publisher, targetDevice),
        signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
      );
      if (!decision || decision.kind !== 'permission') {
        throw new Error('The calling task is no longer active');
      }
      if (decision.behavior === 'allow') return true;
      if (decision.reason && INSTALL_CONSENT_UNDELIVERED_REASONS.has(decision.reason)) {
        throw new Error(`Plugin install confirmation was not delivered: ${decision.reason}`);
      }
      return false;
    } finally {
      untrack();
    }
  };
  // The confirmation renders the complete permission list as host-localized text.
  prompt.viewDirectoryContextApproval = true;
  return prompt;
}
