import { randomUUID } from 'node:crypto';

import type { InteractionDecision, InteractionRequest } from '@cindy/maker-core';
import {
  isPluginInstallAlwaysAllowForge,
  PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE,
} from '@cindy/maker-shared/interaction';

import type { GhostPermissionItem } from '../../shared/ghost.js';
import {
  consentPluginIdentitySource,
  pageBrowserFeatureLines,
  permissionItemDetail,
  permissionItemTitle,
  type PluginIdentitySource,
} from '../../shared/ghostPermissionDetail.js';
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
import {
  trackGhostInstallConsentPrompt,
  type GhostInstallConsentOutcome,
  type GhostInstallConsentPrompt,
} from './ghostInstallConsent.js';

export const GHOST_INSTALL_CONSENT_HOST_CONFIRMATION = 'plugin_install';

export type GhostInstallConsentTranslate = (key: string) => string;

function interpolate(template: string, args: Record<string, unknown> | undefined): string {
  if (!args) return template;
  return template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(args, name) ? String(args[name]) : match,
  );
}

function consentText(translate: GhostInstallConsentTranslate, key: string, args?: Record<string, string>): string {
  return interpolate(translate(`settings.ghosts.installConsent.${key}`), args);
}

export function ghostInstallTargetText(
  translate: GhostInstallConsentTranslate,
  target: GhostInstallConsentRequest['target'],
): string[] {
  if (!target) return [];
  return [
    consentText(translate, 'targetIdentity', {
      name: target.namespace === 'local'
        ? consentText(translate, 'localTarget')
        : target.namespace || consentText(translate, 'personalTarget'),
    }),
    ...(target.organizationIdentityUnavailable ? [consentText(translate, 'localOidcUnavailable')] : []),
    ...(target.sourceChanged ? [consentText(translate, 'sourceChanged')] : []),
    ...(target.otherCopies > 0 ? [consentText(translate, 'otherCopies', { count: String(target.otherCopies) })] : []),
  ];
}

export function ghostInstallConsentSourceText(
  translate: GhostInstallConsentTranslate,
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
  const repository = ghostInstallConsentOriginSourceText(request, (key, args) => consentText(translate, key, args));
  const origin = repository ? `${market} · ${repository}` : market;
  return request.initiator === 'agent'
    ? consentText(translate, 'initiatedByAgent', { origin })
    : origin;
}

function permissionLine(
  translate: GhostInstallConsentTranslate,
  item: GhostPermissionItem,
  identitySource?: PluginIdentitySource,
): string {
  const lines = [
    `• ${permissionItemTitle(item, (key, args) => interpolate(translate(key), args), identitySource)}`,
  ];
  if (item.detailKey) {
    lines.push(
      `  ${permissionItemDetail(item, (key, args) => interpolate(translate(key), args))}`,
    );
  }
  lines.push(...pageBrowserFeatureLines(item.pageBrowserFeatures, (key, args) => interpolate(translate(key), args)));
  if (item.detail) {
    for (const detailLine of item.detail.split('\n')) {
      lines.push(`  ${detailLine}`);
    }
  }
  return lines.join('\n');
}

export function renderGhostInstallConsentTextWithTranslator(
  request: Omit<GhostInstallConsentRequest, 'requestId'>,
  translate: GhostInstallConsentTranslate,
): { title: string; description: string } {
  const { facts } = request;
  const identitySource = consentPluginIdentitySource(request);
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
    const sourceChangedNotice = ghostInstallSourceChangedNoticeKey(request);
    if (sourceChangedNotice) lines.push(translate(sourceChangedNotice));
    lines.push(consentText(translate, 'installDescription'));
    const sourceNotice = ghostInstallSourceNoticeKey(request.origin, request.communityMarket);
    if (sourceNotice) lines.push(translate(sourceNotice));
    if (facts.permissions.length === 0) {
      lines.push(consentText(translate, 'noPermissions'));
    } else {
      lines.push(consentText(translate, 'grantsTitle'));
      for (const item of facts.permissions) lines.push(permissionLine(translate, item, identitySource));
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
    for (const item of facts.added) lines.push(permissionLine(translate, item, identitySource));
  }
  if (facts.removed.length > 0) {
    lines.push(consentText(translate, 'removedTitle'));
    for (const item of facts.removed) lines.push(permissionLine(translate, item, identitySource));
  }
  lines.push(...pageBrowserFeatureLines(facts.unchangedPageBrowserFeatures, (key, args) => interpolate(translate(key), args)));
  if (facts.unchangedCount > 0) {
    lines.push(consentText(translate, 'unchangedCount', { count: String(facts.unchangedCount) }));
  }
  return {
    title: consentText(translate, 'updateTitle', { name: facts.name }),
    description: lines.join('\n'),
  };
}

