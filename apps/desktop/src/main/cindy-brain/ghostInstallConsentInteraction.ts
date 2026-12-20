import type { InteractionRequest } from '@cindy/maker-core';
import type { GhostInstallConsentRequest } from '../../shared/ghostInstallConsent.js';
import { t as mainTranslate } from '../i18n.desktop.js';
import type { GhostInstallConsentPrompt } from './ghostInstallConsent.js';
import {
  buildGhostInstallConsentInteractionWithTranslator,
  createTaskInstallConsentPromptWithTranslator,
  GHOST_INSTALL_CONSENT_HOST_CONFIRMATION,
  ghostInstallConsentSourceText,
  ghostInstallTargetText,
  renderGhostInstallConsentTextWithTranslator,
  type GhostInstallConsentTranslate,
  type HostPermissionRequester,
} from './ghostInstallConsentInteractionCore.js';

export {
  GHOST_INSTALL_CONSENT_HOST_CONFIRMATION,
  ghostInstallConsentSourceText,
  ghostInstallTargetText,
  type HostPermissionRequester,
};

export function renderGhostInstallConsentText(
  request: Omit<GhostInstallConsentRequest, 'requestId'>,
  translate: GhostInstallConsentTranslate = mainTranslate,
): { title: string; description: string } {
  return renderGhostInstallConsentTextWithTranslator(request, translate);
}

export function buildGhostInstallConsentInteraction(
  requestId: string,
  request: Omit<GhostInstallConsentRequest, 'requestId'>,
  translate: GhostInstallConsentTranslate = mainTranslate,
  publisher?: string | null,
  targetDevice?: string,
): Extract<InteractionRequest, { kind: 'permission' }> {
  return buildGhostInstallConsentInteractionWithTranslator(
    requestId,
    request,
    translate,
    publisher,
    targetDevice,
  );
}

export function createTaskInstallConsentPrompt(
  task: { sessionId: string; sessionInstanceId: string } | null,
  requestHostPermission: HostPermissionRequester | undefined,
  publisher?: string | null,
  targetDevice?: string,
  signal?: AbortSignal,
): GhostInstallConsentPrompt {
  return createTaskInstallConsentPromptWithTranslator(
    mainTranslate,
    task,
    requestHostPermission,
    publisher,
    targetDevice,
    signal,
  );
}
