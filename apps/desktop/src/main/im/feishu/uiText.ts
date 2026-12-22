import { t } from '../../i18n.desktop';
import { imText, type ImTextVars } from '../shared/imText.desktop';
import { createFeishuUiText } from './uiTextCore';

export function feishuText(key: string, vars?: ImTextVars): string {
  return imText(`imBot.text.feishu.${key}`, vars);
}

export const ui = createFeishuUiText(feishuText, key => t(key));
export { REACTION_PROCESSING } from './uiTextCore';
