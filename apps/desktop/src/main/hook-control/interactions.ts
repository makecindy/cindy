import type { InteractionButton, InteractionRequestPayload } from '@cindy/slack-hook-protocol';
import { layoutTelegramCard } from '@cindy/im';
import type { InteractionDecision, InteractionRequest } from '@cindy/maker-core';
import type { SharedPermission } from '../maker-ipc/sharedPermission';
import {
  describePermissionAction,
  isPluginInstallAlwaysAllowForge,
  permissionPreviewText,
  type PermissionPreviewSource,
} from '@cindy/maker-shared/interaction';
import { permissionOutcomeText } from '../im/shared/permissionPresentation';
import { autoReviewUnavailablePromptLine, permissionPromptDescription } from '../im/shared/autoReviewUnavailablePrompt';
import { imText } from '../im/shared/imText';
import { permissionPreviewLocalizer } from '../im/shared/permissionPreviewLocalizer';

import {
  composeInteractionModel,
  isOneTimePermission,
  truncateInline as truncate,
  BTN_LABEL_MAX,
  HOOK_PERMISSION_INPUT_SUMMARY_MAX,
  MAX_PLAN_LEN,
} from '../im/shared/interactionCardModel.js';

const TITLE_MAX = 60;
const TIMEOUT_REASON = 'hook_interaction_timeout';
const PERMISSION_CARD_TEXT_MAX = 3500;
const FENCE = '```';
const SLACK_RULE_OR_TABLE_GROWTH = 8;

function previewPermission(source: PermissionPreviewSource, maxLength: number): string {
  return permissionPreviewText(source, { maxLength, localizer: permissionPreviewLocalizer });
}

function serializeInput(input: Record<string, unknown>): string {
  try {
    const json = JSON.stringify(input);
    return !json || json === '{}' ? '' : json;
  } catch {
    return '';
  }
}

function escapeFences(text: string): string {
  return text.replaceAll(FENCE, '\\u0060'.repeat(FENCE.length));
}

function fenced(text: string): string {
  return `${FENCE}\n${text}\n${FENCE}`;
}

function isRuleOrTableLine(line: string): boolean {
  return /^[\s|:*_-]+$/.test(line) && /-{3}|\*{3}|_{3}/.test(line);
}

function maxSlackLength(title: string, body: string, operation: string): number {
  const escaped = `*${title}*\n${body}`.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
  const lead = body.slice(0, -fenced(operation).length);
  return escaped.length + lead.split('\n').filter(isRuleOrTableLine).length * SLACK_RULE_OR_TABLE_GROWTH;
}

function showsWholeOperation(title: string, body: string, operation: string): boolean {
  if (operation.includes(FENCE)) return false;
  const { html } = layoutTelegramCard({ title, body, buttons: [] });
  const block = layoutTelegramCard({ body: fenced(operation), buttons: [] }).html;
  const length = Math.max(html.length, maxSlackLength(title, body, operation));
  return length <= PERMISSION_CARD_TEXT_MAX && html.endsWith(block);
}

function composePermissionBody(
  title: string,
  intro: string,
  source: PermissionPreviewSource,
): { body: string; complete: boolean } {
  const lead = escapeFences(intro);
  const operation = previewPermission(source, Number.POSITIVE_INFINITY);
  if (!operation) return { body: lead, complete: true };
  const body = `${lead}\n${fenced(operation)}`;
  if (showsWholeOperation(title, body, operation)) return { body, complete: true };
  const preview = escapeFences(previewPermission(source, HOOK_PERMISSION_INPUT_SUMMARY_MAX));
  const notice = imText('imBot.text.hook.interaction.permissionIncomplete');
  const composeIncomplete = (leadMax: number): string =>
    [notice, truncate(lead, leadMax), fenced(preview)].join('\n');
  let leadMax = Math.min(lead.length, PERMISSION_CARD_TEXT_MAX);
  while (leadMax > 0 && !showsWholeOperation(title, composeIncomplete(leadMax), preview)) {
    leadMax = Math.floor(leadMax / 2);
  }
  return { body: composeIncomplete(leadMax), complete: false };
}

