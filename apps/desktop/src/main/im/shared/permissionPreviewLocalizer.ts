import type { PresentationLocalizer } from '@cindy/maker-shared/presentation-localization';
import { imText, type ImTextVars } from './imText';

export const permissionPreviewLocalizer: PresentationLocalizer = {
  translate: (key, _fallback, values) => imText(
    key.replace('interaction.presentation.permission.', 'newChat.permissionPrompt.'),
    values as ImTextVars | undefined,
  ),
};