export function buildGhostInstallConsentInteractionWithTranslator(
  requestId: string,
  request: Omit<GhostInstallConsentRequest, 'requestId'>,
  translate: GhostInstallConsentTranslate,
  publisher?: string | null,
  targetDevice?: string,
): Extract<InteractionRequest, { kind: 'permission' }> {
  const text = renderGhostInstallConsentTextWithTranslator(request, translate);
  return {
    kind: 'permission',
    requestId,
    toolName: GHOST_INSTALL_CONSENT_TOOL_NAME,
    input: {
      ghost_id: request.facts.ghostId,
      version: request.facts.version,
      operation: request.facts.kind,
      origin: request.origin,
      ...(request.origin === 'custom-market' && isPluginMarketSourceIdentity(request.originSource)
        ? { source: request.originSource }
        : {}),
      ...(ghostInstallSourceChangedNoticeKey(request)
        ? { originSourceChanged: true }
        : {}),
    },
    title: text.title,
    description: [targetDevice?.replace(/[\r\n]+/g, ' ') ?? deviceName(), publisher?.replace(/[\r\n]+/g, ' '), text.description].filter(Boolean).join(' · '),
    metadata: { hostOwnedConfirmation: GHOST_INSTALL_CONSENT_HOST_CONFIRMATION },
    ...(request.origin === 'forge' && request.allowAlwaysForForge === true
      ? { suggestions: [PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE] }
      : {}),
  };
}

export type HostPermissionRequester = (
  sessionId: string,
  sessionInstanceId: string,
  request: Extract<InteractionRequest, { kind: 'permission' }>,
  signal: AbortSignal,
) => Promise<InteractionDecision | null>;

const INSTALL_CONSENT_UNDELIVERED_REASONS = new Set([
  'no_interaction_route',
  'interaction_handler_failed',
  'duplicate_request_id',
  'hidden_session_interaction_unavailable',
]);

export function createTaskInstallConsentPromptWithTranslator(
  translate: GhostInstallConsentTranslate,
  task: { sessionId: string; sessionInstanceId: string } | null,
  requestHostPermission: HostPermissionRequester | undefined,
  publisher?: string | null,
  targetDevice?: string,
  signal?: AbortSignal,
): GhostInstallConsentPrompt {
  const requestOutcome = async (
    request: Omit<GhostInstallConsentRequest, 'requestId'>,
    recheckSignal?: AbortSignal,
  ): Promise<GhostInstallConsentOutcome> => {
    if (!task || !requestHostPermission) {
      throw new Error('Plugin install confirmation requires the calling task');
    }
    if (recheckSignal?.aborted && !signal?.aborted) {
      return 'recheck';
    }
    const controller = new AbortController();
    const untrack = trackGhostInstallConsentPrompt(controller);
    const signals = [
      controller.signal,
      ...(signal ? [signal] : []),
      ...(recheckSignal ? [recheckSignal] : []),
    ];
    const combinedSignal = signals.length === 1 ? controller.signal : AbortSignal.any(signals);
    try {
      const decision = await requestHostPermission(
        task.sessionId,
        task.sessionInstanceId,
        buildGhostInstallConsentInteractionWithTranslator(randomUUID(), request, translate, publisher, targetDevice),
        combinedSignal,
      );
      const isExplicitUserDecision =
        decision?.kind === 'permission' &&
        decision.reason !== 'forge_always_allow_recheck' &&
        decision.reason !== 'session_aborted';
      if (!isExplicitUserDecision && recheckSignal?.aborted && !signal?.aborted && !controller.signal.aborted) {
        return 'recheck';
      }
      if (!decision || decision.kind !== 'permission') {
        throw new Error('The calling task is no longer active');
      }
      if (decision.behavior === 'allow') {
        if (
          request.origin === 'forge' &&
          request.allowAlwaysForForge === true &&
          isPluginInstallAlwaysAllowForge(decision.permissionUpdates)
        ) {
          return { approved: true, alwaysAllowForge: true };
        }
        return true;
      }
      if (decision.reason && INSTALL_CONSENT_UNDELIVERED_REASONS.has(decision.reason)) {
        throw new Error(`Plugin install confirmation was not delivered: ${decision.reason}`);
      }
      return false;
    } catch (error) {
      if (recheckSignal?.aborted && !signal?.aborted && !controller.signal.aborted) {
        return 'recheck';
      }
      throw error;
    } finally {
      untrack();
    }
  };
  const prompt: GhostInstallConsentPrompt = async (request) => {
    const outcome = await requestOutcome(request);
    return outcome === true || (typeof outcome === 'object' && outcome !== null && outcome.approved === true);
  };
  prompt.requestOutcome = requestOutcome;
  return prompt;
}
