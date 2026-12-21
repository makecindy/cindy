import { createMainI18n } from '../../../desktop/src/main/i18n.js';
import { interactionRef, type CompanionView } from '../../../desktop/src/main/maker-ipc/companionLiveLocalCore.js';
import {
  companionInteractionDecision,
  companionInteractionDetail,
  needsCompanionOwnerConfirmation,
  type PluginCompanionAllowPrompt,
} from '../../../desktop/src/main/maker-ipc/pluginCompanionInteractionCore.js';
import type { PluginCompanionAnswer, PluginCompanionInteractionDetail } from '../../../desktop/src/shared/pluginCompanions.js';

const { t } = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);

export interface HostPluginCompanionConfirmPrompt {
  title: string;
  body: string;
  confirmText: string;
  cancelText: string;
}

export interface HostPluginCompanionAnswerPorts {
  view(guard: () => void): Promise<CompanionView>;
  pending(sessionId: string): ReadonlyArray<{ request: unknown }>;
  respond(sessionId: string, requestId: string, decision: Record<string, unknown>): boolean;
  pluginName(ghostId: string): string | undefined;
  confirm(ghostId: string, prompt: HostPluginCompanionConfirmPrompt, guard: () => void): Promise<boolean>;
}

const fail = (code: string): never => {
  throw Object.assign(new Error(code), { code });
};
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const requestIdOf = (request: unknown) => {
  const value = record(request).requestId;
  return typeof value === 'string' ? Array.from(value).slice(0, 512).join('') : '';
};
const fill = (key: string, values: Record<string, string>) =>
  Object.entries(values).reduce((value, [name, replacement]) => value.replaceAll(`{{${name}}}`, replacement), t(key));

export function companionAllowPrompt(prompt: PluginCompanionAllowPrompt, plugin: string): HostPluginCompanionConfirmPrompt {
  const { detail, companion } = prompt;
  const message = detail.kind === 'plan'
    ? fill('pluginCompanionAnswer.planMessage', { companion })
    : fill(`pluginCompanionAnswer.permissionMessage.${detail.action}`, { companion, tool: detail.subject ?? detail.tool });
  const body = detail.kind === 'plan' ? detail.plan : detail.preview;
  return {
    title: t('pluginCompanionAnswer.title'),
    body: `${message}\n\n${body}\n\n${fill('pluginCompanionAnswer.source', { plugin })}`,
    confirmText: t('pluginCompanionAnswer.allow'),
    cancelText: t('pluginCompanionAnswer.cancel'),
  };
}

export function createHostPluginCompanionAnswers(ports: HostPluginCompanionAnswerPorts) {
  let confirming = false;

  async function find(companionId: string, ref: string, guard: () => void) {
    const view = await ports.view(guard);
    guard();
    const owner = view.companions.find(item => item.id === companionId);
    const sessionId = view.sessions[ref];
    if (!sessionId || !owner?.interactions.some(item => item.ref === ref)) return fail('TARGET_UNAVAILABLE');
    const request = ports.pending(sessionId).map(entry => record(entry).request).find(candidate => {
      const requestId = requestIdOf(candidate);
      return !!requestId && interactionRef(sessionId, requestId) === ref;
    }) ?? fail('TARGET_UNAVAILABLE');
    return { sessionId, requestId: requestIdOf(request), request, companion: owner.name };
  }

  return {
    async interaction(companionId: string, ref: string, guard: () => void): Promise<PluginCompanionInteractionDetail> {
      const found = await find(companionId, ref, guard);
      return companionInteractionDetail(found.request, ref);
    },
    async answer(
      ghostId: string,
      companionId: string,
      ref: string,
      answer: PluginCompanionAnswer,
      guard: () => void,
    ): Promise<{ answered: boolean }> {
      const found = await find(companionId, ref, guard);
      const decision = companionInteractionDecision(found.request, answer);
      if (needsCompanionOwnerConfirmation(answer)) {
        const detail = companionInteractionDetail(found.request, ref) as PluginCompanionAllowPrompt['detail'];
        if (!detail.allowHere) return fail('ALLOW_IN_CINDY');
        if (confirming) return fail('TASK_BUSY');
        confirming = true;
        const shown = JSON.stringify(found.request);
        let allowed: boolean;
        try {
          const prompt = companionAllowPrompt({ ghostId, companion: found.companion, detail }, ports.pluginName(ghostId) ?? ghostId);
          allowed = await ports.confirm(ghostId, prompt, guard);
        } finally {
          confirming = false;
        }
        guard();
        if (!allowed) return { answered: false };
        const again = await find(companionId, ref, guard);
        if (again.requestId !== found.requestId || JSON.stringify(again.request) !== shown) return fail('TARGET_UNAVAILABLE');
      }
      guard();
      if (!ports.respond(found.sessionId, found.requestId, decision)) return fail('TARGET_UNAVAILABLE');
      return { answered: true };
    },
  };
}
