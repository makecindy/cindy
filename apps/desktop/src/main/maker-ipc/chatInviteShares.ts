import { app, net } from 'electron';
import * as authManager from '../authManager.js';
import { getBuildClientEndpoint } from '../clientEndpointsService.js';
import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';
import { createChatInviteShares } from './chatInviteSharesCore.js';

const shares = createChatInviteShares({
  endpoint: () => getBuildClientEndpoint('shareBaseUrl'), packaged: () => app.isPackaged,
  region: () => CURRENT_CINDY_REGION, account: () => authManager.getAuthState(),
  realm: () => authManager.getActiveAuthRealm(), token: () => authManager.getAccessToken(),
  refresh: () => authManager.refresh(), fetch: (url, init) => net.fetch(url, init),
});
function access(check = () => {}) { return { assertWritable: check, assertDeliveryCurrent: check }; }

export const chatInviteShareBase = shares.chatInviteShareBase;
export function createChatInviteShare(groupId: string, token: string, actorId: string, check?: () => void) {
  return shares.createChatInviteShare(groupId, token, actorId, access(check));
}
export function resolveChatInviteShare(id: string, check?: () => void) {
  return shares.resolveChatInviteShare(id, access(check));
}
export async function notifyChatInviteRevoked(id: string, check?: () => void) {
  await shares.notifyChatInviteRevoked(id, access(check)).catch(() => undefined);
}
