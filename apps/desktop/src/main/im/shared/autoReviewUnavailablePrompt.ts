import { imText } from './imText';
import { permissionPreviewLocalizer } from './permissionPreviewLocalizer';
import { describePermissionAction, permissionPreviewText } from '@cindy/maker-shared/interaction';
import {
  AUTO_REVIEW_UNAVAILABLE_PROMPT_TEXT,
  autoReviewReasonFromMetadata,
  isAutoReviewUnavailableMetadata,
  type InteractionRequest,
} from '@cindy/maker-core';

export function imAutoReviewUnavailablePrompt(): string {
  return imText('imBot.text.shared.permission.autoReviewUnavailable');
}

export function autoReviewUnavailablePromptLine(
  request: InteractionRequest,
): string | null {
  if (request.kind !== 'permission') return null;
  if (isAutoReviewUnavailableMetadata(request.metadata)) {
    return request.metadata?.autoReviewUnavailableReason === 'quota_exhausted'
      ? imText('imBot.text.shared.retry.autoReviewQuotaExhausted') : imAutoReviewUnavailablePrompt();
  }
  const reason = autoReviewReasonFromMetadata(request.metadata);
  return reason ? imText('imBot.text.shared.permission.autoReviewReason', { reason }) : null;
}

export function permissionPromptDescription(request: InteractionRequest): string | undefined {
  if (request.kind !== 'permission' || !request.description) return undefined;
  if (!request.description.endsWith(AUTO_REVIEW_UNAVAILABLE_PROMPT_TEXT)) return request.description;
  return request.description.slice(0, -AUTO_REVIEW_UNAVAILABLE_PROMPT_TEXT.length).trim() || undefined;
}

const TEXT_PERMISSION_PREVIEW_MAX = 800;

export function permissionOperationPreview(request: InteractionRequest): string {
  if (request.kind !== 'permission') return '';
  if (!request.input || Object.keys(request.input).length === 0) return '';
  let text: string;
  try {
    const action = describePermissionAction(request.toolName, request.input ?? {});
    text = permissionPreviewText(
      action.kind === 'tool' ? { preview: JSON.stringify(request.input ?? {}, null, 2) } : action,
      { maxLength: TEXT_PERMISSION_PREVIEW_MAX, localizer: permissionPreviewLocalizer },
    );
  } catch {
    return imText('imBot.text.shared.permission.previewUnserializable');
  }
  return text.replaceAll('`', '\\u0060');
}
