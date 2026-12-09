import { describe, expect, it } from 'vitest';
import {
  AUTO_REVIEW_UNAVAILABLE_PROMPT_TEXT,
  type InteractionRequest,
} from '@cindy/maker-core';
import {
  autoReviewUnavailablePromptLine,
  permissionPromptDescription,
} from '../autoReviewUnavailablePrompt.js';
import { createCardBuilders } from '../cardBuilders.js';

const quotaReason =
  'The automatic review model gateway quota is exhausted. Check usage or billing.';

function unavailableRequest(reason?: string): InteractionRequest {
  return {
    kind: 'permission',
    requestId: 'permission-quota',
    toolName: 'Bash',
    input: { command: 'npm test' },
    description: `来源：Telegram · 工程组\n\n${AUTO_REVIEW_UNAVAILABLE_PROMPT_TEXT}${reason ? ` ${reason}` : ''}`,
    metadata: {
      autoReviewUnavailable: true,
      ...(reason ? { autoReviewReason: reason, autoReviewUnavailableReason: 'quota_exhausted' } : {}),
    },
  } as InteractionRequest;
}

describe('auto-review unavailable IM permission copy', () => {
  it('strips the English fallback and replaces a quota suffix with localized recovery guidance', () => {
    const request = unavailableRequest(quotaReason);

    expect(permissionPromptDescription(request)).toBe('来源：Telegram · 工程组');
    expect(autoReviewUnavailablePromptLine(request)).toBe(
      '自动审批模型网关额度已耗尽，请检查用量或计费后再确认这次操作。',
    );
    expect(permissionPromptDescription(request)).not.toContain('Automatic review');
    expect(permissionPromptDescription(request)).not.toContain('quota');
    expect(autoReviewUnavailablePromptLine(request)).not.toContain('quota');
  });

  it('renders quota recovery in the actual IM permission card without the English fallback', () => {
    const request = unavailableRequest(quotaReason) as Extract<InteractionRequest, { kind: 'permission' }>;
    const builders = createCardBuilders({
      cards: {
        permission: {
          title: (toolName: string) => `允许 ${toolName}`,
          paramsLabel: '参数',
          btnAllowOnce: '允许一次',
          btnAllowAlways: '始终允许',
          btnDeny: '拒绝',
        },
      },
    } as never, () => 'medium' as never);

    const card = builders.buildPermissionCard(request);
    expect(card.body).toContain('来源：Telegram · 工程组');
    expect(card.body).toContain('自动审批模型网关额度已耗尽，请检查用量或计费后再确认这次操作。');
    expect(card.body).not.toContain(AUTO_REVIEW_UNAVAILABLE_PROMPT_TEXT);
    expect(card.body).not.toContain(quotaReason);
    expect(card.buttons.some((button) => button.id === 'permission:allow:always')).toBe(false);
  });

  it('strips the same fallback for a generic unavailable handoff', () => {
    const request = unavailableRequest();

    expect(permissionPromptDescription(request)).toBe('来源：Telegram · 工程组');
    expect(autoReviewUnavailablePromptLine(request)).toBe(
      '自动审批没完成，请确认要不要允许这次操作。',
    );
  });
});
