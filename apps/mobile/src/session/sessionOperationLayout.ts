import { mobilePresentationLocalizer } from '@/i18n/presentationLocalizer';
import {
  buildSessionOperationLayout as buildSessionOperationLayoutShared,
} from '@cindy/maker-shared/session-operation';
import type { SessionComposerDisabledReasonSource } from '@cindy/maker-shared/session-operation';
import type { SessionOperationLayoutInput } from '@cindy/maker-shared/session-operation';

export {
  type SessionComposerDisabledReasonSource,
  type SessionComposerSlot,
  type SessionMessageHistoryMode,
  type SessionOperationLayout,
  type SessionOperationLayoutInput,
} from '@cindy/maker-shared/session-operation';

export function buildSessionOperationLayout(input: SessionOperationLayoutInput) {
  return buildSessionOperationLayoutShared(input, mobilePresentationLocalizer);
}

export function composerDisabledReasonI18nKey(
  source: SessionComposerDisabledReasonSource | null | undefined,
): string | null {
  if (source === 'session-syncing') return 'session.screen.composerSessionNotSynced';
  if (source === 'pending-interaction') return 'interaction.panel.composerBlockedByPending';
  return null;
}
