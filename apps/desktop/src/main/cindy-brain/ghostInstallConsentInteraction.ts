import { randomUUID } from 'node:crypto';

import type { InteractionDecision, InteractionRequest } from '@cindy/maker-core';

import type { GhostPermissionItem } from '../../shared/ghost.js';
import {
  consentPluginIdentitySource,
  pageBrowserFeatureLines,
  permissionItemDetail,
  permissionItemDisplayedDetail,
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
export function ghostInstallTargetText(translate: Translate, target: GhostInstallConsentRequest['target']): string[] {
  if (!target) return [];
  return [
    consentText(translate, 'targetIdentity', { name: target.namespace === 'local' ? consentText(translate, 'localTarget') : target.namespace || consentText(translate, 'personalTarget') }),
    ...(target.organizationIdentityUnavailable ? [consentText(translate, 'localOidcUnavailable')] : []),
    ...(target.sourceChanged ? [consentText(translate, 'sourceChanged')] : []),
    ...(target.otherCopies > 0 ? [consentText(translate, 'otherCopies', { count: String(target.otherCopies) })] : []),
  ];
}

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
  const repository = ghostInstallConsentOriginSourceText(request, (key, args) => consentText(translate, key, args));
  const origin = repository ? `${market} · ${repository}` : market;
  return request.initiator === 'agent'
    ? consentText(translate, 'initiatedByAgent', { origin })
    : origin;
}

function permissionLine(translate: Translate, item: GhostPermissionItem, identitySource?: PluginIdentitySource): string {
  const lines = [
    `• ${permissionItemTitle(item, (key, args) => interpolate(translate(key), args), identitySource)}`,
  ];
  if (item.detailKey) {
    lines.push(
      `  ${permissionItemDetail(item, (key, args) => interpolate(translate(key), args))}`,
    );
  }
  lines.push(...pageBrowserFeatureLines(item.pageBrowserFeatures, (key, args) => interpolate(translate(key), args)));
  const detail = permissionItemDisplayedDetail(item);
  if (detail) {
    for (const detailLine of detail.split('\n')) {
      lines.push(`  ${detailLine}`);
    }
  }
  return lines.join('\n');
}

export function renderGhostInstallConsentText(
  request: Omit<GhostInstallConsentRequest, 'requestId'>,
  translate: Translate = mainTranslate,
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
]);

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
  return prompt;
}
