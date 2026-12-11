import { imText } from './imText';
import { describePermissionAction } from '@cindy/maker-shared/interaction';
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
    text = action.kind === 'tool' ? JSON.stringify(request.input ?? {}, null, 2) : action.preview;
  } catch {
    return imText('imBot.text.shared.permission.previewUnserializable');
  }
  if (!text) return '';
  const clipped = text.length > TEXT_PERMISSION_PREVIEW_MAX
    ? `${text.slice(0, TEXT_PERMISSION_PREVIEW_MAX)}\n${imText('imBot.text.shared.permission.previewTruncated')}` : text;
  return clipped.replaceAll('`', '\\u0060');
}