export const HOOK_INTERACTION_TIMEOUT_MS = 30 * 60_000;

export interface ComposedInteractionCard {
  card: Pick<InteractionRequestPayload, 'kind' | 'title' | 'body' | 'buttons'>;
  decisions: Map<string, InteractionDecision>;
  defaultDecision: InteractionDecision;
  fallbackReason: string;
}

export function composeInteractionCard(req: InteractionRequest): ComposedInteractionCard | null {
  const model = composeInteractionModel(req);
  if (!model) return null;

  if (model.kind === 'ask_user_question') {
    const decisions = new Map<string, InteractionDecision>();
    const buttons: InteractionButton[] = model.choices.map((choice) => {
      const id = model.degraded ? 'ask:continue' : `ask:${choice.index}`;
      decisions.set(id, choice.decision);
      return { id, label: truncate(choice.label ?? '', BTN_LABEL_MAX), style: choice.style };
    });
    return {
      card: {
        kind: 'ask_user_question',
        title: `❓ ${truncate(model.headerText, TITLE_MAX)}`,
        body: model.questionBody,
        buttons,
      },
      decisions,
      defaultDecision: model.buildDefaultDecision(TIMEOUT_REASON),
      fallbackReason: imText('imBot.text.hook.interaction.askTimeout'),
    };
  }

  if (model.kind === 'plan_review') {
    const [approve, reject] = model.choices;
    return {
      card: {
        kind: 'plan_review',
        title: imText('imBot.text.hook.interaction.planTitle'),
        body: truncate(model.plan, MAX_PLAN_LEN),
        buttons: [
          { id: 'plan:approve', label: imText('imBot.text.hook.interaction.planApprove'), style: approve.style },
          { id: 'plan:reject', label: imText('imBot.text.hook.interaction.planReject'), style: reject.style },
        ],
      },
      decisions: new Map<string, InteractionDecision>([
        ['plan:approve', approve.decision],
        ['plan:reject', reject.decision],
      ]),
      defaultDecision: model.buildDefaultDecision(TIMEOUT_REASON),
      fallbackReason: imText('imBot.text.hook.interaction.planTimeout'),
    };
  }

  const [allowOnce, allowAlways, deny] = model.choices;
  const action = describePermissionAction(model.toolName, model.input);
  const forgeAlwaysAllow = allowAlways.decision.kind === 'permission'
    && isPluginInstallAlwaysAllowForge(allowAlways.decision.permissionUpdates);
  const handoff = autoReviewUnavailablePromptLine(req) !== null
    || (req.kind === 'permission' && isOneTimePermission(req))
    || (req.kind === 'permission' && !!req.metadata?.mcpApp && (req.metadata.mcpApp as { scope?: string }).scope !== 'session');
  const title = imText('imBot.text.hook.interaction.permissionTitle', { title: truncate(model.displayTitle, TITLE_MAX) });
  const intro = [
    permissionPromptDescription(req) ?? '',
    autoReviewUnavailablePromptLine(req) ?? '',
    forgeAlwaysAllow ? imText('newChat.permissionPrompt.alwaysAllowForgePluginHint') : '',
    imText('imBot.text.hook.interaction.permissionTool', { tool: model.toolName }),
  ]
    .filter((s) => s.length > 0)
    .join('\n');
  const { body, complete } = composePermissionBody(
    title,
    intro,
    action.kind === 'tool' ? { preview: serializeInput(model.input) } : action,
  );
  return {
    card: {
      kind: 'permission',
      title,
      body,
      buttons: [
        ...(complete ? [{
          id: 'perm:allow',
          label: imText('imBot.text.hook.interaction.allowOnce'),
          style: allowOnce.style,
        }] : []),
        ...(handoff || !complete ? [] : [{
          id: 'perm:always',
          label: imText(forgeAlwaysAllow
            ? 'newChat.permissionPrompt.alwaysAllowForgePlugin'
            : 'imBot.text.hook.interaction.alwaysAllowForSession'),
          style: allowAlways.style,
        }]),
        { id: 'perm:deny', label: imText('imBot.text.hook.interaction.deny'), style: deny.style },
      ],
    },
    decisions: new Map<string, InteractionDecision>([
      ...(complete ? [['perm:allow', allowOnce.decision] as [string, InteractionDecision]] : []),
      ...(handoff || !complete ? [] : [['perm:always', allowAlways.decision] as [string, InteractionDecision]]),
      ['perm:deny', deny.decision],
    ]),
    defaultDecision: model.buildDefaultDecision(TIMEOUT_REASON),
    fallbackReason: imText('imBot.text.hook.interaction.permissionTimeout'),
  };
}

