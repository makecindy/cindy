import { imText } from '../shared/imText.desktop';
import type { ImUiTextPack } from '../shared/types';
import { ui as telegramUi } from '../telegram/uiText';
import { relabeledUiPack, telegramChannelRelabel } from './relabeledUiPack';

const K = 'imBot.text.dingtalk';

export const ui: ImUiTextPack = relabeledUiPack<ImUiTextPack>(
  telegramUi,
  telegramChannelRelabel(() => imText(`${K}.channelName`)),
  {
    error: {
      get permissionModeUnsupported() { return imText(`${K}.error.permissionModeUnsupported`); },
    },
    slash: {
      get help() { return imText(`${K}.slash.help`); },
      unknownCommand: (cmd: string) => imText(`${K}.slash.unknownCommand`, { cmd }),
      interactiveCommandUnsupported: (cmd: string) =>
        imText(`${K}.slash.interactiveCommandUnsupported`, { cmd }),
    },
  },
);
