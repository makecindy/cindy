import { SHADOWED_COMPANION_INPUT_MESSAGE } from '../../shared/companionCloud';
import type { MiniDeliverFile } from '../../shared/catMini';

export interface MiniTaskActions {
  send(id: string, text: string, voice?: Uint8Array): Promise<string>;
  storeVoice(voice: Uint8Array): Promise<MiniDeliverFile>;
}
let actions: MiniTaskActions | undefined;
export function setMiniTaskActions(value: MiniTaskActions) {
  actions = value;
}
export function miniTaskActions() {
  return actions;
}

export function miniLocalSendFailure(result: { errorCode?: string; message?: string }): string {
  if (result.message === SHADOWED_COMPANION_INPUT_MESSAGE) return 'desktopCat.unavailable';
  switch (result.errorCode) {
    case 'AGENT_NOT_READY':
    case 'HOST_NOT_READY':
    case 'LANE_UNAVAILABLE':
      return 'desktopCat.notReady';
    case 'NOT_FOUND':
    case 'ARCHIVED':
      return 'desktopCat.missing';
    case 'UNSUPPORTED_CAPABILITY':
      return 'desktopCat.unavailable';
    case 'PROVIDER_ROUTE_UNAVAILABLE':
    case 'ROUTE_UNAVAILABLE':
      return 'desktopCat.notReady';
    case 'INVALID_ARGS':
      return 'desktopCat.invalid';
    default:
      return 'issueTracker.comments.composer.errorSendFailed';
  }
}