interface PendingHookInteraction {
  sharedPermission?: SharedPermission;
  decisions: Map<string, InteractionDecision>;
  defaultDecision: InteractionDecision;
  fallbackReason: string;
  resolve: (d: InteractionDecision) => void;
  timer: NodeJS.Timeout;
  onFallback: (reason: string) => void;
}

const pending = new Map<string, PendingHookInteraction>();

export function registerHookInteraction(opts: {
  interactionId: string;
  composed: ComposedInteractionCard;
  onFallback: (reason: string) => void;
  timeoutMs?: number;
  sharedPermission?: SharedPermission;
}): Promise<InteractionDecision> {
  const { interactionId, composed, onFallback } = opts;
  return new Promise<InteractionDecision>((resolve) => {
    const timer = setTimeout(() => {
      const entry = pending.get(interactionId);
      if (!entry) return;
      if (entry.sharedPermission) {
        entry.sharedPermission.decide(entry.defaultDecision);
        return;
      }
      pending.delete(interactionId);
      entry.onFallback(entry.fallbackReason);
      entry.resolve(entry.defaultDecision);
    }, opts.timeoutMs ?? HOOK_INTERACTION_TIMEOUT_MS);
    timer.unref?.();
    pending.set(interactionId, {
      sharedPermission: opts.sharedPermission,
      decisions: composed.decisions,
      defaultDecision: composed.defaultDecision,
      fallbackReason: composed.fallbackReason,
      resolve,
      timer,
      onFallback,
    });
    if (opts.sharedPermission) {
      void opts.sharedPermission.result.then((decision) => {
        const entry = pending.get(interactionId);
        if (entry?.sharedPermission !== opts.sharedPermission) return;
        pending.delete(interactionId);
        clearTimeout(timer);
        const result = permissionOutcomeText(decision);
        try { onFallback(`${composed.card.body ?? ''}\n\n${result}`); }
        catch { }
        finally { resolve(decision); }
      });
    }
  });
}

export function resolveHookInteraction(interactionId: string, buttonId: string): boolean {
  const entry = pending.get(interactionId);
  if (!entry) return false;
  const decision = entry.decisions.get(buttonId);
  if (!decision) return false;
  if (entry.sharedPermission) return entry.sharedPermission.decide(decision);
  pending.delete(interactionId);
  clearTimeout(entry.timer);
  entry.resolve(decision);
  return true;
}

export function cancelHookInteraction(interactionId: string, reason: string): boolean {
  const entry = pending.get(interactionId);
  if (!entry) return false;
  if (entry.sharedPermission) {
    return entry.sharedPermission.settle({ kind: 'permission', behavior: 'deny', reason: 'turn_terminal' });
  }
  pending.delete(interactionId);
  clearTimeout(entry.timer);
  entry.onFallback(reason);
  entry.resolve(entry.defaultDecision);
  return true;
}
