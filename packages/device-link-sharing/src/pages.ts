import { deviceShareInvitationHtml, deviceShareInvitationScript } from './publicDevicePage.js';
import { invitationHtml, invitationCss, invitationScript } from './publicTaskPage.js';
import { providerShareInvitationHtml, providerShareInvitationCss, providerShareInvitationScript } from './publicProviderPage.js';
import { invitationBrandMark } from './invitationMark.js';
export { invitationHtml, invitationCss, invitationScript, providerShareInvitationHtml, providerShareInvitationCss,
  providerShareInvitationScript, invitationBrandMark };

export function agentNetInvitationAsset(kind: 'shared-task' | 'provider-share' | 'device-share', asset: string): { type: string; body: string | Buffer } | null {
  if (asset === 'mark.png') return { type: 'image/png', body: invitationBrandMark };
  if (kind === 'device-share') {
    if (asset === 'join') return { type: 'text/html; charset=utf-8', body: deviceShareInvitationHtml };
    if (asset === 'join.css') return { type: 'text/css; charset=utf-8', body: invitationCss };
    return asset === 'join.js' ? { type: 'application/javascript; charset=utf-8', body: deviceShareInvitationScript } : null;
  }
  if (asset === 'join') return { type: 'text/html; charset=utf-8', body: kind === 'shared-task' ? invitationHtml : providerShareInvitationHtml };
  if (asset === 'join.css') return { type: 'text/css; charset=utf-8', body: kind === 'shared-task' ? invitationCss : providerShareInvitationCss };
  if (asset !== 'join.js') return null;
  const script = (kind === 'shared-task' ? invitationScript : providerShareInvitationScript)
    .replace('/^[A-Za-z0-9_-]{43}$/', String.raw`/^an2\.[A-Za-z0-9_-]{1,4096}$/`)
    .replace(`const suffix = '/${kind}/join';`, `const suffix = '/api/agent-net/${kind}/join';`);
  return { type: 'application/javascript; charset=utf-8', body: script };
}
